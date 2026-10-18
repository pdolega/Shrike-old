use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime, Window};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::grants::{Checked, FileId, Grants, Op};

fn decode(bytes: Vec<u8>, path: &Path) -> Result<String, String> {
    String::from_utf8(bytes).map_err(|_| format!("{} is not valid UTF-8 text.", path.display()))
}

/// Atomic write to exactly `target`, resolving nothing: unique temp file in its directory, fsync,
/// rename over it, keeping its permissions. The rename replaces whatever directory entry is there
/// (a symlink swapped in after the check is replaced, never followed). `shown` is for messages.
/// Returns the written file's identity.
fn write_at(target: &Path, contents: &str, shown: &Path) -> Result<FileId, String> {
    let fail = |e: std::io::Error| format!("Could not save {}: {e}", shown.display());
    let existing = fs::symlink_metadata(target).ok();
    // Rename only needs a writable folder, so respect the file's own read-only bit explicitly.
    if existing.as_ref().is_some_and(|m| m.permissions().readonly()) {
        return Err(format!("Could not save {}: the file is read-only.", shown.display()));
    }
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));

    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(fail)?;
    tmp.write_all(contents.as_bytes()).map_err(fail)?;
    tmp.as_file().sync_all().map_err(fail)?;
    let perms = match existing {
        Some(meta) => meta.permissions(),
        // New file: NamedTempFile is 0600; use a normal document mode.
        None => {
            use std::os::unix::fs::PermissionsExt;
            fs::Permissions::from_mode(0o644)
        }
    };
    fs::set_permissions(tmp.path(), perms).map_err(fail)?;
    let meta = tmp.as_file().metadata().map_err(fail)?;
    tmp.persist(target).map_err(|e| fail(e.error))?;
    Ok((meta.dev(), meta.ino()))
}

/// Read the file the check saw: open without following a final symlink and require the same
/// (device, inode) as at check time, then read from that descriptor. Residual (out of scope): a
/// same-uid process swapping a *parent directory* between check and open; the webview can't.
pub fn read_checked(c: &Checked) -> Result<String, String> {
    let shown = c.path.display();
    let changed = || format!("Could not read {shown}: the file changed while opening it.");
    let mut f = match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&c.path) {
        Ok(f) => f,
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return Err(changed()),
        Err(e) => return Err(format!("Could not read {shown}: {e}")),
    };
    let meta = f.metadata().map_err(|e| format!("Could not read {shown}: {e}"))?;
    if c.id != Some((meta.dev(), meta.ino())) {
        return Err(changed());
    }
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).map_err(|e| format!("Could not read {shown}: {e}"))?;
    decode(bytes, &c.path)
}

/// Write the checked canonical path itself (no re-resolution), so a target swapped for a symlink
/// after the check gets replaced and the symlink's (ungranted) target is never written.
pub fn write_checked(c: &Checked, contents: &str) -> Result<FileId, String> {
    write_at(&c.path, contents, &c.path)
}

/// Read `path` if granted. The grant lock is released before any I/O.
pub fn read_granted(grants: &Grants, path: &Path) -> Result<String, String> {
    read_checked(&grants.check(path, Op::Read)?)
}

/// Write `path` if granted; returns the document's new path, `realpath` of the written file
/// (saving onto a symlink yields its target).
pub fn write_granted(grants: &Grants, path: &Path, contents: &str) -> Result<PathBuf, String> {
    let checked = grants.check(path, Op::Write)?;
    let written = write_checked(&checked, contents)?;
    Ok(grants.grant_written(&checked.path, written))
}

#[tauri::command]
pub async fn read_file<R: Runtime>(app: AppHandle<R>, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_granted(&app.state::<Grants>(), Path::new(&path)))
        .await
        .map_err(|e| format!("Could not read file: {e}"))?
}

#[tauri::command]
pub async fn write_file<R: Runtime>(app: AppHandle<R>, path: String, contents: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_granted(&app.state::<Grants>(), Path::new(&path), &contents).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Could not save file: {e}"))?
}

const MD_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "txt"];

/// Grant the path the user picked; returns its canonical form, or None if they cancelled.
fn grant_picked(grants: &Grants, picked: Option<FilePath>) -> Result<Option<String>, String> {
    let Some(picked) = picked else { return Ok(None) };
    let path = picked.into_path().map_err(|e| format!("Unsupported file location: {e}"))?;
    let canon = grants.grant(&path).map_err(|e| format!("Could not use {}: {e}", path.display()))?;
    Ok(Some(canon.to_string_lossy().into_owned()))
}

