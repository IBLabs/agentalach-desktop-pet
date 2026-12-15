#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "macos")]
    migrate_bundle_name();
    desktop_pet_lib::run()
}

// The updater replaces the contents at the existing path. Spotlight uses the outer
// directory name, so older installs still appear as "Desktop Pet" after an update.
#[cfg(target_os = "macos")]
fn migrate_bundle_name() {
    use std::os::unix::process::CommandExt;
    use std::path::Path;

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let old = Path::new("/Applications/Desktop Pet.app");
    let new = Path::new("/Applications/Agentalach.app");
    let binary = "Contents/MacOS/desktop-pet";
    if exe != old.join(binary) || !matches!(new.try_exists(), Ok(false)) {
        return;
    }
    if std::fs::rename(old, new).is_err() {
        return; // No write access to Applications. Keep running from the original path.
    }
    // Start Tauri with the new executable path for future updates and restarts.
    let err = std::process::Command::new(new.join(binary))
        .args(std::env::args_os().skip(1))
        .exec();
    eprintln!("Could not relaunch Agentalach: {err}");
    let _ = std::fs::rename(new, old);
}
