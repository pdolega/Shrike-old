import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { applyChanges, getIdentity, getPersisted, payloadChanged } from "./bridge";
import { Autosave, SNAPSHOT_INTERVAL_MS, type Committed, type SnapshotStore } from "./autosave";
import { DocumentController, type ExternalChoice, type Host, type SaveChoice, type Snapshot } from "./controller";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { persistedChange } from "./editor";
import { addEntry, getEntries, removeEntry, updateEntry, type Entries, type SidecarRead } from "./sidecar";
import { DIM_KIND, dimRanges, droppedNotice, toggleDim } from "./dim";
import { EditorSelection } from "@codemirror/state";

// End to end over the controller, the scheduler and a model of recovery.rs's store. "Forced
// termination" = a run abandoned without the clean-exit path; "relaunch" = a new run (new store
// state, new controller) against the same disk. recovery.rs's own tests cover the real store.

/** What survives a run: the user's files (with a stand-in for #10's file identity) and the
 *  recovery dir. */
class Disk {
  files: Record<string, string> = {};
  /** Sidecars (#13) by document path, modelling sidecar.rs: entries plus the markdown they were
   *  written with (another text = stale), or a file this build can't read. */
  sidecars: Record<string, { entries: Entries; text: string } | "unreadable" | "newer"> = {};
  versions: Record<string, number> = {};
  snapshots = new Map<string, Snapshot & { savedAt: number }>();
  private clock = 0;
  stamp = (p: string) => `${p}#${this.versions[p] ?? 0}`;
  /** Another process rewrites `p`. */
  external(p: string, text: string) {
    this.files[p] = text;
    this.versions[p] = ++this.clock;
  }
  write(p: string, text: string) {
    this.files[p] = text;
    this.versions[p] = ++this.clock;
  }
}

/** recovery.rs's Store, per run: high-water and liveness in memory, generations from disk. */
class Store implements SnapshotStore {
  private highWater = new Map<string, number>();
  private live = new Set<string>();
  /** Holds each commit after it has the snapshot, before the decision (an in-flight write). */
  hold?: () => Promise<void>;
  holdDiscard?: () => Promise<void>;
  results: Committed[] = [];
  /** Ownership itself is recovery.rs's (tested there); here: when the controller claims it. */
  adopt = vi.fn(async (_id: string, _generation: number) => {});
  constructor(private disk: Disk) {}

  async commit(s: Snapshot): Promise<Committed> {
    const copy = structuredClone(s);
    await this.hold?.();
    const above = (mark: number | undefined) => mark === undefined || copy.generation > mark;
    const r: Committed =
      above(this.highWater.get(copy.id)) && above(this.disk.snapshots.get(copy.id)?.generation) ? "written" : "stale";
    if (r === "written") {
      this.disk.snapshots.set(copy.id, { ...copy, savedAt: Date.now() });
      this.live.add(copy.id);
    }
    this.results.push(r);
    return r;
  }

  async discard(id: string, hw: number): Promise<void> {
    await this.holdDiscard?.();
    this.highWater.set(id, Math.max(hw, this.highWater.get(id) ?? hw));
    const g = this.disk.snapshots.get(id)?.generation;
    if (g !== undefined && g <= hw) this.disk.snapshots.delete(id);
  }

  newest(): Snapshot | null {
    let best: (Snapshot & { savedAt: number }) | null = null;
    for (const s of this.disk.snapshots.values())
      if (!this.live.has(s.id) && (!best || s.savedAt > best.savedAt)) best = s;
    if (!best) return null;
    const { savedAt: _, ...snap } = structuredClone(best);
    return snap;
  }
}

type Opts = {
  choice?: SaveChoice;
  external?: ExternalChoice;
  /** The user's answer to the recovery prompt: Recover (default) or not. */
  recover?: boolean;
  writeFails?: boolean;
  /** The text is written, the sidecar write fails (sidecar.rs reports `sidecarError`). */
  sidecarFails?: boolean;
  /** Existing sidecars are read-only (sidecar.rs: never replaced or removed; the save reports it). */
  sidecarReadOnly?: boolean;
  /** Runs inside readFile before it completes. */
  duringRead?: () => void;
  /** Runs inside writeFile before it completes (awaited). */
  duringWrite?: () => Promise<void> | void;
};

/** One run of the app against `disk`. */
function launch(disk: Disk, opts: Opts = {}) {
  const store = new Store(disk);
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      await Promise.resolve();
      opts.duringRead?.();
      if (!(p in disk.files)) throw `Could not read ${p}`;
      const sc = disk.sidecars[p];
      const sidecar: SidecarRead =
        sc === undefined ? { status: "none" }
        : sc === "unreadable" ? { status: "unreadable", reason: "it is not a JSON object" }
        : sc === "newer" ? { status: "newer", version: 2 }
        : sc.text === disk.files[p] ? { status: "loaded", entries: structuredClone(sc.entries) }
        : { status: "stale", entries: structuredClone(sc.entries) };
      return { text: disk.files[p], baseline: disk.stamp(p), sidecar };
    }),
    writeFile: vi.fn(async (p: string, c: string, baseline: string | null, entries: Entries) => {
      await Promise.resolve();
      await opts.duringWrite?.();
      if (opts.writeFails) throw `Could not save ${p}`;
      if (baseline !== null) {
        if (!(p in disk.files)) return { status: "deleted" as const };
        if (disk.stamp(p) !== baseline) return { status: "changed" as const };
      }
      disk.write(p, c);
      const saved = { status: "saved" as const, path: p, baseline: disk.stamp(p) };
      // Then the sidecar, as sidecar::write does.
      const sc = disk.sidecars[p];
      const ours = sc === undefined || typeof sc === "object";
      if (opts.sidecarReadOnly && sc !== undefined) return { ...saved, sidecarError: `The sidecar of ${p} is read-only, so its entries could not be removed.` };
      if (entries.length === 0) {
        if (ours) delete disk.sidecars[p];
        return saved;
      }
      if (!ours) return { ...saved, sidecarError: `The sidecar of ${p} was not replaced: ${sc}.` };
      if (opts.sidecarFails) return { ...saved, sidecarError: `Could not save the sidecar of ${p}: disk full` };
      disk.sidecars[p] = { entries: structuredClone(entries), text: c };
      return saved;
    }),
    pickOpenPath: vi.fn(async () => null),
    pickSavePath: vi.fn(async () => "/new.md"),
    askSaveChanges: vi.fn(async () => opts.choice ?? "cancel"),
    askExternalChange: vi.fn(async () => opts.external ?? "cancel"),
    showError: vi.fn(async () => {}),
    showNotice: vi.fn(async () => {}),
    setTitle: () => {},
    takeRecovery: vi.fn(async () => (opts.recover === false ? null : store.newest())),
  };
  let state!: EditorState;
  const editor = {
    getState: () => state,
    setState: (s: EditorState) => void (state = s),
    dispatch: (spec: TransactionSpec) => dispatch(spec),
    setEditable: () => {},
  };
  const recovery = {
    discard: (id: string, hw: number) => store.discard(id, hw),
    flush: () => autosave.flush(),
    adopt: (id: string, generation: number) => store.adopt(id, generation),
  };
  const c = new DocumentController(host, editor, () => autosave.changed(), recovery);
  const autosave = new Autosave(store, c);
  /** What an EditorView does: apply, then run the state's real update listeners (editor.ts),
   *  which call the controller's onDocChanged. */
  const dispatch = (spec: TransactionSpec) => {
    const startState = state;
    state = state.update(spec).state;
    for (const listener of state.facet(EditorView.updateListener)) listener({ state, startState } as ViewUpdate);
  };
  const type = (text: string) => dispatch({ changes: { from: state.doc.length, insert: text }, userEvent: "input.type" });
  const undoOnce = () => undo({ state, dispatch: (tr) => dispatch(tr) });
  const redoOnce = () => redo({ state, dispatch: (tr) => dispatch(tr) });
  /** The #13 API, as #14/#16 will call it (through the view's dispatch). */
  const view = { get state() { return state; }, dispatch: (spec: TransactionSpec) => dispatch(spec) };
  const text = () => state.doc.toString();
  const exit = vi.fn(async () => {});
  const quit = () => c.closeAndQuit(exit);
  /** Let the scheduler fire and its writes finish. */
  const tick = async () => {
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
    await autosave.idle();
  };
  return { c, host, store, autosave, dispatch, type, undoOnce, redoOnce, view, text, quit, exit, tick, getState: () => state };
}

