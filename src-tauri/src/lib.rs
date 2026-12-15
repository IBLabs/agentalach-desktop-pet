//! Native shell: overlay window, tray menu, save file I/O.
//! Knows nothing about the game or theme — the frontend pushes all labels.

mod save_sign;
mod photo;

use std::{
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Monitor, State, WebviewWindow, Wry,
};

const STAT_LINES: usize = 5;

struct Tray {
    menu: Menu<Wry>,
    stats: Vec<MenuItem<Wry>>,
    refill: MenuItem<Wry>,
    toss: MenuItem<Wry>,
    wake: MenuItem<Wry>,
    rename: MenuItem<Wry>,
    update: MenuItem<Wry>,
    changelog: MenuItem<Wry>,
    restart: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

fn save_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Dev builds (`tauri dev`) keep their own save so they never touch the installed app's pet.
    let name = if cfg!(debug_assertions) { "save-dev.json" } else { "save.json" };
    Ok(dir.join(name))
}

// ---- signed saves (save_sign.rs): signed by a key that belongs to this device ------------------

/// This device's save-signing key, opened on first use and kept for the life of the app.
#[derive(Default)]
struct SaveKey(OnceLock<Result<save_sign::DeviceKey, String>>, AtomicBool);

fn key_path(app: &AppHandle) -> Result<PathBuf, String> {
    // Next to the save, and like it, separate for dev builds.
    Ok(save_path(app)?.with_file_name(if cfg!(debug_assertions) { "save-key-dev.json" } else { "save-key.json" }))
}

fn device_key<'a>(app: &AppHandle, state: &'a SaveKey) -> Result<&'a save_sign::DeviceKey, String> {
    let path = key_path(app)?;
    state
        .0
        .get_or_init(|| {
            let key = save_sign::open(&path).inspect_err(|e| eprintln!("[save] {e}: saves can't be loaded or written"))?;
            eprintln!("[save] signing saves with this Mac's Secure Enclave key");
            state.1.store(key.sealed, Ordering::Relaxed);
            Ok(key)
        })
        .as_ref()
        .map_err(|e| e.clone())
}

#[tauri::command]
fn load_save(app: AppHandle, save_key: State<SaveKey>) -> Result<serde_json::Value, String> {
    let key = device_key(&app, &save_key)?;
    let found = match fs::read_to_string(save_path(&app)?) {
        Ok(text) => save_sign::check_save(&text, &key.key.public, save_key.1.load(Ordering::Relaxed)),
        Err(_) => save_sign::loaded("none", None),
    };
    eprintln!("[save] loaded: {}", found["status"].as_str().unwrap_or_default());
    Ok(found)
}

#[tauri::command]
fn write_save(app: AppHandle, save_key: State<SaveKey>, json: String) -> Result<(), String> {
    let key = device_key(&app, &save_key)?;
    let path = save_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, save_sign::sign_save(&json, &key.key)?).map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())?;
    // First device-signed save on this install: old HMAC-format saves are no longer taken over.
    if !save_key.1.swap(true, Ordering::Relaxed) {
        save_sign::seal(&key_path(&app)?)?;
    }
    Ok(())
}

