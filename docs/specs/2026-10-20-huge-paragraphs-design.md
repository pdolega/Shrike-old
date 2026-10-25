# Huge paragraphs (#19)

Typing in one very long paragraph must stay fast. `@lezer/markdown`'s inline parse is
superlinear in the length of one inline section, and an edit re-parses the whole paragraph it is
in (incremental reuse is per block), so the cost of one keystroke grows with the paragraph.

## Rule

- An inline section — the text of a paragraph, heading, table cell or task — longer than
  `HUGE_PARAGRAPH` (32 KiB = 32 768) gets no inline nodes. It is plain text in both views.
- Length = UTF-16 code units of the section's text: line breaks count; the spaces and tabs that
  start each continuation line don't (`sectionLength`). Lezer hands the inline parser block
  prefixes there (`> `, `> > `, list indentation) as equal-length spaces, and a paragraph's own
  leading blanks on a continuation line are not content either (CommonMark strips them).
  Computed only for sections whose raw length is over the threshold (O(n) for those, O(1) else).
- Implementation: `src/hugeParagraph.ts`, a markdown extension with one inline parser placed
  before every other (`before: "Escape"`). At a section's first position it consumes the whole
  section when it is over the threshold; otherwise it declines. O(1) per section.
- Wired into `markdown({ extensions })` in `src/editor.ts`, which sits outside the view-mode
  compartment: both views use the same parser and the same tree.
- Block structure is unchanged: lists, quotes, headings (`HeaderMark`), tables, task markers.
  Ruling: an inline parser, not a leaf-block parser that emits a bare `Paragraph` — it covers every
  `parseInline` caller (paragraph, ATX/setext heading, table cell, task) with one rule and keeps
  the block nodes. Cost if wrong: a huge heading or table cell also loses inline markup; those
  have the same quadratic cost, so that is wanted.
- Ruling: 32 KiB, not 64 KiB. Full parse of one paragraph, Apple M5 Pro, node 26, median of 7
  (16K / 32K / 64K / 128K chars): prose 9 / 13 / 29 / 58 ms; mixed markup 16 / 29 / 77 / 284 ms;
  `x*y ` repeated 44 / 176 / 505 / 2049 ms; `[ref] ` 8 / 31 / 129 / 3047 ms; `[l](u) ` 29 / 106 /
  390 / 1592 ms. 32 KiB keeps prose at about a frame and mixed markup near two; 64 KiB already
  costs ~77 ms a keystroke with ordinary markup. 32 K characters is ~5 000 words in one paragraph:
  pasted logs or minified text, not prose. Cost if wrong: a writer with such a paragraph sees it
  unrendered (below) until it is split.

## What a huge paragraph loses

Everything the rendered view derives from inline syntax nodes:
- emphasis / strong / strikethrough / inline code / link styling, and their hidden marks;
- images (#18): no `Image` node, so not in the image list, never loaded, no placeholder;
- source view's inline highlighting (bold, italic, code, link colour).

Unaffected (not syntax-tree based, or block nodes): dim ranges (#16), agent marks, inline-assist
reveal ranges, task checkboxes (`TaskMarker` comes from the block parser), heading and quote line
styling, MCP / AI text operations (they work on text).

Typing across the threshold (either way) re-parses the paragraph to exactly what a fresh parse
gives; the image list follows (tests: `src/hugeParagraph.test.ts`).

## Residuals

- Below the threshold, dense delimiters stay quadratic: a 32 KiB section of `x*y ` costs ~176 ms
  a parse. Root cause upstream (draft issue for lezer-parser/markdown): `InlineContext.parts` never
  shrinks; `resolveMarkers` scans back to the section start for every unmatched closer, and
  `LinkEnd` walks all earlier parts after every link.
- Below the threshold each edit still re-parses the whole paragraph (block-granular reuse).
- Above it each edit still re-scans the paragraph's text: linear (~6 ms at 1 MB) for an ordinary
  paragraph. Not for one whose first line looks like a link reference definition with an
  unclosed title (`[a]: /u "title …` or `(title …`) followed by many hard-wrapped lines: Lezer's
  block-level `LinkReferenceParser` rebuilds the content and re-scans the title on every
  continuation line, O(lines × length), before any inline parse (and so before this guard).
  Guard on, M5 Pro, 50-char lines, "x" typed mid-paragraph: 51 KB ≈ 84 ms, 204 KB ≈ 1.36 s an
  edit (the same text starting "Some text ": 0.2 / 0.7 ms). Rare input; upstream (same draft).
- Layout of one huge wrapped line has its own cost in WebKit, not addressed here.

## Repro and numbers

`npm run perf:huge-paragraph` (`scripts/perf/huge-paragraph.mjs`; Node >= 22.18 or >= 23.6): a 1 MB paragraph with markup,
a trace of typing "x" at its middle, backspacing it, typing at its end and at its start (the
paragraph's span is tracked through the edits), and the time of each edit including a full
incremental re-parse, without and with the guard. "Initial" includes `EditorState.create`, which
parses too. M5 Pro, node 26 (median per edit; even n: mean of the two middle samples):

| Paragraph | Before: initial / per edit | After: initial / per edit |
|---|---|---|
| 1 MB | 1685 ms / 2003 ms (n=4) | 3.3 ms / 6.1 ms (n=20) |
| 500 KB | 482 ms / 552 ms (n=8) | 1.9 ms / 3.4 ms |
| 125 KB | 56 ms / 47 ms (n=8) | 0.6 ms / 0.8 ms |

Machine-dependent; informational, not a test.

## Manual: keystroke-to-paint (release build, not automated)

Not a pass/fail gate. Steps:
1. `node scripts/perf/huge-paragraph.mjs --write "$TMPDIR/huge.md"` (per-user temp dir; the script
   refuses to overwrite an existing file) and `npx tauri build --bundles app`.
2. Open `$TMPDIR/huge.md` in the built `Shrike.app`; click in the middle of the long paragraph.
3. Instruments → "Animation Hitches" (or "Time Profiler" with the WebKit WebContent process),
   attach to Shrike, record while typing 20 characters at ~5/s, then 20 backspaces.
4. Report the median and worst keystroke-to-commit hitch and frame time; repeat in source view
   (⌘/) and with the cursor at the paragraph's end. Optional cross-check: 240 fps video of the
   screen and keyboard, frames from key-down to glyph.
