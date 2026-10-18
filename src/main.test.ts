import { beforeAll, expect, test, vi } from "vitest";
import type { Host } from "./controller";

// Boot main.ts with Tauri, CodeMirror and the controller faked, and capture the Host it builds:
// covers the wiring in main.ts (host.test.ts covers fileHost itself).

const probe = vi.hoisted(() => ({
  invoke: vi.fn(),
  host: undefined as Host | undefined,
  listeners: {} as Record<string, (e: { payload: unknown }) => void>,
  /** Boot order of listen() and invoke() calls. */
  log: [] as string[],
  closeAndQuit: vi.fn(async (_exit: () => Promise<void>) => false),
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
    show: vi.fn(async () => {}),
    onCloseRequested: vi.fn(async () => () => {}),
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(async () => {}) }));
vi.mock("@codemirror/view", () => ({ EditorView: class { focus() {} } }));
vi.mock("./editor", () => ({ setEditableEffect: { of: vi.fn() }, toggleModeEffect: vi.fn() }));
vi.mock("./controller", () => ({
  DocumentController: class {
    closeAndQuit = probe.closeAndQuit;
    constructor(host: Host) { probe.host = host; }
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

test("external-change prompt: Cancel is the default (first) button; labels map to choices", async () => {
  const message = vi.mocked((await import("@tauri-apps/plugin-dialog")).message) as unknown as ReturnType<typeof vi.fn>;
  for (const [label, choice] of [["Overwrite", "overwrite"], ["Reload", "reload"], ["Cancel", "cancel"], [undefined, "cancel"]]) {
    message.mockResolvedValueOnce(label);
    await expect(probe.host!.askExternalChange("a.md", "deleted")).resolves.toBe(choice);
  }
  const [text, opts] = message.mock.lastCall!;
  expect(text).toContain("“a.md” was deleted");
  expect(opts.buttons).toEqual({ yes: "Cancel", no: "Reload", cancel: "Overwrite" });
  message.mockResolvedValueOnce("Cancel");
  await probe.host!.askExternalChange("a.md", "changed");
  expect(message.mock.lastCall![0]).toContain("was changed by another application");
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
