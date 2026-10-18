import { beforeAll, expect, test, vi } from "vitest";
import type { Host } from "./controller";

// Boot main.ts with Tauri, CodeMirror and the controller faked, and capture the Host it builds:
// covers the wiring in main.ts (host.test.ts covers fileHost itself).

const probe = vi.hoisted(() => ({ invoke: vi.fn(), host: undefined as Host | undefined }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: probe.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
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
  DocumentController: class { constructor(host: Host) { probe.host = host; } },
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
