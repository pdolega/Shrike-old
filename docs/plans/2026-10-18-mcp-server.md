# Shrike MCP Server Implementation Plan (#9)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local MCP clients (Claude Code, Cursor, Claude Desktop) read and edit the open Shrike document and open files in it, through a stdio shim attached to the running app.

**Architecture:** `shrike --mcp` (same binary, no Tauri init) is an rmcp stdio server pinned to MCP `2025-11-25`, serving hand-written schemas. It forwards each `tools/call` over a 0600 Unix socket (bridge protocol v1) to the running app. The app takes the peer's uid/pid from the kernel, asks the user to approve the client (focus-safe sheet, outside the webview queue), records #6 grants for `open_file`, and hands approved work FIFO to the webview with a deadline; the webview resolves/validates/applies it against the #8 bridge and the `DocumentController`, and always replies.

**Tech Stack:** Rust (Tauri 2.12, `rmcp` =3.5.1, tokio, serde/serde_json, async-trait, futures, libc, objc2/objc2-app-kit), TypeScript + CodeMirror 6, Vitest.

**Spec:** `docs/specs/2026-10-18-mcp-design.md` — every behaviour below is defined there; this plan does not redefine it.

## Prerequisites (must be merged first)

| Issue | What this plan uses |
|---|---|
| #6 | Rust grant table: `grants.check(canonical, Access::ReadWrite) -> bool`, `grants.add(canonical, GrantKind::File { read: true, write: true }, Source::Mcp)`. **Dialog commands return canonical paths** (Save As of a new file: canonical parent + name), so `controller.path` is canonical for every entry point. If names differ, adapt Task 7 only. |
| #8 | `src/bridge.ts`: `docInfo(): { documentId, revision }`, `applyChanges(documentId, revision, changes: {from,to,insert}[], userEvent: string): { revision } \| BridgeError` (atomic, `isolateHistory: "full"`). New/Open mint ids; Reload keeps the id with a fresh revision (per #10/#11). |
| #10 | Nothing new; agent `open_file` uses the controller's internal load path, which records identity as for any Open. |

**Not prerequisites — staged guarantees** (spec "Guarantees by stage"): #9 may land before #7 and #11. Until both land, the README MCP section states that agent edits, like typed text, are lost on Dock/AppleScript quit and on crash. The gate is in Task 9.

## Global Constraints

