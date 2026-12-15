use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager,
};

fn png<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
    match request.body() {
        InvokeBody::Raw(bytes) if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(bytes),
        _ => Err("Expected a PNG".into()),
    }
}

#[tauri::command]
pub fn copy_photo(request: Request<'_>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return copy_png(
        &objc2_app_kit::NSPasteboard::generalPasteboard(),
        png(&request)?,
    );
    #[cfg(not(target_os = "macos"))]
    Err("Copy requires macOS".into())
}

#[cfg(target_os = "macos")]
fn copy_png(board: &objc2_app_kit::NSPasteboard, bytes: &[u8]) -> Result<(), String> {
    let data = objc2_foundation::NSData::with_bytes(bytes);
    board.clearContents();
    // AppKit exports the PNG type as an immutable NSString constant.
    if board.setData_forType(Some(&data), unsafe { objc2_app_kit::NSPasteboardTypePNG }) {
        Ok(())
    } else {
        Err("Could not copy photo".into())
    }
}

#[tauri::command]
pub fn save_photo(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let bytes = png(&request)?;
    let directory = app.path().download_dir().map_err(|e| e.to_string())?;
    save_png(&directory, bytes)
}

fn save_png(directory: &std::path::Path, bytes: &[u8]) -> Result<String, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    let name = format!("Agentalach-{}.png", stamp.as_millis());
    let path = directory.join(&name);
    let mut file = std::fs::File::create_new(&path).map_err(|e| e.to_string())?;
    if let Err(e) = file.write_all(bytes) {
        let _ = std::fs::remove_file(path);
        return Err(e.to_string());
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    const IMAGE: &[u8] = include_bytes!("../icons/32x32.png");

    #[test]
    fn saves_png_unchanged() {
        let dir = std::env::temp_dir();
        let name = save_png(&dir, IMAGE).unwrap();
        assert!(name.ends_with(".png"));
        let path = dir.join(name);
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(bytes, IMAGE);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn copies_png_unchanged() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
        // A private pasteboard leaves the player's clipboard untouched.
        let board = NSPasteboard::pasteboardWithUniqueName();
        copy_png(&board, IMAGE).unwrap();
        let bytes = board.dataForType(unsafe { NSPasteboardTypePNG }).unwrap();
        assert_eq!(bytes.to_vec(), IMAGE);
    }
}
