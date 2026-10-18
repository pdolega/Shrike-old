import { expect, test, vi } from "vitest";
import { fileHost, type Invoke } from "./host";

function setup() {
  const backend = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
  return { backend, host: fileHost(backend as unknown as Invoke) };
}

test("writeFile forwards path + contents and resolves to the path write_file returns", async () => {
  const { backend, host } = setup();
  backend.mockResolvedValueOnce("/d/real.md");
  await expect(host.writeFile("/d/notes.md", "new")).resolves.toBe("/d/real.md");
  expect(backend).toHaveBeenCalledExactlyOnceWith("write_file", { path: "/d/notes.md", contents: "new" });
});

test("writeFile rejects when write_file rejects (never resolves as saved)", async () => {
  const { backend, host } = setup();
  backend.mockRejectedValueOnce("Could not save /d/notes.md: disk full");
  await expect(host.writeFile("/d/notes.md", "new")).rejects.toBe("Could not save /d/notes.md: disk full");
});

test("readFile forwards the path and passes text and errors through", async () => {
  const { backend, host } = setup();
  backend.mockResolvedValueOnce("# hi\n");
  await expect(host.readFile("/d/a.md")).resolves.toBe("# hi\n");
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
