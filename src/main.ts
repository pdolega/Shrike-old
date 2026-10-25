import "./styles.css";
import type { TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { message } from "@tauri-apps/plugin-dialog";
import { Autosave } from "./autosave";
import { DocumentController, type ExternalChoice, type Host, type SaveChoice, type Snapshot } from "./controller";
import { setEditableEffect, toggleModeEffect } from "./editor";
import { nextAgentChange, previousAgentChange } from "./agentMarks";
import { toggleDim } from "./dim";
import { installMcp } from "./mcp";
import { AiClient, aiKeys } from "./ai";
import { Alternatives } from "./alternatives";
import { InlineAssist } from "./inlineAssist";
import { getIdentity } from "./bridge";
import { showKeyDialog } from "./aiKeyDialog";
import { fileHost, imageHost, recoveryStore } from "./host";
import { imageCache, setImageHost } from "./images";
import { quitter } from "./quit";

/** `revealed`: the window is visible (the recovery prompt is a sheet on it). */
function makeHost(setTitle: (t: string) => void, revealed: Promise<void>): Host {
  return {
    ...fileHost(invoke),
    askSaveChanges: async (name): Promise<SaveChoice> => {
      const r = await message(`Do you want to save the changes you made to “${name}”?`, {
        title: "Shrike",
        kind: "warning",
        buttons: { yes: "Save", no: "Don't Save", cancel: "Cancel" },
      });
      return r === "Save" ? "save" : r === "Don't Save" ? "discard" : "cancel";
    },
    // Shown by Rust (prompt.rs), failing closed: anything but an explicit Overwrite/Reload is Cancel.
    askExternalChange: async (name, change): Promise<ExternalChoice> => {
      const r = await invoke<string>("ask_external_change", { name, change });
      return r === "overwrite" || r === "reload" ? r : "cancel";
    },
    showError: async (title, msg) => void (await message(msg, { title, kind: "error" })),
    showNotice: async (title, msg) => void (await message(msg, { title, kind: "info" })),
    setTitle,
    // Shown by Rust (recovery.rs), failing closed: only an explicit Recover restores.
    takeRecovery: async () => {
      await revealed;
      return invoke<Snapshot | null>("take_recovery");
    },
  };
}

/** Resolves when the IME composition in `view` ends, or after `ms`. */
function compositionEnd(view: EditorView, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      view.contentDOM.removeEventListener("compositionend", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    view.contentDOM.addEventListener("compositionend", done);
  });
}

/** Last-resort handler for controller/dialog failures: never leave a promise rejection unhandled. */
function reportTo(host: Host | undefined) {
  return (e: unknown) => {
    console.error("Shrike:", e);
    host?.showError("Shrike", String(e)).catch((e2) => console.error("showError failed", e2));
  };
}

