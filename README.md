# Shrike

AI-oriented markdown editor for Mac. POC stage.

## Develop

    npm install
    npx tauri dev          # run
    npm test               # TS unit tests (Vitest)
    (cd src-tauri && cargo test)

## Build

    npx tauri build --bundles app
    # → src-tauri/target/release/bundle/macos/Shrike.app

## Shortcuts

⌘N new · ⌘O open · ⌘S save · ⇧⌘S save as · ⌘/ toggle rendered/source · ⌘W close · ⌘Q quit · ⌥⌘] / ⌥⌘[ next / previous agent change · ⌥⌘A alternatives for the selection (Tab / ⇧Tab cycle, Enter keep, Esc cancel) · ⌘K inline assist on the selection (rewrite, shorten, tone, continue or your own instruction; Enter keep, Esc discard) · ⇧⌘D dim / undim the selection (marks it tentative)

## MCP (agents)

Local MCP clients can read and edit the document open in Shrike and open files in it. The client
starts `Shrike.app/Contents/MacOS/shrike --mcp` (a small stdio server, same binary); it talks to the
running app over a private socket. Shrike must be running: otherwise tools answer `not_running`
("Open Shrike and retry"); Shrike is never launched by an agent.

Setup (Shrike installed in /Applications):

- Claude Code: `claude mcp add --scope user shrike -- /Applications/Shrike.app/Contents/MacOS/shrike --mcp`
- Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` →
  `{"mcpServers":{"shrike":{"command":"/Applications/Shrike.app/Contents/MacOS/shrike","args":["--mcp"]}}}`
- Cursor: `~/.cursor/mcp.json` (or a project's `.cursor/mcp.json`, which Cursor asks you to approve),
  same `mcpServers` entry.

Tools: `get_document` (a window of the open document plus your selection; long documents are read
in pages), `edit_document` (exact-text or range edits against the revision the agent read; any
typing in between makes the edit fail as stale, so your typing always wins), `open_file` (a `.md`,
`.markdown`, `.mdown` or `.txt` file by absolute path). There is no save tool: agent edits stay in
the editor until you save.

Approval:

- The first call of each agent session shows a sheet naming the program (as macOS identifies it:
  signer and path) and what it calls itself. **Deny** is the default button (Return / Escape);
  **Allow** must be clicked, and is briefly disabled when the sheet appears or Shrike comes to the
  front. Nothing is remembered: a new session asks again; restarting Shrike clears everything.
- After a Deny, that session is asked again once the time in its error message has passed
  (1 min, doubling to 30 min); a restarted session of the same client is asked again 30 s after the
  Deny. Programs whose identity can't be verified (unsigned, ad-hoc signed, or started through a
  shell) show "identity not verified"; after 3 such denials in 5 min, further ones are refused
  without a sheet for a few minutes.
- An approved agent can open any file already opened in Shrike this session without asking; other
  files show an Open / Cancel sheet (Cancel is the default). `open_file` never replaces unsaved
  changes: it answers `dirty` instead of showing a Save prompt.

Security note: approval is consent, not authentication. Any program running as you can talk to
Shrike's socket, and one that starts the shim and then turns into a real, signed client (same
process id) is shown with that client's identity. Approve only sessions you just started.
Approved files are remembered by path for the session: a program that can write that folder can
rename another file onto an approved name and an agent then opens it without asking (a hard link
there makes Shrike ask again).

Agent edits are highlighted (deletions show ⌫) and the title says "— edited by agent" until you
save; one ⌘Z undoes one agent edit; ⌥⌘] / ⌥⌘[ jump between them. Highlights are not restored by
crash recovery. Known limitation: after undo/redo across a save, or edits during a pending save,
an agent highlight can be missing or reappear (highlights are retired by edit id + saved ranges,
not per character); the text and the dirty dot are always right.

Size and speed: the MCP server adds ~1.1 MB to the bundle (release `Shrike.app` 4.6 → 5.7 MB on
this machine's toolchain); `shrike --mcp` answers `initialize` and exits on EOF in ~10 ms warm
(370 ms on the very first launch of a new build). Nothing runs per keystroke.

Manual client checks (Claude Code, Cursor, Claude Desktop): [docs/mcp-manual-matrix.md](docs/mcp-manual-matrix.md).

## Notes

- Dim (⇧⌘D) is local: dimmed ranges and the text they cover are kept in the hidden `.<name>.shrike.json` beside the file. Reopened after an edit elsewhere, a dim moves to the nearest copy of its text, and is dropped (with a notice) only if that text is gone. A copy of the dimmed text stays in that hidden file until the next save after the passage is gone — the notice doesn't remove it, and closing without saving leaves it there (so it can be committed or synced with the folder).
- Inline assist (⌘K) sends the selected text and your instruction to Anthropic with your key; it stores nothing beside the file.
- Alternatives (⌥⌘A) sends the selected text to Anthropic with your key. Keeping an alternative stores the text it replaced and the two options you didn't keep in a hidden `.<name>.shrike.json` beside the file (with other editor state); it travels with the folder (git, sync, zip). Deleting that file while the document is closed drops it (and any other editor state kept there).

- Files with mixed line endings are normalized to their dominant ending on save.
- Crash recovery: while a document has unsaved changes, a snapshot is written at least every 2 s (typing included) to `~/Library/Application Support/dev.shrike.app/recovery/` (never next to your file). After a crash or forced quit, the next launch offers to recover it; recovered text stays unsaved until you save or discard it, and saving still checks whether the file changed on disk meanwhile. Recovery is not autosave: your file is only written when you save. Agent-edit highlights are not restored.
- Launch-to-editable (includes file load; release build, `SHRIKE_TIMING=1`, Apple M5 Pro per `sysctl machdep.cpu.brand_string`; warm runs, not cold-cache): median 400 ms small.md (2.4 KB, 5 runs), median 465 ms large.md (10 MB, 3 runs); bundle 4.3 MB.
- Known limitations:
  - Agent edits are unsaved text like typing, so Dock → Quit / logout prompts and crash recovery cover them too; that has not yet been checked by hand for agent edits (rows in the MCP manual matrix).
  - Saving replaces the file atomically, so only the permission mode is preserved (owner/group/xattrs/Finder tags and hard links are not).
  - Fenced code fences are hidden off the cursor line.

## Benchmark

Editor-stack benchmark (Tauri vs fully native) lives in `benchmark/` — see `benchmark/README.md`.

Design: docs/specs/2026-10-13-poc-editor-design.md · Plan: docs/plans/2026-10-13-poc-editor.md
