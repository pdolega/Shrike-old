//! The app's end of the bridge: a 0600 Unix socket in a 0700 directory, single-instance by
//! `flock`, the peer's uid checked from the kernel, then per-call admission (consent, `open_file`
//! policy) outside the queue and one app-wide FIFO to the webview.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;
use tokio::io::BufReader;
use tokio::net::unix::OwnedWriteHalf;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::lock;
use super::shim::{MCP_DIR, SOCKET_NAME};
use super::types::{check_args, ClientInfo, ErrorCode, ToolError, EDIT_DOCUMENT, GET_DOCUMENT, OPEN_FILE};
use super::wire::{read_msg, write_msg, AppMsg, ShimMsg, HELLO_TIMEOUT, PROTO, VERSION};

const LOCK_NAME: &str = "mcp.lock";
/// `sizeof(sockaddr_un.sun_path)` on macOS, including the terminating NUL.
const SUN_PATH_MAX: usize = 104;

#[derive(Debug)]
pub enum EndpointError {
    /// `mcp/` exists but is a symlink, not a directory, or not ours.
    BadDir(String),
    /// Another Shrike instance serves MCP.
    LockHeld,
    PathTooLong(PathBuf),
    Io(&'static str, io::Error),
}

impl std::fmt::Display for EndpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EndpointError::BadDir(why) => write!(f, "{why}"),
            EndpointError::LockHeld => write!(f, "another Shrike instance is serving MCP"),
            EndpointError::PathTooLong(p) => write!(f, "socket path too long ({} bytes, max {}): {}", p.as_os_str().len(), SUN_PATH_MAX - 1, p.display()),
            EndpointError::Io(what, e) => write!(f, "{what}: {e}"),
        }
    }
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// `base/mcp`: created 0700, or, if it exists, it must be a real directory (not a symlink) owned
/// by our euid, and is tightened to 0700.
pub fn prepare_dir(base: &Path) -> Result<PathBuf, EndpointError> {
    fs::create_dir_all(base).map_err(|e| EndpointError::Io("create app support dir", e))?;
    let dir = base.join(MCP_DIR);
    match fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|e| EndpointError::Io("create mcp dir", e))?;
        }
        Err(e) => return Err(EndpointError::Io("inspect mcp dir", e)),
        Ok(m) if m.file_type().is_symlink() => return Err(EndpointError::BadDir(format!("{} is a symlink", dir.display()))),
        Ok(m) if !m.is_dir() => return Err(EndpointError::BadDir(format!("{} is not a directory", dir.display()))),
        Ok(m) if m.uid() != euid() => return Err(EndpointError::BadDir(format!("{} is owned by uid {}", dir.display(), m.uid()))),
        Ok(_) => {}
    }
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| EndpointError::Io("chmod mcp dir", e))?;
    Ok(dir)
}

/// Holds the instance lock for as long as MCP is served (the kernel drops it on exit or crash).
pub struct Endpoint {
    _lock: File,
    pub sock: PathBuf,
}

/// Take the instance lock, replace a stale socket and bind a new one (0600, bound under umask 077).
/// Synchronous: called in Tauri `setup`, before the webview can issue file commands, so the
/// temporary umask can't affect a save.
pub fn bind(dir: &Path) -> Result<(Endpoint, std::os::unix::net::UnixListener), EndpointError> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(dir.join(LOCK_NAME))
        .map_err(|e| EndpointError::Io("open lock", e))?;
    // SAFETY: flock on a descriptor we own.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let e = io::Error::last_os_error();
        return Err(match e.raw_os_error() {
            Some(libc::EWOULDBLOCK) => EndpointError::LockHeld,
            _ => EndpointError::Io("lock", e),
        });
    }
    let sock = dir.join(SOCKET_NAME);
    if sock.as_os_str().len() + 1 > SUN_PATH_MAX {
        return Err(EndpointError::PathTooLong(sock));
    }
    match fs::remove_file(&sock) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(EndpointError::Io("remove stale socket", e)),
        _ => {}
    }
    let (bound, _) = crate::umask::with_umask(0o077, || std::os::unix::net::UnixListener::bind(&sock));
    let listener = bound.map_err(|e| EndpointError::Io("bind", e))?;
    fs::set_permissions(&sock, fs::Permissions::from_mode(0o600)).map_err(|e| EndpointError::Io("chmod socket", e))?;
    listener.set_nonblocking(true).map_err(|e| EndpointError::Io("set nonblocking", e))?;
    Ok((Endpoint { _lock: lock, sock }, listener))
}

