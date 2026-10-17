# Shrike MCP Server Implementation Plan (#9)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local MCP clients (Claude Code, Claude Desktop, Cursor) read and edit the open Shrike document and open files in it, through a stdio shim attached to the running app.

**Architecture:** `shrike --mcp` (same binary, no Tauri init) is an rmcp stdio server pinned to MCP `2025-11-25`. It forwards each `tools/call` over a 0600 Unix socket (bridge protocol v1) to the running app. The app checks peer uid, asks the user to approve the client, records #6 grants for `open_file`, and hands requests FIFO to the webview, which resolves/validates/applies them against the #8 bridge and the `DocumentController`.

**Tech Stack:** Rust (Tauri 2.12, `rmcp` =3.5.1, tokio, serde/serde_json, schemars via rmcp, libc), TypeScript + CodeMirror 6, Vitest.

**Spec:** `docs/specs/2026-10-18-mcp-design.md` — every behaviour below is defined there; this plan does not redefine it.

## Prerequisites (must be merged first)

| Issue | What this plan uses |
|---|---|
| #6 | Rust grant table: `grants.check(path, Access::ReadWrite) -> bool`, `grants.add(canonical_path, GrantKind::File { read: true, write: true }, Source::Mcp)`. If names differ, adapt Task 7 only. |
| #8 | `src/bridge.ts`: `docInfo(): { documentId, revision }`, `applyChanges(documentId, revision, changes: {from,to,insert}[]): { revision } \| BridgeError` (atomic, `isolateHistory: "full"`). Task 6 adds the MCP layer on top. |
| #10 | Nothing new; `open_file` goes through `openPath`, so identity is recorded as for any Open. |

## Global Constraints

- **No IPC or MCP work on the keystroke path.** Nothing new in `updateListener` beyond #8's counter.
- Shim stdout carries only MCP JSON lines; all logs to stderr.
- Protocol: `supported_protocol_versions = [V_2025_06_18, V_2025_11_25]`; `server/discover` → `-32601`.
- Pin `rmcp = "=3.5.1"` (exact) — the version the spec verified.
- Webview never gets an API to approve clients or add grants.
- Each task ends green: `npm test`, `npm run build`, `(cd src-tauri && cargo test)`, `cargo clippy -- -D warnings`.
- **Git: do not commit unless the user explicitly asks.**

## File Structure

```
src-tauri/
  Cargo.toml                 # Task 1: rmcp, tokio, serde, serde_json, libc
  src/main.rs                # Task 3: `--mcp` branch before shrike_lib::run()
  src/lib.rs                 # Task 8: start endpoint, register mcp_reply, ready flag
  src/mcp/mod.rs             # Task 1
  src/mcp/types.rs           # Task 2: tool args/outputs, ErrorCode, ClientInfo
  src/mcp/wire.rs            # Task 2: bridge protocol v1 messages + line codec
  src/mcp/shim.rs            # Task 3: rmcp ServerHandler, AppLink (lazy connect/reconnect)
  src/mcp/endpoint.rs        # Task 4: lock, socket, peer uid, connections, FIFO dispatcher
  src/mcp/consent.rs         # Task 5: Consent trait, dialog impl, per-connection state
  src/mcp/frontend.rs        # Task 6: Rust ⇄ webview request/reply, timeouts, ready gate
  src/mcp/open.rs            # Task 7: open_file policy (absolute, ext, canonicalize, grant)
  tests/fixtures/mcp-tools.json   # Task 2: tools/list snapshot = spec schemas
  tests/shim_stdio.rs        # Task 3: spawn binary with --mcp, stdout purity + handshake
src/
  agentEdits.ts (+ .test.ts) # Task 6: resolve oldText/range edits → changes (pure)
  mcp.ts (+ .test.ts)        # Task 6: "mcp-request" handler → bridge/controller → mcp_reply
  controller.ts (+ test)     # Task 6: isBusy(), openForAgent(path)
  main.ts                    # Task 8: install mcp handler after boot
README.md                    # Task 9: setup per client, manual matrix results
```

---

### Task 1: Dependencies and module skeleton

**Files:** `src-tauri/Cargo.toml`, `src-tauri/src/mcp/mod.rs`, `src-tauri/src/lib.rs` (`mod mcp;` only).

- [ ] Add:
  ```toml
  rmcp = { version = "=3.5.1", default-features = false, features = ["server", "macros", "schemars", "transport-io"] }
  tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "net", "sync", "time"] }
  serde = { version = "1", features = ["derive"] }
  serde_json = "1"
  libc = "0.2"
  ```
  and `[dev-dependencies] rmcp = { version = "=3.5.1", features = ["client", "transport-async-rw"] }`.
