# Shrike MCP server — design

Status: draft for review · 2026-10-18 · issue #5 · implemented by #9

## Goal

Local agents (Claude Code, Claude Desktop, Cursor) read and edit the document open in the running
Shrike window, and open files in it. Edits are safe if the user typed meanwhile, are one undo step,
and the user stays in control of disk writes. No network access.

Depends on: #6 (grant table), #8 (document id, revisions, safe edits), #10 (external-change
check), #11 (autosave/recovery). Interacts with #7 (quit guard).

## Supported clients and protocol (verified 2026-10-18)

| Client | Version tested | Local transport | Negotiates | Evidence |
|---|---|---|---|---|
| Claude Code | 2.1.302 | stdio (`claude mcp add`) | `2025-11-25` via `initialize` after a `server/discover` probe at `2026-07-28` fails | Live probe (below) |
| Claude Desktop (macOS) | 1.34493.1 | stdio (`claude_desktop_config.json`) | `2025-11-25` (bundled TS SDK `LATEST_PROTOCOL_VERSION`; supported list `2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07`) | Static: `Claude.app/Contents/Resources/app.asar` |
| Cursor | 3.22.12 | stdio (`~/.cursor/mcp.json`) | `2025-11-25` (bundled `@modelcontextprotocol/sdk` 1.25.1, `LATEST_PROTOCOL_VERSION = "2025-11-25"`) | Static: `Cursor.app/.../node_modules/@modelcontextprotocol/sdk`; Cursor staff, forum 2026-09-21 [3] |

Live probe: a stdio server that logs every line and answers unknown methods with `-32601`, run
via `claude -p --mcp-config probe.json --strict-mcp-config`. Claude Code 2.1.302 sent:

1. `server/discover` with `_meta["io.modelcontextprotocol/protocolVersion"] = "2026-07-28"`
2. on `-32601`: `initialize` with `protocolVersion: "2025-11-25"`, capabilities
   `roots.listChanged`, `elicitation.form`, `elicitation.url`
3. `notifications/initialized`, `tools/list`, `tools/call` (a real call succeeded on the wire)

Claude Desktop and Cursor were not probed live (would mean editing the user's client configs and
driving the GUI apps); #9's manual matrix covers them.

**Decisions**

- **Protocol: pin `2025-11-25`** (initialize handshake). The only revision all three clients
  speak; `2026-07-28` [1] is spoken only by Claude Code, which falls back.
- **`server/discover` → JSON-RPC `-32601`.** That is the exact reply verified to make Claude Code
  fall back cleanly; advertising `2026-07-28` would put us on a second, unverified code path.