/// The peer, from the kernel (`getpeereid` + `LOCAL_PEEREPID` on macOS).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Peer {
    pub uid: u32,
    pub pid: Option<i32>,
}

pub fn peer_of(s: &UnixStream) -> io::Result<Peer> {
    let c = s.peer_cred()?;
    Ok(Peer { uid: c.uid(), pid: c.pid() })
}

pub type ConnId = u64;

/// One shim connection: kernel peer and the self-reported (untrusted, display-only) clientInfo.
#[derive(Clone, Debug)]
pub struct ConnState {
    pub id: ConnId,
    pub peer: Peer,
    pub client: ClientInfo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    GetDocument,
    EditDocument,
    OpenFile,
}

impl Op {
    pub fn from_tool(tool: &str) -> Option<Op> {
        match tool {
            GET_DOCUMENT => Some(Op::GetDocument),
            EDIT_DOCUMENT => Some(Op::EditDocument),
            OPEN_FILE => Some(Op::OpenFile),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Op::GetDocument => GET_DOCUMENT,
            Op::EditDocument => EDIT_DOCUMENT,
            Op::OpenFile => OPEN_FILE,
        }
    }
}

/// Approved work for the FIFO: the webview op and its arguments (for `open_file`, the canonical
/// path and the text Rust already read).
#[derive(Debug, Clone, PartialEq)]
pub struct Admitted {
    pub op: Op,
    pub args: Value,
}

#[async_trait]
pub trait Handler: Send + Sync + 'static {
    /// Per call, concurrently, outside the FIFO: consent, `open_file` policy. `args` are already
    /// validated. `token` is cancelled when the call is cancelled or its connection closes.
    async fn admit(&self, conn: &ConnState, op: Op, args: Value, token: CancellationToken) -> Result<Admitted, ToolError>;
    /// On the single FIFO worker.
    async fn run(&self, job: Admitted) -> Result<Value, ToolError>;
    fn disconnected(&self, conn: ConnId);
}

struct FifoJob {
    job: Admitted,
    token: CancellationToken,
    reply: oneshot::Sender<Result<Value, ToolError>>,
}

/// Accept connections on `listener` (from [`bind`]) and serve them with `handler`. Must run inside
/// a tokio runtime (`tauri::async_runtime`).
pub fn spawn(listener: std::os::unix::net::UnixListener, handler: Arc<dyn Handler>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let listener = match UnixListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("shrike: MCP disabled: {e}");
                return;
            }
        };
        serve(listener, handler).await;
    })
}

