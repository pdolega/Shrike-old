//! Grant table: the only files `read_file`/`write_file` will touch. The webview can't add to it;
//! grants are recorded only by Rust code acting on a user choice:
//! - the Open / Save / Save As dialogs (`files::pick_open_path`, `files::pick_save_path`),
//! - CLI and Finder opens ([`Grants::grant_launch`], from `lib.rs`),
//! - the user choosing Recover for a crash snapshot ([`Grants::grant_recovered`], #11: the
//!   snapshot's path, which had a grant when it was committed — `recovery::recovery_commit`),
//! - MCP `open_file` consent (#9), via [`Grants::grant_mcp`] (read + write, exact canonical
//!   path, app-session lifetime).
//! - The image folder panel (#18, `images::pick_image_folder`), via [`Grants::grant_image_folder`]:
//!   a folder kind of its own (below).
//!
//! Keys are canonical paths and every check re-canonicalizes the requested path, so a symlink
//! retargeted after its grant resolves to a different (ungranted) file. [`Checked`] carries the
//! identity of the file the check saw, so I/O is bound to it (see `files::read_checked`).
//!
//! The lock is held only for map lookups/inserts; path resolution and file I/O happen outside it.
//!
//! Image folders (#18): a separate grant kind, read-only by construction — its own set of canonical
//! directories with its own lookup, [`Grants::in_image_folder`] (and [`Grants::image_folders_named`]), used only by the image loader
//! (`images.rs`, around its containment and symlink checks). [`Grants::check`] never consults it, so
//! a folder approval never lets `read_file`/`write_file` touch a file in that folder; the loader
//! never consults the file grants.
//!
//! Recovery storage (#11): a narrow rule beside the file map, [`recovery_file`] — only
//! `<recovery dir>/<document id>.json`, the id a file-name-safe token. `recovery.rs` touches no
//! other path (plus its own temp files in that dir) and keeps the ordering and persistence.
//!
//! Sidecars (#13): never granted on their own. [`sidecar_of`] derives the one sidecar path from a
//! document path that passed [`Grants::check`] — its canonical form, so the same op and the same
//! symlink rules apply; a request naming the sidecar path itself is an ordinary ungranted path.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Read,
    Write,
}

/// What a file grant allows. Every current source grants both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Access {
    pub read: bool,
    pub write: bool,
}

impl Access {
    pub const READ_WRITE: Access = Access { read: true, write: true };

    fn allows(self, op: Op) -> bool {
        match op {
            Op::Read => self.read,
            Op::Write => self.write,
        }
    }
}

/// (device, inode) of a file.
pub type FileId = (u64, u64);

/// A path that passed [`Grants::check`]: its canonical form, plus the identity of the file found
/// there at check time (`None` if nothing existed yet, e.g. Save As to a new file).
#[derive(Debug)]
pub struct Checked {
    pub path: PathBuf,
    pub id: Option<FileId>,
}

#[derive(Default)]
struct Table {
    files: HashMap<PathBuf, Access>,
    /// Launch paths that couldn't be resolved (raw path → error), so opening one reports the real
    /// error instead of "no access". Only launch paths: no existence oracle for arbitrary paths.
    launch_errors: HashMap<PathBuf, String>,
    /// Folders whose images the rendered view may show (#18).
    image_folders: HashSet<ImageFolder>,
}

/// An image folder grant (#18): its canonical path, and the path as the user picked it (an alias a
/// source may be spelled through, e.g. `/tmp/x` for `/private/tmp/x`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ImageFolder {
    canonical: PathBuf,
    picked: PathBuf,
}

/// `prefix`'s components lead `path`'s, names compared case-insensitively (APFS's default).
fn leads_ignoring_case(prefix: &Path, path: &Path) -> bool {
    let mut p = path.components();
    prefix.components().all(|c| {
        p.next().is_some_and(|q| c == q || c.as_os_str().to_string_lossy().to_lowercase() == q.as_os_str().to_string_lossy().to_lowercase())
    })
}

/// App-wide grant table (Tauri managed state).
#[derive(Default)]
pub struct Grants(Mutex<Table>);

impl Grants {
    fn table(&self) -> MutexGuard<'_, Table> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Grant read + write on the file at `path`; returns its canonical form (the document path).
    pub fn grant(&self, path: &Path) -> io::Result<PathBuf> {
        self.insert(path, Access::READ_WRITE)
    }

