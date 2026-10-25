//! The process umask (#20): new files get `0666 & ~umask`, as `open(O_CREAT, 0666)` would.

use std::sync::{Mutex, OnceLock};

/// The umask, read once. macOS has no getter that leaves it alone, so it is read by setting and
/// restoring it through [`with_umask`]: [`init`] does that first thing in `run()`, before any other
/// thread exists. Later (lazy) reads, as in the unit tests, can't interleave with another
/// temporary umask (the MCP bind's 077): both hold [`LOCK`].
static UMASK: OnceLock<u32> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());

/// Runs `f` with the process umask set to `mask`, then restores it. Returns `f`'s result and the
/// umask it replaced. Every temporary umask change goes through here, so none interleave.
pub(crate) fn with_umask<T>(mask: u32, f: impl FnOnce() -> T) -> (T, u32) {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // SAFETY: umask has no preconditions; the old mask is restored right after `f`.
    let old = unsafe { libc::umask(mask as libc::mode_t) };
    let out = f();
    // SAFETY: as above.
    unsafe { libc::umask(old) };
    (out, u32::from(old))
}

/// The umask (see [`UMASK`]), read on first use. The temporary 022 is the common default: where it
/// is the umask, nothing changes even for a moment.
fn umask() -> u32 {
    *UMASK.get_or_init(|| with_umask(0o022, || ()).1)
}

/// Reads the umask now. Call before starting threads.
pub fn init() {
    umask();
}

/// A new file's mode: read/write as far as the umask allows (0644 under the usual 022).
pub(crate) fn new_file_mode() -> u32 {
    0o666 & !umask()
}

/// In a child test process (see [`crate::test_child`]): the umask it runs under.
#[cfg(test)]
pub(crate) fn child_mask() -> Option<u32> {
    let mask = std::env::var_os("SHRIKE_UMASK_CHILD")?;
    Some(u32::from_str_radix(mask.to_str().unwrap(), 8).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Round 1 (F1): the lazy read can't land inside another temporary umask (the MCP bind's 077).
    #[test]
    fn umask_read_waits_for_a_temporary_umask() {
        crate::test_child::check(crate::test_child::spawn("umask::tests::umask_race_child", ("SHRIKE_UMASK_CHILD", "027")), "umask 027");
    }

    #[test]
    #[ignore = "run by umask_read_waits_for_a_temporary_umask in its own process"]
    fn umask_race_child() {
        let Some(mask) = child_mask() else { return };
        // SAFETY: no other thread exists yet.
        unsafe { libc::umask(mask as libc::mode_t) };
        let inside = std::sync::Arc::new(std::sync::Barrier::new(2));
        let bind = {
            let inside = inside.clone();
            std::thread::spawn(move || {
                with_umask(0o077, || {
                    inside.wait();
                    std::thread::sleep(std::time::Duration::from_millis(100));
                })
            })
        };
        inside.wait(); // the 077 is in place now
        assert_eq!(new_file_mode(), 0o666 & !mask, "read the real umask, not the temporary 077");
        bind.join().unwrap();
        // SAFETY: the other thread has ended.
        assert_eq!(u32::from(unsafe { libc::umask(0) }), mask, "left as it was");
    }
}
