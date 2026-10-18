import { describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { EditorState } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { DocumentController, displayName, type Host, type SaveChoice } from "./controller";

type Opts = {
  files?: Record<string, string>;
  choice?: SaveChoice;
  savePath?: string | null;
  writeFails?: boolean;
  /** What writeFile reports as realpath(written path); default: the path itself. */
  realpath?: Record<string, string>;
  duringRead?: () => void;
  duringWrite?: () => void;
};

function setup(opts: Opts = {}) {
  const files: Record<string, string> = { ...(opts.files ?? {}) };
  const errors: string[] = [];
  const titles: string[] = [];
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      await Promise.resolve();
      opts.duringRead?.();
      if (!(p in files)) throw `Could not read ${p}`;
      return files[p];
    }),
    writeFile: vi.fn(async (p: string, c: string) => {
      await Promise.resolve();
      opts.duringWrite?.();
      if (opts.writeFails) throw `Could not save ${p}`;
      const real = opts.realpath?.[p] ?? p;
      files[real] = c;
      return real;
    }),
    pickOpenPath: vi.fn(async () => Object.keys(files)[0] ?? null),
    pickSavePath: vi.fn(async () => (opts.savePath === undefined ? "/tmp/new.md" : opts.savePath)),
    askSaveChanges: vi.fn(async () => opts.choice ?? "cancel"),
    showError: vi.fn(async (_t: string, m: string) => void errors.push(m)),
    setTitle: (t: string) => void titles.push(t),
  };
  let state!: EditorState;
  let editable = true;
  const editor = {
    getState: () => state,
    setState: (s: EditorState) => void (state = s),
    setEditable: (on: boolean) => void (editable = on),
  };
  const c = new DocumentController(host, editor, () => {});
  const type = (text: string) => {
    state = state.update({ changes: { from: state.doc.length, insert: text }, userEvent: "input.type" }).state;
  };
  const text = () => state.doc.toString();
  return { c, host, files, errors, titles, type, text, getState: () => state, setState: editor.setState, isEditable: () => editable };
}

test("displayName", () => {
  expect(displayName(null)).toBe("Untitled");
  expect(displayName("/a/b/notes.md")).toBe("notes.md");
});

describe("dirty + title", () => {
  test("fresh document is clean, titled Untitled", () => {
    const { c } = setup();
    expect(c.isDirty()).toBe(false);
    expect(c.title()).toBe("Untitled");
  });
  test("typing makes it dirty; undo back to saved makes it clean", () => {
    const { c, type, getState, setState } = setup();
    type("x");
    expect(c.isDirty()).toBe(true);
    expect(c.title()).toBe("Untitled •");
    let s = getState();
    undo({ state: s, dispatch: (tr) => (s = tr.state) });
    setState(s);
    expect(c.isDirty()).toBe(false);
  });
});

describe("open", () => {
  test("openPath loads decoded text; save writes original bytes back", async () => {
    const { c, files, text } = setup({ files: { "/d/a.md": "\uFEFF# A\r\nb\r\n" } });
    await c.openPath("/d/a.md");
    expect(text()).toBe("# A\nb\n");
    expect(c.path).toBe("/d/a.md");
    expect(c.title()).toBe("a.md");
    files["/d/a.md"] = "changed on disk";
    expect(await c.save()).toBe(true);
    expect(files["/d/a.md"]).toBe("\uFEFF# A\r\nb\r\n");
  });
  test("unreadable file → error, current doc untouched", async () => {
    const { c, errors, type, text } = setup({ choice: "discard" });
    type("keep me");
    await c.openPath("/missing.md");
    expect(errors).toHaveLength(1);
    expect(text()).toBe("keep me");
    expect(c.path).toBeNull();
  });
  test("dirty + cancel → nothing opened, picker not shown", async () => {
    const { c, host, type } = setup({ files: { "/a.md": "A" }, choice: "cancel" });
    type("x");
    await c.open();
    expect(host.pickOpenPath).not.toHaveBeenCalled();
    expect(c.path).toBeNull();
  });
  test("dirty + Don't Save + open → asked once, file loaded", async () => {
    const { c, host, type, text } = setup({ files: { "/a.md": "A" }, choice: "discard" });
    type("x");
    await c.openPath("/a.md");
    expect(host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(text()).toBe("A");
    expect(c.isDirty()).toBe(false);
  });
  test("reopen current dirty file, Save, type during read, Save again → newest text kept", async () => {
    let typed = false;
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({
      files: { "/a.md": "A" },
      choice: "save",
      duringRead: () => { if (ctx.c.path && !typed) { typed = true; ctx.type("late"); } },
    });
    await ctx.c.openPath("/a.md"); // initial open: path null → no typing
    ctx.type("x");
    await ctx.c.openPath("/a.md");
    expect(ctx.files["/a.md"]).toBe("Axlate");
    expect(ctx.text()).toBe("Axlate");
    expect(ctx.c.isDirty()).toBe(false);
  });
  test("typing during a slow read → asked again; cancel keeps the typing", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, choice: "cancel", duringRead: () => ctx.type("typed") });
    await ctx.c.openPath("/a.md");
    expect(ctx.host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(ctx.text()).toBe("typed");
    expect(ctx.c.path).toBeNull();
  });
  test("re-opening the current clean file is a no-op", async () => {
    const { c, host } = setup({ files: { "/a.md": "A" } });
    await c.openPath("/a.md");
    await c.openPath("/a.md");
    expect(host.readFile).toHaveBeenCalledTimes(1);
  });
  test("queued actions run in order", async () => {
    const { c, text } = setup({ files: { "/a.md": "A", "/b.md": "B" } });
    const p1 = c.openPath("/a.md");
    const p2 = c.openPath("/b.md");
    await Promise.all([p1, p2]);
    expect(text()).toBe("B");
    expect(c.path).toBe("/b.md");
  });
});