- [ ] `cargo check` on the repo's toolchain (Rust 1.95). If rmcp's MSRV is higher, stop and report — do not bump the toolchain silently.
- [ ] Check release bundle size delta (`npx tauri build --bundles app`); note it in README.

Tests: build only.

### Task 2: Shared types and bridge protocol v1

**Files:** `src-tauri/src/mcp/types.rs`, `src-tauri/src/mcp/wire.rs`, `src-tauri/tests/fixtures/mcp-tools.json`.

Interfaces:

```rust
// types.rs
#[derive(Deserialize, JsonSchema)] #[serde(deny_unknown_fields)]
pub struct GetDocumentArgs { pub from: Option<u64>, pub to: Option<u64> }
#[derive(Deserialize, JsonSchema)] #[serde(untagged)]
pub enum Edit { Text { #[serde(rename = "oldText")] old_text: String, #[serde(rename = "newText")] new_text: String },
                Range { from: u64, to: u64, insert: String } }
#[derive(Deserialize, JsonSchema)] #[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EditDocumentArgs { pub document_id: String, pub revision: u64, pub edits: Vec<Edit> } // 1..=100
#[derive(Deserialize, JsonSchema)] #[serde(deny_unknown_fields)]
pub struct OpenFileArgs { pub path: String }
// Outputs: DocumentView, EditResult, OpenResult — fields exactly as the spec's output schemas.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)] #[serde(rename_all = "snake_case")]
pub enum ErrorCode { NotRunning, ProtocolMismatch, NotApproved, Busy, Closing, InvalidArguments,
  WrongDocument, StaleRevision, OutOfRange, NoMatch, AmbiguousMatch, OverlappingEdits,
  NotAllowed, UserCancelled, OpenFailed }
pub struct ToolError { pub code: ErrorCode, pub message: String, pub retryable: bool }
#[derive(Serialize, Deserialize, Clone)] pub struct ClientInfo { pub name: String, pub title: Option<String>, pub version: String }

// wire.rs
pub const PROTO: u32 = 1;
#[derive(Serialize, Deserialize)] #[serde(tag = "type", rename_all = "snake_case")]
pub enum ShimMsg { Hello { proto: u32, version: String, client: ClientInfo, ppid: u32 },
                   Call { id: u64, tool: String, args: serde_json::Value }, Cancel { id: u64 } }
#[derive(Serialize, Deserialize)] #[serde(tag = "type", rename_all = "snake_case")]
pub enum AppMsg { Welcome { proto: u32, version: String },
                  Error { code: ErrorCode, message: String },
                  Result { id: u64, ok: bool, value: Option<serde_json::Value>, error: Option<ToolError> } }
pub async fn read_msg<T: DeserializeOwned>(r: &mut (impl AsyncBufRead + Unpin)) -> io::Result<Option<T>>;
pub async fn write_msg<T: Serialize>(w: &mut (impl AsyncWrite + Unpin), m: &T) -> io::Result<()>;
```

- [ ] Line cap 16 MiB per message (10 MB documents fit); longer → error, connection closed.
- [ ] `ToolError` → `CallToolResult::error(vec![Content::text(format!("{code}: {message}"))])`, no `structuredContent`.

Tests:
- [ ] Round-trip each message; unknown `type` rejected; oversize line rejected; embedded `\n` in strings stays escaped.
- [ ] `Edit` untagged: `{oldText,newText}` and `{from,to,insert}` parse; mixed/extra fields rejected.
- [ ] Schema snapshot: generated `tools/list` JSON equals `tests/fixtures/mcp-tools.json`, which is copied from the spec. Changing a schema means changing the spec.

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
    async fn call(&self, tool: &str, args: Value, client: &ClientInfo) -> Result<Value, ToolError>;
    async fn cancel(&self, id: u64);
}
pub struct SocketLink { path: PathBuf, conn: Mutex<Option<Conn>> } // lazy connect, hello/welcome, reconnect on EOF
pub struct ShrikeShim<L: AppLink> { link: L, client: OnceLock<ClientInfo>, tool_router: ToolRouter<Self> }
impl ServerHandler for ShrikeShim<L> {
    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]>; // [V_2025_06_18, V_2025_11_25]
    async fn discover(&self, _: RequestContext<RoleServer>) -> Result<DiscoverResult, McpError>; // Err(method_not_found)
    async fn initialize(...) // record clientInfo, then self.negotiate_initialize(&req)
    fn get_info(&self) -> ServerConfig; // tools capability, instructions text from the spec, serverInfo {name:"shrike", version}
}
pub fn socket_path() -> PathBuf; // ~/Library/Application Support/dev.shrike.app/mcp.sock (shared with endpoint)
pub fn run_stdio() -> i32;       // tokio runtime, serve(stdio()), exit 0 on EOF
```

- [ ] `#[tool]` methods `get_document`, `edit_document`, `open_file` with annotations from the spec; each validates args (serde) → `invalid_arguments`, then `link.call`.
- [ ] Not connectable → `not_running`; `Error{protocol_mismatch}` on hello → `protocol_mismatch`; connection drops mid-call → `not_running`.
- [ ] `on_cancelled` → `link.cancel(id)`.
- [ ] Before writing code, confirm in rmcp 3.5.1 source how `discover` and `get_tool` validation interact with `#[tool_handler]`; adjust signatures, not behaviour.

