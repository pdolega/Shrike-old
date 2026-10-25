import { beforeAll, expect, test, vi } from "vitest";
import type { Host } from "./controller";

// Boot main.ts with Tauri, CodeMirror and the controller faked, and capture the Host it builds:
// covers the wiring in main.ts (host.test.ts covers fileHost itself).

const probe = vi.hoisted(() => ({
  invoke: vi.fn(),
  editorDispatch: vi.fn(),
  host: undefined as Host | undefined,
  listeners: {} as Record<string, (e: { payload: unknown }) => void>,
  /** Boot order of listen() and invoke() calls. */
  log: [] as string[],
  closeAndQuit: vi.fn(async (_exit: () => Promise<void>) => false),
  recover: vi.fn(async () => (probe.log.push("recover"), false)),
  /** The controller's constructor arguments after `host`. */
  args: [] as unknown[],
  viewSetState: vi.fn(() => void probe.log.push("setState")),
  /** #18: the image cache's documentReplaced, and the host main.ts installed. */
  imagesReplaced: vi.fn(() => void probe.log.push("images documentReplaced")),
  imageHost: undefined as unknown,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: probe.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    probe.listeners[name] = cb;
    probe.log.push(`listen ${name}`);
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: vi.fn(async () => {}),
    show: vi.fn(async () => void probe.log.push("show")),
    onCloseRequested: vi.fn(async () => () => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(async () => {}) }));
vi.mock("@codemirror/view", () => ({ EditorView: class { focus() {} dispatch = probe.editorDispatch; setState = probe.viewSetState; } }));
vi.mock("./editor", () => ({ setEditableEffect: { of: vi.fn() }, toggleModeEffect: vi.fn() }));
vi.mock("./images", () => ({
  imageCache: { documentReplaced: probe.imagesReplaced },
  setImageHost: vi.fn((h: unknown) => void (probe.imageHost = h)),
}));
vi.mock("./controller", () => ({
  DocumentController: class {
    closeAndQuit = probe.closeAndQuit;
    recover = probe.recover;
    persisted = () => ({ id: "d", revision: 0, generation: 0 });
    isDirty = () => false;
    constructor(host: Host, ...args: unknown[]) { probe.host = host; probe.args = args; }
  },
}));

beforeAll(async () => {
  probe.invoke.mockImplementation(async (cmd: string) => (probe.log.push(`invoke ${cmd}`), null));
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    await import("./main");
    await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("mark_ready"));
    expect(probe.host).toBeDefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("production Host forwards write_file's canonical path and baseline", async () => {
  const saved = { status: "saved", path: "/d/real.md", baseline: "b2" };
  probe.invoke.mockResolvedValueOnce(saved);
  await expect(probe.host!.writeFile("/d/notes.md", "new", "b1")).resolves.toEqual(saved);
  expect(probe.invoke).toHaveBeenLastCalledWith("write_file", { path: "/d/notes.md", contents: "new", baseline: "b1" });
});

test("production Host propagates write_file failure", async () => {
  probe.invoke.mockRejectedValueOnce("Could not save /d/notes.md: disk full");
  await expect(probe.host!.writeFile("/d/notes.md", "new", null)).rejects.toBe("Could not save /d/notes.md: disk full");
});

test("external-change prompt goes to ask_external_change; anything but overwrite/reload is cancel", async () => {
  const cases: [unknown, string][] = [["overwrite", "overwrite"], ["reload", "reload"], ["cancel", "cancel"], ["Overwrite", "cancel"], [null, "cancel"], [undefined, "cancel"], [{}, "cancel"]];
  for (const [answer, choice] of cases) {
    probe.invoke.mockResolvedValueOnce(answer);
    await expect(probe.host!.askExternalChange("a.md", "deleted")).resolves.toBe(choice);
    expect(probe.invoke).toHaveBeenLastCalledWith("ask_external_change", { name: "a.md", change: "deleted" });
  }
  probe.invoke.mockRejectedValueOnce("dialog failed");
  await expect(probe.host!.askExternalChange("a.md", "changed")).rejects.toBe("dialog failed");
});

test("menu quit runs the guard; cancel replies quit_cancelled, approval invokes quit_app", async () => {
  probe.closeAndQuit.mockResolvedValueOnce(false);
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenLastCalledWith("quit_cancelled", { request: null }));

  probe.invoke.mockClear();
  probe.closeAndQuit.mockImplementationOnce(async (exit) => (await exit(), true));
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("quit_app"));
  expect(probe.invoke).not.toHaveBeenCalledWith("quit_cancelled", expect.anything());
});

