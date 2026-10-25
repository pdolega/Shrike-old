//! `shrike --mcp`: the MCP server a client spawns. It answers `initialize`, `tools/list` and
//! argument validation itself and forwards each `tools/call` to the running app over the Unix
//! socket (bridge protocol v1), so the client's connection survives the app starting, quitting
//! or restarting. No Tauri/WebKit init; stdout carries only MCP JSON lines.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, Implementation, InitializeRequestParams, InitializeResult,
    ListToolsResult, PaginatedRequestParams, ProtocolVersion, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler, ServiceExt};
use serde_json::Value;
use tokio::io::BufReader;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::UnixStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::lock;
use super::types::{check_args, success_result, tools, ClientInfo, ErrorCode, ToolError};
use super::wire::{read_msg, write_msg, AppMsg, ShimMsg, HELLO_TIMEOUT, PROTO, VERSION};

/// Sent in `initialize` (spec "Tools").
pub const INSTRUCTIONS: &str = "Shrike edits one open markdown document. Call get_document first; it returns a window from `from` (default 0; at most 16 000 characters and about 12 KB of JSON, so fewer characters for non-Latin text) — page with `from = to` of the previous reply while `hasMore` is true, passing the first page's `documentId` and `revision` on every later page; on stale_revision or wrong_document start again from 0. Offsets are only valid for the document and revision they were read at. If a reply looks cut off by your client, call again with a smaller maxLength. Pass documentId and revision to edit_document. Prefer oldText/newText edits with enough context to be unique. On stale_revision, call get_document again. Edits are not saved to disk — the user saves. While a file is open in Shrike, edit it through these tools, not by writing the file.";

pub const MCP_DIR: &str = "mcp";
pub const SOCKET_NAME: &str = "shrike.sock";
const CANCEL_WRITE_TIMEOUT: Duration = Duration::from_secs(1);

/// The shim's view of the app: forward one call. When `cancel` fires (the client's
/// `notifications/cancelled`), the call is withdrawn at the app and `None` is returned.
#[async_trait]
pub trait AppLink: Send + Sync + 'static {
    async fn call(&self, tool: &str, args: Value, client: &ClientInfo, cancel: CancellationToken) -> Option<Result<Value, ToolError>>;
}

type Reply = oneshot::Sender<Result<Value, ToolError>>;

/// One socket connection: a writer (locked per line) and a reader task that routes each `result`
/// to its call by bridge id. Calls and cancels never wait behind an in-flight call.
struct Conn {
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    pending: Arc<Mutex<HashMap<u64, Reply>>>,
    next_id: AtomicU64,
    closed: Arc<AtomicBool>,
    reader: JoinHandle<()>,
    /// A duplicate of the socket, so retiring can shut it down whoever holds the writer.
    socket: std::os::unix::net::UnixStream,
    /// Cancelled on retirement: wakes every send waiting for, or holding, the writer.
    retired: CancellationToken,
}

impl Drop for Conn {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl Conn {
    /// Write one line; `started` is set once this call holds the writer (bytes may follow).
    /// Fails `not_running` once the connection is retired (also while waiting or mid-write).
    async fn send(&self, m: &ShimMsg, started: &AtomicBool) -> Result<(), ToolError> {
        let write = async {
            let mut w = self.writer.lock().await;
            if self.closed.load(Ordering::SeqCst) {
                return Err(ToolError::not_running());
            }
            started.store(true, Ordering::SeqCst);
            write_msg(&mut *w, m).await.map_err(|_| ToolError::not_running())
        };
        tokio::select! {
            r = write => r,
            _ = self.retired.cancelled() => Err(ToolError::not_running()),
        }
    }

    /// Write one line unless `cancel` fires first (`None`). A write cut off after it started may
    /// have left half a line: the connection is retired.
    async fn send_or_cancel(&self, m: &ShimMsg, cancel: &CancellationToken) -> Option<Result<(), ToolError>> {
        let started = AtomicBool::new(false);
        let cut = tokio::select! {
            r = self.send(m, &started) => return Some(r),
            _ = cancel.cancelled() => started.load(Ordering::SeqCst),
        };
        if cut {
            self.retire();
        }
        None
    }

