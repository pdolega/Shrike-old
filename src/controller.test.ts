import { describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { getIdentity } from "./bridge";
import { getDocumentPath } from "./images";
import { DocumentController, displayName, type ExternalChoice, type Host, type Recovery, type SaveChoice } from "./controller";

type Opts = {
  files?: Record<string, string>;
  choice?: SaveChoice;
  /** Answer to the Overwrite / Reload / Cancel prompt. */
  external?: ExternalChoice;
  savePath?: string | null;
  writeFails?: boolean;
  /** What writeFile reports as realpath(written path); default: the path itself. */
  realpath?: Record<string, string>;
  duringRead?: () => void;
  duringWrite?: () => void;
  recovery?: Recovery;
};

function setup(opts: Opts = {}) {
  const files: Record<string, string> = { ...(opts.files ?? {}) };
  const errors: string[] = [];
  const titles: string[] = [];
  // Stand-in for (dev, ino, mtime, size): bumped by our writes and by `external`. Assigning
  // `files[p]` directly changes the bytes without it (as if unobserved).
  const versions: Record<string, number> = {};
  let clock = 0;
  const stamp = (p: string) => `${p}#${versions[p] ?? 0}`;
  /** Another process rewrites `p`. */
  const external = (p: string, text: string) => {
    files[p] = text;
    versions[p] = ++clock;
  };
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      await Promise.resolve();
      opts.duringRead?.();
      if (!(p in files)) throw `Could not read ${p}`;
      return { text: files[p], baseline: stamp(p) };
    }),
    writeFile: vi.fn(async (p: string, c: string, baseline: string | null) => {
      await Promise.resolve();
      opts.duringWrite?.();
      if (opts.writeFails) throw `Could not save ${p}`;
      const real = opts.realpath?.[p] ?? p;
      if (baseline !== null) {
        if (!(real in files)) return { status: "deleted" as const };
        if (stamp(real) !== baseline) return { status: "changed" as const };
      }
      files[real] = c;
      versions[real] = ++clock;
      return { status: "saved" as const, path: real, baseline: stamp(real) };
    }),
    pickOpenPath: vi.fn(async () => Object.keys(files)[0] ?? null),
    pickSavePath: vi.fn(async () => (opts.savePath === undefined ? "/tmp/new.md" : opts.savePath)),
    askSaveChanges: vi.fn(async () => opts.choice ?? "cancel"),
    askExternalChange: vi.fn(async () => opts.external ?? "cancel"),
    showError: vi.fn(async (_t: string, m: string) => void errors.push(m)),
    setTitle: (t: string) => void titles.push(t),
    takeRecovery: vi.fn(async () => null),
  };
  let state!: EditorState;
  let editable = true;
  const editor = {
    getState: () => state,
    setState: (s: EditorState) => void (state = s),
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
    setEditable: (on: boolean) => void (editable = on),
  };
  const c = new DocumentController(host, editor, () => {}, opts.recovery);
  const type = (text: string) => {
    state = state.update({ changes: { from: state.doc.length, insert: text }, userEvent: "input.type" }).state;
  };
  const text = () => state.doc.toString();
  return { c, host, files, errors, titles, type, text, external, getState: () => state, setState: editor.setState, isEditable: () => editable };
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
    expect(host.writeFile).toHaveBeenCalledWith("/d/notes.md", "x", null);
    expect(c.path).toBe("/d/real.md");
    expect(titles.at(-1)).toBe("real.md");
    type("y");
    expect(await c.save()).toBe(true);
    expect(host.writeFile).toHaveBeenLastCalledWith("/d/real.md", "xy", "/d/real.md#1");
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

