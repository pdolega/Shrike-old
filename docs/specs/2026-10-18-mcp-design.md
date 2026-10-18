# Shrike MCP server — design

Status: draft for review · 2026-10-18 · revised after review rounds 1–3 · issue #5 · implemented by #9

## Goal

Local agents (Claude Code, Cursor, Claude Desktop) read and edit the document open in the running
Shrike window, and open files in it. Edits are safe if the user typed meanwhile, are one undo step,
are visibly marked until the user saves, and reach disk only when the user saves. No network access.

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
  its own `rust-version = 1.88`), features `server`, `transport-io` only. Shrike's own
  `rust-version` is the maximum over the locked dependency graph — today 1.90 (tauri 2.12.x,
  tauri-plugin-dialog 2.8.3; checked with `cargo metadata`), not rmcp's. Tools are implemented by hand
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
- **Message cap 2 MiB per line**, sized from the worst case for *any* content: serde_json writes
  a UTF-16 unit as at most 6 bytes (C0 controls as `\u00XX`; other BMP chars ≤ 3 UTF-8 bytes;
  an astral pair = 2 units → 4 bytes, plus `\\`/`\"` = 2 bytes). `get_document` reply ≤ 2
  copies × (32 000 + 2 000) units × 6 B ≈ 408 KB + ≤ 100 selection ranges; `edit_document`
  request ≤ 200 000 units × 6 B ≈ 1.2 MB + overhead. Limits are enforced before sending (`too_large`), so the cap is never hit in
  normal operation; a line over the cap is a protocol violation and closes the connection.
