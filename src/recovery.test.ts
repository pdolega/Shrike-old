import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { applyChanges, getIdentity, getPersisted, payloadChanged } from "./bridge";
import { Autosave, SNAPSHOT_INTERVAL_MS, type Committed, type SnapshotStore } from "./autosave";
import { DocumentController, type ExternalChoice, type Host, type SaveChoice, type Snapshot } from "./controller";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { persistedChange } from "./editor";

// End to end over the controller, the scheduler and a model of recovery.rs's store. "Forced
// termination" = a run abandoned without the clean-exit path; "relaunch" = a new run (new store
// state, new controller) against the same disk. recovery.rs's own tests cover the real store.

/** What survives a run: the user's files (with a stand-in for #10's file identity) and the
 *  recovery dir. */
class Disk {
  files: Record<string, string> = {};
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
  /** Runs inside writeFile before it completes (awaited). */
  duringWrite?: () => Promise<void> | void;
};

/** One run of the app against `disk`. */
function launch(disk: Disk, opts: Opts = {}) {
  const store = new Store(disk);
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      await Promise.resolve();
      if (!(p in disk.files)) throw `Could not read ${p}`;
      return { text: disk.files[p], baseline: disk.stamp(p) };
    }),
    writeFile: vi.fn(async (p: string, c: string, baseline: string | null) => {
      await Promise.resolve();
      await opts.duringWrite?.();
      if (opts.writeFails) throw `Could not save ${p}`;
      if (baseline !== null) {
        if (!(p in disk.files)) return { status: "deleted" as const };
        if (disk.stamp(p) !== baseline) return { status: "changed" as const };
      }
      disk.write(p, c);
      return { status: "saved" as const, path: p, baseline: disk.stamp(p) };
    }),
    pickOpenPath: vi.fn(async () => null),
    pickSavePath: vi.fn(async () => "/new.md"),
    askSaveChanges: vi.fn(async () => opts.choice ?? "cancel"),
    askExternalChange: vi.fn(async () => opts.external ?? "cancel"),
    showError: vi.fn(async () => {}),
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
  const text = () => state.doc.toString();
  const exit = vi.fn(async () => {});
  const quit = () => c.closeAndQuit(exit);
  /** Let the scheduler fire and its writes finish. */
  const tick = async () => {
    await vi.advanceTimersByTimeAsync(SNAPSHOT_INTERVAL_MS);
    await autosave.idle();
  };
  return { c, host, store, autosave, dispatch, type, undoOnce, text, quit, exit, tick, getState: () => state };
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
  test("continuous typing, then forced termination: snapshots at least every interval; relaunch restores the last", async () => {
    const disk = new Disk();
    const run = launch(disk);
    const written: number[] = [];
    let typed = "";
    const start = Date.now();
    const keys = (6 * SNAPSHOT_INTERVAL_MS) / 100;
    for (let i = 0; i < keys; i++) {
      // a keystroke every 100 ms for 6 intervals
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
    expect(Math.max(...gaps, keys * 100 - written.at(-1)!)).toBeLessThanOrEqual(SNAPSHOT_INTERVAL_MS + 100);
    // Killed here (no quit). The last snapshot is a prefix of what was typed, missing ≤ one interval of it.
    const saved = onDisk(disk)[0];
    expect(typed.startsWith(saved)).toBe(true);
    expect(typed.length - saved.length).toBeLessThanOrEqual(SNAPSHOT_INTERVAL_MS / 100 + 1);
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
    await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_INTERVAL_MS);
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
    await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_INTERVAL_MS);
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
    await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_INTERVAL_MS);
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
      await vi.advanceTimersByTimeAsync(2 * SNAPSHOT_INTERVAL_MS);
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