#[tauri::command]
fn update_tray(
    tray: State<Mutex<Tray>>,
    lines: Vec<String>,
    refill: String,
    refill_enabled: bool,
    toss: String,
    wake: String,
    wake_enabled: bool,
    rename: String,
    update: String,
    update_enabled: bool,
    changelog: String,
    restart: String,
    quit: String,
    screen: String,
    screens: State<Screens>,
) -> Result<(), String> {
    // Menu labels treat '&' as a mnemonic marker; escape so theme text shows verbatim.
    let esc = |s: &str| s.replace('&', "&&");
    let t = tray.lock().unwrap();
    for (item, text) in t.stats.iter().zip(lines.iter()) {
        item.set_text(esc(text)).map_err(|e| e.to_string())?;
    }
    t.refill.set_text(esc(&refill)).map_err(|e| e.to_string())?;
    t.refill
        .set_enabled(refill_enabled)
        .map_err(|e| e.to_string())?;
    t.toss.set_text(esc(&toss)).map_err(|e| e.to_string())?;
    t.wake.set_text(esc(&wake)).map_err(|e| e.to_string())?;
    t.wake
        .set_enabled(wake_enabled)
        .map_err(|e| e.to_string())?;
    t.rename.set_text(esc(&rename)).map_err(|e| e.to_string())?;
    t.update.set_text(esc(&update)).map_err(|e| e.to_string())?;
    t.update
        .set_enabled(update_enabled)
        .map_err(|e| e.to_string())?;
    t.changelog.set_text(esc(&changelog)).map_err(|e| e.to_string())?;
    t.restart.set_text(esc(&restart)).map_err(|e| e.to_string())?;
    screens.submenu.set_text(esc(&screen)).map_err(|e| e.to_string())?;
    t.quit.set_text(esc(&quit)).map_err(|e| e.to_string())
}

// ---- pie-menu shortcuts: launch an app or website, lock the screen, screenshot to the clipboard ----

/// Installed apps ({name, path}), sorted by name: the usual app folders plus one level of subfolders
/// (Utilities, vendor folders like "Microsoft Office").
#[tauri::command]
fn list_apps() -> Vec<serde_json::Value> {
    let home = std::env::var("HOME").unwrap_or_default();
    let roots = [
        "/Applications".to_string(),
        "/System/Applications".to_string(),
        format!("{home}/Applications"),
    ];
    let mut apps: Vec<(String, String)> = Vec::new();
    fn scan(dir: &std::path::Path, depth: u8, apps: &mut Vec<(String, String)>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "app") {
                let name = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
                apps.push((name, path.to_string_lossy().to_string()));
            } else if depth > 0 && path.is_dir() {
                scan(&path, depth - 1, apps);
            }
        }
    }
    for root in &roots {
        scan(std::path::Path::new(root), 1, &mut apps);
    }
    apps.sort_by_key(|(name, _)| name.to_lowercase());
    apps.dedup_by(|a, b| a.0 == b.0); // same app in two places: keep the first
    apps.into_iter()
        .map(|(name, path)| serde_json::json!({ "name": name, "path": path }))
        .collect()
}

/// Finder icons for files/apps, as base64 PNGs (96 px; "" where it failed), in the same order.
/// One JXA run draws them all, so a whole list costs one process (~10 ms per icon).
#[tauri::command]
async fn app_icons(paths: Vec<String>) -> Result<Vec<String>, String> {
    const SCRIPT: &str = r#"
ObjC.import('AppKit');
function run(argv) {
  var size = 96, out = [], ws = $.NSWorkspace.sharedWorkspace;
  for (var i = 0; i < argv.length; i++) {
    try {
      var img = ws.iconForFile(argv[i]);
      var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
      $.NSGraphicsContext.saveGraphicsState;
      $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
      img.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationCopy, 1);
      $.NSGraphicsContext.restoreGraphicsState;
      out.push(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0).js);
    } catch (e) { out.push(""); }
  }
  return out.join("\n");
}"#;
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let out = Command::new("osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
        .args(&paths)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).to_string());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut icons: Vec<String> = text.trim_end_matches('\n').split('\n').map(str::to_string).collect();
    icons.resize(paths.len(), String::new());
    Ok(icons)
}

