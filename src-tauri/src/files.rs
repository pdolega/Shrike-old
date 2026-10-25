use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Window};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::grants::{parent_dir, sidecar_of, Checked, FileId, Grants, Op};
use crate::sidecar::{self, SidecarRead};

fn decode(bytes: Vec<u8>, path: &Path) -> Result<String, String> {
    String::from_utf8(bytes).map_err(|_| format!("{} is not valid UTF-8 text.", path.display()))
}

/// The file's identity and modification state, (device, inode, mtime in ns, size), recorded when
/// we read or wrote it. Opaque to the frontend, which hands it back with the next save of that
/// path; a string because inode and mtime-in-ns don't fit a JS number.
pub(crate) fn baseline(m: &fs::Metadata) -> String {
    format!("{}:{}:{}.{:09}:{}", m.dev(), m.ino(), m.mtime(), m.mtime_nsec(), m.size())
}

/// A text file as read, with the baseline its next save is checked against and its sidecar (#13).
#[derive(Serialize, Debug)]
pub struct Loaded {
    pub text: String,
    pub baseline: String,
    pub sidecar: SidecarRead,
}

/// Why a checked save didn't write: the file at the target no longer matches the baseline.
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Conflict {
    Changed,
    Deleted,
}

/// What a save did. `Saved`: the document's new path (as the frontend stores it) and its baseline;
/// `sidecar_error`: the text was written but its sidecar (#13) wasn't, so the document isn't saved.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum Written {
    Saved {
        path: String,
        baseline: String,
        #[serde(rename = "sidecarError", skip_serializing_if = "Option::is_none")]
        sidecar_error: Option<String>,
    },
    Changed,
    Deleted,
}

impl From<Conflict> for Written {
    fn from(c: Conflict) -> Self {
        match c {
            Conflict::Changed => Written::Changed,
            Conflict::Deleted => Written::Deleted,
        }
    }
}

/// A write's result: the written file's identity and baseline, or why a checked write didn't run.
type WriteOutcome = Result<(FileId, String), Conflict>;

/// The directory entry at `target`, not following a symlink (one swapped in is a change); None if
/// there is none.
fn entry(target: &Path) -> std::io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(target) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// How `entry` differs from the `expected` baseline, if it does.
fn conflict(entry: Option<&fs::Metadata>, expected: &str) -> Option<Conflict> {
    match entry {
        None => Some(Conflict::Deleted),
        Some(m) => (baseline(m) != expected).then_some(Conflict::Changed),
    }
}

/// Atomic write to exactly `target`, resolving nothing: unique temp file in its directory, fsync,
/// rename over it, keeping its permissions. The rename replaces whatever directory entry is there
/// (a symlink swapped in after the check is replaced, never followed). With `expected`, the entry
/// at `target` is compared with that baseline first (so a changed file prompts even if it is now
/// read-only: Reload still works) and again just before the rename; a mismatch writes nothing.
/// Residual: a change between that last check and the rename is overwritten (closing it needs
/// locking; out of scope). Returns the written file's identity and baseline.
fn write_at(target: &Path, contents: &str, expected: Option<&str>) -> Result<WriteOutcome, String> {
    write_at_mode(target, contents, expected, |existing| existing.unwrap_or_else(crate::umask::new_file_mode))
}

/// [`write_at`] with the written file's mode chosen by `mode` from the existing file's (None: a
/// new file). `write_at` keeps the existing mode, [`crate::umask::new_file_mode`] for a new file.
pub(crate) fn write_at_mode(
    target: &Path,
    contents: &str,
    expected: Option<&str>,
    mode: impl FnOnce(Option<u32>) -> u32,
) -> Result<WriteOutcome, String> {
    write_at_with(target, contents, expected, mode, || {}, |tmp, target| tmp.persist(target))
}

/// The rename step of a save: `NamedTempFile::persist`, or (tests) persist plus another process's
/// write landing before persist even returns.
type PersistResult = Result<fs::File, tempfile::PersistError>;