- **Accepted `initialize` versions: `2025-11-25` and `2025-06-18`** (echoed per spec
  negotiation); only `2025-11-25` is tested. Older requests get `2025-11-25` back (spec: server
  answers with a version it supports; the client disconnects if it can't use it). Rationale:
  `structuredContent`/`outputSchema` start at `2025-06-18`; no supported client needs older.
- **SDK: `rmcp` 3.5.1** (official Rust SDK, latest stable on crates.io, 2026-10-05 [4]), features
  `server`, `macros`, `schemars`, `transport-io`. `ServerHandler::supported_protocol_versions`
  returns `[V_2025_06_18, V_2025_11_25]` and `discover` is overridden to return
  method-not-found [5]. Rust keeps all protocol code next to the existing backend; rmcp exposes
  the version ceiling we need.
- **Revisit** when Claude Desktop and Cursor negotiate `2026-07-28`; the tool layer below is
  revision-independent (no session state is used), so the move is transport-level only.

## Transport

- **stdio only.** All three clients run local servers over stdio; Claude Desktop's config file
  only launches stdio servers. HTTP would add a token, DNS-rebinding and `Origin` surface for no
  client that needs it.
- **No Streamable HTTP in v1.** If ever added (separate issue): bind `127.0.0.1` only, bearer token
  from a 0600 file, reject a present-but-invalid `Origin` with 403 and a non-loopback `Host` with
  403, per the 2025-11-25 transport security rules [2].
- **In-app endpoint:** a Unix domain socket, reachable only through the stdio shim (below). It is
  not an MCP endpoint and not documented for clients.
- stdio rules [2]: newline-delimited JSON on stdout, nothing else on stdout; logs to stderr only.

## Process model

```
MCP client ──spawn──▶ shrike --mcp  (stdio shim; rmcp server)
                          │  one Unix-socket connection, bridge protocol v1
                          ▼
              Shrike.app (running instance)
              Rust: socket listener → approval → grants (#6) → dispatcher
                          │  Tauri event "mcp-request" / command mcp_reply
                          ▼
              webview: bridge (#8) + DocumentController
```

- **Shim = the app binary with `--mcp`.** `main.rs` branches before `shrike_lib::run()`, so no
  Tauri/WebKit init. One binary means one bundle, one version, shared tool types. (`--mcp` starts
  with `-`, so today's initial-file argument scan already ignores it.)
- **The shim is the MCP server.** It answers `initialize`, `tools/list` and argument validation
  itself and forwards each `tools/call` to the app. Rationale: the client connection survives the
  app starting, quitting or restarting; MCP session state never crosses the socket.
- **Socket:** `~/Library/Application Support/dev.shrike.app/mcp.sock`; directory 0700, socket
  0600. On accept the app checks the peer uid (`getpeereid`) equals its own; mismatch → close.
  Path length checked against `sun_path` (104 bytes); too long → MCP disabled, logged.
- **Single instance:** the app takes `flock(LOCK_EX|LOCK_NB)` on `mcp.lock` in the same directory.
  The holder unlinks any stale `mcp.sock`, binds and listens. A second instance (e.g. `tauri dev`
  next to an installed app) does not serve MCP and logs why. Rationale: the lock is released by
  the kernel on crash, so stale sockets never block the next launch.
- **Connection:** the shim connects lazily on the first `tools/call` and keeps the connection;
  on EOF/error it reconnects on the next call. One shim = one connection = one approval (below).
- **App not running:** the shim stays up; `initialize` and `tools/list` still work. Each
  `tools/call` tries to connect once; failure → tool error `not_running`
  ("Shrike isn't running. Open Shrike and retry."). **No auto-launch:** clients spawn servers at
  their own startup and on reconnects; opening an editor as a side effect is surprising.
- **App quits mid-call:** pending calls fail with `not_running`; the next call reconnects.
- **App starting:** calls before the frontend's `mark_ready` → `busy` (retryable).
- **No keystroke-path work:** the app does nothing per keystroke for MCP; the webview's revision
  counter (#8) is only read when a request arrives.

### Bridge protocol v1 (shim ↔ app)

Newline-delimited JSON over the socket. Private, versioned; both ends ship in the same binary.

```
shim → app  {"type":"hello","proto":1,"version":"0.0.1","client":{"name","title","version"},"ppid":123}
app  → shim {"type":"welcome","proto":1,"version":"0.0.1"}
            | {"type":"error","code":"protocol_mismatch","message":"…"}   (then close)
shim → app  {"type":"call","id":7,"tool":"edit_document","args":{…}}
app  → shim {"type":"result","id":7,"ok":true,"value":{…}}
            | {"type":"result","id":7,"ok":false,"error":{"code":"stale_revision","message":"…","retryable":true}}
shim → app  {"type":"cancel","id":7}
```

- `client` is the MCP `clientInfo` from `initialize`; `ppid` is the shim's parent pid.
- `proto` mismatch (old shim still running after an app update) → tool error
  `protocol_mismatch` ("Restart the MCP server in your client.").
- The app re-validates `args` against the same Rust types: any same-user process can connect.
- Requests are processed one at a time, app-wide, FIFO. Rationale: the webview is
  single-threaded anyway; FIFO makes concurrent agents deterministic.
- `cancel`: a call not yet dispatched is dropped; a call already waiting on a user dialog is not
  interrupted (native dialogs can't be dismissed safely) — its outcome still applies, the reply is
  discarded.

## Permissions

- **Per-client approval, per connection.** The first `tools/call` on a connection shows a native
  app-modal alert from Rust (the app is activated so the alert is visible):
  “**Claude Code 2.1.302** (started by `/path/of/parent`) wants to read and edit documents in
  Shrike.” — **Allow** / **Deny**. Allow lasts until that shim disconnects; Deny makes every call
  on that connection return `not_approved`. Nothing is persisted in v1.
  - Rationale: per-connection means a new agent session asks again; nothing to revoke or store.
  - `clientInfo` is self-reported, so the alert also shows the parent process path
    (`proc_pidpath(ppid)`). Same-user processes are not a security boundary on macOS; the
    approval is consent, not authentication.
  - Approval is shown and recorded in Rust; the webview has no API to approve.
  - Concurrent calls on one connection wait for the same decision; one alert at a time app-wide.
- **Client-side consent** (clients asking the user before each tool call) is the client's own
  business and complements this.
- **File-access grants (#6).** `open_file` on a path without a grant shows a second native alert:
  “**Claude Code** wants to open `/abs/path.md` in Shrike.” — **Open** / **Cancel**. Open records
  an MCP grant (read + write, exact canonical path, app-session lifetime) in the #6 table, then
  opens. Already-granted paths (dialogs, CLI/Finder, earlier MCP grant) open without this alert.
  Rationale: Claude Desktop has no file access of its own; without per-path consent Shrike would be
  a file-reading proxy.
  - Only extensions the Open dialog accepts: `md`, `markdown`, `mdown`, `txt` (else `not_allowed`).
  - `path` must be absolute (the app doesn't know the client's cwd); it is canonicalized before
    the grant check; the grant is on the canonical path.
- **No tool writes to disk.** There is no `save` tool in v1; agent edits stay in the buffer until
  the user saves. Rationale: disk writes stay a user action, and #10/#11 need no MCP cases.

## Document model

- Shrike is single-window, single-document: there is always exactly one document, possibly
  Untitled (`path: null`). Tools always address that document.
- **Identity (#8):** `documentId` = random UUID (`crypto.randomUUID()`) minted on New, Open and
  Reload (#10); recovery (#11) keeps the snapshot's id. `revision` = integer bumped on every text
  change (human or agent); it never goes backwards for an id (#11 high-water rule).
- **Offsets (#8):** UTF-16 code units into the in-memory `\n`-only, BOM-free text (what
  `doc.ts` decodes) — never on-disk bytes or code points. An offset inside a surrogate pair is
  `out_of_range`.
- Agent text is normalized on input: `\r\n` and `\r` → `\n` (the file's EOL/BOM is re-applied on
  save by `encode`). `oldText` is normalized the same way before matching.

## Tools

All tools: errors are `CallToolResult` with `isError: true` and one text item
`"<code>: <message>"` (no `structuredContent`, so clients never validate an error against
`outputSchema`). Success returns `structuredContent` matching `outputSchema` plus the same JSON
as a text item (spec SHOULD for backwards compatibility). Input-schema violations are tool errors
`invalid_arguments` (2025-11-25 behavior: lets the model self-correct); unknown tool → JSON-RPC
`-32602`.

Server `instructions` (sent in `initialize`): “Shrike edits one open markdown document. Call
get_document first; pass its documentId and revision to edit_document. Prefer oldText/newText
edits. On stale_revision, call get_document again. Edits are not saved to disk — the user saves.
While a file is open in Shrike, edit it through these tools, not by writing the file.”

### `get_document`

Read the open document and the user's selection. Annotations: `readOnlyHint: true`.

```json
{
  "type": "object",
  "properties": {
    "from": { "type": "integer", "minimum": 0, "description": "UTF-16 offset; default 0" },
    "to":   { "type": "integer", "minimum": 0, "description": "UTF-16 offset; default end" }
  },
  "additionalProperties": false
}
```

Output:

```json
{
  "type": "object",
  "required": ["documentId", "revision", "path", "dirty", "length", "from", "to", "text", "selection"],
  "properties": {
    "documentId": { "type": "string" },
    "revision":   { "type": "integer" },
    "path":       { "type": ["string", "null"], "description": "null = Untitled" },
    "dirty":      { "type": "boolean" },
    "length":     { "type": "integer", "description": "whole document, UTF-16" },
    "from":       { "type": "integer" },
    "to":         { "type": "integer" },
    "text":       { "type": "string", "description": "text in [from, to)" },
    "selection": {
      "type": "object",
      "required": ["main", "ranges", "mainText"],
      "properties": {
        "main":   { "type": "integer", "description": "index into ranges" },
        "ranges": { "type": "array", "items": {
          "type": "object", "required": ["anchor", "head"],
          "properties": { "anchor": { "type": "integer" }, "head": { "type": "integer" } } } },
        "mainText": { "type": "string", "description": "text of the main range" }
      }
    }
  }
}
```

Errors: `out_of_range` (`from > to`, `to > length`, or inside a surrogate pair), `busy`.

### `edit_document`

Apply edits to the open document. Annotations: `readOnlyHint: false`, `destructiveHint: false`
(one ⌘Z reverts it; nothing is written to disk), `idempotentHint: false`, `openWorldHint: false`.

```json
{
  "type": "object",
  "required": ["documentId", "revision", "edits"],
  "properties": {
    "documentId": { "type": "string" },
    "revision":   { "type": "integer", "description": "revision the edits were computed against" },
    "edits": {
      "type": "array", "minItems": 1, "maxItems": 100,
      "items": { "oneOf": [
        { "type": "object", "required": ["oldText", "newText"], "additionalProperties": false,
          "properties": {
            "oldText": { "type": "string", "minLength": 1, "description": "must occur exactly once" },
            "newText": { "type": "string" } } },
        { "type": "object", "required": ["from", "to", "insert"], "additionalProperties": false,
          "properties": {
            "from":   { "type": "integer", "minimum": 0 },
            "to":     { "type": "integer", "minimum": 0 },
            "insert": { "type": "string" } } }
      ] }
    }
  },
  "additionalProperties": false
}
```

Output: `{ documentId, revision, ranges: [{from, to}] }` — `revision` after the edit; `ranges` are
the inserted text's positions in the new document, in input order.

Semantics:

- **Direct apply, not a proposal.** Rationale: the user approved the client, one ⌘Z undoes it and
  nothing reaches disk until the user saves; a review UI belongs with AI diffs (#14) and can be
  added as a tool flag later without changing ids/revisions.
- All edits are resolved against the document **at `revision`** (pre-edit coordinates): a
  text edit → its unique match range; a range edit → `[from, to)`. Then validated atomically
  (#8). Any failure → error, **no mutation**:
  - `wrong_document` — `documentId` isn't the open document (New/Open/Reload happened).
  - `stale_revision` — `revision` ≠ current (the user or another agent changed the text).
    Message includes the current revision. No rebasing in v1: correctness over convenience.
  - `out_of_range` — `from > to`, beyond `length`, or inside a surrogate pair.
  - `no_match` / `ambiguous_match` — `oldText` occurs 0 / >1 times (message gives the count).
  - `overlapping_edits` — two resolved ranges overlap (touching is fine; equal insertion
    points keep input order).
  - `busy` — a controller action (Open/Save dialog, save guard, load) is in progress, the app is
    starting, or an IME composition didn't end within 1 s.
  - `closing` — quit was approved; the editor is frozen.
- Applied as **one CodeMirror transaction**: `isolateHistory: "full"`, `userEvent: "input.mcp"`,
  so it is exactly one undo step that never merges with human typing (#8).
- Dirty against the last save like any edit: title gets `•`, and every existing guard (⌘W, ⌘Q,
  red close, New, Open, Finder open, #7 Dock quit) prompts as for typed text. #11 snapshots it.
- User selection is mapped through the change (CodeMirror default); the view does not scroll.

### `open_file`

Open a file in the window, replacing the current document. Annotations: `readOnlyHint: false`,
`destructiveHint: false`, `openWorldHint: false`.

```json
{
  "type": "object",
  "required": ["path"],
  "properties": { "path": { "type": "string", "description": "absolute path" } },
  "additionalProperties": false
}
```

Output: `{ documentId, revision, path, length }`.

Semantics:

1. Not absolute → `invalid_arguments`; wrong extension → `not_allowed`.
2. Canonicalize; no grant → path-consent alert (Permissions). Cancel → `user_cancelled`.
3. Runs the existing `openPath` through the controller queue: same document already open and
   clean → no-op (returns current id/revision); dirty buffer → the normal Save / Don't Save /
   Cancel prompt. Cancel → `user_cancelled`; failed save → `user_cancelled`.
4. Read failure (missing, not UTF-8) → `open_failed` with the reader's message; the error sheet
   the user sees today is shown too.
5. Success → fresh `documentId`; #10 records the file identity as for any Open.

### Not in v1

- `save`, `get_recent_files` (deferred per #9), resources, prompts, notifications of document
  changes (`listChanged` is not advertised; tool list is static).

## Error codes

| Code | Retryable | Meaning |
|---|---|---|
| `not_running` | yes | Shrike not running / socket gone |
| `protocol_mismatch` | no | Shim and app versions differ — restart the MCP server |
| `not_approved` | no | User denied this client (until the client restarts the server) |
| `busy` | yes | Starting, modal action in progress, or IME composing |
| `closing` | no | App is quitting |
| `invalid_arguments` | no | Schema violation or relative path |
| `wrong_document` | no | Document replaced since read |
| `stale_revision` | yes (after re-read) | Text changed since read |
| `out_of_range` | no | Bad offsets |
| `no_match` / `ambiguous_match` | no | `oldText` occurs 0 / >1 times |
| `overlapping_edits` | no | Resolved ranges overlap |
| `not_allowed` | no | Extension not openable |
| `user_cancelled` | no | User cancelled a consent or save prompt |
| `open_failed` | no | File could not be read |

## Concurrency with typing

- The webview is single-threaded: validation and dispatch of one `edit_document` happen in one
  synchronous step, between keystrokes. No locks, no IPC per keystroke.
- A keystroke after `get_document` bumps the revision → the agent's edit is `stale_revision`;
  the agent re-reads. The user's typing always wins.
- During IME composition (`view.composing`) the bridge waits up to 1 s for composition end, then
  re-validates; still composing → `busy`. Rationale: dispatching mid-composition breaks the IME.
- Two agents: requests are FIFO app-wide; the second edit on an old revision is stale.
- During a save, typing is already allowed; agent edits are rejected with `busy` instead
  (consistent, simpler to reason about than "edits typed during the save stay dirty" for agents).

## Setup (README, done in #9)

Binary path: `/Applications/Shrike.app/Contents/MacOS/<binary>` (exact name confirmed from the
built bundle in #9).

- Claude Code: `claude mcp add --scope user shrike -- /Applications/Shrike.app/Contents/MacOS/<binary> --mcp`
- Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` →
  `{"mcpServers":{"shrike":{"command":"/Applications/Shrike.app/Contents/MacOS/<binary>","args":["--mcp"]}}}`
- Cursor: `~/.cursor/mcp.json`, same `mcpServers` entry.

## Testing (done in #9)

- Rust unit: bridge protocol encode/decode, version mismatch, peer-uid rejection, lock + stale
  socket, FIFO dispatcher, approval state machine (with a fake dialog), grant recording.
- Rust conformance (rmcp client against the shim over in-memory pipes, fake app socket):
  `server/discover` → `-32601`; `initialize` at `2025-11-25` and `2025-06-18` echoed; `2024-11-05` answered with `2025-11-25`;
  `tools/list` schemas equal the JSON above; every tool's success shape validates against its
  `outputSchema`; every error code reaches the client as `isError` text; `not_running` when no
  socket.
- TS unit (Vitest, fake host): text/range resolution, every validation error with no mutation,
  one undo step, dirty after edit, CRLF and non-BMP files, stale after typing/New/Open, `busy`
  while a controller action runs.
- Manual matrix: Claude Code 2.1.302, Claude Desktop 1.34493.1, Cursor 3.22.12 (or the versions
  current when #9 lands, recorded in README) × {app running, app not running, deny, edit + ⌘Z,
  open_file with dirty buffer}.

## Open questions

None blocking. Later: proposal/review mode (with #14), rebasing stale offset edits, persisted
per-client approval, `2026-07-28` once Desktop and Cursor negotiate it, Streamable HTTP.

## Sources

1. MCP specification 2026-07-28 — https://modelcontextprotocol.io/specification/2026-07-28 ;
   SDK betas / fallback to `initialize` — https://blog.modelcontextprotocol.io/posts/sdk-betas-2026-07-28/
2. MCP 2025-11-25 transports (stdio rules, Streamable HTTP security warning) —
   https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
3. Cursor forum, staff reply 2026-09-21: “Cursor's MCP client currently speaks the 2025-11-25
   revision and earlier” —
   https://forum.cursor.com/t/mcp-client-cannot-connect-to-modern-only-2026-07-28-streamable-http-servers-legacy-initialize-rejected/172536
4. rmcp versions — https://crates.io/crates/rmcp (3.5.1, 2026-10-05)
5. rmcp 3.5.1 `ServerHandler` (`supported_protocol_versions`, `discover`) and `ProtocolVersion`
   (`LATEST_WITH_INITIALIZE = V_2025_11_25`) —
   https://docs.rs/rmcp/3.5.1/rmcp/handler/server/trait.ServerHandler.html ,
   https://docs.rs/rmcp/3.5.1/rmcp/model/struct.ProtocolVersion.html
6. Local evidence (2026-10-18, this machine): Claude Code live probe; `Claude.app` 1.34493.1
   `app.asar` and `Cursor.app` 3.22.12 bundled SDK constants.
