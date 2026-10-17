# Shrike POC Editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Tauri 2 macOS app that opens a `.md` file, edits it in a rendered (live-preview) or source view (⌘/), and saves it back losslessly.

**Architecture:** One CodeMirror 6 editor whose document *is* the markdown text (decoded to `\n`-only, BOM-free; the file's BOM + line ending are re-applied on save). Rendered view = a ViewPlugin adding decorations over visible ranges (style + hide markers off the cursor lines); source view = same editor with that plugin swapped for syntax colouring via a `Compartment`. Rust owns file I/O (async, atomic), the native menu and app lifecycle; TypeScript is thin glue. Document logic (dirty tracking, open/save/close guard, action serialization) lives in a host-agnostic controller tested in Node with fakes.

**Tech Stack:** Tauri 2.12 (stable), Rust 1.95, `tauri-plugin-dialog` 2, `tempfile` 3, Vite, TypeScript, Vitest, CodeMirror 6 (`@codemirror/view` ≥6.43, `state`, `commands`, `language`, `lang-markdown` 6.5), `@lezer/highlight`.

**Spec:** `docs/specs/2026-10-13-poc-editor-design.md`

## Global Constraints

- Tauri **2.x stable** only (not 3.0 alpha). macOS only; no Windows/Linux work.
- Markdown text is the **only** source of truth. No rich-text model, no remark/markdown serializer, ever.
- Open → save without edits is byte-identical for files with one line-ending style (LF/CRLF/CR), with or without BOM, with or without final newline. Mixed-ending files are normalized to their dominant ending (spec-accepted trade-off).
- Frontend: plain TypeScript, **no UI framework**.
- **No IPC on the keystroke path.** IPC only for open/save/menu/lifecycle (plus one `mark_ready` call at boot).
- Live preview decorates `view.visibleRanges` only.
- Default font **monospace** via one CSS variable `--font-editor`.
- Window starts hidden; shown only after the editor is mounted (no white flash) — and always shown, even if boot fails.
- Blocking file I/O never runs on the main thread.
- Release profile: `lto = true`, `codegen-units = 1`, `strip = true`.
- Out of scope: AI, MCP, tables/images, sidebar, tabs, autosave, settings UI, file associations, signing, cross-platform.
- **Git: do not commit unless the user explicitly asks.** Each task ends with a "checkpoint" (tests green); ask the user before committing.

## Review Focus

1. **Line endings / BOM / trailing newline** — LF, CRLF, CR, BOM, no-final-newline files save byte-identical; Enter and paste produce the file's own ending on save; a BOM doesn't stop a first-line `# Heading` from being a heading. → Task 2 (Rust), Task 3, Task 6 (corpus pipeline).
2. **Unreadable or non-UTF-8 file** — open shows an error; current document, path and title are untouched. → Task 2, Task 6.
3. **Save failure / slow save** — error shown, document stays dirty, close guard still blocks, no stray temp file; keystrokes typed during a save are never dropped by a close/quit. → Task 2, Task 6.
4. **Every exit path with unsaved changes** (⌘W, red close button, ⌘Q, Dock Quit, ⌘N, ⌘O, Finder open) asks Save / Don't Save / Cancel; Cancel changes nothing; overlapping actions run one at a time. → Task 6 tests + Task 7 manual checklist.
5. **Rendered view never hides real content** — bare URLs and `<autolinks>` stay visible; ⌘/ never edits text (CodeMirror's default `Mod-/` toggleComment would insert `<!-- -->`); multi-line selection reveals markers on every selected line. → Task 4, Task 5.

---

## File Structure

```
package.json, tsconfig.json, vite.config.ts, index.html     # Task 1
src/
  styles.css        # Task 1 (layout), Task 4 (preview classes)
  doc.ts            # Task 3: decode/encode (BOM, line endings)
  livePreview.ts    # Task 4: buildDecorations (pure) + ViewPlugin
  editor.ts         # Task 5: createEditorState, mode toggle, keymap
  controller.ts     # Task 6: DocumentController (host-agnostic, serialized actions)
  main.ts           # Task 1 stub → Task 7 wiring to Tauri
  *.test.ts         # next to each module
src-tauri/
  Cargo.toml, build.rs, tauri.conf.json, capabilities/default.json, icons/   # Task 1
  src/main.rs       # Task 1
  src/lib.rs        # Task 1 → Task 2 (commands) → Task 7 (menu, lifecycle)
  src/files.rs      # Task 2: read_text / write_text + async commands
  src/menu.rs       # Task 7
```

---

### Task 1: Scaffold Tauri + Vite + TypeScript app with a plain CodeMirror editor

**Files:**
- Create: `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `src/main.ts`, `src/styles.css`, `src/smoke.test.ts`
- Create: `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, `src-tauri/src/main.rs`, `src-tauri/src/lib.rs`, `src-tauri/icons/*`
- Modify: `.gitignore` (root; create if missing)

**Interfaces:**
- Produces: `npm test` (Vitest, Node env, root = repo root), `npm run build` (tsc + vite → `dist/`), `npx tauri dev`, `npx tauri build`. Rust crate `shrike_lib` with `pub fn run()`.

- [ ] **Step 1: Create `package.json` and install deps**

```json
{
  "name": "shrike",
  "private": true,
  "version": "0.0.1",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc --noEmit && vite build",
    "test": "vitest run",
    "tauri": "tauri"
  }
}
```

Run:
```bash
npm i @codemirror/state @codemirror/view @codemirror/commands @codemirror/language @codemirror/lang-markdown @lezer/highlight @tauri-apps/api@^2 @tauri-apps/plugin-dialog@^2
npm i -D typescript vite vitest @types/node @tauri-apps/cli@^2.12
```
Expected: installs; `npx tauri --version` prints `tauri-cli 2.x`.

- [ ] **Step 2: Create `tsconfig.json`, `vite.config.ts`, `index.html`**

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "strict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "skipLibCheck": true,
    "isolatedModules": true,
    "types": ["vite/client", "node"]
  },
  "include": ["src"]
}
```

`vite.config.ts`:
```ts
/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "safari16", sourcemap: false },
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30000 },
});
```

`index.html`:
```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Shrike</title>
  </head>
  <body>
    <div id="editor"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

- [ ] **Step 3: Create `src/styles.css` (layout + theme tokens)**

```css
:root {
  --font-editor: ui-monospace, "SF Mono", Menlo, monospace;
  --bg: #fbfaf7;
  --fg: #23211d;
  --muted: #8a857c;
  --accent: #3b6ea8;
  --code-bg: rgba(0, 0, 0, 0.05);
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14192a;
    --fg: #ece4d0;
    --muted: #7d8193;
    --accent: #8db4e2;
    --code-bg: rgba(255, 255, 255, 0.06);
  }
}
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg); }
#editor { height: 100vh; }
.cm-editor { height: 100%; background: var(--bg); color: var(--fg); }
.cm-editor.cm-focused { outline: none; }
.cm-scroller { font-family: var(--font-editor); font-size: 16px; line-height: 1.7; }
.cm-content { max-width: 72ch; margin: 0 auto; padding: 12vh 24px 40vh; caret-color: var(--fg); }
.cm-cursor { border-left-color: var(--fg); }
```

- [ ] **Step 4: Create stub `src/main.ts` (plain editor)**

```ts
import "./styles.css";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCurrentWindow } from "@tauri-apps/api/window";

const view = new EditorView({
  parent: document.getElementById("editor")!,
  state: EditorState.create({ doc: "# Shrike\n\nHello.\n", extensions: [EditorView.lineWrapping] }),
});
view.focus();
void getCurrentWindow().show();
```

- [ ] **Step 5: Create Rust side**

`src-tauri/Cargo.toml`:
```toml
[package]
name = "shrike"
version = "0.0.1"
edition = "2021"

[lib]
name = "shrike_lib"
crate-type = ["staticlib", "cdylib", "rlib"]

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
tauri-plugin-dialog = "2"
tempfile = "3"

[profile.release]
lto = true
codegen-units = 1
opt-level = 3
strip = true
panic = "abort"
```

`src-tauri/build.rs`:
```rust
fn main() {
    tauri_build::build()
}
```

`src-tauri/src/main.rs`:
```rust
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    shrike_lib::run()
}
```

`src-tauri/src/lib.rs`:
```rust
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("error while running Shrike");
}
```

