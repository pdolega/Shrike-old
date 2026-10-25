# Shrike POC — rendered + source markdown editor (Tauri)

Status: approved · 2026-10-13 · revised 2026-10-14 after Codex/Grok review

## Goal

Smallest app that proves the chosen stack: open a `.md` file, edit it in a rendered
(live-preview) view or raw source view, save it back losslessly. Fast enough to feel instant.
Foundation for later AI + MCP work; none of that is in scope here.

## Decisions (agreed)

- **Shell:** Tauri 2.12 (stable, not 3.0 alpha), macOS first.
- **Editor:** CodeMirror 6 + `@codemirror/lang-markdown` (GFM). Markdown text is the only
  source of truth. Rendered view = live-preview decorations; source view = same editor,
  decorations off. No second document model, no serialization step.
- **Frontend:** plain TypeScript + Vite, no UI framework. Thin glue only.
- **Backend:** Rust. File I/O now; later the heavy parts (MCP server, AI, diff, search).
- **Look:** Write_On-inspired — single centered column, near-zero chrome, **monospace by
  default** (font is one CSS variable), dark/light follows system.

## Features

| Feature | Behaviour |
|---|---|
| Rendered view | Headings (ATX `#` and setext `===`/`---`) sized by level; bold, italic, strikethrough, inline code, links, block quotes, fenced code styled; markdown markers (`#`, `===`, `**`, `*`, `~~`, `` ` ``, `[]()` syntax and destination/title of labeled links) hidden except on lines containing the cursor/selection. Bare URLs and `<autolinks>` stay visible. GFM task markers drawn as checkboxes (see below). |
| Source view | Same text, no hiding; light syntax colouring. |
| Toggle | ⌘/ switches views. Text, cursor, selection, scroll position, undo history unchanged. |
| New / Open / Save / Save As | ⌘N, ⌘O, ⌘S, ⇧⌘S. Native dialogs (`tauri-plugin-dialog`). Exception: a prompt that must fail closed (#10's Overwrite / Reload / Cancel) is shown by a Rust command (`prompt.rs`, rfd directly), because the plugin maps any unexpected dialog end to the label of its cancel-slot button. |
| Title + dirty state | Window title `name.md` + `•` when unsaved. |
| Close guard | Single-window app: closing the window quits. ⌘W, red close button, ⌘Q, Dock → Quit, ⌘N, ⌘O and Finder-open with unsaved changes → Save / Don't Save / Cancel. (Dock Quit depends on Tauri delivering `ExitRequested`; verified manually, documented as a known gap if it doesn't.) |
| CLI open | `shrike path/to/file.md` (or `open -a Shrike file.md`) opens that file. |

### Strikethrough and task lists (#17)

- Parsed by lang-markdown's GFM (`markdownLanguage`: `Strikethrough`, `TaskList`); no new dependency. Whatever the parser does not call `Strikethrough` / `TaskMarker` (code spans/blocks, unclosed or escaped `~~`, `[ ]` not at item start, `[x](url)`) stays plain text.
- `~~x~~`: line-through; `~~` follows the marker rule (hidden off the active line, shown on it).
- Task marker (`[ ]`, `[x]`, `[X]` after `-`/`*`/`+`/`1.`/`1)`, any nesting, in quotes): a checkbox replaces the three characters off the active line; on the active line (cursor, selection, AI preview reveal) the raw marker shows. The list bullet stays visible (lists are not otherwise styled).
- Click toggles the source: `[ ]` → `[x]`, `[x]`/`[X]` → `[ ]`. One transaction, user event `input.toggle`, its own undo step (`isolateHistory: full`). Selection and focus are not moved; the native checkbox never flips on its own. Frozen / read-only editor: nothing changes. The #14/#15 session filter treats it as any user edit (dropped inside a guarded passage). No keyboard shortcut: on the active line the marker is plain text to edit.
- Source view: unchanged (no strike style, no checkboxes).

### Rendered-view polish (#20)

- Setext heading over several lines: every text line gets the level's class; the underline line (`===` / `---`) gets none and its marker follows the marker rule (off the active line: an empty line).
- Fenced code info string (```` ```js ````, `~~~ py`): hidden together with its opening fence as one range off the active line, shown on it. Code block lines keep `cm-codeblock`; no language-specific highlighting.
- Finder open at launch: Rust both stores the path for `take_initial_file` and emits `open-path` (later Finder opens need the emit). The frontend treats the pair as one delivery: an `open-path` for the same path before the answer is awaited by it (still opening, or its error already shown), one after it is dropped while the launch open runs. Every other `open-path` runs, the same path again included.
- New files: a newly created document gets `0666 & ~umask` (0644 under the usual 022, 0600 under 077), like `open(O_CREAT, 0666)`; an existing file keeps its mode. The umask is read once, first thing in `run()` (set + restore: macOS has no read-only getter), before any thread exists.