- **No IPC or MCP work on the keystroke path.** Nothing new in `updateListener` beyond #8's counter.
- Shim stdout carries only MCP JSON lines; all logs to stderr.
- `supported_protocol_versions = [V_2025_06_18, V_2025_11_25]`, `get_info().protocol_version = V_2025_11_25`; **no `discover` override** — rmcp's inline version gate answers the 2026-07-28 probe with `-32022` (verified with Claude Code 2.1.302).
- `rmcp = "=3.5.1"` exact, features `server`, `transport-io` only (no macros — schemas are hand-written).
- MSRV: `rust-version = "1.88"` in `Cargo.toml` (rmcp's); CI/dev toolchain may be newer.
- Webview never gets an API to approve clients or add grants.
- Agent actions never raise a Save prompt or error sheet; consent sheets default to Deny/Cancel and never activate the app.
- Each task ends green: `npm test`, `npm run build`, `(cd src-tauri && cargo test)`, `cargo clippy -- -D warnings`.
- **Git: do not commit unless the user explicitly asks.**

## File Structure

```
src-tauri/
  Cargo.toml                  # Task 1
  src/main.rs                 # Task 3: `--mcp` branch before shrike_lib::run()
  src/lib.rs                  # Task 8: start endpoint in setup, mcp_reply/mcp_ready commands
  src/mcp/mod.rs              # Task 1
  src/mcp/schemas/*.json      # Task 2: 6 files (3 tools × input/output), copied from the spec
  src/mcp/types.rs            # Task 2: arg/output structs, ErrorCode, ToolError, limits, validate()
  src/mcp/wire.rs             # Task 2: bridge protocol v1 + line codec (2 MiB cap)
  src/mcp/shim.rs             # Task 3: ServerHandler, SocketLink (writer + reader task)
  src/mcp/endpoint.rs         # Task 4: dir/lock/socket, peer check, connections, FIFO
  src/mcp/identity.rs         # Task 5: kernel-derived client identity
  src/mcp/consent.rs          # Task 5: Consent trait, NSAlert sheet impl, approval state, Deny backoff
  src/mcp/frontend.rs         # Task 6: Rust ⇄ webview request/reply, deadlines, ready gate
  src/mcp/open.rs             # Task 7: open_file policy (absolute, canonicalize, ext, grant)
  tests/shim_stdio.rs         # Task 3: spawn binary with --mcp
  tests/schema_corpus.rs      # Task 2: jsonschema vs serde agreement
src/
  agentEdits.ts (+ .test.ts)  # Task 6: resolve oldText/range edits → changes (pure)
  mcp.ts (+ .test.ts)         # Task 6: "mcp-request" handler → bridge/controller → mcp_reply
  controller.ts (+ test)      # Task 6: isBusy(), openForAgent(path)
  main.ts                     # Task 8: installMcp then mcp_ready
README.md                     # Task 9
```

---

### Task 1: Dependencies and module skeleton

**Files:** `src-tauri/Cargo.toml`, `src-tauri/src/mcp/mod.rs`, `src-tauri/src/lib.rs` (`pub mod mcp;` only).

- [ ] Add to `[package]`: `rust-version = "1.88"`.
- [ ] Add:
  ```toml
  rmcp = { version = "=3.5.1", default-features = false, features = ["server", "transport-io"] }
  tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "net", "sync", "time"] }
  serde = { version = "1", features = ["derive"] }
  serde_json = "1"
  async-trait = "0.1"
  futures = "0.3"
  libc = "0.2"
  objc2 = "0.6"
  objc2-foundation = "0.3"
  objc2-app-kit = { version = "0.3", features = ["NSAlert", "NSWindow", "NSApplication", "NSButton", "NSRunningApplication"] }
  block2 = "0.6"
  ```
  (`objc2*`, `block2`, `libc`, `tokio`, `serde_json` are already in `Cargo.lock` via Tauri at 0.6.5 / 0.3.2 / 0.6.2 / 0.2.191 / 1.53.3 / 1.0.154 — keep those versions.)
  `[dev-dependencies]`: `rmcp = { version = "=3.5.1", features = ["client", "transport-async-rw"] }`, `jsonschema = "0.59"`, `tempfile = "3"`.
- [ ] `cargo check` and `cargo +1.88 check` (install with `rustup toolchain install 1.88` if absent; if the Homebrew toolchain can't, record that and rely on rmcp's own MSRV claim).
- [ ] Record release bundle size delta (`npx tauri build --bundles app`) for the README.

Tests: build only.

### Task 2: Schemas, shared types, bridge protocol v1

**Files:** `src-tauri/src/mcp/schemas/{get_document,edit_document,open_file}.{input,output}.json`, `src-tauri/src/mcp/types.rs`, `src-tauri/src/mcp/wire.rs`, `src-tauri/tests/schema_corpus.rs`.

Interfaces:

```rust
// types.rs
pub const GET_DEFAULT: u32 = 16_000; pub const GET_MAX: u32 = 32_000;
pub const MAX_RANGES: usize = 100; pub const MAIN_TEXT_MAX: u32 = 2_000;
pub const MAX_EDITS: usize = 100; pub const EDIT_TEXT_MAX: usize = 200_000; // UTF-16 units, Σ all strings

#[derive(Deserialize)] #[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GetDocumentArgs { pub from: Option<u64>, pub max_length: Option<u32> }
#[derive(Deserialize)] #[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TextEdit { pub old_text: String, pub new_text: String }
#[derive(Deserialize)] #[serde(deny_unknown_fields)]
pub struct RangeEdit { pub from: u64, pub to: u64, pub insert: String }
#[derive(Deserialize)] #[serde(untagged)]
pub enum Edit { Text(TextEdit), Range(RangeEdit) }
#[derive(Deserialize)] #[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EditDocumentArgs { pub document_id: String, pub revision: u64, pub edits: Vec<Edit> }
#[derive(Deserialize)] #[serde(deny_unknown_fields)]
pub struct OpenFileArgs { pub path: String }
pub trait Validate { fn validate(&self) -> Result<(), ToolError>; } // counts, non-empty oldText/path, maxLength 1..=32000, EDIT_TEXT_MAX → too_large

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)] #[serde(rename_all = "snake_case")]
pub enum ErrorCode { NotRunning, ProtocolMismatch, NotApproved, Busy, Closing, InvalidArguments, TooLarge,
  WrongDocument, StaleRevision, OutOfRange, NoMatch, AmbiguousMatch, OverlappingEdits, NotAllowed,
  Dirty, UserCancelled, OpenFailed, OutcomeUnknown, Internal }
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ToolError { pub code: ErrorCode, pub message: String, pub retryable: bool }
#[derive(Serialize, Deserialize, Clone)] pub struct ClientInfo { pub name: String, pub title: Option<String>, pub version: String }
pub fn tools() -> Vec<rmcp::model::Tool>; // schemas via include_str!, annotations per spec

// wire.rs
pub const PROTO: u32 = 1; pub const LINE_MAX: usize = 2 * 1024 * 1024;
#[derive(Serialize, Deserialize)] #[serde(tag = "type", rename_all = "snake_case")]
pub enum ShimMsg { Hello { proto: u32, version: String, client: ClientInfo },  // unknown fields ignored
                   Call { id: u64, tool: String, args: serde_json::Value }, Cancel { id: u64 } }
#[derive(Serialize, Deserialize)] #[serde(tag = "type", rename_all = "snake_case")]
pub enum AppMsg { Welcome { proto: u32, version: String },
                  Error { code: ErrorCode, message: String },
                  Result { id: u64, ok: bool, value: Option<serde_json::Value>, error: Option<ToolError> } }
pub async fn read_msg<T: DeserializeOwned>(r: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<T>, WireError>; // LINE_MAX enforced while reading
pub async fn write_msg<T: Serialize>(w: &mut (impl AsyncWrite + Unpin), m: &T) -> Result<(), WireError>;     // refuses > LINE_MAX (TooLarge)
```

- [ ] Copy the six JSON blocks from the spec into `schemas/`. `ToolError` → `CallToolResult` with `is_error: Some(true)`, one text item `"{code}: {message}"`, no `structured_content`.

Tests:
- [ ] `schemas_match_spec`: parse the spec markdown, extract the six JSON blocks under each tool heading, compare with the files (semantic JSON equality).
- [ ] `tools/list` JSON from `tools()` embeds the files byte-for-byte (`inputSchema`/`outputSchema`).
- [ ] `schema_corpus.rs`: ~40 argument cases (valid; `edits: []`; 101 edits; `{oldText:"a",newText:"b",from:1}`; `{oldText:""}`; `{from:-1}`; `maxLength: 0` / `32001`; extra top-level field; missing `revision`; `path: ""`) → `jsonschema` decision == serde+`validate()` decision. (Size limit `too_large` is serde-only: tested separately.)
- [ ] Wire: round-trip each message; unknown `type` rejected; `hello` with extra `ppid` parses and the field is dropped; a 2 MiB + 1 line → `WireError::TooLarge` on read; `write_msg` refuses an oversize message.
- [ ] Worst-case sizing: build a `get_document` reply with 32 000 units of `"\u{1}"` (escapes to 6 bytes) in `text` and 2 000 in `mainText`, 100 ranges → serialized < `LINE_MAX`; same for a 200 000-unit `edit_document` call.

### Task 3: stdio shim (`shrike --mcp`)

**Files:** `src-tauri/src/main.rs`, `src-tauri/src/mcp/shim.rs`, `src-tauri/tests/shim_stdio.rs`.

Interfaces:

```rust
// main.rs
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--mcp") { std::process::exit(shrike_lib::mcp::shim::run_stdio()); }
    shrike_lib::run()
}
// shim.rs
#[async_trait] pub trait AppLink: Send + Sync {
    /// `mcp_id` = the MCP request id, kept so cancel can find the call.
    async fn call(&self, mcp_id: RequestId, tool: &str, args: Value, client: &ClientInfo) -> Result<Value, ToolError>;
    async fn cancel(&self, mcp_id: &RequestId);
}
pub struct SocketLink {
    path: PathBuf,
    conn: tokio::sync::Mutex<Option<Conn>>,             // held only to connect / swap
}
struct Conn {
    writer: tokio::sync::Mutex<OwnedWriteHalf>,         // held only while writing one line
    pending: Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Result<Value, ToolError>>>>>,
    by_mcp_id: std::sync::Mutex<HashMap<RequestId, u64>>,
    next_id: AtomicU64,
    reader: JoinHandle<()>,                             // demux AppMsg::Result by id; on EOF fail all pending with not_running
}
pub struct ShrikeShim<L: AppLink> { link: L, client: OnceLock<ClientInfo> }
impl<L: AppLink> ServerHandler for ShrikeShim<L> {
    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]>; // [V_2025_06_18, V_2025_11_25]
    fn get_info(&self) -> ServerConfig;   // protocol_version V_2025_11_25, tools capability, instructions from spec, serverInfo {name:"shrike", version}
    async fn initialize(&self, req, ctx);  // record clientInfo, ctx.peer.set_peer_info(req.clone()), self.negotiate_initialize(&req)
    async fn list_tools(&self, ..) -> Result<ListToolsResult, McpError>;     // types::tools()
    async fn call_tool(&self, req, ctx) -> Result<CallToolResponse, McpError>; // unknown name → Err(invalid_params); parse+validate → ToolError; else link.call(ctx.id, ..)
    async fn on_cancelled(&self, n, ctx); // link.cancel(&n.request_id)
}
pub fn socket_path() -> PathBuf; // ~/Library/Application Support/dev.shrike.app/mcp/shrike.sock (shared with endpoint)
pub fn run_stdio() -> i32;       // current-thread tokio runtime, serve(stdio()), exit 0 on stdin EOF
```

- [ ] Not connectable → `not_running`; `Error{protocol_mismatch}` on hello → `protocol_mismatch`; connection drops mid-call → that call `not_running`.
- [ ] `cancel`: remove from `pending` (the late result is dropped by the reader), send `ShimMsg::Cancel`.

Tests (rmcp client over `tokio::io::duplex`, `FakeLink`; socket tests against a fake app on a temp socket):
- [ ] Request with `_meta.protocolVersion = "2026-07-28"` to `server/discover` → error code `-32022`, `data.supported == ["2025-06-18","2025-11-25"]` (mirrors the verified Claude Code exchange); then `initialize` `2025-11-25` → `2025-11-25`; `2025-06-18` echoed; `2024-11-05` → `2025-11-25`.
- [ ] `tools/list` → tool schemas equal the schema files; annotations present.
- [ ] Each tool: success → `structuredContent` validates against its `outputSchema` (`jsonschema`) and the text item equals it; each `ErrorCode` → `isError: true`, text `"<code>: …"`, no `structuredContent`.
- [ ] Bad args → `invalid_arguments` / `too_large`, link not called. Unknown tool → JSON-RPC error.
- [ ] `SocketLink`: no socket → `not_running`; fake app starts later → next call succeeds; two concurrent calls whose replies arrive in reverse order each get their own result; `cancel` while the first call is pending is written immediately (fake app sees `Cancel{id}` before replying) with the right bridge id; fake app closes → pending call `not_running`.
- [ ] `tests/shim_stdio.rs`: spawn `CARGO_BIN_EXE_shrike --mcp` with `HOME` = temp dir; send `initialize`, `notifications/initialized`, `tools/list`, `tools/call get_document` → every stdout line is valid JSON-RPC, the call returns `not_running`, process exits < 1 s after stdin EOF, no window.

### Task 4: App endpoint (directory, lock, socket, peer check, FIFO)

**Files:** `src-tauri/src/mcp/endpoint.rs`.

Interfaces:

```rust
pub struct Endpoint { _lock: File, sock: PathBuf }
pub fn prepare_dir(base: &Path) -> Result<PathBuf, EndpointError>;   // base/mcp: mkdir 0700 | lstat: dir, not symlink, uid == geteuid → chmod 0700
pub fn bind(dir: &Path) -> Result<(Endpoint, std::os::unix::net::UnixListener), EndpointError>;
    // flock NB on dir/mcp.lock; sun_path check; unlink stale; umask(0o077) around bind, restore; chmod 0600
pub struct Peer { pub uid: u32, pub pid: Option<i32> }               // from tokio UnixStream::peer_cred()
pub enum Job { Web { conn: ConnId, id: u64, op: Op, args: Value, reply: oneshot::Sender<Result<Value, ToolError>> } }
pub fn spawn(listener: std::os::unix::net::UnixListener, handler: Arc<dyn Handler>) -> JoinHandle<()>; // converts to tokio inside the runtime
#[async_trait] pub trait Handler: Send + Sync {
    /// Runs per connection, concurrently: consent, open_file policy. Returns work for the FIFO or a final result.
    async fn admit(&self, conn: &ConnState, tool: &str, args: Value) -> Result<Admitted, ToolError>;
    /// Runs on the single FIFO worker.
    async fn run(&self, job: Admitted) -> Result<Value, ToolError>;
    fn disconnected(&self, conn: ConnId);
}
```

- [ ] `bind` is called synchronously in Tauri `setup` (before the webview can issue file commands, so the temporary umask can't affect a save); `spawn` runs on `tauri::async_runtime`.
- [ ] Per connection: `peer_cred()`; uid ≠ euid → close. Read `Hello` (5 s timeout); `proto != PROTO` → `Error{protocol_mismatch}` + close; else `Welcome`.
- [ ] Each `Call` is handled in its own task: `handler.admit` (may wait on a consent sheet) → push to the app-wide FIFO `mpsc` → single worker runs `handler.run` → write `Result`. Every path writes exactly one `Result` unless the call was cancelled.
- [ ] `Cancel`: a job still in the FIFO is skipped by the worker; an admitted-but-waiting call is dropped when its decision arrives; a running job finishes (deadline covers it), reply dropped.
- [ ] Re-validate args with Task 2 (`Validate`).
- [ ] Any setup failure (dir check, lock held, path too long, bind) → log to stderr, MCP disabled, app runs normally.

Tests (base dir under `/tmp` — short `sun_path`):
- [ ] `prepare_dir`: fresh → 0700; pre-existing 0755 → tightened to 0700; symlink at `mcp` → error; (owner mismatch can't be produced unprivileged: covered by review).
- [ ] Second `bind` → `LockHeld`; after dropping the first, a stale `shrike.sock` is replaced; socket mode 0600; overlong path → `PathTooLong`.
- [ ] Wrong proto → `protocol_mismatch` then EOF.
- [ ] `peer_cred()` on a test connection reports this process's uid and pid.
- [ ] FIFO: two connections' calls run in admission order, never concurrently; an `admit` blocked on a fake consent doesn't delay another connection's job.
- [ ] Cancel a queued job → `run` never called; disconnect → `handler.disconnected`.
- [ ] A panicking/erroring `run` still yields a `Result` with `internal`.

### Task 5: Client identity and consent

**Files:** `src-tauri/src/mcp/identity.rs`, `src-tauri/src/mcp/consent.rs`.

Interfaces:

```rust
// identity.rs
pub struct ClientIdentity { pub exe: PathBuf, pub display: String, pub via_shim: bool }
pub fn exe_of(pid: i32) -> Option<PathBuf>;     // proc_pidpath
pub fn parent_of(pid: i32) -> Option<i32>;      // proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid
pub fn outer_app_bundle(exe: &Path) -> Option<String>; // outermost "*.app" component's name
pub fn identify(peer_pid: i32, own_exe: &Path) -> Option<ClientIdentity>; // peer exe == own_exe → parent; else peer itself (via_shim=false)

// consent.rs
#[async_trait] pub trait Consent: Send + Sync {
    async fn approve_client(&self, who: &ClientIdentity, claims: &ClientInfo) -> bool;
    async fn approve_open(&self, who: &ClientIdentity, path: &Path) -> bool;
}
pub struct SheetConsent { app: AppHandle }  // NSAlert sheet on main window via objc2-app-kit, on the main thread (run_on_main_thread),
                                            // buttons [Deny|Cancel (Return + Escape), Allow|Open (no key equivalent)],
                                            // beginSheetModalForWindow completion → oneshot; if !NSApp.isActive → requestUserAttention(Critical); never activate
pub struct Approvals { per_conn: HashMap<ConnId, Approval>, denied: HashMap<PathBuf, Backoff> } // Backoff { until: Instant, next: Duration } 1 min → ×2 → 30 min cap
pub async fn ensure_approved(conn: &ConnState, approvals: &Mutex<Approvals>, consent: &dyn Consent) -> Result<(), ToolError>;
```

- [ ] Alert texts exactly as in the spec, including the grant-scope sentence. One sheet at a time app-wide (`tokio::sync::Mutex` around `Consent` calls); waiting sheets queue per connection.
- [ ] Identity unavailable (pid gone) → display "unknown process", identity key = empty path (backoff still applies).

Tests (`FakeConsent` counting calls, controllable answers):
- [ ] First call prompts once; later calls on that connection don't; a new connection prompts again.
- [ ] Deny → every call on that connection `not_approved`, handler not run; a new connection from the same identity within backoff → `not_approved` with no prompt; after backoff → prompts again; second Deny doubles; cap 30 min (use a fake clock).
- [ ] Two concurrent first calls on one connection → one prompt.
- [ ] `identify(own pid, own exe)` → parent is the test runner (`via_shim = true`); `identify(own pid, other path)` → self (`via_shim = false`); a `hello` claiming another client changes only `claims`, not `ClientIdentity`.
- [ ] `outer_app_bundle("/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/x")` → `"Cursor.app"`.
- Manual (Task 9): Return and Escape while typing in Terminal don't approve; sheet appears without stealing focus; Dock bounces.

### Task 6: Webview side — edit resolution, request handler, controller hooks

**Files:** `src/agentEdits.ts`, `src/agentEdits.test.ts`, `src/mcp.ts`, `src/mcp.test.ts`, `src/controller.ts`, `src/controller.test.ts`, `src-tauri/src/mcp/frontend.rs`.

Interfaces:

```ts
// agentEdits.ts (pure; no CodeMirror view)
export type AgentEdit = { oldText: string; newText: string } | { from: number; to: number; insert: string };
export type Change = { from: number; to: number; insert: string };
export type EditError = { code: "out_of_range" | "no_match" | "ambiguous_match" | "overlapping_edits"; message: string };
export function normalizeEol(s: string): string;                                   // \r\n|\r → \n
export function countOccurrences(doc: string, needle: string, limit: number): { count: number; first: number }; // restarts at idx + 1 (overlaps count)
export function resolveEdits(doc: Text, edits: AgentEdit[]): Change[] | EditError; // pre-edit coords, input order kept
export function insertedRanges(changes: Change[]): { from: number; to: number }[];  // post-edit positions, input order
export function readWindow(doc: Text, from: number, maxLength: number): { from: number; to: number; text: string } | EditError; // surrogate-safe

// controller.ts additions
isBusy(): boolean;                         // an exclusive() action is running or queued, or closing
/** Agent open: no Save prompt, no error sheet. Same canonical path → "already_open". */
openForAgent(path: string): Promise<"opened" | "already_open" | "busy" | "dirty" | { failed: string }>;

// mcp.ts
export type McpRequest = { reqId: number; op: "get_document" | "edit_document" | "open_file"; args: unknown; deadlineMs: number };
export type McpReply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; retryable: boolean } };
export function handleRequest(req: McpRequest, deps: Deps, now = Date.now): Promise<McpReply>; // never throws: try/catch → internal
export function installMcp(deps: Deps): Promise<UnlistenFn>;  // listen("mcp-request") → handleRequest → invoke("mcp_reply", {reqId, reply})
```

```rust
// frontend.rs
pub struct Frontend { app: AppHandle, pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>, ready: AtomicBool, next: AtomicU64 }
impl Frontend {
    pub async fn request(&self, op: Op, args: Value) -> Result<Value, ToolError>;
    // !ready → busy; deadline = now + (5 s | 10 s for open); emit_to("main", "mcp-request", {reqId, op, args, deadlineMs});
    // wait until deadline + 1 s → get: busy, edit/open: outcome_unknown
}
#[tauri::command] pub fn mcp_reply(state: State<Arc<Frontend>>, req_id: u64, reply: Value);
#[tauri::command] pub fn mcp_ready(state: State<Arc<Frontend>>);   // called by main.ts only after installMcp resolved
```

- [ ] `get_document`: `readWindow` with the spec defaults (window end clamped to `length`); `selection` first 100 ranges + `rangeCount`; `mainText` first 2 000 units (surrogate-safe) + `mainTextTruncated`; `dirty` from `controller.isDirty()`; `path` = `controller.path`.
- [ ] `edit_document`, one synchronous block after any IME wait: `closing` → `closing`; `controller.isBusy()` → `busy`; `view.composing` → wait for `compositionend` up to min(1 s, deadline) then restart; `now() > deadlineMs` → `busy`; `documentId`/`revision` vs `bridge.docInfo()` → `wrong_document`/`stale_revision`; `resolveEdits` on normalized input; `bridge.applyChanges(..., "input.mcp")`.
- [ ] `open_file`: deadline check, then `controller.openForAgent(path)` → result / `busy` / `dirty` / `open_failed`; return `docInfo()` + `length` + `alreadyOpen`.

Tests (Vitest, fake host as in `controller.test.ts`):
- [ ] `resolveEdits`: unique match; 0 matches; 2 disjoint matches; `"aa"` in `"aaa"` → `ambiguous_match` (count 2); overlap vs touching; equal insertion points keep order; range beyond length; offset inside a surrogate pair; `\r\n` in `oldText`/`newText` normalized; emoji before the edit point.
- [ ] `readWindow`: default 16 000; `maxLength` 32 000 honoured (32 001 rejected earlier by validation); `hasMore`; window end never splits a surrogate pair; `from > length` → `out_of_range`.
- [ ] Every rejection leaves `doc` and `revision` unchanged.
- [ ] Deadline: request with `deadlineMs` in the past → `busy`, no mutation (fake clock); IME wait that crosses the deadline → `busy`.
- [ ] `handleRequest` with a throwing bridge → `internal` reply, still exactly one `mcp_reply`.
- [ ] One undo step: typing, agent edit, typing → ⌘Z thrice restores each step; agent edit never merged with adjacent typing.
- [ ] Dirty after edit on a clean document; undo back → clean.
- [ ] CRLF + BOM file: agent edit, save → file keeps CRLF + BOM, edit at the right line.
- [ ] Stale after typing and after Reload (same id); `wrong_document` after New and Open.
- [ ] `busy` while `controller.save()` awaits a slow `writeFile`; `closing` after `closeAndQuit`.
- [ ] `openForAgent`: clean → opened (no `askSaveChanges` call); same path (even dirty) → already_open, nothing reloaded; dirty other path → dirty, `askSaveChanges` never called; read error → failed, `showError` never called, old doc kept; queue busy → busy.

### Task 7: `open_file` policy and grants

**Files:** `src-tauri/src/mcp/open.rs`.

```rust
pub fn check_path(raw: &str) -> Result<PathBuf /* canonical */, ToolError>;
    // !absolute → invalid_arguments; canonicalize err → open_failed; ext(canonical) ∉ {md,markdown,mdown,txt} (case-insensitive) → not_allowed
pub async fn admit_open(conn: &ConnState, args: OpenFileArgs, consent: &dyn Consent, grants: &Grants) -> Result<Admitted, ToolError>;
    // check_path → grants.check → else consent.approve_open(canonical) → grants.add(.., Source::Mcp) → Admitted::Open(canonical)
```

- [ ] Runs in `Handler::admit` (outside the FIFO); the FIFO job calls `Frontend::request(Op::OpenFile, {path: canonical})`.

Tests:
- [ ] Relative → `invalid_arguments`; missing → `open_failed`, no prompt; `.sh` → `not_allowed`; `.MD` ok.
- [ ] `x.md → secret` (symlink to a non-md file) → `not_allowed`, no prompt, no grant. `link.md → real.md` → prompt and grant show/use `real.md`'s canonical path.
- [ ] Ungranted + Cancel → `user_cancelled`, no grant, frontend not called; + Open → grant recorded with `Source::Mcp`, job carries the canonical path.
- [ ] Already granted (canonical) → no prompt.

### Task 8: Wire into the app

**Files:** `src-tauri/src/lib.rs`, `src/main.ts`.

- [ ] `lib.rs` `setup`: `prepare_dir` + `bind` (sync), manage `Arc<Frontend>`, `Approvals`, `SheetConsent`; `spawn` the endpoint on `tauri::async_runtime` with a `Handler` (`admit`: `ensure_approved` → per-tool admission (`open.rs` for `open_file`); `run`: `Frontend::request`). Register `mcp_reply`, `mcp_ready`.
- [ ] `main.ts` boot: `await installMcp(...)` then `invoke("mcp_ready")`, before `reveal()`; if `installMcp` throws, log and don't call `mcp_ready` (MCP stays `busy`; the editor still works).
- [ ] Capabilities: app commands need no new permission; confirm `mcp_reply`/`mcp_ready` work under `capabilities/default.json`.
- [ ] Manual smoke: `claude mcp add shrike -- <bundle binary> --mcp`; get → edit → ⌘Z.

### Task 9: README, staged guarantees, manual matrix

**Files:** `README.md`.

- [ ] Confirm the bundled binary name (`ls Shrike.app/Contents/MacOS`) and replace `<binary>` in the spec's setup lines (spec edit, same PR).
- [ ] "MCP" section: setup for Claude Code, Cursor (incl. project-server approval), Claude Desktop; the approval sheet (Deny is default; approved clients can also open files already opened this session); no save tool; app must be running; paging behaviour.
- [ ] Known limitations: until #7 and #11 land, agent edits — like typed text — are lost on Dock/AppleScript quit and on crash. Remove each line when its issue lands with an "agent edit" check (gate from the spec's "Guarantees by stage").
- [ ] Manual matrix (record versions actually tested; read the negotiated version from each client's MCP log):

  | Client | Version | Negotiated | App not running | Deny + backoff | Return/Escape elsewhere don't approve | Get + edit + ⌘Z | Stale after typing | open_file dirty → `dirty` | symlinked .md → `not_allowed` |
  |---|---|---|---|---|---|---|---|---|---|
  | Claude Code | | 2025-11-25 | | | | | | | |
  | Cursor | | 2025-11-25 | | | | | | | |
  | Claude Desktop | | | | | | | | | |

- [ ] If a client negotiates something other than `2025-11-25` (e.g. Claude Desktop's discover path behaves differently from Claude Code's), stop and update the spec first.

### Task 10: Final verification

- [ ] `npm test`, `npm run build`, `(cd src-tauri && cargo test && cargo clippy -- -D warnings)`.
- [ ] Release build launch-to-editable time unchanged within noise (`SHRIKE_TIMING=1`); typing in `benchmark/corpus/large.md` unchanged.
- [ ] Shim cold start (`time shrike --mcp < initialize.json`) recorded in README.
