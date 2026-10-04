# Shrike — shell/engine performance benchmark

Throwaway spike. Goal: pick the app shell for Shrike with **measured** numbers instead of
estimates. Nothing here ships; the winner gets rebuilt properly.

Status: **WIP, paused.** Only the corpus generator and the shared web editor (unfinished)
exist. No app is built yet.

## Project context

Shrike = AI-oriented markdown editor for Mac, inspired by Jason Fried's *Write_On*
(demo on X, 2026-09-30: word/sentence/paragraph "alternatives", dim-instead-of-delete,
Overflow stash drawer, "Lab" AI that marks weak/long/hedgy text and trims by %).

Requirements, in priority order:
1. Works on Mac.
2. Blazingly fast — speed is a feature (startup, typing latency, large docs).
3. Heavily AI-integrated UI and writing flow.
4. Works great via **local MCP** (external agents read/edit open docs).
5. View mode (rendered markdown) + source mode (raw markdown).
6. Nice-to-have: cross-platform later — only if it doesn't cost #2.

First milestone after this benchmark: scaffold with rendered editing + source view, nothing else.

## Decisions so far (from research)

- **Engine: CodeMirror 6, markdown text is the single source of truth.** Rendered mode =
  Obsidian-style live preview (decorations style text, hide syntax off the cursor line);
  source mode = same editor, decorations off. Lossless `.md` round-trip, viewport rendering,
  incremental `@lezer/markdown` parsing, `@codemirror/merge` for AI diff accept/reject, Yjs
  binding for concurrent agent edits.
- Rejected: ProseMirror / TipTap / Milkdown / Lexical / BlockNote — rich tree is the source
  of truth, so markdown round-trip is lossy (rewrites user files; GitLab data-loss bugs) and
  no viewport virtualization (large docs lag).
- Write_On extras (alternatives, dimmed text, overflow) can't live in plain `.md` → future sidecar.
- MCP: editor as MCP server on Streamable HTTP @127.0.0.1 (token + Origin/Host checks,
  off by default) + stdio shim binary for stdio-only clients; agent edits land as reviewable
  suggestions. Spec 2026-07-28 (stateless; sampling/roots deprecated). Rust `rmcp` is Tier 1;
  Swift SDK lags.

## Contenders (scope: 2 apps)

| Dir | Option | Host | Editor |
|---|---|---|---|
| `tauri/` | **Tauri 2** | Rust, system WKWebView | CM6 bundle from `web-editor/` |
| `native/` | **Fully native** | Swift / AppKit | `NSTextView`, TextKit 1 (env flag `BENCH_TEXTKIT=2` for TextKit 2), paragraph-local restyle, visible-range styling |

The question this answers: **WebKit + CodeMirror vs Apple's native text stack** — the only real
engine difference among the options considered.

Dropped (reasoning, not measured):
- **AppKit + WKWebView (MarkEdit model)** — same WebKit + same editor as Tauri, host language
  isn't on the keystroke path → typing identical; startup/memory expected within ~10–50 ms /
  a few MB of Tauri. Revisit only if Tauri's shell overhead turns out surprisingly large.
- **Electron** — bundles Chromium: ~10× bundle, ~1.5–2.5× memory, startup equal-or-worse;
  typing likely within a frame of WebKit. Conflicts with speed-first; not worth measuring.

### Pre-benchmark estimates (to be confirmed or killed)

| Metric | Tauri | Native |
|---|---|---|
| Launch → editable | 300–600 ms | 100–250 ms |
| Keystroke → screen | 10–25 ms | 8–16 ms |
| Idle memory (incl. WebKit processes) | 80–150 MB | 30–60 MB |
| Bundle | 8–20 MB | 5–15 MB |

Hypothesis: gap is ~0–1 frame typing, 100–350 ms cold start, ~2× memory; live-preview
decoration cost per keystroke matters more than the shell (Obsidian reports 9–12 ms/keypress).
Native only wins if the text engine is built well (TextKit 2 reportedly degrades past
~3–10k lines — hence the TextKit 1/2 flag).