/// Lock the screen right away (like Ctrl-Cmd-Q). Uses the login framework's SACLockScreenImmediate,
/// which needs no Accessibility permission; falls back to sleeping the display.
#[cfg(target_os = "macos")]
fn lock_screen() -> Result<(), String> {
    use std::ffi::{c_char, c_int, c_void, CStr};
    extern "C" {
        fn dlopen(path: *const c_char, mode: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }
    const LOGIN: &CStr = c"/System/Library/PrivateFrameworks/login.framework/Versions/Current/login";
    unsafe {
        let lib = dlopen(LOGIN.as_ptr(), 1 /* RTLD_LAZY */);
        if !lib.is_null() {
            let sym = dlsym(lib, c"SACLockScreenImmediate".as_ptr());
            if !sym.is_null() {
                let lock: extern "C" fn() -> c_int = std::mem::transmute(sym);
                lock();
                return Ok(());
            }
        }
    }
    Command::new("pmset").arg("displaysleepnow").spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn lock_screen() -> Result<(), String> {
    Err("not supported on this platform".into())
}

/// Run a pie-menu shortcut. kind: "app" (target = .app path), "url" (http/https only), "lock",
/// "screenshot" (pick an area, copied to the clipboard, like Ctrl-Shift-Cmd-4).
#[tauri::command]
fn run_shortcut(kind: String, target: Option<String>) -> Result<(), String> {
    let target = target.unwrap_or_default();
    let spawned = match kind.as_str() {
        "app" if target.ends_with(".app") && std::path::Path::new(&target).exists() => {
            Command::new("open").arg("-a").arg(&target).spawn()
        }
        "url" if target.starts_with("https://") || target.starts_with("http://") => {
            Command::new("open").arg(&target).spawn()
        }
        "lock" => return lock_screen(),
        "screenshot" => Command::new("screencapture").args(["-i", "-c"]).spawn(),
        _ => return Err(format!("can't run {kind} shortcut: {target}")),
    };
    spawned.map(|_| ()).map_err(|e| e.to_string())
}

/// Is any app sending sound to the default output device right now? (CoreAudio's "running somewhere":
/// no permission needed, but it can't tell music from a video or a call.)
#[cfg(target_os = "macos")]
#[tauri::command]
fn audio_playing() -> bool {
    use std::ffi::c_void;
    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }
    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyData(
            object: u32, address: *const Address, qualifier_size: u32, qualifier: *const c_void,
            size: *mut u32, data: *mut c_void,
        ) -> i32;
    }
    const fn code(s: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*s)
    }
    const SYSTEM_OBJECT: u32 = 1;
    let get = |object: u32, selector: u32| -> Option<u32> {
        let address = Address { selector, scope: code(b"glob"), element: 0 };
        let (mut value, mut size) = (0u32, 4u32);
        let status = unsafe {
            AudioObjectGetPropertyData(object, &address, 0, std::ptr::null(), &mut size, &mut value as *mut u32 as *mut c_void)
        };
        (status == 0).then_some(value)
    };
    get(SYSTEM_OBJECT, code(b"dOut")) // default output device
        .filter(|&device| device != 0)
        .and_then(|device| get(device, code(b"gone"))) // is running somewhere
        .is_some_and(|running| running != 0)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn audio_playing() -> bool {
    false
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

static RESTART_PENDING: AtomicBool = AtomicBool::new(false);

/// Release builds relaunch the process. Dev builds only reload the webview: under `tauri dev`
/// the process exiting also stops the dev server, so a relaunched binary would have no UI.
fn do_restart(app: &AppHandle) {
    if !RESTART_PENDING.swap(false, Ordering::SeqCst) {
        return; // already handled (frontend answered, or the fallback fired)
    }
    if cfg!(debug_assertions) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.set_ignore_cursor_events(true);
            let _ = win.reload();
        }
    } else {
        app.restart();
    }
}

#[tauri::command]
fn restart_app(app: AppHandle) {
    do_restart(&app);
}

/// Dev menu "Start Over on Next Launch": a marker file next to the save. Nothing happens until the
/// app next starts; then the save moves aside to a timestamped backup (nothing is deleted) and the
/// pet starts from scratch with the entry screen, as on a very first launch.
fn start_over_marker(app: &AppHandle) -> Option<PathBuf> {
    save_path(app).ok().map(|p| p.with_extension("start-over"))
}

struct StartOverItem(CheckMenuItem<Wry>);

fn toggle_start_over(app: &AppHandle, item: &CheckMenuItem<Wry>) {
    let Some(marker) = start_over_marker(app) else { return };
    let armed = !marker.exists();
    let _ = if armed { fs::write(&marker, "") } else { fs::remove_file(&marker) };
    let _ = item.set_checked(marker.exists());
}

