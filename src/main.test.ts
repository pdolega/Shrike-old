import { beforeAll, expect, test, vi } from "vitest";
import type { Host } from "./controller";

// Boot main.ts with Tauri, CodeMirror and the controller faked, and capture the Host it builds:
// covers the wiring in main.ts (host.test.ts covers fileHost itself).

const probe = vi.hoisted(() => ({
  invoke: vi.fn(),
  host: undefined as Host | undefined,
  listeners: {} as Record<string, (e: { payload: string }) => void>,
  closeAndQuit: vi.fn(async (_exit: () => Promise<void>) => false),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: probe.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: string }) => void) => {
    probe.listeners[name] = cb;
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
  probe.invoke.mockResolvedValue(null);
  vi.stubGlobal("document", { getElementById: () => ({}) });
  try {
    await import("./main");
    await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("mark_ready"));
    expect(probe.host).toBeDefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("production Host forwards write_file's canonical path", async () => {
  probe.invoke.mockResolvedValueOnce("/d/real.md");
  await expect(probe.host!.writeFile("/d/notes.md", "new")).resolves.toBe("/d/real.md");
  expect(probe.invoke).toHaveBeenLastCalledWith("write_file", { path: "/d/notes.md", contents: "new" });
});

test("production Host propagates write_file failure", async () => {
  probe.invoke.mockRejectedValueOnce("Could not save /d/notes.md: disk full");
  await expect(probe.host!.writeFile("/d/notes.md", "new")).rejects.toBe("Could not save /d/notes.md: disk full");
});

test("menu quit runs the guard; cancel replies quit_cancelled, approval invokes quit_app", async () => {
  probe.closeAndQuit.mockResolvedValueOnce(false);
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenLastCalledWith("quit_cancelled"));

  probe.invoke.mockClear();
  probe.closeAndQuit.mockImplementationOnce(async (exit) => (await exit(), true));
  probe.listeners.menu({ payload: "quit" });
  await vi.waitFor(() => expect(probe.invoke).toHaveBeenCalledWith("quit_app"));
  expect(probe.invoke).not.toHaveBeenCalledWith("quit_cancelled");
});
