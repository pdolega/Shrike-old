#!/usr/bin/env bash
# Release build (tauri.conf.json's beforeBuildCommand builds ../web-editor → dist/ first).
#   macOS: src-tauri/target/release/bundle/macos/Shrike Bench Tauri.app
#          (harness spawns Contents/MacOS/shrike-bench-tauri)
#   Linux: bare binary src-tauri/target/release/shrike-bench-tauri, for smoke tests only
set -euo pipefail
cd "$(dirname "$0")"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
[ -d ../web-editor/node_modules ] || (cd ../web-editor && npm ci)
[ -d node_modules ] || npm ci

rel=src-tauri/target/release
if [ "$(uname -s)" = Darwin ]; then
  npx tauri build --bundles app
  out="$rel/bundle/macos/Shrike Bench Tauri.app"
else
  npx tauri build --no-bundle
  out="$rel/shrike-bench-tauri"
fi
echo "bundle: $PWD/$out"
du -sh "$out"
