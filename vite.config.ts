/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  // Don't watch the Rust side: src-tauri/target holds ~12k build files and kept Vite busy.
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  // CodeMirror breaks if two copies of @codemirror/state load. Pre-bundle all of it together up
  // front so the dev dep cache can't end up with a second copy (seen as an unstyled bare editor).
  resolve: { dedupe: ["@codemirror/state", "@codemirror/view", "@codemirror/language", "@lezer/common", "@lezer/highlight"] },
  optimizeDeps: {
    include: ["@codemirror/state", "@codemirror/view", "@codemirror/language", "@codemirror/commands", "@codemirror/lang-markdown", "@lezer/highlight"],
  },
  build: { target: "safari16", sourcemap: false },
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30000 },
});