`src-tauri/tauri.conf.json`:
```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "Shrike",
  "version": "0.0.1",
  "identifier": "dev.shrike.app",
  "build": {
    "beforeDevCommand": "npm run dev",
    "devUrl": "http://localhost:1420",
    "beforeBuildCommand": "npm run build",
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [
      { "label": "main", "title": "Shrike", "width": 900, "height": 820, "visible": false }
    ],
    "security": {
      "csp": "default-src 'self'; connect-src ipc: http://ipc.localhost; style-src 'self' 'unsafe-inline'",
      "dangerousDisableAssetCspModification": ["style-src"]
    }
  },
  "bundle": {
    "active": true,
    "targets": ["app"],
    "icon": ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.icns", "icons/icon.png"]
  }
}
```
Why: CodeMirror injects `<style>` tags at runtime without a nonce. Tauri adds a nonce/hash to `style-src` in release builds, and once a nonce is present WebKit ignores `'unsafe-inline'` → unstyled editor in `tauri build` only. `dangerousDisableAssetCspModification: ["style-src"]` stops that rewrite. `connect-src ipc: http://ipc.localhost` lets `invoke` use the fast IPC channel.

`src-tauri/capabilities/default.json`:
```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "windows": ["main"],
  "permissions": [
    "core:default",
    "core:window:allow-show",
    "core:window:allow-set-title",
    "core:window:allow-close",
    "dialog:default"
  ]
}
```

- [ ] **Step 6: Generate icons from the logo**

`resources/shrike.jpeg` is 246×169; `tauri icon` needs a square PNG.
```bash
sips -s format png --padToHeightWidth 512 512 --padColor FFFFFF resources/shrike.jpeg --out /tmp/shrike-icon.png
npx tauri icon /tmp/shrike-icon.png -o src-tauri/icons
```
Expected: `src-tauri/icons/icon.icns`, `32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.png` exist.

- [ ] **Step 7: `.gitignore`**

```
node_modules/
dist/
src-tauri/target/
src-tauri/gen/
```

- [ ] **Step 8: Smoke test**

`src/smoke.test.ts`:
```ts
import { expect, test } from "vitest";
import { EditorState } from "@codemirror/state";

test("codemirror state loads in node", () => {
  expect(EditorState.create({ doc: "a\nb" }).doc.lines).toBe(2);
});
```
Run: `npm test` → PASS. `npm run build` → `dist/index.html` produced. `cd src-tauri && cargo check` → OK.

- [ ] **Step 9: Run the app (dev and release CSP check)**

Run: `npx tauri dev`. Expected: one window, monospace "# Shrike / Hello." centered, editable, no white flash, light/dark follows system. Quit with ⌘Q.
Then `npx tauri build --bundles app && open src-tauri/target/release/bundle/macos/Shrike.app` → editor is **styled identically** to dev (cursor visible, monospace, centered). If unstyled, the CSP step above is wrong — fix before continuing.

- [ ] **Step 10: Checkpoint** — tests green; ask user before committing.

---

### Task 2: Rust file I/O (UTF-8 read, atomic write, off the main thread)

**Files:**
- Create: `src-tauri/src/files.rs`
- Modify: `src-tauri/src/lib.rs` (register module + commands)

**Interfaces:**
- Produces (Tauri commands, called from TS via `invoke`):
  - `read_file({ path: string }) -> Promise<string>` — rejects with a human-readable message string.
  - `write_file({ path: string, contents: string }) -> Promise<void>` — rejects with a message string.
- Produces (Rust): `files::read_text(&Path) -> Result<String, String>`, `files::write_text(&Path, &str) -> Result<(), String>`.

Design notes:
- Commands are `async` and run the blocking work in `tauri::async_runtime::spawn_blocking` — synchronous commands run on the main thread and would freeze the UI on slow/cloud disks.
- Temp file via `tempfile::NamedTempFile::new_in(dir)`: unique name, created exclusively (no collision between two app instances, never truncates someone else's file), auto-deleted on drop if not persisted.
- Saving keeps the file's permissions and writes through symlinks (a save must not silently `chmod` a file or replace a symlink with a regular file).

- [ ] **Step 1: Write failing tests** (bottom of `src-tauri/src/files.rs`)

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn roundtrip(bytes: &[u8]) {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, bytes).unwrap();
        let text = read_text(&p).unwrap();
        write_text(&p, &text).unwrap();
        assert_eq!(fs::read(&p).unwrap(), bytes);
    }

    #[test]
    fn roundtrips_bytes_exactly() {
        roundtrip(b"# a\nb\n");
        roundtrip(b"# a\r\nb\r\n");
        roundtrip(b"# a\rb\r");
        roundtrip(b"mixed\r\nends\nhere\r");
        roundtrip(b"\xEF\xBB\xBF# bom\n");
        roundtrip(b"no final newline");
        roundtrip(b"");
    }

    #[test]
    fn rejects_non_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("bin.md");
        fs::write(&p, [0xff, 0xfe, 0x00]).unwrap();
        let err = read_text(&p).unwrap_err();
        assert!(err.contains("not valid UTF-8"), "{err}");
    }

    #[test]
    fn missing_file_is_an_error() {
        let err = read_text(Path::new("/nonexistent/x.md")).unwrap_err();
        assert!(err.contains("Could not read"), "{err}");
    }

    #[test]
    fn write_into_missing_dir_fails() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("gone/x.md");
        let err = write_text(&p, "x").unwrap_err();
        assert!(err.contains("Could not save"), "{err}");
        assert!(!dir.path().join("gone").exists());
    }

    #[test]
    fn failed_write_leaves_no_temp_and_keeps_original() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        let res = write_text(&p, "new");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(res.is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn write_preserves_permissions_and_leaves_no_temp() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.md");
        fs::write(&p, "old").unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600)).unwrap();
        write_text(&p, "new").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn dangling_symlink_is_an_error_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link.md");
        std::os::unix::fs::symlink(dir.path().join("gone.md"), &link).unwrap();
        let err = write_text(&link, "x").unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }

    #[test]
    fn write_through_symlink_updates_target() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.md");
        let link = dir.path().join("link.md");
        fs::write(&target, "old").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        write_text(&link, "new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    }
}
```

- [ ] **Step 2: Run to verify failure**

Run: `cd src-tauri && cargo test files::` → FAIL (`read_text` not found).

- [ ] **Step 3: Implement** (top of `src-tauri/src/files.rs`)

```rust
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub fn read_text(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
    String::from_utf8(bytes).map_err(|_| format!("{} is not valid UTF-8 text.", path.display()))
}

/// Atomic write: unique temp file in the target's directory, fsync, rename over the target.
/// Follows symlinks (writes the real file) and keeps the original permissions.
pub fn write_text(path: &Path, contents: &str) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("Could not save {}: {e}", path.display());
    let is_symlink = fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false);
    let target: PathBuf = match fs::canonicalize(path) {
        Ok(t) => t,
        // A symlink whose target vanished: never replace the link with a regular file.
        Err(_) if is_symlink => {
            return Err(format!("Could not save {}: the symlink's target no longer exists.", path.display()))
        }
        Err(_) => path.to_path_buf(), // genuinely new file
    };
    let dir = target.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));

    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(fail)?;
    tmp.write_all(contents.as_bytes()).map_err(fail)?;
    tmp.as_file().sync_all().map_err(fail)?;
    if let Ok(meta) = fs::metadata(&target) {
        fs::set_permissions(tmp.path(), meta.permissions()).map_err(fail)?;
    }
    tmp.persist(&target).map_err(|e| fail(e.error))?;
    Ok(())
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_text(Path::new(&path)))
        .await
        .map_err(|e| format!("Could not read file: {e}"))?
}

#[tauri::command]
pub async fn write_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_text(Path::new(&path), &contents))
        .await
        .map_err(|e| format!("Could not save file: {e}"))?
}
```
(If `persist` fails, the `NamedTempFile` inside the error is dropped → temp deleted.)

Register in `src-tauri/src/lib.rs`:
```rust
mod files;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![files::read_file, files::write_file])
        .run(tauri::generate_context!())
        .expect("error while running Shrike");
}
```

- [ ] **Step 4: Run tests**

Run: `cd src-tauri && cargo test files::` → all PASS.

- [ ] **Step 5: Checkpoint** — ask user before committing.

---

### Task 3: File format decode/encode (BOM, line endings)

The editor always holds `\n`-only, BOM-free text so parsing, cursor-line logic and paste behave normally. The file's BOM and dominant line ending are remembered and re-applied on save.

**Files:**
- Create: `src/doc.ts`, `src/doc.test.ts`

**Interfaces:**
- Produces:
  - `type Eol = "\n" | "\r\n" | "\r"`
  - `interface FileFormat { bom: boolean; eol: Eol; mixed: boolean }`
  - `const DEFAULT_FORMAT: FileFormat` = `{ bom: false, eol: "\n", mixed: false }`
  - `decode(raw: string): { text: string; format: FileFormat }` — `text` has no BOM and only `\n` breaks.
  - `encode(text: string, format: FileFormat): string`

- [ ] **Step 1: Write failing tests** — `src/doc.test.ts`

```ts
import { describe, expect, test } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { decode, encode } from "./doc";