/** A gate: `wait` resolves once `open` is called. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { wait: () => p, open };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const onDisk = (disk: Disk) => [...disk.snapshots.values()].map((s) => s.text);

describe("scheduler", () => {
  test("continuous typing, then forced termination: snapshots at least every 5 s; relaunch restores the last", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const written: number[] = [];
    let typed = "";
    const start = Date.now();
    for (let i = 0; i < 120; i++) {
      // a keystroke every 100 ms for 12 s
      const ch = String.fromCharCode(97 + (i % 26));
      run.type(ch);
      typed += ch;
      const before = disk.snapshots.size ? [...disk.snapshots.values()][0].generation : 0;
      await vi.advanceTimersByTimeAsync(100);
      const after = disk.snapshots.size ? [...disk.snapshots.values()][0].generation : 0;
      if (after !== before) written.push(Date.now() - start);
    }
    expect(written.length).toBeGreaterThanOrEqual(3);
    const gaps = written.map((t, i) => t - (i ? written[i - 1] : 0));
    expect(Math.max(...gaps, 12000 - written.at(-1)!)).toBeLessThanOrEqual(5000);
    // Killed here (no quit). The last snapshot is a prefix of what was typed, missing ≤ 5 s of it.
    const saved = onDisk(disk)[0];
    expect(typed.startsWith(saved)).toBe(true);
    expect(typed.length - saved.length).toBeLessThanOrEqual(50);
    const lost = run.getState();

    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe(saved);
    expect(getIdentity(next.getState()).id).toBe(getIdentity(lost).id);
    expect(next.c.isDirty()).toBe(true);
    expect(next.c.title()).toBe("Untitled •");
  });

  test("no IPC on the keystroke path: typing alone never reaches the store before the timer", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const commit = vi.spyOn(run.store, "commit");
    for (let i = 0; i < 50; i++) run.type("x");
    expect(commit).not.toHaveBeenCalled();
    await run.tick();
    expect(commit).toHaveBeenCalledOnce();
  });

  test("a clean document is never snapshotted", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(disk.snapshots.size).toBe(0);
  });

  test("edits during a snapshot write are snapshotted by the next one", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const g = gate();
    run.store.hold = g.wait;
    run.type("a");
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS); // write of "a" in flight
    run.type("b");
    g.open();
    await run.autosave.idle();
    expect(onDisk(disk)).toEqual(["a"]);
    run.store.hold = undefined;
    await run.tick();
    expect(onDisk(disk)).toEqual(["ab"]);
  });

  test("a failing store write is logged, and the next change still snapshots", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(run.store, "commit").mockRejectedValueOnce("disk full");
    run.type("a");
    await run.tick();
    expect(err).toHaveBeenCalled();
    run.type("b");
    await run.tick();
    expect(onDisk(disk)).toEqual(["ab"]);
    err.mockRestore();
  });
});

describe("save", () => {
  test("older snapshot write finishing after the save deleted it doesn't recreate it", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    run.type("x");
    const g = gate();
    run.store.hold = g.wait;
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS); // snapshot of "Ax" in flight
    expect(await run.c.save()).toBe(true);
    g.open();
    await run.autosave.idle();
    expect(run.store.results).toEqual(["stale"]);
    expect(disk.snapshots.size).toBe(0);
    expect(await launch(disk).c.recover()).toBe(false);
  });

  test("edits typed during the save are snapshotted afterwards and survive the save's delete", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, {
      duringWrite: async () => {
        run.type("y");
        // Their snapshot even lands before the save completes.
        await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
        await run.autosave.idle();
      },
    });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(onDisk(disk)).toEqual(["Ax"]);
    expect(await run.c.save()).toBe(true);
    expect(disk.files["/a.md"]).toBe("Ax");
    expect(run.c.isDirty()).toBe(true);
    expect(onDisk(disk)).toEqual(["Axy"]); // the save's delete (stamped at "Ax") left it
    await run.tick();
    expect(onDisk(disk)).toEqual(["Axy"]);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe("Axy");
  });

  test("edits during the save, not yet snapshotted: committed before the save resolves", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: () => run.type("y") });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(await run.c.save()).toBe(true);
    expect(onDisk(disk)).toEqual(["Axy"]);
    expect([...disk.snapshots.values()][0].baseline).toBe(disk.stamp("/a.md"));
  });

  test("a failed save keeps the snapshot", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    const run = launch(disk, { writeFails: true });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(await run.c.save()).toBe(false);
    expect(onDisk(disk)).toEqual(["Ax"]);
  });

  test("a successful save with nothing typed during it deletes the snapshot", async () => {
    const disk = new Disk();
    const run = launch(disk);
    run.type("x");
    await run.tick();
    expect(await run.c.save()).toBe(true);
    expect(disk.snapshots.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(disk.snapshots.size).toBe(0);
  });
});

describe("discard", () => {
  test("edit → snapshot → undo to clean → relaunch offers nothing", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(disk.snapshots.size).toBe(1);
    run.undoOnce();
    expect(run.c.isDirty()).toBe(false);
    await run.tick();
    expect(disk.snapshots.size).toBe(0);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(false);
    expect(next.host.takeRecovery).toHaveBeenCalledOnce();
  });

  test("undo to clean, then quit before the timer: the quit deletes it, before exiting", async () => {
    const disk = new Disk();
    const run = launch(disk);
    run.type("x");
    await run.tick();
    run.undoOnce();
    expect(await run.quit()).toBe(true);
    expect(disk.snapshots.size).toBe(0);
  });

  test("New/Open while a snapshot is pending: the closed document's late commit is dropped, the new one still snapshots", async () => {
    for (const how of ["new", "open"] as const) {
      const disk = new Disk();
      disk.files["/b.md"] = "B";
      const run = launch(disk, { choice: "discard" });
      run.type("a");
      const g = gate();
      run.store.hold = g.wait;
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS); // "a" in flight
      const old = getIdentity(run.getState()).id;
      await (how === "new" ? run.c.newDocument() : run.c.openPath("/b.md"));
      expect(getIdentity(run.getState()).id).not.toBe(old);
      g.open();
      await run.autosave.idle();
      expect(run.store.results).toEqual(["stale"]);
      expect(disk.snapshots.size).toBe(0);
      run.store.hold = undefined;
      run.type("b");
      await run.tick();
      expect([...disk.snapshots.keys()]).toEqual([getIdentity(run.getState()).id]);
      expect(onDisk(disk)).toEqual([how === "new" ? "b" : "Bb"]);
    }
  });

  test("Don't Save on quit deletes the snapshot; the quit waits for the delete", async () => {
    const disk = new Disk();
    const run = launch(disk, { choice: "discard" });
    run.type("x");
    await run.tick();
    const g = gate();
    run.store.holdDiscard = g.wait;
    let done = false;
    const quitting = run.quit().then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.exit).not.toHaveBeenCalled();
    expect(done).toBe(false);
    g.open();
    expect(await quitting).toBe(true);
    expect(run.exit).toHaveBeenCalledOnce();
    expect(disk.snapshots.size).toBe(0);
  });

  test("a failing delete doesn't block quitting", async () => {
    const disk = new Disk();
    const run = launch(disk, { choice: "discard" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    run.type("x");
    vi.spyOn(run.store, "discard").mockRejectedValueOnce("io error");
    expect(await run.quit()).toBe(true);
    expect(run.exit).toHaveBeenCalledOnce();
    err.mockRestore();
  });

  test("Cancel on quit keeps the snapshot", async () => {
    const disk = new Disk();
    const run = launch(disk, { choice: "cancel" });
    run.type("x");
    await run.tick();
    expect(await run.quit()).toBe(false);
    expect(onDisk(disk)).toEqual(["x"]);
  });

  test("edit after Reload is what the next launch restores (same id, past the high-water)", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    const run = launch(disk, { external: "reload" });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    const before = getPersisted(run.getState());
    disk.external("/a.md", "theirs");
    expect(await run.c.save()).toBe(false);
    expect(run.text()).toBe("theirs");
    expect(disk.snapshots.size).toBe(0);
    expect(getPersisted(run.getState())).toEqual({ id: before.id, revision: before.revision + 1, generation: before.generation + 1 });
    // A late write of the pre-Reload buffer is dropped.
    expect(await run.store.commit({ ...run.c.snapshot(), ...before, text: "Ax" })).toBe("stale");
    run.type("!");
    await run.tick();
    const after = getPersisted(run.getState());
    expect(after.id).toBe(before.id);
    expect(after.generation).toBeGreaterThan(before.generation);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe("theirs!");
    expect(getPersisted(next.getState())).toEqual(after);
  });
});

describe("recovery", () => {
  /** Run 1 opens /a.md, types "x", snapshots, and is killed. */
  async function crashed(content = "A") {
    const disk = new Disk();
    disk.files["/a.md"] = content;
    const run = launch(disk);
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    return { disk, lost: getPersisted(run.getState()) };
  }

  test("restores text, path, id, revision and generation; stays dirty; the snapshot stays until saved", async () => {
    const { disk, lost } = await crashed();
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe("Ax");
    expect(next.c.path).toBe("/a.md");
    expect(getPersisted(next.getState())).toEqual(lost);
    expect(next.c.isDirty()).toBe(true);
    expect(next.c.title()).toBe("a.md •");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onDisk(disk)).toEqual(["Ax"]); // no became-clean delete
    expect(await next.c.save()).toBe(true);
    expect(disk.files["/a.md"]).toBe("Ax");
    expect(disk.snapshots.size).toBe(0);
    expect(next.c.isDirty()).toBe(false);
  });

  test("retyping the file's text doesn't make a recovered document clean", async () => {
    const { disk } = await crashed();
    const next = launch(disk);
    await next.c.recover();
    next.dispatch({ changes: { from: 1, to: 2 } }); // back to "A", the text on disk
    expect(next.c.isDirty()).toBe(true);
    await next.tick();
    expect(onDisk(disk)).toEqual(["A"]);
  });

  test("recovered document prompts on quit; Cancel keeps it, Don't Save deletes it", async () => {
    const { disk } = await crashed();
    const next = launch(disk, { choice: "cancel" });
    await next.c.recover();
    expect(await next.quit()).toBe(false);
    expect(next.host.askSaveChanges).toHaveBeenCalledExactlyOnceWith("a.md");
    expect(onDisk(disk)).toEqual(["Ax"]);
    vi.mocked(next.host.askSaveChanges).mockResolvedValueOnce("discard");
    expect(await next.quit()).toBe(true);
    expect(disk.snapshots.size).toBe(0);
  });

  test("edit after recovery is what the next launch restores, under the same id", async () => {
    const { disk, lost } = await crashed();
    const second = launch(disk);
    await second.c.recover();
    second.type("y");
    await second.tick();
    expect(disk.snapshots.size).toBe(1);
    const third = launch(disk);
    expect(await third.c.recover()).toBe(true);
    expect(third.text()).toBe("Axy");
    const p = getPersisted(third.getState());
    expect(p.id).toBe(lost.id);
    expect(p.generation).toBe(lost.generation + 1);
    expect(p.revision).toBe(lost.revision + 1);
  });

  test("file changed externally while the app was dead → first save after recovery prompts", async () => {
    const { disk } = await crashed();
    disk.external("/a.md", "changed while Shrike was dead");
    const next = launch(disk, { external: "cancel" });
    await next.c.recover();
    expect(await next.c.save()).toBe(false);
    expect(next.host.askExternalChange).toHaveBeenCalledExactlyOnceWith("a.md", "changed");
    expect(disk.files["/a.md"]).toBe("changed while Shrike was dead");
    expect(onDisk(disk)).toEqual(["Ax"]);
  });

  test("unchanged file: first save after recovery doesn't prompt", async () => {
    const { disk } = await crashed();
    const next = launch(disk);
    await next.c.recover();
    expect(await next.c.save()).toBe(true);
    expect(next.host.askExternalChange).not.toHaveBeenCalled();
  });

  test("CRLF + BOM file recovered byte-identical on save", async () => {
    const original = "﻿# T\r\nline\r\n";
    const { disk } = await crashed(original);
    expect(onDisk(disk)).toEqual(["# T\nline\nx"]); // the editor's text, encoded once, on save
    const next = launch(disk);
    await next.c.recover();
    expect(await next.c.save()).toBe(true);
    expect(disk.files["/a.md"]).toBe("﻿# T\r\nline\r\nx");
    // Back to the original text: the original bytes.
    next.dispatch({ changes: { from: next.text().length - 1, to: next.text().length } });
    expect(await next.c.save()).toBe(true);
    expect(disk.files["/a.md"] === original).toBe(true);
  });

  test("Untitled document is recovered as Untitled; Save asks for a path", async () => {
    const disk = new Disk();
    const run = launch(disk);
    run.type("draft");
    await run.tick();
    const next = launch(disk);
    await next.c.recover();
    expect(next.c.path).toBeNull();
    expect(next.c.title()).toBe("Untitled •");
    expect(await next.c.save()).toBe(true);
    expect(next.host.pickSavePath).toHaveBeenCalled();
    expect(disk.files["/new.md"]).toBe("draft");
  });

  test("declined (or nothing to recover): the fresh document stays, the snapshot stays on disk", async () => {
    const { disk } = await crashed();
    const next = launch(disk, { recover: false });
    expect(await next.c.recover()).toBe(false);
    expect(next.text()).toBe("");
    expect(next.c.isDirty()).toBe(false);
    expect(onDisk(disk)).toEqual(["Ax"]);
  });

  test("an Open queued behind the recovery prompt asks Save/Don't Save for the recovered text", async () => {
    const { disk } = await crashed();
    disk.files["/b.md"] = "B";
    const next = launch(disk, { choice: "cancel" });
    const recovering = next.c.recover();
    const opening = next.c.openPath("/b.md");
    expect(await recovering).toBe(true);
    await opening;
    expect(next.host.askSaveChanges).toHaveBeenCalledOnce();
    expect(next.text()).toBe("Ax");
  });
});