async function boot() {
  let view: EditorView | undefined;
  let shown = false;
  let markRevealed!: () => void;
  const revealed = new Promise<void>((r) => (markRevealed = r));
  // Show exactly once: before opening the launch file (its error sheet needs a visible
  // parent window), or in `finally` if boot threw earlier.
  const reveal = async () => {
    if (shown) return;
    shown = true;
    try {
      view?.focus();
    } catch (e) {
      console.error("focus failed", e);
    }
    try {
      await getCurrentWindow().show(); // always show, even if boot failed
    } catch (e) {
      console.error("show failed", e);
    }
    markRevealed();
  };
  try {
    const win = getCurrentWindow();
    const host = makeHost((t) => void win.setTitle(t).catch((e) => console.error("setTitle failed", e)), revealed);
    const report = reportTo(host);
    const ev = new EditorView({ parent: document.getElementById("editor")! });
    view = ev;

    // Dirty check is debounced: never runs on the keystroke path.
    let titleTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleTitle = () => {
      clearTimeout(titleTimer);
      titleTimer = setTimeout(() => controller.refreshTitle(), 150);
    };

    // AI (#12): the key sheet, and requests bound to the open document's identity. Before the
    // controller: it installs editor states through `documentReplaced`.
    const keys = aiKeys(invoke);
    const ai = new AiClient(() => getIdentity(ev.state), invoke);
    const aiTarget = { get state() { return ev.state; }, dispatch: (s: TransactionSpec) => ev.dispatch(s), isBusy: () => controller.isBusy() };
    const notifier = (title: string) => (m: string) => void message(m, { title, kind: "info" }).catch((e) => console.error("message failed", e));
    const alternatives = new Alternatives({ target: aiTarget, client: ai, hasKey: keys.isSet, notify: notifier("Alternatives") });
    const inlineAssist = new InlineAssist({ target: aiTarget, client: ai, hasKey: keys.isSet, notify: notifier("Inline Assist"), focus: () => ev.focus() });

    setImageHost(imageHost(invoke));
    const store = recoveryStore(invoke);
    const controller = new DocumentController(
      host,
      {
        getState: () => ev.state,
        // A new document state: a pending AI session request for the old one is cancelled.
        // Its images' blob URLs are revoked (#18: the cache is per document session).
        setState: (s) => (alternatives.documentReplaced(), inlineAssist.documentReplaced(), imageCache.documentReplaced(), ev.setState(s)),
        dispatch: (spec) => ev.dispatch(spec),
        setEditable: (on) => ev.dispatch({ effects: setEditableEffect(on) }),
      },
      // Both O(1) timers: neither reads the state nor calls Rust on the keystroke path.
      () => (scheduleTitle(), autosave.changed()),
      {
        discard: (id, highWater) => store.discard(id, highWater),
        flush: () => autosave.flush(),
        adopt: (id, generation) => store.adopt(id, generation),
      },
    );
    const autosave = new Autosave(store, controller);
    // First in the action queue, so a Finder open or quit waits for the answer; it prompts once
    // the window is visible.
    void controller.recover().catch(report);

    const quit = quitter(controller.closeAndQuit, invoke);
    let keySheetOpen = false;
    const keySheet = async () => {
      if (keySheetOpen) return;
      keySheetOpen = true;
      try {
        await showKeyDialog(keys);
      } finally {
        keySheetOpen = false;
        ev.focus();
      }
    };

    const actions: Record<string, () => Promise<unknown> | void> = {
      new: () => controller.newDocument(),
      open: () => controller.open(),
      save: () => controller.save(),
      save_as: () => controller.saveAs(),
      close: quit, // single-window app: close = quit
      quit,
      toggle_view: () => ev.dispatch({ effects: toggleModeEffect(ev.state) }),
      next_agent_change: () => void nextAgentChange(ev),
      prev_agent_change: () => void previousAgentChange(ev),
      ai_key: keySheet,
      alternatives: () => alternatives.start(),
      inline_assist: () => inlineAssist.start(),
      dim: () => void toggleDim(ev, notifier("Dim")),
    };
    const run = (id: string) => {
      try {
        Promise.resolve(actions[id]?.()).catch(report);
      } catch (e) {
        report(e);
      }
    };

    // open-path listener first, then take_initial_file. A Finder open at launch can arrive both
    // ways (Rust stores it and emits open-path), in either order: one delivery (#20). Whichever
    // comes second joins the first: an event before the answer is awaited, not repeated, by it
    // (still opening, or its error already shown); an event after it is dropped while that open
    // is still running. Any other open-path runs, the same path again included.
    let early: Map<string, Promise<void>> | null = new Map();
    let launch: string | null = null;
    await listen<string>("menu", (e) => run(e.payload));
    await listen<string>("open-path", (e) => {
      if (e.payload === launch) return void (launch = null);
      const opening = controller.openPath(e.payload).catch(report);
      early?.set(e.payload, opening);
    });
    await listen<number>("quit-request", (e) => void quit(e.payload).catch(report));
    // From here a Dock/logout/AppleScript quit waits for the guard; before, Rust lets it through.
    await invoke("quit_guard_ready");
    await win.onCloseRequested((e) => {
      e.preventDefault(); // decide asynchronously; quit() exits the app if allowed
      run("quit");
    });
    await reveal();
    // Window is already visible (and listeners installed), so a slow or failing launch file can't
    // leave it hidden; its error sheet shows over the window. Awaited only to time mark_ready.
    const initial = await invoke<string | null>("take_initial_file");
    const before = early.get(initial ?? "");
    early = null;
    if (before) await before;
    else if (initial) {
      launch = initial;
      await controller.openPath(initial).catch(report);
      launch = null;
    }
    // MCP (#9), only now: agents never see the throwaway Untitled document while the launch file
    // loads. Until mcp_ready, Rust answers `busy`; if installing fails, it stays so and the editor
    // still works.
    try {
      await installMcp({ view: ev, controller, compositionEnd: (ms) => compositionEnd(ev, ms) }, listen, invoke);
      await invoke("mcp_ready");
    } catch (e) {
      console.error("Shrike: MCP unavailable", e);
    }
  } catch (e) {
    console.error("boot failed", e);
  } finally {
    await reveal();
    // After the launch file (if any) loaded or failed: SHRIKE_TIMING = launch-to-editable incl. file load.
    invoke("mark_ready").catch((e) => console.error("mark_ready failed", e));
  }
}

void boot();
