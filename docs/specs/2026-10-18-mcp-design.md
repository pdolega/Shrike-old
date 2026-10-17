# Shrike MCP server — design

Status: draft for review · 2026-10-18 · revised after review round 1 · issue #5 · implemented by #9

## Goal

Local agents (Claude Code, Cursor, Claude Desktop) read and edit the document open in the running
Shrike window, and open files in it. Edits are safe if the user typed meanwhile, are one undo step,
and the user stays in control of disk writes. No network access.

Depends on: #6 (grant table), #8 (document id, revisions, safe edits), #10 (external-change
check). Full data-safety promise also needs #7 (quit guard) and #11 (autosave/recovery) — see
[Guarantees by stage](#guarantees-by-stage).

## Supported clients and protocol (verified 2026-10-18)

| Client | Version | Local transport | Negotiated (wire) | Evidence |
|---|---|---|---|---|
| Claude Code | 2.1.302 | stdio (`claude mcp add`) | `server/discover` at `2026-07-28` → error → `initialize` at `2025-11-25` | **Live**, against an rmcp 3.5.1 server [6] |
| Cursor | 3.22.12 | stdio (`.cursor/mcp.json`, project or `~`) | `initialize` at `2025-11-25` directly (no discover probe) | **Live**, against an rmcp 3.5.1 server [6]; Cursor staff, forum 2026-09-21 [3] |
| Claude Desktop (macOS) | 1.46388.4 | stdio (`claude_desktop_config.json`) | Expected same as Claude Code (bundles a 2026-07-28 client with `server/discover` and a legacy `2025-11-25` path) | Static only (`app.asar` strings); live check needs a logged-in profile — #9 manual matrix |

Live probe setup [6]: a minimal rmcp 3.5.1 stdio server configured exactly as decided below
(`supported_protocol_versions = [2025-06-18, 2025-11-25]`, one `ping` tool), wrapped with `tee`
to log both directions.

- Claude Code 2.1.302 (`claude -p --mcp-config … --strict-mcp-config`):
  1. → `server/discover`, `_meta["io.modelcontextprotocol/protocolVersion"] = "2026-07-28"`
  2. ← `-32022 Unsupported protocol version`, `data: {requested: "2026-07-28", supported: ["2025-06-18","2025-11-25"]}`
  3. → `initialize` `protocolVersion: "2025-11-25"`, capabilities `roots.listChanged`,
     `elicitation.form`, `elicitation.url`; ← `protocolVersion: "2025-11-25"`
  4. `notifications/initialized`, `tools/list`, `tools/call ping` → `pong` reached the model.
  - An earlier hand-written probe answering `-32601` to `server/discover` also made it fall back.
- Cursor 3.22.12 (separate instance: `--user-data-dir`/`--extensions-dir` in a temp dir,
  `update.mode: none`, project `.cursor/mcp.json` in a temp folder, project-server approval written
  into that temp profile's workspace state; the user's own Cursor config untouched):
  1. → `initialize` `protocolVersion: "2025-11-25"`, `clientInfo: {name: "cursor-vscode", version: "1.0.0"}`,
     capabilities `elicitation.form`, `roots.listChanged: false`, extension `io.modelcontextprotocol/ui`;
     ← `protocolVersion: "2025-11-25"`
  2. `notifications/initialized`, `tools/list` → tool listed. `tools/call` not exercised (needs a
     logged-in Cursor agent) — #9 manual matrix.
- Claude Desktop: a separate instance (`--user-data-dir` in a temp dir) stops at the login screen
  and starts no MCP servers before login; a live check needs the user's login or the user's global
  config. Static: `app.asar` of 1.46388.4 contains the TS SDK legacy constants
  (`2025-11-25` latest-with-initialize; `2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07`)
  plus a `2026-07-28` client era with `server/discover`.

**Decisions**

- **Protocol: pin `2025-11-25`** (initialize handshake). It is what every verified client ends up
  on; `2026-07-28` [1] is only probed by Claude Code (and statically present in Claude Desktop),
  which fall back.
- **`server/discover` → rmcp's own `-32022`.** rmcp 3.5.1 checks the request's `_meta` protocol
  version against `supported_protocol_versions` *before* dispatching to `discover`
  (`src/handler/server.rs` `handle_request`), so `discover` is never reached for a `2026-07-28`
  probe [5]. Verified: Claude Code 2.1.302 falls back on that reply. No interception layer and no
  `discover` override.
- **Accepted `initialize` versions: `2025-11-25` and `2025-06-18`** (echoed). Anything else gets
  `2025-11-25` back — rmcp's `negotiate_protocol_version` falls back to the server's preferred
  version (`get_info().protocol_version = V_2025_11_25`). Rationale: `structuredContent` /
  `outputSchema` start at `2025-06-18`.
- **SDK: `rmcp` =3.5.1** (official Rust SDK, latest stable, crates.io 2026-10-05 [4];
  `rust-version = 1.88`), features `server`, `transport-io` only. Tools are implemented by hand
  (`list_tools`/`call_tool`), no `#[tool]` macros, so the schemas served are exactly the
  hand-written ones below (see [Schemas](#schemas-and-validation)).
- **Revisit** when Claude Desktop and Cursor negotiate `2026-07-28`; the tool layer uses no MCP
  session state, so moving is transport-level.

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
              Rust: listener → peer check → consent → grants (#6) → webview FIFO
                          │  Tauri event "mcp-request" / command mcp_reply
                          ▼
              webview: bridge (#8) + DocumentController
```

- **Shim = the app binary with `--mcp`.** `main.rs` branches before `shrike_lib::run()`, so no
  Tauri/WebKit init. One binary means one bundle, one version, shared types. (`--mcp` starts with
  `-`, so today's initial-file argument scan already ignores it.)
- **The shim is the MCP server.** It answers `initialize`, `tools/list` and argument validation
  itself and forwards each `tools/call` to the app. Rationale: the client connection survives the
  app starting, quitting or restarting; MCP session state never crosses the socket.
- **Socket:** `~/Library/Application Support/dev.shrike.app/mcp/shrike.sock`.
  - Dedicated `mcp/` directory: created 0700; if it exists it must be a real directory (not a
    symlink) owned by the app's euid, and is `chmod 0700`ed every launch; otherwise MCP is
    disabled and logged.
  - `bind` runs under `umask(0o077)` (restored right after), during Tauri `setup` before the
    webview can issue file commands; the socket is then `chmod 0600` as well.
  - Path length checked against `sun_path` (104 bytes incl. NUL); too long → MCP disabled, logged.
    (Cursor fails the same way with a long `--user-data-dir`, seen during verification.)
- **Peer identity from the kernel.** On accept, tokio `UnixStream::peer_cred()` gives the peer
  uid and pid (`getpeereid` + `LOCAL_PEEREPID` on macOS [7]). uid ≠ own euid → close. The pid is
  used for the approval alert ([Permissions](#permissions)); nothing in `hello` is trusted for
  identity.
- **Single instance:** the app takes `flock(LOCK_EX|LOCK_NB)` on `mcp/mcp.lock`. The holder
  unlinks any stale `shrike.sock`, binds and listens. A second instance (e.g. `tauri dev` next to
  an installed app) doesn't serve MCP and logs why. Rationale: the kernel releases the lock on
  crash, so a stale socket never blocks the next launch.
- **Connection:** the shim connects lazily on the first `tools/call` and keeps one connection with
  a writer (mutex held only per line) and a reader task that demultiplexes replies by bridge id
  into per-call channels. Concurrent calls and `cancel` never wait behind an in-flight call. On
  EOF/error all pending calls fail `not_running`; the next call reconnects.
- **App not running:** the shim stays up; `initialize` and `tools/list` still work. Each
  `tools/call` tries to connect once; failure → `not_running` ("Shrike isn't running. Open Shrike
  and retry."). **No auto-launch:** clients spawn servers at their own startup and on reconnects;
  opening an editor as a side effect is surprising.
- **App starting:** calls before the webview's MCP handler is installed → `busy` (retryable). The
  ready flag is set by a dedicated `mcp_ready` command that `main.ts` calls only after
  `installMcp` resolves — not by `mark_ready`, which runs in boot's `finally` even on failure.
- **No keystroke-path work:** the app does nothing per keystroke for MCP; the webview's revision
  counter (#8) is only read when a request arrives.

### Bridge protocol v1 (shim ↔ app)

Newline-delimited JSON over the socket. Private, versioned; both ends ship in the same binary.

```
shim → app  {"type":"hello","proto":1,"version":"0.0.1","client":{"name","title","version"}}
app  → shim {"type":"welcome","proto":1,"version":"0.0.1"}
            | {"type":"error","code":"protocol_mismatch","message":"…"}   (then close)
shim → app  {"type":"call","id":7,"tool":"edit_document","args":{…}}
app  → shim {"type":"result","id":7,"ok":true,"value":{…}}
            | {"type":"result","id":7,"ok":false,"error":{"code":"stale_revision","message":"…","retryable":true}}
shim → app  {"type":"cancel","id":7}
```

- `client` is the MCP `clientInfo` from `initialize` — display only, self-reported (Cursor
  sends `cursor-vscode 1.0.0`). Unknown fields in `hello` (e.g. a forged `ppid`) are ignored.
- `id` is the shim's bridge id; the shim maps MCP request ids to bridge ids so
  `notifications/cancelled` becomes `cancel` for the right call.
- `proto` mismatch (old shim still running after an app update) → tool error
  `protocol_mismatch` ("Restart the MCP server in your client.").
- The app re-validates `args` (any same-user process can connect).
- **Message cap 2 MiB per line**, sized from the worst cases (all strings JSON-escaped at up to 6
  bytes per UTF-16 unit): `get_document` reply ≤ 2 copies × (32 000 + 2 000) units × 6 B ≈
  408 KB + ≤ 100 selection ranges; `edit_document` request ≤ 200 000 units of edit text × 6 B ≈
  1.2 MB + overhead. Limits are enforced before sending (`too_large`), so the cap is never hit in
  normal operation; a line over the cap is a protocol violation and closes the connection.
- **Ordering:** consent ([Permissions](#permissions)) runs per connection, outside the webview
  queue. Only approved, consent-free work enters one app-wide FIFO to the webview, so a pending
  alert never blocks other clients.
- `cancel`: a call still in the FIFO is dropped (no reply needed — the shim already answered the
  client); a call already sent to the webview is not recalled — its deadline still applies.

### Webview requests: deadlines and always-reply

- Rust → webview: `{"reqId", "op", "args", "deadlineMs"}` (`deadlineMs` = `Date.now()`-comparable
  wall-clock ms: now + 5 s for `get_document`/`edit_document`, now + 10 s for `open_file`).
- The webview **checks `deadlineMs` immediately before mutating**; past it → reply `busy`, no
  mutation.
- Rust waits until `deadlineMs + 1 s` for `mcp_reply`. No reply by then:
  `get_document` → `busy` (retryable; nothing could have changed); `edit_document`/`open_file` →
  **`outcome_unknown`** (not retryable: "Call get_document to see whether the edit was applied").
  Only a hung or crashed webview gets here, because of the deadline check.
- `handleRequest` always replies: `try/catch` maps any exception to `internal` (no mutation is
  done after the single dispatch, so an exception means no mutation).
- A webview reload drops pending requests: their Rust waiters resolve as above.

## Permissions

- **Per-client approval.** The first `tools/call` on a connection asks the user. The alert names
  the **kernel-derived** client: from the peer pid, if its executable is the Shrike binary (the
  shim), use its parent (`proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid`) and show the outermost `.app`
  bundle containing that parent's executable (`proc_pidpath`), else its full path; if the peer
  isn't the Shrike binary, show the peer's own executable and "connected directly". `clientInfo`
  is shown after it as "calls itself …". Example: “**Claude Code** (`/Users/…/bin/claude`,
  calls itself claude-code 2.1.302) wants to read and edit the open document in Shrike. It can
  also open any file already opened in Shrike this session.” — **Deny** (default) / **Allow**.
  - Allow lasts until that connection closes; nothing is persisted. Rationale: a new agent session
    asks again; nothing to revoke or store.
  - **Deny** → every call on that connection returns `not_approved`, and the identity (the
    displayed executable path) is remembered for the app session with backoff: no new prompt for
    that identity for 1 min, doubling per further Deny up to 30 min; calls meanwhile get
    `not_approved` at once. App restart resets it.
  - Same-user processes are not a security boundary on macOS (pid reuse, ptrace); this is
    consent, not authentication.
  - Approval is shown and recorded in Rust; the webview has no API to approve.
  - Concurrent first calls on one connection wait for the same decision; one alert at a time
    app-wide (others queue, per connection, outside the webview FIFO).
- **Alert presentation (focus-safe).** Native `NSAlert` (via `objc2-app-kit`, already in the
  dependency tree) shown as a **sheet on the main window**, never activating the app:
  - **Deny / Cancel is the default button** (Return) and also bound to Escape; Allow / Open has no
    key equivalent (must be clicked).
  - If Shrike isn't frontmost: `requestUserAttention` (Dock bounce) only; the sheet waits there.
    Keystrokes in other apps never reach it.
  - Rationale: tauri-plugin-dialog's `OkCancelCustom` makes the first (Ok) button default and has
    no Escape binding for custom titles; a stray Return must never approve.
- **Grant scope (#6).** An approved client can open any path that already has a #6 grant this
  session (dialogs, CLI/Finder opens, MCP grants made for any client) without a path alert. This
  is stated in the approval alert (above) and the README. Rationale: Shrike is single-document;
  per-client grant tables add state for little gain at this stage.
- **`open_file` path consent.** Order of checks:
  1. `path` must be absolute (the app doesn't know the client's cwd) → else `invalid_arguments`.
  2. Canonicalize (`realpath`): failure (missing, unreadable dir) → `open_failed`, no alert, no
     sheet. (An approved client can learn whether a path exists; accepted: it is already approved.)
  3. Extension of the **canonical** path ∈ `md`, `markdown`, `mdown`, `txt` (case-insensitive) →
     else `not_allowed`. A `notes.md → ~/.aws/credentials` symlink is `not_allowed`.
  4. Already granted (#6, canonical path) → open. Else a second sheet: “**Claude Code** wants to
     open `/canonical/path.md` in Shrike.” — **Cancel** (default) / **Open**. Open records an MCP
     grant (read + write, exact canonical path, app-session lifetime) in the #6 table.
  - Rationale: Claude Desktop has no file access of its own; without per-path consent Shrike would
    be a file-reading proxy.
- **Agents never trigger a Save prompt.** `open_file` with a dirty buffer returns `dirty`
  (retryable once the user saves or discards) instead of raising Save / Don't Save / Cancel.
  Rationale: a reflexive Return on the default Save would write agent edits the user hasn't seen.
- **No tool writes to disk.** No `save` tool in v1; agent edits stay in the buffer until the user
  saves. Rationale: disk writes stay a user action; #10/#11 need no MCP cases.

## Document model

- Shrike is single-window, single-document: there is always exactly one document, possibly
  Untitled (`path: null`). Tools always address that document.
- **Identity (#8, #10, #11):** `documentId` = random UUID minted on **New and Open** only.
  **Reload (#10) keeps the id** and continues with a fresh revision past the high-water (#11);
  recovery (#11) keeps the snapshot's id. `revision` = integer bumped on every text change (human
  or agent) and never reused for an id. Consequence: after Reload an agent's held revision is
  stale (`stale_revision`); after New/Open its id is wrong (`wrong_document`).
- **Paths are canonical everywhere.** The document's `path` is the canonical path for every entry
  point (Open/Save dialogs after #6 canonicalize what the panel returns — for Save As of a new
  file: canonical parent + file name; CLI/Finder already do). So `open_file`'s "already open"
  check is a plain string compare of canonical forms.
- **Offsets (#8):** UTF-16 code units into the in-memory `\n`-only, BOM-free text (what
  `doc.ts` decodes) — never on-disk bytes or code points. An offset inside a surrogate pair is
  `out_of_range`.
- Agent text is normalized on input: `\r\n` and `\r` → `\n` (the file's EOL/BOM is re-applied on
  save by `encode`). `oldText` is normalized the same way before matching.

## Tools

Results:

- **Success:** `structuredContent` matching the tool's `outputSchema`, plus one text item with the
  same JSON (2025-11-25 SHOULD for backwards compatibility). Size bounds below keep both copies
  within Claude Code's default MCP output limit (~25 000 tokens).
- **Error:** `isError: true`, one text item `"<code>: <message>"`, no `structuredContent` (so no
  client validates an error against `outputSchema`).
- Argument errors (schema violations, limits) are tool errors `invalid_arguments` / `too_large`
  (2025-11-25: lets the model self-correct); unknown tool name → JSON-RPC `-32602`.

Server `instructions` (sent in `initialize`): “Shrike edits one open markdown document. Call
get_document first; it returns at most 16 000 characters from `from` (default 0) — page with
`from = to` of the previous reply while `hasMore` is true, or read only the part you need. Pass
documentId and revision to edit_document. Prefer oldText/newText edits with enough context to
be unique. On stale_revision, call get_document again. Edits are not saved to disk — the user
saves. While a file is open in Shrike, edit it through these tools, not by writing the file.”

### Limits

| Limit | Value | Over it |
|---|---|---|
| `get_document` default window | 16 000 UTF-16 units | (paging) |
| `get_document` max window (`maxLength`) | 32 000 units | `invalid_arguments` |
| `selection.ranges` returned | first 100 (+ `rangeCount`) | truncated, `rangeCount` tells |
| `selection.mainText` | first 2 000 units (+ `mainTextTruncated`) | truncated |
| `edit_document` edits | 1–100 | `invalid_arguments` |
| `edit_document` Σ(`oldText` + `newText` + `insert`) | 200 000 units | `too_large` |

Rationale: ~16 000 characters ×2 copies stays well under ~25 000 tokens; paging keeps any
document size readable; edit size bounds keep every bridge message under the 2 MiB cap.

### `get_document`

Read part of the open document and the user's selection. Annotations: `readOnlyHint: true`.

Input:

```json
{
  "type": "object",
  "properties": {
    "from":      { "type": "integer", "minimum": 0, "description": "UTF-16 offset; default 0" },
    "maxLength": { "type": "integer", "minimum": 1, "maximum": 32000, "description": "default 16000" }
  },
  "additionalProperties": false
}
```

Output:

```json
{
  "type": "object",
  "required": ["documentId", "revision", "path", "dirty", "length", "from", "to", "hasMore", "text", "selection"],
  "additionalProperties": false,
  "properties": {
    "documentId": { "type": "string" },
    "revision":   { "type": "integer", "minimum": 0 },
    "path":       { "type": ["string", "null"], "description": "canonical path; null = Untitled" },
    "dirty":      { "type": "boolean" },
    "length":     { "type": "integer", "minimum": 0, "description": "whole document, UTF-16 units" },
    "from":       { "type": "integer", "minimum": 0 },
    "to":         { "type": "integer", "minimum": 0, "description": "end of returned text (exclusive)" },
    "hasMore":    { "type": "boolean", "description": "to < length" },
    "text":       { "type": "string", "description": "text in [from, to)" },
    "selection": {
      "type": "object",
      "required": ["main", "rangeCount", "ranges", "mainText", "mainTextTruncated"],
      "additionalProperties": false,
      "properties": {
        "main":       { "type": "integer", "minimum": 0, "description": "index of the main range" },
        "rangeCount": { "type": "integer", "minimum": 1 },
        "ranges": { "type": "array", "maxItems": 100, "items": {
          "type": "object", "required": ["anchor", "head"], "additionalProperties": false,
          "properties": { "anchor": { "type": "integer", "minimum": 0 }, "head": { "type": "integer", "minimum": 0 } } } },
        "mainText":          { "type": "string", "description": "first 2000 units of the main range" },
        "mainTextTruncated": { "type": "boolean" }
      }
    }
  }
}
```

- `to = min(from + maxLength, length)`, moved back by one if it would split a surrogate pair.
- Errors: `out_of_range` (`from > length`, or inside a surrogate pair), `busy`.

### `edit_document`

Apply edits to the open document. Annotations: `readOnlyHint: false`, `destructiveHint: false`
(one ⌘Z reverts it; nothing is written to disk), `idempotentHint: false`, `openWorldHint: false`.

Input:

```json
{
  "type": "object",
  "required": ["documentId", "revision", "edits"],
  "additionalProperties": false,
  "properties": {
    "documentId": { "type": "string" },
    "revision":   { "type": "integer", "minimum": 0, "description": "revision the edits were computed against" },
    "edits": {
      "type": "array", "minItems": 1, "maxItems": 100,
      "items": { "oneOf": [
        { "type": "object", "required": ["oldText", "newText"], "additionalProperties": false,
          "properties": {
            "oldText": { "type": "string", "minLength": 1, "description": "must occur exactly once (overlapping occurrences count)" },
            "newText": { "type": "string" } } },
        { "type": "object", "required": ["from", "to", "insert"], "additionalProperties": false,
          "properties": {
            "from":   { "type": "integer", "minimum": 0 },
            "to":     { "type": "integer", "minimum": 0 },
            "insert": { "type": "string" } } }
      ] }
    }
  }
}
```

Output:

```json
{
  "type": "object",
  "required": ["documentId", "revision", "ranges"],
  "additionalProperties": false,
  "properties": {
    "documentId": { "type": "string" },
    "revision":   { "type": "integer", "minimum": 0, "description": "revision after the edit" },
    "ranges": {
      "type": "array", "minItems": 1, "maxItems": 100,
      "description": "inserted text's position in the new document, in input order",
      "items": { "type": "object", "required": ["from", "to"], "additionalProperties": false,
        "properties": { "from": { "type": "integer", "minimum": 0 }, "to": { "type": "integer", "minimum": 0 } } }
    }
  }
}
```

Semantics:

- **Direct apply, not a proposal.** Rationale: the user approved the client, one ⌘Z undoes it and
  nothing reaches disk until the user saves; a review UI belongs with AI diffs (#14) and can be
  added as a tool flag later without changing ids/revisions.
- All edits are resolved against the document **at `revision`** (pre-edit coordinates): a text
  edit → its unique match range; a range edit → `[from, to)`. Then validated atomically (#8).
  Any failure → error, **no mutation**:
  - `wrong_document` — `documentId` isn't the open document (New/Open happened).
  - `stale_revision` — `revision` ≠ current (typing, another agent, or Reload). Message includes
    the current revision. No rebasing in v1: correctness over convenience.
  - `out_of_range` — `from > to`, beyond `length`, or inside a surrogate pair.
  - `no_match` / `ambiguous_match` — `oldText` occurs 0 / >1 times. Occurrences are counted
    with overlaps (search restarts at match start + 1): `"aa"` in `"aaa"` is 2 →
    `ambiguous_match`. Message gives the count.
  - `overlapping_edits` — two resolved ranges overlap (touching is fine; equal insertion points
    keep input order).
  - `busy` — a controller action (Open/Save dialog, save guard, load, save in flight) is running
    or queued, the app is starting, the deadline passed, or an IME composition didn't end in 1 s.
  - `closing` — quit was approved; the editor is frozen.
- Applied as **one CodeMirror transaction**: `isolateHistory: "full"`, `userEvent: "input.mcp"`
  — exactly one undo step that never merges with human typing (#8).
- Dirty against the last save like any edit: title gets `•`, and the existing guards (⌘W, ⌘Q, red
  close, New, Open, Finder open; Dock quit once #7 lands) prompt as for typed text. #11 snapshots
  it once #11 lands.
- User selection is mapped through the change (CodeMirror default); the view does not scroll.

### `open_file`

Open a file in the window, replacing the current (clean) document. Annotations:
`readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: false`.

Input:

```json
{
  "type": "object",
  "required": ["path"],
  "additionalProperties": false,
  "properties": { "path": { "type": "string", "minLength": 1, "description": "absolute path" } }
}
```

Output:

```json
{
  "type": "object",
  "required": ["documentId", "revision", "path", "length", "alreadyOpen"],
  "additionalProperties": false,
  "properties": {
    "documentId":  { "type": "string" },
    "revision":    { "type": "integer", "minimum": 0 },
    "path":        { "type": "string", "description": "canonical path now open" },
    "length":      { "type": "integer", "minimum": 0, "description": "UTF-16 units" },
    "alreadyOpen": { "type": "boolean", "description": "true = it was already the open document; nothing reloaded" }
  }
}
```

Semantics:

1. Path checks and consent as in [Permissions](#permissions) (Rust, outside the webview FIFO).
2. Webview, against the deadline: canonical path equals the open document's path → return the
   current id/revision with `alreadyOpen: true` (even if dirty — nothing is reloaded). Else
   `controller.isBusy()` → `busy`; dirty → `dirty`; else load via the controller's internal load
   path (no Save prompt, no error sheet).
3. Read failure (not UTF-8, I/O) → `open_failed` with the reader's message; the current document
   is untouched. No error sheet for agent-initiated opens (the agent gets the message).
4. Success → fresh `documentId`; #10 records the file identity as for any Open.

### Not in v1

`save`, `get_recent_files` (deferred per #9), resources, prompts, document-change notifications
(`listChanged` is not advertised; the tool list is static), markers for agent-edited ranges,
proposal/review mode.

## Schemas and validation

- The JSON above is the **single source**: #9 stores it as `src-tauri/src/mcp/schemas/*.json`,
  serves it verbatim in `tools/list` (`include_str!`), and a test checks the files equal the
  blocks in this spec.
- Runtime validation uses serde structs, one struct per edit variant, each
  `#[serde(deny_unknown_fields)]`, combined `#[serde(untagged)]`, plus explicit checks for what
  serde doesn't express (1–100 edits, non-empty `oldText`, `maxLength` range, size limits).
  A dev-only `jsonschema` test runs a corpus of valid and invalid arguments through both the
  schema and the serde path and requires identical accept/reject decisions.

## Error codes

| Code | Retryable | Meaning |
|---|---|---|
| `not_running` | yes | Shrike not running / socket gone |
| `protocol_mismatch` | no | Shim and app versions differ — restart the MCP server |
| `not_approved` | no | User denied this client (backoff per [Permissions](#permissions)) |
| `busy` | yes | Starting, controller action running, deadline passed, or IME composing |
| `closing` | no | App is quitting |
| `invalid_arguments` | no | Schema violation or relative path |
| `too_large` | no | Over a size limit |
| `wrong_document` | no | Document replaced (New/Open) since read |
| `stale_revision` | yes (after re-read) | Text changed (or Reload) since read |
| `out_of_range` | no | Bad offsets |
| `no_match` / `ambiguous_match` | no | `oldText` occurs 0 / >1 times |
| `overlapping_edits` | no | Resolved ranges overlap |
| `not_allowed` | no | Canonical path's extension not openable |
| `dirty` | yes (after user saves) | `open_file` would discard unsaved changes |
| `user_cancelled` | no | User cancelled a consent alert |
| `open_failed` | no | Path missing or file unreadable |
| `outcome_unknown` | no | Edit/open sent but no reply in time — re-read to check |
| `internal` | no | Bug; nothing was changed |

## Concurrency with typing

- The webview is single-threaded: validation and dispatch of one `edit_document` happen in one
  synchronous step, between keystrokes. No locks, no IPC per keystroke.
- A keystroke after `get_document` bumps the revision → the agent's edit is `stale_revision`;
  the agent re-reads. The user's typing always wins.
- During IME composition (`view.composing`) the bridge waits up to 1 s (and never past the
  deadline) for composition end, then re-validates; still composing → `busy`. Rationale:
  dispatching mid-composition breaks the IME.
- Two agents: webview work is FIFO app-wide; the second edit on an old revision is stale.
- During a save, typing is allowed (existing behaviour); agent edits get `busy` instead. Rationale:
  keeps "what was saved" unambiguous for the agent; the cost is a retry.

## Guarantees by stage

| Guarantee for agent edits | Before #7 / #11 | After #7 | After #11 |
|---|---|---|---|
| ⌘W, ⌘Q, red close, New, Open, Finder open prompt when dirty | yes | yes | yes |
| Dock → Quit, logout, AppleScript `quit` prompt | **no** — lost, like typed text (README known limitation) | yes | yes |
| Survives crash / forced quit | **no** | no | yes (snapshot) |

- #9 may ship before #7/#11. Its README MCP section links the known limitations.
- Gate: #7's and #11's manual/automated checks each add an "agent edit" case (dirty via
  `edit_document`, then Dock quit / forced termination). When both pass, the full promise holds;
  until then the README says it doesn't.

## Setup (README, done in #9)

Binary path: `/Applications/Shrike.app/Contents/MacOS/<binary>` (exact name confirmed from the
built bundle in #9).

- Claude Code: `claude mcp add --scope user shrike -- /Applications/Shrike.app/Contents/MacOS/<binary> --mcp`
- Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` →
  `{"mcpServers":{"shrike":{"command":"/Applications/Shrike.app/Contents/MacOS/<binary>","args":["--mcp"]}}}`
- Cursor: `~/.cursor/mcp.json` (or a project's `.cursor/mcp.json`, which Cursor asks to approve),
  same `mcpServers` entry.

## Testing (done in #9)

- Rust unit: bridge codec and caps, version mismatch, forged `hello` fields ignored, peer
  identity derivation, lock + stale socket + pre-existing 0755 `mcp/` dir tightened, FIFO,
  consent state machine and Deny backoff (fake alert), grant recording, deadline/outcome_unknown.
- Rust conformance (rmcp client against the shim over in-memory pipes, fake app link):
  2026-07-28 `server/discover` → `-32022` with `supported`; `initialize` at `2025-11-25` and
  `2025-06-18` echoed; `2024-11-05` → `2025-11-25`; `tools/list` byte-equal to the schema files;
  every success validates against its `outputSchema`; every error code reaches the client as
  `isError` text; `not_running` with no socket.
- TS unit (Vitest, fake host): edit resolution incl. overlapping matches, every validation error
  with no mutation, one undo step, dirty after edit, CRLF and non-BMP files, stale after typing /
  Reload, wrong_document after New/Open, `busy` while a controller action runs, deadline expiry,
  always-reply on exceptions, paging and truncation.
- Manual matrix: Claude Code, Cursor, Claude Desktop (versions recorded in README) × {app not
  running, Deny (+ backoff), Return/Escape while typing in another app don't approve, get + edit +
  ⌘Z, edit after typing (stale), open_file with dirty buffer → `dirty`, symlinked `.md` →
  `not_allowed`}; record the negotiated version from each client's MCP log.

## Open questions

None blocking. Later: proposal/review mode (with #14), rebasing stale edits, persisted per-client
approval, per-client grant scope, `2026-07-28` once Desktop and Cursor negotiate it, Streamable
HTTP.

## Sources

1. MCP specification 2026-07-28 — https://modelcontextprotocol.io/specification/2026-07-28 ;
   SDK betas / fallback to `initialize` — https://blog.modelcontextprotocol.io/posts/sdk-betas-2026-07-28/
2. MCP 2025-11-25 transports (stdio rules, Streamable HTTP security warning) —
   https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
3. Cursor forum, staff reply 2026-09-21: “Cursor's MCP client currently speaks the 2025-11-25
   revision and earlier” —
   https://forum.cursor.com/t/mcp-client-cannot-connect-to-modern-only-2026-07-28-streamable-http-servers-legacy-initialize-rejected/172536
4. rmcp versions — https://crates.io/crates/rmcp (3.5.1, 2026-10-05; `rust-version = "1.88"`)
5. rmcp 3.5.1 source (crate tarball): `src/handler/server.rs` `handle_request` (inline version
   gate before `discover`), `src/model.rs:623` (`UNSUPPORTED_PROTOCOL_VERSION = -32022`),
   `src/service/server.rs` `negotiate_protocol_version`; docs —
   https://docs.rs/rmcp/3.5.1/rmcp/handler/server/trait.ServerHandler.html
6. Local evidence, 2026-10-18, this machine: rmcp 3.5.1 probe server source and wire logs for
   Claude Code 2.1.302 and Cursor 3.22.12 (kept in the issue work directory, summarized above);
   `Claude.app` 1.46388.4 and `Cursor.app` 3.22.12 bundled SDK strings.
7. tokio 1.53 `src/net/unix/ucred.rs` (macOS: `getpeereid` + `LOCAL_PEEREPID`).
