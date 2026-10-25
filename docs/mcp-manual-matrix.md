# MCP manual client matrix (#9)

Not run yet. Automated coverage (conformance, socket, consent policy, webview handler, end-to-end
through the real `shrike --mcp` binary) runs without a GUI or a real client; these checks need both.

Use a release build (`npx tauri build --bundles app`) and the setup lines in the README. Record the
client version and the protocol version it negotiated (from the client's MCP log: Claude Code
`claude --debug`, Cursor Output → MCP, Claude Desktop `~/Library/Logs/Claude/mcp*.log`). If a
client negotiates anything other than `2025-11-25`, stop and update the spec first.

Versions verified at design time (spec): Claude Code 2.1.302, Cursor 3.22.12, Claude Desktop 1.46388.4.

## Per client

Copy this list once per client: Claude Code, Cursor, Claude Desktop.

Client: ______ Version: ______ Negotiated: ______
Spawns the shim directly (sheet names the client) or via a shell (sheet says "launched by … — identity not verified"): ______

- [ ] App not running → tool error `not_running`; start Shrike, retry works without restarting the client
- [ ] First call shows the approval sheet without stealing focus; Dock bounces if Shrike isn't frontmost
- [ ] Return and Escape typed in another app (e.g. Terminal) while the sheet is up don't approve
- [ ] Full Keyboard Access on: Tab + Space doesn't reach Allow; a click right as the sheet appears doesn't approve (Allow disabled ~1 s); same after switching back to Shrike
- [ ] Deny → `not_approved` with two times; the same session is asked again after the first time; a restarted session is refused for 30 s, then asked
- [ ] Two sessions of the client started together each get their own sheet, one after the other
- [ ] get_document → edit_document → the edit is highlighted, title shows "— edited by agent"; ⌘Z removes text and highlight in one step; ⌘⇧Z brings both back
- [ ] Agent edit off-screen: title marker; ⌥⌘] selects it; ⌘S clears all highlights
- [ ] 40 000-character Japanese file: get_document shows no truncation warning in the client; paging with `hasMore` reaches the end
- [ ] Type in Shrike between the agent's read and edit → `stale_revision`; the agent re-reads and succeeds
- [ ] open_file with unsaved changes → `dirty`, no Save prompt
- [ ] open_file on a `.md` symlink to a non-markdown file → `not_allowed`, no sheet
- [ ] open_file on an ungranted file → Open/Cancel sheet (Cancel default); cancel the call in the client while the sheet is up → the sheet disappears, nothing granted
- [ ] Unsaved agent edit, then Dock → Quit → Save/Don't Save/Cancel prompt (#7)
- [ ] Unsaved agent edit, then `kill -9` and relaunch → recovery offers the agent's text (#11); highlights not restored

## Not covered by any client

- [ ] Claude Desktop needs a logged-in profile; Cursor `tools/call` needs a logged-in agent (spec "Supported clients").