    /// The stream can't be trusted any more (a line may be half written): stop using it, fail its
    /// calls `not_running`, and close our side so the app sees it end (it withdraws the calls).
    /// The next call reconnects.
    fn retire(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.retired.cancel();
        self.reader.abort();
        fail_all(&self.pending);
        // Through the duplicate: works even while another call holds (or is stuck in) the writer.
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

/// Fail every pending call with `not_running` (connection gone).
fn fail_all(pending: &Mutex<HashMap<u64, Reply>>) {
    for (_, tx) in lock(pending).drain() {
        let _ = tx.send(Err(ToolError::not_running()));
    }
}

async fn read_replies(mut r: BufReader<OwnedReadHalf>, pending: Arc<Mutex<HashMap<u64, Reply>>>, closed: Arc<AtomicBool>) {
    while let Ok(Some(msg)) = read_msg::<AppMsg>(&mut r).await {
        if let AppMsg::Result { id, ok, value, error } = msg {
            // Missing = cancelled (its late result is dropped).
            if let Some(tx) = lock(&pending).remove(&id) {
                let _ = tx.send(AppMsg::outcome(ok, value, error));
            }
        }
    }
    closed.store(true, Ordering::SeqCst);
    fail_all(&pending);
}

/// The production link: a lazily (re)connected Unix socket.
pub struct SocketLink {
    path: PathBuf,
    /// Held only to connect or swap the connection.
    conn: tokio::sync::Mutex<Option<Arc<Conn>>>,
}

impl SocketLink {
    pub fn new(path: PathBuf) -> Self {
        SocketLink { path, conn: tokio::sync::Mutex::new(None) }
    }

    /// The live connection, or a new one (one connect attempt).
    async fn conn(&self, client: &ClientInfo) -> Result<Arc<Conn>, ToolError> {
        let mut slot = self.conn.lock().await;
        if let Some(c) = slot.as_ref() {
            if !c.closed.load(Ordering::SeqCst) {
                return Ok(c.clone());
            }
        }
        *slot = None;
        let stream = UnixStream::connect(&self.path).await.map_err(|_| ToolError::not_running())?;
        let std_stream = stream.into_std().map_err(|_| ToolError::not_running())?;
        let socket = std_stream.try_clone().map_err(|_| ToolError::not_running())?;
        let stream = UnixStream::from_std(std_stream).map_err(|_| ToolError::not_running())?;
        let (r, mut w) = stream.into_split();
        let mut r = BufReader::new(r);
        let hello = ShimMsg::Hello { proto: PROTO, version: VERSION.into(), client: client.clone() };
        write_msg(&mut w, &hello).await.map_err(|_| ToolError::not_running())?;
        match tokio::time::timeout(HELLO_TIMEOUT, read_msg::<AppMsg>(&mut r)).await {
            Ok(Ok(Some(AppMsg::Welcome { .. }))) => {}
            Ok(Ok(Some(AppMsg::Error { code: ErrorCode::ProtocolMismatch, message }))) => {
                return Err(ToolError::new(
                    ErrorCode::ProtocolMismatch,
                    format!("{message} Restart the MCP server in your client."),
                ))
            }
            Ok(Ok(Some(AppMsg::Error { code, message }))) => return Err(ToolError::new(code, message)),
            _ => return Err(ToolError::not_running()),
        }
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let reader = tokio::spawn(read_replies(r, pending.clone(), closed.clone()));
        let conn = Arc::new(Conn {
            writer: tokio::sync::Mutex::new(w),
            pending,
            next_id: AtomicU64::new(1),
            closed,
            reader,
            socket,
            retired: CancellationToken::new(),
        });
        *slot = Some(conn.clone());
        Ok(conn)
    }
}

/// Removes the call's reply slot however the call ends (reply, error, cancel, future dropped).
struct CallGuard<'a> {
    conn: &'a Conn,
    id: u64,
}

impl Drop for CallGuard<'_> {
    fn drop(&mut self) {
        lock(&self.conn.pending).remove(&self.id);
    }
}

impl SocketLink {
    /// Drop the slot's reference to a retired connection (best effort: `conn()` also replaces a
    /// closed one), so its socket is released now rather than on the next call.
    fn forget_if_retired(&self, conn: &Arc<Conn>) {
        if !conn.closed.load(Ordering::SeqCst) {
            return;
        }
        if let Ok(mut slot) = self.conn.try_lock() {
            if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, conn)) {
                *slot = None;
            }
        }
    }

    async fn forward(&self, tool: &str, args: Value, client: &ClientInfo, cancel: &CancellationToken) -> Option<Result<Value, ToolError>> {
        let conn = tokio::select! {
            c = self.conn(client) => c,
            _ = cancel.cancelled() => return None,
        };
        let conn = match conn {
            Ok(c) => c,
            Err(e) => return Some(Err(e)),
        };
        let id = conn.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        lock(&conn.pending).insert(id, tx);
        let _guard = CallGuard { conn: &conn, id };
        if conn.closed.load(Ordering::SeqCst) {
            return Some(Err(ToolError::not_running()));
        }
        // Cancellable even while the socket is full (the app not reading).
        let Some(sent) = conn.send_or_cancel(&ShimMsg::Call { id, tool: tool.into(), args }, cancel).await else {
            self.forget_if_retired(&conn);
            return None;
        };
        if let Err(e) = sent {
            return Some(Err(e));
        }
        // The cancel arm runs while this call's bookkeeping is alive (select! drops its branch
        // futures before running the winning arm, so it can't live in the caller).
        tokio::select! {
            r = rx => Some(r.unwrap_or_else(|_| Err(ToolError::not_running()))),
            _ = cancel.cancelled() => {
                lock(&conn.pending).remove(&id); // a late result is dropped by the reader
                // Bounded: a Cancel stuck behind a full socket retires the connection instead
                // (closing it withdraws every call on it at the app).
                if tokio::time::timeout(CANCEL_WRITE_TIMEOUT, conn.send(&ShimMsg::Cancel { id }, &AtomicBool::new(false))).await.is_err() {
                    conn.retire();
                }
                self.forget_if_retired(&conn);
                None
            }
        }
    }
}

#[async_trait]
impl AppLink for SocketLink {
    async fn call(&self, tool: &str, args: Value, client: &ClientInfo, cancel: CancellationToken) -> Option<Result<Value, ToolError>> {
        self.forward(tool, args, client, &cancel).await
    }
}

pub struct ShrikeShim<L: AppLink> {
    link: L,
    client: OnceLock<ClientInfo>,
}

impl<L: AppLink> ShrikeShim<L> {
    pub fn new(link: L) -> Self {
        ShrikeShim { link, client: OnceLock::new() }
    }

    fn client(&self) -> ClientInfo {
        self.client.get().cloned().unwrap_or_default()
    }
}

