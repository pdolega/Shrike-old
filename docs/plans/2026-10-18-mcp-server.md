# Shrike MCP Server Implementation Plan (#9)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Local MCP clients (Claude Code, Cursor, Claude Desktop) read and edit the open Shrike document and open files in it, through a stdio shim attached to the running app.

**Architecture:** `shrike --mcp` (same binary, no Tauri init) is an rmcp stdio server pinned to MCP `2025-11-25`, serving hand-written schemas. It forwards each `tools/call` over a 0600 Unix socket (bridge protocol v1) to the running app. The app takes the peer's uid/pid from the kernel, asks the user to approve the client (focus-safe sheet, outside the webview queue), records #6 grants for `open_file`, and hands approved work FIFO to the webview with a deadline; the webview resolves/validates/applies it against the #8 bridge and the `DocumentController`, and always replies.

**Tech Stack:** Rust (Tauri 2.12, `rmcp` =3.5.1, tokio, serde/serde_json, async-trait, futures, libc, objc2/objc2-app-kit, Security.framework FFI), TypeScript + CodeMirror 6, Vitest.

**Spec:** `docs/specs/2026-10-18-mcp-design.md` — every behaviour below is defined there; this plan does not redefine it.

## Prerequisites (must be merged first)

| Issue | What this plan uses |
|---|---|
| #6 | Rust grant table: `grants.check(canonical, Access::ReadWrite) -> bool`, `grants.add(canonical, GrantKind::File { read: true, write: true }, Source::Mcp)`. If names differ, adapt Task 7 only. Canonical document paths (Open dialog result canonicalized; after Save/Save As, `realpath` of the written path) are a requirement handed to #6; if #6 lands without it, Task 6a does it here. |
| #8 (shipped) | `src/bridge.ts`: `getIdentity(state): { id, revision }`, `readDocument(state): { id, revision, text }`, `applyChanges(target, documentId, revision, changes: {from,to,insert}[], effects?: StateEffect<unknown>[]): { ok: true, revision } \| { ok: false, code, message }`. `target` = `{ state, dispatch, isBusy() }` (an `EditorView` plus `isBusy: () => controller.isBusy()`; `isBusy` is required). Checks in order: `closing` (state read-only), `busy`, `invalid_arguments` (no changes; non-string insert; insert containing `\r` or a lone surrogate — #9 normalizes `\r\n`/`\r` → `\n` before calling; non-integer offsets), `wrong_document`, `stale_revision`, `out_of_range` (beyond length, `from > to`, inside a surrogate pair), `overlapping_edits` (changes may come in any order; touching is fine; equal insertion points keep input order), then `invalid_arguments` if the resulting document would start with U+FEFF (it would read back as a BOM; U+FEFF elsewhere is allowed). Applied as one transaction, `userEvent` fixed `"input.mcp"`, `isolateHistory: "full"`; `effects` go into **the same transaction** as the changes — the agent-mark effect must share the edit's history event, or ⌘Z would leave the mark behind. No text change (only empty inserts) → ok with the unchanged revision, nothing dispatched, not even `effects`. Does not return per-edit `ranges`: #9 computes them. Identity lives in a `StateField`; New/Open mint ids via `createEditorState`; Reload/recovery pass the kept identity as its 4th argument (per #10/#11). |
| #10 | Nothing new; agent `open_file` uses the controller's internal load path, which records identity as for any Open. |

**Not prerequisites — staged guarantees** (spec "Guarantees by stage"): #9 may land before or after #7 and #11. Until both are verified with an agent-edit case, the README MCP section states that agent edits, like typed text, are lost on Dock/AppleScript quit and on crash. The gate (who runs the check, depending on merge order) is in Task 9.

## Global Constraints

- **No IPC or MCP work on the keystroke path.** Nothing new in `updateListener` beyond #8's counter.
- Shim stdout carries only MCP JSON lines; all logs to stderr.
- `supported_protocol_versions = [V_2025_06_18, V_2025_11_25]`, `get_info().protocol_version = V_2025_11_25`; **no `discover` override** — rmcp's inline version gate answers the 2026-07-28 probe with `-32022` (verified with Claude Code 2.1.302).
- `rmcp = "=3.5.1"` exact, features `server`, `transport-io` only (no macros — schemas are hand-written).
- MSRV: `rust-version` = the maximum `rust_version` over the locked dependency graph (today **1.90**: tauri 2.12.x, tauri-plugin-dialog 2.8.3; rmcp is 1.88). Recomputed in Task 1 after adding dependencies.
- Webview never gets an API to approve clients or add grants.
- Agent actions never raise a Save prompt or error sheet; consent sheets default to Deny/Cancel, never activate the app, and are withdrawn when their call is cancelled or times out.
- Every webview mutation re-checks `closing`, busy/dirty state and the deadline in the same synchronous block as the `dispatch`/`load`; `open_file` has no await in the webview at all (Rust reads the file from the descriptor it checked).
- Agent edits are always marked (highlight + title marker) until saved or undone; marks are history-tied (`invertedEffects`), never inferred from `userEvent`.
- **No panics on the MCP request path.** The release profile stays `panic = "abort"`; `src-tauri/src/mcp/mod.rs` starts with `#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic, clippy::unreachable, clippy::todo)]`, uses non-poisoning mutexes (`tokio::sync::Mutex`, or `std` with `PoisonError::into_inner` mapped to `internal`), bounds-checked parsing of kernel buffers. No `catch_unwind` is relied on.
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
  src/mcp/identity.rs         # Task 5: kernel-derived client identity, signer, clientInfo sanitizing
  src/mcp/consent.rs          # Task 5: Consent trait, NSAlert sheet impl, consent queue, approvals, backoff, global limit
  src/mcp/frontend.rs         # Task 6: Rust ⇄ webview request/reply, deadlines, ready gate
  src/mcp/open.rs             # Task 7: open_file policy (absolute, canonicalize, ext, grant)
  tests/shim_stdio.rs         # Task 3: spawn binary with --mcp
  tests/schema_corpus.rs      # Task 2: jsonschema vs serde agreement