Tests (rmcp client over `tokio::io::duplex`, `FakeLink`):
- [ ] `server/discover` → error `-32601`; then `initialize` `2025-11-25` → result `protocolVersion: "2025-11-25"`; `2025-06-18` echoed; `2024-11-05` → `2025-11-25`.
- [ ] `tools/list` equals fixture; annotations present.
- [ ] Each tool: success → `structuredContent` validates against its `outputSchema` (use `jsonschema` dev-dep) and text item equals the JSON; each `ErrorCode` → `isError: true`, text `"<code>: …"`, no `structuredContent`.
- [ ] Bad args (`edits: []`, extra field, `from: -1`) → `invalid_arguments`, `FakeLink` not called.
- [ ] `SocketLink` with no socket → `not_running`; server starts listening later → next call succeeds (reconnect).
- [ ] `tests/shim_stdio.rs`: spawn `CARGO_BIN_EXE_shrike --mcp`, send `initialize` + `tools/list` + `tools/call get_document` with `HOME` set to a temp dir (no app) → every stdout line is valid JSON-RPC; the call returns `not_running`; no window/Tauri init (process exits on stdin EOF in < 1 s).

### Task 4: App endpoint (socket, lock, peer check, dispatcher)

**Files:** `src-tauri/src/mcp/endpoint.rs`.

Interfaces:

```rust
pub struct Endpoint { _lock: File, path: PathBuf }
pub fn bind(dir: &Path) -> Result<(Endpoint, UnixListener), EndpointError>; // mkdir 0700, flock NB, unlink stale, bind, chmod 0600, sun_path check
pub fn peer_uid_ok(s: &UnixStream) -> bool;              // getpeereid == geteuid
pub enum Job { Call { conn: ConnId, id: u64, tool: String, args: Value, reply: oneshot::Sender<Result<Value, ToolError>> } }
pub fn spawn(listener: UnixListener, handler: Arc<dyn Handler>) -> JoinHandle<()>;
#[async_trait] pub trait Handler: Send + Sync {
    async fn handle(&self, conn: &ConnState, tool: &str, args: Value) -> Result<Value, ToolError>;
    fn disconnected(&self, conn: ConnId);
}
```

- [ ] Per connection: read `Hello` (5 s timeout); `proto != PROTO` → `Error{protocol_mismatch}` + close; else `Welcome`.
- [ ] One app-wide `mpsc` queue processed by a single task (FIFO). `Cancel` for a queued job removes it (replies `user_cancelled`, ignored by the shim); for a running job sets a flag so its reply is dropped.
- [ ] Re-validate args with the Task 2 types (anything same-user can connect).
- [ ] Bind failure or lock held → log to stderr, MCP disabled; the app runs normally.