describe("generation (#13 payload hook)", () => {
  test("a payload-only change bumps the generation, not the revision; snapshots order by generation", async () => {
    const disk = new Disk();
    const run = launch(disk);
    run.type("x");
    await run.tick();
    const first = getPersisted(run.getState());
    const late = run.c.snapshot();
    run.dispatch({ effects: payloadChanged.of(null) });
    const second = getPersisted(run.getState());
    expect(second).toEqual({ ...first, generation: first.generation + 1 });
    await run.tick(); // the payload change alone was enough to schedule a snapshot
    expect(disk.snapshots.get(first.id)!.generation).toBe(second.generation);
    // The earlier text-only snapshot landing late is dropped.
    expect(await run.store.commit(late)).toBe("stale");
    // An agent holding the revision from before the payload change can still edit.
    const target = { get state() { return run.getState(); }, dispatch: run.dispatch, isBusy: () => false };
    expect(applyChanges(target, first.id, first.revision, [{ from: 1, to: 1, insert: "y" }])).toEqual({ ok: true, revision: first.revision + 1 });
  });

  test("a transaction with neither text nor payload change is not persisted", () => {
    const disk = new Disk();
    const run = launch(disk);
    const startState = run.getState();
    const state = startState.update({ selection: { anchor: 0 } }).state;
    expect(persistedChange({ state, startState })).toBe(false);
    expect(persistedChange({ state: startState.update({ effects: payloadChanged.of(null) }).state, startState })).toBe(true);
  });
});