src/
  agentEdits.ts (+ .test.ts)  # Task 6: resolve oldText/range edits → changes (pure)
  agentMarks.ts (+ .test.ts)  # Task 6: StateField of agent-edit marks, title flag, next/previous commands
  mcp.ts (+ .test.ts)         # Task 6: "mcp-request" handler → bridge/controller → mcp_reply
  controller.ts (+ test)      # Task 6: openForAgent(path, text, deadline): synchronous checks + swap (isBusy() shipped in #8)
  main.ts                     # Task 8: installMcp then mcp_ready; title marker
src-tauri/src/menu.rs         # Task 8: Edit → Next/Previous Agent Change
src-tauri/src/files.rs        # Task 6a (only if #6 didn't): canonical path after write
README.md                     # Task 9
```

---

### Task 1: Dependencies and module skeleton

**Files:** `src-tauri/Cargo.toml`, `src-tauri/src/mcp/mod.rs`, `src-tauri/src/lib.rs` (`pub mod mcp;` only).

- [ ] Add to `[package]`: `rust-version = "1.90"` (then recompute, below).
- [ ] Add:
  ```toml
  rmcp = { version = "=3.5.1", default-features = false, features = ["server", "transport-io"] }
  tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "net", "sync", "time"] }
  serde = { version = "1", features = ["derive"] }
  serde_json = "1"
  tokio-util = "0.7"          # CancellationToken (0.7.20 already locked)
  async-trait = "0.1"
  futures = "0.3"
  libc = "0.2"
  objc2 = "0.6"
  objc2-foundation = "0.3"
  objc2-app-kit = { version = "0.3", features = ["NSAlert", "NSWindow", "NSApplication", "NSButton", "NSControl", "NSResponder", "NSRunningApplication"] }
  block2 = "0.6"
  ```
  (`objc2*`, `block2`, `libc`, `tokio`, `serde_json` are already in `Cargo.lock` via Tauri at 0.6.5 / 0.3.2 / 0.6.2 / 0.2.191 / 1.53.3 / 1.0.154 — keep those versions.)
  `[dev-dependencies]`: `rmcp = { version = "=3.5.1", features = ["client", "transport-async-rw"] }`, `jsonschema = "0.59"`, `tempfile = "3"`.
  Security.framework (`SecCodeCopyGuestWithAttributes`, `SecCodeCopySigningInformation`, `SecCodeCheckValidity`) via a small `extern "C"` block with `#[link(name = "Security", kind = "framework")]` (`security-framework-sys` is not in the lock today; don't add it just for three functions).
- [ ] Recompute MSRV: `cargo metadata --format-version 1` → max `rust_version` over `packages`; set `rust-version` to it. Then `cargo check` and `cargo +<that version> check` (`rustup toolchain install <v>`). If no rustup toolchain is available, say so in the PR and don't claim an MSRV check ran.
- [ ] Record release bundle size delta (`npx tauri build --bundles app`) for the README.

Tests: build only.

### Task 2: Schemas, shared types, bridge protocol v1

**Files:** `src-tauri/src/mcp/schemas/{get_document,edit_document,open_file}.{input,output}.json`, `src-tauri/src/mcp/types.rs`, `src-tauri/src/mcp/wire.rs`, `src-tauri/tests/schema_corpus.rs`.

Interfaces:

```rust
// types.rs
pub const GET_DEFAULT: u32 = 16_000; pub const GET_MAX: u32 = 32_000;
pub const GET_RESULT_MAX_BYTES: usize = 12_000; // one serialized copy of the get_document result (spec "Output size")
pub const FILE_MAX: u64 = 16 * 1024 * 1024; pub const FILE_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_RANGES: usize = 100; pub const MAIN_TEXT_MAX: u32 = 2_000;
pub const MAX_EDITS: usize = 100; pub const EDIT_TEXT_MAX: usize = 200_000; // UTF-16 units, Σ all strings

#[derive(Deserialize)] #[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GetDocumentArgs {
    #[serde(default, deserialize_with = "no_null")] pub from: Option<u64>,
    #[serde(default, deserialize_with = "no_null")] pub max_length: Option<u32>,   // 2..=32000
    #[serde(default, deserialize_with = "no_null")] pub document_id: Option<String>,
    #[serde(default, deserialize_with = "no_null")] pub revision: Option<u64>,   // validate(): document_id and revision both or neither
}
fn no_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error>; // present null → error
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
pub trait Validate { fn validate(&self) -> Result<(), ToolError>; } // counts, non-empty oldText/path, maxLength 2..=32000, EDIT_TEXT_MAX → too_large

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
- [ ] `tools/list` JSON from `tools()`: each `inputSchema`/`outputSchema` is semantically equal (`serde_json::Value` ==) to its file — not byte-equal: rmcp stores schemas as maps and re-serializes with sorted keys.
- [ ] `schema_corpus.rs`: ~40 argument cases (valid; `edits: []`; 101 edits; `{oldText:"a",newText:"b",from:1}`; `{oldText:""}`; `{from:-1}`; `maxLength: 0` / `32001`; extra top-level field; missing `revision`; `path: ""`; `{"from":null}`; `{"maxLength":null}`; `{"revision":null}`; `maxLength: 1`; `{"revision":3}` without `documentId`; `{"documentId":"x"}` without `revision`; both present) → `jsonschema` decision == serde+`validate()` decision (jsonschema 0.59 with draft 2020-12, which has `dependentRequired`). (Size limit `too_large` is serde-only: tested separately.)
- [ ] Wire: round-trip each message; unknown `type` rejected; `hello` with extra `ppid` parses and the field is dropped; a 2 MiB + 1 line → `WireError::TooLarge` on read; `write_msg` refuses an oversize message.
- [ ] Worst-case sizing: a 200 000-unit `edit_document` call of each of `"\u{1}"` (6 B escaped), `"漢"` (3 B), `"😀"` (4 B per pair), `"\""` (2 B) → serialized < `LINE_MAX`. (`get_document` replies are bounded at 12 000 B per copy by construction — tested in Task 6/conformance.)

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
- [ ] `tools/list` → tool schemas semantically equal the schema files; annotations present.
- [ ] Each tool: success → `structuredContent` validates against its `outputSchema` (`jsonschema`) and the text item equals it; each `ErrorCode` → `isError: true`, text `"<code>: …"`, no `structuredContent`.
- [ ] Bad args → `invalid_arguments` / `too_large`, link not called. Unknown tool → JSON-RPC error.
- [ ] Output size, exact: `FakeLink` returns `get_document` values produced by the Task 6 window logic (fixtures generated by a Vitest snapshot) for adversarial documents — high-entropy ASCII, code dense with `"` and `\\`, CJK, rare BMP (U+A000…), astral (U+1D400…), emoji, C0 controls; for each, the serialized `CallToolResult` text item and the serialized `structuredContent` are each ≤ 12 000 bytes (`serde_json::to_vec(..).len()`), with `mainText` at its 2 000-unit cap.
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
- [ ] Each `Call` is handled in its own task with a `CancellationToken` (cancelled by `Cancel{id}` or connection close): `handler.admit(conn, tool, args, token)` (may wait on the consent queue) → push to the app-wide FIFO `mpsc` → single worker runs `handler.run` → write `Result`. Every path writes exactly one `Result` unless the call was cancelled.
- [ ] `Cancel` / disconnect: a call waiting for consent is withdrawn by the consent queue (Task 5); a job still in the FIFO is skipped by the worker; a running job finishes (deadline covers it), reply dropped.
- [ ] Re-validate args with Task 2 (`Validate`).
- [ ] Any setup failure (dir check, lock held, path too long, bind) → log to stderr, MCP disabled, app runs normally.