test("quit-request (Dock/logout/AppleScript) runs the guard and answers with its id", async () => {
  probe.invoke.mockClear();
  probe.closeAndQuit.mockResolvedValueOnce(false);
  probe.listeners["quit-request"]({ payload: 4 });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenLastCalledWith("quit_cancelled", { request: 4 }));
});

test("quit_guard_ready is sent only after the quit-request listener is installed", () => {
  const ready = probe.log.indexOf("invoke quit_guard_ready");
  expect(ready).toBeGreaterThan(probe.log.indexOf("listen quit-request"));
  expect(probe.log.indexOf("listen quit-request")).toBeGreaterThanOrEqual(0);
});

test("recovery is queued before any listener (first in the action queue); its prompt waits for the window", async () => {
  expect(probe.log.indexOf("recover")).toBeGreaterThanOrEqual(0);
  expect(probe.log.indexOf("recover")).toBeLessThan(probe.log.findIndex((l) => l.startsWith("listen")));
  // takeRecovery resolves only after show(): the window was shown during boot, so it goes through.
  expect(probe.log).toContain("show");
  probe.invoke.mockResolvedValueOnce({ id: "x" });
  await expect(probe.host!.takeRecovery()).resolves.toEqual({ id: "x" });
  expect(probe.invoke).toHaveBeenLastCalledWith("take_recovery");
});

test("the controller gets the Rust recovery store, and doc changes schedule a snapshot", async () => {
  const [, onChanged, store] = probe.args as [unknown, () => void, { commit: Function; discard: Function }];
  probe.invoke.mockClear();
  await store.discard("id", 3);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_discard", { id: "id", highWater: 3 });
  vi.useFakeTimers();
  try {
    onChanged();
    expect(probe.invoke).toHaveBeenCalledTimes(1); // nothing on the keystroke path
  } finally {
    vi.useRealTimers();
  }
});

test("production editor adapter forwards dispatched transactions to the view", () => {
  const editor = probe.args[0] as { dispatch(spec: unknown): void };
  const spec = { effects: [] };
  editor.dispatch(spec);
  expect(probe.editorDispatch).toHaveBeenCalledExactlyOnceWith(spec);
});

test("the controller's recovery hook discards through Rust and flushes the scheduler", async () => {
  const [, , recovery] = probe.args as [unknown, unknown, { discard: Function; flush: () => Promise<void>; adopt: Function }];
  probe.invoke.mockClear();
  await recovery.discard("id", 4);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_discard", { id: "id", highWater: 4 });
  await expect(recovery.flush()).resolves.toBeUndefined(); // fake controller: clean → discard
  await recovery.adopt("id", 7);
  expect(probe.invoke).toHaveBeenLastCalledWith("recovery_adopt", { id: "id", generation: 7 });
  expect(probe.invoke).toHaveBeenCalledWith("recovery_discard", { id: "d", highWater: 0 });
});

test("the editor adapter's setState revokes the old document's images first, then installs the state", () => {
  const editor = probe.args[0] as { setState(s: unknown): void };
  probe.log.length = 0;
  const s = {};
  editor.setState(s);
  expect(probe.log).toEqual(["images documentReplaced", "setState"]);
  expect(probe.viewSetState).toHaveBeenLastCalledWith(s);
});
test("#18: the image host is installed and forwards to load_image / pick_image_folder", async () => {
  const h = probe.imageHost as { load(d: string, s: string, have: string | null): Promise<unknown>; pickFolder(d: string | null): Promise<unknown> };
  expect(h).toBeDefined();
  probe.invoke.mockClear();
  probe.invoke.mockResolvedValueOnce("/d");
  await expect(h.pickFolder("/d/a.md")).resolves.toBe("/d");
  expect(probe.invoke).toHaveBeenCalledExactlyOnceWith("pick_image_folder", { doc: "/d/a.md" });
});
