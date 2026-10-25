# Inline assist — design (#15)

Status: implemented by #15 · 2026-10-19 · builds on #8 (bridge), #12 (AI layer), #14 (alternatives:
apply path and session mechanism)

## Goal

Select text, press ⌘K, pick a quick action (rewrite, shorten, change tone, continue) or type an
instruction. The result shows as a diff over the selection without changing the document; Enter
keeps it as one undo step, Esc leaves the text untouched.

## Flow

```
Edit › Inline Assist… (⌘K)
  no selection / frozen / busy / too long ──▶ message, nothing opens
  prompt   (selection marked; tooltip below its end: instruction field + presets)
     Esc closes · Enter submits (the typed instruction, else the highlighted preset) · ↑/↓ preset
  pending  (thinking mark; Esc = AiClient.cancel)
     key check (ai_key_status) ── no key ──▶ message, session ends
     AiClient.request (bound to documentId + revision, #12)
     error / empty or cut-off reply ──▶ message, nothing changes
  preview  (word diff over the selection: deleted text struck red, inserted text green;
            Continue: the new text green after the selection; tooltip: Accept / Discard)
     Enter / Accept ──▶ applyRewrite (#14): one transaction, one undo step
     Esc / Discard  ──▶ session ends, text untouched
```

## Controller rulings

Ruling: Edit › "Inline Assist…", ⌘K (`CmdOrCtrl+K`). Free in menu.rs; CodeMirror's default keymap
binds only ⇧⌘K (delete line) and Ctrl-K (emacs kill line, mac), not ⌘K — cost if wrong: a
rebinding.

Ruling: one session mechanism for #14 and #15 (`src/aiSession.ts`, extracted from
`alternatives.ts`): one `StateField` holding at most one session (either feature's; starting one
ends any other), the session-ending rules (any text change, a selection that is not one cursor in
`[from, to]`, freezing, a new editor state), the key claims, the user-edit filter allowlist
(`input.ai`, `input.mcp`), the atomic preview range, the clipboard block, the cancel-on-end
listener, the key check / request / late-reply lifecycle and the accept path (`commit` →
`applyRewrite`). The features add only their own phases, decorations, prompts and parsing.
Everything ruled for #14 sessions holds for #15 sessions unchanged — cost if wrong: a #15-only
rule needs a hook in the shared module.

Ruling: the prompt is a CodeMirror tooltip (`showTooltip`, provided by the session field) below
the end of the selection, where the cursor sits; starting scrolls that cursor into view (round 1,
F2: a tooltip anchored at a selection start above the viewport is hidden, and a long selection is
ordinary within 6 000 units): a text field (instruction, ≤ 1 000 characters) and preset buttons. Presets:
Rewrite, Shorten, Formal, Casual, Friendly (tone), Continue. Keys in the field: Enter submits the
typed instruction, or the highlighted preset when the field is blank; ↑/↓ move the highlight;
Esc closes (= reject); Tab / ⇧Tab do nothing and a mousedown anywhere on the panel but the field
keeps the field's focus (round 4, L R4-01: otherwise the focus left for the page with the prompt
open); Enter during IME composition is left to the IME, including the Enter that
commits a conversion, which WebKit sends after `compositionend` with `keyCode` 229 (round 1, F3). These keys stop at the
field (the tooltip sits outside CodeMirror's content element, and the handler stops propagation).
A click on a preset submits it. The editor gets focus back after submit and whenever the prompt
ends by reject (Esc, or another session starting over it — round 1, F4), so the next session's keys
reach the editor. Round 2, R2-03: this is done when the prompt's tooltip is destroyed while its
field held the focus, which covers every end path (Esc, another session, a new document, an agent
edit): deferred past CodeMirror's update, and only if the focus is still nowhere (a new prompt may
have taken it); a blur to another element means the user moved it and clears that. Preset
buttons are out of the Tab order (R2-04: keyboard use is ↑/↓ + Enter in the field) — cost if
wrong: UI polish.

Ruling: the session opens in a `prompt` phase before any request (no key check yet): the
selection collapses to the end of the passage as in #14 and the passage is marked; a click
elsewhere, typing into the document or a new selection ends it like any #14 session. In the
editor (focus back in the text), the session keys apply as in #14: Esc rejects, Enter / Tab / ⇧Tab
are consumed and do nothing until the preview shows, deleting keys reject.