/// Open panel shown by Rust (so the webview can't pick the path): grants and returns the
/// canonical path of the chosen file.
#[tauri::command]
pub async fn pick_open_path<R: Runtime>(app: AppHandle<R>, window: Window<R>) -> Result<Option<String>, String> {
    let dialog = window.dialog().file().set_parent(&window).add_filter("Markdown", MD_EXTENSIONS);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| format!("Open dialog failed: {e}"))?;
    grant_picked(&app.state::<Grants>(), picked)
}

/// Save panel shown by Rust: grants and returns the canonical path to write. `suggested` (the
/// current document path or "Untitled.md") is a hint; see [`Grants::save_panel_start`].
#[tauri::command]
pub async fn pick_save_path<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    suggested: String,
) -> Result<Option<String>, String> {
    let mut dialog = window.dialog().file().set_parent(&window).add_filter("Markdown", MD_EXTENSIONS);
    let (dir, name) = app.state::<Grants>().save_panel_start(&suggested);
    if let Some(dir) = dir {
        dialog = dialog.set_directory(dir);
    }
    if let Some(name) = name {
        dialog = dialog.set_file_name(name);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| format!("Save dialog failed: {e}"))?;
    grant_picked(&app.state::<Grants>(), picked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    /// Grants for exactly `p`.
    fn granting(p: &Path) -> Grants {
        let g = Grants::default();
        g.grant(p).unwrap();
        g
    }

    fn roundtrip(bytes: &[u8]) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, bytes).unwrap();
        let g = granting(&p);
        let text = read_granted(&g, &p).unwrap();
        write_granted(&g, &p, &text).unwrap();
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
        let err = read_granted(&granting(&p), &p).unwrap_err();
        assert!(err.contains("not valid UTF-8"), "{err}");
    }

    #[test]
    fn missing_granted_file_is_a_read_error() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.md");
        let err = read_granted(&granting(&p), &p).unwrap_err();
        assert!(err.contains("Could not read") && err.contains("No such file"), "{err}");
    }

    #[test]
    fn write_into_missing_dir_fails() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("gone/x.md");
        let err = write_at(&p, "x", &p).unwrap_err();
        assert!(err.contains("Could not save"), "{err}");
        assert!(!dir.path().join("gone").exists());
    }

    #[test]
    fn failed_write_leaves_no_temp_and_keeps_original() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        let g = granting(&p);
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let res = write_granted(&g, &p, "new");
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
        write_granted(&granting(&p), &p, "new").unwrap();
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
        let err = write_granted(&granting(&p), &p, "new").unwrap_err();
        assert!(err.contains("read-only"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn new_file_gets_default_mode_644() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("new.md");
        write_granted(&granting(&p), &p, "x").unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o644);
    }

    #[test]
    fn dangling_symlink_is_an_error_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link.md");
        symlink(dir.path().join("gone.md"), &link).unwrap();
        assert!(Grants::default().grant(&link).is_err());
        assert!(write_granted(&Grants::default(), &link, "x").is_err());
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }

    #[test]
    fn write_through_symlink_updates_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.md");
        let link = dir.path().join("link.md");
        fs::write(&target, "old").unwrap();
        symlink(&target, &link).unwrap();
        write_granted(&granting(&link), &link, "new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }

    // --- Check bound to the file actually used (symlink swapped in between check and I/O). ---

    fn canon_dir() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = fs::canonicalize(d.path()).unwrap();
        (d, p)
    }

    /// Replace `at` with a symlink to `to` (as an attacker racing the check would).
    fn swap_to_symlink(at: &Path, to: &Path) {
        fs::remove_file(at).unwrap();
        symlink(to, at).unwrap();
    }

    #[test]
    fn read_after_check_rejects_symlink_swapped_in() {
        let (_d, dir) = canon_dir();
        let granted = dir.join("granted.md");
        let secret = dir.join("secret.md");
        fs::write(&granted, "ok").unwrap();
        fs::write(&secret, "secret").unwrap();
        let checked = granting(&granted).check(&granted, Op::Read).unwrap();
        swap_to_symlink(&granted, &secret);
        let err = read_checked(&checked).unwrap_err();
        assert!(err.contains("changed"), "{err}");
    }

    #[test]
    fn read_after_check_rejects_any_symlink_at_checked_path() {
        // Even one leading back to the checked file: the canonical path must be the file itself.
        let (_d, dir) = canon_dir();
        let granted = dir.join("granted.md");
        let moved = dir.join("moved.md");
        fs::write(&granted, "ok").unwrap();
        let checked = granting(&granted).check(&granted, Op::Read).unwrap();
        fs::rename(&granted, &moved).unwrap(); // same inode as checked
        symlink(&moved, &granted).unwrap();
        let err = read_checked(&checked).unwrap_err();
        assert!(err.contains("changed"), "{err}");
    }

    #[test]
    fn read_after_check_rejects_different_file_swapped_in() {
        let (_d, dir) = canon_dir();
        let granted = dir.join("granted.md");
        let secret = dir.join("secret.md");
        fs::write(&granted, "ok").unwrap();
        fs::write(&secret, "secret").unwrap();
        let checked = granting(&granted).check(&granted, Op::Read).unwrap();
        fs::remove_file(&granted).unwrap();
        fs::hard_link(&secret, &granted).unwrap(); // a regular file, but not the one checked
        let err = read_checked(&checked).unwrap_err();
        assert!(err.contains("changed"), "{err}");
    }

    #[test]
    fn write_after_check_replaces_swapped_symlink_not_its_target() {
        let (_d, dir) = canon_dir();
        let granted = dir.join("granted.md");
        let secret = dir.join("secret.md");
        fs::write(&granted, "ok").unwrap();
        fs::write(&secret, "secret").unwrap();
        let checked = granting(&granted).check(&granted, Op::Write).unwrap();
        swap_to_symlink(&granted, &secret);
        write_checked(&checked, "new").unwrap();
        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
        assert!(!fs::symlink_metadata(&granted).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&granted).unwrap(), "new");
    }

    // --- The real commands, over Tauri's mock IPC, with the app's own handler table. ---

    fn invoke(grants: Grants, cmd: &str, body: serde_json::Value) -> Result<serde_json::Value, serde_json::Value> {
        let app = mock_builder().manage(grants).invoke_handler(crate::handlers()).build(mock_context(noop_assets())).unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let req = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(&webview, req).map(|b| b.deserialize::<serde_json::Value>().unwrap())
    }

    #[test]
    fn read_file_command_rejects_ungranted_and_reads_granted() {
        let (_d, dir) = canon_dir();
        let p = dir.join("a.md");
        fs::write(&p, "secret").unwrap();
        let err = invoke(Grants::default(), "read_file", serde_json::json!({ "path": p })).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        let ok = invoke(granting(&p), "read_file", serde_json::json!({ "path": p })).unwrap();
        assert_eq!(ok, "secret");
    }

    #[test]
    fn write_file_command_rejects_ungranted_and_returns_realpath() {
        let (_d, dir) = canon_dir();
        let real = dir.join("real.md");
        let link = dir.join("notes.md");
        fs::write(&real, "old").unwrap();
        symlink(&real, &link).unwrap();
        let body = serde_json::json!({ "path": link, "contents": "new" });
        let err = invoke(Grants::default(), "write_file", body.clone()).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        assert_eq!(fs::read_to_string(&real).unwrap(), "old");
        let ok = invoke(granting(&link), "write_file", body).unwrap();
        assert_eq!(ok, real.to_string_lossy().as_ref());
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
    }

    #[test]
    fn picked_existing_file_registers_read_and_write_access() {
        let (_d, dir) = canon_dir();
        let real = dir.join("real.md");
        let link = dir.join("notes.md");
        fs::write(&real, "old").unwrap();
        symlink(&real, &link).unwrap();
        let grants = Grants::default();
        let picked = grant_picked(&grants, Some(FilePath::Path(link))).unwrap().unwrap();
        assert_eq!(picked, real.to_string_lossy());
        assert_eq!(read_granted(&grants, Path::new(&picked)).unwrap(), "old");
        assert_eq!(write_granted(&grants, Path::new(&picked), "new").unwrap(), real);
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
    }

    #[test]
    fn picked_new_save_path_registers_write_access() {
        let (_d, dir) = canon_dir();
        let new = dir.join("new.md");
        let grants = Grants::default();
        let picked = grant_picked(&grants, Some(FilePath::Path(new.clone()))).unwrap().unwrap();
        assert_eq!(picked, new.to_string_lossy());
        assert!(!new.exists());
        assert_eq!(write_granted(&grants, Path::new(&picked), "saved").unwrap(), new);
        assert_eq!(read_granted(&grants, &new).unwrap(), "saved");
    }
}