/// At launch: if Start Over was armed, put the save aside so this launch is a first launch.
fn apply_start_over(app: &AppHandle) {
    let (Some(marker), Ok(path)) = (start_over_marker(app), save_path(app)) else { return };
    if !marker.exists() {
        return;
    }
    if path.exists() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("save").to_string();
        if fs::rename(&path, path.with_file_name(format!("{stem}-before-start-over-{stamp}.json"))).is_err() {
            return; // keep the marker and try again next launch rather than half-reset
        }
    }
    let _ = fs::remove_file(marker);
}

fn setup_tray(app: &tauri::App) -> tauri::Result<Tray> {
    let stats = (0..STAT_LINES)
        .map(|i| MenuItem::with_id(app, format!("stat{i}"), "…", false, None::<&str>))
        .collect::<tauri::Result<Vec<_>>>()?;
    let refill = MenuItem::with_id(app, "refill", "Refill", true, None::<&str>)?;
    let toss = MenuItem::with_id(app, "toss", "Toss", true, None::<&str>)?;
    let wake = MenuItem::with_id(app, "wake", "Wake up", false, None::<&str>)?;
    let rename = MenuItem::with_id(app, "rename", "New Name", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "Check for Updates…", true, None::<&str>)?;
    let changelog = MenuItem::with_id(app, "changelog", "What’s New…", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "Restart", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let dev = if cfg!(debug_assertions) { Some(dev_menu(app)?) } else { None };

    let mut items: Vec<&dyn IsMenuItem<Wry>> =
        stats.iter().map(|s| s as &dyn IsMenuItem<Wry>).collect();
    items.extend([&sep as &dyn IsMenuItem<Wry>, &refill, &toss, &wake, &rename]);
    if let Some(dev) = &dev {
        items.push(dev);
    }
    items.extend([&sep2 as &dyn IsMenuItem<Wry>, &update, &changelog]);
    items.extend([&restart as &dyn IsMenuItem<Wry>, &quit]);
    let menu = Menu::with_items(app, &items)?;

    TrayIconBuilder::with_id("main")
        .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .icon_as_template(true)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "refill" => {
                let _ = app.emit("tray-refill", ());
            }
            "toss" => {
                let _ = app.emit("tray-toss", ());
            }
            "wake" => {
                let _ = app.emit("tray-wake", ());
            }
            "rename" => {
                let _ = app.emit("tray-rename", ());
            }
            "update" => {
                let _ = app.emit("tray-update", ());
            }
            "changelog" => {
                let _ = app.emit("tray-changelog", ());
            }
            id if id.starts_with("screen:") => {
                if let Ok(i) = id["screen:".len()..].parse::<usize>() {
                    choose_screen(app, i);
                }
            }
            "dev:startOver" => {
                if let Some(item) = app.try_state::<StartOverItem>() {
                    toggle_start_over(app, &item.0);
                }
            }
            id if id.starts_with("dev:") => {
                let _ = app.emit("dev", &id["dev:".len()..]);
            }
            "restart" => {
                // Escape hatch for when the overlay stops taking clicks. Frontend saves then
                // calls restart_app; restart anyway if it doesn't answer (it may be wedged).
                RESTART_PENDING.store(true, Ordering::SeqCst);
                let _ = app.emit("tray-restart", ());
                let app = app.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(1500));
                    do_restart(&app);
                });
            }
            "quit" => {
                // Frontend saves then calls quit_app; exit anyway if it doesn't answer.
                let _ = app.emit("tray-quit", ());
                let app = app.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(1500));
                    app.exit(0);
                });
            }
            _ => {}
        })
        .build(app)?;

    Ok(Tray {
        menu,
        stats,
        refill,
        toss,
        wake,
        rename,
        update,
        changelog,
        restart,
        quit,
    })
}

