import { expect, test, vi } from "vitest";
import { fileHost, recoveryStore, type Invoke } from "./host";

function setup() {
  const backend = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
  return { backend, host: fileHost(backend as unknown as Invoke) };
}

test("writeFile forwards path + contents + baseline and resolves to what write_file returns", async () => {
  const { backend, host } = setup();
  const saved = { status: "saved", path: "/d/real.md", baseline: "b2" };
  backend.mockResolvedValueOnce(saved);
  await expect(host.writeFile("/d/notes.md", "new", "b1")).resolves.toEqual(saved);
  expect(backend).toHaveBeenCalledExactlyOnceWith("write_file", { path: "/d/notes.md", contents: "new", baseline: "b1" });
  backend.mockResolvedValueOnce({ status: "changed" });
  await expect(host.writeFile("/d/notes.md", "new", "b1")).resolves.toEqual({ status: "changed" });
  backend.mockResolvedValueOnce(saved);
  await host.writeFile("/d/notes.md", "new", null);
  expect(backend).toHaveBeenLastCalledWith("write_file", { path: "/d/notes.md", contents: "new", baseline: null });
});

test("writeFile rejects when write_file rejects (never resolves as saved)", async () => {
  const { backend, host } = setup();
  backend.mockRejectedValueOnce("Could not save /d/notes.md: disk full");
  await expect(host.writeFile("/d/notes.md", "new", null)).rejects.toBe("Could not save /d/notes.md: disk full");
});

test("readFile forwards the path and passes text and errors through", async () => {
  const { backend, host } = setup();
  backend.mockResolvedValueOnce({ text: "# hi\n", baseline: "b" });
  await expect(host.readFile("/d/a.md")).resolves.toEqual({ text: "# hi\n", baseline: "b" });
  expect(backend).toHaveBeenLastCalledWith("read_file", { path: "/d/a.md" });
  backend.mockRejectedValueOnce("Shrike has no access to /etc/passwd.");
  await expect(host.readFile("/etc/passwd")).rejects.toBe("Shrike has no access to /etc/passwd.");
});

test("pickOpenPath returns pick_open_path's canonical path, null on cancel, and rejects on failure", async () => {
  const { backend, host } = setup();
  backend.mockResolvedValueOnce("/d/real.md");
  await expect(host.pickOpenPath()).resolves.toBe("/d/real.md");
  expect(backend).toHaveBeenLastCalledWith("pick_open_path");
  backend.mockResolvedValueOnce(null);
  await expect(host.pickOpenPath()).resolves.toBeNull();
  backend.mockRejectedValueOnce("Open dialog failed");
  await expect(host.pickOpenPath()).rejects.toBe("Open dialog failed");
});

test("pickSavePath forwards the suggestion and returns pick_save_path's result", async () => {
  const { backend, host } = setup();
  backend.mockResolvedValueOnce("/d/new.md");
  await expect(host.pickSavePath("/d/a.md")).resolves.toBe("/d/new.md");
  expect(backend).toHaveBeenLastCalledWith("pick_save_path", { suggested: "/d/a.md" });
  backend.mockResolvedValueOnce(null);
  await expect(host.pickSavePath("/d/a.md")).resolves.toBeNull();
  backend.mockRejectedValueOnce("Save dialog failed");
  await expect(host.pickSavePath("/d/a.md")).rejects.toBe("Save dialog failed");
});

test("recoveryStore forwards to recovery_commit / recovery_discard and passes results and errors through", async () => {
  const backend = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
  const store = recoveryStore(backend as unknown as Invoke);
  const snapshot = { id: "i", revision: 1, generation: 2, text: "t", format: { bom: false, eol: "\n" as const, mixed: false }, path: null, baseline: null, extra: null };
  backend.mockResolvedValueOnce("stale");
  await expect(store.commit(snapshot)).resolves.toBe("stale");
  expect(backend).toHaveBeenLastCalledWith("recovery_commit", { snapshot });
  backend.mockResolvedValueOnce(undefined);
  await store.discard("i", 2);
  expect(backend).toHaveBeenLastCalledWith("recovery_discard", { id: "i", highWater: 2 });
  backend.mockResolvedValueOnce(undefined);
  await store.adopt("i", 2);
  expect(backend).toHaveBeenLastCalledWith("recovery_adopt", { id: "i", generation: 2 });
  backend.mockRejectedValueOnce("io");
  await expect(store.discard("i", 2)).rejects.toBe("io");
});