describe("lossless round-trip (single ending style)", () => {
  const cases: Record<string, string> = {
    lf: "# a\nb\n",
    crlf: "# a\r\nb\r\n",
    cr: "# a\rb\r",
    bomCrlf: "﻿# bom\r\nx\r\n",
    noFinalNewline: "a\r\nno final newline",
    empty: "",
    bomOnly: "﻿",
  };
  for (const [name, raw] of Object.entries(cases)) {
    test(name, () => {
      const { text, format } = decode(raw);
      expect(text).not.toMatch(/\r|﻿/);
      expect(encode(text, format)).toBe(raw);
    });
  }
});

describe("format detection", () => {
  test("LF / CRLF / CR", () => {
    expect(decode("a\nb").format.eol).toBe("\n");
    expect(decode("a\r\nb").format.eol).toBe("\r\n");
    expect(decode("a\rb").format.eol).toBe("\r");
  });
  test("no breaks → LF default, not mixed", () => {
    expect(decode("abc").format).toEqual({ bom: false, eol: "\n", mixed: false });
  });
  test("mixed → dominant ending, flagged", () => {
    const { text, format } = decode("a\r\nb\r\nc\nd");
    expect(format).toEqual({ bom: false, eol: "\r\n", mixed: true });
    expect(encode(text, format)).toBe("a\r\nb\r\nc\r\nd");
  });
  test("mixed tie prefers LF", () => {
    expect(decode("a\r\nb\nc").format.eol).toBe("\n");
  });
});

describe("editor behaviour on decoded text", () => {
  test("text typed or pasted with LF is saved with the file's ending", () => {
    const { text, format } = decode("a\r\nb");
    const s = EditorState.create({ doc: text });
    const t = s.update({ changes: { from: s.doc.length, insert: "\nc\r\nd" } }).state; // CM normalizes input
    expect(encode(t.doc.toString(), format)).toBe("a\r\nb\r\nc\r\nd");
  });
  test("BOM does not stop a first-line heading from parsing", () => {
    const { text } = decode("﻿# Title\n");
    const s = EditorState.create({ doc: text, extensions: [markdown({ base: markdownLanguage })] });
    ensureSyntaxTree(s, s.doc.length, 5000);
    expect(syntaxTree(s).topNode.firstChild?.name).toBe("ATXHeading1");
  });
});
```

- [ ] **Step 2: Run** `npm test -- doc` → FAIL (module missing).

- [ ] **Step 3: Implement** — `src/doc.ts`

```ts
export type Eol = "\n" | "\r\n" | "\r";
export interface FileFormat {
  bom: boolean;
  eol: Eol;
  mixed: boolean;
}

export const DEFAULT_FORMAT: FileFormat = { bom: false, eol: "\n", mixed: false };

const BREAK = /\r\n|\r|\n/g;

export function decode(raw: string): { text: string; format: FileFormat } {
  const bom = raw.startsWith("﻿");
  const body = bom ? raw.slice(1) : raw;
  if (!body.includes("\r")) return { text: body, format: { bom, eol: "\n", mixed: false } };

  const counts = new Map<Eol, number>([["\n", 0], ["\r\n", 0], ["\r", 0]]);
  for (const m of body.matchAll(BREAK)) counts.set(m[0] as Eol, counts.get(m[0] as Eol)! + 1);
  let eol: Eol = "\n";
  for (const [kind, n] of counts) if (n > counts.get(eol)!) eol = kind; // ties keep earlier: LF > CRLF > CR
  const mixed = [...counts.values()].filter((n) => n > 0).length > 1;
  return { text: body.replace(BREAK, "\n"), format: { bom, eol, mixed } };
}

export function encode(text: string, format: FileFormat): string {
  const body = format.eol === "\n" ? text : text.replace(/\n/g, format.eol);
  return (format.bom ? "﻿" : "") + body;
}
```

- [ ] **Step 4: Run** `npm test -- doc` → PASS.

- [ ] **Step 5: Checkpoint** — ask user before committing.

---

### Task 4: Live preview decorations

**Files:**
- Create: `src/livePreview.ts`, `src/livePreview.test.ts`
- Modify: `src/styles.css` (append preview classes)

**Interfaces:**
- Produces:
  - `buildDecorations(state: EditorState, ranges: readonly { from: number; to: number }[]): DecorationSet` — pure; testable without a view. Every mark/hidden range lies inside one of `ranges`; no duplicates across ranges.
  - `livePreview: Extension` — the ViewPlugin (uses `view.visibleRanges`).
  - CSS classes: `cm-h1`…`cm-h6` (line), `cm-codeblock` (line), `cm-quote` (line), `cm-strong`, `cm-em`, `cm-icode`, `cm-link` (mark). Hidden markers are `Decoration.replace` with spec `{ hiddenMarker: true }`.

Rules:
- Headings: `ATXHeading1-6` and `SetextHeading1-2` → `cm-hN` on the heading's first line. Line-class precedence: heading > code block > quote (so `> # H` is an h1).
- Always hidden off active lines: `HeaderMark` (+ following space for ATX; the `===`/`---` underline for setext), `EmphasisMark`, `CodeMark`.
- Labeled links/images (`Link`, `Image` nodes): hide the opening `[` / `![` mark, and everything from the closing `]` mark to the end of the node (`](url "title")`, `][ref]`) — one range, so no stray spaces remain. Bare URLs and `<autolinks>` are never hidden.
- Hidden ranges are split per document line and only applied on non-active lines (a replace decoration must not span a line break; a multi-line link title stays visible on the cursor's line).
- "Active lines" = every line touched by any selection range.

- [ ] **Step 1: Write failing tests** — `src/livePreview.test.ts`

```ts
import { describe, expect, test } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { buildDecorations } from "./livePreview";

type D = { from: number; to: number; cls?: string; hidden: boolean };

function stateOf(doc: string, selection: EditorSelection) {
  const state = EditorState.create({ doc, selection, extensions: [markdown({ base: markdownLanguage })] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}
function decos(doc: string, selection: EditorSelection, ranges?: { from: number; to: number }[]): D[] {
  const state = stateOf(doc, selection);
  const out: D[] = [];
  buildDecorations(state, ranges ?? [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, to, v) => {
    out.push({ from, to, cls: v.spec.class, hidden: !!v.spec.hiddenMarker });
  });
  return out;
}
const cursor = (pos: number) => EditorSelection.single(pos);
const hiddenText = (doc: string, ds: D[]) => ds.filter((d) => d.hidden).map((d) => doc.slice(d.from, d.to));

const DOC = "## Title\n\nSome **bold** and *em* and `code`.\n";
const BODY = DOC.indexOf("Some");

describe("headings", () => {
  test("ATX heading line gets level class", () => {
    expect(decos(DOC, cursor(BODY)).some((d) => d.cls === "cm-h2" && d.from === 0)).toBe(true);
  });
  test("'## ' hidden when cursor elsewhere, shown on heading line", () => {
    expect(hiddenText(DOC, decos(DOC, cursor(BODY)))).toContain("## ");
    expect(hiddenText(DOC, decos(DOC, cursor(3)))).not.toContain("## ");
  });
  test("setext heading gets class; underline hidden off cursor", () => {
    const doc = "Title\n=====\n\nbody\n";
    const ds = decos(doc, cursor(doc.indexOf("body")));
    expect(ds.some((d) => d.cls === "cm-h1" && d.from === 0)).toBe(true);
    expect(hiddenText(doc, ds)).toContain("=====");
  });
  test("heading inside blockquote is a heading (precedence over quote)", () => {
    const doc = "x\n\n> # Quoted\n";
    const line = doc.indexOf(">");
    const ds = decos(doc, cursor(0)).filter((d) => d.from === line && d.cls);
    expect(ds.map((d) => d.cls)).toEqual(["cm-h1"]);
  });
});

describe("inline", () => {
  test("bold/em/code marks applied", () => {
    const cls = decos(DOC, cursor(0)).map((d) => d.cls);
    expect(cls).toEqual(expect.arrayContaining(["cm-strong", "cm-em", "cm-icode"]));
  });
  test("markers hidden off the cursor line", () => {
    const h = hiddenText(DOC, decos(DOC, cursor(0)));
    expect(h.filter((s) => s === "**")).toHaveLength(2);
    expect(h.filter((s) => s === "*")).toHaveLength(2);
    expect(h.filter((s) => s === "`")).toHaveLength(2);
  });
  test("markers shown on the cursor line", () => {
    expect(hiddenText(DOC, decos(DOC, cursor(BODY + 2)))).toEqual(["## "]);
  });
});