Out of scope: AI, MCP, tables/images widgets, sidebar/multi-file, tabs, autosave, settings UI,
file associations, cross-platform builds, code signing.

## Architecture

```
src-tauri/ (Rust)
  main.rs / lib.rs     app setup, menu (New/Open/Save/Save As/Toggle view), close guard
  files.rs             async read_file(path) -> String, write_file(path, contents)
                       (UTF-8 required; atomic write via unique temp file + rename;
                       blocking I/O off the main thread)
src/ (TypeScript)
  main.ts              boot: create editor, wire menu events, load CLI file if given
  editor.ts            EditorView factory, view-mode compartment, theme
  livePreview.ts       ViewPlugin: decorations over visibleRanges from the lezer tree
  doc.ts               decode/encode file text (BOM, line endings)
  controller.ts        path, dirty flag, open/save/close guard (host-agnostic, serialized actions)
  styles.css           column layout, monospace font var, light/dark tokens
```

- Menu actions are native (Tauri menu) → emitted as events to the frontend.
- Dirty tracking: remember the CM6 doc at last save; dirty = `!doc.eq(savedDoc)`
  (so undoing back to the saved state clears the dot).
- File format is decoded on open and re-applied on save: the editor always holds `\n`-only
  text without BOM (so parsing, cursor lines and paste behave normally); the file's BOM and
  line ending (LF / CRLF / CR) are remembered and written back. Files with a single line-ending
  style and/or BOM round-trip byte-identical. **Files with mixed line endings are normalized
  to their dominant ending on save** (accepted POC trade-off). Trailing newline is untouched.

## Performance rules (from research)

- No IPC on the keystroke path; IPC only for open/save/menu/lifecycle.
- Live preview builds decorations for `visibleRanges` only; rebuild on doc, viewport,
  selection or parse-tree change.
- No layout reads during decoration building; reuse decoration instances.
- Release build with LTO; window shown only when the editor is ready (no white flash).
- An inline section over 32 KiB is not inline-parsed (plain text in both views): the inline
  parse is superlinear per paragraph (#19, docs/specs/2026-10-20-huge-paragraphs-design.md).

## Verification

1. **Lossless round-trip:** open → save without edits → byte-identical (generated corpus
   through the real decode → editor → encode pipeline, plus LF / CRLF / CR / BOM /
   no-trailing-newline fixtures). Automated test.
2. **Toggle invariance:** toggling views never changes the doc. Automated test.
3. **Live preview unit tests:** marker hidden off cursor line, shown on cursor line, headings
   get the right class.
4. **Manual:** `benchmark/corpus/large.md` (10 MB) opens and types without visible lag;
   record rough release-build launch-to-editable time in ms (`SHRIKE_TIMING=1`).

## Open questions

None blocking. Later: sidecar format for Write_On-style alternatives/dim/overflow; MCP
server design (see research notes in `benchmark/README.md`).
