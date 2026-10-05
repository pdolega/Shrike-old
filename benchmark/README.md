# Shrike — shell/engine performance benchmark

Throwaway spike. Goal: pick the app shell for Shrike with **measured** numbers instead of
estimates. Nothing here ships; the winner gets rebuilt properly.

Status: **WIP.** Corpus generator, shared live-preview spec + golden fixtures, and the web
editor (CM6, builds and runs in WebKit) are done. Apps and harness are in progress: Tauri first,
native once a Mac build host is available.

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
what's visible / what changed. Neither gets optimizations the other lacks. Enforced, not
trusted: the rules live in [`spec/live-preview.md`](spec/live-preview.md), and
`spec/fixtures/*.golden.json` (generated from the CM6 implementation by `npm run golden`) is the
exact list of styled/hidden ranges the native app must reproduce.

## Methodology

Both apps do the same minimal thing: open a `.md`, apply live-preview styling (headings,
bold/italic, inline code, links, hidden markers off cursor line), accept typing. Nothing else.

**Corpus** (`corpus/gen.py`, deterministic, gitignored output): `small.md` ~2 KB (one section),
`medium.md` ~100 KB (~800 lines), `large.md` ~10 MB (~82k lines). Mixed headings, lists,
emphasis, links, code blocks, quotes.