impl<L: AppLink> ServerHandler for ShrikeShim<L> {
    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Owned(vec![ProtocolVersion::V_2025_06_18, ProtocolVersion::V_2025_11_25])
    }

    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_protocol_version(ProtocolVersion::V_2025_11_25)
            .with_server_info(Implementation::new("shrike", VERSION))
            .with_instructions(INSTRUCTIONS)
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, McpError> {
        let ci = &request.client_info;
        let _ = self.client.set(ClientInfo { name: ci.name.clone(), title: ci.title.clone(), version: ci.version.clone() });
        context.peer.set_peer_info(request.clone());
        self.negotiate_initialize(&request)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let tools = tools().map_err(|e| McpError::internal_error(e.message, None))?;
        Ok(ListToolsResult { tools, ..Default::default() })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = request.arguments.map(Value::Object).unwrap_or(Value::Null);
        match check_args(&request.name, &args) {
            None => return Err(McpError::invalid_params(format!("unknown tool: {}", request.name), None)),
            Some(Err(e)) => return Ok(e.into_result().into()),
            Some(Ok(())) => {}
        }
        let client = self.client();
        let Some(result) = self.link.call(&request.name, args, &client, context.ct.clone()).await else {
            return Err(McpError::internal_error("cancelled by the client", None));
        };
        Ok(match result {
            Ok(v) => success_result(v),
            Err(e) => e.into_result(),
        }
        .into())
    }
}

fn home() -> Option<PathBuf> {
    if let Some(h) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        return Some(PathBuf::from(h));
    }
    // SAFETY: getpwuid returns a pointer into static storage or null; read before any other call.
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return None;
        }
        let dir = std::ffi::CStr::from_ptr((*pw).pw_dir);
        Some(PathBuf::from(std::ffi::OsStr::from_encoded_bytes_unchecked(dir.to_bytes())))
    }
}

/// `~/Library/Application Support/dev.shrike.app` — the app's `app_data_dir` (same identifier).
pub fn app_support_dir() -> Option<PathBuf> {
    home().map(|h| h.join("Library/Application Support/dev.shrike.app"))
}

/// `~/Library/Application Support/dev.shrike.app/mcp/shrike.sock` (shared with the endpoint).
pub fn socket_path() -> PathBuf {
    app_support_dir().unwrap_or_default().join(MCP_DIR).join(SOCKET_NAME)
}

