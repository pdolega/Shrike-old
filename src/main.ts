import "./styles.css";
import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { message, open, save } from "@tauri-apps/plugin-dialog";
import { DocumentController, type Host, type SaveChoice } from "./controller";
import { setEditableEffect, toggleModeEffect } from "./editor";

const MD_FILTER = [{ name: "Markdown", extensions: ["md", "markdown", "mdown", "txt"] }];

function makeHost(setTitle: (t: string) => void): Host {
  return {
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
    setTitle,
  };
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
  };
  try {
    const win = getCurrentWindow();
    const host = makeHost((t) => void win.setTitle(t).catch((e) => console.error("setTitle failed", e)));
    const report = reportTo(host);
    const ev = new EditorView({ parent: document.getElementById("editor")! });
    view = ev;

    // Dirty check is debounced: never runs on the keystroke path.
    let titleTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleTitle = () => {
      clearTimeout(titleTimer);
      titleTimer = setTimeout(() => controller.refreshTitle(), 150);
    };

    const controller = new DocumentController(
      host,
      {
        getState: () => ev.state,
        setState: (s) => ev.setState(s),
        setEditable: (on) => ev.dispatch({ effects: setEditableEffect(on) }),
      },
      scheduleTitle,
    );

    const quit = () => controller.closeAndQuit(() => invoke<void>("quit_app"));

    const actions: Record<string, () => Promise<unknown> | void> = {
      new: () => controller.newDocument(),
      open: () => controller.open(),
      save: () => controller.save(),
      save_as: () => controller.saveAs(),
      close: quit, // single-window app: close = quit
      quit,
      toggle_view: () => ev.dispatch({ effects: toggleModeEffect(ev.state) }),
    };
    const run = (id: string) => {
      try {
        Promise.resolve(actions[id]?.()).catch(report);
      } catch (e) {
        report(e);
      }
    };

    // open-path listener first, then take_initial_file (a Finder open in between arrives twice; harmless).
    await listen<string>("menu", (e) => run(e.payload));
    await listen<string>("open-path", (e) => void controller.openPath(e.payload).catch(report));
    await win.onCloseRequested((e) => {
      e.preventDefault(); // decide asynchronously; quit() exits the app if allowed
      run("quit");
    });
    await reveal();
    // Window is already visible (and listeners installed), so a slow or failing launch file can't
    // leave it hidden; its error sheet shows over the window. Awaited only to time mark_ready.
    const initial = await invoke<string | null>("take_initial_file");
    if (initial) await controller.openPath(initial).catch(report);
  } catch (e) {
    console.error("boot failed", e);
  } finally {
    await reveal();
    // After the launch file (if any) loaded or failed: SHRIKE_TIMING = launch-to-editable incl. file load.
    invoke("mark_ready").catch((e) => console.error("mark_ready failed", e));
  }
}

void boot();