/// [`write_at`] with its test seams: `before_rename` runs once the temp file is ready (before the
/// final check); `persist` does the rename. `write_at` passes a no-op and the real persist.
fn write_at_with(
    target: &Path,
    contents: &str,
    expected: Option<&str>,
    mode: impl FnOnce(Option<u32>) -> u32,
    before_rename: impl FnOnce(),
    persist: impl FnOnce(tempfile::NamedTempFile, &Path) -> PersistResult,
) -> Result<WriteOutcome, String> {
    let fail = |e: std::io::Error| format!("Could not save {}: {e}", target.display());
    let existing = entry(target).map_err(fail)?;
    if let Some(c) = expected.and_then(|e| conflict(existing.as_ref(), e)) {
        return Ok(Err(c));
    }
    // Rename only needs a writable folder, so respect the file's own read-only bit explicitly.
    if existing.as_ref().is_some_and(|m| m.permissions().readonly()) {
        return Err(format!("Could not save {}: the file is read-only.", target.display()));
    }
    let dir = parent_dir(target);

    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(fail)?;
    tmp.write_all(contents.as_bytes()).map_err(fail)?;
    tmp.as_file().sync_all().map_err(fail)?;
    // NamedTempFile is 0600: give it the chosen mode (by default the existing file's, or the umask's).
    let perms = {
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(mode(existing.as_ref().map(|m| m.permissions().mode() & 0o7777)))
    };
    tmp.as_file().set_permissions(perms).map_err(fail)?;
    // The temp file's own state, before the rename (which keeps dev/ino/mtime/size): stat after it
    // could absorb an in-place write landing right after our rename into the next save's baseline.
    let meta = tmp.as_file().metadata().map_err(fail)?;
    before_rename();
    if let Some(expected) = expected {
        if let Some(c) = conflict(entry(target).map_err(fail)?.as_ref(), expected) {
            return Ok(Err(c)); // the temp file is removed on drop
        }
    }
    persist(tmp, target).map_err(|e| fail(e.error))?;
    Ok(Ok(((meta.dev(), meta.ino()), baseline(&meta))))
}

/// Read the file the check saw: open without following a final symlink and require the same
/// (device, inode) as at check time, then read from that descriptor. Residual (out of scope): a
/// same-uid process swapping a *parent directory* between check and open; the webview can't.
/// The baseline is taken before reading, so a write racing the read makes the next save prompt.
/// Then the file's sidecar (#13), which never fails the read.
pub fn read_checked(c: &Checked) -> Result<Loaded, String> {
    let shown = c.path.display();
    let fail = |e: std::io::Error| format!("Could not read {shown}: {e}");
    let changed = || format!("Could not read {shown}: the file changed while opening it.");
    let mut f = match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&c.path) {
        Ok(f) => f,
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return Err(changed()),
        Err(e) => return Err(fail(e)),
    };
    let meta = f.metadata().map_err(fail)?;
    if c.id != Some((meta.dev(), meta.ino())) {
        return Err(changed());
    }
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).map_err(fail)?;
    let text = decode(bytes, &c.path)?;
    let sidecar = sidecar::read_beside(&c.path, text.as_bytes());
    Ok(Loaded { text, baseline: baseline(&meta), sidecar })
}

/// Write the checked canonical path itself (no re-resolution), so a target swapped for a symlink
/// after the check gets replaced and the symlink's (ungranted) target is never written.
pub fn write_checked(c: &Checked, contents: &str, expected: Option<&str>) -> Result<WriteOutcome, String> {
    write_at(&c.path, contents, expected)
}

/// Read `path` if granted. The grant lock is released before any I/O.
pub fn load_granted(grants: &Grants, path: &Path) -> Result<Loaded, String> {
    read_checked(&grants.check(path, Op::Read)?)
}

/// Write `path` if granted, unless `expected` is given and the file there no longer matches it.
/// Saved: the document's new path, `realpath` of the written file (saving onto a symlink yields
/// its target), and its baseline. Then, only once the text is written, its sidecar (#13) holds
/// `sidecar` (None: left alone); a sidecar failure is reported in `Saved`, never undoes the text.
pub fn save_granted(
    grants: &Grants,
    path: &Path,
    contents: &str,
    expected: Option<&str>,
    sidecar: Option<&[serde_json::Value]>,
) -> Result<Written, String> {
    let checked = grants.check(path, Op::Write)?;
    Ok(match write_checked(&checked, contents, expected)? {
        Ok((id, baseline)) => {
            let sidecar_error = sidecar.and_then(|entries| {
                // The sidecar is no more readable than the document just written.
                let mode = fs::symlink_metadata(&checked.path).map_or(0o600, |m| m.mode());
                sidecar_of(&checked).and_then(|p| sidecar::write(&p, entries, contents.as_bytes(), mode)).err()
            });
            let path = grants.grant_written(&checked.path, id).to_string_lossy().into_owned();
            Written::Saved { path, baseline, sidecar_error }
        }
        Err(c) => c.into(),
    })
}