/// Serve MCP on stdin/stdout until stdin closes. Exit status for `main`.
pub fn run_stdio() -> i32 {
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("shrike --mcp: {e}");
            return 1;
        }
    };
    rt.block_on(async {
        let shim = ShrikeShim::new(SocketLink::new(socket_path()));
        match shim.serve(rmcp::transport::io::stdio()).await {
            Ok(running) => match running.waiting().await {
                Ok(_) => 0,
                Err(e) => {
                    eprintln!("shrike --mcp: {e}");
                    1
                }
            },
            // The client closed stdin before (or failed) initialize.
            Err(e) => {
                eprintln!("shrike --mcp: {e}");
                0
            }
        }
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
pub(crate) mod tests {
    use super::*;
    use crate::mcp::types::{SCHEMAS, EDIT_TEXT_MAX};
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, DuplexStream};

    /// Answers each tool from `replies`; records calls and cancels.
    #[derive(Default)]
    pub(crate) struct FakeLink {
        pub replies: Mutex<HashMap<String, Result<Value, ToolError>>>,
        pub calls: Mutex<Vec<(String, Value, ClientInfo)>>,
        pub cancels: AtomicU64,
        /// Never answer (until cancelled).
        pub hang: AtomicBool,
    }

    #[async_trait]
    impl AppLink for Arc<FakeLink> {
        async fn call(&self, tool: &str, args: Value, client: &ClientInfo, cancel: CancellationToken) -> Option<Result<Value, ToolError>> {
            lock(&self.calls).push((tool.into(), args, client.clone()));
            if self.hang.load(Ordering::SeqCst) {
                cancel.cancelled().await;
                self.cancels.fetch_add(1, Ordering::SeqCst);
                return None;
            }
            Some(lock(&self.replies).get(tool).cloned().unwrap_or_else(|| Err(ToolError::internal("no reply set"))))
        }
    }

    /// A raw JSON-RPC client on the shim's stdio.
    pub(crate) struct Client {
        w: tokio::io::WriteHalf<DuplexStream>,
        r: BufReader<tokio::io::ReadHalf<DuplexStream>>,
    }

    impl Client {
        pub async fn send(&mut self, v: Value) {
            let mut line = serde_json::to_vec(&v).unwrap();
            line.push(b'\n');
            self.w.write_all(&line).await.unwrap();
        }
        /// Next message that is a response (has an id), with every stdout line checked to be JSON-RPC.
        pub async fn recv(&mut self) -> Value {
            loop {
                let mut line = String::new();
                let n = tokio::time::timeout(Duration::from_secs(5), self.r.read_line(&mut line)).await.unwrap().unwrap();
                assert!(n > 0, "EOF");
                let v: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(v["jsonrpc"], "2.0", "{line}");
                if v.get("id").is_some() {
                    return v;
                }
            }
        }
        pub async fn request(&mut self, id: u64, method: &str, params: Value) -> Value {
            self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await;
            let r = self.recv().await;
            assert_eq!(r["id"], id);
            r
        }
        pub async fn initialize(&mut self, version: &str) -> Value {
            let params = json!({"protocolVersion": version, "capabilities": {},
                "clientInfo": {"name": "claude-code", "title": "Claude Code", "version": "2.1.302"}});
            let r = self.request(0, "initialize", params).await;
            self.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await;
            r
        }
        pub async fn call(&mut self, id: u64, tool: &str, args: Value) -> Value {
            self.request(id, "tools/call", json!({"name": tool, "arguments": args})).await
        }
    }

    pub(crate) fn start<L: AppLink>(link: L) -> Client {
        let (ours, theirs) = tokio::io::duplex(4 * 1024 * 1024);
        tokio::spawn(async move {
            if let Ok(running) = ShrikeShim::new(link).serve(theirs).await {
                let _ = running.waiting().await;
            }
        });
        let (r, w) = tokio::io::split(ours);
        Client { w, r: BufReader::new(r) }
    }

    fn fake() -> Arc<FakeLink> {
        Arc::new(FakeLink::default())
    }

    fn output_schema(tool: &str) -> Value {
        serde_json::from_str(SCHEMAS.iter().find(|s| s.0 == tool).unwrap().2).unwrap()
    }

    /// One valid success value per tool.
    pub(crate) fn sample(tool: &str) -> Value {
        match tool {
            "get_document" => json!({"documentId": "d", "revision": 3, "path": null, "dirty": false, "length": 5,
                "from": 0, "to": 5, "hasMore": false, "text": "hello",
                "selection": {"rangeCount": 1, "ranges": [{"anchor": 0, "head": 0}], "mainText": "", "mainTextTruncated": false}}),
            "edit_document" => json!({"documentId": "d", "revision": 4, "ranges": [{"from": 0, "to": 3}]}),
            _ => json!({"documentId": "d", "revision": 0, "path": "/a.md", "length": 3, "alreadyOpen": false}),
        }
    }

    pub(crate) fn valid_args(tool: &str) -> Value {
        match tool {
            "get_document" => json!({}),
            "edit_document" => json!({"documentId": "d", "revision": 3, "edits": [{"oldText": "a", "newText": "b"}]}),
            _ => json!({"path": "/a.md"}),
        }
    }

    #[tokio::test]
    async fn discover_2026_gets_unsupported_version_then_initialize_falls_back() {
        let mut c = start(fake());
        // As Claude Code 2.1.302 sends it (spec "Supported clients"): a 2026-07-28 inline-lifecycle probe.
        let meta = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {"roots": {"listChanged": true}},
            "io.modelcontextprotocol/clientInfo": {"name": "claude-code", "version": "2.1.302"}});
        let r = c.request(1, "server/discover", json!({"_meta": meta})).await;
        assert_eq!(r["error"]["code"], -32022, "{r}");
        assert_eq!(r["error"]["data"]["supported"], json!(["2025-06-18", "2025-11-25"]), "{r}");
        let r = c.initialize("2025-11-25").await;
        assert_eq!(r["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(r["result"]["serverInfo"]["name"], "shrike");
        assert_eq!(r["result"]["instructions"], INSTRUCTIONS);
        assert!(r["result"]["capabilities"]["tools"].is_object());
        assert!(r["result"]["capabilities"]["tools"].get("listChanged").is_none_or(|v| v == false));
    }

    #[tokio::test]
    async fn initialize_versions() {
        for (asked, got) in [("2025-11-25", "2025-11-25"), ("2025-06-18", "2025-06-18"), ("2024-11-05", "2025-11-25"), ("2025-03-26", "2025-11-25")] {
            let mut c = start(fake());
            assert_eq!(c.initialize(asked).await["result"]["protocolVersion"], got, "{asked}");
        }
    }

    #[tokio::test]
    async fn tools_list_serves_the_schema_files() {
        let mut c = start(fake());
        c.initialize("2025-11-25").await;
        let r = c.request(1, "tools/list", json!({})).await;
        let tools = r["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 3);
        for (name, input, output) in SCHEMAS {
            let t = tools.iter().find(|t| t["name"] == name).unwrap();
            assert_eq!(t["inputSchema"], serde_json::from_str::<Value>(input).unwrap(), "{name}");
            assert_eq!(t["outputSchema"], serde_json::from_str::<Value>(output).unwrap(), "{name}");
            assert!(t["annotations"].is_object(), "{name}");
            assert!(t["description"].is_string(), "{name}");
        }
    }

    #[tokio::test]
    async fn success_validates_against_the_output_schema() {
        for (tool, _, _) in SCHEMAS {
            let link = fake();
            lock(&link.replies).insert(tool.into(), Ok(sample(tool)));
            let mut c = start(link.clone());
            c.initialize("2025-11-25").await;
            let r = c.call(1, tool, valid_args(tool)).await;
            let res = &r["result"];
            assert!(res.get("isError").is_none_or(|v| v == false), "{r}");
            let validator = jsonschema::draft202012::new(&output_schema(tool)).unwrap();
            assert!(validator.is_valid(&res["structuredContent"]), "{tool}: {res}");
            assert_eq!(res["content"].as_array().unwrap().len(), 1);
            let text: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(text, res["structuredContent"]);
            // The call was forwarded with the args as given and the client's clientInfo.
            let calls = lock(&link.calls);
            assert_eq!(calls[0].0, tool);
            assert_eq!(calls[0].1, valid_args(tool));
            assert_eq!(calls[0].2, ClientInfo { name: "claude-code".into(), title: Some("Claude Code".into()), version: "2.1.302".into() });
        }
    }

    #[tokio::test]
    async fn every_error_code_reaches_the_client_as_is_error_text() {
        for code in ErrorCode::ALL {
            let link = fake();
            lock(&link.replies).insert("get_document".into(), Err(ToolError::new(code, "why")));
            let mut c = start(link);
            c.initialize("2025-11-25").await;
            let r = c.call(1, "get_document", json!({})).await;
            let res = &r["result"];
            assert_eq!(res["isError"], true, "{code}: {r}");
            assert_eq!(res["content"], json!([{"type": "text", "text": format!("{code}: why")}]));
            assert!(res.get("structuredContent").is_none(), "{code}");
        }
    }

    #[tokio::test]
    async fn bad_arguments_never_reach_the_app() {
        let link = fake();
        let mut c = start(link.clone());
        c.initialize("2025-11-25").await;
        let cases = [
            ("get_document", json!({"maxLength": 1}), "invalid_arguments"),
            ("get_document", json!({"revision": 1}), "invalid_arguments"),
            ("edit_document", json!({"documentId": "d", "revision": 0, "edits": []}), "invalid_arguments"),
            ("edit_document", json!({"documentId": "d", "revision": 0, "edits": [{"from": 0, "to": 0, "insert": "a".repeat(EDIT_TEXT_MAX + 1)}]}), "too_large"),
            ("open_file", json!({"path": ""}), "invalid_arguments"),
            ("open_file", json!({"path": "/a.md", "x": 1}), "invalid_arguments"),
        ];
        for (i, (tool, args, code)) in cases.into_iter().enumerate() {
            let r = c.call(i as u64 + 1, tool, args).await;
            assert_eq!(r["result"]["isError"], true, "{r}");
            assert!(r["result"]["content"][0]["text"].as_str().unwrap().starts_with(&format!("{code}: ")), "{r}");
        }
        // Missing arguments = {} (fine for get_document, not for open_file).
        let r = c.request(20, "tools/call", json!({"name": "open_file"})).await;
        assert!(r["result"]["content"][0]["text"].as_str().unwrap().starts_with("invalid_arguments: "), "{r}");
        assert!(lock(&link.calls).is_empty());
        let r = c.call(21, "save", json!({})).await;
        assert_eq!(r["error"]["code"], -32602, "{r}");
    }

    #[tokio::test]
    async fn client_cancel_withdraws_the_call_at_the_app() {
        let link = fake();
        link.hang.store(true, Ordering::SeqCst);
        let mut c = start(link.clone());
        c.initialize("2025-11-25").await;
        c.send(json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "get_document", "arguments": {}}})).await;
        for _ in 0..100 {
            if !lock(&link.calls).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        c.send(json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 9}})).await;
        for _ in 0..200 {
            if link.cancels.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(link.cancels.load(Ordering::SeqCst), 1);
    }

    /// The webview's windows for adversarial documents (written by src/mcp.test.ts), served
    /// through the shim: each copy of the result, as serde_json serializes it, stays ≤ 12 000 B.
    #[tokio::test]
    async fn get_document_results_stay_under_the_byte_bound() {
        let fixtures: serde_json::Map<String, Value> =
            serde_json::from_str(include_str!("../../tests/fixtures/get_document_windows.json")).unwrap();
        assert!(fixtures.len() >= 11);
        assert!(fixtures.contains_key("finalPageCodex") && fixtures.contains_key("finalPageLens"));
        assert!(fixtures.contains_key("controlsAllEscaped"));
        let validator = jsonschema::draft202012::new(&output_schema("get_document")).unwrap();
        for (name, value) in fixtures {
            assert!(validator.is_valid(&value), "{name}");
            let main_text = value["selection"]["mainText"].as_str().unwrap().encode_utf16().count();
            let final_page = name.starts_with("finalPage");
            assert!(final_page || value["selection"]["mainTextTruncated"] == true, "{name}");
            if final_page {
                // Round 2 (R2-01): the last page of an all-escapes selection; checked for size below.
            } else if name == "controlsAllEscaped" {
                // 2 000 six-byte escapes don't fit with the metadata: cut by bytes.
                assert!(main_text < 1999 && main_text > 1500, "{name}: mainText cut by bytes ({main_text})");
            } else {
                assert!((1999..=2000).contains(&main_text), "{name}: mainText at its cap ({main_text})");
            }
            let link = fake();
            lock(&link.replies).insert("get_document".into(), Ok(value));
            let mut c = start(link);
            c.initialize("2025-11-25").await;
            let r = c.call(1, "get_document", json!({})).await;
            let text = r["result"]["content"][0]["text"].as_str().unwrap();
            let structured = serde_json::to_vec(&r["result"]["structuredContent"]).unwrap();
            assert!(text.len() <= crate::mcp::types::GET_RESULT_MAX_BYTES, "{name}: text item {} B", text.len());
            assert!(structured.len() <= crate::mcp::types::GET_RESULT_MAX_BYTES, "{name}: structuredContent {} B", structured.len());
            assert!(final_page || text.len() > crate::mcp::types::GET_RESULT_MAX_BYTES - 100, "{name}: budget used ({} B)", text.len());
        }
    }

    /// Claude Code 2.1.302's recorded stdin (spec evidence, issue #5), replayed byte for byte.
    #[tokio::test]
    async fn replays_the_recorded_claude_code_session() {
        let recorded = [
            r#"{"jsonrpc":"2.0","id":"server-discover-probe-1","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.302","description":"Anthropic's agentic coding tool","websiteUrl":"https://claude.com/claude-code"},"io.modelcontextprotocol/clientCapabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}}}}}"#,
            r#"{"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}},"clientInfo":{"name":"claude-code","title":"Claude Code","version":"2.1.302","description":"Anthropic's agentic coding tool","websiteUrl":"https://claude.com/claude-code"}},"jsonrpc":"2.0","id":0}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"method":"tools/list","jsonrpc":"2.0","id":1}"#,
            r#"{"method":"tools/call","params":{"name":"get_document","arguments":{},"_meta":{"claudecode/toolUseId":"toolu_01WejfNRyb8LMz5fFnD65FJQ","progressToken":2}},"jsonrpc":"2.0","id":2}"#,
        ];
        let link = fake();
        lock(&link.replies).insert("get_document".into(), Ok(sample("get_document")));
        let mut c = start(link);
        for line in recorded {
            c.send(serde_json::from_str(line).unwrap()).await;
        }
        let discover = c.recv().await;
        assert_eq!(discover["id"], "server-discover-probe-1");
        assert_eq!(discover["error"]["code"], -32022);
        assert_eq!(c.recv().await["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(c.recv().await["result"]["tools"].as_array().unwrap().len(), 3);
        let call = c.recv().await;
        assert_eq!(call["id"], 2);
        assert_eq!(call["result"]["structuredContent"], sample("get_document"));
    }

    // SocketLink against a fake app on a temp socket.

    struct FakeApp {
        r: BufReader<OwnedReadHalf>,
        w: OwnedWriteHalf,
    }

    impl FakeApp {
        /// Accept one connection and answer its hello with `welcome` (or the given error).
        async fn accept(l: &tokio::net::UnixListener, refuse: Option<AppMsg>) -> (FakeApp, ShimMsg) {
            let (s, _) = l.accept().await.unwrap();
            let (r, w) = s.into_split();
            let mut app = FakeApp { r: BufReader::new(r), w };
            let hello = app.recv().await.unwrap();
            let reply = refuse.unwrap_or(AppMsg::Welcome { proto: PROTO, version: VERSION.into() });
            app.send(&reply).await;
            (app, hello)
        }
        async fn recv(&mut self) -> Option<ShimMsg> {
            read_msg(&mut self.r).await.unwrap()
        }
        async fn r_msg(&mut self) -> Result<Option<ShimMsg>, crate::mcp::wire::WireError> {
            read_msg(&mut self.r).await
        }
        async fn send(&mut self, m: &AppMsg) {
            write_msg(&mut self.w, m).await.unwrap();
        }
    }

    async fn call(link: &SocketLink, tool: &str) -> Result<Value, ToolError> {
        link.call(tool, json!({}), &client(), CancellationToken::new()).await.unwrap()
    }

    fn client() -> ClientInfo {
        ClientInfo { name: "c".into(), title: None, version: "1".into() }
    }

    #[tokio::test]
    async fn socket_link_not_running_then_reconnects_when_the_app_starts() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let link = Arc::new(SocketLink::new(path.clone()));
        let e = call(&link, "get_document").await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NotRunning);
        assert_eq!(e.message, "Shrike isn't running. Open Shrike and retry.");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let app = tokio::spawn(async move {
            let (mut app, hello) = FakeApp::accept(&l, None).await;
            assert!(matches!(hello, ShimMsg::Hello { proto: PROTO, client: ClientInfo { ref name, .. }, .. } if name == "c"));
            let Some(ShimMsg::Call { id, tool, args }) = app.recv().await else { panic!() };
            assert_eq!((tool.as_str(), args), ("get_document", json!({})));
            app.send(&AppMsg::result(id, Ok(json!({"ok": 1})))).await;
            app
        });
        let v = call(&link, "get_document").await.unwrap();
        assert_eq!(v, json!({"ok": 1}));
        // The app quits: the next call fails not_running (one connect attempt, no wait).
        drop(app.await.unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
        let e = call(&link, "get_document").await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NotRunning);
    }

    #[tokio::test]
    async fn socket_link_demuxes_concurrent_replies_and_sends_cancel_at_once() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let app = tokio::spawn(async move {
            let (mut app, _) = FakeApp::accept(&l, None).await;
            let mut ids = Vec::new();
            for _ in 0..3 {
                let Some(ShimMsg::Call { id, tool, .. }) = app.recv().await else { panic!() };
                ids.push((id, tool));
            }
            ids.sort_by(|a, b| a.1.cmp(&b.1));
            // a, b, c: c is the one to be cancelled; its Cancel arrives before any reply is written.
            let next = tokio::time::timeout(Duration::from_secs(5), app.recv()).await;
            let Ok(Some(ShimMsg::Cancel { id: cancelled })) = next else { panic!("no Cancel: {next:?}") };
            assert_eq!(cancelled, ids[2].0, "right bridge id");
            // Replies in reverse order; a late reply for the cancelled call is dropped.
            app.send(&AppMsg::result(ids[2].0, Ok(json!("late")))).await;
            app.send(&AppMsg::result(ids[1].0, Ok(json!("b")))).await;
            app.send(&AppMsg::result(ids[0].0, Ok(json!("a")))).await;
            app
        });
        let (l1, l2, l3) = (link.clone(), link.clone(), link.clone());
        let a = tokio::spawn(async move { call(&l1, "a").await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        let b = tokio::spawn(async move { call(&l2, "b").await });
        let token = CancellationToken::new();
        let t3 = token.clone();
        let c = tokio::spawn(async move { l3.call("c", json!({}), &client(), t3).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        token.cancel();
        let c = tokio::time::timeout(Duration::from_secs(5), c).await.expect("a cancelled call returns at once");
        assert!(c.unwrap().is_none(), "a cancelled call has no result");
        assert_eq!(a.await.unwrap().unwrap(), json!("a"));
        assert_eq!(b.await.unwrap().unwrap(), json!("b"));
        let mut app = app.await.unwrap();
        // The app closes with a call pending: it fails not_running.
        let l4 = link.clone();
        let d = tokio::spawn(async move { call(&l4, "d").await });
        assert!(matches!(app.recv().await, Some(ShimMsg::Call { .. })));
        drop(app);
        assert_eq!(d.await.unwrap().unwrap_err().code, ErrorCode::NotRunning);
    }

    /// Round 1 (L2): a client `notifications/cancelled` must reach the app as `Cancel` with the
    /// call's bridge id (through call_tool, with the real SocketLink).
    #[tokio::test]
    async fn client_cancel_reaches_the_app_through_the_socket_link() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let app = tokio::spawn(async move {
            let (mut app, _) = FakeApp::accept(&l, None).await;
            let Some(ShimMsg::Call { id, .. }) = app.recv().await else { panic!() };
            // No reply: the call waits (e.g. on a consent sheet) until the client cancels.
            let next = tokio::time::timeout(Duration::from_secs(5), app.recv()).await;
            (id, next)
        });
        let mut c = start(SocketLink::new(path));
        c.initialize("2025-11-25").await;
        c.send(json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "get_document", "arguments": {}}})).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        c.send(json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 9}})).await;
        let (id, next) = app.await.unwrap();
        assert!(matches!(next, Ok(Some(ShimMsg::Cancel { id: cancelled })) if cancelled == id), "app saw {next:?}");
    }

    /// Round 2 (R2-03, Codex's repro): the app stops draining after Welcome; a large call fills
    /// the socket. Cancel must return at once and retire the half-written connection: the app sees
    /// it end (never a corrupted next line), and the next call reconnects.
    #[tokio::test]
    async fn cancel_during_a_blocked_call_write_is_bounded_and_retires_the_connection() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let ll = link.clone();
        let token = CancellationToken::new();
        let tt = token.clone();
        let mut request = tokio::spawn(async move {
            ll.call("edit_document", json!({"documentId": "d", "revision": 0,
                "edits": [{"from": 0, "to": 0, "insert": "\u{0001}".repeat(200_000)}]}), &client(), tt).await
        });
        let (mut app, _) = FakeApp::accept(&l, None).await;
        // Stop reading after Welcome. A valid 1.2 MiB request fills the Unix socket buffer.
        tokio::time::sleep(Duration::from_millis(100)).await;
        token.cancel();
        let result = tokio::time::timeout(Duration::from_millis(200), &mut request).await;
        let bounded = result.is_ok();
        if !bounded {
            drop(app);
            let _ = tokio::time::timeout(Duration::from_secs(2), request).await;
            panic!("cancellation stayed blocked in conn.send(Call)");
        }
        assert!(result.unwrap().unwrap().is_none(), "cancelled");
        // The app drains what was written and then sees the connection end mid-line.
        let end = tokio::time::timeout(Duration::from_secs(5), app.r_msg()).await.expect("connection retired");
        assert!(!matches!(end, Ok(Some(_))), "no complete message after a half-written line: {end:?}");
        // The next call opens a new connection.
        let next = tokio::spawn(async move {
            let (mut app2, _) = FakeApp::accept(&l, None).await;
            let Some(ShimMsg::Call { id, .. }) = app2.recv().await else { panic!() };
            app2.send(&AppMsg::result(id, Ok(json!("fresh")))).await;
        });
        assert_eq!(call(&link, "get_document").await.unwrap(), json!("fresh"));
        next.await.unwrap();
    }

    /// Codex round 2: rmcp drops the response to a cancelled request (MCP: SHOULD NOT reply).
    #[tokio::test]
    async fn cancelled_requests_get_no_response_on_the_wire() {
        let link = fake();
        link.hang.store(true, Ordering::SeqCst);
        let mut c = start(link.clone());
        c.initialize("2025-11-25").await;
        c.send(json!({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "get_document", "arguments": {}}})).await;
        for _ in 0..200 {
            if !lock(&link.calls).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        c.send(json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 9}})).await;
        for _ in 0..200 {
            if link.cancels.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(link.cancels.load(Ordering::SeqCst), 1);
        // tools/list is a barrier after the handler returned.
        c.send(json!({"jsonrpc": "2.0", "id": 10, "method": "tools/list"})).await;
        let response = c.recv().await;
        assert_eq!(response["id"], 10, "cancelled id=9 was emitted: {response}");
        let mut line = String::new();
        assert!(tokio::time::timeout(Duration::from_millis(100), c.r.read_line(&mut line)).await.is_err(), "extra response: {line}");
    }

    #[tokio::test]
    async fn socket_link_protocol_mismatch() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = SocketLink::new(path);
        let app = tokio::spawn(async move {
            let refuse = AppMsg::Error { code: ErrorCode::ProtocolMismatch, message: "Shrike 0.0.2 speaks bridge protocol 2.".into() };
            FakeApp::accept(&l, Some(refuse)).await
        });
        let e = call(&link, "get_document").await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ProtocolMismatch);
        assert!(e.message.ends_with("Restart the MCP server in your client."), "{}", e.message);
        drop(app.await.unwrap());
    }


    #[tokio::test]
    async fn r3_retirement_releases_a_second_queued_writer() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let first_token = CancellationToken::new();
        let (ll, tt) = (link.clone(), first_token.clone());
        let mut first = tokio::spawn(async move {
            ll.call("edit_document", json!({"documentId":"d","revision":0,"edits":[{"from":0,"to":0,"insert":"\u{0001}".repeat(200_000)}]}), &client(), tt).await
        });
        let (app, _) = FakeApp::accept(&l, None).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let ll = link.clone();
        let mut second = tokio::spawn(async move {
            ll.call("get_document", json!({}), &client(), CancellationToken::new()).await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        first_token.cancel();
        let a = tokio::time::timeout(Duration::from_millis(200), &mut first).await;
        let b = tokio::time::timeout(Duration::from_millis(200), &mut second).await;
        let first_bounded = a.is_ok();
        let second_bounded = b.is_ok();
        drop(app);
        if !first_bounded { let _ = tokio::time::timeout(Duration::from_secs(2), first).await; }
        if !second_bounded { let _ = tokio::time::timeout(Duration::from_secs(2), second).await; }
        assert!(first_bounded, "first cancel did not return");
        assert!(second_bounded, "retirement failed to release the queued writer");
        assert!(matches!(b.unwrap().unwrap(), Some(Err(ToolError { code: ErrorCode::NotRunning, .. }))), "queued writer must fail not_running");
    }

    #[tokio::test]
    async fn r3_retirement_fails_calls_already_waiting_for_a_reply() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let ll = link.clone();
        let mut request = tokio::spawn(async move { call(&ll, "get_document").await });
        let (mut app, _) = FakeApp::accept(&l, None).await;
        assert!(matches!(app.recv().await, Some(ShimMsg::Call { .. })));
        let conn = link.conn(&client()).await.unwrap();
        conn.retire();
        let result = tokio::time::timeout(Duration::from_millis(200), &mut request).await;
        let bounded = result.is_ok();
        if !bounded { request.abort(); }
        drop(app);
        assert!(bounded, "retirement left a pending call waiting for a reply");
        assert_eq!(result.unwrap().unwrap().unwrap_err().code, ErrorCode::NotRunning);
    }

    /// Lens round 3 (F3): call A awaits its reply; call B blocks mid-write holding the writer (the
    /// app stopped reading); A is cancelled → its Cancel can't be written in time → the connection
    /// is retired and the app sees it end (so it withdraws A), even though B holds the writer.
    #[tokio::test]
    async fn retired_while_another_call_holds_the_writer_the_app_sees_eof() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let a_token = CancellationToken::new();
        let (la, ta) = (link.clone(), a_token.clone());
        let a = tokio::spawn(async move { la.call("get_document", json!({}), &client(), ta).await });
        let (mut app, _) = FakeApp::accept(&l, None).await;
        assert!(matches!(app.recv().await, Some(ShimMsg::Call { .. })), "A sent");
        // The app stops reading; B fills the socket and keeps the writer.
        let lb = link.clone();
        let b = tokio::spawn(async move {
            lb.call("edit_document", json!({"documentId": "d", "revision": 0,
                "edits": [{"from": 0, "to": 0, "insert": "\u{0001}".repeat(200_000)}]}), &client(), CancellationToken::new()).await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        a_token.cancel();
        assert!(tokio::time::timeout(Duration::from_secs(3), a).await.is_ok(), "A returns");
        // The app drains and must reach the end of the stream (never a hang).
        let ended = tokio::time::timeout(Duration::from_secs(5), async { while let Ok(Some(_)) = app.r_msg().await {} }).await;
        assert!(ended.is_ok(), "the app never saw the connection end");
        let b = tokio::time::timeout(Duration::from_secs(3), b).await.expect("B released").unwrap();
        assert!(matches!(b, Some(Err(ToolError { code: ErrorCode::NotRunning, .. }))), "{b:?}");
    }


    /// Round 3 (R3-01a): retiring shuts the socket down itself — the app sees the end while the
    /// connection object is still alive (not only once the last reference drops).
    #[tokio::test]
    async fn retire_shuts_the_socket_down_while_the_connection_is_still_referenced() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let ll = link.clone();
        let app = tokio::spawn(async move { FakeApp::accept(&l, None).await });
        let conn = ll.conn(&client()).await.unwrap();
        let (mut app, _) = app.await.unwrap();
        conn.retire();
        let end = tokio::time::timeout(Duration::from_secs(2), app.r_msg()).await;
        assert!(matches!(end, Ok(Ok(None)) | Ok(Err(_))), "the app must see the connection end: {end:?}");
        drop(conn);
    }

    /// Round 3 (R3-01b): a send waiting for the writer (held, not writing) is woken by retirement
    /// itself, not by some other write failing.
    #[tokio::test]
    async fn retire_wakes_a_send_waiting_for_the_writer() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("s.sock");
        let l = tokio::net::UnixListener::bind(&path).unwrap();
        let link = Arc::new(SocketLink::new(path));
        let app = tokio::spawn(async move { FakeApp::accept(&l, None).await });
        let conn = link.conn(&client()).await.unwrap();
        let _app = app.await.unwrap();
        let held = conn.writer.lock().await;
        let c2 = conn.clone();
        let waiting = tokio::spawn(async move { c2.send(&ShimMsg::Cancel { id: 1 }, &AtomicBool::new(false)).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        conn.retire();
        let r = tokio::time::timeout(Duration::from_millis(500), waiting).await;
        drop(held);
        let r = r.expect("woken while the writer is still held").unwrap();
        assert_eq!(r.unwrap_err().code, ErrorCode::NotRunning);
    }

}
