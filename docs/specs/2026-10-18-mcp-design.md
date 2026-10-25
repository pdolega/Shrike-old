# Shrike MCP server — design

Status: draft for review · 2026-10-18 · revised after review rounds 1–4 · issue #5 · implemented by #9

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
  an astral pair = 2 units → 4 bytes, plus `\\`/`\"` = 2 bytes). `get_document` reply ≤ 2 ×
  12 000 B ([Output size](#output-size)); `edit_document` request ≤ 200 000 units × 6 B ≈ 1.2 MB
  + overhead. The bridge line carrying an `open_file` file to the webview is not an MCP message
  (Tauri event, ≤ 16 MiB file). Limits are enforced before sending (`too_large`), so the cap is
  never hit in normal operation; a line over the cap is a protocol violation and closes the
  connection.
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
  wall-clock ms: now + 5 s for every op; for `open_file` the Rust-side file read, bounded by its
  own 10 s timeout → `open_failed`, happens before the request is sent).
- The webview **checks `deadlineMs` immediately before mutating** — i.e. after its only `await`
  (the IME wait) and after edit resolution, in the same synchronous block as the
  `dispatch`/`load`; past it → reply `busy`, no mutation. `open_file` has no await in the webview
  at all: Rust has already read the file, and `openForAgent` checks and swaps synchronously.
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
  - **Deny** is per connection: that connection is denied until its backoff expires (1 min,
    doubling per further Deny on the same connection, cap 30 min); calls meanwhile get
    `not_approved` at once; the first call after expiry prompts again.
  - **Restart window per identity key:** after a Deny, a *new* connection with the same key gets
    `not_approved` without a sheet for 30 s (anti-nag), then is asked normally. Connections whose
    sheet was already queued before the Deny are not affected — they keep their place. The message says
    exactly this: "Denied in Shrike. This session will be asked again after HH:MM:SS; a restarted
    session of this client will be asked from HH:MM:SS." README says the same. App restart resets
    everything.
  - **Same-key connections queue, never reject:** several sessions of one client (e.g. three
    Claude Code sessions, all key `team:Q6L2SF6YDW:com.anthropic.claude-code`) each get their own
    sheet, one after another through the consent queue. No "one pending per key" rule.
  - **Global cap, unverified identities only:** Deny or expiry outcomes of keys starting
    `unsigned:` (unsigned, ad-hoc, unverified launcher — see [Client identity](#client-identity))
    are counted app-wide; ≥ 3 in 5 min → further first calls from such keys get `not_approved`
    without a sheet: "Too many denied approval requests from unverified programs; retry after
    HH:MM". Allowed sheets never count. Team-signed clients are never subject to it, so several
    real Claude Code / Cursor sessions starting together each get a sheet. Rationale: unverified
    keys are trivially changed (copy to a new path, new launcher), Team keys aren't.
  - Same-user processes are not a security boundary on macOS (pid reuse, ptrace, an attacker
    running the real client); this is consent, not authentication.
    - Accepted residual (#9 review): a same-user program can spawn the shim, then `exec` the real
      client (a process keeps its pid across `exec`) while a forked sibling drives the shim's
      stdio; the sheet then shows the real client's verified Team identity. Pinning identity at
      connect doesn't close it (the parent can `exec` before the shim connects).
    - Accepted residual (#9 review): grants are keyed by canonical path, not by file identity. A
      same-user program that can write the directory can put another file under a granted name;
      by hard link this re-prompts (a file with other names never reuses a grant), by rename it
      does not. Keying grants by (device, inode) would re-prompt after every atomic save,
      Shrike's own included (temp file + rename changes the inode).
  - Approval is shown and recorded in Rust; the webview has no API to approve.
  - Concurrent first calls on one connection wait for the same decision.
- **Client identity.** <a id="client-identity"></a>
  - Peer pid from the kernel (`peer_cred()`). The peer **is the shim** iff its argv (kernel,
    `sysctl KERN_PROCARGS2`) is `[_, "--mcp"]` **and** it carries Shrike's code-signing identifier
    (`SecCodeCopyGuestWithAttributes` + `SecCodeCopySigningInformation`) — or, for unsigned/ad-hoc
    dev builds, its executable's file name equals ours. Not an exact-path compare: a translocated
    or second copy of Shrike is still recognised. If the peer is the shim, the client is the shim's
    parent (`proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid`); else the peer itself, labelled "connected
    directly". Verified: Claude Code 2.1.302 spawns its MCP server directly (the server's parent
    is the `claude` binary, no shell in between).
  - **Launchers lend no identity.** If that client process is pid 1 (orphaned / double-forked) or
    classifies as **Apple platform** (`/bin/sh`, `zsh`, `bash`, `env`, `xargs`, Terminal…), it is a
    launcher, not a client: shown as "launched by `<name>` — identity not verified", keyed
    `unsigned:launcher:<canonical exe path>`, and counted by the unverified global cap. No ancestor
    walk: walking up would lend a terminal app's identity to anything run in it. A real client that
    spawns the shim through a shell is therefore shown as unverified — honest, and recorded in the
    manual matrix. Apple-platform classification is never shown as a trust label for a client.
  - **Signer classification** (Security.framework on the client's `SecCode`, validated with
    `SecCodeCheckValidity` against a requirement — never by field presence alone):
    1. satisfies `anchor apple` → **Apple platform** (e.g. `/bin/sleep`, id `com.apple.sleep`) —
       treated as a launcher (above);
    2. else satisfies `anchor apple generic and certificate leaf[subject.OU] = <TeamIdentifier>`
       (Team ID from `SecCodeCopySigningInformation(code, kSecCSSigningInformation, …)` — the Team
       ID is a "signing" key, absent with default flags; verified on Claude Code 2.1.302: default
       flags → no Team ID, `kSecCSSigningInformation` → `Q6L2SF6YDW`) → **Team** (Developer ID /
       App Store);
    3. else signing flags (`kSecCodeInfoFlags`) contain `kSecCodeSignatureAdhoc` (0x2) →
       **ad-hoc** (e.g. Homebrew `node`: identifier `node-5555…`, `flags=0x2(adhoc)`, fails
       `anchor apple generic` — verified with `codesign`); ad-hoc identifiers are self-chosen;
    4. else **unsigned**.
  - Shown: display name — outermost `.app` bundle name; else, for Team/Apple-signed code, the
    signing identifier (Claude Code's executable is a file named `2.1.302`); else the executable
    file name — **plus the full canonical executable path** (`proc_pidpath`, middle-truncated to
    120 chars) **plus the signer**: "Developer ID, Team X", "launched by `<name>` — identity not
    verified", "ad-hoc signed — identity not verified", "unsigned — identity not verified".
  - Identity key: `team:<team-id>:<signing-id>` (Team) — can't be forged by copying; otherwise
    `unsigned:<canonical exe path>` (unsigned, ad-hoc) or `unsigned:launcher:<canonical exe path>`
    (pid 1 / Apple platform) — bypassable, which is why the unverified global cap exists.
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
    `user_cancelled` with the retry time, no sheet. Plus, per connection, ≥ 5 Cancel/expiry
    outcomes in 10 min → further path sheets on that connection are refused (`user_cancelled`,
    "Too many declined open requests; retry after HH:MM"). Approved (Open) sheets never count, so
    opening many files one by one is never blocked.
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
  3a. **Open once, then only use that descriptor** (check and read the same file):
     `open(canonical, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)` — a symlink swapped in at
     the last component fails (`ELOOP`) → `not_allowed`; `fcntl(F_GETPATH)` on the descriptor must
     equal `canonical` (catches a swapped directory component) → else `not_allowed`; the extension
     check (3) is applied to that path; `fstat` must show a **regular file** (not a FIFO, socket,
     device or directory) → else `not_allowed`, size ≤ **16 MiB** (`benchmark/corpus/large.md` is
     10 MB) → else `too_large`. The descriptor is kept for the read.
  4. Already granted (#6, canonical path) → read. Else a path sheet (via the consent queue):
     “**com.anthropic.claude-code** — `<full exe path>` wants to open `/canonical/path.md` in
     Shrike.” —
     **Cancel** (default) / **Open**. Open records an MCP grant (read + write, exact canonical
     path, app-session lifetime) in the #6 table.
  5. Rust reads **from the descriptor opened in 3a** (never by path again), at most 16 MiB + 1
     bytes on a blocking thread with a 10 s timeout: more → `too_large` (the file grew); not UTF-8,
     I/O error or timeout → `open_failed`. A swap of the path after 3a cannot change what is
     read: the user consented to, and Shrike reads, the file that was checked.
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
  same JSON (2025-11-25 SHOULD for backwards compatibility). `get_document` output is bounded in
  bytes ([Output size](#output-size)).
- **Error:** `isError: true`, one text item `"<code>: <message>"`, no `structuredContent` (so no
  client validates an error against `outputSchema`).
- Argument errors (schema violations, limits) are tool errors `invalid_arguments` / `too_large`
  (2025-11-25: lets the model self-correct); unknown tool name → JSON-RPC `-32602`.

Server `instructions` (sent in `initialize`): “Shrike edits one open markdown document. Call
get_document first; it returns a window from `from` (default 0; at most 16 000 characters and
about 12 KB of JSON, so fewer characters for non-Latin text) — page with `from = to` of the
previous reply while `hasMore` is true,
passing the first page's `documentId` and `revision` on every later page; on stale_revision or
wrong_document start again from 0. Offsets are only valid for the document and revision they
were read at. If a reply looks cut off by your client, call again with a smaller maxLength. Pass
documentId and revision to edit_document. Prefer oldText/newText edits with enough context to be
unique. On stale_revision, call get_document again. Edits are not saved to disk — the user
saves. While a file is open in Shrike, edit it through these tools, not by writing the file.”

### Limits

| Limit | Value | Over it |
|---|---|---|
| `get_document` window | ≤ `maxLength` (default 16 000) units **and** ≤ 12 000 B serialized result | (paging) |
| `get_document` window (`maxLength`) | 2–32 000 units | `invalid_arguments` |
| `selection.ranges` returned | first 100 (+ `rangeCount`) | truncated, `rangeCount` tells |
| `selection.mainText` | first 2 000 units (+ `mainTextTruncated`) | truncated |
| `edit_document` edits | 1–100 | `invalid_arguments` |
| `edit_document` Σ(`oldText` + `newText` + `insert`) | 200 000 units | `too_large` |

**Output size.** <a id="output-size"></a> Claude Code 2.1.302 truncates an MCP result when its
text blocks exceed `MAX_MCP_OUTPUT_TOKENS` (default 25 000 tokens; a character estimate, then a
real token count — read from its bundled code). Shrike can't count Claude's tokens, so the bound
is on bytes, which is exact and tokenizer-independent to compute:

- `get_document` stops the window so that the **serialized result JSON (one copy, serde_json
  rules, including `mainText`, selection and metadata) is ≤ 12 000 bytes**: `mainText` first
  (≤ 2 000 units), then window characters are added while the exact escaped byte count fits
  (ASCII 1 B, `"`/`\\`/`\n`/`\t`… 2 B, other C0 6 B, U+0080–07FF 2 B, other BMP 3 B, a
  surrogate pair 4 B). A lone surrogate (invalid UTF-16 in the buffer) is sent as U+FFFD (3 B),
  since serde_json rejects it. Both copies together: ≤ 24 000 B.
- **Assumption, not a guarantee:** with a byte-level BPE tokenizer every token covers ≥ 1 byte, so
  tokens ≤ bytes and 24 000 B stays under 25 000 tokens even if a client counted both copies.
  Claude's tokenizer isn't published; this is best-effort. Recovery if a client does cut a reply:
  the `instructions` tell the agent to retry with a smaller `maxLength`, and every page is
  self-contained (`from`/`to`/`hasMore`/`documentId`/`revision`).
- Checked by tests on the actual serialized `CallToolResult` (not an estimator) with adversarial
  content (high-entropy ASCII, code with many quotes/backslashes, CJK, rare BMP and astral
  characters, emoji, C0 controls), and by a manual-matrix row with a 40 000-char Japanese file in
  Claude Code.
- The window always includes at least one whole character, so paging progresses; `to` / `hasMore`
  report where it stopped. English prose ≈ 11 500 characters per page.
- Edit size bounds keep every bridge message under the 2 MiB cap.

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

- Paging guard: `documentId` and `revision` come together (schema `dependentRequired`).
  `documentId` ≠ open document → `wrong_document`; `revision` ≠ current → `stale_revision`;
  either way restart from 0. Revisions are only unique within one id, so both are checked — a
  New/Open between pages whose new document happens to have the same revision number is caught by
  the id. All pages of one read share one (id, revision); edits use that pair.
- The window ends at the first of: `from + maxLength`, `length`, or the 12 000 B output bound;
  then moved back by one if it would split a surrogate pair — but never below one whole character
  (with `maxLength ≥ 2` a whole pair always fits), so `to > from` whenever `from < length` and
  paging always makes progress.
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
    `ambiguous_match`. Counting stops at the second occurrence (more could take minutes on
    repetitive text), so the message says "more than once", not a count (#9 review).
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
  it like typed text (crash recovery).
- User selection is mapped through the change (CodeMirror default); the view does not scroll.
- **Agent edits are visible until saved** (ruling: direct apply stays, but never silently):
  - Marks live in a CodeMirror `StateField` of `{id, ranges}` entries; each range is
    `{from, to, kind}` with `kind` `"text"` (inserted/replaced text, `cm-agent-edit` highlight) or
    `"del"` (pure deletion, zero-width `⌫` widget). The field changes only by effects and by
    mapping, never by inspecting `userEvent`: `addAgentMarks({id, ranges})` (on the agent's own
    transaction, via #8's `applyChanges` `effects` parameter), `setAgentMarks({id, ranges})`
    (replace an id's ranges; `[]` removes it), `retireAgentMarks` / `clearAgentMarks` (below). Mapping: a `"text"` range maps
    with `from` assoc +1 / `to` assoc −1 and is dropped when it becomes empty (a human deleted
    that agent text); a `"del"` point maps with assoc −1 and persists; an id with no ranges left is
    removed. Effects define `map`, so history maps stored effects through later changes. A human
    edit *inside* agent text keeps the surrounding mark (the whole span stays highlighted).
  - **Tied to undo history** with `invertedEffects` (`@codemirror/commands`). For a transaction
    `tr`, the inverse effects are:
    - for each `addAgentMarks{id}` / `setAgentMarks{id}` in `tr`: `setAgentMarks{id, ranges in
      tr.startState}` if the id existed there, else `setAgentMarks{id, []}`;
    - for **any other change that touches a mark** (`tr.changes.touchesRange` over the mark's
      ranges in `tr.startState`): `setAgentMarks{id, exact ranges in tr.startState}`.
    So undo restores the exact prior mark state whenever text under or next to a mark changed —
    including a human deletion of agent text (undo brings the highlight back, not a `⌫`) — and
    redo re-applies the change and its mapping; undo of an agent edit removes exactly its marks (a
    replacement's restored original text is never marked), and redo restores them.
  - Verified with an in-memory probe against the repo's `@codemirror/state` 6.7.6 /
    `@codemirror/commands` 6.11.1 (all checks pass): agent inserts `ABC` → human deletes it (no
    mark) → undo → `ABC` marked → undo agent → none → redo → `ABC` marked → redo human delete → none
    → undo → `ABC` marked; human overwrites `B` inside it → undo → exactly `ABC`; human prefix +
    agent replace `old→new` → undo → `old` unmarked → redo → `new` marked; agent deletion → `⌫`
    kept through an unrelated human delete and its undo, removed by undo of the deletion, back on
    redo.
  - The window title shows `name.md • — edited by agent` while any mark exists.
  - Two clearing effects, neither with an inverse:
    - **Save → `retireAgentMarks(marks)`**, `marks` = the current marks (id + ranges) of the agent
      edits marked in the written snapshot: clears those marks and records, per id, exactly the
      saved text ranges and deletion points in the field state. They map through later changes
      like marks, except that text inserted by a later change is never saved text: a saved span
      is split around every insertion inside it. A later `add`/`setAgentMarks` of that id (e.g.
      replayed by undo/redo across the save) marks only what lies outside its saved ranges and
      saved deletion points; other ids — every fresh agent edit — are never affected. A change
      that touches saved ranges gets an inverse effect restoring them, so deleting saved agent
      text and undoing never re-marks it. Unsaved agent text — an edit undone before the save or
      redone during it, a part of a partly saved edit deleted before the save and restored by
      undo, a fresh agent edit inside or at the place of saved agent text — stays marked; nothing
      unsaved and unseen is left (#9 review rounds 3–4 and verification). Cost: mapping the saved
      ranges per transaction is O(saved ranges of this document).
    - **Known limitation (#9 verification re-check):** marks are retired by edit id + the ranges
      a save wrote, not per character against the last saved state. After undo/redo across a
      save, or edits during a pending save, an agent highlight (or ⌫) can be missing or reappear
      (e.g. a saved agent deletion whose point undo moves back; text restored into the buffer
      while the write is pending; text saved earlier but left out of a later save). Highlights
      never affect what is written: the text, the dirty dot and every save/close guard are always
      right. Exact per-character tracking is left to a later issue.
    - **Document becomes clean (not by saving) → `clearAgentMarks`**: clears the visible marks but
      retires nothing, so the undo/redo inverse effects still restore them when the text becomes
      unsaved agent text again (agent edit on a clean doc → ⌘Z → clean → ⌘⇧Z → marked again).
    - Probe-verified (same probe, extra cases): agent `ABC` + adjacent human `d` → save → undo `d`
      → no mark; clean doc + agent `bar` → undo → clean-clear → redo → `bar` marked.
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

1. Rust, outside the webview FIFO: path checks, open-once descriptor, consent and the read from
   that descriptor, as in [Permissions](#permissions) steps 1–5. Errors map directly:
   `invalid_arguments`, `open_failed`, `not_allowed`, `too_large`, `user_cancelled`. The read
   never touches the controller, so the user's ⌘S / Save As / Open are never held behind it.
2. Rust sends the webview `{op: "open_file", args: {path: canonical, text}}` through the FIFO
   (5 s deadline). Webview `controller.openForAgent(path, text, deadlineMs)` is **fully
   synchronous** — no `await` between its checks and the swap, so no user action (typing, Save,
   Save As, Open) can interleave:
   1. `closing` → `closing`. `path` equals the open document's path → current id/revision with
      `alreadyOpen: true` (even if dirty — nothing is reloaded; the read text is discarded).
   2. `isBusy()` (any controller action running or queued, e.g. a Save As dialog) → `busy`;
      dirty → `dirty`; deadline passed → `busy`.
   3. Else load (decode, fresh `documentId`, #10 identity recorded as for any Open). The buffer is
      only ever replaced when clean and idle, and **no Save prompt or error sheet** is ever raised
      (unlike `doRead`'s typing-during-read path).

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
| `not_approved` | yes, after the time in the message | Denied (per-connection backoff, or 30 s restart window per key), unverified-identity cap, or approval sheet timed out |
| `busy` | yes | Starting, controller action running or queued, deadline passed, or IME composing |
| `closing` | no | App is quitting (checked before `busy` for every tool) |
| `invalid_arguments` | no | Schema violation or relative path |
| `too_large` | no | Over a size limit (edit text, or file > 16 MiB) |
| `wrong_document` | no | Document replaced (New/Open) since read, incl. between pages |
| `stale_revision` | yes (after re-read) | Text changed (or Reload) since read, incl. between pages |
| `out_of_range` | no | Bad offsets |
| `no_match` / `ambiguous_match` | no | `oldText` occurs 0 / >1 times |
| `overlapping_edits` | no | Resolved ranges overlap |
| `not_allowed` | no | Canonical path's extension not openable, not a regular file, or the path changed (symlink / directory swap) between canonicalize and open |
| `dirty` | yes (after user saves) | `open_file` would discard unsaved changes |
| `user_cancelled` | yes, after the time in the message | User cancelled a path sheet, it timed out (60 s), or path-sheet backoff / declined-sheet cap |
| `open_failed` | no | Path missing, file unreadable, not UTF-8, or read timed out (10 s) |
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

Binary path: `/Applications/Shrike.app/Contents/MacOS/shrike` (name confirmed from the built
bundle in #9).

- Claude Code: `claude mcp add --scope user shrike -- /Applications/Shrike.app/Contents/MacOS/shrike --mcp`
- Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` →
  `{"mcpServers":{"shrike":{"command":"/Applications/Shrike.app/Contents/MacOS/shrike","args":["--mcp"]}}}`
- Cursor: `~/.cursor/mcp.json` (or a project's `.cursor/mcp.json`, which Cursor asks to approve),
  same `mcpServers` entry.

## Testing (done in #9)

- Rust unit: bridge codec and caps, version mismatch, forged `hello` fields ignored, peer
  identity derivation (shim detection without path equality, shim under `/bin/sh -c` and
  orphaned → unverified launcher, signer key, clientInfo sanitizing), lock + stale socket +
  pre-existing 0755 `mcp/` dir tightened, FIFO, consent queue (timeout, withdraw on
  cancel/disconnect, no grant after cancel, same-key sessions each get a sheet in turn),
  per-connection Deny backoff + re-prompt + 30 s restart window, unverified-only global cap (Team
  clients never starved), path-sheet backoff and declined-only cap (fake alert, fake clock), signer
  classification with `kSecCSSigningInformation` on real binaries, open-once descriptor (symlink
  swapped in before open → `not_allowed`, directory component swapped → `not_allowed`, file
  replaced by a symlink after the check and before the read → the checked file's content is read),
  regular-file and size checks, grant recording, deadline/outcome_unknown, exact serialized
  `get_document` size ≤ 12 000 B for adversarial content.
- Rust conformance (rmcp client against the shim over in-memory pipes, fake app link):
  2026-07-28 `server/discover` → `-32022` with `supported`; `initialize` at `2025-11-25` and
  `2025-06-18` echoed; `2024-11-05` → `2025-11-25`; `tools/list` semantically equal to the schema files;
  every success validates against its `outputSchema`; every error code reaches the client as
  `isError` text; `not_running` with no socket. Schema comparisons are semantic JSON equality
  (rmcp re-serializes schema maps with sorted keys).
- TS unit (Vitest, fake host): edit resolution incl. overlapping matches, every validation error
  with no mutation, one undo step, dirty after edit, CRLF and non-BMP files, stale after typing /
  Reload, wrong_document after New/Open, `busy` while a controller action runs, deadline expiry
  (on entry, after slow resolution), `openForAgent` (clean → load; dirty → `dirty`; Save / Save As
  / Open dialog in flight → `busy`; same path → `alreadyOpen`; never a Save prompt or error
  sheet), `closing` before `busy`, always-reply on exceptions, paging (revision and documentId
  mismatch incl. New/Open with an equal revision number, emoji at the window boundary with
  `maxLength` 2, byte bound with CJK / emoji / control-char text), main range first, agent-edit
  marks (history-tied, the probe's cases: human delete of agent text then undo/redo, overwrite
  inside agent text then undo, replacement undo on a dirty doc, undo+redo of insert/replace/delete,
  unrelated undo at a deletion marker, save retires ids so undo across a save never re-marks,
  clean-clear then redo re-marks, title marker, next/previous).
- Manual matrix: Claude Code, Cursor, Claude Desktop (versions recorded in README; also record
  whether the client spawns the shim directly — sheet shows the client — or via a shell — sheet
  shows "launched by … not verified") × {app not running, Deny (+ backoff, re-prompt after expiry
  on the same session, restarted session asked after 30 s), two sessions of one client each get a
  sheet, Return/Escape while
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