Tests (temp dir under `/tmp` — keep `sun_path` short):
- [ ] Second `bind` in the same dir fails with `LockHeld`; after dropping the first, a stale `mcp.sock` file is replaced.
- [ ] Socket mode 0600, dir 0700; overlong path → `PathTooLong`.
- [ ] Wrong proto → `protocol_mismatch` then EOF.
- [ ] Two connections, interleaved calls → handler sees them in arrival order, never concurrently.
- [ ] Cancel queued job → handler never called; cancel running job → no reply written.
- [ ] Disconnect calls `handler.disconnected`.
- (Peer-uid mismatch can't be produced in a unit test; covered by code review + `peer_uid_ok` returning true for self.)

### Task 5: Per-client consent

**Files:** `src-tauri/src/mcp/consent.rs`.

Interfaces:

```rust
#[async_trait] pub trait Consent: Send + Sync {
    async fn approve_client(&self, client: &ClientInfo, parent: Option<&Path>) -> bool;
    async fn approve_open(&self, client: &ClientInfo, path: &Path) -> bool;
}
pub struct DialogConsent { app: AppHandle } // show + set_focus main window, tauri-plugin-dialog message(...).buttons(OkCancelCustom("Allow","Deny")).blocking_show() on spawn_blocking
pub enum Approval { Pending(Shared<oneshot::Receiver<bool>>), Allowed, Denied }
pub struct ConnState { pub id: ConnId, pub client: ClientInfo, pub ppid: u32, approval: Mutex<Approval> }
pub async fn ensure_approved(conn: &ConnState, consent: &dyn Consent) -> Result<(), ToolError>; // not_approved on deny
pub fn parent_path(ppid: u32) -> Option<PathBuf>; // proc_pidpath
```

- [ ] Alert texts exactly as the spec. One alert at a time app-wide (a `tokio::sync::Mutex` around dialog calls).
- [ ] Allowed/Denied lives in `ConnState`; dropped on disconnect. Nothing persisted.

Tests (`FakeConsent` counting calls):
- [ ] First call prompts once; later calls on that connection don't; new connection prompts again.
- [ ] Deny → every call `not_approved`, handler not invoked, no re-prompt on that connection.
- [ ] Two concurrent first calls on one connection → one prompt.
- [ ] `parent_path(std::process::id())` returns this test binary's path.

### Task 6: Webview side — edit resolution, request handler, controller hooks

**Files:** `src/agentEdits.ts`, `src/agentEdits.test.ts`, `src/mcp.ts`, `src/mcp.test.ts`, `src/controller.ts`, `src/controller.test.ts`, `src-tauri/src/mcp/frontend.rs`.

Interfaces:

```ts
// agentEdits.ts (pure; no CodeMirror view)
export type AgentEdit = { oldText: string; newText: string } | { from: number; to: number; insert: string };
export type Change = { from: number; to: number; insert: string };
export type EditError = { code: "out_of_range" | "no_match" | "ambiguous_match" | "overlapping_edits"; message: string };
export function normalizeEol(s: string): string;                    // \r\n|\r → \n
export function resolveEdits(doc: Text, edits: AgentEdit[]): Change[] | EditError; // pre-edit coords, input order kept
export function insertedRanges(changes: Change[]): { from: number; to: number }[];   // post-edit positions

// controller.ts additions
isBusy(): boolean;                         // an exclusive() action is running or queued, or closing
openForAgent(path: string): Promise<"opened" | "unchanged" | "cancelled" | "failed">;

// mcp.ts
export type McpRequest = { reqId: number; op: "get_document" | "edit_document" | "open_file"; args: unknown };
export function handleRequest(req: McpRequest, deps: { view: EditorView; controller: DocumentController; bridge: Bridge }): Promise<McpReply>;
export function installMcp(deps): Promise<UnlistenFn>; // listen("mcp-request") → handleRequest → invoke("mcp_reply", {reqId, reply})
```

```rust
// frontend.rs
pub struct Frontend { app: AppHandle, pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>, ready: AtomicBool }
impl Frontend { pub async fn request(&self, op: &str, args: Value, timeout: Option<Duration>) -> Result<Value, ToolError>; }
#[tauri::command] pub fn mcp_reply(state: State<Arc<Frontend>>, req_id: u64, reply: Value);
```

- [ ] `get_document`: range checks incl. surrogate halves (`out_of_range`); `selection.ranges` from `state.selection`; `dirty` from `controller.isDirty()`.
- [ ] `edit_document`, in one synchronous block: `closing` → `closing`; `controller.isBusy()` → `busy`; `view.composing` → wait for `compositionend` up to 1 s then restart validation, else `busy`; `documentId`/`revision` vs `bridge.docInfo()` → `wrong_document`/`stale_revision` (message includes current revision); `resolveEdits` on `normalizeEol`'d input; `bridge.applyChanges` (#8: atomic, `isolateHistory: "full"`, `userEvent: "input.mcp"`).
- [ ] `open_file` (Rust has already done policy + consent + grant, Task 7): `controller.openForAgent(path)` → map to result / `user_cancelled` / `open_failed`; return fresh `docInfo()`.
- [ ] `Frontend.request`: not `ready` → `busy`; 5 s timeout for get/edit, none for open (it waits on user dialogs); webview reload drops pending → `busy`.

Tests (Vitest, fake host as in `controller.test.ts`):
- [ ] `resolveEdits`: unique match; 0 / 2 matches; overlap vs touching; equal insertion points keep order; range beyond length; offset inside a surrogate pair; `\r\n` in `oldText`/`newText` normalized; emoji before the edit point.
- [ ] Every rejection leaves `doc` and `revision` unchanged.
- [ ] Applied call = one undo step: typing, agent edit, typing → ⌘Z thrice restores each step; agent edit never merged with adjacent typing.
- [ ] Dirty after edit on a clean document; undo back → clean.
- [ ] CRLF + BOM file: agent edit, save → file keeps CRLF + BOM, edit at the right line.
- [ ] Stale after: typing; New; Open (`wrong_document`).
- [ ] `busy` while `controller.save()` awaits a slow `writeFile`; `closing` after `closeAndQuit`.
- [ ] `openForAgent`: clean → opened; same clean path → unchanged; dirty + Cancel → cancelled; read error → failed and old doc kept.

### Task 7: `open_file` policy and grants

**Files:** `src-tauri/src/mcp/open.rs`.

```rust
pub enum OpenCheck { Ok(PathBuf /* canonical */), Err(ToolError) }
pub fn check_path(raw: &str) -> OpenCheck; // absolute, ext ∈ {md, markdown, mdown, txt} (case-insensitive), canonicalize
pub async fn open_file(conn: &ConnState, args: OpenFileArgs, consent: &dyn Consent, grants: &Grants, fe: &Frontend) -> Result<Value, ToolError>;
```

- [ ] Flow per spec: `check_path` → `grants.check` → else `consent.approve_open` → `grants.add(..., Source::Mcp)` → `fe.request("open_file", {path: canonical}, None)`.
- [ ] Missing file: canonicalize fails → `open_failed` (no consent prompt for a path that doesn't exist).

Tests:
- [ ] Relative path → `invalid_arguments`; `.sh` → `not_allowed`; `.MD` ok; symlink → grant on target.
- [ ] Ungranted + deny → `user_cancelled`, no grant recorded, frontend not called.
- [ ] Ungranted + allow → grant recorded with `Source::Mcp`, frontend called with canonical path.
- [ ] Already granted → no prompt.

### Task 8: Wire into the app

**Files:** `src-tauri/src/lib.rs`, `src/main.ts`.

- [ ] `lib.rs` `setup`: `Arc<Frontend>` managed; `mcp_reply` in `generate_handler!`; `mark_ready` sets `Frontend.ready`; spawn endpoint on `tauri::async_runtime` with a `Handler` that does `ensure_approved` → dispatch by tool (`open.rs` for `open_file`, `Frontend.request` otherwise).
- [ ] `main.ts` boot: `await installMcp(...)` before `reveal()` (listener ready before `mark_ready`).
- [ ] Capabilities: app commands need no new permission; confirm `mcp_reply` works under the current `default.json`.
- [ ] Manual smoke: `claude mcp add shrike -- <bundle binary> --mcp`; get → edit → ⌘Z.

### Task 9: README, manual matrix

**Files:** `README.md`.

- [ ] Confirm the bundled binary name (`ls Shrike.app/Contents/MacOS`) and replace `<binary>` in the spec's setup lines.
- [ ] "MCP" section: setup for Claude Code, Claude Desktop, Cursor; what the approval alerts mean; no save tool; app must be running.
- [ ] Manual matrix (record versions actually tested, and on Claude Desktop/Cursor check the negotiated version in their MCP logs):

  | Client | App not running | Deny | Get + edit + ⌘Z | Edit after typing (stale) | open_file, dirty buffer | Negotiated version |
  |---|---|---|---|---|---|---|
  | Claude Code | | | | | | 2025-11-25 |
  | Claude Desktop | | | | | | |
  | Cursor | | | | | | |

- [ ] If a client negotiates something other than `2025-11-25`, stop and update the spec first.

### Task 10: Final verification

- [ ] `npm test`, `npm run build`, `(cd src-tauri && cargo test && cargo clippy -- -D warnings)`.
- [ ] Release build launch-to-editable time unchanged within noise (`SHRIKE_TIMING=1`); typing in `benchmark/corpus/large.md` unchanged.
- [ ] Shim cold start (`time shrike --mcp < initialize.json`) recorded in README.