pub async fn serve(listener: UnixListener, handler: Arc<dyn Handler>) {
    let (fifo, mut jobs) = mpsc::unbounded_channel::<FifoJob>();
    let worker = handler.clone();
    tokio::spawn(async move {
        while let Some(FifoJob { job, token, reply }) = jobs.recv().await {
            // Cancelled while queued: dropped, never run (the shim already answered the client).
            if token.is_cancelled() {
                continue;
            }
            let _ = reply.send(worker.run(job).await);
        }
    });
    let next = AtomicU64::new(1);
    loop {
        let stream = match listener.accept().await {
            Ok((s, _)) => s,
            Err(e) => {
                eprintln!("shrike: MCP accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let id = next.fetch_add(1, Ordering::SeqCst);
        tokio::spawn(connection(stream, id, handler.clone(), fifo.clone()));
    }
}

type Writer = Arc<tokio::sync::Mutex<OwnedWriteHalf>>;

async fn send(w: &Writer, m: &AppMsg) {
    let mut w = w.lock().await;
    let _ = write_msg(&mut *w, m).await;
}

async fn connection(stream: UnixStream, id: ConnId, handler: Arc<dyn Handler>, fifo: mpsc::UnboundedSender<FifoJob>) {
    let peer = match peer_of(&stream) {
        Ok(p) if p.uid == euid() => p,
        _ => return, // another user (or unknown): close
    };
    let (r, w) = stream.into_split();
    let mut r = BufReader::new(r);
    let w: Writer = Arc::new(tokio::sync::Mutex::new(w));
    let client = match tokio::time::timeout(HELLO_TIMEOUT, read_msg::<ShimMsg>(&mut r)).await {
        Ok(Ok(Some(ShimMsg::Hello { proto, client, .. }))) if proto == PROTO => client,
        Ok(Ok(Some(ShimMsg::Hello { proto, .. }))) => {
            let message = format!("Shrike {VERSION} speaks bridge protocol {PROTO}; this MCP server speaks {proto}.");
            send(&w, &AppMsg::Error { code: ErrorCode::ProtocolMismatch, message }).await;
            return;
        }
        _ => return,
    };
    send(&w, &AppMsg::Welcome { proto: PROTO, version: VERSION.into() }).await;
    let conn = Arc::new(ConnState { id, peer, client });
    let closed = CancellationToken::new();
    let calls: Arc<Mutex<HashMap<u64, CancellationToken>>> = Arc::default();
    // Any read error, an oversize line or EOF ends the connection.
    while let Ok(Some(msg)) = read_msg::<ShimMsg>(&mut r).await {
        match msg {
            ShimMsg::Call { id: call, tool, args } => {
                let token = closed.child_token();
                lock(&calls).insert(call, token.clone());
                let (conn, handler, fifo, w, calls) = (conn.clone(), handler.clone(), fifo.clone(), w.clone(), calls.clone());
                tokio::spawn(async move {
                    let result = handle_call(&conn, &*handler, &fifo, &tool, args, token.clone()).await;
                    lock(&calls).remove(&call);
                    // Exactly one result per call, unless it was cancelled.
                    if let Some(result) = result.filter(|_| !token.is_cancelled()) {
                        send(&w, &AppMsg::result(call, result)).await;
                    }
                });
            }
            ShimMsg::Cancel { id: call } => {
                if let Some(t) = lock(&calls).remove(&call) {
                    t.cancel();
                }
            }
            ShimMsg::Hello { .. } => {}
        }
    }
    closed.cancel();
    handler.disconnected(id);
}

/// `None`: cancelled (no reply).
async fn handle_call(
    conn: &ConnState,
    handler: &dyn Handler,
    fifo: &mpsc::UnboundedSender<FifoJob>,
    tool: &str,
    args: Value,
    token: CancellationToken,
) -> Option<Result<Value, ToolError>> {
    // Re-validated here: any same-user process can connect.
    let Some(op) = Op::from_tool(tool) else {
        return Some(Err(ToolError::new(ErrorCode::InvalidArguments, format!("unknown tool: {tool}"))));
    };
    if let Some(Err(e)) = check_args(tool, &args) {
        return Some(Err(e));
    }
    let job = match handler.admit(conn, op, args, token.clone()).await {
        Ok(job) => job,
        Err(e) => return Some(Err(e)),
    };
    let (reply, rx) = oneshot::channel();
    if fifo.send(FifoJob { job, token: token.clone(), reply }).is_err() {
        return Some(Err(ToolError::internal("MCP worker stopped")));
    }
    tokio::select! {
        r = rx => Some(r.unwrap_or_else(|_| Err(ToolError::internal("MCP worker dropped the call")))),
        _ = token.cancelled() => None,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::net::unix::OwnedReadHalf;
    use tokio::sync::Notify;

    /// A short base dir (sun_path is 104 bytes).
    fn base() -> tempfile::TempDir {
        tempfile::Builder::new().prefix("shr").tempdir_in("/tmp").unwrap()
    }

    #[test]
    fn prepare_dir_creates_or_tightens_and_refuses_symlinks() {
        let b = base();
        let dir = prepare_dir(b.path()).unwrap();
        assert_eq!(dir, b.path().join("mcp"));
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        prepare_dir(b.path()).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700, "pre-existing 0755 tightened");
        let b2 = base();
        let elsewhere = b2.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, b2.path().join("mcp")).unwrap();
        assert!(matches!(prepare_dir(b2.path()), Err(EndpointError::BadDir(_))));
        let b3 = base();
        fs::write(b3.path().join("mcp"), "").unwrap();
        assert!(matches!(prepare_dir(b3.path()), Err(EndpointError::BadDir(_))));
    }

    #[test]
    fn bind_is_single_instance_replaces_stale_sockets_and_is_0600() {
        let b = base();
        let dir = prepare_dir(b.path()).unwrap();
        fs::write(dir.join(SOCKET_NAME), "stale").unwrap();
        let (first, _l) = bind(&dir).unwrap();
        let m = fs::symlink_metadata(&first.sock).unwrap();
        assert!(std::os::unix::fs::FileTypeExt::is_socket(&m.file_type()), "stale file replaced");
        assert_eq!(m.mode() & 0o777, 0o600);
        assert!(matches!(bind(&dir), Err(EndpointError::LockHeld)));
        drop(first);
        let (second, _l2) = bind(&dir).unwrap();
        assert!(second.sock.exists());
    }

    #[test]
    fn overlong_socket_path_is_refused() {
        let b = base();
        let deep = b.path().join("x".repeat(100));
        let dir = prepare_dir(&deep).unwrap();
        assert!(matches!(bind(&dir), Err(EndpointError::PathTooLong(_))));
    }

    #[derive(Default)]
    struct Fake {
        /// Calls of connections whose client name is "slow" wait here in admit.
        gate: Notify,
        log: Mutex<Vec<String>>,
        running: AtomicU64,
        disconnected: Mutex<Vec<ConnId>>,
        fail_run: bool,
    }

    #[async_trait]
    impl Handler for Fake {
        async fn admit(&self, conn: &ConnState, op: Op, args: Value, token: CancellationToken) -> Result<Admitted, ToolError> {
            if conn.client.name == "slow" {
                tokio::select! {
                    _ = self.gate.notified() => {}
                    _ = token.cancelled() => return Err(ToolError::new(ErrorCode::NotApproved, "withdrawn")),
                }
            }
            Ok(Admitted { op, args })
        }
        async fn run(&self, job: Admitted) -> Result<Value, ToolError> {
            assert_eq!(self.running.fetch_add(1, Ordering::SeqCst), 0, "FIFO jobs never run concurrently");
            let tag = job.args.get("from").cloned().unwrap_or(json!(null));
            lock(&self.log).push(format!("start {tag}"));
            tokio::time::sleep(Duration::from_millis(20)).await;
            lock(&self.log).push(format!("end {tag}"));
            self.running.fetch_sub(1, Ordering::SeqCst);
            if self.fail_run {
                return Err(ToolError::internal("boom"));
            }
            Ok(json!({"op": job.op.as_str(), "args": job.args}))
        }
        fn disconnected(&self, conn: ConnId) {
            lock(&self.disconnected).push(conn);
        }
    }

    struct Shim {
        r: BufReader<OwnedReadHalf>,
        w: OwnedWriteHalf,
    }

    impl Shim {
        async fn connect(sock: &Path, name: &str, proto: u32) -> (Shim, Option<AppMsg>) {
            let s = UnixStream::connect(sock).await.unwrap();
            let (r, w) = s.into_split();
            let mut shim = Shim { r: BufReader::new(r), w };
            let client = ClientInfo { name: name.into(), title: None, version: "1".into() };
            shim.send(&ShimMsg::Hello { proto, version: "x".into(), client }).await;
            let first = shim.recv().await;
            (shim, first)
        }
        async fn send(&mut self, m: &ShimMsg) {
            write_msg(&mut self.w, m).await.unwrap();
        }
        async fn recv(&mut self) -> Option<AppMsg> {
            tokio::time::timeout(Duration::from_secs(5), read_msg(&mut self.r)).await.unwrap().unwrap()
        }
        async fn call(&mut self, id: u64, from: u64) {
            self.send(&ShimMsg::Call { id, tool: "get_document".into(), args: json!({"from": from}) }).await;
        }
    }

    async fn start(fake: Arc<Fake>) -> (tempfile::TempDir, PathBuf, Endpoint) {
        let b = base();
        let dir = prepare_dir(b.path()).unwrap();
        let (ep, l) = bind(&dir).unwrap();
        let sock = ep.sock.clone();
        spawn(l, fake);
        (b, sock, ep)
    }

    #[tokio::test]
    async fn wrong_proto_gets_protocol_mismatch_then_eof() {
        let (_b, sock, _ep) = start(Arc::new(Fake::default())).await;
        let (mut shim, first) = Shim::connect(&sock, "c", 2).await;
        assert!(matches!(first, Some(AppMsg::Error { code: ErrorCode::ProtocolMismatch, .. })), "{first:?}");
        assert!(shim.recv().await.is_none());
        let (_, first) = Shim::connect(&sock, "c", PROTO).await;
        assert!(matches!(first, Some(AppMsg::Welcome { proto: PROTO, .. })));
    }

    #[tokio::test]
    async fn peer_cred_is_this_process() {
        let (_b, sock, _ep) = start(Arc::new(Fake::default())).await;
        let s = UnixStream::connect(&sock).await.unwrap();
        let p = peer_of(&s).unwrap();
        // SAFETY: no preconditions.
        assert_eq!(p.uid, unsafe { libc::getuid() });
        assert_eq!(p.pid, Some(std::process::id() as i32));
    }

    #[tokio::test]
    async fn fifo_runs_in_admission_order_and_pending_consent_blocks_nobody() {
        let fake = Arc::new(Fake::default());
        let (_b, sock, _ep) = start(fake.clone()).await;
        let (mut slow, _) = Shim::connect(&sock, "slow", PROTO).await;
        let (mut a, _) = Shim::connect(&sock, "a", PROTO).await;
        let (mut b, _) = Shim::connect(&sock, "b", PROTO).await;
        slow.call(1, 99).await; // waits on consent
        tokio::time::sleep(Duration::from_millis(20)).await;
        a.call(1, 1).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        b.call(1, 2).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
        a.call(2, 3).await;
        let from = |m: Option<AppMsg>| match m {
            Some(AppMsg::Result { ok: true, value: Some(v), .. }) => v["args"]["from"].clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!(from(a.recv().await), 1);
        assert_eq!(from(b.recv().await), 2);
        assert_eq!(from(a.recv().await), 3);
        assert_eq!(*lock(&fake.log), ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
        fake.gate.notify_one();
        let Some(AppMsg::Result { id: 1, ok: true, value: Some(v), .. }) = slow.recv().await else { panic!() };
        assert_eq!(v["args"]["from"], 99);
    }

    #[tokio::test]
    async fn cancelled_queued_job_never_runs_and_disconnect_is_reported() {
        let fake = Arc::new(Fake::default());
        let (_b, sock, _ep) = start(fake.clone()).await;
        let (mut a, _) = Shim::connect(&sock, "a", PROTO).await;
        a.call(1, 1).await; // runs (20 ms)
        tokio::time::sleep(Duration::from_millis(5)).await;
        a.call(2, 2).await; // queued behind it
        a.send(&ShimMsg::Cancel { id: 2 }).await;
        a.call(3, 3).await;
        let Some(AppMsg::Result { id: 1, .. }) = a.recv().await else { panic!() };
        let Some(AppMsg::Result { id: 3, .. }) = a.recv().await else { panic!("no reply for the cancelled call") };
        assert_eq!(*lock(&fake.log), ["start 1", "end 1", "start 3", "end 3"]);
        // A call waiting for consent is withdrawn when its connection closes.
        let (mut slow, _) = Shim::connect(&sock, "slow", PROTO).await;
        slow.call(1, 9).await;
        drop(slow);
        drop(a);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(lock(&fake.disconnected).len(), 2);
        fake.gate.notify_one();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!lock(&fake.log).iter().any(|l| l.contains('9')), "withdrawn call never ran");
    }

    #[tokio::test]
    async fn failing_run_yields_exactly_one_internal_result_and_bad_args_are_refused() {
        let fake = Arc::new(Fake { fail_run: true, ..Default::default() });
        let (_b, sock, _ep) = start(fake).await;
        let (mut a, _) = Shim::connect(&sock, "a", PROTO).await;
        a.call(1, 1).await;
        let Some(AppMsg::Result { id: 1, ok: false, error: Some(e), .. }) = a.recv().await else { panic!() };
        assert_eq!(e.code, ErrorCode::Internal);
        a.send(&ShimMsg::Call { id: 2, tool: "get_document".into(), args: json!({"maxLength": 1}) }).await;
        let Some(AppMsg::Result { id: 2, error: Some(e), .. }) = a.recv().await else { panic!() };
        assert_eq!(e.code, ErrorCode::InvalidArguments);
        a.send(&ShimMsg::Call { id: 3, tool: "save".into(), args: json!({}) }).await;
        let Some(AppMsg::Result { id: 3, error: Some(e), .. }) = a.recv().await else { panic!() };
        assert_eq!(e.code, ErrorCode::InvalidArguments);
        // Nothing else arrives.
        assert!(tokio::time::timeout(Duration::from_millis(100), a.recv()).await.is_err());
    }
}