describe("round 1 regressions", () => {
  test("Save As with an in-flight edit must not recover into the old file", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(await run.c.saveAs()).toBe(true);
    expect(run.c.path).toBe("/new.md");
    expect(disk.files["/new.md"]).toBe("Ax");
    expect(onDisk(disk)).toEqual(["Axy"]);
    // No further edits; allow even an extra interval before the crash.
    await run.tick();
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(await next.c.save()).toBe(true);
    expect(disk.files["/a.md"]).toBe("A");
    expect(disk.files["/new.md"]).toBe("Axy");
  });

  test("a snapshot of edits during Save must use the successful save's baseline", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    expect(await run.c.save()).toBe(true);
    await run.tick();
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(await next.c.save()).toBe(true);
    expect(next.host.askExternalChange).not.toHaveBeenCalled();
  });

  test("a transient failed snapshot is retried while dirty without another keystroke", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const commit = vi.spyOn(run.store, "commit").mockRejectedValueOnce("transient I/O failure");
    try {
      run.type("draft");
      await run.tick();
      expect(commit).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      await run.autosave.idle();
      expect(onDisk(disk)).toEqual(["draft"]);
    } finally { error.mockRestore(); }
  });
  test("Save As with an edit during the write: the snapshot moves to the new path and baseline", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    expect(await run.c.saveAs()).toBe(true);
    await run.tick();
    const [s] = disk.snapshots.values();
    expect(disk.snapshots.size).toBe(1);
    expect(s.path).toBe("/new.md");
    expect(s.baseline).toBe(disk.stamp("/new.md"));
    expect(s.text).toBe("Axy");
  });

  test("ordinary Save with an edit during the write: the snapshot gets the post-save baseline", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    const loaded = disk.stamp("/a.md");
    run.type("x");
    expect(await run.c.save()).toBe(true);
    // The one taken mid-write had the loaded baseline; it was replaced before the save resolved.
    expect([...disk.snapshots.values()][0].baseline).toBe(disk.stamp("/a.md"));
    expect(disk.stamp("/a.md")).not.toBe(loaded);
  });

  test("type + delete during the write (clean after the save): the snapshot is gone", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
      run.dispatch({ changes: { from: 2, to: 3 } }); // delete it again: back to the text being saved
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    expect(await run.c.save()).toBe(true);
    expect(run.c.isDirty()).toBe(false);
    await run.tick();
    expect(disk.snapshots.size).toBe(0);
    expect(await launch(disk).c.recover()).toBe(false);
  });

  test("a persistently failing store keeps retrying while dirty, and stops once clean", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const commit = vi.spyOn(run.store, "commit").mockRejectedValue("disk full");
    try {
      run.type("x");
      await vi.advanceTimersByTimeAsync(3 * SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
      expect(commit.mock.calls.length).toBeGreaterThanOrEqual(3);
      run.undoOnce(); // clean: the next tick discards, then nothing more
      await run.tick();
      const n = commit.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5 * SNAPSHOT_INTERVAL_MS);
      expect(commit.mock.calls.length).toBe(n);
    } finally { error.mockRestore(); }
  });
});

describe("round 2 regressions: crash right after the save resolves", () => {
  test("Save As must not recover into the old file if killed before the next timer", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    await run.tick();
    expect(await run.c.saveAs()).toBe(true);
    expect(run.c.path).toBe("/new.md");
    expect(disk.files["/new.md"]).toBe("Ax");
    // Terminate immediately after Save As resolves, without advancing the timer.
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(await next.c.save()).toBe(true);
    expect(disk.files["/a.md"]).toBe("A");
    expect(disk.files["/new.md"]).toBe("Axy");
  });

  test("Save must leave the retained snapshot with the new baseline before its timer", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    expect(await run.c.save()).toBe(true);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(await next.c.save()).toBe(true);
    expect(next.host.askExternalChange).not.toHaveBeenCalled();
  });

  test("clean after Save must offer nothing if killed before the next timer", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "A";
    let run!: ReturnType<typeof launch>;
    run = launch(disk, { duringWrite: async () => {
      run.type("y");
      await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
      await run.autosave.idle();
      run.dispatch({ changes: { from: 2, to: 3 } });
    } });
    await run.c.openPath("/a.md");
    run.type("x");
    expect(await run.c.save()).toBe(true);
    expect(run.c.isDirty()).toBe(false);
    expect(disk.files["/a.md"]).toBe("Ax");
    expect(await launch(disk).c.recover()).toBe(false);
  });
});

describe("failed quit (round 2)", () => {
  test("exit() rejects after Don't Save: the still-dirty document is snapshotted again", async () => {
    const disk = new Disk();
    const run = launch(disk, { choice: "discard" });
    run.type("x");
    await run.tick();
    await expect(run.c.closeAndQuit(async () => { throw "quit_app failed"; })).rejects.toBe("quit_app failed");
    expect(disk.snapshots.size).toBe(0); // deleted before exit() was tried
    expect(run.c.isDirty()).toBe(true);
    await run.tick(); // no further typing
    expect(onDisk(disk)).toEqual(["x"]);
    expect(await launch(disk).c.recover()).toBe(true);
  });
});

test("a second instance (store unavailable) logs once and keeps typing snapshots-free", async () => {
  const disk = new Disk();
  const run = launch(disk);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const commit = vi.spyOn(run.store, "commit").mockResolvedValue("unavailable");
  try {
    run.type("a");
    await run.tick();
    run.type("b");
    await run.tick();
    expect(commit).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(disk.snapshots.size).toBe(0);
  } finally { warn.mockRestore(); }
});