    /// Whether `path` is a key of the table exactly as given (the document's canonical path): no
    /// resolution, so no I/O and no failure for a document whose folder moved.
    pub fn is_granted(&self, path: &Path) -> bool {
        self.table().files.contains_key(path)
    }

    /// Grant a recovered document's path (#11) — the canonical path stored in its snapshot. Only
    /// that exact key is granted: if the path no longer resolves to
    /// itself (a symlink swapped in between runs, a folder moved), the grant never follows it, and
    /// a save reports the mismatch ("no access" / "may have been moved") instead of writing
    /// elsewhere; it works again if the original comes back.
    pub fn grant_recovered(&self, path: &Path) {
        // Every check re-canonicalizes the requested path and looks the result up, so the raw key
        // matches only while `path` still resolves to itself.
        self.table().files.insert(path.to_path_buf(), Access::READ_WRITE);
    }

    /// Grant a file the user approved for an MCP client's `open_file` (#9): read + write on exactly
    /// `canonical` (already `realpath`ed and checked open by the caller), for this app session.
    pub fn grant_mcp(&self, canonical: &Path) {
        self.table().files.insert(canonical.to_path_buf(), Access::READ_WRITE);
    }

    /// Grant reading images under the folder at `dir` (#18; the user picked it in the image folder
    /// panel); returns its canonical form. Only a directory.
    pub fn grant_image_folder(&self, dir: &Path) -> io::Result<PathBuf> {
        let canon = fs::canonicalize(dir)?;
        if !fs::metadata(&canon)?.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a folder"));
        }
        let picked = if dir.is_absolute() { dir.to_path_buf() } else { canon.clone() };
        self.table().image_folders.insert(ImageFolder { canonical: canon.clone(), picked });
        Ok(canon)
    }

    /// The granted image folder that `canonical` (already `realpath`ed) lies inside, if any:
    /// component-wise and exact, so `/a/imgs-x` is not inside `/a/imgs`.
    pub fn in_image_folder(&self, canonical: &Path) -> bool {
        self.table().image_folders.iter().any(|f| canonical.starts_with(&f.canonical))
    }

    /// Every image grant a lexical (not `realpath`ed) `path` is spelled inside — through the
    /// canonical folder or the folder as picked, names compared case-insensitively — as (the
    /// grant's canonical folder, how many leading components of `path` name it). The caller must
    /// still check that those components resolve to that folder, and try the next on failure (a
    /// stale grant must not shadow a valid one).
    pub fn image_folders_named(&self, path: &Path) -> Vec<(PathBuf, usize)> {
        let t = self.table();
        let mut out = Vec::new();
        for f in &t.image_folders {
            for p in [&f.canonical, &f.picked] {
                if leads_ignoring_case(p, path) {
                    out.push((f.canonical.clone(), p.components().count()));
                }
            }
        }
        out
    }

    /// Test hook: key `path` exactly as given (as a grant made before the file existed would).
    #[cfg(test)]
    fn files_insert_raw(&self, path: &Path) {
        self.table().files.insert(path.to_path_buf(), Access::READ_WRITE);
    }

    fn insert(&self, path: &Path, access: Access) -> io::Result<PathBuf> {
        let canon = resolve(path)?;
        let mut t = self.table();
        let e = t.files.entry(canon.clone()).or_insert(Access { read: false, write: false });
        e.read |= access.read;
        e.write |= access.write;
        Ok(canon)
    }

    /// Grant a CLI/Finder launch file (read + write) and return its document path: canonical, or
    /// the raw path if it can't be resolved (missing folder) — then nothing is granted and opening
    /// it reports the resolve error.
    pub fn grant_launch(&self, path: &str) -> String {
        match self.grant(Path::new(path)) {
            Ok(p) => p.to_string_lossy().into_owned(),
            Err(e) => {
                let msg = format!("Could not read {path}: {e}");
                self.table().launch_errors.insert(PathBuf::from(path), msg);
                path.to_owned()
            }
        }
    }

    /// Check `op` on `path`: the canonical path and file identity to do it on, or an error if it
    /// has no such grant.
    pub fn check(&self, path: &Path, op: Op) -> Result<Checked, String> {
        let denied = || format!("Shrike has no access to {}. Open it with File → Open.", path.display());
        let canon = match resolve(path) {
            Ok(c) => c,
            Err(e) => {
                let t = self.table();
                if let Some(msg) = t.launch_errors.get(path) {
                    return Err(msg.clone());
                }
                // A granted document whose folder moved: the real error (no oracle, it's granted).
                if t.files.contains_key(path) {
                    let verb = if op == Op::Write { "save" } else { "read" };
                    let shown = path.display();
                    return Err(format!("Could not {verb} {shown}: {e}. It may have been moved or renamed."));
                }
                return Err(denied());
            }
        };
        let id = match fs::symlink_metadata(&canon) {
            // realpath never ends in a symlink: one here was swapped in after resolving.
            Ok(m) if m.file_type().is_symlink() => return Err(denied()),
            Ok(m) => Some((m.dev(), m.ino())),
            Err(_) => None,
        };
        match self.table().files.get(&canon) {
            Some(a) if a.allows(op) => Ok(Checked { path: canon, id }),
            _ => Err(denied()),
        }
    }

    /// After writing `written` (file identity) at the granted canonical `path`: the document's new
    /// path, `realpath(path)`. If that spelling differs from the key (e.g. the volume stored a
    /// normalized name), grant it too with the same access — only if it is the file just written —
    /// so the next save isn't locked out.
    pub fn grant_written(&self, path: &Path, written: FileId) -> PathBuf {
        let Ok(real) = fs::canonicalize(path) else { return path.to_path_buf() };
        if real == path {
            return real;
        }
        let same_file = fs::symlink_metadata(&real).is_ok_and(|m| (m.dev(), m.ino()) == written);
        let mut t = self.table();
        if let (true, Some(&access)) = (same_file, t.files.get(path)) {
            t.files.entry(real.clone()).or_insert(access);
        }
        real
    }

    /// Where the Save panel starts and what it suggests, from the webview's `suggested` path: only
    /// its file name is used, plus its folder if `suggested` is itself a granted file (the current
    /// document), so the webview can't aim the panel at an arbitrary folder.
    pub fn save_panel_start(&self, suggested: &str) -> (Option<PathBuf>, Option<String>) {
        let p = Path::new(suggested);
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned());
        (self.granted_folder(p, Op::Write), name)
    }

    /// The folder of `path` if `path` is a file granted for `op` (the open document): where a
    /// native panel may start, so the webview can't aim one at an arbitrary folder.
    pub fn granted_folder(&self, path: &Path, op: Op) -> Option<PathBuf> {
        self.check(path, op).ok()?.path.parent().map(Path::to_path_buf)
    }
}