/// Test shorthand: [`load_granted`]'s text.
#[cfg(test)]
pub fn read_granted(grants: &Grants, path: &Path) -> Result<String, String> {
    load_granted(grants, path).map(|l| l.text)
}

/// Test shorthand: unchecked [`save_granted`], returning the document's new path.
#[cfg(test)]
pub fn write_granted(grants: &Grants, path: &Path, contents: &str) -> Result<std::path::PathBuf, String> {
    match save_granted(grants, path, contents, None, None)? {
        Written::Saved { path, .. } => Ok(path.into()),
        other => panic!("unchecked save reported {other:?}"),
    }
}

#[tauri::command]
pub async fn read_file<R: Runtime>(app: AppHandle<R>, path: String) -> Result<Loaded, String> {
    tauri::async_runtime::spawn_blocking(move || load_granted(&app.state::<Grants>(), Path::new(&path)))
        .await
        .map_err(|e| format!("Could not read file: {e}"))?
}

/// `baseline`: what the frontend last read or wrote at `path`, when saving to that same path;
/// null (Save As elsewhere, Untitled, or Overwrite chosen at the prompt) writes unchecked.
/// `sidecar`: the #13 entries the document's sidecar must hold after the save (null: untouched).
#[tauri::command]
pub async fn write_file<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    contents: String,
    baseline: Option<String>,
    sidecar: Option<Vec<serde_json::Value>>,
) -> Result<Written, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_granted(&app.state::<Grants>(), Path::new(&path), &contents, baseline.as_deref(), sidecar.as_deref())
    })
    .await
    .map_err(|e| format!("Could not save file: {e}"))?
}

