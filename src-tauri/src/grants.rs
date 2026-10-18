//! Grant table: the only files `read_file`/`write_file` will touch. The webview can't add to it;
//! grants are recorded only by Rust code acting on a user choice:
//! - the Open / Save / Save As dialogs (`files::pick_open_path`, `files::pick_save_path`),
//! - CLI and Finder opens (`lib.rs`),
//! - later: restoring a recovered document's original path (#11) and MCP `open_file` consent (#9),
//!   both via [`GrantTable::grant`] (read + write, exact canonical path, app-session lifetime).
//!
//! Keys are canonical paths and every check re-canonicalizes the requested path, so a symlink
//! retargeted after its grant resolves to a different (ungranted) file.
//!
//! #18 seam: per-folder image approval is a separate grant kind. Store it in its own map with its
//! own lookup used only by the image loader (after containment and symlink checks); [`GrantTable::check`]
//! must never consult it, so a folder approval never lets `read_file` read files in that folder.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// App-wide grant table (Tauri managed state).
pub struct Grants(pub Mutex<GrantTable>);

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

#[derive(Default)]
pub struct GrantTable {
    files: HashMap<PathBuf, Access>,
}

impl GrantTable {
    /// Grant read + write on the file at `path`; returns its canonical form (the document path).
    pub fn grant(&mut self, path: &Path) -> io::Result<PathBuf> {
        self.insert(path, Access::READ_WRITE)
    }

    fn insert(&mut self, path: &Path, access: Access) -> io::Result<PathBuf> {
        let canon = resolve(path)?;
        let e = self.files.entry(canon.clone()).or_insert(Access { read: false, write: false });
        e.read |= access.read;
        e.write |= access.write;
        Ok(canon)
    }

    /// The canonical path to use for `op` on `path`, or an error if it has no such grant.
    pub fn check(&self, path: &Path, op: Op) -> Result<PathBuf, String> {
        let denied = || format!("Shrike has no access to {}. Open it with File → Open.", path.display());
        let canon = resolve(path).map_err(|_| denied())?;
        match self.files.get(&canon) {
            Some(a) if a.allows(op) => Ok(canon),
            _ => Err(denied()),
        }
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
            let parent = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
            Ok(fs::canonicalize(parent)?.join(name))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::{read_granted, write_granted};
    use std::os::unix::fs::symlink;

    /// tempdir() lives under /var → /private/var on macOS: compare against canonical forms.
    fn dir() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let p = fs::canonicalize(d.path()).unwrap();
        (d, p)
    }

    #[test]
    fn arbitrary_path_rejected() {
        let (_d, dir) = dir();
        let granted = dir.join("a.md");
        let other = dir.join("b.md");
        fs::write(&granted, "a").unwrap();
        fs::write(&other, "secret").unwrap();
        let mut t = GrantTable::default();
        t.grant(&granted).unwrap();
        let err = read_granted(&t, &other).unwrap_err();
        assert!(err.contains("no access"), "{err}");
        assert!(write_granted(&t, &other, "x").is_err());
        assert_eq!(fs::read_to_string(&other).unwrap(), "secret");
        assert!(read_granted(&GrantTable::default(), &granted).is_err());
    }

    #[test]
    fn granted_path_reads_and_writes() {
        let (_d, dir) = dir();
        let p = dir.join("a.md");
        fs::write(&p, "old").unwrap();
        let mut t = GrantTable::default();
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
        let mut t = GrantTable::default();
        t.grant(&p).unwrap();
        assert_eq!(read_granted(&t, &dir.join("sub/../a.md")).unwrap(), "x");
    }

    #[test]
    fn save_as_new_file_grants_write() {
        let (_d, dir) = dir();
        let p = dir.join("new.md");
        let mut t = GrantTable::default();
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
        let mut t = GrantTable::default();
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
        let mut t = GrantTable::default();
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
        let mut t = GrantTable::default();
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
        let mut t = GrantTable::default();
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
        assert!(GrantTable::default().grant(&link).is_err());
    }

    #[test]
    fn granted_directory_component_swap_is_rechecked() {
        let (_d, dir) = dir();
        fs::create_dir(dir.join("x")).unwrap();
        fs::create_dir(dir.join("y")).unwrap();
        fs::write(dir.join("x/a.md"), "x").unwrap();
        fs::write(dir.join("y/a.md"), "y").unwrap();
        symlink(dir.join("x"), dir.join("d")).unwrap();
        let mut t = GrantTable::default();
        t.grant(&dir.join("d/a.md")).unwrap();
        fs::remove_file(dir.join("d")).unwrap();
        symlink(dir.join("y"), dir.join("d")).unwrap();
        assert!(read_granted(&t, &dir.join("d/a.md")).is_err());
    }
}