/// Debug builds only: a "Dev" submenu whose items are sent to the frontend as `dev` events
/// (payload = the part after "dev:"), to replay animations while tuning them.
fn dev_menu(app: &tauri::App) -> tauri::Result<Submenu<Wry>> {
    let item = |id: &str, label: &str| MenuItem::with_id(app, format!("dev:{id}"), label, true, None::<&str>);
    let intro = item("intro", "Replay entry screen")?;
    let drop_in = item("dropIn", "Replay portal drop-in")?;
    let snooze = item("snooze", "Snooze for 10 seconds")?;
    let away = item("away", "Show \"while you were away\"")?;
    let say = item("say", "Say next line")?;
    let whatsnew = item("whatsnew", "Show \"what's new\" button (reloads)")?;
    let coins = item("coins", "+100 coins")?;
    let hungry = item("hungry", "Make hungry (to test feeding)")?;
    let snow = item("snow", "Snow now (with the Santa hat on)")?;
    let sep = PredefinedMenuItem::separator(app)?;
    let reload = item("reload", "Reload")?;
    let armed = start_over_marker(app.handle()).is_some_and(|m| m.exists());
    let start_over = CheckMenuItem::with_id(app, "dev:startOver", "Start Over on Next Launch", true, armed, None::<&str>)?;
    app.manage(StartOverItem(start_over.clone()));
    Submenu::with_items(app, "Dev", true, &[&intro, &drop_in, &snooze, &away, &say, &whatsnew, &coins, &hungry, &snow, &sep, &reload, &start_over])
}

/// Dev-only (PET_DEV_POPUP_MENU=1): pops the tray menu under the tray icon after a few
/// seconds so screenshots can capture it without a real click.
fn dev_popup_menu(app: AppHandle, menu: Menu<Wry>) {
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(4));
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            let win = app2.get_webview_window("main").unwrap();
            let x = app2
                .tray_by_id("main")
                .and_then(|t| t.rect().ok().flatten())
                .map(|r| {
                    r.position
                        .to_logical::<f64>(win.scale_factor().unwrap_or(1.0))
                        .x
                })
                .unwrap_or(0.0);
            let _ = win.popup_menu_at(&menu, tauri::LogicalPosition::new(x, 0.0));
        });
    });
}

// ---- the overlay covers one screen: the primary one, or the one picked in the tray's Screen submenu ----

/// The tray's Screen submenu (only in the menu while 2+ screens are connected) and the picked screen.
struct Screens {
    submenu: Submenu<Wry>,
    shown: AtomicBool,
    /// Picked screen as "name@x,y"; kept while it's unplugged so the pet goes back when it returns.
    chosen: Mutex<Option<String>>,
    /// Keys of the screens listed in the submenu, by item index.
    listed: Mutex<Vec<String>>,
}

/// Screen names as macOS shows them ("DELL P2722HE", "Built-in Retina Display"), by each screen's
/// top-left corner in logical px. Tauri itself only knows "Monitor #<model number>".
type ScreenNames = Vec<((i64, i64), String)>;

