//! Descriptor checks shared by every path-checked read (MCP `open_file`, #18 images): what the
//! kernel calls an open descriptor, and whether it is still the file at a canonical path.

use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long resolving, checking and reading one user file may take.
pub const READ_TIMEOUT: Duration = Duration::from_secs(10);

/// `p` still `realpath`s to `target`: no folder on the way since swapped for a symlink.
pub fn resolves_to(p: &Path, target: &Path) -> bool {
    std::fs::canonicalize(p).ok().as_deref() == Some(target)
}

/// Open `canonical` read-only: a symlink at the last component fails with `ELOOP`
/// (`O_NOFOLLOW`), a FIFO doesn't block, close-on-exec.
pub fn open_nofollow(canonical: &Path) -> io::Result<File> {
    let c = CString::new(canonical.as_os_str().as_bytes()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: c is a valid NUL-terminated path.
    let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: we own the new descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// `fcntl(F_GETPATH)`: the path the kernel has for the open descriptor.
pub fn fd_path(f: &File) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PATH_MAX as usize + 1];
    // SAFETY: buf has room for MAXPATHLEN bytes.
    if unsafe { libc::fcntl(f.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } == -1 {
        return None;
    }
    let len = buf.iter().position(|&b| b == 0)?;
    Some(PathBuf::from(OsStr::from_bytes(buf.get(..len)?)))
}

/// The descriptor is the regular file at `canonical` right now, reached through no swapped-in
/// directory symlink: the parent still resolves to itself and `lstat(canonical)` has the
/// descriptor's (device, inode). Lets a hard link the kernel names differently through, while a
/// swapped directory component (the parent no longer canonical) or file still fails.
pub fn same_file_at(canonical: &Path, file: &File) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Some(parent) = canonical.parent() else { return false };
    if !resolves_to(parent, parent) {
        return false;
    }
    match (std::fs::symlink_metadata(canonical), file.metadata()) {
        (Ok(at), Ok(fd)) => at.file_type().is_file() && (at.dev(), at.ino()) == (fd.dev(), fd.ino()),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The L6 accept rule, deterministically: same inode through a canonical parent only.
    #[test]
    fn same_file_at_accepts_hard_links_only_through_a_canonical_parent() {
        let d = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(d.path()).unwrap();
        std::fs::write(dir.join("a.md"), "a").unwrap();
        std::fs::hard_link(dir.join("a.md"), dir.join("b.md")).unwrap();
        std::fs::write(dir.join("c.md"), "c").unwrap();
        let fd = File::open(dir.join("b.md")).unwrap();
        assert!(same_file_at(&dir.join("a.md"), &fd), "hard link: same inode");
        assert!(!same_file_at(&dir.join("c.md"), &fd), "another file");
        assert!(!same_file_at(&dir.join("missing.md"), &fd));
        // Through a directory symlink: refused even for the same inode.
        std::os::unix::fs::symlink(&dir, dir.join("alias")).unwrap();
        assert!(!same_file_at(&dir.join("alias/a.md"), &fd));
        // A symlink at the last component: refused.
        std::os::unix::fs::symlink(dir.join("a.md"), dir.join("l.md")).unwrap();
        assert!(!same_file_at(&dir.join("l.md"), &fd));
    }

}
