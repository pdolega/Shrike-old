# Live-preview spec (shared by `tauri/` and `native/`)

The reference implementation is `web-editor/src/preview.js`. `fixtures/*.golden.json` is its
output; the native app must produce the **same specs** for the same document and cursor line.
Regenerate with `cd web-editor && npm run golden` after changing the rules; `npm test` fails
if goldens are stale.

## Parse

CommonMark + GFM, as parsed by `@lezer/markdown` (`markdownLanguage`). Constructs not listed
below (images, lists, tables, setext headings, link reference definitions, HTML) get no style
of their own and none of their syntax is hidden — but inline rules still apply to text inside
them (e.g. `**x**` in a list item or image alt text). The only exception is fenced code: no
inline rules inside.

## Output

A list of specs. Positions are **UTF-16 code-unit offsets** (= `NSString` / `NSRange` units),
`to` exclusive.

| Spec | Meaning |
|---|---|
| `{type:"line", from, cls}` | Style the whole line starting at `from` (a line start, also for headings inside quotes/lists). At most one per (line, `cls`); nested quotes don't repeat. |
| `{type:"mark", from, to, cls}` | Style a character range. Marks nest (`***x***` → `em` + `strong`). |
| `{type:"hide", from, to}` | Hide the range (zero width, not drawn). Never spans a line break: a multi-line construct (e.g. a link whose URL/title wraps) yields one hide per line, each filtered on its own line. |

Golden files hold the whole document's specs, **unfiltered**, sorted by `from`, then type
(line, mark, hide), then `to`, then `cls`. Sort yours the same way and compare exactly.

## Rules

**Active lines** = every line touched by any selection range. At render time, hide specs whose
`from` is on an active line are dropped (syntax revealed where the user is editing). Styling is
unaffected. Goldens are pre-filter, so this step is the one thing they don't cover.

| Construct | Line / mark | Hidden (off active lines) |
|---|---|---|
| ATX heading `#`…`######` | line `h1`…`h6` | everything outside the content: opening `#`s + following whitespace; closing `#`s + preceding and trailing whitespace |
| `**strong**` / `__strong__` | mark `strong` (incl. markers) | `EmphasisMark`s |
| `*em*` / `_em_` | mark `em` (incl. markers) | `EmphasisMark`s |
| `` `code` `` | mark `icode` (incl. backticks) | `CodeMark`s |
| `[text](url "title")`, `[text][ref]` | mark `link` (whole link) | `[`, and everything from `]` to the end |
| `<https://…>` autolink | mark `link` | `<` and `>` |
| Bare GFM URL | mark `link` | nothing |
| Fenced code block | line `codeblock` on every line, incl. fences | nothing; no inline rules inside |
| Blockquote | line `quote` on every line, incl. lazy continuation | nothing (`>` stays) |

**Visible-range only:** both apps compute specs only for the visible range (plus whatever margin
their engine needs) and recompute on edit, selection change, and scroll. Constructs overlapping
the range are emitted whole, except line specs of blocks, which are clipped to it.

## Visual spec

[`web-editor/src/style.css`](../web-editor/src/style.css) is the visual spec: class `cm-<cls>`
styles spec `cls`. The native app maps each rule to `NSAttributedString` attributes (font,
color, underline, background, paragraph indent; the quote bar may be a custom draw).
Sizes compose multiplicatively like CSS `em`: inline code in an `h1` is 16 × 2 × 0.9 = 28.8 px.
Font families: base = system font, code = `ui-monospace` (SF Mono / `.monospacedSystemFont`).