- **Ordering:** consent ([Permissions](#permissions)) runs per call, outside the webview queue.
  Only approved, consent-free work enters one app-wide FIFO to the webview, so a pending sheet
  never delays calls that need no consent (any call from an approved client except `open_file` on
  an ungranted path). Calls that do need a sheet wait at most 60 s for their turn plus answer
  (see [Consent queue](#consent-queue)).
- `cancel` (or the connection closing): a call waiting for consent is withdrawn (its sheet is
  dismissed or dequeued, nothing is recorded); a call still in the FIFO is dropped (no reply
  needed — the shim already answered the client); a call already sent to the webview is not
  recalled — its deadline still applies.

### Webview requests: deadlines and always-reply

- Rust → webview: `{"reqId", "op", "args", "deadlineMs"}` (`deadlineMs` = `Date.now()`-comparable
  wall-clock ms: now + 5 s for `get_document`/`edit_document`, now + 10 s for `open_file`).
- The webview **checks `deadlineMs` immediately before mutating** — i.e. after every `await`
  (IME wait, file read) and after edit resolution, in the same synchronous block as the
  `dispatch`/`load`; past it → reply `busy`, no mutation. `openForAgent` receives the deadline
  and checks it after the read returns, right before replacing the document.
- Rust waits until `deadlineMs + 1 s` for `mcp_reply`. No reply by then:
  `get_document` → `busy` (retryable; nothing could have changed); `edit_document`/`open_file` →
  **`outcome_unknown`** (not retryable: "Call get_document to see whether the edit was applied").
  Only a hung or crashed webview gets here, because of the deadline check.
- `handleRequest` always replies: `try/catch` maps any exception to `internal` (no mutation is
  done after the single dispatch, so an exception means no mutation).
- **Rust side: no panics on the request path.** The release profile is `panic = "abort"` and stays
  so (whole-app setting; size/speed), so a panic in MCP code would kill the editor with unsaved
  text. All MCP code (`src-tauri/src/mcp/`) returns `Result` everywhere and is compiled with
  `#![deny(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic,
  clippy::unreachable, clippy::todo)]`; mutexes are `tokio::sync::Mutex` / non-poisoning (no
  `lock().unwrap()`); kernel buffers (`KERN_PROCARGS2`, `proc_pidpath`) are parsed with bounds
  checks (`get`, `split_first`); objc calls go through `objc2` typed bindings. Any internal error
  → `internal`. There is no `catch_unwind` safety net and none is claimed.
- A webview reload drops pending requests: their Rust waiters resolve as above.

## Permissions

- **Per-client approval.** The first `tools/call` on a connection asks the user. The sheet names
  the **kernel-derived** client ([Client identity](#client-identity)) and its self-reported
  `clientInfo` as untrusted text. Example:
  “**com.anthropic.claude-code** — Developer ID, Team `Q6L2SF6YDW` —
  `/Users/me/.local/share/claude/versions/2.1.302` calls itself “claude-code 2.1.302”. It wants
  to read and edit the open document in Shrike, and could open any file already opened in Shrike
  this session.” — **Deny** (default) / **Allow**. (Verified with `codesign -dv`: Claude Code
  2.1.302's executable is the file `…/versions/2.1.302`, identifier `com.anthropic.claude-code`,
  Developer ID, Team `Q6L2SF6YDW`.)
  - Allow lasts until that connection closes; nothing is persisted. Rationale: a new agent session
    asks again; nothing to revoke or store.
  - **Deny** → the connection is denied **until its identity's backoff expires**: calls get
    `not_approved` at once, with the retry time in the message ("Denied in Shrike; retry after
    HH:MM, or restart the MCP server in your client"). The first call after expiry, on the same
    connection or a new one, prompts again. Backoff per identity key: 1 min, doubling per further
    Deny, cap 30 min. App restart resets it.
  - **Limits that don't starve real clients:**
    - Per identity key: the Deny backoff above; plus at most 1 pending approval sheet per key.
    - Global cap, only for **unsigned / ad-hoc** keys and only counting sheets that ended in
      Deny or expiry: ≥ 3 such outcomes in 5 min → further unsigned/ad-hoc first calls get
      `not_approved` without a sheet: "Too many denied approval requests from unsigned programs;
      retry after HH:MM". Allowed sheets never count.
    - Team-signed and Apple-platform identities are never subject to the global cap — only their
      own backoff. So several real Claude Code / Cursor sessions starting together each get a
      sheet. Rationale: unsigned keys are trivially changed (copy to a new path), signed keys
      aren't.
  - Same-user processes are not a security boundary on macOS (pid reuse, ptrace, an attacker
    running the real client); this is consent, not authentication.
  - Approval is shown and recorded in Rust; the webview has no API to approve.
  - Concurrent first calls on one connection wait for the same decision.
- **Client identity.** <a id="client-identity"></a>
  - Peer pid from the kernel (`peer_cred()`). The peer **is the shim** iff its argv (kernel,
    `sysctl KERN_PROCARGS2`) is `[_, "--mcp"]` **and** it carries Shrike's code-signing identifier
    (`SecCodeCopyGuestWithAttributes` + `SecCodeCopySigningInformation`) — or, for unsigned/ad-hoc
    dev builds, its executable's file name equals ours. Not an exact-path compare: a translocated
    or second copy of Shrike is still recognised. If the peer is the shim, the client is the shim's
    parent (`proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid`); else the peer itself, labelled "connected
    directly".
  - **Signer classification** (Security.framework on the client's `SecCode`, validated with
    `SecCodeCheckValidity` against a requirement — never by field presence alone):
    1. satisfies `anchor apple` → **Apple platform** (e.g. `/bin/sleep`, id `com.apple.sleep`);
    2. else satisfies `anchor apple generic and certificate leaf[subject.OU] = <TeamIdentifier>`
       (Team ID from `SecCodeCopySigningInformation`) → **Team** (Developer ID / App Store);
    3. else signing flags (`kSecCodeInfoFlags`) contain `kSecCodeSignatureAdhoc` (0x2) →
       **ad-hoc** (e.g. Homebrew `node`: identifier `node-5555…`, `flags=0x2(adhoc)`, fails
       `anchor apple generic` — verified with `codesign`); ad-hoc identifiers are self-chosen;
    4. else **unsigned**.
  - Shown: display name — outermost `.app` bundle name; else, for Team/Apple-signed code, the
    signing identifier (Claude Code's executable is a file named `2.1.302`); else the executable
    file name — **plus the full canonical executable path** (`proc_pidpath`, middle-truncated to
    120 chars) **plus the signer**: "Developer ID, Team X", "Apple", "ad-hoc signed — identity not
    verified", "unsigned — identity not verified".
  - Backoff key: `team:<team-id>:<signing-id>` (Team), `apple:<signing-id>` (Apple platform) —
    neither can be forged by copying; otherwise `unsigned:<canonical exe path>` (ad-hoc
    included) — bypassable by copying, which is why the unsigned global cap exists.
  - `clientInfo` fields (`name`, `title`, `version`) are untrusted: each capped at 64 chars, C0/C1
    controls, bidi controls (U+202A–202E, U+2066–2069, U+200E/F) and line/paragraph separators
    removed, rendered inside quotes after “calls itself”.
- **Consent queue.** <a id="consent-queue"></a> One sheet at a time (one window); pending consent
  requests (client approval or path consent) queue FIFO, outside the webview queue.
  - Each request has a 60 s budget from enqueue (matching the ~60 s client tool timeout). Expiry
    while queued or shown → the sheet is dismissed (`endSheet`) or dequeued; approval →
    `not_approved` (retryable, no backoff), path → `user_cancelled`.
  - Cancel or disconnect of the requesting call withdraws it the same way. A decision is recorded
    (approval, #6 grant) only if the call is still live at the moment of the click — checked
    atomically with the click handler — so a stale sheet can never grant.
  - Calls that need no sheet never wait on this queue.
  - **Path-sheet limits:** Cancel (or expiry) on a path sheet starts a backoff for that
    (connection, canonical path): 1 min, doubling to 30 min; `open_file` on it meanwhile →
    `user_cancelled` with the retry time, no sheet. Plus at most 5 path sheets per connection per
    10 min (`user_cancelled`, "Too many open requests; retry after HH:MM").
- **Alert presentation (focus-safe).** Native `NSAlert` (via `objc2-app-kit`, already in the
  dependency tree) shown as a **sheet on the main window**, never activating the app:
  - **Deny / Cancel is the default button** (Return) and also bound to Escape; Allow / Open has no
    key equivalent (must be clicked).
  - **Keyboard and stray-click safe:** Allow / Open `setRefusesFirstResponder: YES` (Full Keyboard
    Access Tab never lands on it; Deny/Cancel is the sheet's `initialFirstResponder`), and it is
    **disabled for 1 s** after the sheet appears and again for 1 s each time the window becomes
    key (re-armed via `NSWindowDidBecomeKeyNotification`), so Tab+Space or a click that was already
    on its way can't approve.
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
  3a. `metadata(canonical)` must be a **regular file** (not a FIFO, socket, device or directory)
     → else `not_allowed`; size ≤ **16 MiB** (`benchmark/corpus/large.md` is 10 MB) → else
     `too_large`. The read re-checks both with `fstat` on the opened descriptor and reads at most
     16 MiB + 1 bytes (a file that grew → `too_large`).
  4. Already granted (#6, canonical path) → open. Else a path sheet (via the consent queue):
     “**Claude Code** — `<full exe path>` wants to open `/canonical/path.md` in Shrike.” —
     **Cancel** (default) / **Open**. Open records an MCP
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
- **Paths are canonical everywhere.** The document's `path` is `realpath` of the file for every
  entry point: CLI/Finder (already), Open dialog (canonicalize what the panel returns), and Save /
  Save As — **after the write succeeds**, `path = realpath(written path)`, so saving onto an
  existing symlink `/d/notes.md → real.md` yields `/d/real.md`. So `open_file`'s "already open"
  check is a plain string compare of canonical forms. Owner: #6 if it lands first with this
  (requirement handed to #6); otherwise #9 does it (plan Task 6).
- **Offsets (#8):** UTF-16 code units into the in-memory `\n`-only, BOM-free text (what
  `doc.ts` decodes) — never on-disk bytes or code points. An offset inside a surrogate pair is
  `out_of_range`.
- Agent text is normalized on input: `\r\n` and `\r` → `\n` (the file's EOL/BOM is re-applied on
  save by `encode`). `oldText` is normalized the same way before matching.

## Tools

Results:

- **Success:** `structuredContent` matching the tool's `outputSchema`, plus one text item with the
  same JSON (2025-11-25 SHOULD for backwards compatibility). The token budget below keeps both
  copies together under Claude Code's default MCP output limit for any script.
- **Error:** `isError: true`, one text item `"<code>: <message>"`, no `structuredContent` (so no
  client validates an error against `outputSchema`).
- Argument errors (schema violations, limits) are tool errors `invalid_arguments` / `too_large`
  (2025-11-25: lets the model self-correct); unknown tool name → JSON-RPC `-32602`.

Server `instructions` (sent in `initialize`): “Shrike edits one open markdown document. Call
get_document first; it returns a window from `from` (default 0; at most 16 000 characters, fewer
for non-Latin text) — page with `from = to` of the previous reply while `hasMore` is true,
passing the first page's `documentId` and `revision` on every later page; on stale_revision or
wrong_document start again from 0. Offsets are only valid for the document and revision they
were read at. Pass documentId and revision to edit_document. Prefer oldText/newText edits with enough context to
be unique. On stale_revision, call get_document again. Edits are not saved to disk — the user
saves. While a file is open in Shrike, edit it through these tools, not by writing the file.”

### Limits

| Limit | Value | Over it |
|---|---|---|
| `get_document` default window | 16 000 UTF-16 units **and** the token budget | (paging) |
| `get_document` window (`maxLength`) | 2–32 000 units | `invalid_arguments` |
| `selection.ranges` returned | first 100 (+ `rangeCount`) | truncated, `rangeCount` tells |
| `selection.mainText` | first 2 000 units (+ `mainTextTruncated`) | truncated |
| `edit_document` edits | 1–100 | `invalid_arguments` |
| `edit_document` Σ(`oldText` + `newText` + `insert`) | 200 000 units | `too_large` |

**Token budget.** Claude Code 2.1.302 truncates an MCP result when its text blocks exceed
`MAX_MCP_OUTPUT_TOKENS` (default 25 000) — a character estimate first, then a real token count
(verified in its bundled code). Characters ≠ tokens for non-Latin text, so `get_document` also
stops the window at an **estimated-token budget**: `text` + `mainText` ≤ **10 000 estimated
tokens**, `mainText` first (≤ 2 000 units and ≤ 2 000 est. tokens), the window gets the rest.
Per-unit estimate (deliberately pessimistic): printable ASCII 0.3, `\n`/`\t` 1, other C0
controls 3 (escaped `\u00XX`), other BMP (CJK, accents) 1.5, each surrogate unit 2 (an emoji = 4).
Worst case one copy ≈ 10 000 + ~300 metadata; two copies ≈ 20 600 < 25 000. The window always
includes at least one whole character, so paging still progresses; `to`/`hasMore` report where it
stopped. English text is still bounded by `maxLength` (16 000 units ≈ 4 800 est. tokens).
Edit size bounds keep every bridge message under the 2 MiB cap.

### `get_document`

Read part of the open document and the user's selection. Annotations: `readOnlyHint: true`.

Input:

```json
{
  "type": "object",
  "properties": {
    "from":      { "type": "integer", "minimum": 0, "description": "UTF-16 offset; default 0" },
    "maxLength": { "type": "integer", "minimum": 2, "maximum": 32000, "description": "default 16000" },
    "documentId": { "type": "string", "description": "when paging: the documentId of the first page" },
    "revision":  { "type": "integer", "minimum": 0, "description": "when paging: the revision of the first page" }
  },
  "dependentRequired": { "revision": ["documentId"], "documentId": ["revision"] },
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
      "required": ["rangeCount", "ranges", "mainText", "mainTextTruncated"],
      "additionalProperties": false,
      "properties": {
        "rangeCount": { "type": "integer", "minimum": 1, "description": "ranges in the whole selection" },
        "ranges": { "type": "array", "minItems": 1, "maxItems": 100,
          "description": "ranges[0] is the main range; then the others in document order, up to 100 in total",
          "items": {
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
  With `maxLength ≥ 2` the window is never empty while `from < length`, so paging always makes
  progress (`to > from` whenever `hasMore` was true).
- Paging guard: `documentId` and `revision` come together (schema `dependentRequired`).
  `documentId` ≠ open document → `wrong_document`; `revision` ≠ current → `stale_revision`;
  either way restart from 0. Revisions are only unique within one id, so both are checked — a
  New/Open between pages whose new document happens to have the same revision number is caught by
  the id. All pages of one read share one (id, revision); edits use that pair.
- The window ends at the first of: `from + maxLength`, `length`, or the token budget; then moved
  back by one if it would split a surrogate pair (never below one whole character).
- Explicit `null` for an optional field is `invalid_arguments` (same as the schema).
- Errors: `out_of_range` (`from > length`, or inside a surrogate pair), `wrong_document`,
  `stale_revision`, `busy`, `closing`.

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
  - `closing` — quit was approved; the editor is frozen. Checked first, before `busy`, for every
    tool.
  - `busy` — a controller action (Open/Save dialog, save guard, load, save in flight) is running
    or queued, the app is starting, the deadline passed (checked after resolution, right before
    dispatch), or an IME composition didn't end in 1 s.
- Applied as **one CodeMirror transaction**: `isolateHistory: "full"`, `userEvent: "input.mcp"`
  — exactly one undo step that never merges with human typing (#8).
- Dirty against the last save like any edit: title gets `•`, and the existing guards (⌘W, ⌘Q, red
  close, New, Open, Finder open; Dock quit once #7 lands) prompt as for typed text. #11 snapshots
  it once #11 lands.
- User selection is mapped through the change (CodeMirror default); the view does not scroll.
- **Agent edits are visible until saved** (ruling: direct apply stays, but never silently):
  - Marks live in a CodeMirror `StateField` of `{id, ranges}` entries, changed **only by effects**,
    never inferred from `userEvent`: `addAgentMarks({id, ranges})` (on the agent's own
    transaction), `removeAgentMarks({id})`, `clearAgentMarks`. Ranges are mapped through every
    change (`StateEffect.define({ map })` so history can map stored effects too); inserted /
    replaced text gets a `cm-agent-edit` highlight, a pure deletion a zero-width `⌫` widget.
  - **Tied to undo history** with `invertedEffects` (`@codemirror/commands`): the inverse of
    `addAgentMarks{id}` is `removeAgentMarks{id}`; the inverse of `removeAgentMarks{id}` is
    `addAgentMarks{id, ranges as they were in tr.startState}`. So undo of an agent edit removes
    exactly its marks (a replacement's restored original text is never marked), and redo restores
    them; an unrelated undo/redo never touches agent marks.
  - Verified with an in-memory probe against the repo's `@codemirror/state` 6.7.6 /
    `@codemirror/commands` 6.11.1: human prefix + agent replace `old→new` → undo → `"hold text"`,
    no marks → redo → `"new"` marked; agent insert, unrelated human edit, undo/undo/redo → the
    insert's mark follows its text exactly; agent deletion → `⌫` mapped through an unrelated human
    delete and its undo, removed by undo of the deletion, back on redo.
  - The window title shows `name.md • — edited by agent` while any mark exists.
  - `clearAgentMarks` (not added to history) is dispatched after a successful save and when the
    document becomes clean. After a save the marked text *is* the saved text; undo/redo across the
    save then only moves between saved and pre-agent states and doesn't re-mark (the `startState`
    captured for an inverse has no marks for that id) — acceptable, since nothing unsaved and
    unseen is left.
  - **Edit → Next Agent Change** (`⌥⌘]`) / **Previous** (`⌥⌘[`) scroll to and select the next
    mark, so off-screen edits are findable before saving.
  - Cost: mapping the marks per transaction is O(marks), no IPC — the keystroke-path rule holds;
    the field is empty when there are no marks.
  - Not persisted: #11 recovery restores text without marks (title marker gone) — stated in
    README.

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
2. Webview `controller.openForAgent(path, deadlineMs)`:
   1. `closing` → `closing`. Canonical path equals the open document's path → current
      id/revision with `alreadyOpen: true` (even if dirty — nothing is reloaded).
   2. `isBusy()` → `busy`; dirty → `dirty`. Record `approved = (documentId, revision)`.
   3. Read the file **outside the controller queue** (the user's ⌘S / Save As / Open are never
      held behind a slow agent read), via the size-capped read (step 3a above). Failure (missing,
      not UTF-8, not regular, too large, I/O) → `open_failed` / `not_allowed` / `too_large`,
      document untouched, **no error sheet**. A result arriving after the deadline is dropped.
   4. Then a **short swap**, queued as one controller action with no `await` inside, so it runs
      after whatever user action is in flight and is never itself slow: `closing` → `closing`;
      deadline passed → `busy` (result dropped); `(documentId, revision) ≠ approved` (the user
      typed, saved as, opened…) → `dirty` if now dirty, else `busy`. The buffer is kept, and **no Save prompt** is ever raised
      (unlike `doRead`'s typing-during-read path).
   5. Else load inside that action (decode, fresh `documentId`, #10 identity recorded as for any
      Open).

### Not in v1

`save`, `get_recent_files` (deferred per #9), resources, prompts, document-change notifications
(`listChanged` is not advertised; the tool list is static), proposal/review mode, persisting
agent-edit marks.

## Schemas and validation

- The JSON above is the **single source**: #9 stores it as `src-tauri/src/mcp/schemas/*.json`,
  serves it in `tools/list` (`include_str!`, parsed), and tests check semantic JSON equality between
  the files, the blocks in this spec and what `tools/list` returns.
- Runtime validation uses serde structs, one struct per edit variant, each
  `#[serde(deny_unknown_fields)]`, combined `#[serde(untagged)]`, plus explicit checks for what
  serde doesn't express (1–100 edits, non-empty `oldText`, `maxLength` 2–32 000, size limits).
  Optional fields use a deserializer that rejects explicit `null`, matching the schema.
  A dev-only `jsonschema` test runs a corpus of valid and invalid arguments through both the
  schema and the serde path and requires identical accept/reject decisions.

## Error codes

| Code | Retryable | Meaning |
|---|---|---|
| `not_running` | yes | Shrike not running / socket gone |
| `protocol_mismatch` | no | Shim and app versions differ — restart the MCP server |
| `not_approved` | yes, after the time in the message | Denied (backoff), global prompt limit, or approval sheet timed out |
| `busy` | yes | Starting, controller action running, deadline passed, IME composing, or text changed during an agent open |
| `closing` | no | App is quitting (checked before `busy` for every tool) |
| `invalid_arguments` | no | Schema violation or relative path |
| `too_large` | no | Over a size limit (edit text, or file > 16 MiB) |
| `wrong_document` | no | Document replaced (New/Open) since read, incl. between pages |
| `stale_revision` | yes (after re-read) | Text changed (or Reload) since read, incl. between pages |
| `out_of_range` | no | Bad offsets |
| `no_match` / `ambiguous_match` | no | `oldText` occurs 0 / >1 times |
| `overlapping_edits` | no | Resolved ranges overlap |
| `not_allowed` | no | Canonical path's extension not openable, or not a regular file |
| `dirty` | yes (after user saves) | `open_file` would discard unsaved changes |
| `user_cancelled` | yes, after the time in the message | User cancelled a path sheet, it timed out (60 s), or path-sheet backoff/cap |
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

- #9 may ship before or after #7/#11. Its README MCP section links the known limitations.
- Gate, per issue, whichever merges second does the check:
  - #7/#11 already merged when #9 lands → #9 runs the agent-edit case itself (dirty via
    `edit_document`, then Dock quit / forced termination and relaunch) and drops that README line.
  - #9 lands first → the README keeps the line, and #9's PR notes ask for the agent-edit case to
    be added to #7's/#11's acceptance; the line is dropped by that issue's PR once the case passes.
- Until both lines are gone the README says the full promise doesn't hold.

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
  identity derivation (shim detection without path equality, signer key, clientInfo sanitizing),
  lock + stale socket + pre-existing 0755 `mcp/` dir tightened, FIFO, consent queue (timeout,
  withdraw on cancel/disconnect, no grant after cancel), Deny backoff + re-prompt on the same
  connection, unsigned-only global cap (signed clients never starved), path-sheet backoff and cap
  (fake alert, fake clock), signer classification (Apple / Team / ad-hoc / unsigned on real
  binaries), regular-file and size checks, grant recording, deadline/outcome_unknown, worst-case
  message sizes with CJK / emoji / control characters.
- Rust conformance (rmcp client against the shim over in-memory pipes, fake app link):
  2026-07-28 `server/discover` → `-32022` with `supported`; `initialize` at `2025-11-25` and
  `2025-06-18` echoed; `2024-11-05` → `2025-11-25`; `tools/list` semantically equal to the schema files;
  every success validates against its `outputSchema`; every error code reaches the client as
  `isError` text; `not_running` with no socket. Schema comparisons are semantic JSON equality
  (rmcp re-serializes schema maps with sorted keys).
- TS unit (Vitest, fake host): edit resolution incl. overlapping matches, every validation error
  with no mutation, one undo step, dirty after edit, CRLF and non-BMP files, stale after typing /
  Reload, wrong_document after New/Open, `busy` while a controller action runs, deadline expiry
  (on entry, after slow resolution, after a slow read), typing during an agent open's read → `dirty`
  with buffer kept and no Save prompt, `closing` before `busy`, always-reply on exceptions, paging
  (revision and documentId mismatch incl. New/Open with an equal revision number, emoji at the
  window boundary with `maxLength` 2, token budget with CJK / emoji / control-char text), main
  range first, agent-edit marks (history-tied: replacement undo on a dirty doc leaves no mark,
  undo+redo of insert/replace/delete restores marks, unrelated undo at a deletion marker keeps it,
  cleared on save/clean, title marker, next/previous), agent open read outside the queue (slow read
  then user ⌘S runs immediately; late result dropped).
- Manual matrix: Claude Code, Cursor, Claude Desktop (versions recorded in README) × {app not
  running, Deny (+ backoff, re-prompt after expiry on the same session), Return/Escape while
  typing in another app don't approve, Full Keyboard Access on: Tab+Space and an immediate click
  on a fresh sheet don't approve, get + edit + ⌘Z, get_document on a 40 000-char Japanese file
  (no truncation warning, `hasMore` paging works), agent edit off-screen → title marker +
  ⌥⌘] finds it + marks cleared by ⌘S, edit after typing (stale), open_file with dirty buffer →
  `dirty`, symlinked `.md` → `not_allowed`, client cancels while its path sheet is pending → sheet
  disappears, nothing granted}; record the negotiated version from each client's MCP log.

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