describe("links", () => {
  test("labeled link: syntax, destination and title hidden as one range, label kept", () => {
    const doc = 'x\n\nsee [site](https://a.b "T") now\n';
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(["[", '](https://a.b "T")']);
  });
  test("reference link: label kept, reference hidden", () => {
    const doc = "x\n\nsee [site][r] now\n\n[r]: https://a.b\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(expect.arrayContaining(["[", "][r]"]));
  });
  test("multi-line title: no hidden range spans a newline; cursor line stays visible", () => {
    const doc = 'x\n\n[a](u "t1\nt2") end\n';
    const ds = decos(doc, cursor(doc.indexOf("t2")));
    const h = hiddenText(doc, ds);
    for (const t of h) expect(t).not.toContain("\n");
    expect(h.some((t) => t.includes("t2"))).toBe(false);
    expect(h).toContain('](u "t1');
  });
  test("bare URL stays visible", () => {
    const doc = "x\n\nsee https://a.b now\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
  });
  test("autolink stays visible", () => {
    const doc = "x\n\nsee <https://a.b> now\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
  });
});

describe("selection", () => {
  test("multi-line selection reveals markers on every selected line", () => {
    const doc = "# A\n\n**b**\n";
    expect(hiddenText(doc, decos(doc, EditorSelection.single(0, doc.length)))).toEqual([]);
  });
});

describe("blocks", () => {
  test("fenced code lines get cm-codeblock", () => {
    const doc = "x\n\n```\nlet a\n```\n";
    expect(decos(doc, cursor(0)).filter((d) => d.cls === "cm-codeblock")).toHaveLength(3);
  });
  test("blockquote line gets cm-quote", () => {
    const doc = "x\n\n> quoted\n";
    expect(decos(doc, cursor(0)).some((d) => d.cls === "cm-quote")).toBe(true);
  });
});

describe("ranges", () => {
  const doc = "**aaaa bbbb cccc**\n";
  test("marks are clipped to the visible range", () => {
    const ds = decos(doc, cursor(doc.length), [{ from: 7, to: 11 }]);
    for (const d of ds.filter((d) => !d.hidden)) {
      expect(d.from).toBeGreaterThanOrEqual(7);
      expect(d.to).toBeLessThanOrEqual(11);
    }
  });
  test("no duplicates across disjoint ranges of one node", () => {
    const ds = decos(doc, cursor(doc.length), [{ from: 0, to: 6 }, { from: 12, to: doc.length - 1 }]);
    const keys = ds.map((d) => `${d.from}:${d.to}:${d.cls}:${d.hidden}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
```

- [ ] **Step 2: Run** `npm test -- livePreview` → FAIL (module missing).

- [ ] **Step 3: Implement** — `src/livePreview.ts`

```ts
import type { EditorState, Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

const ALWAYS_HIDE = new Set(["HeaderMark", "EmphasisMark", "CodeMark"]);
const LINKS = new Set(["Link", "Image"]);
const MARK: Record<string, Decoration> = {
  StrongEmphasis: Decoration.mark({ class: "cm-strong" }),
  Emphasis: Decoration.mark({ class: "cm-em" }),
  InlineCode: Decoration.mark({ class: "cm-icode" }),
  Link: Decoration.mark({ class: "cm-link" }),
};
const HEADING = [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-h${n}` }));
const CODEBLOCK = Decoration.line({ class: "cm-codeblock" });
const QUOTE = Decoration.line({ class: "cm-quote" });
const HIDDEN = Decoration.replace({ hiddenMarker: true });
const PRIO = { heading: 3, code: 2, quote: 1 } as const;

function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let l = a; l <= b; l++) lines.add(l);
  }
  return lines;
}

export function buildDecorations(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): DecorationSet {
  const active = activeLines(state);
  const tree = syntaxTree(state);
  const inline: Range<Decoration>[] = [];
  const seen = new Set<string>();
  const lineDecos = new Map<number, { deco: Decoration; prio: number }>();

  const setLine = (pos: number, deco: Decoration, prio: number) => {
    const from = state.doc.lineAt(pos).from;
    const cur = lineDecos.get(from);
    if (!cur || cur.prio < prio) lineDecos.set(from, { deco, prio });
  };
  const eachLine = (a: number, b: number, fn: (lineFrom: number) => void) => {
    for (let pos = a; pos <= b; ) {
      const line = state.doc.lineAt(pos);
      fn(line.from);
      pos = line.to + 1;
    }
  };
  const add = (deco: Decoration, a: number, b: number, key: string) => {
    if (b <= a || seen.has(key + a + ":" + b)) return;
    seen.add(key + a + ":" + b);
    inline.push(deco.range(a, b));
  };
  /** Hide [a, b) clipped to [from, to], one piece per document line, skipping active lines. */
  const hide = (a: number, b: number, from: number, to: number) => {
    for (let pos = a; pos < b; ) {
      const line = state.doc.lineAt(pos);
      if (!active.has(line.number)) add(HIDDEN, Math.max(pos, from), Math.min(b, line.to, to), "hide");
      pos = line.to + 1;
    }
  };

  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
        if (h) setLine(node.from, HEADING[Number(h[1]) - 1], PRIO.heading);
        else if (name === "FencedCode")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, CODEBLOCK, PRIO.code));
        else if (name === "Blockquote")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, QUOTE, PRIO.quote));

        const mark = MARK[name];
        if (mark) add(mark, Math.max(node.from, from), Math.min(node.to, to), name);

        if (ALWAYS_HIDE.has(name)) {
          let end = node.to;
          if (name === "HeaderMark" && state.sliceDoc(end, end + 1) === " ") end++;
          hide(node.from, end, from, to);
        } else if (LINKS.has(name)) {
          const marks = node.node.getChildren("LinkMark");
          if (marks.length >= 2) {
            hide(marks[0].from, marks[0].to, from, to); // "[" or "!["
            hide(marks[1].from, node.to, from, to); // "](url "title")" / "][ref]"
          }
          return false; // children (URL, LinkTitle, LinkMark) handled above
        }
      },
    });
  }

  const out = inline;
  for (const [lineFrom, { deco }] of lineDecos) out.push(deco.range(lineFrom));
  return Decoration.set(out, true);
}

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view.state, view.visibleRanges);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = buildDecorations(u.state, u.view.visibleRanges);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
```

Notes:
- `return false` for links skips their children, so emphasis *inside* a link label is not styled. Acceptable for the POC.
- A hidden marker clipped by a range boundary is only partially hidden for one frame until the viewport moves — invisible in practice (markers are 1–3 chars; ranges include margins).
- Setext underline (`===`) is a `HeaderMark` on its own line → hidden off-cursor, leaving an empty line. Acceptable.

- [ ] **Step 4: Append preview CSS to `src/styles.css`**

```css
/* rendered view */
.cm-h1, .cm-h2, .cm-h3, .cm-h4, .cm-h5, .cm-h6 { font-weight: 700; }
.cm-h1 { font-size: 1.4em; }
.cm-h2 { font-size: 1.25em; }
.cm-h3 { font-size: 1.12em; }
.cm-h4 { font-size: 1.05em; }
.cm-h5 { font-size: 1em; }
.cm-h6 { font-size: 0.95em; color: var(--muted); }
.cm-strong { font-weight: 700; }
.cm-em { font-style: italic; }
.cm-icode { background: var(--code-bg); border-radius: 3px; }
.cm-link { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.cm-codeblock { background: var(--code-bg); }
.cm-quote { border-left: 3px solid var(--muted); padding-left: 1ch; color: var(--muted); }
```

- [ ] **Step 5: Run** `npm test -- livePreview` → PASS. If a test fails because a lezer node name differs (e.g. `LinkTitle`, `SetextHeading1`), print names with `syntaxTree(state).iterate({ enter: n => console.log(n.name, n.from, n.to) })` and fix the sets/regex — do not loosen the test.

- [ ] **Step 6: Checkpoint** — ask user before committing.

---

### Task 5: Editor factory, view-mode toggle, safe keymap

**Files:**
- Create: `src/editor.ts`, `src/editor.test.ts`

**Interfaces:**
- Consumes: `livePreview` (Task 4).
- Produces:
  - `type ViewMode = "rendered" | "source"`
  - `createEditorState(text: string, mode: ViewMode, onDocChanged?: () => void): EditorState` — `text` is already decoded (Task 3).
  - `getMode(state: EditorState): ViewMode`
  - `toggleModeEffect(state: EditorState): StateEffect<unknown>`
  - `setEditableEffect(on: boolean): StateEffect<unknown>` — used to freeze the editor while quitting
  - `editorKeymap: readonly KeyBinding[]` (exported for tests)

- [ ] **Step 1: Write failing tests** — `src/editor.test.ts`

```ts
import { expect, test } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { createEditorState, editorKeymap, getMode, setEditableEffect, toggleModeEffect } from "./editor";

test("starts in requested mode", () => {
  expect(getMode(createEditorState("x", "rendered"))).toBe("rendered");
  expect(getMode(createEditorState("x", "source"))).toBe("source");
});

test("toggle flips mode and never changes text or selection", () => {
  const text = "# a\n**b**\n";
  let s = createEditorState(text, "rendered");
  s = s.update({ selection: EditorSelection.single(3, 6) }).state;
  const t = s.update({ effects: toggleModeEffect(s) }).state;
  expect(getMode(t)).toBe("source");
  expect(t.doc.toString()).toBe(text);
  expect(t.selection.eq(s.selection)).toBe(true);
  const back = t.update({ effects: toggleModeEffect(t) }).state;
  expect(getMode(back)).toBe("rendered");
  expect(back.doc.toString()).toBe(text);
});

test("toggle keeps undo history", () => {
  let s = createEditorState("a", "rendered");
  s = s.update({ changes: { from: 1, insert: "b" }, userEvent: "input.type" }).state;
  s = s.update({ effects: toggleModeEffect(s) }).state;
  let after = s;
  undo({ state: s, dispatch: (tr) => (after = tr.state) });
  expect(after.doc.toString()).toBe("a");
});

test("frozen editor blocks commands (undo) and unfreezing restores them", () => {
  let s = createEditorState("a", "rendered");
  s = s.update({ changes: { from: 1, insert: "b" }, userEvent: "input.type" }).state;
  const frozen = s.update({ effects: setEditableEffect(false) }).state;
  expect(frozen.facet(EditorView.editable)).toBe(false);
  expect(frozen.readOnly).toBe(true);
  expect(undo({ state: frozen, dispatch: () => {} })).toBe(false);
  // Any dispatched change (e.g. markdown Enter/Backspace, which ignore readOnly) is dropped.
  expect(frozen.update({ changes: { from: 0, insert: "z" } }).state.doc.toString()).toBe("ab");
  const thawed = frozen.update({ effects: setEditableEffect(true) }).state;
  let after = thawed;
  expect(undo({ state: thawed, dispatch: (tr) => (after = tr.state) })).toBe(true);
  expect(after.doc.toString()).toBe("a");
});

test("Mod-/ is not bound in the editor (menu owns it; CM default would insert <!-- -->)", () => {
  expect(editorKeymap.some((b) => b.key === "Mod-/")).toBe(false);
});
```
(`onDocChanged` runs from an update listener, which only fires inside an `EditorView`; it is checked manually in Task 7.)

- [ ] **Step 2: Run** `npm test -- editor` → FAIL.

- [ ] **Step 3: Implement** — `src/editor.ts`

```ts
import { Compartment, EditorState, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags as t } from "@lezer/highlight";
import { livePreview } from "./livePreview";

export type ViewMode = "rendered" | "source";

const sourceHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: t.heading, fontWeight: "700" },
    { tag: t.strong, fontWeight: "700" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.monospace, backgroundColor: "var(--code-bg)" },
    { tag: [t.link, t.url], color: "var(--accent)" },
    { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--muted)" },
    { tag: t.quote, color: "var(--muted)" },
  ]),
);