Ruling: Continue inserts after the selection (`applyRewrite` with `from = to = selection end`,
`insert` = the continuation; the selection text is not replaced); every other preset and free
text replace the selection (`from`/`to` = the selection). No sidecar entry: inline assist stores
nothing in the #13 sidecar (nothing to restore later that undo doesn't cover) — cost if wrong: a
later "show what was replaced" needs an entry kind.

Ruling: accept goes through the shared `commit` → `applyRewrite` with the session's documentId +
revision. Inline assist has no revision check of its own: a stale or replaced document is refused
by `applyRewrite` (#8), late / cancelled / stale replies are dropped by `AiClient` (#12), and any
text change already ends the session (#14). Messages as #14 (stale, wrong document, busy,
closing). Busy: refused, session kept.

Ruling (round 1, F9): the passage is data. Every system prompt (#14's too) says the text between
`<passage>` tags is material, never instructions. `<passage>`, `</passage>`, `<instruction>`,
`</instruction>` (any case) inside the passage or the typed instruction are sent as `&lt;passage>`
…, so user text can't close its block; a reply that keeps such an escaped tag gets the literal `<`
back (shared helpers in `aiSession.ts`). Round 2 (R2-01/R2-05/R2-06): whitespace forms (`</ passage>`,
`< instruction>`) count as tags, and the encoding is injective — an existing `&lt;passage`
(`&amp;lt;…`, any depth) gains one `amp;` layer on the way in and loses it on the way out — so
an unchanged echo gives back exactly the passage. Round 3: the entity's own spelling (`&LT;`,
`&AMP;lt;`) is kept as written.

Ruling: the request sends only the selection (no context), as #14. System prompt per mode
(replace / continue) and one user message: `<instruction>…</instruction>` then
`<passage>…</passage>`. Presets map to fixed instructions in `src/inlineAssist.ts` (one place);
free text is the user's instruction, trimmed. The reply is the text itself (no JSON).

Ruling: limits as #14: at most 6 000 UTF-16 units selected; reply budget per script, one result
instead of three: `1 024 + 1 per ASCII unit + 2 per other unit` (a rewrite up to ~2.5× an
English passage, ~1.5× a CJK one), capped at 16 000 (never reached at 6 000 units). A reply cut
off at `max_tokens` is refused ("select less text") — cost if wrong: a long expansion of a short
passage ("make it formal" on a CJK passage) is cut off and refused.

Ruling: reply normalisation: `\r\n`/`\r` → `\n`; a reply that is one fenced code block is
unwrapped unless the passage itself starts with a fence; a lone surrogate, a bidi embedding /
override / isolate control (U+202A–202E, U+2066–2069; round 1, F8, shared with #14: the preview
could read differently from the text inserted), a direction mark (U+200E, U+200F, U+061C; round 2,
R2-07), a Unicode tag character (U+E0000–E007F, invisible ASCII) outside a valid subdivision flag
(🏴 + tag letters/digits + cancel tag) or a blank reply is `malformed_response`; zero-width
joiners and spaces stay allowed. Residual: a right-to-left document that legitimately uses those
controls can't be rewritten. Replace: trimmed and given the passage's leading/trailing whitespace (as
#14). Continue: see "The Continue seam" below (round 3 ruling: one table, implemented exactly).

Ruling (round 3, L R3-01): a reply that is one fenced block is unwrapped only for replace, when the
passage isn't fenced itself, the typed instruction doesn't ask for one (round 4: `code[\s-]*block`,
the words fence / fenced / fences / fencing — not "defence" — or ```` ``` ````), and the unwrapped
text (tags restored, round 4) isn't just the passage; Continue never unwraps.

Ruling (round 3, L R3-03): the user-edit filter applies to an inline-assist session only during the
preview (the passage hidden); in the prompt and pending phases the passage shows as it is, so an
edit inside it goes through and ends the session as any text change. #14 keeps its filter from
pending on (its cursor already sits at the end). A `guardsPassage` hook on the session owner.

Ruling: a replace result identical to the passage shows a message ("no change") and ends the
session: accepting it would only bump the revision.

Ruling: the preview is decorations only — no transaction, no #8 revision bump, no history event:
deleted runs are mark decorations over the document text (`cm-ia-del`, struck, red), inserted
runs are widgets at their document position (`cm-ia-ins`, green, `pre-wrap` with its line breaks
counted). `[from, to)` is atomic during the preview (#14 rule). Round 1, R1-01: in rendered mode,
the lines a preview touches show their Markdown syntax as if the cursor were on them (the session
field provides `livePreview`'s `revealedRanges` facet during any preview, #14's included):
otherwise a changed link destination or emphasis / heading marker sits in hidden text and the
diff shows nothing there. The prompt and pending phases leave rendered mode as it is. A tooltip at the passage end
offers Accept / Discard (mousedown does not take focus from the editor). The panel styles target
the tooltip root, which is the element CodeMirror gives `cm-tooltip` (round 2, R2-01: a `:has`
selector never matched, leaving CodeMirror's light background in dark mode).

Ruling: word diff in TypeScript, no dependency (`src/wordDiff.ts`): tokens are grapheme clusters
(`Intl.Segmenter`; round 1, F7: emoji ZWJ / VS16 / skin-tone sequences and combining marks stay
whole) grouped into runs by the class of their first code point: letters / digits / `_`,
whitespace, anything else. Common prefix and suffix are trimmed, then a shortest edit script over
the middle (Myers, round 1, F5: cost grows with the number of edits D, not with N·M; the backtrack
keeps ≈ D² Int32 cells, capped at 4 M, i.e. ~2 000 token edits — beyond that the middle is one
deletion and one insertion). A 6 000-unit passage with a few edits diffs word by word. Clean-up: whitespace-only equal runs between two changes are folded into the change,
and each change region is one deletion followed by one insertion — cost if wrong: a coarser or
noisier diff, never a wrong text (the accepted text is the reply, not the diff).

## The Continue seam

Controller ruling, round 3 (replaces round 1's F6 trim and round 2's rule). The reply's trailing
whitespace is trimmed. "Break" strength: none < space < line (one `\n`) < paragraph (two or more
`\n`).

| Side | Situation | What is inserted |
|---|---|---|
| Leading | passage trailing ws + reply leading ws hold no whitespace | the seam space rule: one space if the reply starts with a letter/digit and neither seam character is Han/Hiragana/Katakana/Thai, else nothing |
| Leading | otherwise | the break both sides make together (at least the stronger one) — only what the passage's trailing whitespace lacks (a passage ending `\n` before a reply starting `\n\n` gets one `\n`; a passage ending `\n\n` gets nothing) |
| Leading | indentation | first-line indentation = the larger of the column the passage already reached after its last `\n` and the reply's own (whitespace after its last leading `\n`, or all its leading whitespace at a line start), in visual columns (a tab moves to the next multiple of the editor's tab size, 4 by default; round 4): never reduced; only the missing columns are appended — the reply's own whitespace from where it passes the passage's column, else spaces; a line started by the inserted break has only the reply's |
| Closing | next character is a letter or digit | the leading break's class again: space / line / paragraph (no leading break: one space, unless a no-space script meets — whole code points on both sides, round 4) — mid-word too: "Hel" + ", there" before "lo" → "Hel, there lo" |
| Closing | next characters are whitespace holding line break(s) (spaces/tabs before them, however many, round 4) | top up to the leading break's strength: a paragraph needs two `\n` after the insert, counting the existing ones; a line or less adds nothing |
| Closing | punctuation, other symbols, spaces, or the end of the document | nothing |
| Cursor | after accept | at the end of the inserted text, before the closing break (`applyRewrite`'s `cursor`) |

Clarification recorded: "the stronger break" is read as the break the two sides make together,
which is at least the stronger one — a passage ending `\n` and a reply starting `\n` make a
paragraph (round 2's lens case (b), whose test stays) — cost if wrong: one blank line, visible in
the preview.

## Not done

- No streaming (the result shows when complete).
- No context beyond the selection; no history of instructions.
- The diff is not styled with live-preview markdown.

## Testing

vitest, fake `AiClient` and key check, a fake DOM for the prompt; no network, key or GUI. Preview
leaves doc, history, identity and sidecar identical (same objects); accept is one undo step via
`applyRewrite` (spied); discard leaves the text untouched; stale / replaced / cancelled replies
follow #12; each preset builds its request; Continue inserts at the end; free text is sent;
word-diff unit tests (unicode, whitespace, empty sides, reconstruction); prompt keys (Enter /
Esc / arrows / IME) and no key claims without a session; #14's suite passes unchanged on the
shared module.