/// Canonical form of a file path that may not exist yet: `realpath(path)` if it exists, else
/// `realpath(parent)/name`. A dangling symlink is an error (it must never key the link itself).
pub fn resolve(path: &Path) -> io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Ok(p) => Ok(p),
        Err(e) if fs::symlink_metadata(path).is_ok() => Err(e),
        Err(e) => {
            let name = path.file_name().ok_or(e)?;
            Ok(fs::canonicalize(parent_dir(path))?.join(name))
        }
    }
}

/// The only file recovery may touch for document `id` (#11): `<dir>/<id>.json`. Ids are UUIDs
/// (bridge.ts); anything that isn't a plain file-name-safe token is refused, so the webview can't
/// name a file outside the recovery dir.
pub fn recovery_file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    let ok = (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if !ok {
        return Err(format!("Invalid document id {id:?}."));
    }
    Ok(dir.join(format!("{id}.json")))
}

/// The sidecar path of the document at `doc` (#13): `.<filename>.shrike.json` beside it (any file
/// name, UTF-8 or not). None only for a path with no file name. Callers pass a canonical path.
pub fn sidecar_file(doc: &Path) -> Option<PathBuf> {
    let mut name = std::ffi::OsString::from(".");
    name.push(doc.file_name()?);
    name.push(".shrike.json");
    Some(doc.with_file_name(name))
}

/// The sidecar of a checked document (#13): [`sidecar_file`] of its canonical path, allowed for
/// the op the document was checked for. The only way `read_file`/`write_file` reach a sidecar.
pub fn sidecar_of(doc: &Checked) -> Result<PathBuf, String> {
    sidecar_file(&doc.path).ok_or_else(|| format!("{} has no sidecar path.", doc.path.display()))
}

