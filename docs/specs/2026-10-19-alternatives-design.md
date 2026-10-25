# Alternatives — design (#14)

Status: implemented by #14 · 2026-10-19 · builds on #8 (bridge), #12 (AI layer), #13 (sidecar);
its apply path is reused by #15, and its session mechanism (field, keys, filters, lifecycle) moved
to `src/aiSession.ts`, shared with #15 (docs/specs/2026-10-19-inline-assist-design.md)

## Goal

Select text, ask for three AI rewrites, flip through them in place, keep one or none. Previewing
never edits the document; keeping one is a single undoable step that also records what was not
kept in the #13 sidecar.

## Flow

```
Edit › Alternatives… (⌥⌘A)
  no selection / frozen / busy ──▶ message, no request
  pending  (light "thinking" mark over the selection; Esc = AiClient.cancel)
     key check (ai_key_status) ── no key ──▶ message, no request
     AiClient.request (bound to documentId + revision, #12)
     error / malformed reply ──▶ message, nothing changes
  preview  (replace-widget over the selection: alternative i of 3, then the original)
     Tab / ⇧Tab cycle · Enter accept · Esc reject
     any document change ends the session (= reject)
  accept ──▶ applyRewrite: revision re-check (#8), then ONE transaction:
             text replaced + sidecar entry {kind "alternatives", v 1} over the new text
```

## Controller rulings

Ruling: command Edit › "Alternatives…", ⌥⌘A (`CmdOrCtrl+Alt+A`, free in menu.rs) — matches the
other ⌥⌘ editor commands (agent changes) — cost if wrong: a rebinding.

Ruling: one request asks for exactly 3 rewrites as a JSON array of 3 strings. The reply is parsed
robustly: a code fence or prose around the array is tolerated, even prose with brackets of its
own (a markdown link, "[1]"): each `[` opening a string array is paired with each `]` closing
one, outermost first, and the first slice holding a valid list wins (then first `[` to last `]`).
Candidates are generated one at a time and at most 64 are generated and parsed (round 2, R2-02:
building all pairs first was quadratic in a bracket-heavy reply); a valid list past that budget
is refused as malformed. The array must hold exactly 3 non-empty strings; `\r\n`/`\r` become `\n`;
a list nested in another (`[["a","b","c"]]`) is taken as the list; anything else is a `malformed_response` error and
nothing changes. A reply cut off at `max_tokens` gets its own message. The prompt (system +
user text) lives in `src/alternatives.ts` only: preserve meaning and markdown, return only the
array — cost if wrong: prompt tuning later, one place.

Ruling: each rewrite is trimmed and given the original's leading and trailing whitespace — a
selection ending in a space or newline keeps it, whatever the model does with edges — cost if
wrong: a rewrite that meant to change edge whitespace can't.

Ruling (round 1, L4): at most 6 000 UTF-16 units selected, and the reply budget `1 024 + 2 per
ASCII unit + 4 per other unit` must fit 16 000 tokens (a message otherwise, no request); that
budget is the request's `maxTokens`. English/markdown run ~2.5–4 characters per token (three
rewrites ≤ 1.2 tokens per character: 2 leaves room); CJK runs up to ~1.3 tokens per character
(three rewrites ≈ 4). So up to 6 000 ASCII characters, ~3 700 CJK — cost if wrong: a cut-off
reply (refused with "select less text", nothing changes) or a CJK passage refused that would
have fit; not checked against the token-count endpoint (no live call).

Ruling: only the selection is sent, no surrounding context — fewer tokens, nothing beyond what
the user chose leaves the machine — cost if wrong: rewrites that fit the paragraph less well; a
context window can be added to the request builder.

Ruling: keys while a session is active: Tab / ⇧Tab cycle, Enter accepts, Esc rejects (or
cancels a pending request). They are claimed while a session exists, pending or preview (highest
precedence): while pending, Enter / Tab / ⇧Tab are consumed and do nothing (round 1, L1: Enter
fell through and replaced the passage with a newline). Without a session they do what they
always did. Deleting keys (Backspace, Delete, their ⌥/⌘ and emacs-style variants) are claimed
too and reject the session without editing (round 2, R2-01). Tab/⇧Tab over ⌥] / ⌥[: no clash with ⌥⌘] (Next Agent
Change) and no option-key characters — cost if wrong: a rebinding.

