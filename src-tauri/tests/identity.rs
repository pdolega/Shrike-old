//! Client identity from the kernel, with the real `shrike --mcp` shim as the peer (it blocks on
//! stdin, so it stays alive while we look at it; HOME is a temp dir and no app is running).

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use shrike_lib::mcp::identity::{identify, SelfInfo, Signer};

const SHIM: &str = env!("CARGO_BIN_EXE_shrike");

/// Shrike as seen by the app: unsigned/ad-hoc dev build named `shrike`.
fn own() -> SelfInfo {
    SelfInfo { signer: Signer::Unsigned, exe_name: "shrike".into() }
}

fn spawn(cmd: &mut Command, home: &Path) -> Child {
    let child = cmd.env("HOME", home).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    std::thread::sleep(Duration::from_millis(200));
    child
}

fn stop(mut c: Child) {
    drop(c.stdin.take()); // EOF: the shim exits
    let _ = c.wait();
}

#[test]
fn shim_peer_is_attributed_to_its_parent() {
    let home = tempfile::tempdir().unwrap();
    let shim = spawn(Command::new(SHIM).arg("--mcp"), home.path());
    let id = identify(shim.id() as i32, &own()).unwrap();
    assert!(id.via_shim, "{id:?}");
    // The client is this test process.
    let me = std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
    assert_eq!(id.exe, me);
    assert!(!id.launcher);
    assert_eq!(id.key(), format!("unsigned:{}", me.display()));
    stop(shim);

    // A copy elsewhere (translocated / second install) is still recognised: no path equality.
    let other = tempfile::tempdir().unwrap();
    let copy = other.path().join("shrike");
    std::fs::copy(SHIM, &copy).unwrap();
    let shim = spawn(Command::new(&copy).arg("--mcp"), home.path());
    assert!(identify(shim.id() as i32, &own()).unwrap().via_shim);
    stop(shim);

    // Not the shim: another file name, or no --mcp.
    let renamed = other.path().join("helper");
    std::fs::copy(SHIM, &renamed).unwrap();
    let not_shim = spawn(Command::new(&renamed).arg("--mcp"), home.path());
    let id = identify(not_shim.id() as i32, &own()).unwrap();
    assert!(!id.via_shim);
    assert!(id.signer_label().ends_with("(connected directly)"), "{}", id.signer_label());
    stop(not_shim);
    let mut sleep = Command::new("/bin/sleep").arg("5").spawn().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert!(!identify(sleep.id() as i32, &own()).unwrap().via_shim);
    sleep.kill().unwrap();
    let _ = sleep.wait();
}

#[test]
fn shim_under_a_shell_or_orphaned_is_an_unverified_launcher() {
    let home = tempfile::tempdir().unwrap();
    // `; true` keeps sh from exec-ing the shim, so sh stays its parent.
    let sh = spawn(Command::new("/bin/sh").args(["-c", &format!("'{SHIM}' --mcp; true")]), home.path());
    std::thread::sleep(Duration::from_millis(200));
    let shim_pid = children_of(sh.id() as i32).into_iter().next().expect("shim child of sh");
    let id = identify(shim_pid, &own()).unwrap();
    assert!(id.via_shim && id.launcher, "{id:?}");
    // macOS's /bin/sh runs the selected shell (bash by default): that is the process seen.
    let shell = id.exe.file_name().unwrap().to_string_lossy().into_owned();
    assert!(["sh", "bash", "dash", "zsh"].contains(&shell.as_str()), "{shell}");
    assert_eq!(id.key(), format!("unsigned:launcher:{}", id.exe.display()));
    assert_eq!(id.signer_label(), format!("launched by {shell} — identity not verified"));
    assert!(matches!(id.signer, Signer::ApplePlatform { .. }), "{:?}", id.signer);
    stop(sh);

    // Orphaned: sh starts the shim in the background (stdin explicitly kept) and exits.
    let mut sh = Command::new("/bin/sh")
        .args(["-c", &format!("'{SHIM}' --mcp <&0 & echo $!")])
        .env("HOME", home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(sh.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let pid: i32 = line.trim().parse().unwrap();
    let stdin = sh.stdin.take(); // `wait` would close it, and the shim would exit on EOF
    let _ = sh.wait();
    std::thread::sleep(Duration::from_millis(200));
    let id = identify(pid, &own()).unwrap();
    assert!(id.via_shim && id.launcher, "{id:?}");
    assert!(id.key().starts_with("unsigned:launcher:"), "{}", id.key());
    drop(stdin);
    // SAFETY: plain kill of the orphan we started.
    unsafe { libc::kill(pid, libc::SIGTERM) };
}

/// Pids whose parent is `ppid` (via `pgrep -P`).
fn children_of(ppid: i32) -> Vec<i32> {
    let out = Command::new("/usr/bin/pgrep").args(["-P", &ppid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect()
}

/// Review (argv): Shrike's own binary can't be used as an unrecognised shim to hide the caller.
#[test]
fn shrike_binary_not_shaped_like_the_shim_is_refused() {
    // `shrike --mcp <extra>` doesn't serve (it would otherwise be classified as "connected directly").
    let home = tempfile::tempdir().unwrap();
    let out = Command::new(SHIM).args(["--mcp", "x"]).env("HOME", home.path()).stdin(Stdio::null()).output().unwrap();
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    assert!(out.stdout.is_empty());
    // A peer that is Shrike (same file name) but not the shim gets no identity of its own.
    let d = tempfile::tempdir().unwrap();
    let fake = d.path().join("shrike");
    std::fs::copy("/bin/sleep", &fake).unwrap();
    let mut p = Command::new(&fake).arg("5").spawn().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(identify(p.id() as i32, &own()), None);
    p.kill().unwrap();
    let _ = p.wait();
}
