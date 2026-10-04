// Host adapter. In Tauri: config + logging via Rust commands (see ../../tauri/).
// In a plain browser (dev/smoke tests): ?doc=<url>&autotype=<n>&scroll=1, log to console.
import { invoke } from "@tauri-apps/api/core";

const inTauri = "__TAURI_INTERNALS__" in window;

export const shell = inTauri
  ? {
      init: () => invoke("init"), // → { doc, autotype, scroll }
      log: (lines) => invoke("log", { lines }), // resolves once written
    }
  : {
      async init() {
        const q = new URLSearchParams(location.search);
        const url = q.get("doc");
        return { doc: url ? await (await fetch(url)).text() : "# Shrike\n\nNo `?doc=` given.\n", autotype: +q.get("autotype") || 0, scroll: q.get("scroll") === "1" };
      },
      log: (lines) => console.log(lines),
    };