/// The extensions Shrike opens (Open/Save panels; MCP `open_file`).
pub(crate) const MD_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "txt"];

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
    use crate::grants::tests::dir;
    use std::os::unix::fs::{symlink, PermissionsExt};

    /// `p`'s permission bits.
    fn mode(p: &Path) -> u32 {
        fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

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
        let err = write_at(&p, "x", None).unwrap_err();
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
    fn new_file_gets_the_umask_mode() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("new.md");
        write_granted(&granting(&p), &p, "x").unwrap();
        assert_eq!(mode(&p), crate::umask::new_file_mode());
    }

    /// The umask is per process and read once: each mask is tried in a child process running only
    /// [`umask_child`] (all started at once, then awaited).
    #[test]
    fn new_files_honour_the_umask() {
        let masks = ["077", "027", "022", "002", "000", "007", "277"];
        let children: Vec<_> = masks.iter().map(|m| crate::test_child::spawn("files::tests::umask_child", ("SHRIKE_UMASK_CHILD", m))).collect();
        for (mask, child) in masks.iter().zip(children) {
            crate::test_child::check(child, &format!("umask {mask}"));
        }
    }

    #[test]
    #[ignore = "run by new_files_honour_the_umask in its own process"]
    fn umask_child() {
        let Some(mask) = crate::umask::child_mask() else { return };
        // Before the mask: under one removing owner bits (0277) the folder would be unwritable.
        let dir = tempfile::tempdir().unwrap();
        // SAFETY: this process runs only this test, on one thread.
        unsafe { libc::umask(mask as libc::mode_t) };
        crate::umask::init();
        let want = 0o666 & !mask; // 0277 → 0400: owner bits removed by the umask stay removed

        // A new document and its new sidecar: as the umask allows.
        let p = dir.path().join("new.md");
        let g = granting(&p);
        assert_eq!(sidecar_error(save_granted(&g, &p, "x", None, Some(&entries())).unwrap()), None);
        assert_eq!(mode(&p), want);
        assert_eq!(mode(&dir.path().join(".new.md.shrike.json")), want);

        // An existing document keeps its mode, even one looser than the umask allows; its new
        // sidecar is never looser than the document nor than the umask (#13 rule kept).
        let old = dir.path().join("old.md");
        fs::write(&old, "a").unwrap();
        fs::set_permissions(&old, fs::Permissions::from_mode(0o664)).unwrap();
        save_granted(&granting(&old), &old, "b", None, Some(&entries())).unwrap();
        assert_eq!(mode(&old), 0o664);
        assert_eq!(mode(&dir.path().join(".old.md.shrike.json")), want & 0o664);

        // The umask itself is left as it was.
        // SAFETY: as above.
        assert_eq!(u32::from(unsafe { libc::umask(0) }), mask);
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

    /// Replace `at` with a symlink to `to` (as an attacker racing the check would).
    fn swap_to_symlink(at: &Path, to: &Path) {
        fs::remove_file(at).unwrap();
        symlink(to, at).unwrap();
    }

    #[test]
    fn read_after_check_rejects_symlink_swapped_in() {
        let (_d, dir) = dir();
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
        let (_d, dir) = dir();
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
        let (_d, dir) = dir();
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
        let (_d, dir) = dir();
        let granted = dir.join("granted.md");
        let secret = dir.join("secret.md");
        fs::write(&granted, "ok").unwrap();
        fs::write(&secret, "secret").unwrap();
        let checked = granting(&granted).check(&granted, Op::Write).unwrap();
        swap_to_symlink(&granted, &secret);
        write_checked(&checked, "new", None).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
        assert!(!fs::symlink_metadata(&granted).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&granted).unwrap(), "new");
    }

    // --- External-change check (#10). ---

    /// `p` with `text`, granted; returns the grants and the baseline of reading it.
    fn loaded(p: &Path, text: &str) -> (Grants, String) {
        fs::write(p, text).unwrap();
        let g = granting(p);
        let b = load_granted(&g, p).unwrap().baseline;
        (g, b)
    }

    fn saved_baseline(w: Written) -> String {
        match w {
            Written::Saved { baseline, .. } => baseline,
            other => panic!("not saved: {other:?}"),
        }
    }

    #[test]
    fn unchanged_file_saves_against_its_baseline() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        let b2 = saved_baseline(save_granted(&g, &p, "new", Some(&b), None).unwrap());
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(b2, baseline(&fs::metadata(&p).unwrap()), "refreshed from the renamed file");
        assert_ne!(b2, b);
        // Our own save doesn't trip the next one.
        saved_baseline(save_granted(&g, &p, "newer", Some(&b2), None).unwrap());
        assert_eq!(fs::read_to_string(&p).unwrap(), "newer");
    }

    #[test]
    fn modified_file_is_a_conflict_and_not_written() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        // Same size, in place (same inode): only the mtime tells.
        let f = OpenOptions::new().write(true).open(&p).unwrap();
        f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        drop(f);
        assert_eq!(save_granted(&g, &p, "new", Some(&b), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "temp file removed");
    }

    #[test]
    fn size_change_alone_is_a_conflict() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        let mtime = fs::metadata(&p).unwrap().modified().unwrap();
        let f = OpenOptions::new().append(true).open(&p).unwrap();
        (&f).write_all(b"+").unwrap();
        f.set_modified(mtime).unwrap(); // same inode, same mtime: only the size differs
        drop(f);
        assert_eq!(save_granted(&g, &p, "new", Some(&b), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "old+");
    }

    #[test]
    fn replaced_by_rename_is_a_conflict_even_with_same_mtime_and_size() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        let mtime = fs::metadata(&p).unwrap().modified().unwrap();
        let other = dir.join("other.md");
        fs::write(&other, "OLD").unwrap();
        fs::File::options().write(true).open(&other).unwrap().set_modified(mtime).unwrap();
        fs::rename(&other, &p).unwrap(); // what git / an atomic-saving editor does
        assert_eq!(save_granted(&g, &p, "new", Some(&b), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "OLD");
    }

    #[test]
    fn deleted_file_is_a_conflict_and_not_recreated() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        fs::remove_file(&p).unwrap();
        assert_eq!(save_granted(&g, &p, "new", Some(&b), None).unwrap(), Written::Deleted);
        assert!(!p.exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0, "temp file removed");
        // Overwrite = unchecked: recreates it.
        saved_baseline(save_granted(&g, &p, "new", None, None).unwrap());
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
    }

    #[test]
    fn symlink_swapped_in_is_a_conflict() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let secret = dir.join("secret.md");
        fs::write(&secret, "secret").unwrap();
        let (g, b) = loaded(&p, "old");
        let checked = g.check(&p, Op::Write).unwrap();
        swap_to_symlink(&p, &secret);
        assert_eq!(write_checked(&checked, "new", Some(&b)).unwrap(), Err(Conflict::Changed));
        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
    }

    #[test]
    fn unchecked_save_ignores_external_changes() {
        // Save As onto another file, or Overwrite: no baseline, just write.
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, _) = loaded(&p, "old");
        fs::write(&p, "external").unwrap();
        let b = saved_baseline(save_granted(&g, &p, "new", None, None).unwrap());
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(b, baseline(&fs::metadata(&p).unwrap()));
    }

    #[test]
    fn sub_second_mtime_change_is_a_conflict() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, _) = loaded(&p, "old");
        let second = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        // Same inode, size and second: only the nanoseconds differ.
        fs::File::options().write(true).open(&p).unwrap().set_modified(second + std::time::Duration::from_millis(100)).unwrap();
        let before = fs::metadata(&p).unwrap();
        let b = load_granted(&g, &p).unwrap().baseline;
        fs::write(&p, "NEW").unwrap();
        fs::File::options().write(true).open(&p).unwrap().set_modified(second + std::time::Duration::from_millis(200)).unwrap();
        let after = fs::metadata(&p).unwrap();
        assert_eq!(
            (before.dev(), before.ino(), before.mtime(), before.size()),
            (after.dev(), after.ino(), after.mtime(), after.size())
        );
        assert_ne!(before.mtime_nsec(), after.mtime_nsec());
        assert_eq!(save_granted(&g, &p, "mine", Some(&b), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "NEW");
    }

    #[test]
    fn changed_file_now_read_only_is_a_conflict_not_a_read_only_error() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        let other = dir.join("other.md");
        fs::write(&other, "external replacement").unwrap();
        fs::set_permissions(&other, fs::Permissions::from_mode(0o444)).unwrap();
        fs::rename(&other, &p).unwrap();
        // Reload is viable even though Overwrite would fail.
        assert_eq!(load_granted(&g, &p).unwrap().text, "external replacement");
        let actual = save_granted(&g, &p, "mine", Some(&b), None);
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(actual.unwrap(), Written::Changed);
    }

    #[test]
    fn unchanged_read_only_file_is_still_a_read_only_error() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        let g = granting(&p);
        let b = load_granted(&g, &p).unwrap().baseline;
        let err = save_granted(&g, &p, "mine", Some(&b), None).unwrap_err();
        assert!(err.contains("read-only"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
    }

    #[test]
    fn in_place_write_right_after_our_save_is_detected() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        let b2 = saved_baseline(save_granted(&g, &p, "new", Some(&b), None).unwrap());
        assert_eq!(b2, baseline(&fs::metadata(&p).unwrap()), "the rename keeps what the temp file had");
        // Same size, in place, a moment later (mtime forced apart: the clock may not have ticked).
        let f = OpenOptions::new().write(true).open(&p).unwrap();
        (&f).write_all(b"NEW").unwrap();
        f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        drop(f);
        assert_eq!(save_granted(&g, &p, "mine", Some(&b2), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "NEW");
    }

    #[test]
    fn change_landing_while_saving_is_a_conflict() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (_g, b) = loaded(&p, "old");
        let racer = || fs::write(&p, "external").unwrap();
        let res = write_at_with(&p, "mine", Some(&b), |e| e.unwrap_or(0o644), racer, |tmp, target| tmp.persist(target));
        assert_eq!(res.unwrap(), Err(Conflict::Changed));
        assert_eq!(fs::read_to_string(&p).unwrap(), "external");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "temp file removed");
    }

    #[test]
    fn write_landing_right_after_our_rename_is_not_absorbed_into_the_baseline() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        // Lands inside the rename step: nothing after persist can run before it.
        let persist = |tmp: tempfile::NamedTempFile, target: &Path| -> PersistResult {
            let file = tmp.persist(target)?;
            assert_eq!(fs::read_to_string(target).unwrap(), "new");
            let f = OpenOptions::new().write(true).open(target).unwrap();
            (&f).write_all(b"NEW").unwrap();
            f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
            Ok(file)
        };
        let (_, b2) = write_at_with(&p, "new", Some(&b), |e| e.unwrap_or(0o644), || {}, persist).unwrap().unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "NEW");
        assert_eq!(save_granted(&g, &p, "mine", Some(&b2), None).unwrap(), Written::Changed);
        assert_eq!(fs::read_to_string(&p).unwrap(), "NEW");
    }

    // --- The real commands, over Tauri's mock IPC, with the app's own handler table. ---

    fn invoke(grants: Grants, cmd: &str, body: serde_json::Value) -> Result<serde_json::Value, serde_json::Value> {
        crate::ipc_test::invoke(tauri::test::mock_builder().manage(grants), cmd, body)
    }

    #[test]
    fn read_file_command_rejects_ungranted_and_reads_granted() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "secret").unwrap();
        let err = invoke(Grants::default(), "read_file", serde_json::json!({ "path": p })).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        let ok = invoke(granting(&p), "read_file", serde_json::json!({ "path": p })).unwrap();
        assert_eq!(ok["text"], "secret");
        assert_eq!(ok["baseline"], baseline(&fs::metadata(&p).unwrap()));
    }

    #[test]
    fn write_file_command_rejects_ungranted_and_returns_realpath() {
        let (_d, dir) = dir();
        let real = dir.join("real.md");
        let link = dir.join("notes.md");
        fs::write(&real, "old").unwrap();
        symlink(&real, &link).unwrap();
        let body = serde_json::json!({ "path": link, "contents": "new" });
        let err = invoke(Grants::default(), "write_file", body.clone()).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        assert_eq!(fs::read_to_string(&real).unwrap(), "old");
        let ok = invoke(granting(&link), "write_file", body).unwrap();
        let want = serde_json::json!({
            "status": "saved",
            "path": real.to_string_lossy(),
            "baseline": baseline(&fs::metadata(&real).unwrap()),
        });
        assert_eq!(ok, want); // exactly this shape: path a plain string
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
    }

    #[test]
    fn write_file_command_checks_the_baseline_it_is_given() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let g = granting(&p);
        let read = invoke(granting(&p), "read_file", serde_json::json!({ "path": p })).unwrap();
        fs::write(&p, "external, longer").unwrap();
        let body = serde_json::json!({ "path": p, "contents": "mine", "baseline": read["baseline"] });
        let res = invoke(g, "write_file", body).unwrap();
        assert_eq!(res, serde_json::json!({ "status": "changed" }));
        assert_eq!(fs::read_to_string(&p).unwrap(), "external, longer");
        fs::remove_file(&p).unwrap();
        let body = serde_json::json!({ "path": p, "contents": "mine", "baseline": read["baseline"] });
        let res = invoke(granting(&p), "write_file", body).unwrap();
        assert_eq!(res, serde_json::json!({ "status": "deleted" }));
        assert!(!p.exists());
    }

    #[test]
    fn picked_existing_file_registers_read_and_write_access() {
        let (_d, dir) = dir();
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
        let (_d, dir) = dir();
        let new = dir.join("new.md");
        let grants = Grants::default();
        let picked = grant_picked(&grants, Some(FilePath::Path(new.clone()))).unwrap().unwrap();
        assert_eq!(picked, new.to_string_lossy());
        assert!(!new.exists());
        assert_eq!(write_granted(&grants, Path::new(&picked), "saved").unwrap(), new);
        assert_eq!(read_granted(&grants, &new).unwrap(), "saved");
    }

    // --- Sidecar (#13). ---

    fn entries() -> Vec<serde_json::Value> {
        vec![serde_json::json!({ "id": "e1", "kind": "test", "v": 1, "from": 0, "to": 3, "data": { "k": "v" } })]
    }

    fn sidecar_error(w: Written) -> Option<String> {
        match w {
            Written::Saved { sidecar_error, .. } => sidecar_error,
            other => panic!("not saved: {other:?}"),
        }
    }

    #[test]
    fn save_writes_text_then_sidecar_and_load_reads_both() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        assert_eq!(load_granted(&g, &p).unwrap().sidecar, SidecarRead::None);
        assert_eq!(sidecar_error(save_granted(&g, &p, "new", Some(&b), Some(&entries())).unwrap()), None);
        assert!(dir.join(".a.md.shrike.json").is_file());
        let l = load_granted(&g, &p).unwrap();
        assert_eq!((l.text.as_str(), l.sidecar), ("new", SidecarRead::Loaded { entries: serde_json::Value::Array(entries()) }));
        // Empty state removes it; None leaves the sidecar alone.
        save_granted(&g, &p, "new", None, None).unwrap();
        assert!(dir.join(".a.md.shrike.json").is_file());
        save_granted(&g, &p, "new", None, Some(&[])).unwrap();
        assert!(!dir.join(".a.md.shrike.json").exists());
    }

    #[test]
    fn conflict_writes_neither_text_nor_sidecar() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        fs::write(&p, "external, longer").unwrap();
        assert_eq!(save_granted(&g, &p, "new", Some(&b), Some(&entries())).unwrap(), Written::Changed);
        assert!(!dir.join(".a.md.shrike.json").exists());
    }

    #[test]
    fn sidecar_failure_after_text_write_reports_saved_with_error_and_fresh_baseline() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "old");
        fs::write(dir.join(".a.md.shrike.json"), r#"{"format":"shrike-sidecar","version":9}"#).unwrap();
        let w = save_granted(&g, &p, "new", Some(&b), Some(&entries())).unwrap();
        let Written::Saved { baseline: b2, sidecar_error: Some(err), .. } = w else { panic!("{w:?}") };
        assert!(err.contains("newer Shrike"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), "new", "text written first");
        assert_eq!(b2, baseline(&fs::metadata(&p).unwrap()), "baseline is the written text's");
        assert_eq!(fs::read_to_string(dir.join(".a.md.shrike.json")).unwrap(), r#"{"format":"shrike-sidecar","version":9}"#);
        // Next save against that baseline isn't a false conflict.
        assert!(sidecar_error(save_granted(&g, &p, "newer", Some(&b2), Some(&[])).unwrap()).is_none());
    }

    #[test]
    fn sidecar_sits_beside_the_canonical_target_of_a_symlinked_document() {
        let (_d, dir) = dir();
        let real = dir.join("real.md");
        let link = dir.join("link.md");
        fs::write(&real, "old").unwrap();
        symlink(&real, &link).unwrap();
        let g = granting(&link);
        save_granted(&g, &link, "new", None, Some(&entries())).unwrap();
        assert!(dir.join(".real.md.shrike.json").is_file());
        assert!(!dir.join(".link.md.shrike.json").exists());
        assert!(matches!(load_granted(&g, &link).unwrap().sidecar, SidecarRead::Loaded { .. }));
    }

    #[test]
    fn sidecar_is_never_granted_on_its_own() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, _) = loaded(&p, "old");
        save_granted(&g, &p, "old", None, Some(&entries())).unwrap();
        let sc = dir.join(".a.md.shrike.json");
        assert!(load_granted(&g, &sc).unwrap_err().contains("no access"));
        assert!(save_granted(&g, &sc, "x", None, None).unwrap_err().contains("no access"));
        // And an ungranted document's sidecar can't be reached through it.
        let other = dir.join("b.md");
        fs::write(&other, "b").unwrap();
        assert!(save_granted(&g, &other, "b", None, Some(&entries())).is_err());
        assert!(!dir.join(".b.md.shrike.json").exists());
    }

    #[test]
    fn corrupt_sidecar_never_fails_the_read() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, _) = loaded(&p, "text");
        fs::write(dir.join(".a.md.shrike.json"), "{ nope").unwrap();
        let l = load_granted(&g, &p).unwrap();
        assert_eq!(l.text, "text");
        assert!(matches!(l.sidecar, SidecarRead::Unreadable { .. }));
    }

    #[test]
    fn commands_carry_the_sidecar() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let body = serde_json::json!({ "path": p, "contents": "new", "sidecar": entries() });
        let ok = invoke(granting(&p), "write_file", body).unwrap();
        assert_eq!(ok["status"], "saved");
        assert!(ok.get("sidecarError").is_none());
        let read = invoke(granting(&p), "read_file", serde_json::json!({ "path": p })).unwrap();
        assert_eq!(read["sidecar"], serde_json::json!({ "status": "loaded", "entries": entries() }));
        fs::write(dir.join(".a.md.shrike.json"), "{ nope").unwrap();
        let body = serde_json::json!({ "path": p, "contents": "x", "sidecar": entries() });
        let res = invoke(granting(&p), "write_file", body).unwrap();
        assert!(res["sidecarError"].as_str().unwrap().contains("not replaced"), "{res}");
    }

    /// L1: a new sidecar gets the document's permission bits (rw only), not a fixed 0644.
    #[test]
    fn new_sidecar_takes_the_document_mode() {
        let (_d, dir) = dir();
        for (doc_mode, want) in [(0o600, 0o600), (0o644, 0o644), (0o640, 0o640), (0o755, 0o644)] {
            let p = dir.join(format!("m{doc_mode:o}.md"));
            fs::write(&p, "t").unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(doc_mode)).unwrap();
            let g = granting(&p);
            save_granted(&g, &p, "t", None, Some(&entries())).unwrap();
            let sc = dir.join(format!(".m{doc_mode:o}.md.shrike.json"));
            assert_eq!(mode(&sc), want & crate::umask::new_file_mode(), "doc {doc_mode:o}");
        }
        // Round 2 (L4): replacing never leaves the sidecar looser than the document.
        let p = dir.join("m644.md");
        let sc = dir.join(".m644.md.shrike.json");
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
        save_granted(&granting(&p), &p, "t", None, Some(&entries())).unwrap();
        assert_eq!(mode(&sc), 0o600, "doc made private: sidecar follows");
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
        save_granted(&granting(&p), &p, "t", None, Some(&entries())).unwrap();
        assert_eq!(mode(&sc), 0o600, "doc made public again: a private sidecar is never loosened");
        fs::set_permissions(&sc, fs::Permissions::from_mode(0o640)).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o604)).unwrap();
        save_granted(&granting(&p), &p, "t", None, Some(&entries())).unwrap();
        assert_eq!(mode(&sc), 0o600, "intersection of both");
        // The same through a real rewrite (changed entries), not only the no-op narrowing path.
        let changed = |d: &str| vec![serde_json::json!({ "id": "e1", "kind": "test", "v": 1, "from": 0, "to": 1, "data": d })];
        fs::set_permissions(&sc, fs::Permissions::from_mode(0o644)).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o640)).unwrap();
        save_granted(&granting(&p), &p, "t", None, Some(&changed("one"))).unwrap();
        assert_eq!(mode(&sc), 0o640, "rewritten: doc mode applies");
        fs::set_permissions(&p, fs::Permissions::from_mode(0o666)).unwrap();
        save_granted(&granting(&p), &p, "t", None, Some(&changed("two"))).unwrap();
        assert_eq!(mode(&sc), 0o640, "rewritten: never loosened");
    }

    /// Round 3 (L1): a no-op save over a read-only loaded sidecar is a clean save (no error).
    #[test]
    fn no_op_save_over_a_read_only_loaded_sidecar_reports_no_sidecar_error() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        let (g, b) = loaded(&p, "t");
        save_granted(&g, &p, "t", Some(&b), Some(&entries())).unwrap();
        let sc = dir.join(".a.md.shrike.json");
        fs::set_permissions(&sc, fs::Permissions::from_mode(0o444)).unwrap();
        let before = fs::read(&sc).unwrap();
        assert_eq!(sidecar_error(save_granted(&g, &p, "t", None, Some(&entries())).unwrap()), None);
        assert_eq!(fs::read(&sc).unwrap(), before);
        assert!(sidecar_error(save_granted(&g, &p, "t", None, Some(&[])).unwrap()).unwrap().contains("read-only"));
    }
}
