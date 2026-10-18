use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::MutexGuard;

use tauri::{AppHandle, Manager, Window};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::grants::{GrantTable, Grants, Op};

pub fn read_text(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    String::from_utf8(bytes).map_err(|_| format!("{} is not valid UTF-8 text.", path.display()))
}

/// Atomic write: unique temp file in the target's directory, fsync, rename over the target.
/// Follows symlinks (writes the real file) and keeps the original permissions.
pub fn write_text(path: &Path, contents: &str) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("Could not save {}: {e}", path.display());
    let is_symlink = fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false);
    let target: PathBuf = match fs::canonicalize(path) {
        Ok(t) => t,
        // A symlink whose target vanished: never replace the link with a regular file.
        Err(_) if is_symlink => {
            return Err(format!("Could not save {}: the symlink's target no longer exists.", path.display()))
        }
        Err(_) => path.to_path_buf(), // genuinely new file
    };
    // Rename only needs a writable folder, so respect the file's own read-only bit explicitly.
    if fs::metadata(&target).is_ok_and(|m| m.permissions().readonly()) {
        return Err(format!("Could not save {}: the file is read-only.", path.display()));
    }
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));

    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(fail)?;
    tmp.write_all(contents.as_bytes()).map_err(fail)?;
    tmp.as_file().sync_all().map_err(fail)?;
    let perms = match fs::metadata(&target) {
        Ok(meta) => meta.permissions(),
        // New file: NamedTempFile is 0600; use a normal document mode.
        Err(_) => {
            use std::os::unix::fs::PermissionsExt;
            fs::Permissions::from_mode(0o644)
        }
    };
    fs::set_permissions(tmp.path(), perms).map_err(fail)?;
    tmp.persist(&target).map_err(|e| fail(e.error))?;
    Ok(())
}

/// Read `path` if the grant table allows it, via its canonical form.
pub fn read_granted(grants: &GrantTable, path: &Path) -> Result<String, String> {
    read_text(&grants.check(path, Op::Read)?)
}

/// Write `path` if the grant table allows it; returns the document's new path, `realpath` of the
/// written file (saving onto a symlink yields its target).
pub fn write_granted(grants: &GrantTable, path: &Path, contents: &str) -> Result<PathBuf, String> {
    let target = grants.check(path, Op::Write)?;
    write_text(&target, contents)?;
    Ok(fs::canonicalize(&target).unwrap_or(target))
}

fn table(app: &AppHandle) -> MutexGuard<'_, GrantTable> {
    app.state::<Grants>().inner().0.lock().unwrap()
}

#[tauri::command]
pub async fn read_file(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_granted(&table(&app), Path::new(&path)))
        .await
        .map_err(|e| format!("Could not read file: {e}"))?
}

#[tauri::command]
pub async fn write_file(app: AppHandle, path: String, contents: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_granted(&table(&app), Path::new(&path), &contents).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Could not save file: {e}"))?
}

const MD_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "txt"];

/// Grant the path the user picked; returns its canonical form, or None if they cancelled.
fn grant_picked(app: &AppHandle, picked: Option<FilePath>) -> Result<Option<String>, String> {
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| format!("Unsupported file location: {e}"))?;
    let canon = table(app).grant(&path).map_err(|e| format!("Could not use {}: {e}", path.display()))?;
    Ok(Some(canon.to_string_lossy().into_owned()))
}

/// Open panel shown by Rust (so the webview can't pick the path): grants and returns the
/// canonical path of the chosen file.
#[tauri::command]
pub async fn pick_open_path(app: AppHandle, window: Window) -> Result<Option<String>, String> {
    let dialog = window.dialog().file().set_parent(&window).add_filter("Markdown", MD_EXTENSIONS);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| format!("Open dialog failed: {e}"))?;
    grant_picked(&app, picked)
}

/// Save panel shown by Rust, pre-filled from `suggested` (a hint only; the user confirms the
/// location): grants and returns the canonical path to write.
#[tauri::command]
pub async fn pick_save_path(app: AppHandle, window: Window, suggested: String) -> Result<Option<String>, String> {
    let mut dialog = window.dialog().file().set_parent(&window).add_filter("Markdown", MD_EXTENSIONS);
    let suggested = Path::new(&suggested);
    if let Some(dir) = suggested.parent().filter(|d| d.is_absolute()) {
        dialog = dialog.set_directory(dir);
    }
    if let Some(name) = suggested.file_name() {
        dialog = dialog.set_file_name(name.to_string_lossy());
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| format!("Save dialog failed: {e}"))?;
    grant_picked(&app, picked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn roundtrip(bytes: &[u8]) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, bytes).unwrap();
        let text = read_text(&p).unwrap();
        write_text(&p, &text).unwrap();
        assert_eq!(fs::read(&p).unwrap(), bytes);
    }

    #[test]
    fn roundtrips_bytes_exactly() {
        roundtrip(b"# a\nb\n");
        roundtrip(b"# a\r\nb\r\n");
        roundtrip(b"# a\rb\r");
        roundtrip(b"mixed\r\nends\nhere\r");
        roundtrip(b"\xEF\xBB\xBF# bom\n");
        roundtrip(b"no final newline");
        roundtrip(b"");
    }

    #[test]
    fn rejects_non_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("bin.md");
        fs::write(&p, [0xff, 0xfe, 0x00]).unwrap();
        let err = read_text(&p).unwrap_err();
        assert!(err.contains("not valid UTF-8"), "{err}");
    }

    #[test]
    fn missing_file_is_an_error() {
        let err = read_text(Path::new("/nonexistent/x.md")).unwrap_err();
        assert!(err.contains("Could not read"), "{err}");
    }

    #[test]
    fn write_into_missing_dir_fails() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("gone/x.md");
        let err = write_text(&p, "x").unwrap_err();
        assert!(err.contains("Could not save"), "{err}");
        assert!(!dir.path().join("gone").exists());
    }

    #[test]
    fn failed_write_leaves_no_temp_and_keeps_original() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let res = write_text(&p, "new");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(res.is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn write_preserves_permissions_and_leaves_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
        write_text(&p, "new").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn read_only_file_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("ro.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        let err = write_text(&p, "new").unwrap_err();
        assert!(err.contains("read-only"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn new_file_gets_default_mode_644() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("new.md");
        write_text(&p, "x").unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o644);
    }

    #[test]
    fn dangling_symlink_is_an_error_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link.md");
        std::os::unix::fs::symlink(dir.path().join("gone.md"), &link).unwrap();
        let err = write_text(&link, "x").unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }

    #[test]
    fn write_through_symlink_updates_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.md");
        let link = dir.path().join("link.md");
        fs::write(&target, "old").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        write_text(&link, "new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }
}