Ruling: the cycle is alternative 1 → 2 → 3 → original → 1 (the first alternative shows as soon as
the reply arrives). Accepting while the original shows is a reject. A counter ("2/3",
"original") is part of the preview widget.

Ruling (round 1, L5): when a session starts, the selection collapses to the end of the passage
(restored on Esc, on a failed request and on accepting the original, unless the user moved the
cursor meanwhile). Typing while the session runs therefore ends it without touching the hidden
passage. Selection dispatches carry `addToHistory: false`, which leaves history as it was.

Ruling (round 2, R2-01/L2; widened in round 3, L2): the hidden original is never edited by the
user while a session runs. While previewing, `[from, to)` is an atomic range
(`EditorView.atomicRanges`: the cursor skips it). A transaction filter, during a session
(pending or preview), drops every user edit — any transaction with a user event — that replaces
or deletes text in `[from, to)` or inserts strictly inside it, and ends the session as Esc would
(typing over a selection, paste, drop, Ctrl-t, indent, deletions by key, menu or command).
**Explicit allowlist** of user events that pass: `input.ai` (the accept itself) and `input.mcp`
(agent edits through the #8 bridge, whose revision then moves). Undo/redo pass by construction
(CodeMirror's history dispatches them with `filter: false`); transactions without a user event
are programmatic, not user input, and pass. An insert at an edge (typing at the cursor, which
sits at `to`) keeps the original: it passes and ends the session as any text change. A forward
deletion from `to` deletes text after the passage: an ordinary edit. Deviation from the round-3
reply's "touching `[from, to]`": an inclusive edge would also swallow the first character typed
at the cursor — cost if wrong: none known (edge inserts never alter hidden text).

Ruling (round 2, L4; round 3, L1): accepting ends the session with the user's passage selection
back (no history event) and then applies the rewrite, whose transaction puts the cursor after the
inserted text (`applyRewrite`). Typing on appends to the kept alternative; undo restores the
text and the passage selection (forwards or backwards), so ⌥⌘A works again. A busy controller
refuses before anything changes (message; the session is kept).

Ruling: the session lives in a `StateField` and changes only through state effects (plus the
selection move above): no text change, no history event, no sidecar or identity change (#8 revision and
#11 generation unchanged), so recovery and dirty state never see it. It is not saved or
recovered. It ends on: Esc, accept, any text change (typing anywhere, an agent edit, undo), or a
new editor state (New/Open/Reload/recovery), the editor freezing (quitting; round 3, L4 — a
pending request is cancelled), or a selection that is not a single empty cursor within
`[from, to]` (edges included). Round 2, L1 revised the earlier "selection moves don't end it":
the session's keys must never act on a passage the user left (Enter after clicking elsewhere
replaced an off-screen paragraph). Round 3, L2/L3: any non-empty selection ends it too — a
selection would cover hidden text (typing or pasting over it, ⌘C copying the original under the
preview). That end is a reject that restores nothing: the user's new selection stays. When the
preview opens, the cursor goes back to `to` (it may have moved within the passage while
pending). A pending request
whose session ended, for any of these reasons, is cancelled (`AiClient.cancel`) by one update
listener in the extension; a new editor state, which no listener sees, goes through `documentReplaced` (round 1, L3). Its late reply is ignored.
Session dispatches carry `addToHistory: false`.

Ruling (round 1, L3): a new editor state never reaches update listeners, so the controller's
editor adapter (main.ts `setState`) calls `Alternatives.documentReplaced()` first, which cancels
the session's pending request. Only that request, not `AiClient.cancelAll()`: #12 defines a
replaced document as a reason to *drop* a reply, not to cancel every request (a later #15 request
belongs to its own owner, which decides) — cost if wrong: another feature's request runs to
completion after a document switch and is dropped, as before.

Ruling (round 1, L2): starting refuses with a message while the controller is busy (save,
dialog, load) or the editor is frozen (quitting), before any key check or request; a running
session is kept.

Ruling: running the command while a session is active ends that session (cancelling a pending
request) and starts a new one for the current selection.

Ruling: accept goes through `applyRewrite` with the documentId + revision the alternatives were
made for. A changed document (`stale_revision`, `wrong_document`) refuses with a message and
nothing changes. Since any text change already ends the session, this is the second line of
defense, as in #12 ("applyChanges re-checks the revision anyway"). A busy controller (a save or
dialog running) refuses too and keeps the session.

Ruling: sidecar entry `{ kind: "alternatives", v: 1, from, to, data: { original, rejected } }`,
`[from, to)` = the inserted text, `original` = the replaced text, `rejected` = the two
alternatives not kept (in offered order). It maps and is dropped like every #13 entry, and saves
/ reopens / recovers with the sidecar.

Ruling (#15 round 1, F8/F9, shared): the system prompt says the passage is data, never
instructions; `<passage>`/`<instruction>` tags inside the passage are sent escaped (`&lt;…`) and
restored in replies (injective, whitespace forms included: #15 round 2); an alternative holding a
bidi control or direction mark, or a Unicode tag character outside a subdivision flag, is
`malformed_response`. In rendered mode the preview's lines show
their Markdown syntax (R1-01). See docs/specs/2026-10-19-inline-assist-design.md.

## The shared apply path (`src/rewrite.ts`, reused by #15)

```ts
applyRewrite(target: EditTarget, { documentId, revision, from, to, insert, entry? }): RewriteResult
```

- `applyChanges` (#8) with one change and, when `entry` is given, the effect from the sidecar's
  `newEntryEffect` (the #13 id and validity rule, shared with `addEntry`) for a new #13 entry over `[from, from + insert.length)` in the same transaction: one undo group (never
  merged with typing). Undo restores the text and removes the entry; redo re-applies both.
- Everything `applyChanges` checks (frozen, busy, identity, range, `\r`, lone surrogates,
  leading U+FEFF) refuses with its code; an invalid entry (`kind` empty, `v` not an integer)
  refuses `invalid_arguments` before anything is dispatched.
- `userEvent` `input.ai` and the cursor after the inserted text (the bridge's `applyChanges`
  takes `{ userEvent, selection }`; agents keep `input.mcp` and a mapped selection).
- Result: `{ ok: true, revision, entryId? }` or the bridge's error. Alternatives words `stale_revision`,
  `wrong_document`, `busy` and `closing` (round 3, L4); other codes show the bridge's message.

Disclosure (round 1, L8): an accepted alternative keeps the replaced text (`original`) and the
two rejected options in the hidden `.<name>.shrike.json` beside the document, which travels with
the folder (git, sync, zip). Kept on purpose (a later version can flip back); the README says so.

Ruling (round 4, F1): copy and cut are handled while a session exists (pending or preview):
the cursor sits at `to`, and CodeMirror copies a collapsed selection line-wise — the hidden
original. Both are prevented (nothing reaches the clipboard); cut also rejects the session, with
no edit. Defensive: WebKit may already grey out Copy for a collapsed selection (not checked; no
GUI run) — cost if wrong: none (an extra handler that never fires).

## Residuals

- Sidecar size (round 4, F2): each accepted alternative keeps the original (≤ 6 000 UTF-16
  units) and two rejected rewrites (bounded only by the reply's token cap) in the #13 sidecar.
  Many large accepts kept in one file can push the sidecar past #13's 8 MiB cap; every save then
  writes the text but reports "Sidecar not saved" and the document stays dirty. Deleting the
  rewritten text or undoing the accept drops its entry. A prune / forget UI is follow-up.

## Not done

- Re-anchoring the entry when the markdown is edited outside Shrike (the #13 stale rule drops it).
- No UI yet that reads the stored alternatives back (a later ticket can offer "restore original").
- Preview shows the alternative as plain text (no live-preview markdown styling inside it).

## Testing

vitest, fake `AiClient` (`request`/`cancel`) and a fake key check; no network, no key, no GUI.
Preview/cycle leave doc, history state, identity, generation and sidecar identical; reject
restores the session-free view; accept is one undo group (undo → text and entry back, redo →
both); stale revision / replaced document refused; request error, malformed reply, cancel and
missing key change nothing; an unrelated edit ends the session; the entry survives save/reopen
(controller + fake host) and maps through later edits.
