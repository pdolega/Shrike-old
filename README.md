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
- Launch-to-editable (includes file load; release build, `SHRIKE_TIMING=1`, Apple M5 Pro per `sysctl machdep.cpu.brand_string`; warm runs, not cold-cache): median 400 ms small.md (2.4 KB, 5 runs), median 465 ms large.md (10 MB, 3 runs); bundle 4.3 MB.
- Known limitations:
  - Dock → Quit, logout/shutdown and AppleScript `quit` exit WITHOUT the save prompt — unsaved changes are lost. Use ⌘Q or close the window instead. Cause: tao 0.37 / Tauri 2.12 implement no `applicationShouldTerminate:`; tao's `applicationWillTerminate` exits directly, so `ExitRequested` never fires (tauri#9198, #13778).
  - Saving replaces the file atomically, so only the permission mode is preserved (owner/group/xattrs/Finder tags and hard links are not).
  - Fenced code fences are hidden off the cursor line.

## Benchmark

Editor-stack benchmark (Tauri vs fully native) lives in `benchmark/` — see `benchmark/README.md`.

Design: docs/specs/2026-10-13-poc-editor-design.md · Plan: docs/plans/2026-10-13-poc-editor.md