**Fairness rule:** both apps implement the same live-preview feature set and both style only
what's visible / what changed. Neither gets optimizations the other lacks.

## Methodology

Both apps do the same minimal thing: open a `.md`, apply live-preview styling (headings,
bold/italic, inline code, links, hidden markers off cursor line), accept typing. Nothing else.

**Corpus** (`corpus/gen.py`, deterministic, gitignored output): `small.md` ~2 KB,
`medium.md` ~100 KB (~800 lines), `large.md` ~10 MB (~82k lines). Mixed headings, lists,
emphasis, links, code blocks, quotes.

**App ↔ harness protocol.** Env vars in: `BENCH_DOC`, `BENCH_LOG`, `BENCH_AUTOTYPE=<n>`,
`BENCH_SCROLL=1`. App appends JSON lines to `BENCH_LOG` (buffered, flushed every 500 ms —
never on the keystroke path), wall-clock epoch ms:
`ready` (doc loaded + first frame), `key` (synthetic key t0), `paint` (first frame after a
doc change), `frame` (scroll frame dt), `done`, `error`.

| Metric | How |
|---|---|
| Launch → ready | Harness timestamps spawn of `Contents/MacOS/<bin>`; app logs `ready` after first frame with doc shown, cursor at mid-doc. Median/p95 of 20 runs, per corpus size (large = "open 10 MB"). First run reported separately (cold disk cache). |
| Typing latency (in-app) | `BENCH_AUTOTYPE=500`: app inserts chars at mid-doc of `large.md` every 50 ms via its own editor API; latency = `key` → next `paint`. Web: rAF + MessageChannel (post-render). Native: next display-link tick. Excludes OS input path + compositor. |
| Typing latency (end-to-end) | Optional: `harness/keyinject` posts real CGEvents (needs Accessibility permission for the terminal) + manual [Typometer](https://github.com/frarees/typometer) once per app to sanity-check in-app numbers. |
| Memory | `footprint` summed over the app pid and, for Tauri, the WebKit XPC processes (`com.apple.WebKit.*`) that appeared after launch (they're launchd children, not app children — easy to miss). Idle (2 s after ready) and after typing. |
| Scroll | `BENCH_SCROLL=1`: scroll `large.md` 60 px/frame for 5 s; count frames over 1.5× refresh interval. |
| Bundle size | `du -sh` of the built `.app`. |

Rules: release builds only, AC power, nothing else heavy running, note display refresh rate
(60 vs 120 Hz). Output: `results/summary.md` (median + p95 per metric per app) + CSV.

Machine for first run: Apple M5 Pro, macOS 26.6, 3024×1964 Retina. Toolchain: Node 26,
Rust 1.95, Swift 6.3 (Command Line Tools only, no Xcode → native app bundled by script),
Tauri CLI 2.12, CodeMirror view 6.43.

## Layout

```
benchmark/
  corpus/       gen.py → small.md, medium.md, large.md
  web-editor/   CM6 + live preview + timing hooks for tauri/ — src/main.js done; shell.js + build.mjs TODO
  tauri/        TODO: Tauri 2 app (Rust commands: init → {doc, autotype, scroll}, log)
  native/       TODO: AppKit + NSTextView app (swiftc -O + hand-made .app bundle)
  harness/      TODO: bench.py (orchestrate, footprint, stats), keyinject.swift (CGEvent)
  results/      summary.md + CSV
```

## Remaining work

1. `web-editor/src/shell.js` — Tauri adapter: `init()` → `{doc, autotype, scroll}` via
   `invoke`, `log(lines)` via `invoke`; `build.mjs` (esbuild → `dist/`).
2. `tauri/` app + `native/` app (same protocol, same live-preview feature set).
3. Harness + stats + summary table.
4. Run; decide Tauri vs native.