const modeCompartment = new Compartment();
const editableCompartment = new Compartment();
const modeExtension = (mode: ViewMode): Extension => (mode === "rendered" ? livePreview : sourceHighlight);

export const editorKeymap: readonly KeyBinding[] = [
  ...defaultKeymap.filter((b) => b.key !== "Mod-/"),
  ...historyKeymap,
];

export function createEditorState(text: string, mode: ViewMode, onDocChanged?: () => void): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      history(),
      keymap.of(editorKeymap),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage }),
      modeCompartment.of(modeExtension(mode)),
      editableCompartment.of(editableExtension(true)),
      onDocChanged ? EditorView.updateListener.of((u) => { if (u.docChanged) onDocChanged(); }) : [],
    ],
  });
}

export function getMode(state: EditorState): ViewMode {
  return modeCompartment.get(state) === livePreview ? "rendered" : "source";
}

export function toggleModeEffect(state: EditorState): StateEffect<unknown> {
  return modeCompartment.reconfigure(modeExtension(getMode(state) === "rendered" ? "source" : "rendered"));
}

// Frozen = no DOM input (`editable`), commands report read-only (`readOnly`), and any change
// that still gets dispatched — e.g. lang-markdown's Enter/Backspace ignore readOnly — is dropped.
const editableExtension = (on: boolean): Extension =>
  on ? [] : [EditorView.editable.of(false), EditorState.readOnly.of(true), EditorState.changeFilter.of(() => false)];

export function setEditableEffect(on: boolean): StateEffect<unknown> {
  return editableCompartment.reconfigure(editableExtension(on));
}
```

- [ ] **Step 4: Run** `npm test` → all PASS.

- [ ] **Step 5: Checkpoint** — ask user before committing.

---

### Task 6: DocumentController (new/open/save/save-as/dirty/close guard)

Host-agnostic so it runs in Node tests; Task 7 supplies the Tauri host.

Concurrency model: every public action runs through one promise queue (`exclusive`), so a slow read/save can never interleave with another open/save/close. Internals (`doSave`, `doConfirmDiscard`, …) call each other directly to avoid self-deadlock. User typing is not queued, so: (a) `saved` is the doc snapshot taken *before* the write; (b) after a "Save" choice the guard re-checks `isDirty()`; (c) opening captures the doc the user approved dropping; if it changed during the read, the guard runs again and the file is **re-read** (so a save to that same file is picked up). Once quitting is approved, the controller is `closing`: the editor is frozen and every later action is a no-op; if the exit call fails, both are undone.

**Files:**
- Create: `src/controller.ts`, `src/controller.test.ts`

**Interfaces:**
- Consumes: `createEditorState`, `getMode` (Task 5); `decode`, `encode`, `FileFormat`, `DEFAULT_FORMAT` (Task 3). (`setEditableEffect` is applied by the host's `EditorHandle.setEditable`, Task 7.)
- Produces:

```ts
export type SaveChoice = "save" | "discard" | "cancel";
export interface Host {
  readFile(path: string): Promise<string>;          // rejects with message
  writeFile(path: string, contents: string): Promise<void>;
  pickOpenPath(): Promise<string | null>;
  pickSavePath(suggested: string): Promise<string | null>;
  askSaveChanges(name: string): Promise<SaveChoice>;
  showError(title: string, message: string): Promise<void>;
  setTitle(title: string): void;
}
export interface EditorHandle { getState(): EditorState; setState(s: EditorState): void; setEditable(on: boolean): void; }
export class DocumentController {
  constructor(host: Host, editor: EditorHandle, onDocChanged: () => void);
  readonly path: string | null;
  isDirty(): boolean;
  title(): string;                       // "name.md" or "name.md •"; "Untitled" when no path
  refreshTitle(): void;                  // host.setTitle(title()) if changed
  newDocument(): Promise<void>;          // guarded, queued
  open(): Promise<void>;                 // guarded, picker, queued
  openPath(path: string): Promise<void>; // guarded, queued; no-op if it's the current clean file
  save(): Promise<boolean>;              // queued; false = not saved
  saveAs(): Promise<boolean>;            // queued
  confirmDiscard(): Promise<boolean>;    // queued; true = safe to drop current doc
  closeAndQuit(exit: () => Promise<void>): Promise<void>; // queued; guard, freeze, exit
}
export function displayName(path: string | null): string;
```

- [ ] **Step 1: Write failing tests** — `src/controller.test.ts`

```ts
import { describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { EditorState } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { DocumentController, displayName, type Host, type SaveChoice } from "./controller";

type Opts = {
  files?: Record<string, string>;
  choice?: SaveChoice;
  savePath?: string | null;
  writeFails?: boolean;
  duringRead?: () => void;
  duringWrite?: () => void;
};

function setup(opts: Opts = {}) {
  const files: Record<string, string> = { ...(opts.files ?? {}) };
  const errors: string[] = [];
  const titles: string[] = [];
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      await Promise.resolve();
      opts.duringRead?.();
      if (!(p in files)) throw `Could not read ${p}`;
      return files[p];
    }),
    writeFile: vi.fn(async (p: string, c: string) => {
      await Promise.resolve();
      opts.duringWrite?.();
      if (opts.writeFails) throw `Could not save ${p}`;
      files[p] = c;
    }),
    pickOpenPath: vi.fn(async () => Object.keys(files)[0] ?? null),
    pickSavePath: vi.fn(async () => (opts.savePath === undefined ? "/tmp/new.md" : opts.savePath)),
    askSaveChanges: vi.fn(async () => opts.choice ?? "cancel"),
    showError: vi.fn(async (_t: string, m: string) => void errors.push(m)),
    setTitle: (t: string) => void titles.push(t),
  };
  let state!: EditorState;
  let editable = true;
  const editor = {
    getState: () => state,
    setState: (s: EditorState) => void (state = s),
    setEditable: (on: boolean) => void (editable = on),
  };
  const c = new DocumentController(host, editor, () => {});
  const type = (text: string) => {
    state = state.update({ changes: { from: state.doc.length, insert: text }, userEvent: "input.type" }).state;
  };
  const text = () => state.doc.toString();
  return { c, host, files, errors, titles, type, text, getState: () => state, setState: editor.setState, isEditable: () => editable };
}