#[cfg(target_os = "macos")]
fn screen_names(app: &AppHandle) -> ScreenNames {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSScreen;
    fn collect(mtm: MainThreadMarker) -> ScreenNames {
        let screens = NSScreen::screens(mtm);
        let main_h = screens.firstObject().map_or(0.0, |s| s.frame().size.height);
        screens
            .iter()
            .map(|s| {
                let f = s.frame(); // bottom-left origin, flipped to top-left like CGDisplayBounds
                let top = main_h - f.origin.y - f.size.height;
                ((f.origin.x.round() as i64, top.round() as i64), s.localizedName().to_string())
            })
            .collect()
    }
    if let Some(mtm) = MainThreadMarker::new() {
        return collect(mtm);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = app.run_on_main_thread(move || {
        if let Some(mtm) = MainThreadMarker::new() {
            let _ = tx.send(collect(mtm));
        }
    });
    rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
}

#[cfg(not(target_os = "macos"))]
fn screen_names(_app: &AppHandle) -> ScreenNames {
    Vec::new()
}

/// A screen's top-left corner in logical px (Tauri's position is that times the screen's own scale).
fn logical_corner(m: &Monitor) -> (i64, i64) {
    let (p, k) = (m.position(), m.scale_factor());
    ((f64::from(p.x) / k).round() as i64, (f64::from(p.y) / k).round() as i64)
}

fn display_name(m: &Monitor, names: &ScreenNames) -> String {
    let at = logical_corner(m);
    names
        .iter()
        .find(|(corner, _)| *corner == at)
        .map(|(_, name)| name.clone())
        .or_else(|| m.name().cloned())
        .unwrap_or_else(|| "Screen".into())
}

fn screen_key(m: &Monitor, names: &ScreenNames) -> String {
    let (x, y) = logical_corner(m);
    format!("{}@{x},{y}", display_name(m, names))
}

fn screen_name(key: &str) -> &str {
    key.rsplit_once('@').map_or(key, |(name, _)| name)
}

fn screen_file(app: &AppHandle) -> Option<PathBuf> {
    save_path(app).ok().map(|p| p.with_file_name("screen.txt"))
}

/// The picked screen if it's connected (same name and place, else same name), otherwise the primary one.
fn target_screen(app: &AppHandle, win: &WebviewWindow, names: &ScreenNames) -> Option<Monitor> {
    let chosen = app.state::<Screens>().chosen.lock().unwrap().clone();
    if let Some(key) = chosen {
        let all = win.available_monitors().unwrap_or_default();
        let found = all.iter().find(|m| screen_key(m, names) == key).or_else(|| {
            all.iter().find(|m| display_name(m, names) == screen_name(&key))
        });
        if let Some(m) = found {
            return Some(m.clone());
        }
    }
    win.primary_monitor().ok().flatten()
}

/// Logical px the Dock takes from each edge of the overlay; the pet's floor and walls sit inside them.
struct DockInsets(Mutex<serde_json::Value>);

/// Cover the target screen below the menu bar, Dock area included (so the snooze portal can rise from
/// the real bottom edge and a carried pet can hang over the Dock), and record the Dock's insets.
fn fit_to_screen(app: &AppHandle, win: &WebviewWindow) -> tauri::Result<()> {
    let names = screen_names(app);
    let Some(m) = target_screen(app, win, &names) else { return Ok(()) };
    let (pos, size, work) = (*m.position(), *m.size(), *m.work_area());
    let (right, bottom) = (pos.x + size.width as i32, pos.y + size.height as i32);
    let top = work.position.y; // just below the menu bar (the Dock never sits at the top)
    // Tauri's monitor numbers are physical px at that screen's own scale; a physical position would be
    // read at the window's current scale instead, which is wrong when moving between 1x and 2x screens.
    let k = m.scale_factor();
    let logical = |px: i32| f64::from(px) / k;
    win.set_position(LogicalPosition::new(logical(pos.x), logical(top)))?;
    win.set_size(LogicalSize::new(logical(size.width as i32), logical((bottom - top).max(1))))?;

    let inset = |px: i32| logical(px.max(0));
    let insets = serde_json::json!({
        "left": inset(work.position.x - pos.x),
        "right": inset(right - (work.position.x + work.size.width as i32)),
        "bottom": inset(bottom - (work.position.y + work.size.height as i32)),
    });
    let changed = {
        let state = app.state::<DockInsets>();
        let mut current = state.0.lock().unwrap();
        let changed = *current != insets;
        *current = insets;
        changed
    };
    if changed {
        let _ = app.emit("screen-changed", ()); // Dock moved or resized: the window size may not change
    }
    Ok(())
}

#[tauri::command]
fn dock_insets(insets: State<DockInsets>) -> serde_json::Value {
    insets.0.lock().unwrap().clone()
}

/// The cursor in the overlay's own logical px, top-left origin. AppKit gives the mouse and the window
/// frame in the same global points, so no scale factor or primary-screen height goes into it: those
/// change under the page when a screen is unplugged, and a stale one put the pet's click target
/// somewhere else until restart.
#[tauri::command]
fn cursor_in_window(app: AppHandle, win: WebviewWindow) -> Result<(f64, f64), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::MainThreadMarker;
        use objc2_foundation::{NSPoint, NSRect};
        let ns_window = win.ns_window().map_err(|e| e.to_string())? as usize;
        let read = move || unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            let mouse: NSPoint = objc2::msg_send![objc2::class!(NSEvent), mouseLocation];
            let frame: NSRect = objc2::msg_send![ns_window, frame];
            (mouse.x - frame.origin.x, frame.origin.y + frame.size.height - mouse.y)
        };
        if MainThreadMarker::new().is_some() {
            return Ok(read());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(read());
        })
        .map_err(|e| e.to_string())?;
        rx.recv_timeout(Duration::from_secs(1)).map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        let k = win.scale_factor().map_err(|e| e.to_string())?;
        let c = win.cursor_position().map_err(|e| e.to_string())?;
        let o = win.outer_position().map_err(|e| e.to_string())?;
        Ok((c.x / k - f64::from(o.x) / k, c.y / k - f64::from(o.y) / k))
    }
}