describe("serialization", () => {
  test("slow earlier open cannot overwrite a later one", async () => {
    const files = { "/a.md": "A", "/b.md": "B" };
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    const ctx = setup({ files });
    const orig = ctx.host.readFile;
    ctx.host.readFile = vi.fn(async (p: string) => {
      if (p === "/a.md") await gateA;
      return orig(p);
    });
    const p1 = ctx.c.openPath("/a.md");
    const p2 = ctx.c.openPath("/b.md");
    await vi.waitFor(() => expect(ctx.host.readFile).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10)); // b's read would have resolved by now if unqueued
    releaseA();
    await Promise.all([p1, p2]);
    expect(ctx.text()).toBe("B");
    expect(ctx.c.path).toBe("/b.md");
  });
});

describe("save", () => {
  test("untitled save asks for path and writes exact text", async () => {
    const { c, files, type } = setup();
    type("hello");
    expect(await c.save()).toBe(true);
    expect(files["/tmp/new.md"]).toBe("hello");
    expect(c.path).toBe("/tmp/new.md");
    expect(c.isDirty()).toBe(false);
  });
  test("save-as onto a symlink → document path is the realpath writeFile returns", async () => {
    const { c, host, files, titles, type } = setup({ savePath: "/d/notes.md", realpath: { "/d/notes.md": "/d/real.md" } });
    type("x");
    expect(await c.saveAs()).toBe(true);
    expect(host.writeFile).toHaveBeenCalledWith("/d/notes.md", "x");
    expect(c.path).toBe("/d/real.md");
    expect(titles.at(-1)).toBe("real.md");
    type("y");
    expect(await c.save()).toBe(true);
    expect(host.writeFile).toHaveBeenLastCalledWith("/d/real.md", "xy");
    expect(files["/d/real.md"]).toBe("xy");
  });
  test("save-as cancelled → false, still dirty, nothing written", async () => {
    const { c, host, type } = setup({ savePath: null });
    type("x");
    expect(await c.save()).toBe(false);
    expect(host.writeFile).not.toHaveBeenCalled();
    expect(c.isDirty()).toBe(true);
  });
  test("write failure → error shown, still dirty, path unchanged", async () => {
    const { c, errors, type } = setup({ files: { "/a.md": "A" }, writeFails: true });
    await c.openPath("/a.md");
    type("x");
    expect(await c.save()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(c.isDirty()).toBe(true);
    expect(c.path).toBe("/a.md");
  });
  test("failed save-as does not switch path", async () => {
    const { c, type } = setup({ files: { "/a.md": "A" }, writeFails: true, savePath: "/b.md" });
    await c.openPath("/a.md");
    type("x");
    expect(await c.saveAs()).toBe(false);
    expect(c.path).toBe("/a.md");
  });
  test("typing during a save keeps the doc dirty", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, duringWrite: () => ctx.type("late") });
    await ctx.c.openPath("/a.md");
    ctx.type("x");
    expect(await ctx.c.save()).toBe(true);
    expect(ctx.files["/a.md"]).toBe("Ax");
    expect(ctx.c.isDirty()).toBe(true);
  });
});