test("displayName", () => {
  expect(displayName(null)).toBe("Untitled");
  expect(displayName("/a/b/notes.md")).toBe("notes.md");
});

describe("dirty + title", () => {
  test("fresh document is clean, titled Untitled", () => {
    const { c } = setup();
    expect(c.isDirty()).toBe(false);
    expect(c.title()).toBe("Untitled");
  });
  test("typing makes it dirty; undo back to saved makes it clean", () => {
    const { c, type, getState, setState } = setup();
    type("x");
    expect(c.isDirty()).toBe(true);
    expect(c.title()).toBe("Untitled •");
    let s = getState();
    undo({ state: s, dispatch: (tr) => (s = tr.state) });
    setState(s);
    expect(c.isDirty()).toBe(false);
  });
});

describe("open", () => {
  test("openPath loads decoded text; save writes original bytes back", async () => {
    const { c, files, text } = setup({ files: { "/d/a.md": "﻿# A\r\nb\r\n" } });
    await c.openPath("/d/a.md");
    expect(text()).toBe("# A\nb\n");
    expect(c.path).toBe("/d/a.md");
    expect(c.title()).toBe("a.md");
    files["/d/a.md"] = "changed on disk";
    expect(await c.save()).toBe(true);
    expect(files["/d/a.md"]).toBe("﻿# A\r\nb\r\n");
  });
  test("unreadable file → error, current doc untouched", async () => {
    const { c, errors, type, text } = setup({ choice: "discard" });
    type("keep me");
    await c.openPath("/missing.md");
    expect(errors).toHaveLength(1);
    expect(text()).toBe("keep me");
    expect(c.path).toBeNull();
  });
  test("dirty + cancel → nothing opened, picker not shown", async () => {
    const { c, host, type } = setup({ files: { "/a.md": "A" }, choice: "cancel" });
    type("x");
    await c.open();
    expect(host.pickOpenPath).not.toHaveBeenCalled();
    expect(c.path).toBeNull();
  });
  test("dirty + Don't Save + open → asked once, file loaded", async () => {
    const { c, host, type, text } = setup({ files: { "/a.md": "A" }, choice: "discard" });
    type("x");
    await c.openPath("/a.md");
    expect(host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(text()).toBe("A");
    expect(c.isDirty()).toBe(false);
  });
  test("reopen current dirty file, Save, type during read, Save again → newest text kept", async () => {
    let typed = false;
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({
      files: { "/a.md": "A" },
      choice: "save",
      duringRead: () => { if (ctx.c.path && !typed) { typed = true; ctx.type("late"); } },
    });
    await ctx.c.openPath("/a.md"); // initial open: path null → no typing
    ctx.type("x");
    await ctx.c.openPath("/a.md");
    expect(ctx.files["/a.md"]).toBe("Axlate");
    expect(ctx.text()).toBe("Axlate");
    expect(ctx.c.isDirty()).toBe(false);
  });
  test("typing during a slow read → asked again; cancel keeps the typing", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, choice: "cancel", duringRead: () => ctx.type("typed") });
    await ctx.c.openPath("/a.md");
    expect(ctx.host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(ctx.text()).toBe("typed");
    expect(ctx.c.path).toBeNull();
  });
  test("re-opening the current clean file is a no-op", async () => {
    const { c, host } = setup({ files: { "/a.md": "A" } });
    await c.openPath("/a.md");
    await c.openPath("/a.md");
    expect(host.readFile).toHaveBeenCalledTimes(1);
  });
  test("queued actions run in order", async () => {
    const { c, text } = setup({ files: { "/a.md": "A", "/b.md": "B" } });
    const p1 = c.openPath("/a.md");
    const p2 = c.openPath("/b.md");
    await Promise.all([p1, p2]);
    expect(text()).toBe("B");
    expect(c.path).toBe("/b.md");
  });
});

describe("save", () => {
  test("untitled save asks for path and writes exact text", async () => {
    const { c, files, type } = setup();
    type("hello");
    expect(await c.save()).toBe(true);
    expect(files["/tmp/new.md"]).toBe("hello");
    expect(c.path).toBe("/tmp/new.md");
    expect(c.isDirty()).toBe(false);
  });
  test("save-as cancelled → false, still dirty, nothing written", async () => {
    const { c, host, type } = setup({ savePath: null });
    type("x");
    expect(await c.save()).toBe(false);
    expect(host.writeFile).not.toHaveBeenCalled();
    expect(c.isDirty()).toBe(true);
  });
  test("write failure → error shown, still dirty, path unchanged", async () => {
    const { c, errors, type } = setup({ files: { "/a.md": "A" }, writeFails: true });
    await c.openPath("/a.md");
    type("x");
    expect(await c.save()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(c.isDirty()).toBe(true);
    expect(c.path).toBe("/a.md");
  });
  test("failed save-as does not switch path", async () => {
    const { c, type } = setup({ files: { "/a.md": "A" }, writeFails: true, savePath: "/b.md" });
    await c.openPath("/a.md");
    type("x");
    expect(await c.saveAs()).toBe(false);
    expect(c.path).toBe("/a.md");
  });
  test("typing during a save keeps the doc dirty", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, duringWrite: () => ctx.type("late") });
    await ctx.c.openPath("/a.md");
    ctx.type("x");
    expect(await ctx.c.save()).toBe(true);
    expect(ctx.files["/a.md"]).toBe("Ax");
    expect(ctx.c.isDirty()).toBe(true);
  });
});

describe("confirmDiscard", () => {
  test("clean → true without asking", async () => {
    const { c, host } = setup();
    expect(await c.confirmDiscard()).toBe(true);
    expect(host.askSaveChanges).not.toHaveBeenCalled();
  });
  test("dirty + cancel → false", async () => {
    const { c, type } = setup({ choice: "cancel" });
    type("x");
    expect(await c.confirmDiscard()).toBe(false);
  });
  test("dirty + discard → true", async () => {
    const { c, type } = setup({ choice: "discard" });
    type("x");
    expect(await c.confirmDiscard()).toBe(true);
  });
  test("dirty + save + write fails → false", async () => {
    const { c, type } = setup({ files: { "/a.md": "A" }, choice: "save", writeFails: true });
    await c.openPath("/a.md");
    type("x");
    expect(await c.confirmDiscard()).toBe(false);
  });
  test("dirty + save, but user typed during the write → false (nothing dropped)", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, choice: "save", duringWrite: () => ctx.type("late") });
    await ctx.c.openPath("/a.md");
    ctx.type("x");
    expect(await ctx.c.confirmDiscard()).toBe(false);
  });
  test("newDocument when dirty + discard → empty untitled", async () => {
    const { c, type, text } = setup({ choice: "discard" });
    type("x");
    await c.newDocument();
    expect(text()).toBe("");
    expect(c.path).toBeNull();
  });
});

describe("closeAndQuit", () => {
  test("dirty + cancel → no exit, still editable", async () => {
    const { c, type, isEditable } = setup({ choice: "cancel" });
    type("x");
    const exit = vi.fn(async () => {});
    await c.closeAndQuit(exit);
    expect(exit).not.toHaveBeenCalled();
    expect(isEditable()).toBe(true);
  });
  test("approved → editor frozen, exit called, later actions are no-ops", async () => {
    const { c, host, type, isEditable } = setup({ choice: "discard" });
    type("x");
    let release!: () => void;
    const exit = vi.fn(() => new Promise<void>((r) => (release = r)));
    const quitting = c.closeAndQuit(exit);
    const save = c.save(); // queued behind the quit
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(isEditable()).toBe(false);
    release();
    await quitting;
    expect(await save).toBe(false);
    expect(host.pickSavePath).not.toHaveBeenCalled();
  });
  test("exit failure → unfrozen, actions work again", async () => {
    const { c, isEditable } = setup();
    await expect(c.closeAndQuit(async () => { throw "nope"; })).rejects.toBe("nope");
    expect(isEditable()).toBe(true);
    await c.newDocument();
    expect(c.path).toBeNull();
  });
});