describe("external changes (#10)", () => {
  /** /a.md opened, then edited to "Ax". */
  async function opened(opts: Opts = {}) {
    const ctx = setup({ files: { "/a.md": "A" }, ...opts });
    await ctx.c.openPath("/a.md");
    ctx.type("x");
    return ctx;
  }

  test("own saves don't prompt: save, type, save again", async () => {
    const { c, host, files, type } = await opened();
    expect(await c.save()).toBe(true);
    type("y");
    expect(await c.save()).toBe(true);
    expect(files["/a.md"]).toBe("Axy");
    expect(host.askExternalChange).not.toHaveBeenCalled();
  });

  test("modified since load → prompt; Cancel writes nothing and keeps the buffer dirty", async () => {
    const { c, host, files, text, external } = await opened({ external: "cancel" });
    external("/a.md", "theirs");
    expect(await c.save()).toBe(false);
    expect(host.askExternalChange).toHaveBeenCalledExactlyOnceWith("a.md", "changed");
    expect(files["/a.md"]).toBe("theirs");
    expect(text()).toBe("Ax");
    expect(c.isDirty()).toBe(true);
  });

  test("modified since our last save → prompt", async () => {
    const { c, host, type, external } = await opened();
    expect(await c.save()).toBe(true);
    external("/a.md", "theirs");
    type("y");
    expect(await c.save()).toBe(false);
    expect(host.askExternalChange).toHaveBeenCalledExactlyOnceWith("a.md", "changed");
  });

  test("deleted since load → prompt; Overwrite recreates it, and the next save doesn't prompt", async () => {
    const { c, host, files, type } = await opened({ external: "overwrite" });
    delete files["/a.md"];
    expect(await c.save()).toBe(true);
    expect(host.askExternalChange).toHaveBeenCalledExactlyOnceWith("a.md", "deleted");
    expect(files["/a.md"]).toBe("Ax");
    expect(c.isDirty()).toBe(false);
    type("y");
    expect(await c.save()).toBe(true);
    expect(host.askExternalChange).toHaveBeenCalledOnce();
  });

  test("Overwrite writes over the external change, unchecked; the next save doesn't prompt", async () => {
    const { c, host, files, type, external } = await opened({ external: "overwrite" });
    external("/a.md", "theirs");
    expect(await c.save()).toBe(true);
    expect(files["/a.md"]).toBe("Ax");
    expect(host.writeFile).toHaveBeenLastCalledWith("/a.md", "Ax", null);
    type("y");
    expect(await c.save()).toBe(true);
    expect(files["/a.md"]).toBe("Axy");
    expect(host.askExternalChange).toHaveBeenCalledOnce();
  });

  test("Reload: buffer replaced by the file (decoded), clean, nothing written, same document id", async () => {
    const { c, host, files, text, getState, external } = await opened({ external: "reload" });
    const before = getIdentity(getState());
    external("/a.md", "\uFEFFtheirs\r\nline\r\n");
    expect(await c.save()).toBe(false); // not saved: a guard waiting on this save stops
    expect(text()).toBe("theirs\nline\n");
    expect(c.isDirty()).toBe(false);
    expect(c.path).toBe("/a.md");
    expect(c.title()).toBe("a.md");
    expect(files["/a.md"]).toBe("\uFEFFtheirs\r\nline\r\n");
    expect(host.writeFile).toHaveBeenCalledOnce();
    const after = getIdentity(getState());
    expect(after.id).toBe(before.id);
    expect(after.revision).toBeGreaterThan(before.revision);
    // Its format is the file's now: saving re-encodes with BOM + CRLF, and doesn't prompt.
    expect(await c.save()).toBe(true);
    expect(files["/a.md"]).toBe("\uFEFFtheirs\r\nline\r\n");
    expect(host.askExternalChange).toHaveBeenCalledOnce();
  });

  test("Reload runs inside the save: no second queue entry, no Save/Don't Save guard, no deadlock", async () => {
    const { c, host, text, external } = await opened({ external: "reload" });
    external("/a.md", "theirs");
    let settled = false;
    const saving = c.save().finally(() => (settled = true));
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
    expect(await saving).toBe(false);
    expect(text()).toBe("theirs");
    expect(host.askSaveChanges).not.toHaveBeenCalled();
    expect(c.isBusy()).toBe(false);
  });

  test("Reload from a quit guard's Save: no deadlock, no exit (the save didn't happen)", async () => {
    const { c, text, external } = await opened({ choice: "save", external: "reload" });
    external("/a.md", "theirs");
    const exit = vi.fn(async () => {});
    let settled = false;
    const quitting = c.closeAndQuit(exit).finally(() => (settled = true));
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
    expect(await quitting).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    expect(text()).toBe("theirs");
  });

  test("Reload of a deleted file: buffer, dirty state, path and identity kept; error shown", async () => {
    const recovery = { discard: vi.fn(async () => {}) };
    const ctx = await opened({ external: "reload", recovery });
    const { c } = ctx;
    recovery.discard.mockClear(); // Open released the previous document
    const before = ctx.getState();
    delete ctx.files["/a.md"];
    expect(await c.save()).toBe(false);
    expect(ctx.host.askExternalChange).toHaveBeenCalledWith("a.md", "deleted");
    expect(ctx.getState()).toBe(before);
    expect(c.isDirty()).toBe(true);
    expect(c.path).toBe("/a.md");
    expect(ctx.errors.at(-1)).toContain("Could not read /a.md");
    expect(recovery.discard).not.toHaveBeenCalled();
    // Recreated elsewhere: the next save still checks against the original baseline, prompts again,
    // and Cancel leaves both versions intact.
    ctx.external("/a.md", "restored by another program");
    vi.mocked(ctx.host.askExternalChange).mockResolvedValueOnce("cancel");
    expect(await c.save()).toBe(false);
    expect(ctx.host.writeFile).toHaveBeenLastCalledWith("/a.md", "Ax", "/a.md#0");
    expect(ctx.host.askExternalChange).toHaveBeenCalledTimes(2);
    expect(ctx.files["/a.md"]).toBe("restored by another program");
    expect(ctx.text()).toBe("Ax");
    expect(c.isDirty()).toBe(true);
  });

  test("a failing prompt fails closed: nothing written, buffer dirty", async () => {
    const { c, host, files, external } = await opened();
    vi.mocked(host.askExternalChange).mockRejectedValueOnce("dialog failed");
    external("/a.md", "theirs");
    await expect(c.save()).rejects.toBe("dialog failed");
    expect(files["/a.md"]).toBe("theirs");
    expect(host.writeFile).toHaveBeenCalledOnce();
    expect(c.isDirty()).toBe(true);
    expect(c.isBusy()).toBe(false);
  });

  test("Reload: typing during the read is not dropped", async () => {
    let ctx!: Awaited<ReturnType<typeof opened>>;
    let typing = false;
    ctx = await opened({ external: "reload", duringRead: () => { if (typing) ctx.type("late"); } });
    ctx.external("/a.md", "theirs");
    typing = true;
    expect(await ctx.c.save()).toBe(false);
    expect(ctx.text()).toBe("Axlate");
    expect(ctx.c.isDirty()).toBe(true);
    expect(ctx.host.showError).toHaveBeenCalledExactlyOnceWith("File not reloaded", expect.stringContaining("changes were kept"));
  });

  test("undo after Reload doesn't bring back the pre-reload text", async () => {
    const { c, text, getState, setState, external } = await opened({ external: "reload" });
    external("/a.md", "theirs");
    await c.save();
    let s = getState();
    expect(undo({ state: s, dispatch: (tr) => (s = tr.state) })).toBe(false);
    setState(s);
    expect(text()).toBe("theirs");
  });

  test("Reload reports a discard to recovery (#11) with the high-water; the new revision is past it", async () => {
    const recovery = { discard: vi.fn(async () => {}) };
    const ctx = await opened({ external: "reload", recovery });
    const { c } = ctx;
    recovery.discard.mockClear(); // Open released the previous document
    ctx.type("y");
    const { id, revision } = getIdentity(ctx.getState());
    expect(c.persisted().revision).toBe(revision);
    ctx.external("/a.md", "theirs");
    await c.save();
    expect(recovery.discard).toHaveBeenCalledExactlyOnceWith(id, revision);
    expect(getIdentity(ctx.getState())).toEqual({ id, revision: revision + 1 });
    expect(c.persisted().revision).toBe(revision + 1);
    // A second Reload continues past the first.
    ctx.type("z");
    ctx.external("/a.md", "again");
    await c.save();
    expect(recovery.discard).toHaveBeenLastCalledWith(id, revision + 2);
    expect(getIdentity(ctx.getState()).revision).toBe(revision + 3);
  });

  test("a #11-style store fed by discarded() refuses a pre-Reload snapshot and accepts a post-Reload one", async () => {
    // Stand-in for #11: one snapshot per id; writes at or below the recorded high-water are stale.
    const highWater = new Map<string, number>();
    const snapshots = new Map<string, { revision: number; text: string }>();
    const store = {
      discard: async (id: string, hw: number) => void (highWater.set(id, hw), snapshots.delete(id)),
      write(id: string, revision: number, text: string): boolean {
        if (revision <= (highWater.get(id) ?? -1)) return false;
        snapshots.set(id, { revision, text });
        return true;
      },
    };
    const ctx = await opened({ external: "reload", recovery: store });
    const pre = getIdentity(ctx.getState());
    expect(store.write(pre.id, pre.revision, ctx.text())).toBe(true);
    ctx.external("/a.md", "theirs");
    await ctx.c.save();
    expect(snapshots.has(pre.id)).toBe(false); // deleted on discard
    // A snapshot of the pre-Reload buffer that was in flight lands late: refused.
    expect(store.write(pre.id, pre.revision, "Ax")).toBe(false);
    ctx.type("!");
    const post = getIdentity(ctx.getState());
    expect(post.id).toBe(pre.id);
    expect(store.write(post.id, post.revision, ctx.text())).toBe(true);
    expect(snapshots.get(pre.id)).toEqual({ revision: post.revision, text: "theirs!" });
  });

  test("Save As to another path doesn't check, and becomes the new baseline", async () => {
    const { c, host, files, type, external } = await opened({ savePath: "/b.md" });
    external("/a.md", "theirs");
    files["/b.md"] = "old b";
    expect(await c.saveAs()).toBe(true);
    expect(host.writeFile).toHaveBeenLastCalledWith("/b.md", "Ax", null);
    expect(files["/b.md"]).toBe("Ax");
    expect(files["/a.md"]).toBe("theirs");
    type("y");
    expect(await c.save()).toBe(true);
    expect(files["/b.md"]).toBe("Axy");
    expect(host.askExternalChange).not.toHaveBeenCalled();
  });

  test("Save As onto the baseline's own path is checked", async () => {
    const { c, host, external } = await opened({ savePath: "/a.md" });
    external("/a.md", "theirs");
    expect(await c.saveAs()).toBe(false);
    expect(host.askExternalChange).toHaveBeenCalledExactlyOnceWith("a.md", "changed");
  });

  test("a new document has no baseline: first save just writes", async () => {
    const { c, host, files, type } = setup({ files: { "/tmp/new.md": "already there" } });
    type("x");
    expect(await c.save()).toBe(true);
    expect(host.writeFile).toHaveBeenCalledWith("/tmp/new.md", "x", null);
    expect(files["/tmp/new.md"]).toBe("x");
  });

  test("New after Open drops the baseline", async () => {
    const { c, host, type } = await opened({ choice: "discard" });
    await c.newDocument();
    type("x");
    expect(await c.save()).toBe(true);
    expect(host.writeFile).toHaveBeenLastCalledWith("/tmp/new.md", "x", null);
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

describe("#18 document path for images", () => {
  test("Untitled has none; Open sets it; Save As and a save to a new realpath move it", async () => {
    const { c, getState, type } = setup({ files: { "/d/a.md": "x" }, realpath: { "/tmp/new.md": "/private/tmp/new.md" } });
    expect(getDocumentPath(getState())).toBeNull();
    await c.open();
    expect(getDocumentPath(getState())).toBe("/d/a.md");
    type("y");
    expect(await c.saveAs()).toBe(true);
    expect(getDocumentPath(getState())).toBe("/private/tmp/new.md");
    expect(c.path).toBe("/private/tmp/new.md");
  });
});