describe("adoption (verification V-01)", () => {
  test("Cancel after Recover keeps typed Untitled before its first snapshot; nothing adopted", async () => {
    const disk = new Disk();
    const prior = launch(disk);
    prior.type("crashed work");
    await prior.tick();
    const next = launch(disk, { choice: "cancel" });
    vi.mocked(next.host.takeRecovery).mockImplementationOnce(async () => {
      const offered = next.store.newest();
      next.type("typed before recovery prompt");
      return offered;
    });
    expect(await next.c.recover()).toBe(false);
    expect(next.text()).toBe("typed before recovery prompt");
    expect(next.c.isDirty()).toBe(true);
    expect(next.host.askSaveChanges).toHaveBeenCalledOnce();
    expect(next.store.adopt).not.toHaveBeenCalled();
    expect(onDisk(disk)).toEqual(["crashed work"]);
  });

  test("Recover accepted: adopted with its id and generation, after the guard and the load", async () => {
    const disk = new Disk();
    const prior = launch(disk);
    prior.type("crashed work");
    await prior.tick();
    const lost = getPersisted(prior.getState());
    const next = launch(disk, { choice: "discard" });
    vi.mocked(next.host.takeRecovery).mockImplementationOnce(async () => {
      const offered = next.store.newest();
      next.type("typed, then Don't Save");
      return offered;
    });
    let seen: [number, string] | undefined;
    next.store.adopt.mockImplementationOnce(async () => {
      seen = [vi.mocked(next.host.askSaveChanges).mock.calls.length, next.text()];
    });
    expect(await next.c.recover()).toBe(true);
    expect(next.store.adopt).toHaveBeenCalledExactlyOnceWith(lost.id, lost.generation);
    expect(seen).toEqual([1, "crashed work"]); // after the guard, after the load
  });

  test("declined recovery adopts nothing; a failing adopt is logged and recovery still stands", async () => {
    const disk = new Disk();
    const prior = launch(disk);
    prior.type("crashed work");
    await prior.tick();
    const declined = launch(disk, { recover: false });
    await declined.c.recover();
    expect(declined.store.adopt).not.toHaveBeenCalled();
    const next = launch(disk);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    next.store.adopt.mockRejectedValueOnce("io");
    try {
      expect(await next.c.recover()).toBe(true);
      expect(next.text()).toBe("crashed work");
      expect(err).toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });
});

describe("sidecar (#13)", () => {
  /** A test-only entry kind: the generic layer never interprets it. */
  const KIND = "test-kind";
  type Run = ReturnType<typeof launch>;
  const add = (run: Run, from: number, to: number, data: unknown = "d") => addEntry(run.view, { kind: KIND, v: 1, from, to, data })!;
  const stored = (disk: Disk, p: string) => {
    const sc = disk.sidecars[p];
    return typeof sc === "object" ? sc.entries.map((e) => [e.from, e.to, e.data]) : sc;
  };
  const ranges = (run: Run) => getEntries(run.getState()).map((e) => [e.from, e.to, e.data]);
  const entry = (from: number, to: number, data: unknown) => ({ id: `e${from}`, kind: KIND, v: 1, from, to, data });

  /** /a.md with "Hello" and a sidecar entry over "ell", opened. */
  async function opened(opts: Opts = {}) {
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    disk.sidecars["/a.md"] = { entries: [entry(1, 4, "kept")], text: "Hello" };
    const run = launch(disk, opts);
    await run.c.openPath("/a.md");
    return { disk, run };
  }

  test("Open restores the entries from disk, clean", async () => {
    const { run } = await opened();
    expect(ranges(run)).toEqual([[1, 4, "kept"]]);
    expect(run.c.isDirty()).toBe(false);
  });

  test("a sidecar-only change is dirty and saved: text, then sidecar; clean after", async () => {
    const { disk, run } = await opened();
    add(run, 0, 1, "new");
    expect(run.text()).toBe("Hello");
    expect(run.c.isDirty()).toBe(true);
    expect(run.c.title()).toBe("a.md •");
    expect(await run.c.save()).toBe(true);
    expect(run.host.writeFile).toHaveBeenLastCalledWith("/a.md", "Hello", expect.any(String), getEntries(run.getState()));
    expect(stored(disk, "/a.md")).toEqual([[1, 4, "kept"], [0, 1, "new"]]);
    expect(run.c.isDirty()).toBe(false);
  });

  test("quitting can't silently lose sidecar-only changes when the markdown is unchanged", async () => {
    // Cancel: no exit, still dirty.
    let { disk, run } = await opened({ choice: "cancel" });
    updateEntry(run.view, getEntries(run.getState())[0].id, { data: "changed" });
    expect(await run.quit()).toBe(false);
    expect(run.host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(run.exit).not.toHaveBeenCalled();
    // Save: the sidecar is written before exiting.
    ({ disk, run } = await opened({ choice: "save" }));
    updateEntry(run.view, getEntries(run.getState())[0].id, { data: "changed" });
    expect(await run.quit()).toBe(true);
    expect(stored(disk, "/a.md")).toEqual([[1, 4, "changed"]]);
    expect(run.exit).toHaveBeenCalledTimes(1);
    // Save, but the sidecar write fails: not saved, no exit.
    ({ disk, run } = await opened({ choice: "save", sidecarFails: true }));
    removeEntry(run.view, getEntries(run.getState())[0].id);
    add(run, 0, 5, "x");
    expect(await run.quit()).toBe(false);
    expect(run.exit).not.toHaveBeenCalled();
    expect(run.c.isDirty()).toBe(true);
    expect(stored(disk, "/a.md")).toEqual([[1, 4, "kept"]]);
  });

  test("a sidecar-only change is snapshotted, and a crash recovers it", async () => {
    const { disk, run } = await opened();
    add(run, 0, 1, "unsaved");
    await run.tick();
    const snap = disk.snapshots.get(getIdentity(run.getState()).id)!;
    expect(snap.text).toBe("Hello");
    expect((snap.extra as { sidecar: Entries }).sidecar.map((e) => e.data)).toEqual(["kept", "unsaved"]);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(ranges(next)).toEqual([[1, 4, "kept"], [0, 1, "unsaved"]]);
    expect(next.c.isDirty()).toBe(true);
  });

  test("recovery installs the snapshot's entries, not the sidecar on disk", async () => {
    const { disk, run } = await opened();
    removeEntry(run.view, getEntries(run.getState())[0].id);
    run.type("!");
    await run.tick();
    // Meanwhile the disk sidecar holds other entries.
    disk.sidecars["/a.md"] = { entries: [entry(0, 2, "disk")], text: "Hello" };
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe("Hello!");
    expect(ranges(next)).toEqual([]);
    expect(await next.c.save()).toBe(true);
    expect(disk.sidecars["/a.md"]).toBeUndefined(); // the recovered (empty) state was saved
  });

  test("a pre-#13 snapshot (extra: null) and a malformed payload recover with no entries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const extra of [null, { sidecar: "nonsense" }, { sidecar: [{ id: "x", kind: KIND, v: 1, from: 0, to: 99, data: 1 }] }]) {
      const disk = new Disk();
      disk.files["/a.md"] = "Hello";
      disk.sidecars["/a.md"] = { entries: [entry(1, 4, "disk")], text: "Hello" };
      const id = crypto.randomUUID();
      disk.snapshots.set(id, { id, revision: 1, generation: 1, text: "Hello", format: { bom: false, eol: "\n", mixed: false }, path: "/a.md", baseline: disk.stamp("/a.md"), extra, savedAt: 1 });
      const next = launch(disk);
      expect(await next.c.recover()).toBe(true);
      expect(ranges(next)).toEqual([]);
    }
    warn.mockRestore();
  });

  test("undo/redo across a sidecar change never wrongly clears or resurrects dirty", async () => {
    const { run } = await opened();
    add(run, 0, 1);
    expect(run.c.isDirty()).toBe(true);
    run.undoOnce();
    expect(run.c.isDirty()).toBe(false); // back to the saved state
    run.redoOnce();
    expect(run.c.isDirty()).toBe(true);
    expect(await run.c.save()).toBe(true);
    run.undoOnce(); // now the saved state has the entry: undoing it is a change
    expect(run.c.isDirty()).toBe(true);
    run.redoOnce();
    expect(run.c.isDirty()).toBe(false);
  });

  test("undo across text + sidecar: deleting an entry's text and undoing is clean again", async () => {
    const { run } = await opened();
    run.dispatch({ changes: { from: 0, to: 5 }, userEvent: "delete" });
    expect(ranges(run)).toEqual([]);
    expect(run.c.isDirty()).toBe(true);
    run.undoOnce();
    expect(run.text()).toBe("Hello");
    expect(ranges(run)).toEqual([[1, 4, "kept"]]);
    expect(run.c.isDirty()).toBe(false);
    // Typing then undoing, with an entry change in between, lands on the saved state only at the end.
    run.type("!");
    add(run, 0, 1);
    run.undoOnce();
    expect(run.c.isDirty()).toBe(true); // "!" still there
    run.undoOnce();
    expect(run.c.isDirty()).toBe(false);
  });

  test("undo of a sidecar-only change back to clean drops its snapshot", async () => {
    const { disk, run } = await opened();
    add(run, 0, 1);
    await run.tick();
    expect(disk.snapshots.size).toBe(1);
    run.undoOnce(); // generation bumps: the scheduler runs and finds it clean
    await run.tick();
    expect(disk.snapshots.size).toBe(0);
  });

  test("Reload restores the sidecar from disk", async () => {
    const { disk, run } = await opened({ external: "reload" });
    add(run, 0, 1, "mine");
    disk.external("/a.md", "Howdy");
    disk.sidecars["/a.md"] = { entries: [entry(0, 3, "theirs")], text: "Howdy" };
    expect(await run.c.save()).toBe(false);
    expect(run.text()).toBe("Howdy");
    expect(ranges(run)).toEqual([[0, 3, "theirs"]]);
    expect(run.c.isDirty()).toBe(false);
  });

  test("Save As writes the sidecar at the new path; the old one is untouched", async () => {
    const { disk, run } = await opened();
    add(run, 0, 1, "added");
    expect(await run.c.saveAs()).toBe(true);
    expect(run.c.path).toBe("/new.md");
    expect(stored(disk, "/new.md")).toEqual([[1, 4, "kept"], [0, 1, "added"]]);
    expect(stored(disk, "/a.md")).toEqual([[1, 4, "kept"]]);
  });

  test("Untitled: entries live in memory; the first save writes them beside the chosen path", async () => {
    const disk = new Disk();
    const run = launch(disk);
    run.type("abc");
    add(run, 0, 3);
    expect(await run.c.save()).toBe(true);
    expect(stored(disk, "/new.md")).toEqual([[0, 3, "d"]]);
  });

  test("removing every entry and saving removes the sidecar", async () => {
    const { disk, run } = await opened();
    removeEntry(run.view, getEntries(run.getState())[0].id);
    expect(run.c.isDirty()).toBe(true);
    expect(await run.c.save()).toBe(true);
    expect(disk.sidecars["/a.md"]).toBeUndefined();
  });

  test("missing sidecar: no entries; a text-only save writes none", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    expect(ranges(run)).toEqual([]);
    run.type("!");
    expect(await run.c.save()).toBe(true);
    expect(disk.sidecars["/a.md"]).toBeUndefined();
  });

  test("stale sidecar (markdown edited elsewhere): no entries, replaced on the next save", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const disk = new Disk();
    disk.files["/a.md"] = "Hello, edited elsewhere";
    disk.sidecars["/a.md"] = { entries: [entry(1, 4, "old")], text: "Hello" };
    const run = launch(disk);
    await run.c.openPath("/a.md");
    expect(ranges(run)).toEqual([]);
    expect(run.c.isDirty()).toBe(false);
    run.type("!");
    expect(await run.c.save()).toBe(true);
    expect(disk.sidecars["/a.md"]).toBeUndefined();
    warn.mockRestore();
  });

  for (const bad of ["unreadable", "newer"] as const) {
    test(`${bad} sidecar: no entries; left untouched; saving entries fails, stays dirty, text and baseline refreshed`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const disk = new Disk();
      disk.files["/a.md"] = "Hello";
      disk.sidecars["/a.md"] = bad;
      const run = launch(disk);
      await run.c.openPath("/a.md");
      expect(ranges(run)).toEqual([]);
      run.type("!");
      expect(await run.c.save()).toBe(true); // no entries: the file is left alone
      expect(disk.sidecars["/a.md"]).toBe(bad);
      add(run, 0, 1);
      run.type("?");
      expect(await run.c.save()).toBe(false);
      expect(disk.files["/a.md"]).toBe("Hello!?"); // the text was written
      expect(disk.sidecars["/a.md"]).toBe(bad); // never overwritten
      expect(run.c.isDirty()).toBe(true);
      expect(run.host.showError).toHaveBeenLastCalledWith("Sidecar not saved", expect.stringContaining("not replaced"));
      // The #10 baseline is the written text's: the next save is no false conflict.
      run.undoOnce(); // drop the entry ("?" was its own step, so undo twice)
      run.undoOnce();
      run.undoOnce();
      expect(getEntries(run.getState())).toEqual([]);
      expect(await run.c.save()).toBe(true);
      expect(run.host.askExternalChange).not.toHaveBeenCalled();
      expect(run.c.isDirty()).toBe(false);
      warn.mockRestore();
    });
  }

  test("an entry change during a Reload's read is kept (not what the user chose to drop)", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    let changeOnRead = false;
    let run!: Run;
    run = launch(disk, { external: "reload", duringRead: () => void (changeOnRead && (changeOnRead = false, add(run, 0, 1, "late"))) });
    await run.c.openPath("/a.md");
    run.type("!");
    disk.external("/a.md", "Howdy");
    changeOnRead = true;
    expect(await run.c.save()).toBe(false);
    expect(run.text()).toBe("Hello!");
    expect(ranges(run)).toEqual([[0, 1, "late"]]);
    expect(run.host.showError).toHaveBeenLastCalledWith("File not reloaded", expect.any(String));
  });

  test("text written but sidecar not: snapshot kept and re-committed with the new baseline; next save writes both", async () => {
    const flags: Opts = { sidecarFails: true };
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    const run = launch(disk, flags);
    await run.c.openPath("/a.md");
    add(run, 0, 1);
    await run.tick();
    const id = getIdentity(run.getState()).id;
    const before = disk.snapshots.get(id)!.generation;
    expect(await run.c.save()).toBe(false);
    expect(run.c.isDirty()).toBe(true);
    const snap = disk.snapshots.get(id)!;
    expect(snap.generation).toBeGreaterThan(before);
    expect(snap.baseline).toBe(disk.stamp("/a.md"));
    // Undoing back to what was loaded is still dirty: the sidecar on disk is unknown.
    run.undoOnce();
    expect(getEntries(run.getState())).toEqual([]);
    expect(run.c.isDirty()).toBe(true);
    run.redoOnce();
    flags.sidecarFails = false;
    expect(await run.c.save()).toBe(true);
    expect(run.c.isDirty()).toBe(false);
    expect(stored(disk, "/a.md")).toEqual([[0, 1, "d"]]);
    expect(disk.snapshots.size).toBe(0);
  });

  test("Don't Save discards sidecar-only changes with the text", async () => {
    const { disk, run } = await opened({ choice: "discard" });
    add(run, 0, 1);
    await run.tick();
    expect(await run.c.newDocument()).toBeUndefined();
    expect(ranges(run)).toEqual([]);
    expect(stored(disk, "/a.md")).toEqual([[1, 4, "kept"]]);
    expect(disk.snapshots.size).toBe(0);
  });

  for (const saveAs of [true, false]) {
    test(`R2-01: ${saveAs ? "Save As" : "Save"} refreshes recovery metadata after a sidecar-only edit during the write`, async () => {
      const disk = new Disk();
      disk.files["/a.md"] = "Hello";
      const original = { id: "e", kind: KIND, v: 1, from: 1, to: 4, data: "old" };
      disk.sidecars["/a.md"] = { entries: [original], text: "Hello" };
      let during = true;
      let run!: Run;
      run = launch(disk, {
        duringWrite: async () => {
          if (!during) return;
          during = false;
          updateEntry(run.view, "e", { data: "late" });
          await run.tick();
        },
      });
      await run.c.openPath("/a.md");
      updateEntry(run.view, "e", { data: "saving" });
      expect(await (saveAs ? run.c.saveAs() : run.c.save())).toBe(true);
      expect(run.c.isDirty()).toBe(true);
      // Crash immediately: no further scheduler interval.
      const next = launch(disk);
      expect(await next.c.recover()).toBe(true);
      const destination = saveAs ? "/new.md" : "/a.md";
      expect(next.c.path).toBe(destination);
      expect(getEntries(next.getState())[0].data).toBe("late");
      expect(await next.c.save()).toBe(true);
      expect(next.host.askExternalChange).not.toHaveBeenCalled();
      expect(stored(disk, destination)).toEqual([[1, 4, "late"]]);
      if (saveAs) expect(disk.sidecars["/a.md"]).toEqual({ entries: [original], text: "Hello" });
    });
  }

  test("R2: failed sidecar Save As then undo stays dirty, blocks quit, and recovers at the written path", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    const run = launch(disk, { sidecarFails: true, choice: "cancel" });
    await run.c.openPath("/a.md");
    add(run, 1, 4, "pending");
    await run.tick();
    expect(await run.c.saveAs()).toBe(false);
    run.undoOnce();
    expect(getEntries(run.getState())).toEqual([]);
    expect(run.c.isDirty()).toBe(true);
    expect(await run.quit()).toBe(false);
    expect(run.exit).not.toHaveBeenCalled();
    expect(run.host.askSaveChanges).toHaveBeenCalledOnce();
    await run.tick();
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.c.path).toBe("/new.md");
    expect(getEntries(next.getState())).toEqual([]);
    expect(next.c.isDirty()).toBe(true);
    expect(await next.c.save()).toBe(true);
    expect(next.host.askExternalChange).not.toHaveBeenCalled();
    expect(next.c.isDirty()).toBe(false);
  });

  for (const reload of [false, true]) {
    test(`R4-03: ${reload ? "Reload" : "Open"} validates sidecar offsets against the decoded text (BOM, CRLF)`, async () => {
      const disk = new Disk();
      const raw = "\uFEFFA\r\nB"; // 5 raw units, 3 in the editor
      const good = { id: "good", kind: KIND, v: 1, from: 0, to: 3, data: "kept" };
      const bad = { ...good, id: "past-end", to: 4 };
      const run = launch(disk, { external: "reload" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      if (reload) {
        disk.files["/a.md"] = "old";
        await run.c.openPath("/a.md");
        run.type("!");
        disk.external("/a.md", raw);
      } else disk.files["/a.md"] = raw;
      disk.sidecars["/a.md"] = { entries: [good, bad], text: raw };
      if (reload) expect(await run.c.save()).toBe(false);
      else await run.c.openPath("/a.md");
      expect(run.text()).toBe("A\nB");
      expect(getEntries(run.getState())).toEqual([good]);
      warn.mockRestore();
    });
  }

  test("R4-03: recover drops an entry exactly one offset past the snapshot text", async () => {
    const disk = new Disk();
    const id = crypto.randomUUID();
    const good = { id: "good", kind: KIND, v: 1, from: 0, to: 3, data: "kept" };
    const extra = { sidecar: [good, { ...good, id: "past-end", to: 4 }] };
    disk.snapshots.set(id, { id, revision: 1, generation: 1, text: "abc", format: { bom: false, eol: "\n", mixed: false }, path: null, baseline: null, extra, savedAt: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(getEntries(next.getState())).toEqual([good]);
    warn.mockRestore();
  });

  test("an entry change during a slow Open read asks again (it wasn't what the user agreed to drop)", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "Hello";
    disk.files["/b.md"] = "Bye";
    let changeOnRead = false;
    let run!: Run;
    run = launch(disk, { choice: "discard", duringRead: () => void (changeOnRead && (changeOnRead = false, add(run, 0, 1))) });
    await run.c.openPath("/a.md");
    changeOnRead = true;
    await run.c.openPath("/b.md");
    expect(run.host.askSaveChanges).toHaveBeenCalledTimes(1);
    expect(run.text()).toBe("Bye");
  });
});

describe("dim (#16)", () => {
  type Run = ReturnType<typeof launch>;
  /** Select the first occurrence of `s` and toggle Dim. */
  const toggle = (run: Run, s: string) => {
    const from = run.text().indexOf(s);
    run.dispatch({ selection: EditorSelection.single(from, from + s.length) });
    return toggleDim(run.view, () => {});
  };
  const dimmed = (run: Run) => dimRanges(run.getState()).map((r) => run.getState().sliceDoc(r.from, r.to));
  const onDiskDims = (disk: Disk, p: string) => {
    const sc = disk.sidecars[p];
    return typeof sc === "object" ? sc.entries.filter((e) => e.kind === DIM_KIND).map((e) => [e.from, e.to, e.data]) : sc;
  };
  /** /a.md saved with "one two three" and "two", "three" dimmed; then a fresh run. */
  async function savedWithDims(opts: Opts = {}) {
    const disk = new Disk();
    disk.files["/a.md"] = "one two three";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "two");
    toggle(run, "three");
    expect(await run.c.save()).toBe(true);
    return { disk, next: launch(disk, opts) };
  }

  test("a dim-only change is dirty; undo back is clean; saved, it persists across reopen (clean)", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "one two";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "two");
    expect(run.c.isDirty()).toBe(true);
    run.undoOnce();
    expect(run.c.isDirty()).toBe(false);
    run.redoOnce();
    expect(run.c.isDirty()).toBe(true);
    expect(await run.c.save()).toBe(true);
    expect(run.c.isDirty()).toBe(false);
    const next = launch(disk);
    await next.c.openPath("/a.md");
    expect(dimmed(next)).toEqual(["two"]);
    expect(next.c.isDirty()).toBe(false);
    expect(next.host.showNotice).not.toHaveBeenCalled();
  });

  test("the sidecar stores each dim's offsets and its covered text as it is when saved", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "one two";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "two");
    run.dispatch({ changes: { from: 5, insert: "-" } }); // inside
    expect(await run.c.save()).toBe(true);
    expect(onDiskDims(disk, "/a.md")).toEqual([[4, 8, { text: "t-wo" }]]);
    expect(run.c.isDirty()).toBe(false);
  });

  test("reopen after an external edit drops only dims whose text is gone, with one notice; opens clean", async () => {
    const { disk, next } = await savedWithDims();
    disk.external("/a.md", "three, and one more");
    await next.c.openPath("/a.md");
    expect(dimmed(next)).toEqual(["three"]);
    expect(next.host.showNotice).toHaveBeenCalledExactlyOnceWith("Dim", droppedNotice(1));
    // Round 3 (L1): a restore is not an edit — clean; the next save writes the restored dims.
    expect(next.c.isDirty()).toBe(false);
    expect(await next.c.save()).toBe(true);
    expect(onDiskDims(disk, "/a.md")).toEqual([[0, 5, { text: "three" }]]);
    // Reopened after that save (a new session): the same dims, clean, no notice.
    const again = launch(disk);
    await again.c.openPath("/a.md");
    expect(dimmed(again)).toEqual(["three"]);
    expect(again.c.isDirty()).toBe(false);
    expect(again.host.showNotice).not.toHaveBeenCalled();
  });

  test("round 3 (L1): the removal notice shows once per session per path and sidecar content; changed content shows it again", async () => {
    const { disk, next: run } = await savedWithDims();
    disk.files["/b.md"] = "other";
    disk.external("/a.md", "three, and one more");
    await run.c.openPath("/a.md");
    await run.c.openPath("/b.md");
    await run.c.openPath("/a.md");
    expect(run.host.showNotice).toHaveBeenCalledTimes(1);
    // The sidecar on disk changes (another dim, whose text is also gone): new content, new notice.
    const sc = disk.sidecars["/a.md"] as { entries: Entries; text: string };
    sc.entries = [...sc.entries, { id: "x", kind: DIM_KIND, v: 1, from: 0, to: 4, data: { text: "zzzz" } }];
    await run.c.openPath("/b.md");
    await run.c.openPath("/a.md");
    expect(run.host.showNotice).toHaveBeenCalledTimes(2);
    expect(run.host.showNotice).toHaveBeenLastCalledWith("Dim", droppedNotice(2));
    // Another session: shown again (in-memory only).
    const other = launch(disk);
    await other.c.openPath("/a.md");
    expect(other.host.showNotice).toHaveBeenCalledTimes(1);
  });

  test("round 3 (L1): an untouched CRLF / mixed-EOL file whose dims moved is not prompted for or rewritten on quit", async () => {
    const { disk } = await savedWithDims();
    const raw = "Preface.\r\none two\nthree\r\n";
    disk.external("/a.md", raw);
    const run = launch(disk, { choice: "save" });
    await run.c.openPath("/a.md");
    expect(dimmed(run)).toEqual(["two", "three"]);
    expect(run.c.isDirty()).toBe(false);
    expect(await run.quit()).toBe(true);
    expect(run.host.askSaveChanges).not.toHaveBeenCalled();
    expect(run.host.writeFile).not.toHaveBeenCalled();
    expect(disk.files["/a.md"]).toBe(raw);
  });

  test("round 3 (L1): an agent's open of a file whose dims moved leaves it clean: its next open_file is opened", async () => {
    const { disk } = await savedWithDims();
    disk.external("/a.md", "An agent's line.\none two three");
    disk.files["/b.md"] = "other";
    const run = launch(disk);
    const read = async (p: string) => run.host.readFile(p);
    const a = await read("/a.md");
    expect(run.c.openForAgent("/a.md", a.text, a.baseline, Infinity, Date.now, a.sidecar)).toBe("opened");
    expect(dimmed(run)).toEqual(["two", "three"]);
    expect(run.c.isDirty()).toBe(false);
    const b = await read("/b.md");
    expect(run.c.openForAgent("/b.md", b.text, b.baseline, Infinity, Date.now, b.sidecar)).toBe("opened");
  });

  test("R3-01: a loaded (hash-matching) sidecar re-anchored by text loads clean; the next save persists the repair", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "abcde";
    disk.sidecars["/a.md"] = { entries: [{ id: "d", kind: DIM_KIND, v: 1, from: 0, to: 3, data: { text: "cde" } }], text: "abcde" };
    const run = launch(disk);
    await run.c.openPath("/a.md");
    expect(getEntries(run.getState())).toMatchObject([{ from: 2, to: 5 }]);
    expect(run.c.isDirty()).toBe(false);
    expect(await run.c.save()).toBe(true);
    expect(onDiskDims(disk, "/a.md")).toEqual([[2, 5, { text: "cde" }]]);
  });

  test("round 3 (L2): a dim whose words were deleted (only whitespace left) is not kept, written or reported", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "x foo bar y";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "foo bar");
    run.dispatch({ changes: { from: 2, to: 5 } }); // "foo"
    expect(dimmed(run)).toEqual([" bar"]);
    run.dispatch({ changes: { from: 3, to: 6 } }); // "bar": only " " left
    expect(getEntries(run.getState())).toEqual([]);
    run.undoOnce();
    expect(dimmed(run)).toEqual([" bar"]); // undo brings it back with the text
    run.redoOnce();
    expect(getEntries(run.getState())).toEqual([]);
    expect(await run.c.save()).toBe(true);
    expect(disk.sidecars["/a.md"]).toBeUndefined();
    const next = launch(disk);
    await next.c.openPath("/a.md");
    expect(next.host.showNotice).not.toHaveBeenCalled();
    expect(next.c.isDirty()).toBe(false);
  });

  test("every dim gone: the notice counts them all", async () => {
    const { disk, next } = await savedWithDims();
    disk.external("/a.md", "nothing left");
    await next.c.openPath("/a.md");
    expect(dimmed(next)).toEqual([]);
    expect(next.host.showNotice).toHaveBeenCalledExactlyOnceWith("Dim", droppedNotice(2));
  });

  test("a prefix inserted elsewhere keeps later dims (re-anchored), no notice", async () => {
    const { disk, next } = await savedWithDims();
    disk.external("/a.md", "Preface. one two three");
    await next.c.openPath("/a.md");
    expect(dimRanges(next.getState())).toEqual([{ from: 13, to: 16 }, { from: 17, to: 22 }]);
    expect(dimmed(next)).toEqual(["two", "three"]);
    expect(next.host.showNotice).not.toHaveBeenCalled();
  });

  test("Reload after an external edit re-anchors too", async () => {
    const { disk, next } = await savedWithDims({ external: "reload" });
    await next.c.openPath("/a.md");
    toggle(next, "one"); // unsaved, dropped by the Reload
    disk.external("/a.md", "three two one");
    expect(await next.c.save()).toBe(false); // changed on disk → Reload
    expect(next.text()).toBe("three two one");
    expect(dimmed(next)).toEqual(["three", "two"]); // both re-anchored
    expect(getEntries(next.getState())).toHaveLength(2);
    expect(next.c.isDirty()).toBe(false); // a restore is not an edit (round 3, L1)
  });

  test("a stale sidecar: dims re-anchor, other kinds are dropped as before (#13)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const disk = new Disk();
    disk.files["/a.md"] = "Hey one two";
    disk.sidecars["/a.md"] = {
      entries: [
        { id: "d", kind: DIM_KIND, v: 1, from: 4, to: 7, data: { text: "two" } },
        { id: "alt", kind: "alt", v: 1, from: 0, to: 3, data: { original: "x" } },
      ],
      text: "one two",
    };
    const run = launch(disk);
    await run.c.openPath("/a.md");
    expect(getEntries(run.getState())).toEqual([{ id: "d", kind: DIM_KIND, v: 1, from: 8, to: 11, data: { text: "two" } }]);
    warn.mockRestore();
  });

  test("recovery carries the dims (with their covered text)", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "one two";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "two");
    run.dispatch({ changes: { from: 7, insert: "!" } }); // at the end: outside
    await run.tick();
    const snap = disk.snapshots.get(getIdentity(run.getState()).id)!;
    expect((snap.extra as { sidecar: Entries }).sidecar.map((e) => [e.kind, e.from, e.to, e.data])).toEqual([[DIM_KIND, 4, 7, { text: "two" }]]);
    const next = launch(disk);
    expect(await next.c.recover()).toBe(true);
    expect(next.text()).toBe("one two!");
    expect(dimmed(next)).toEqual(["two"]);
    expect(next.c.isDirty()).toBe(true);
  });

  test("R1-03: the snapshot stores the covered text after an edit inside the dim", async () => {
    const disk = new Disk();
    disk.files["/a.md"] = "one two";
    const run = launch(disk);
    await run.c.openPath("/a.md");
    toggle(run, "two");
    run.dispatch({ changes: { from: 5, insert: "-" } }); // inside
    expect(getEntries(run.getState())[0].data).toEqual({ text: "two" }); // held: as made
    await run.tick();
    const snap = disk.snapshots.get(getIdentity(run.getState()).id)!;
    expect((snap.extra as { sidecar: Entries }).sidecar.map((e) => [e.from, e.to, e.data])).toEqual([[4, 8, { text: "t-wo" }]]);
  });

  test("R1-01: undimming a re-anchored dim over a read-only stale sidecar is not a save; it stays dirty", async () => {
    const { disk } = await savedWithDims();
    disk.external("/a.md", "prefix one two three");
    const run = launch(disk, { sidecarReadOnly: true });
    await run.c.openPath("/a.md");
    expect(dimmed(run)).toEqual(["two", "three"]);
    toggle(run, "two");
    toggle(run, "three");
    expect(getEntries(run.getState())).toEqual([]);
    expect(await run.c.save()).toBe(false);
    expect(run.host.showError).toHaveBeenCalledWith("Sidecar not saved", expect.stringContaining("read-only"));
    expect(run.c.isDirty()).toBe(true);
    // The sidecar on disk is untouched: reopening brings the dims back, which is why it can't count as saved.
    const next = launch(disk);
    await next.c.openPath("/a.md");
    expect(dimmed(next)).toEqual(["two", "three"]);
  });

  test("round 4 (R4-02): a second drop from the same (unchanged) stale sidecar gets its own notice", async () => {
    const { disk, next: run } = await savedWithDims();
    disk.files["/b.md"] = "other";
    disk.external("/a.md", "one three");
    await run.c.openPath("/a.md");
    expect(run.host.showNotice).toHaveBeenCalledExactlyOnceWith("Dim", droppedNotice(1));
    disk.external("/a.md", "one"); // the sidecar on disk is still the same
    await run.c.openPath("/b.md");
    await run.c.openPath("/a.md");
    expect(dimmed(run)).toEqual([]);
    expect(run.host.showNotice).toHaveBeenCalledTimes(2);
    expect(run.host.showNotice).toHaveBeenLastCalledWith("Dim", droppedNotice(2));
    // Reopening with the same drops: no repeat.
    await run.c.openPath("/b.md");
    await run.c.openPath("/a.md");
    expect(run.host.showNotice).toHaveBeenCalledTimes(2);
  });

  test("round 4 (Codex R4-02): identical sidecars on different paths each get their own notice", async () => {
    const disk = new Disk();
    const gone = [{ id: "d", kind: DIM_KIND, v: 1, from: 0, to: 4, data: { text: "gone" } }];
    for (const p of ["/a.md", "/b.md"]) {
      disk.files[p] = "present";
      disk.sidecars[p] = { entries: structuredClone(gone), text: "the old text" };
    }
    const run = launch(disk);
    await run.c.openPath("/a.md");
    await run.c.openPath("/b.md");
    expect(run.host.showNotice).toHaveBeenCalledTimes(2);
    await run.c.openPath("/a.md");
    await run.c.openPath("/b.md");
    expect(run.host.showNotice).toHaveBeenCalledTimes(2);
  });
});