**App ↔ harness protocol.** Env vars in: `BENCH_DOC`, `BENCH_LOG`, `BENCH_AUTOTYPE=<n>`,
`BENCH_SCROLL=1`. App appends JSON lines to `BENCH_LOG`, buffered in memory and written only
**between phases** (after ready, after typing, after scroll, at done — never during a measured
phase); wall-clock epoch ms:
- `shown` — first frame with the doc on screen at the target position (cursor at mid-doc, centered).
- `ready` — that viewport parsed, styled, and a frame produced. On `large.md` the gap between the
  two is dominated by parsing markdown up to mid-doc (block context — e.g. "am I inside a code
  fence?" — needs everything above). Native has the same dependency; report both.
- `key` `{id}` — synthetic edit t0.
- `paint` `{id}` — first frame after a doc change, tagged with the `key` that caused it. Keys
  typed before that frame are coalesced (no `paint` of their own); the harness reports the
  coalesced count. A frame *proxy* (web: rAF + posted message; native: after `displayIfNeeded()`),
  not proof the pixels were presented — that's what the end-to-end measurement is for.
- `frame` `{dt}` (scroll), `done`, `error` `{msg}` (terminal: no `done` follows).

`BENCH_EXIT_ON_DONE=1` makes the app exit by itself after logging `done` (exit 0) or `error`
(exit 1); otherwise the harness kills it.

**Window:** fixed 1200×800 pt content area, so wrapping (and therefore layout work) is identical.

**One phase per launch:** launch/idle-memory runs set neither `BENCH_AUTOTYPE` nor `BENCH_SCROLL`;
typing and scroll runs are separate launches. Phases never overlap (e.g. the idle-memory sample
can't catch the first keystrokes).

| Metric | How |
|---|---|
| Launch → shown / ready | Harness timestamps spawn of `Contents/MacOS/<bin>`; app logs `shown` and `ready` (see protocol). Warm: median/p95 of 20 runs, per corpus size (large = "open 10 MB"). Cold: see Rules. |
| Typing latency (end-to-end) — **decides** | `harness/keyinject` posts real CGEvents at mid-doc (needs Accessibility permission for the terminal), screen change detected by [Typometer](https://github.com/frarees/typometer); ≥200 keystrokes per app on `medium.md` and `large.md`, same input trace (`CHARS` in `main.js`) at 50 ms cadence, same window geometry; detection region placed right of the caret so caret blink isn't counted as a change. Same measurement path for both apps, so this is the number the decision uses. |
| Typing latency (in-app) — diagnostic | `BENCH_AUTOTYPE=500`: app inserts chars at mid-doc via its own editor API, key *i* due at t0 + *i*·50 ms (absolute deadlines; a late key fires immediately, so a slow editor gets more pressure, not less); latency = `key` → `paint` with the same id. Run on `medium.md` (realistic) and `large.md` (worst case). Web: rAF + MessageChannel (after the frame is produced). Native: after `displayIfNeeded()` returns on the next display-link tick (forces layout+draw before logging). The two probes are **not** equivalent — use these to explain where time goes (e.g. restyle cost), never to compare apps. |
| Memory | `footprint` summed over the app pid and, for Tauri, the WebKit XPC processes (`com.apple.WebKit.*`) that appeared after launch (they're launchd children, not app children — easy to miss). Attribution is only clean if **no other WebKit client is running** (Safari, Mail, …) — harness refuses to start otherwise. Idle (2 s after ready) and after typing. |
| Scroll | `BENCH_SCROLL=1`: scroll `large.md` 60 px/frame for 5 s; count frames over 1.5× refresh interval. Programmatic: web sets `scrollTop`, native calls `scroll(_:)` on the clip view — different code paths from trackpad scrolling, so this compares render cost under programmatic scroll, not real gesture feel. |
| Bundle size | `du -sh` of the built `.app`. |

Rules:
- Release builds only, AC power, nothing else heavy running, note display refresh rate (60 vs 120 Hz).
- **No other WebKit apps running** (Safari, Mail, etc.) — they share/prewarm WebKit processes,
  skewing both Tauri startup and memory attribution.
- **Cold start** = after `sudo purge` (flushes the file cache) with WebKit processes gone; one
  cold run per app per corpus, repeated 5× (purge before each). **Warm start** = the 20-run
  median/p95. Reported separately.
- **Interleave** apps run-by-run (A B A B …, alternating which goes first per corpus) so thermal
  drift and background activity hit both equally; log `pmset -g therm` before/after each block
  and discard blocks with thermal warnings.

Output: `results/summary.md` (median + p95 per metric per app) + CSV.

Machine for first run: Apple M5 Pro, macOS 26.6, 3024×1964 Retina. Toolchain: Node 26,
Rust 1.95, Swift 6.3 (Command Line Tools only, no Xcode → native app bundled by script),
Tauri CLI 2.12, CodeMirror view 6.43.

## Layout

```
benchmark/
  corpus/       gen.py → small.md, medium.md, large.md
  spec/         live-preview.md (rules + visual spec), fixtures/*.md + *.golden.json (reference output)
  web-editor/   CM6 + live preview + timing hooks for tauri/ — `npm run build` → dist/, `npm test` checks golden files
  tauri/        Tauri 2 app — `./build.sh` → `src-tauri/target/release/bundle/macos/Shrike Bench Tauri.app`
                (binary `Contents/MacOS/shrike-bench-tauri`); on Linux a bare binary for smoke tests
                Speed-first choices: fat LTO, panic=abort, stripped; doc read on a thread before the
                webview starts and sent as raw bytes (no JSON); Tauri `compression` on (assets
                brotli'd: ~350 KB smaller bundle for ~1–3 ms decode at startup — noted in results)
  native/       TODO: AppKit + NSTextView app (swiftc -O + hand-made .app bundle)
  harness/      bench.py — orchestrate runs (interleaved, one phase per launch), footprint/PSS, stats
                `bench.py --app tauri=<.app> [--app native=<.app>] [--runs 20] [--phases launch,cold,typing,scroll,size]`;
                Linux smoke: `--app tauri=<binary> --wrap "xvfb-run -a"`; `bench.py summarize <raw dir>`
                TODO: keyinject.swift (real CGEvent injection for the end-to-end Typometer run; needs a Mac)
  results/      summary.md + CSV
```

## Remaining work

1. `native/` app (same protocol, must match the golden fixtures).
2. ~~Harness + stats + summary table.~~ Done (`harness/bench.py`); macOS paths (footprint, purge,
   pmset, `.app` launch) untested until the first Mac run. Still TODO: `harness/keyinject.swift`.
3. Run; decide Tauri vs native.
