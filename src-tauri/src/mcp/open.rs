//! `open_file` policy, all in Rust and outside the webview FIFO (spec "open_file path consent"):
//! absolute path → `realpath` → extension of the canonical path → open once (no symlink at the
//! last component, the descriptor's path must still be the canonical one, a regular file within
//! the size cap) → #6 grant or a path sheet → read from that same descriptor. A path swapped after
//! the check can't change what is read: the user consented to, and Shrike reads, the checked file.

use std::ffi::OsStr;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::consent::Consent;
use super::endpoint::{Admitted, ConnId, Op};
use super::identity::ClientIdentity;
use super::types::{ErrorCode, ToolError, FILE_MAX, FILE_READ_TIMEOUT};
use crate::fdcheck::{fd_path, open_nofollow, same_file_at};

#[cfg(test)]
thread_local! {
    /// The limit the last admission on this thread used (R3-05 test).
    static LAST_CHECK_LIMIT: std::cell::Cell<Option<std::time::Duration>> = const { std::cell::Cell::new(None) };
}

/// How long the path checks (realpath, open, fcntl, fstat) may take: as long as the read.
const OPEN_CHECK_TIMEOUT: std::time::Duration = FILE_READ_TIMEOUT;

/// A file that passed every check, still open.
#[derive(Debug)]
pub struct CheckedFile {
    pub canonical: PathBuf,
    /// The file has other names (hard links): it may not be the file a grant was made for.
    pub other_links: bool,
    file: File,
}

fn err(code: ErrorCode, msg: String) -> ToolError {
    ToolError::new(code, msg)
}