test("corpus round-trips byte-identical through decode → editor → encode", async () => {
  execFileSync("python3", ["benchmark/corpus/gen.py"], { stdio: "ignore" });
  for (const name of ["small", "medium", "large"]) {
    const path = `benchmark/corpus/${name}.md`;
    const raw = readFileSync(path, "utf8");
    for (const variant of [raw, raw.replace(/\n/g, "\r\n"), "﻿" + raw]) {
      const { c, files } = setup({ files: { [path]: variant } });
      await c.openPath(path);
      files[path] = "";
      expect(await c.save()).toBe(true);
      expect(files[path] === variant).toBe(true); // avoid printing a 10 MB diff
    }
  }
});
```

- [ ] **Step 2: Run** `npm test -- controller` → FAIL.

- [ ] **Step 3: Implement** — `src/controller.ts`

```ts
import type { EditorState, Text } from "@codemirror/state";
import { createEditorState, getMode } from "./editor";
import { DEFAULT_FORMAT, decode, encode, type FileFormat } from "./doc";

export type SaveChoice = "save" | "discard" | "cancel";

export interface Host {
  readFile(path: string): Promise<string>;
  writeFile(path: string, contents: string): Promise<void>;
  pickOpenPath(): Promise<string | null>;
  pickSavePath(suggested: string): Promise<string | null>;
  askSaveChanges(name: string): Promise<SaveChoice>;
  showError(title: string, message: string): Promise<void>;
  setTitle(title: string): void;
}

export interface EditorHandle {
  getState(): EditorState;
  setState(s: EditorState): void;
  setEditable(on: boolean): void;
}

export function displayName(path: string | null): string {
  return path ? path.split("/").pop() || path : "Untitled";
}

export class DocumentController {
  path: string | null = null;
  private format: FileFormat = DEFAULT_FORMAT;
  private saved: Text;
  private lastTitle = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closing = false;

  constructor(private host: Host, private editor: EditorHandle, private onDocChanged: () => void) {
    this.editor.setState(createEditorState("", "rendered", onDocChanged));
    this.saved = this.editor.getState().doc;
    this.refreshTitle();
  }

  /** Run actions one at a time, in call order. After quitting is approved, actions return `idle`. */
  private exclusive<T>(fn: () => Promise<T>, idle: T): Promise<T> {
    const guarded = () => (this.closing ? Promise.resolve(idle) : fn());
    const run = this.queue.then(guarded, guarded);
    this.queue = run.catch(() => undefined);
    return run;
  }

  isDirty(): boolean {
    const doc = this.editor.getState().doc;
    if (doc === this.saved) return false;
    return doc.length !== this.saved.length || !doc.eq(this.saved);
  }

  title(): string {
    return displayName(this.path) + (this.isDirty() ? " •" : "");
  }

  refreshTitle(): void {
    const t = this.title();
    if (t !== this.lastTitle) {
      this.lastTitle = t;
      this.host.setTitle(t);
    }
  }

  newDocument = () => this.exclusive(async () => {
    if (await this.doConfirmDiscard()) this.load("", DEFAULT_FORMAT, null);
  }, undefined);

  open = () => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return;
    const approved = this.editor.getState().doc;
    const p = await this.host.pickOpenPath();
    if (p) await this.doRead(p, approved);
  }, undefined);

  openPath = (path: string) => this.exclusive(async () => {
    if (path === this.path && !this.isDirty()) return;
    if (await this.doConfirmDiscard()) await this.doRead(path, this.editor.getState().doc);
  }, undefined);

  save = () => this.exclusive(() => this.doSave(), false);
  saveAs = () => this.exclusive(() => this.doSaveAs(), false);
  confirmDiscard = () => this.exclusive(() => this.doConfirmDiscard(), false);

  /** Guard, then freeze the editor and call `exit`. If `exit` fails, unfreeze and rethrow. */
  closeAndQuit = (exit: () => Promise<void>) => this.exclusive(async () => {
    if (!(await this.doConfirmDiscard())) return;
    this.closing = true;
    this.editor.setEditable(false);
    try {
      await exit();
    } catch (e) {
      this.closing = false;
      this.editor.setEditable(true);
      throw e;
    }
  }, undefined);

  private load(text: string, format: FileFormat, path: string | null): void {
    const mode = getMode(this.editor.getState());
    this.editor.setState(createEditorState(text, mode, this.onDocChanged));
    this.saved = this.editor.getState().doc;
    this.format = format;
    this.path = path;
    this.refreshTitle();
  }

  private async doConfirmDiscard(): Promise<boolean> {
    if (!this.isDirty()) return true;
    const choice = await this.host.askSaveChanges(displayName(this.path));
    if (choice === "discard") return true;
    if (choice === "save") return (await this.doSave()) && !this.isDirty();
    return false;
  }

  /** `approved` = the doc the user already agreed to drop. */
  private async doRead(path: string, approved: Text): Promise<void> {
    for (;;) {
      let raw: string;
      try {
        raw = await this.host.readFile(path);
      } catch (e) {
        await this.host.showError("Could not open file", String(e));
        return;
      }
      if (this.editor.getState().doc === approved) {
        const { text, format } = decode(raw);
        this.load(text, format, path);
        return;
      }
      // The user typed while the file was loading: ask again, then re-read
      // (they may have just saved into this very file).
      if (!(await this.doConfirmDiscard())) return;
      approved = this.editor.getState().doc;
    }
  }

  private async doSave(): Promise<boolean> {
    return this.path ? this.writeTo(this.path) : this.doSaveAs();
  }

  private async doSaveAs(): Promise<boolean> {
    const p = await this.host.pickSavePath(this.path ?? "Untitled.md");
    return p ? this.writeTo(p) : false;
  }

  private async writeTo(path: string): Promise<boolean> {
    const state = this.editor.getState(); // snapshot: edits typed during the write stay dirty
    try {
      await this.host.writeFile(path, encode(state.doc.toString(), this.format));
    } catch (e) {
      await this.host.showError("Could not save file", String(e));
      return false;
    }
    this.saved = state.doc;
    this.path = path;
    this.refreshTitle();
    return true;
  }
}
```
Note: "Don't Save" leaves the doc dirty until `load`, which is why `doRead` compares against the approved snapshot instead of calling the guard again unconditionally.

- [ ] **Step 4: Run** `npm test` → all PASS (corpus test takes a few seconds: it generates a 10 MB file).

- [ ] **Step 5: Checkpoint** — ask user before committing.

---

### Task 7: Native menu, lifecycle and Tauri wiring

Single-window app: closing the window = quitting. Every exit path funnels into the frontend guard, then `quit_app`.

**Files:**
- Create: `src-tauri/src/menu.rs`
- Modify: `src-tauri/src/lib.rs`, `src/main.ts` (replace stub)

**Interfaces:**
- Consumes: `DocumentController`, `Host`, `SaveChoice` (Task 6); `toggleModeEffect`, `setEditableEffect` (Task 5); `read_file`, `write_file` (Task 2).
- Produces (Rust → TS events): `"menu"` with payload id ∈ `new | open | save | save_as | close | quit | toggle_view`; `"open-path"` with a file path.
- Produces (commands): `take_initial_file() -> Option<String>`, `quit_app()`, `mark_ready()`.

- [ ] **Step 1: `src-tauri/src/menu.rs`**

```rust
use tauri::menu::{Menu, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

fn item<R: Runtime>(app: &AppHandle<R>, id: &str, label: &str, accel: &str) -> tauri::Result<MenuItem<R>> {
    MenuItemBuilder::with_id(id, label).accelerator(accel).build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = SubmenuBuilder::new(app, "Shrike")
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item(app, "quit", "Quit Shrike", "CmdOrCtrl+Q")?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item(app, "new", "New", "CmdOrCtrl+N")?)
        .item(&item(app, "open", "Open…", "CmdOrCtrl+O")?)
        .separator()
        .item(&item(app, "save", "Save", "CmdOrCtrl+S")?)
        .item(&item(app, "save_as", "Save As…", "CmdOrCtrl+Shift+S")?)
        .separator()
        .item(&item(app, "close", "Close Window", "CmdOrCtrl+W")?)
        .build()?;
    // Predefined items: Cmd+Z reaches CodeMirror as a `historyUndo` beforeinput event, which its history handles.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item(app, "toggle_view", "Toggle Source View", "CmdOrCtrl+/")?)
        .build()?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view])
}
```
If `"CmdOrCtrl+/"` fails to parse at startup, use `"CmdOrCtrl+Slash"`.

- [ ] **Step 2: `src-tauri/src/lib.rs` (full)**

```rust
mod files;
mod menu;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{Emitter, Manager, RunEvent};

/// File passed on the command line or via Finder before the frontend was ready.
struct InitialFile(Mutex<Option<String>>);
/// Set once the frontend has approved quitting, so ExitRequested lets it through.
struct Quitting(AtomicBool);
struct Started(Instant);