/// The window level `alwaysOnTop` gave the overlay, saved while it's raised over the Dock.
#[cfg(target_os = "macos")]
static NORMAL_LEVEL: Mutex<Option<isize>> = Mutex::new(None);

/// While the pet is carried the overlay goes just above the Dock (level 20), so the pet can hang over it;
/// otherwise it keeps its usual always-on-top level, below the Dock and its magnified icons.
#[tauri::command]
fn set_over_dock(win: WebviewWindow, on: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        const ABOVE_DOCK: isize = 21;
        let ns_window = win.ns_window().map_err(|e| e.to_string())? as usize;
        win.run_on_main_thread(move || unsafe {
            let ns_window = ns_window as *mut objc2::runtime::AnyObject;
            let mut normal = NORMAL_LEVEL.lock().unwrap();
            if on && normal.is_none() {
                let level: isize = objc2::msg_send![ns_window, level];
                *normal = Some(level);
                let _: () = objc2::msg_send![ns_window, setLevel: ABOVE_DOCK];
            } else if let (false, Some(level)) = (on, normal.take()) {
                let _: () = objc2::msg_send![ns_window, setLevel: level];
            }
        })
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (win, on);
    Ok(())
}

/// Rebuild the Screen submenu (a check next to the pet's screen) and show it only with 2+ screens.
fn refresh_screens(app: &AppHandle, win: &WebviewWindow) -> tauri::Result<()> {
    let screens = app.state::<Screens>();
    let all = win.available_monitors().unwrap_or_default();
    let names = screen_names(app);
    let current = target_screen(app, win, &names).map(|m| screen_key(&m, &names));
    for item in screens.submenu.items()? {
        screens.submenu.remove(&item)?;
    }
    let keys: Vec<String> = all.iter().map(|m| screen_key(m, &names)).collect();
    for (i, key) in keys.iter().enumerate() {
        let name = screen_name(key);
        let label = if keys.iter().filter(|k| screen_name(k) == name).count() > 1 {
            format!("{name} ({})", i + 1) // two of the same model
        } else {
            name.to_string()
        };
        let item = CheckMenuItem::with_id(
            app,
            format!("screen:{i}"),
            label.replace('&', "&&"),
            true,
            current.as_deref() == Some(key.as_str()),
            None::<&str>,
        )?;
        screens.submenu.append(&item)?;
    }
    *screens.listed.lock().unwrap() = keys;

    let want = all.len() > 1;
    if want != screens.shown.swap(want, Ordering::SeqCst) {
        let menu = app.state::<Mutex<Tray>>().lock().unwrap().menu.clone();
        if want {
            // just above "Check for Updates…"
            let at = menu.items()?.iter().position(|i| i.id() == "update").unwrap_or(0);
            menu.insert(&screens.submenu, at)?;
        } else {
            menu.remove(&screens.submenu)?;
        }
    }
    Ok(())
}