/// The folder `path` lives in ("." for a bare file name).
pub fn parent_dir(path: &Path) -> &Path {
    path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::files::{read_granted, write_granted};
    use std::os::unix::fs::symlink;

    /// tempdir() lives under /var → /private/var on macOS: compare against canonical forms.
    pub(crate) fn dir() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = fs::canonicalize(d.path()).unwrap();
        (d, p)
    }

    #[test]
    fn sidecar_file_is_hidden_beside_the_file() {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};
        assert_eq!(sidecar_file(Path::new("/a/b/notes.md")).unwrap(), Path::new("/a/b/.notes.md.shrike.json"));
        assert_eq!(sidecar_file(Path::new("/")), None);
        let odd = PathBuf::from(std::ffi::OsString::from_vec(b"/a/n\xff.md".to_vec()));
        assert_eq!(sidecar_file(&odd).unwrap().as_os_str().as_bytes(), b"/a/.n\xff.md.shrike.json");
    }

    #[test]
    fn arbitrary_path_rejected() {
        let (_d, dir) = dir();
        let granted = dir.join("a.md");
        let other = dir.join("b.md");
        fs::write(&granted, "a").unwrap();
        fs::write(&other, "secret").unwrap();
        let t = Grants::default();
        t.grant(&granted).unwrap();
        let err = read_granted(&t, &other).unwrap_err();
        assert!(err.contains("no access"), "{err}");
        assert!(write_granted(&t, &other, "x").is_err());
        assert_eq!(fs::read_to_string(&other).unwrap(), "secret");
        assert!(read_granted(&Grants::default(), &granted).is_err());
    }

    #[test]
    fn granted_path_reads_and_writes() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let t = Grants::default();
        assert_eq!(t.grant(&p).unwrap(), p);
        assert_eq!(read_granted(&t, &p).unwrap(), "old");
        assert_eq!(write_granted(&t, &p, "new").unwrap(), p);
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
    }

    #[test]
    fn non_canonical_spelling_of_granted_path_is_allowed() {
        let (_d, dir) = dir();
        fs::create_dir(dir.join("sub")).unwrap();
        let p = dir.join("a.md");
        fs::write(&p, "x").unwrap();
        let t = Grants::default();
        t.grant(&p).unwrap();
        assert_eq!(read_granted(&t, &dir.join("sub/../a.md")).unwrap(), "x");
    }

    #[test]
    fn save_as_new_file_grants_write() {
        let (_d, dir) = dir();
        let p = dir.join("new.md");
        let t = Grants::default();
        assert!(write_granted(&t, &p, "x").is_err());
        assert!(!p.exists());
        assert_eq!(t.grant(&p).unwrap(), p); // what pick_save_path records
        assert_eq!(write_granted(&t, &p, "x").unwrap(), p);
        assert_eq!(read_granted(&t, &p).unwrap(), "x");
    }

    #[test]
    fn read_only_grant_cannot_write() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let t = Grants::default();
        t.insert(&p, Access { read: true, write: false }).unwrap();
        assert_eq!(read_granted(&t, &p).unwrap(), "old");
        assert!(write_granted(&t, &p, "new").is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
    }

    #[test]
    fn write_only_grant_cannot_read() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let t = Grants::default();
        t.insert(&p, Access { read: false, write: true }).unwrap();
        assert!(read_granted(&t, &p).is_err());
    }

    #[test]
    fn symlink_retargeted_after_grant_is_rechecked() {
        let (_d, dir) = dir();
        let a = dir.join("a.md");
        let secret = dir.join("secret.md");
        let link = dir.join("link.md");
        fs::write(&a, "a").unwrap();
        fs::write(&secret, "secret").unwrap();
        symlink(&a, &link).unwrap();
        let t = Grants::default();
        assert_eq!(t.grant(&link).unwrap(), a); // canonical target is what's granted
        assert_eq!(read_granted(&t, &link).unwrap(), "a");
        fs::remove_file(&link).unwrap();
        symlink(&secret, &link).unwrap();
        assert!(read_granted(&t, &link).is_err());
        assert!(write_granted(&t, &link, "x").is_err());
        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
    }

    #[test]
    fn save_as_onto_symlink_records_canonical_target() {
        let (_d, dir) = dir();
        let real = dir.join("real.md");
        let link = dir.join("notes.md");
        fs::write(&real, "old").unwrap();
        symlink(&real, &link).unwrap();
        let t = Grants::default();
        assert_eq!(t.grant(&link).unwrap(), real);
        assert_eq!(write_granted(&t, &link, "new").unwrap(), real);
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        // Only the target is granted, not the link's own location.
        fs::remove_file(&link).unwrap();
        fs::write(&link, "plain").unwrap();
        assert!(read_granted(&t, &link).is_err());
    }

    #[test]
    fn dangling_symlink_cannot_be_granted() {
        let (_d, dir) = dir();
        let link = dir.join("link.md");
        symlink(dir.join("gone.md"), &link).unwrap();
        assert!(Grants::default().grant(&link).is_err());
    }

    #[test]
    fn granted_directory_component_swap_is_rechecked() {
        let (_d, dir) = dir();
        fs::create_dir(dir.join("x")).unwrap();
        fs::create_dir(dir.join("y")).unwrap();
        fs::write(dir.join("x/a.md"), "x").unwrap();
        fs::write(dir.join("y/a.md"), "y").unwrap();
        symlink(dir.join("x"), dir.join("d")).unwrap();
        let t = Grants::default();
        t.grant(&dir.join("d/a.md")).unwrap();
        fs::remove_file(dir.join("d")).unwrap();
        symlink(dir.join("y"), dir.join("d")).unwrap();
        assert!(read_granted(&t, &dir.join("d/a.md")).is_err());
    }

    #[test]
    fn relative_launch_path_becomes_absolute_and_granted() {
        let (_d, dir) = dir();
        fs::write(dir.join("a.md"), "x").unwrap();
        let cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let g = Grants::default();
        let got = g.grant_launch("a.md");
        std::env::set_current_dir(cwd).unwrap();
        let want = dir.join("a.md");
        let checked = g.check(&want, Op::Write);
        assert_eq!(got, want.to_string_lossy());
        assert!(Path::new(&got).is_absolute());
        assert_eq!(checked.unwrap().path, want);
    }

    #[test]
    fn unresolvable_launch_path_reports_not_found_and_grants_nothing() {
        let (_d, dir) = dir();
        let raw = dir.join("no/such/file.md").to_string_lossy().into_owned();
        let g = Grants::default();
        assert_eq!(g.grant_launch(&raw), raw);
        let err = g.check(Path::new(&raw), Op::Read).unwrap_err();
        assert!(err.contains("Could not read") && err.contains("No such file"), "{err}");
        assert!(!err.contains("no access"), "{err}");
        fs::create_dir_all(dir.join("no/such")).unwrap();
        fs::write(&raw, "x").unwrap(); // appearing later doesn't make it granted
        assert!(g.check(Path::new(&raw), Op::Read).unwrap_err().contains("no access"));
        // Other unresolvable paths keep the uniform denial (no existence oracle).
        let other = dir.join("nope/x.md");
        assert!(g.check(&other, Op::Read).unwrap_err().contains("no access"));
    }

    #[test]
    fn save_panel_uses_only_name_from_ungranted_suggestion() {
        let (_d, dir) = dir();
        let elsewhere = dir.join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        let g = Grants::default();
        let suggested = elsewhere.join("notes.md").to_string_lossy().into_owned();
        assert_eq!(g.save_panel_start(&suggested), (None, Some("notes.md".into())));
        assert_eq!(g.save_panel_start("Untitled.md"), (None, Some("Untitled.md".into())));
        assert_eq!(g.save_panel_start("../../etc/x.md"), (None, Some("x.md".into())));
        assert_eq!(g.save_panel_start(""), (None, None));
    }

    #[test]
    fn save_panel_starts_in_granted_documents_folder() {
        let (_d, dir) = dir();
        let doc = dir.join("doc.md");
        fs::write(&doc, "x").unwrap();
        let g = Grants::default();
        g.grant(&doc).unwrap();
        assert_eq!(g.save_panel_start(&doc.to_string_lossy()), (Some(dir.clone()), Some("doc.md".into())));
    }

    #[test]
    fn granted_document_whose_folder_moved_reports_moved_not_no_access() {
        let (_d, dir) = dir();
        fs::create_dir(dir.join("x")).unwrap();
        let doc = dir.join("x/a.md");
        fs::write(&doc, "x").unwrap();
        let g = Grants::default();
        g.grant(&doc).unwrap();
        fs::rename(dir.join("x"), dir.join("y")).unwrap();
        let err = write_granted(&g, &doc, "new").unwrap_err();
        assert!(err.contains("Could not save") && err.contains("moved"), "{err}");
        assert!(!err.contains("no access"), "{err}");
        let err = read_granted(&g, &doc).unwrap_err();
        assert!(err.contains("Could not read") && err.contains("moved"), "{err}");
        // An ungranted path in a missing folder keeps the uniform denial.
        assert!(g.check(&dir.join("x/b.md"), Op::Write).unwrap_err().contains("no access"));
    }

    /// NFD spelling of "café.md"; APFS stores and realpath-reports the name as first created.
    const CAFE_NFD: &str = "cafe\u{301}.md";
    const CAFE_NFC: &str = "caf\u{e9}.md";

    /// (key, on-disk) spellings of café.md with the NFC one created; None if this volume doesn't
    /// map the NFD spelling onto it.
    fn cafe(dir: &Path, contents: &str) -> Option<(PathBuf, PathBuf)> {
        let (key, on_disk) = (dir.join(CAFE_NFD), dir.join(CAFE_NFC));
        fs::write(&on_disk, contents).unwrap();
        if fs::canonicalize(&key).ok().as_deref() != Some(on_disk.as_path()) {
            eprintln!("skipped: this volume doesn't normalize names");
            return None;
        }
        Some((key, on_disk))
    }

    #[test]
    fn written_path_with_different_on_disk_spelling_stays_granted() {
        let (_d, dir) = dir();
        // key: what the save panel / CLI handed us; on_disk: the spelling the volume holds.
        let Some((key, on_disk)) = cafe(&dir, "old") else { return };
        let m = fs::metadata(&on_disk).unwrap();
        let id = (m.dev(), m.ino());
        let g = Grants::default();
        g.files_insert_raw(&key);
        assert!(g.check(&on_disk, Op::Write).is_err()); // key spelling only, as after a new-file grant
        assert_eq!(g.grant_written(&key, id), on_disk);
        assert_eq!(g.check(&on_disk, Op::Write).unwrap().path, on_disk);
    }

    #[test]
    fn written_alias_not_granted_for_a_different_file() {
        let (_d, dir) = dir();
        let Some((key, on_disk)) = cafe(&dir, "secret") else { return };
        let g = Grants::default();
        g.files_insert_raw(&key);
        let other = fs::metadata(dir.as_path()).unwrap();
        g.grant_written(&key, (other.dev(), other.ino()));
        assert!(g.check(&on_disk, Op::Read).is_err());
    }

    #[test]
    fn recovery_file_is_only_an_id_json_in_the_dir() {
        let d = Path::new("/r");
        assert_eq!(recovery_file(d, "0b9e2b4c-6d1f-4c8e").unwrap(), Path::new("/r/0b9e2b4c-6d1f-4c8e.json"));
        for id in ["", "..", "../x", "a/b", "a.json", "a b", "é", &"a".repeat(65)] {
            assert!(recovery_file(d, id).is_err(), "{id:?}");
        }
    }

    #[test]
    fn recovered_path_with_a_symlink_swapped_in_is_not_followed() {
        let (_t, d) = dir();
        let a = d.join("a.md");
        let other = d.join("other.md");
        fs::write(&a, "doc").unwrap();
        fs::write(&other, "someone else's").unwrap();
        fs::remove_file(&a).unwrap();
        symlink(&other, &a).unwrap(); // between runs
        let g = Grants::default();
        g.grant_recovered(&a);
        assert!(g.check(&a, Op::Write).is_err(), "resolves to other.md: not granted");
        assert!(g.check(&other, Op::Write).is_err());
        assert!(write_granted(&g, &a, "mine").is_err());
        assert_eq!(fs::read_to_string(&other).unwrap(), "someone else's");
        // The original back: the grant applies again.
        fs::remove_file(&a).unwrap();
        fs::write(&a, "doc").unwrap();
        assert!(g.check(&a, Op::Write).is_ok());
    }

    #[test]
    fn recovered_path_that_still_resolves_to_itself_is_granted() {
        let (_t, d) = dir();
        let a = d.join("a.md");
        fs::write(&a, "doc").unwrap();
        let g = Grants::default();
        g.grant_recovered(&a);
        assert_eq!(read_granted(&g, &a).unwrap(), "doc");
    }
}