describe("confirmDiscard", () => {
  test("clean → true without asking", async () => {
    const { c, host } = setup();
    expect(await c.confirmDiscard()).toBe(true);
    expect(host.askSaveChanges).not.toHaveBeenCalled();
  });
  test("dirty + cancel → false", async () => {
    const { c, type } = setup({ choice: "cancel" });
    type("x");
    expect(await c.confirmDiscard()).toBe(false);
  });
  test("dirty + discard → true", async () => {
    const { c, type } = setup({ choice: "discard" });
    type("x");
    expect(await c.confirmDiscard()).toBe(true);
  });
  test("dirty + save + write fails → false", async () => {
    const { c, type } = setup({ files: { "/a.md": "A" }, choice: "save", writeFails: true });
    await c.openPath("/a.md");
    type("x");
    expect(await c.confirmDiscard()).toBe(false);
  });
  test("dirty + save, but user typed during the write → false (nothing dropped)", async () => {
    let ctx!: ReturnType<typeof setup>;
    ctx = setup({ files: { "/a.md": "A" }, choice: "save", duringWrite: () => ctx.type("late") });
    await ctx.c.openPath("/a.md");
    ctx.type("x");
    expect(await ctx.c.confirmDiscard()).toBe(false);
  });
  test("newDocument when dirty + discard → empty untitled", async () => {
    const { c, type, text } = setup({ choice: "discard" });
    type("x");
    await c.newDocument();
    expect(text()).toBe("");
    expect(c.path).toBeNull();
  });
});

describe("closeAndQuit", () => {
  test("dirty + cancel → no exit, still editable", async () => {
    const { c, type, isEditable } = setup({ choice: "cancel" });
    type("x");
    const exit = vi.fn(async () => {});
    expect(await c.closeAndQuit(exit)).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    expect(isEditable()).toBe(true);
  });
  test("dirty + save: failed write or cancelled Save As → false, no exit", async () => {
    for (const opts of [{ writeFails: true }, { savePath: null }]) {
      const { c, type, isEditable } = setup({ choice: "save", ...opts });
      type("x");
      const exit = vi.fn(async () => {});
      expect(await c.closeAndQuit(exit)).toBe(false);
      expect(exit).not.toHaveBeenCalled();
      expect(isEditable()).toBe(true);
    }
  });
  test("dirty + save succeeds → saved, then exit", async () => {
    const { c, type, files } = setup({ choice: "save" });
    type("x");
    const exit = vi.fn(async () => {});
    expect(await c.closeAndQuit(exit)).toBe(true);
    expect(files["/tmp/new.md"]).toBe("x");
    expect(exit).toHaveBeenCalledOnce();
  });
  test("clean → exit without asking", async () => {
    const { c, host } = setup({ choice: "cancel" });
    const exit = vi.fn(async () => {});
    expect(await c.closeAndQuit(exit)).toBe(true);
    expect(exit).toHaveBeenCalledOnce();
    expect(host.askSaveChanges).not.toHaveBeenCalled();
  });
  test("approved → editor frozen, exit called, later actions are no-ops", async () => {
    const { c, host, type, isEditable } = setup({ choice: "discard" });
    type("x");
    let release!: () => void;
    const exit = vi.fn(() => new Promise<void>((r) => (release = r)));
    const quitting = c.closeAndQuit(exit);
    const save = c.save(); // queued behind the quit
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(isEditable()).toBe(false);
    const again = c.closeAndQuit(exit); // queued too: already approved
    release();
    expect(await quitting).toBe(true);
    expect(await again).toBe(true);
    expect(exit).toHaveBeenCalledOnce();
    expect(await save).toBe(false);
    expect(host.pickSavePath).not.toHaveBeenCalled();
  });
  test("exit failure → unfrozen, actions work again", async () => {
    const { c, isEditable } = setup();
    await expect(c.closeAndQuit(async () => { throw "nope"; })).rejects.toBe("nope");
    expect(isEditable()).toBe(true);
    await c.newDocument();
    expect(c.path).toBeNull();
  });
});

test("corpus round-trips byte-identical through decode → editor → encode", async () => {
  execFileSync("python3", ["benchmark/corpus/gen.py"], { stdio: "ignore" });
  for (const name of ["small", "medium", "large"]) {
    const path = `benchmark/corpus/${name}.md`;
    const raw = readFileSync(path, "utf8");
    const variants = [
      raw,
      raw.replace(/\n/g, "\r\n"),
      "\uFEFF" + raw,
      raw.replace(/\n/g, "\r"),
      raw.replace(/\n+$/, ""),
      raw.replace(/\n+$/, "").replace(/\n/g, "\r\n"),
      "\uFEFF" + raw.replace(/\n/g, "\r\n"),
    ];
    expect(variants[4].endsWith("\n")).toBe(false);
    expect(variants[5].endsWith("\n")).toBe(false);
    for (const variant of variants) {
      const { c, files } = setup({ files: { [path]: variant } });
      await c.openPath(path);
      files[path] = "";
      expect(await c.save()).toBe(true);
      expect(files[path] === variant).toBe(true); // avoid printing a 10 MB diff
    }
  }
});
