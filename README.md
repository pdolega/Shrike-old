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

⌘N new · ⌘O open · ⌘S save · ⇧⌘S save as · ⌘/ toggle rendered/source · ⌘W close · ⌘Q quit

## Notes

- Files with mixed line endings are normalized to their dominant ending on save.
- Crash recovery: while a document has unsaved changes, a snapshot is written at least every 15 s (typing included) to `~/Library/Application Support/dev.shrike.app/recovery/` (never next to your file). After a crash or forced quit, the next launch offers to recover it; recovered text stays unsaved until you save or discard it, and saving still checks whether the file changed on disk meanwhile. Recovery is not autosave: your file is only written when you save. Agent-edit highlights are not restored.
- Launch-to-editable (includes file load; release build, `SHRIKE_TIMING=1`, Apple M5 Pro per `sysctl machdep.cpu.brand_string`; warm runs, not cold-cache): median 400 ms small.md (2.4 KB, 5 runs), median 465 ms large.md (10 MB, 3 runs); bundle 4.3 MB.
- Known limitations:
  - Saving replaces the file atomically, so only the permission mode is preserved (owner/group/xattrs/Finder tags and hard links are not).
  - Fenced code fences are hidden off the cursor line.

## Benchmark

Editor-stack benchmark (Tauri vs fully native) lives in `benchmark/` — see `benchmark/README.md`.

Design: docs/specs/2026-10-13-poc-editor-design.md · Plan: docs/plans/2026-10-13-poc-editor.md