Tests (base dir under `/tmp` — short `sun_path`):
- [ ] `prepare_dir`: fresh → 0700; pre-existing 0755 → tightened to 0700; symlink at `mcp` → error; (owner mismatch can't be produced unprivileged: covered by review).
- [ ] Second `bind` → `LockHeld`; after dropping the first, a stale `shrike.sock` is replaced; socket mode 0600; overlong path → `PathTooLong`.
- [ ] Wrong proto → `protocol_mismatch` then EOF.
- [ ] `peer_cred()` on a test connection reports this process's uid and pid.
- [ ] FIFO: two connections' calls run in admission order, never concurrently; an `admit` blocked on a fake consent doesn't delay another (approved) connection's `get_document`/`edit_document`.
- [ ] Cancel a queued job → `run` never called; disconnect → `handler.disconnected`.
- [ ] An erroring `run` (returns `Err(internal)`) still yields exactly one `Result` with `internal`. (No panic test: panics aren't caught — the `deny` lints in `mcp/` are the guard; `cargo clippy -- -D warnings` must pass.)

### Task 5: Client identity and consent

**Files:** `src-tauri/src/mcp/identity.rs`, `src-tauri/src/mcp/consent.rs`.

Interfaces:

```rust
// identity.rs
pub enum Signer { Team { team_id: String, signing_id: String }, ApplePlatform { signing_id: String }, AdHoc { signing_id: String }, Unsigned }
pub struct ClientIdentity { pub exe: PathBuf, pub display: String, pub signer: Signer, pub via_shim: bool, pub launcher: bool }
    // launcher = client pid is 1 or signer is ApplePlatform (shells, env, xargs, Terminal…): "launched by <name> — identity not verified"
impl ClientIdentity { pub fn key(&self) -> String; }
    // "team:<team>:<signing-id>" | "unsigned:launcher:<exe>" (launcher) | "unsigned:<exe>" (ad-hoc / unsigned)
    // is_verified() == matches!(signer, Team{..}) && !launcher; unverified keys all start with unsigned:
pub fn exe_of(pid: i32) -> Option<PathBuf>;     // proc_pidpath, canonicalized
pub fn parent_of(pid: i32) -> Option<i32>;      // proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid
pub fn argv_of(pid: i32) -> Option<Vec<String>>; // sysctl KERN_PROCARGS2
pub fn signer_of(pid: i32) -> Signer;           // SecCodeCopyGuestWithAttributes(kSecGuestAttributePid) → SecCode;
    // 1. SecCodeCheckValidity(code, SecRequirementCreateWithString("anchor apple")) ok → ApplePlatform
    // 2. team = SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)[kSecCodeInfoTeamIdentifier]
    //    (MUST pass kSecCSSigningInformation: with default flags the Team ID is absent — verified on Claude Code 2.1.302); requirement
    //    `anchor apple generic and certificate leaf[subject.OU] = "<team>"` ok → Team
    // 3. kSecCodeInfoFlags & kSecCodeSignatureAdhoc (0x2) → AdHoc; 4. else Unsigned (incl. any API failure)
pub fn is_shim(pid: i32, own: &SelfInfo) -> bool; // argv[1] == "--mcp" && (signing id == own signing id when both signed, else exe file name == own file name) — never exact path equality
pub fn outer_app_bundle(exe: &Path) -> Option<String>; // outermost "*.app" component's name
pub fn identify(peer_pid: i32, own: &SelfInfo) -> Option<ClientIdentity>; // is_shim → parent (via_shim); else peer itself; no ancestor walk;
    // client pid 1 or ApplePlatform → launcher = true
pub fn display_name(exe: &Path, signer: &Signer) -> String; // outer .app name; else Team/Apple signing id; else file name
pub fn sanitize_claim(s: &str) -> String;       // ≤ 64 chars; strip C0/C1, U+200E/F, U+202A–202E, U+2066–2069, U+2028/2029
pub fn middle_truncate(path: &str, max: usize) -> String; // 120

// consent.rs
#[async_trait] pub trait Consent: Send + Sync {
    async fn approve_client(&self, who: &ClientIdentity, claims: &ClientInfo) -> bool;
    async fn approve_open(&self, who: &ClientIdentity, path: &Path) -> bool;
}
pub struct SheetConsent { app: AppHandle }  // NSAlert sheet on main window via objc2-app-kit, on the main thread (run_on_main_thread),
                                            // buttons [Deny|Cancel (Return + Escape), Allow|Open (no key equivalent)],
                                            // beginSheetModalForWindow completion → oneshot; if !NSApp.isActive → requestUserAttention(Critical); never activate;
                                            // withdraw → NSWindow.endSheet(alert.window) with a "withdrawn" response;
                                            // Allow/Open: setRefusesFirstResponder(true), setEnabled(false) for 1 s after show and
                                            // for 1 s after each NSWindowDidBecomeKeyNotification; initialFirstResponder = Deny/Cancel
pub struct ConsentQueue { /* FIFO of pending requests; one shown at a time */ }
impl ConsentQueue {
    /// Enqueue; resolves with the answer, or Withdrawn on token cancel / 60 s budget expiry.
    /// The decision is applied via `on_yes` only if the token is still live at click time (checked under the queue lock).
    pub async fn ask(&self, req: ConsentReq, token: CancellationToken, on_yes: impl FnOnce() + Send) -> Answer; // Yes | No | Withdrawn
}
pub enum ConnApproval { Unasked, Pending(Shared<…>), Allowed, DeniedUntil(Instant, Backoff) } // per-connection backoff 1 min → ×2 → 30 min
pub struct Approvals {
    per_conn: HashMap<ConnId, ConnApproval>,
    restart_window: HashMap<String, Instant>,    // per key: last Deny + 30 s; new connections of that key → not_approved until then
    unverified_denials: VecDeque<Instant>,       // Deny/expiry outcomes of "unsigned:*" keys; ≥ 3 in 5 min → cap (Team keys never)
    path_backoff: HashMap<(ConnId, PathBuf), Backoff>, // after Cancel/expiry of a path sheet
    path_declines: HashMap<ConnId, VecDeque<Instant>>, // Cancel/expiry outcomes only; ≥ 5 in 10 min → further path sheets refused
}
// Same-key connections are NOT limited: each queues its own sheet in the ConsentQueue (FIFO).
pub async fn ensure_approved(conn: &ConnState, approvals: &Mutex<Approvals>, queue: &ConsentQueue, clock: &dyn Clock, token: CancellationToken) -> Result<(), ToolError>;
    // DeniedUntil(t) and now ≥ t → Unasked (re-prompt on the same connection)
```

- [ ] Alert texts exactly as in the spec: display name, full exe path (middle-truncated), signer, quoted sanitized `clientInfo`, grant-scope sentence.
- [ ] Identity unavailable (pid gone) → display "unknown process", key `unsigned:?` (backoff and global limit still apply).
- [ ] `not_approved` message texts exactly as the spec: per-connection retry time and the 30 s restart-window time; never "restart the MCP server" while the restart window would still refuse it.

Tests (`FakeConsent` counting calls, controllable answers):
- [ ] First call prompts once; later calls on that connection don't; a new connection prompts again.
- [ ] Deny → calls on that connection `not_approved` with retry time, handler not run; **after the connection's backoff the next call on it prompts again**; second Deny on it doubles; cap 30 min; a new connection with the same key within 30 s of the Deny → `not_approved` (restart-window text), no prompt; at 31 s → prompt (fake clock).
- [ ] **Four connections with the same Team key** (`team:Q6L2SF6YDW:com.anthropic.claude-code`) make their first call together → four sheets, shown one after another; none gets `not_approved` while another is pending.
- [ ] Unverified cap: three `unsigned:` keys each Denied within 5 min → a fourth `unsigned:` key (incl. a `unsigned:launcher:` key) gets `not_approved` ("Too many denied approval requests from unverified programs; retry after …"), no sheet; **a Team key at the same moment still gets a sheet**; Allowed sheets never count.
- [ ] Path sheets: Cancel → same (connection, path) within 1 min → `user_cancelled` with retry time, no sheet; after backoff → sheet; **eight different paths each approved (Open) on one connection → eight sheets, none refused**; five Cancels within 10 min → the 6th path sheet on that connection is refused (`user_cancelled`); a different connection is unaffected.
- [ ] Two concurrent first calls on one connection → one prompt.
- [ ] Consent queue: B's sheet unanswered → A's path request waits; A cancelled → A's request removed (queued) or its sheet withdrawn (shown), `on_yes` never runs, no grant; 60 s budget expiry → Withdrawn → approval `not_approved` (no backoff) / path `user_cancelled`; a click racing a cancel never records a grant.
- [ ] `identify`: spawn a child of the test binary with argv `[_, "--mcp"]` connecting to a test socket → `via_shim = true`, client = the test process; same child copied to another directory → still `via_shim` (no path equality); child without `--mcp` → `via_shim = false`; a `hello` claiming another client changes only the quoted claim.
- [ ] Launchers: shim started via `/bin/sh -c '<test-bin> --mcp; true'` (the trailing `; true` keeps sh from exec-ing, so sh stays the parent) → `launcher = true`, key `unsigned:launcher:/bin/sh`, display "launched by sh — identity not verified", counted by the unverified cap; orphaned shim (double fork, parent exits, ppid 1) → `launcher = true`.
- [ ] Kernel-buffer parsers (`argv_of` on a truncated/garbage `KERN_PROCARGS2` buffer, `proc_pidpath` with 0 length) return `None`, never panic — fuzz-style unit test over random byte buffers. (Moved here from Task 4: these functions live in `identity.rs`.)
- [ ] `signer_of` on real binaries (values verified with `codesign` and a SecStaticCode probe on 2026-10-18): spawned `/bin/sleep` → `ApplePlatform { com.apple.sleep }` (as a client: launcher, key `unsigned:launcher:/bin/sleep`); spawned `/opt/homebrew/bin/node -e 'setTimeout(()=>{},2000)'` when present → `AdHoc` (flags 0x2, fails `anchor apple generic`), key `unsigned:…`, display "node"; the test binary (linker ad-hoc signed on arm64) → `AdHoc`; Claude Code's `~/.local/share/claude/versions/<v>` when present → `Team { Q6L2SF6YDW, com.anthropic.claude-code }`, display `com.anthropic.claude-code` (this case fails if `kSecCSSigningInformation` is omitted). Tests skip (not fail) when a binary isn't installed.
- [ ] `sanitize_claim`: 10 kB name → 64 chars; `"a\n\u202Eb"` → `"ab"`; `middle_truncate` keeps head and tail.
- [ ] `outer_app_bundle("/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/x")` → `"Cursor.app"`.
- Manual (Task 9): Return and Escape while typing in Terminal don't approve; sheet appears without stealing focus; Dock bounces.

### Task 6: Webview side — edit resolution, request handler, controller hooks

**Files:** `src/agentEdits.ts`, `src/agentEdits.test.ts`, `src/agentMarks.ts`, `src/agentMarks.test.ts`, `src/editor.ts`, `src/mcp.ts`, `src/mcp.test.ts`, `src/controller.ts`, `src/controller.test.ts`, `src/styles.css`, `src-tauri/src/mcp/frontend.rs`.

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
export function jsonBytes(code: number): number;   // exact serde_json bytes for one UTF-16 unit: ASCII 1; " \\ \b \f \n \r \t 2; other C0 6;
                                                   // U+0080–07FF 2; other BMP 3; each surrogate unit of a pair 2 (pair = 4); lone surrogate 3 (sent as U+FFFD)
export function readWindow(doc: Text, from: number, maxLength: number, byteBudget: number): { from: number; to: number; text: string } | EditError;
  // stops at maxLength, length or Σ jsonBytes > byteBudget; surrogate-safe; always ≥ 1 whole char when from < length
  // byteBudget = GET_RESULT_MAX_BYTES − serialized size of the result without `text` (metadata, selection, mainText)

// agentMarks.ts
type MarkRange = { from: number; to: number; kind: "text" | "del" };
type Mark = { id: number; ranges: MarkRange[] };
export const addAgentMarks: StateEffectType<Mark>;        // StateEffect.define({ map }) — history maps stored effects
export const setAgentMarks: StateEffectType<Mark>;        // replace an id's ranges; ranges [] removes the id
export const retireAgentMarks: StateEffectType<number>;   // no inverse; after a successful save: clear all, retiredBelow = max id issued
export const clearAgentMarks: StateEffectType<null>;      // no inverse; when the doc becomes clean other than by saving: clear, retire nothing
// field value = { marks: Mark[]; retiredBelow: number } — add/set for id ≤ retiredBelow ignored
export const agentMarks: StateField<Mark[]>;              // mapping: "text" from assoc +1 / to assoc −1, dropped when empty;
                                                          // "del" point assoc −1, kept; ids with no ranges removed; provides decorations
export const agentMarksHistory: Extension;                // invertedEffects.of(tr => …):
  // add/set{id} → set{id, startState ranges} or set{id, []}; any other change touching a mark (tr.changes.touchesRange
  // over its startState ranges) → set{id, exact startState ranges}
// Probe this design was checked with: /tmp/issue-5/evidence/agent-marks-probe3.mjs (all checks pass; copy its cases into agentMarks.test.ts)
export function hasAgentMarks(state: EditorState): boolean;
export function nextAgentChange(view: EditorView): boolean; export function previousAgentChange(view: EditorView): boolean;

// controller.ts additions
isBusy(): boolean;                         // shipped in #8: an exclusive() action is running or queued (closing is checked separately, first)
/** Agent open, fully synchronous (no await): Rust already read the file. Never calls askSaveChanges or showError. */
openForAgent(path: string, text: string, deadlineMs: number, now?: () => number):
  "opened" | "already_open" | "busy" | "dirty" | "closing";
  // spec open_file step 2: closing → same path → already_open → isBusy() → busy → dirty → dirty → deadline → busy → load(decode(text)).
  // File errors (open_failed / not_allowed / too_large) never reach the webview: Task 7 returns them from Rust.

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
    // !ready → busy; deadline = now + 5 s; emit_to("main", "mcp-request", {reqId, op, args, deadlineMs});
    // wait until deadline + 1 s → get: busy, edit/open: outcome_unknown
}
#[tauri::command] pub fn mcp_reply(state: State<Arc<Frontend>>, req_id: u64, reply: Value);
#[tauri::command] pub fn mcp_ready(state: State<Arc<Frontend>>);   // called by main.ts only after installMcp resolved
```

- [ ] Every op checks `closing` first (→ `closing`), then busy conditions.
- [ ] `get_document`: `documentId`+`revision` given → id ≠ open → `wrong_document`, revision ≠ current → `stale_revision`; `mainText` first (≤ 2 000 units), then `readWindow` with the spec defaults and the byte budget left under `GET_RESULT_MAX_BYTES` (12 000) after serializing everything else; `selection.ranges` = main range first, then others in document order, ≤ 100, + `rangeCount`; `mainText` first 2 000 units (surrogate-safe) + `mainTextTruncated`; `dirty` from `controller.isDirty()`; `path` = `controller.path`.
- [ ] `edit_document`: if `view.composing`, wait for `compositionend` up to min(1 s, deadline). Then one synchronous block: `closing` → `closing`; `controller.isBusy()` → `busy`; `documentId`/`revision` vs `getIdentity(view.state)` → `wrong_document`/`stale_revision`; `resolveEdits` on normalized input; **then** `now() > deadlineMs` → `busy` (deadline checked after resolution, immediately before dispatch); `applyChanges(target, documentId, revision, changes, effects)` (re-checks closing/busy/id/revision/ranges itself; `userEvent` is fixed `"input.mcp"`).
- [ ] `open_file`: `controller.openForAgent(path, text, deadlineMs)` → `opened` / `already_open` → `getIdentity(view.state)` + `length` + `alreadyOpen`; `closing` / `busy` / `dirty` → that error.
- [ ] Agent marks: install `agentMarks` + `agentMarksHistory` in `createEditorState` (after `history()`); `mcp.ts` passes `effects: [addAgentMarks({id: ++n, ranges})]` to `applyChanges` — the **same** transaction as the changes (`ranges` = `insertedRanges(changes)` with kind `"text"`, or a `"del"` point for a pure deletion); controller dispatches `retireAgentMarks(maxId)` after a successful `writeTo` and `clearAgentMarks` when `isDirty()` turns false otherwise; `controller.title()` appends ` — edited by agent` while `hasAgentMarks`; CSS `.cm-agent-edit` (background tint, both themes) and the `⌫` widget.

Tests (Vitest, fake host as in `controller.test.ts`):
- [ ] `resolveEdits`: unique match; 0 matches; 2 disjoint matches; `"aa"` in `"aaa"` → `ambiguous_match` (count 2); overlap vs touching; equal insertion points keep order; range beyond length; offset inside a surrogate pair; `\r\n` in `oldText`/`newText` normalized; emoji before the edit point.
- [ ] `readWindow`: default 16 000; `maxLength` 32 000 honoured (32 001 and 1 rejected earlier by validation); `hasMore`; window end never splits a surrogate pair; `"a😀b"` with `from: 1, maxLength: 2` → text `"😀"`, `to: 3`; `from: 0, maxLength: 2` → `"a"`, `to: 1` (progress); `from > length` → `out_of_range`.
- [ ] Output bound: for 40 000 × `"日"`, emoji-only, `"\u0001"`-only, high-entropy ASCII, `"`/`\\`-dense code, rare BMP and astral text — `JSON.stringify` of the full result is ≤ 12 000 bytes (`new TextEncoder().encode(..).length`; same escaping as serde_json for these inputs, cross-checked in Task 3), `hasMore` set, `to > from`; `jsonBytes` equals the real encoded size per character; English prose window ≈ 11 500 units; budget smaller than one char → still one whole char. These results are written as fixtures for Task 3's Rust check.
- [ ] Paging: page 1 at (A, rev 5), typing → rev 6, page 2 with `documentId: A, revision: 5` → `stale_revision`; page 1 at (A, rev 0), New → (B, rev 0), page 2 with `documentId: A, revision: 0` → `wrong_document`.
- [ ] Selection: 150 cursors with main = 149 → `ranges[0]` is that range, `ranges.length == 100`, `rangeCount == 150`.
- [ ] Every rejection leaves `doc` and `revision` unchanged.
- [ ] Deadline: request with `deadlineMs` in the past → `busy`, no mutation (fake clock); IME wait that crosses the deadline → `busy`; **slow resolution** (fake clock advanced inside `resolveEdits`) past the deadline → `busy`, no mutation; `open_file` request past its deadline → `busy`, old document kept.
- [ ] `handleRequest` with a throwing bridge → `internal` reply, still exactly one `mcp_reply`.
- [ ] One undo step: typing, agent edit, typing → ⌘Z thrice restores each step; agent edit never merged with adjacent typing.
- [ ] Dirty after edit on a clean document; undo back → clean.
- [ ] CRLF + BOM file: agent edit, save → file keeps CRLF + BOM, edit at the right line.
- [ ] Stale after typing and after Reload (same id); `wrong_document` after New and Open.
- [ ] `busy` while `controller.save()` awaits a slow `writeFile`; `closing` after `closeAndQuit` for all three ops (never `busy`).
- [ ] `openForAgent` (synchronous): clean + idle → opened (no `askSaveChanges`, no `showError`); same path (even dirty) → already_open, nothing reloaded; dirty other path → dirty, `askSaveChanges` never called; **Save As dialog pending (`pickSavePath` deferred) → busy**, nothing loaded, and after the Save As completes onto that very path the next `openForAgent` with the old text returns already_open (never loads the stale text); Open dialog / save in flight → busy; quit approved → closing.
- [ ] Agent marks (cases from `agent-marks-probe3.mjs`, incl. save-retire: agent `ABC` + adjacent human `d` → save → undo `d` → no mark; clean-clear: clean doc + agent `bar` → undo → clean → redo → `bar` marked; real `history()` + `undo`/`redo` commands): agent inserts `ABC` → human deletes it → no mark → undo → `ABC` marked (a highlight, not `⌫`) → undo agent → none → redo → `ABC` marked → redo human delete → none → undo → `ABC` marked; human overwrites `B` inside it → `AxC` stays marked → undo → exactly `ABC` marked; mark id added via `applyChanges(effects)` shares the edit's undo step (one ⌘Z removes text and mark); human prefix then agent replace `old→new` (doc stays dirty) → ⌘Z → no mark on restored `old`, title marker gone → ⌘⇧Z → `new` marked again, title marker back; agent insert → unrelated human edit before it → mark follows the text → undo human → undo agent → mark gone → redo → mark back; pure deletion → `⌫` widget, survives an unrelated human delete and its undo at that position, removed by undo of the deletion, back on redo; save → all cleared, title marker gone; undo to clean → cleared; next/previous select marks in order and wrap; no marks → empty field, no title change.

### Task 6a: Canonical document paths (only if #6 didn't deliver them)

**Files:** `src-tauri/src/files.rs`, `src/controller.ts`, `src/main.ts`.

- [ ] `write_file` returns `realpath` of the written path (`String`); the controller sets `path` from it after a successful write. Open dialog results go through a `canonicalize` command before `openPath`.
- Tests: Rust — writing through `notes.md → real.md` returns `.../real.md`; Save As to a new file returns the canonical path (parent symlinks resolved, e.g. `/tmp` → `/private/tmp`). TS — after Save As the controller's `path` is the returned canonical path; `openForAgent` with the target's canonical path afterwards → `already_open`.

### Task 7: `open_file` policy and grants

**Files:** `src-tauri/src/mcp/open.rs`.

```rust
pub struct CheckedFile { pub canonical: PathBuf, fd: OwnedFd, len: u64 }
pub fn check_and_open(raw: &str) -> Result<CheckedFile, ToolError>;
    // !absolute → invalid_arguments; realpath err → open_failed; ext(canonical) ∉ {md,markdown,mdown,txt} (case-insensitive) → not_allowed;
    // open(canonical, O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC): ELOOP → not_allowed, other err → open_failed;
    // fcntl(F_GETPATH) != canonical → not_allowed; fstat: !S_ISREG → not_allowed; st_size > FILE_MAX → too_large
pub async fn read_checked(f: CheckedFile) -> Result<(PathBuf, String), ToolError>;
    // spawn_blocking: read from f.fd (never by path) at most FILE_MAX + 1 bytes → more: too_large; !utf8 / io: open_failed;
    // tokio::time::timeout(FILE_READ_TIMEOUT) → open_failed ("read timed out")
pub async fn admit_open(conn: &ConnState, args: OpenFileArgs, queue: &ConsentQueue, grants: &Grants, token: CancellationToken) -> Result<Admitted, ToolError>;
    // check_and_open → grants.check(canonical) → else queue.ask(path sheet showing canonical, token, on_yes = grants.add(.., Source::Mcp))
    // → read_checked → Admitted::Open { path: canonical, text }. Withdrawn / No → user_cancelled. All before the FIFO.
```

- [ ] Runs in `Handler::admit` (outside the FIFO; the read never touches the controller queue); the FIFO job calls `Frontend::request(Op::OpenFile, {path: canonical, text})` (one Tauri event, ≤ 16 MiB).

Tests:
- [ ] Relative → `invalid_arguments`; missing → `open_failed`, no prompt; `.sh` → `not_allowed`; `.MD` ok; a FIFO named `x.md` (`mkfifo`) → `not_allowed`, no prompt, open doesn't block (`O_NONBLOCK`); a directory `d.md` → `not_allowed`; a sparse 17 MiB `big.txt` → `too_large`, no prompt; a file that grows past the cap after `check_and_open` → `read_checked` → `too_large`; invalid UTF-8 → `open_failed`.
- [ ] **Swap (F1):** `notes.md` checked and opened, then (while the fake path sheet is pending) replaced by `ln -sf secret notes.md` → user approves → the content read is the original `notes.md`, never `secret`; a symlink swapped in between `realpath` and `open` (test hook) → `ELOOP` → `not_allowed`; a parent directory swapped for a symlink between `realpath` and `open` (test hook) → `F_GETPATH` mismatch → `not_allowed`.
- [ ] `x.md → secret` (symlink to a non-md file) → `not_allowed`, no prompt, no grant. `link.md → real.md` → prompt and grant show/use `real.md`'s canonical path.
- [ ] Ungranted + Cancel → `user_cancelled`, no grant, frontend not called; + Open → grant recorded with `Source::Mcp`, job carries the canonical path; token cancelled while the sheet is shown → sheet withdrawn, no grant, frontend not called.
- [ ] Already granted (canonical) → no prompt.

### Task 8: Wire into the app

**Files:** `src-tauri/src/lib.rs`, `src/main.ts`.

- [ ] `lib.rs` `setup`: `prepare_dir` + `bind` (sync), manage `Arc<Frontend>`, `Approvals`, `SheetConsent`; `spawn` the endpoint on `tauri::async_runtime` with a `Handler` (`admit`: `ensure_approved` → per-tool admission (`open.rs` for `open_file`); `run`: `Frontend::request`). Register `mcp_reply`, `mcp_ready`.
- [ ] `main.ts` boot: `await installMcp(...)` then `invoke("mcp_ready")`, before `reveal()`; if `installMcp` throws, log and don't call `mcp_ready` (MCP stays `busy`; the editor still works).
- [ ] Capabilities: app commands need no new permission; confirm `mcp_reply`/`mcp_ready` work under `capabilities/default.json`.
- [ ] `menu.rs`: Edit → "Next Agent Change" (`CmdOrCtrl+Alt+]`) and "Previous Agent Change" (`CmdOrCtrl+Alt+[`) emitting `menu` ids `next_agent_change` / `prev_agent_change`; `main.ts` maps them to `nextAgentChange`/`previousAgentChange`.
- [ ] Manual smoke: `claude mcp add shrike -- <bundle binary> --mcp`; get → edit (marked, title marker) → ⌘Z.

### Task 9: README, staged guarantees, manual matrix

**Files:** `README.md`.

- [ ] Confirm the bundled binary name (`ls Shrike.app/Contents/MacOS`) and replace `<binary>` in the spec's setup lines (spec edit, same PR).
- [ ] "MCP" section: setup for Claude Code, Cursor (incl. project-server approval), Claude Desktop; the approval sheet (Deny is default; after a Deny, that session is re-asked once its backoff in the error message has passed, and a restarted session of the same client is asked again 30 s after the Deny; restarting Shrike clears all of it; sessions that spawn the shim via a shell show as "identity not verified"; approved clients can also open files already opened this session); agent-edit marks, title marker and ⌥⌘]/⌥⌘[; marks aren't restored by crash recovery; no save tool; app must be running; paging behaviour.
- [ ] Known limitations / staged gate, per issue:
  - #7 / #11 already merged → run its agent-edit case now (edit via `edit_document`, then Dock → Quit with unsaved changes / `kill -9` and relaunch → recovery offers the agent's text) and leave that line out of the README if it passes.
  - Not merged → README keeps "agent edits, like typed text, are lost on Dock/AppleScript quit" / "…on crash"; the PR description asks for the agent-edit case to be added to that issue's acceptance, and that issue's PR drops the line.
- [ ] Manual matrix (record versions actually tested; read the negotiated version from each client's MCP log):

  | Client | Version | Negotiated | App not running | Deny, re-prompt after backoff | Return/Escape elsewhere don't approve | Full Keyboard Access on: Tab+Space / immediate click on a fresh sheet don't approve | Get + edit + ⌘Z, ⌘⇧Z re-marks | Off-screen edit: title marker, ⌥⌘] finds it, ⌘S clears | 40 000-char Japanese file: no truncation warning, paging works | Stale after typing | open_file dirty → `dirty` | symlinked .md → `not_allowed` | Cancel during path sheet → sheet gone, no grant |
  |---|---|---|---|---|---|---|---|---|---|---|---|---|---|
  | Claude Code | | 2025-11-25 | | | | | | | | | | | |
  | Cursor | | 2025-11-25 | | | | | | | | | | | |
  | Claude Desktop | | | | | | | | | | | | | |

- [ ] Also per client: whether it spawns the shim directly (sheet names the client) or via a shell ("launched by … — identity not verified"); two sessions of one client started together each get a sheet; restarted session after a Deny is asked again after 30 s.
- [ ] If a client negotiates something other than `2025-11-25` (e.g. Claude Desktop's discover path behaves differently from Claude Code's), stop and update the spec first.

### Task 10: Final verification

- [ ] `npm test`, `npm run build`, `(cd src-tauri && cargo test && cargo clippy -- -D warnings)`.
- [ ] Release build launch-to-editable time unchanged within noise (`SHRIKE_TIMING=1`); typing in `benchmark/corpus/large.md` unchanged.
- [ ] Shim cold start (`time shrike --mcp < initialize.json`) recorded in README.