/// Picked in the Screen submenu: remember it, move the overlay there, and let the pet drop in.
fn choose_screen(app: &AppHandle, i: usize) {
    let Some(win) = app.get_webview_window("main") else { return };
    let screens = app.state::<Screens>();
    let Some(key) = screens.listed.lock().unwrap().get(i).cloned() else { return };
    if let Some(path) = screen_file(app) {
        let _ = fs::write(path, &key);
    }
    *screens.chosen.lock().unwrap() = Some(key);
    let _ = fit_to_screen(app, &win);
    let _ = refresh_screens(app, &win);
    let _ = app.emit("screen-moved", ());
}

/// Fingerprint of the display setup: which screen is primary, every screen's frame, work area and scale.
fn displays_key(win: &WebviewWindow) -> String {
    let primary = win.primary_monitor().ok().flatten().map(|m| *m.position());
    let frames: Vec<String> = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let a = m.work_area();
            format!("{:?} {:?} {:?} {:?} {}", m.position(), m.size(), a.position, a.size, m.scale_factor())
        })
        .collect();
    format!("{primary:?} {}", frames.join(" | "))
}

/// Screen plugged in or out, resolution or scaling changed, Dock moved: refit the overlay and the menu.
/// The webview then gets a resize event and re-lays itself out.
fn watch_displays(app: AppHandle, win: WebviewWindow) {
    thread::spawn(move || {
        let mut last = displays_key(&win);
        loop {
            thread::sleep(Duration::from_secs(2));
            let now = displays_key(&win);
            if now != last {
                last = now;
                let _ = fit_to_screen(&app, &win);
                let _ = refresh_screens(&app, &win);
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory); // no Dock icon

            apply_start_over(app.handle()); // before the page loads the save
            let win = app.get_webview_window("main").expect("main window");
            let chosen = screen_file(app.handle()).and_then(|p| fs::read_to_string(p).ok());
            app.manage(Screens {
                submenu: Submenu::with_id(app, "screens", "Show on Screen", true)?,
                shown: AtomicBool::new(false),
                chosen: Mutex::new(chosen.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())),
                listed: Mutex::new(Vec::new()),
            });
            app.manage(DockInsets(Mutex::new(serde_json::json!({ "left": 0, "right": 0, "bottom": 0 }))));
            fit_to_screen(app.handle(), &win)?;
            win.set_visible_on_all_workspaces(true)?;
            win.set_ignore_cursor_events(true)?;
            win.show()?;

            let tray = setup_tray(app)?;
            if std::env::var("PET_DEV_POPUP_MENU").is_ok() {
                dev_popup_menu(app.handle().clone(), tray.menu.clone());
            }
            app.manage(Mutex::new(tray));
            refresh_screens(app.handle(), &win)?;
            watch_displays(app.handle().clone(), win.clone());
            Ok(())
        })
        .manage(SaveKey::default())
        .invoke_handler(tauri::generate_handler![
            load_save,
            photo::copy_photo,
            photo::save_photo,
            write_save,
            update_tray,
            list_apps,
            app_icons,
            run_shortcut,
            dock_insets,
            set_over_dock,
            cursor_in_window,
            restart_app,
            quit_app,
            audio_playing
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(all(test, target_os = "macos"))]
mod shortcut_tests {
    use super::*;

    #[test]
    fn finds_apps_and_their_icons() {
        let apps = list_apps();
        let calc = apps.iter().find(|a| a["name"] == "Calculator").expect("Calculator is listed");
        let path = calc["path"].as_str().unwrap().to_string();
        let icons = tauri::async_runtime::block_on(app_icons(vec![path, "/nope.app".into()])).unwrap();
        assert_eq!(icons.len(), 2);
        assert!(icons[0].len() > 1000, "a real PNG");
    }

    #[test]
    fn refuses_odd_targets() {
        assert!(run_shortcut("url".into(), Some("file:///etc/passwd".into())).is_err());
        assert!(run_shortcut("app".into(), Some("/bin/sh".into())).is_err());
        assert!(run_shortcut("rm".into(), None).is_err());
    }
}