fn openable(p: &Path) -> bool {
    p.extension().and_then(OsStr::to_str).is_some_and(|e| crate::files::MD_EXTENSIONS.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

/// The descriptor's kernel name `at` (F_GETPATH) must be the canonical path, or — a hard-linked
/// file — another markdown name of the same file at the canonical path. Ok(true): the file has
/// other names (another kernel name, or a link count above 1).
fn descriptor_name_check(at: Option<&Path>, canonical: &Path, file: &File) -> Result<bool, ()> {
    use std::os::unix::fs::MetadataExt;
    let links = file.metadata().map(|m| m.nlink()).unwrap_or(1);
    match at {
        Some(at) if at == canonical && openable(at) => Ok(links > 1),
        Some(at) if openable(at) && same_file_at(canonical, file) => Ok(true),
        _ => Err(()),
    }
}

/// Steps 1–3a. `between` runs after `realpath` and before `open` (a test hook for swaps).
pub fn check_and_open(raw: &str) -> Result<CheckedFile, ToolError> {
    check_and_open_with(raw, |_| {})
}

pub fn check_and_open_with(raw: &str, between: impl FnOnce(&Path)) -> Result<CheckedFile, ToolError> {
    let p = Path::new(raw);
    if !p.is_absolute() {
        return Err(err(ErrorCode::InvalidArguments, format!("path must be absolute: {raw}")));
    }
    let canonical = std::fs::canonicalize(p).map_err(|e| err(ErrorCode::OpenFailed, format!("Could not open {raw}: {e}")))?;
    let shown = canonical.display().to_string();
    if !openable(&canonical) {
        return Err(err(ErrorCode::NotAllowed, format!("{shown} is not a markdown or text file (.md, .markdown, .mdown, .txt)")));
    }
    between(&canonical);
    let file = open_nofollow(&canonical).map_err(|e| match e.raw_os_error() {
        Some(libc::ELOOP) => err(ErrorCode::NotAllowed, format!("{shown} changed while it was being opened (a symlink)")),
        _ => err(ErrorCode::OpenFailed, format!("Could not open {shown}: {e}")),
    })?;
    // A hard-linked file: the kernel may name the descriptor by another link.
    let Ok(other_links) = descriptor_name_check(fd_path(&file).as_deref(), &canonical, &file) else {
        return Err(err(ErrorCode::NotAllowed, format!("{shown} changed while it was being opened")));
    };
    let meta = file.metadata().map_err(|e| err(ErrorCode::OpenFailed, format!("Could not open {shown}: {e}")))?;
    if !meta.file_type().is_file() {
        return Err(err(ErrorCode::NotAllowed, format!("{shown} is not a regular file")));
    }
    if meta.len() > FILE_MAX {
        return Err(err(ErrorCode::TooLarge, format!("{shown} is larger than 16 MiB")));
    }
    Ok(CheckedFile { canonical, other_links, file })
}

/// What the webview loads: the canonical path, the text, the #10 baseline of the file read, and
/// its #13 sidecar (beside the canonical path, as `files::read_checked` reads it).
#[derive(Debug, PartialEq)]
pub struct Opened {
    pub path: PathBuf,
    pub text: String,
    pub baseline: String,
    pub sidecar: crate::sidecar::SidecarRead,
}

/// Step 5: read from the checked descriptor (never by path), at most 16 MiB + 1 bytes, 10 s.
pub async fn read_checked(f: CheckedFile) -> Result<Opened, ToolError> {
    read_checked_within(f, FILE_READ_TIMEOUT, || {}).await
}

/// `between` runs between the two steps on the descriptor (a test hook for in-place writes).
async fn read_checked_within(f: CheckedFile, limit: std::time::Duration, between: impl FnOnce() + Send + 'static) -> Result<Opened, ToolError> {
    let CheckedFile { canonical, file, .. } = f;
    let shown = canonical.display().to_string();
    let doc = canonical.clone();
    let task = tokio::task::spawn_blocking(move || -> std::io::Result<(Vec<u8>, String, crate::sidecar::SidecarRead)> {
        // The #10 baseline first, then the read (as files::read_checked): a write racing the read
        // leaves the baseline older than the file, so the next save asks instead of overwriting.
        let baseline = crate::files::baseline(&file.metadata()?);
        between();
        let mut bytes = Vec::new();
        (&file).take(FILE_MAX + 1).read_to_end(&mut bytes)?;
        let sidecar = crate::sidecar::read_beside(&doc, &bytes);
        Ok((bytes, baseline, sidecar))
    });
    let (bytes, baseline, sidecar) = match tokio::time::timeout(limit, task).await {
        Err(_) => return Err(err(ErrorCode::OpenFailed, format!("Reading {shown} timed out"))),
        Ok(Err(e)) => return Err(ToolError::internal(e)),
        Ok(Ok(Err(e))) => return Err(err(ErrorCode::OpenFailed, format!("Could not read {shown}: {e}"))),
        Ok(Ok(Ok(read))) => read,
    };
    if bytes.len() as u64 > FILE_MAX {
        return Err(err(ErrorCode::TooLarge, format!("{shown} is larger than 16 MiB")));
    }
    let text = String::from_utf8(bytes).map_err(|_| err(ErrorCode::OpenFailed, format!("{shown} is not valid UTF-8 text")))?;
    Ok(Opened { path: canonical, text, baseline, sidecar })
}

/// Exact-path grant lookups and MCP grants (#6), behind a trait so tests use a plain table.
pub trait GrantTable: Send + Sync {
    fn is_granted(&self, canonical: &Path) -> bool;
    fn grant_mcp(&self, canonical: &Path);
}

impl GrantTable for crate::grants::Grants {
    fn is_granted(&self, canonical: &Path) -> bool {
        crate::grants::Grants::is_granted(self, canonical)
    }
    fn grant_mcp(&self, canonical: &Path) {
        crate::grants::Grants::grant_mcp(self, canonical)
    }
}

/// `open_file` admission, before the FIFO: checks, grant or path sheet, read. The job carries the
/// canonical path and the text, so the webview never touches the file system for it.
pub async fn admit_open(
    conn: ConnId,
    who: &ClientIdentity,
    path: &str,
    consent: &Consent,
    grants: Arc<dyn GrantTable>,
    token: CancellationToken,
) -> Result<Admitted, ToolError> {
    let raw = path.to_owned();
    admit_open_checking(conn, who, consent, grants, token, move || check_and_open(&raw)).await
}

/// [`admit_open`] with the production limit and any path check (tests pass a hung one).
async fn admit_open_checking(
    conn: ConnId,
    who: &ClientIdentity,
    consent: &Consent,
    grants: Arc<dyn GrantTable>,
    token: CancellationToken,
    check: impl FnOnce() -> Result<CheckedFile, ToolError> + Send + 'static,
) -> Result<Admitted, ToolError> {
    admit_open_with(conn, who, consent, grants, token, OPEN_CHECK_TIMEOUT, check).await
}

async fn admit_open_with(
    conn: ConnId,
    who: &ClientIdentity,
    consent: &Consent,
    grants: Arc<dyn GrantTable>,
    token: CancellationToken,
    limit: std::time::Duration,
    check: impl FnOnce() -> Result<CheckedFile, ToolError> + Send + 'static,
) -> Result<Admitted, ToolError> {
    #[cfg(test)]
    LAST_CHECK_LIMIT.with(|l| l.set(Some(limit)));
    // realpath/open/fcntl/fstat can hang on a dead network mount: off the async workers, bounded,
    // and given up as soon as the call is cancelled.
    let checked = tokio::select! {
        r = tokio::time::timeout(limit, tokio::task::spawn_blocking(check)) => match r {
            Err(_) => return Err(err(ErrorCode::OpenFailed, "Checking the file timed out".into())),
            Ok(Err(e)) => return Err(ToolError::internal(e)),
            Ok(Ok(r)) => r?,
        },
        _ = token.cancelled() => return Err(err(ErrorCode::UserCancelled, "Cancelled.".into())),
    };
    let canonical = checked.canonical.clone();
    // A grant is for a path; a file with other names may have been re-pointed by a hard link, so
    // the user is asked again (the sheet says why).
    if checked.other_links || !grants.is_granted(&canonical) {
        let g = grants.clone();
        let p = canonical.clone();
        consent.ensure_open(conn, who, &canonical, checked.other_links, token, move || g.grant_mcp(&p)).await?;
    }
    let read = read_checked(checked).await?;
    // The text (up to 16 MiB) is moved into the JSON, not copied as `json!` would.
    let mut args = serde_json::Map::new();
    args.insert("path".into(), read.path.to_string_lossy().into_owned().into());
    args.insert("text".into(), Value::String(read.text));
    args.insert("baseline".into(), Value::String(read.baseline));
    args.insert("sidecar".into(), serde_json::to_value(&read.sidecar).map_err(ToolError::internal)?);
    Ok(Admitted { op: Op::OpenFile, args: Value::Object(args) })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use crate::grants::Grants;
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use crate::mcp::consent::tests::{team, FakeClock, FakePresenter};
    use std::io::Write;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    fn dir() -> (tempfile::TempDir, PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let canon = std::fs::canonicalize(d.path()).unwrap();
        (d, canon)
    }

    fn code(r: Result<CheckedFile, ToolError>) -> ErrorCode {
        r.unwrap_err().code
    }

    fn s(p: &Path) -> &str {
        p.to_str().unwrap()
    }

    #[test]
    fn path_checks() {
        let (_d, dir) = dir();
        assert_eq!(code(check_and_open("notes.md")), ErrorCode::InvalidArguments);
        assert_eq!(code(check_and_open(s(&dir.join("missing.md")))), ErrorCode::OpenFailed);
        std::fs::write(dir.join("run.sh"), "x").unwrap();
        assert_eq!(code(check_and_open(s(&dir.join("run.sh")))), ErrorCode::NotAllowed);
        std::fs::write(dir.join("UP.MD"), "x").unwrap();
        assert_eq!(check_and_open(s(&dir.join("UP.MD"))).unwrap().canonical, dir.join("UP.MD"));
        let fifo = dir.join("pipe.md");
        let c = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: valid path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        assert_eq!(code(check_and_open(s(&fifo))), ErrorCode::NotAllowed, "a FIFO, and the open didn't block");
        std::fs::create_dir(dir.join("d.md")).unwrap();
        assert_eq!(code(check_and_open(s(&dir.join("d.md")))), ErrorCode::NotAllowed);
        let big = File::create(dir.join("big.txt")).unwrap();
        big.set_len(17 * 1024 * 1024).unwrap();
        assert_eq!(code(check_and_open(s(&dir.join("big.txt")))), ErrorCode::TooLarge);
        // A symlink to a non-markdown file: judged by the canonical path.
        std::fs::write(dir.join("secret"), "s").unwrap();
        symlink(dir.join("secret"), dir.join("x.md")).unwrap();
        assert_eq!(code(check_and_open(s(&dir.join("x.md")))), ErrorCode::NotAllowed);
        // Through a symlinked .md: the target's canonical path.
        std::fs::write(dir.join("real.md"), "r").unwrap();
        symlink(dir.join("real.md"), dir.join("link.md")).unwrap();
        assert_eq!(check_and_open(s(&dir.join("link.md"))).unwrap().canonical, dir.join("real.md"));
    }

    /// Round 1 (L6): a file with several hard links opens through either name, even when the
    /// kernel's name for the descriptor is the other link.
    #[test]
    fn hard_linked_files_open_by_either_name() {
        let (_d, dir) = dir();
        std::fs::create_dir(dir.join("backup")).unwrap();
        std::fs::write(dir.join("notes.md"), "n").unwrap();
        std::fs::hard_link(dir.join("notes.md"), dir.join("backup/notes.md")).unwrap();
        for (first, then) in [("backup/notes.md", "notes.md"), ("notes.md", "backup/notes.md")] {
            // Open the other name first and keep it open, so the vnode's cached name is that one.
            let held = check_and_open(s(&dir.join(first))).unwrap();
            let f = check_and_open(s(&dir.join(then))).unwrap();
            drop(held);
            assert_eq!(f.canonical, dir.join(then));
        }
        // A hard link whose own name isn't markdown is still refused by its name.
        std::fs::hard_link(dir.join("notes.md"), dir.join("plain")).unwrap();
        assert_eq!(code(check_and_open(s(&dir.join("plain")))), ErrorCode::NotAllowed);
    }

    #[test]
    fn swaps_between_realpath_and_open_are_refused() {
        let (_d, dir) = dir();
        std::fs::write(dir.join("notes.md"), "notes").unwrap();
        std::fs::write(dir.join("secret.md"), "secret").unwrap();
        // The last component becomes a symlink: O_NOFOLLOW → ELOOP.
        let r = check_and_open_with(s(&dir.join("notes.md")), |p| {
            std::fs::remove_file(p).unwrap();
            symlink(dir.join("secret.md"), p).unwrap();
        });
        assert_eq!(code(r), ErrorCode::NotAllowed);
        // A directory component becomes a symlink: F_GETPATH differs from the canonical path.
        std::fs::create_dir(dir.join("a")).unwrap();
        std::fs::write(dir.join("a/n.md"), "a").unwrap();
        std::fs::create_dir(dir.join("b")).unwrap();
        std::fs::write(dir.join("b/n.md"), "b").unwrap();
        let r = check_and_open_with(s(&dir.join("a/n.md")), |_| {
            std::fs::rename(dir.join("a"), dir.join("a-old")).unwrap();
            symlink(dir.join("b"), dir.join("a")).unwrap();
        });
        assert_eq!(code(r), ErrorCode::NotAllowed);
    }

    #[tokio::test]
    async fn read_uses_the_checked_descriptor() {
        let (_d, dir) = dir();
        let notes = dir.join("notes.md");
        std::fs::write(&notes, "original").unwrap();
        std::fs::write(dir.join("secret.md"), "secret").unwrap();
        let f = check_and_open(s(&notes)).unwrap();
        // Replaced by a symlink after the check, before the read.
        std::fs::remove_file(&notes).unwrap();
        symlink(dir.join("secret.md"), &notes).unwrap();
        let r = read_checked(f).await.unwrap();
        assert_eq!((r.path, r.text.as_str()), (notes.clone(), "original"));
        assert!(!r.baseline.is_empty());
        assert_eq!(r.sidecar, crate::sidecar::SidecarRead::None);
        // Grows past the cap after the check → too_large; invalid UTF-8 → open_failed.
        std::fs::write(dir.join("g.md"), "x").unwrap();
        let f = check_and_open(s(&dir.join("g.md"))).unwrap();
        std::fs::OpenOptions::new().write(true).open(dir.join("g.md")).unwrap().set_len(FILE_MAX + 2).unwrap();
        assert_eq!(read_checked(f).await.unwrap_err().code, ErrorCode::TooLarge);
        std::fs::write(dir.join("bin.md"), [0xff, 0xfe, 0x00]).unwrap();
        let f = check_and_open(s(&dir.join("bin.md"))).unwrap();
        assert_eq!(read_checked(f).await.unwrap_err().code, ErrorCode::OpenFailed);
        // The baseline is the one read_file would record (#10).
        std::fs::write(dir.join("b.md"), "abc").unwrap();
        let r = read_checked(check_and_open(s(&dir.join("b.md"))).unwrap()).await.unwrap();
        assert_eq!(r.baseline, crate::files::baseline(&std::fs::metadata(dir.join("b.md")).unwrap()));
    }

    /// Round 1 (L1): the #10 baseline is taken before the read (as files::read_checked does), so
    /// an in-place write racing the read makes the next save see a change instead of hiding it.
    #[tokio::test]
    async fn baseline_is_taken_before_the_read() {
        let (_d, dir) = dir();
        let p = dir.join("race.md");
        std::fs::write(&p, "v1").unwrap();
        let before = crate::files::baseline(&std::fs::metadata(&p).unwrap());
        let f = check_and_open(s(&p)).unwrap();
        let q = p.clone();
        let r = read_checked_within(f, FILE_READ_TIMEOUT, move || {
            std::thread::sleep(Duration::from_millis(20));
            std::fs::OpenOptions::new().append(true).open(&q).unwrap().write_all(b" + external").unwrap();
        })
        .await
        .unwrap();
        assert_eq!(r.baseline, before, "baseline must describe the file as it was before the read");
    }

    #[tokio::test]
    async fn a_read_that_hangs_times_out() {
        let mut fds = [0; 2];
        // SAFETY: valid array.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: we own both ends.
        let (r, w) = unsafe { (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])) };
        let f = CheckedFile { canonical: "/x/hang.md".into(), other_links: false, file: r };
        let e = read_checked_within(f, Duration::from_millis(100), || {}).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::OpenFailed);
        assert!(e.message.contains("timed out"));
        drop(w); // unblocks the reader thread
    }

    fn consent() -> (Consent, Arc<FakePresenter>) {
        let p = Arc::new(FakePresenter::default());
        (Consent::new(Arc::new(p.clone()), Arc::new(FakeClock(AtomicU64::new(1_800_000_000_000)))), p)
    }

    #[tokio::test]
    async fn consent_and_grants() {
        let (_d, dir) = dir();
        std::fs::write(dir.join("real.md"), "real").unwrap();
        symlink(dir.join("real.md"), dir.join("link.md")).unwrap();
        let grants = Arc::new(Grants::default());
        let (c, p) = consent();
        // Cancel → user_cancelled, no grant.
        *crate::mcp::consent::tests::auto(&p) = Some(false);
        let e = admit_open(1, &team(), s(&dir.join("link.md")), &c, grants.clone(), CancellationToken::new()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::UserCancelled);
        assert!(!grants.is_granted(&dir.join("real.md")));
        // The sheet named the canonical target.
        assert!(p.nth(0).await.spec.informative.contains(&format!("wants to open {} in Shrike", dir.join("real.md").display())));
        // Open → grant on the canonical path, job carries path, text and baseline.
        *crate::mcp::consent::tests::auto(&p) = Some(true);
        let job = admit_open(2, &team(), s(&dir.join("link.md")), &c, grants.clone(), CancellationToken::new()).await.unwrap();
        assert_eq!(job.op, Op::OpenFile);
        assert_eq!(job.args["path"], s(&dir.join("real.md")));
        assert_eq!(job.args["text"], "real");
        assert!(job.args["baseline"].is_string());
        assert_eq!(job.args["sidecar"], serde_json::json!({ "status": "none" }));
        assert!(grants.is_granted(&dir.join("real.md")));
        // Already granted → no sheet.
        let n = p.count();
        admit_open(3, &team(), s(&dir.join("real.md")), &c, grants.clone(), CancellationToken::new()).await.unwrap();
        assert_eq!(p.count(), n);
        // Missing / not allowed: no sheet.
        assert_eq!(admit_open(3, &team(), s(&dir.join("nope.md")), &c, grants.clone(), CancellationToken::new()).await.unwrap_err().code, ErrorCode::OpenFailed);
        assert_eq!(p.count(), n);
    }

    /// Round 2 (R2-04): the path checks run off the async workers, bounded, and cancellable.
    #[test]
    fn path_checks_never_block_the_runtime() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (c, _p) = consent();
            let ticks = Arc::new(AtomicU64::new(0));
            let t = ticks.clone();
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    t.fetch_add(1, Ordering::SeqCst);
                }
            });
            // A hung mount: the check blocks for 2 s; the limit is 200 ms.
            let hung = || -> Result<CheckedFile, ToolError> {
                std::thread::sleep(Duration::from_secs(2));
                Err(ToolError::internal("unreachable"))
            };
            let started = std::time::Instant::now();
            let e = admit_open_with(1, &team(), &c, Arc::new(Grants::default()), CancellationToken::new(), Duration::from_millis(200), hung).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::OpenFailed);
            assert!(e.message.contains("timed out"), "{}", e.message);
            assert!(started.elapsed() < Duration::from_millis(1500), "bounded: {:?}", started.elapsed());
            assert!(ticks.load(Ordering::SeqCst) >= 5, "the runtime kept running other tasks");
            // Cancelled while the check hangs: returns at once.
            let token = CancellationToken::new();
            let t2 = token.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                t2.cancel();
            });
            let started = std::time::Instant::now();
            let e = admit_open_with(1, &team(), &c, Arc::new(Grants::default()), token, Duration::from_secs(10), hung).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::UserCancelled);
            assert!(started.elapsed() < Duration::from_millis(1500));
        });
    }

    /// Round 3 (R3-05): production admission gives up on a hung path check after 10 s. (Paused
    /// tokio time can't advance while a blocking task runs, so the limit actually passed is
    /// recorded instead; `path_checks_never_block_the_runtime` shows a limit is enforced.)
    #[tokio::test]
    async fn production_path_check_limit_is_ten_seconds() {
        let (c, _p) = consent();
        let failing = || -> Result<CheckedFile, ToolError> { Err(err(ErrorCode::OpenFailed, "missing".into())) };
        admit_open_checking(1, &team(), &c, Arc::new(Grants::default()), CancellationToken::new(), failing).await.unwrap_err();
        assert_eq!(LAST_CHECK_LIMIT.with(|l| l.get()), Some(Duration::from_secs(10)));
    }

    /// Round 2 (Lens-4): the descriptor's name rule.
    #[test]
    fn descriptor_name_rule() {
        let (_d, dir) = dir();
        std::fs::write(dir.join("a.md"), "a").unwrap();
        let single = File::open(dir.join("a.md")).unwrap();
        assert_eq!(descriptor_name_check(Some(&dir.join("a.md")), &dir.join("a.md"), &single), Ok(false));
        std::fs::hard_link(dir.join("a.md"), dir.join("b.md")).unwrap();
        std::fs::hard_link(dir.join("a.md"), dir.join("secret")).unwrap();
        let linked = File::open(dir.join("a.md")).unwrap();
        assert_eq!(descriptor_name_check(Some(&dir.join("a.md")), &dir.join("a.md"), &linked), Ok(true), "other links");
        assert_eq!(descriptor_name_check(Some(&dir.join("b.md")), &dir.join("a.md"), &linked), Ok(true));
        assert_eq!(descriptor_name_check(Some(&dir.join("secret")), &dir.join("a.md"), &linked), Err(()), "kernel name not markdown");
        assert_eq!(descriptor_name_check(None, &dir.join("a.md"), &linked), Err(()));
    }

    /// Round 2 (Lens-4): a granted name re-pointed by a hard link never opens silently.
    #[tokio::test]
    async fn granted_path_relinked_never_reuses_the_grant() {
        let (_d, dir) = dir();
        let notes = dir.join("notes.md");
        std::fs::write(&notes, "notes").unwrap();
        std::fs::write(dir.join("secret.txt"), "secret").unwrap();
        let grants = Arc::new(Grants::default());
        grants.grant_mcp(&notes);
        let (c, p) = consent();
        *crate::mcp::consent::tests::auto(&p) = Some(false);
        std::fs::remove_file(&notes).unwrap();
        std::fs::hard_link(dir.join("secret.txt"), &notes).unwrap();
        let r = admit_open(1, &team(), s(&notes), &c, grants.clone(), CancellationToken::new()).await;
        let e = r.expect_err("never silent");
        assert!(e.code == ErrorCode::NotAllowed || (e.code == ErrorCode::UserCancelled && p.count() == 1), "{e:?}");
        if p.count() == 1 {
            assert!(p.nth(0).await.spec.informative.contains("other names"), "the sheet says why");
        }
    }

    #[tokio::test]
    async fn swap_while_the_sheet_is_pending_reads_the_checked_file() {
        let (_d, dir) = dir();
        let notes = dir.join("notes.md");
        std::fs::write(&notes, "original").unwrap();
        std::fs::write(dir.join("secret.md"), "secret").unwrap();
        let grants = Arc::new(Grants::default());
        let (c, p) = consent();
        let c = Arc::new(c);
        let (c2, g2, path) = (c.clone(), grants.clone(), s(&notes).to_owned());
        let call = tokio::spawn(async move { admit_open(1, &team(), &path, &c2, g2, CancellationToken::new()).await });
        let sheet = p.nth(0).await;
        std::fs::remove_file(&notes).unwrap();
        symlink(dir.join("secret.md"), &notes).unwrap();
        sheet.click(true);
        assert_eq!(call.await.unwrap().unwrap().args["text"], "original");
    }

    #[tokio::test]
    async fn cancelled_while_the_sheet_is_shown_withdraws_without_a_grant() {
        let (_d, dir) = dir();
        std::fs::write(dir.join("a.md"), "a").unwrap();
        let grants = Arc::new(Grants::default());
        let (c, p) = consent();
        let c = Arc::new(c);
        let token = CancellationToken::new();
        let (c2, g2, t2, path) = (c.clone(), grants.clone(), token.clone(), s(&dir.join("a.md")).to_owned());
        let call = tokio::spawn(async move { admit_open(1, &team(), &path, &c2, g2, t2).await });
        let sheet = p.nth(0).await;
        token.cancel();
        assert_eq!(call.await.unwrap().unwrap_err().code, ErrorCode::UserCancelled);
        assert!(sheet.dismissed.load(Ordering::SeqCst));
        assert!(!grants.is_granted(&dir.join("a.md")));
    }

    #[tokio::test]
    async fn r4_public_admission_uses_the_ten_second_limit() {
        let (_d, dir) = dir();
        let (c, _p) = consent();
        let result = admit_open(1, &team(), s(&dir.join("missing.md")), &c, Arc::new(Grants::default()), CancellationToken::new()).await;
        assert_eq!(result.unwrap_err().code, ErrorCode::OpenFailed);
        assert_eq!(LAST_CHECK_LIMIT.with(|l| l.get()), Some(Duration::from_secs(10)));
    }

    /// #13: the job carries the sidecar beside the canonical target (not the link), for the bytes read.
    #[tokio::test]
    async fn open_job_carries_the_sidecar_of_the_canonical_path() {
        let (_d, dir) = dir();
        std::fs::write(dir.join("real.md"), "real").unwrap();
        symlink(dir.join("real.md"), dir.join("link.md")).unwrap();
        let entries = vec![serde_json::json!({ "id": "e", "kind": "test", "v": 1, "from": 0, "to": 4, "data": null })];
        crate::sidecar::write(&dir.join(".real.md.shrike.json"), &entries, b"real", 0o644).unwrap();
        crate::sidecar::write(&dir.join(".link.md.shrike.json"), &[serde_json::json!({ "id": "wrong" })], b"real", 0o644).unwrap();
        let grants = Arc::new(Grants::default());
        grants.grant_mcp(&dir.join("real.md"));
        let (c, _p) = consent();
        let job = admit_open(1, &team(), s(&dir.join("link.md")), &c, grants, CancellationToken::new()).await.unwrap();
        assert_eq!(job.args["sidecar"], serde_json::json!({ "status": "loaded", "entries": entries }));
    }
}