#[tauri::command]
fn take_initial_file(state: tauri::State<InitialFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// Prints launch-to-editable time when SHRIKE_TIMING is set (one call at boot; never on keystrokes).
#[tauri::command]
fn mark_ready(state: tauri::State<Started>) {
    if std::env::var_os("SHRIKE_TIMING").is_some() {
        eprintln!("shrike: ready in {} ms", state.0.elapsed().as_millis());
    }
}

pub fn run() {
    let started = Instant::now();
    let initial = std::env::args().skip(1).find(|a| !a.starts_with('-'));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(InitialFile(Mutex::new(initial)))
        .manage(Quitting(AtomicBool::new(false)))
        .manage(Started(started))
        .menu(menu::build)
        .on_menu_event(|app, event| {
            let _ = app.emit("menu", event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            files::read_file,
            files::write_file,
            take_initial_file,
            quit_app,
            mark_ready
        ])
        .build(tauri::generate_context!())
        .expect("error while building Shrike");

    app.run(|app, event| match event {
        // Dock → Quit / system quit (code None) while the window is open: route through the
        // frontend's unsaved-changes guard, which calls quit_app when it's safe.
        RunEvent::ExitRequested { code: None, api, .. }
            if !app.state::<Quitting>().0.load(Ordering::SeqCst) && !app.webview_windows().is_empty() =>
        {
            api.prevent_exit();
            let _ = app.emit("menu", "quit");
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if let Some(path) = urls.iter().find_map(|u| u.to_file_path().ok()) {
                let p = path.to_string_lossy().into_owned();
                *app.state::<InitialFile>().0.lock().unwrap() = Some(p.clone());
                let _ = app.emit("open-path", p);
            }
        }
        _ => {}
    });
}
```
Notes:
- Race: the frontend registers its `open-path` listener **first**, then calls `take_initial_file`. A Finder open landing between the two arrives twice; `openPath` of the current clean file is a no-op (Task 6).
- Dock Quit: if Tauri 2.12 does not deliver `ExitRequested` for it (tauri#9198 / #13778), the manual check in Step 5 fails → record it under "Known limitations" in the README (fix = native `applicationShouldTerminate:` bridge, out of POC scope). Do **not** claim it works without checking.

- [ ] **Step 3: `src/main.ts` (replace stub)**

```ts
import "./styles.css";
import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { message, open, save } from "@tauri-apps/plugin-dialog";
import { DocumentController, type Host, type SaveChoice } from "./controller";
import { setEditableEffect, toggleModeEffect } from "./editor";

const win = getCurrentWindow();
const MD_FILTER = [{ name: "Markdown", extensions: ["md", "markdown", "mdown", "txt"] }];

const host: Host = {
  readFile: (path) => invoke<string>("read_file", { path }),
  writeFile: (path, contents) => invoke<void>("write_file", { path, contents }),
  pickOpenPath: async () => {
    const p = await open({ multiple: false, directory: false, filters: MD_FILTER });
    return typeof p === "string" ? p : null;
  },
  pickSavePath: async (suggested) => (await save({ defaultPath: suggested, filters: MD_FILTER })) ?? null,
  askSaveChanges: async (name): Promise<SaveChoice> => {
    const r = await message(`Do you want to save the changes you made to “${name}”?`, {
      title: "Shrike",
      kind: "warning",
      buttons: { yes: "Save", no: "Don't Save", cancel: "Cancel" },
    });
    return r === "Save" ? "save" : r === "Don't Save" ? "discard" : "cancel";
  },
  showError: async (title, msg) => void (await message(msg, { title, kind: "error" })),
  setTitle: (t) => void win.setTitle(t),
};

const view = new EditorView({ parent: document.getElementById("editor")! });

// Dirty check is debounced: never runs on the keystroke path.
let titleTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleTitle = () => {
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => controller.refreshTitle(), 150);
};

const controller = new DocumentController(
  host,
  {
    getState: () => view.state,
    setState: (s) => view.setState(s),
    setEditable: (on) => view.dispatch({ effects: setEditableEffect(on) }),
  },
  scheduleTitle,
);

const quit = () => controller.closeAndQuit(() => invoke<void>("quit_app"));

const actions: Record<string, () => unknown> = {
  new: () => controller.newDocument(),
  open: () => controller.open(),
  save: () => controller.save(),
  save_as: () => controller.saveAs(),
  close: quit, // single-window app: close = quit
  quit,
  toggle_view: () => view.dispatch({ effects: toggleModeEffect(view.state) }),
};

async function boot() {
  try {
    await listen<string>("menu", (e) => void actions[e.payload]?.());
    await listen<string>("open-path", (e) => void controller.openPath(e.payload));
    await win.onCloseRequested((e) => {
      e.preventDefault(); // decide asynchronously; quit() exits the app if allowed
      void quit();
    });
    const initial = await invoke<string | null>("take_initial_file");
    if (initial) await controller.openPath(initial);
  } catch (e) {
    console.error("boot failed", e);
  } finally {
    view.focus();
    await win.show(); // always show, even if boot failed
    void invoke("mark_ready");
  }
}

void boot();
```

- [ ] **Step 4: Build checks**

Run: `npm test` → PASS; `npm run build` → OK; `cd src-tauri && cargo test && cargo clippy -- -D warnings` → OK.

- [ ] **Step 5: Manual checklist** (`npx tauri dev`; `python3 benchmark/corpus/gen.py` first)

1. ⌘O → `benchmark/corpus/medium.md` → title `medium.md`; rendered view: headings bold/sized, `**`/`*`/`` ` `` hidden off the cursor line, visible on it; a bare URL typed on a line stays visible after moving away.
2. ⌘/ → raw markdown with colouring; ⌘/ again → rendered. Text, cursor and scroll unchanged; ⌘Z still undoes earlier edits; ⌘/ never inserts `<!-- -->`.
3. Type a char → title gets ` •` within ~150 ms; ⌘Z → dot disappears.
4. Open + ⌘S without edits → `cmp` against a pristine copy reports no difference. Repeat with a CRLF copy (`perl -pe 's/\n/\r\n/' medium.md > crlf.md`).
5. With unsaved changes, each of ⌘N, ⌘O, ⌘W, red close button, ⌘Q, **Dock icon → Quit** → Save / Don't Save / Cancel. Cancel → nothing changes. Don't Save → proceeds. Save on Untitled → save dialog; cancelling it aborts. If Dock Quit exits without asking, add it to README "Known limitations" (see Step 2 note).
6. Save As into a read-only folder (`mkdir /tmp/ro && chmod 555 /tmp/ro`) → error dialog; title still has `•`; no temp file left in `/tmp/ro`.
7. Open a binary file (`cp /bin/ls /tmp/x.md`) → error dialog; current doc untouched.
8. ⌘X/⌘C/⌘V/⌘A work. Paste multi-line text into a CRLF file, save → `file crlf.md` still reports CRLF.

- [ ] **Step 6: Checkpoint** — ask user before committing.

---

### Task 8: Release build, performance sanity, docs

**Files:**
- Modify: `README.md` (root)

- [ ] **Step 1: Release build**

Run: `npx tauri build --bundles app`
Expected: `src-tauri/target/release/bundle/macos/Shrike.app`; editor styled exactly as in dev (CSP check). Record `du -sh` of it.

- [ ] **Step 2: Launch with a file + large doc check**

```bash
APP=src-tauri/target/release/bundle/macos/Shrike.app
$APP/Contents/MacOS/shrike "$PWD/benchmark/corpus/large.md"
```
Expected: 10 MB file opens; typing mid-document and scrolling show no visible lag; ⌘/ toggle is instant. Also via Finder: `open -a "$APP" benchmark/corpus/small.md` → that file opens (RunEvent::Opened path).

- [ ] **Step 3: Rough launch-to-editable time (ms)**

```bash
for i in 1 2 3 4 5; do
  SHRIKE_TIMING=1 $APP/Contents/MacOS/shrike "$PWD/benchmark/corpus/small.md" 2>&1 | grep -m1 "ready in" &
  sleep 3; pkill -f "$APP/Contents/MacOS/shrike"; wait
done
```
Expected: five `shrike: ready in N ms` lines (first run = cold cache). Record median + first run in README as "rough". Also do it once with `large.md`.

- [ ] **Step 4: Update root `README.md`**

```markdown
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
- Launch-to-editable (rough, M5 Pro): <median> ms small.md, <ms> ms large.md, bundle <size>.
- Known limitations: <fill from Task 7 Step 5 — e.g. Dock Quit, if it bypasses the save prompt>.

Design: docs/specs/2026-10-13-poc-editor-design.md · Plan: docs/plans/2026-10-13-poc-editor.md
```
(Replace the `<…>` values with the numbers measured in Steps 1–3 and the result of the Dock Quit check.)

- [ ] **Step 5: Final verification** — `npm test`, `npm run build`, `cargo test`, `cargo clippy -- -D warnings` all green; Task 7 manual checklist passes on the release build. Checkpoint — ask user before committing.
