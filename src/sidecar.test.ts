import { describe, expect, test, vi } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { getIdentity, getPersisted } from "./bridge";
import { createEditorState } from "./editor";
import {
  addEntry,
  entriesEqual,
  entriesFromDisk,
  getEntries,
  getEntry,
  parseEntries,
  removeEntry,
  setEntryEffect,
  updateEntry,
  type Entries,
  type SidecarEntry,
} from "./sidecar";

/** A test-only entry kind: the generic layer never interprets it. */
const KIND = "test-kind";

function setup(text = "hello world", init?: Entries) {
  let state: EditorState = createEditorState(text, "source", undefined, undefined, init);
  const view = {
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
  };
  const run = (cmd: typeof undo) => cmd({ state, dispatch: (tr) => void (state = tr.state) });
  const edit = (from: number, to: number, insert = "") => view.dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
  const ranges = () => getEntries(state).map((e) => [e.from, e.to]);
  return { view, run, edit, ranges, get state() { return state; } };
}

const entry = (from: number, to: number, data: unknown = { n: 1 }) => ({ kind: KIND, v: 1, from, to, data });

describe("API", () => {
  test("add / update / remove; ids unique; bad ranges and unknown ids refused", () => {
    const t = setup();
    const a = addEntry(t.view, entry(0, 5))!;
    const b = addEntry(t.view, entry(6, 11))!;
    expect(a).not.toBe(b);
    expect(getEntry(t.state, a)).toEqual({ id: a, ...entry(0, 5) });
    expect(updateEntry(t.view, a, { data: { n: 2 }, v: 2 })).toBe(true);
    expect(getEntry(t.state, a)).toMatchObject({ v: 2, data: { n: 2 }, from: 0, to: 5 });
    expect(updateEntry(t.view, a, { from: 3, to: 99 })).toBe(false);
    expect(updateEntry(t.view, "nope", { data: 1 })).toBe(false);
    expect(addEntry(t.view, entry(4, 2))).toBeNull();
    expect(addEntry(t.view, entry(0, 12))).toBeNull();
    expect(addEntry(t.view, entry(-1, 0))).toBeNull();
    expect(removeEntry(t.view, a)).toBe(true);
    expect(removeEntry(t.view, a)).toBe(false);
    expect(getEntries(t.state).map((e) => e.id)).toEqual([b]);
  });

  test("an API change bumps the generation, never the text revision", () => {
    const t = setup();
    const before = getPersisted(t.state);
    const id = addEntry(t.view, entry(0, 5))!;
    updateEntry(t.view, id, { data: 2 });
    removeEntry(t.view, id);
    expect(getPersisted(t.state)).toEqual({ ...before, generation: before.generation + 3 });
  });

  test("undo and redo of a sidecar-only change bump the generation too (recovery snapshots them)", () => {
    const t = setup();
    addEntry(t.view, entry(0, 5));
    const g = getPersisted(t.state).generation;
    t.run(undo);
    expect(getEntries(t.state)).toEqual([]);
    expect(getPersisted(t.state).generation).toBe(g + 1);
    t.run(redo);
    expect(getEntries(t.state)).toHaveLength(1);
    expect(getPersisted(t.state).generation).toBe(g + 2);
    expect(getIdentity(t.state).revision).toBe(0);
  });

  test("a transaction with no entry change keeps the same entries array (no work per keystroke)", () => {
    const t = setup();
    addEntry(t.view, entry(6, 11));
    const before = getEntries(t.state);
    t.view.dispatch({ selection: { anchor: 2 } });
    expect(getEntries(t.state)).toBe(before);
    t.edit(11, 11, "!"); // after the range: nothing moves
    expect(getEntries(t.state)).toBe(before);
    t.edit(0, 0, ">"); // before it: moved, a new array
    expect(getEntries(t.state)).not.toBe(before);
  });
});

describe("mapping through text changes", () => {
  test("ranges shift with text before them; typing at an edge doesn't grow them; inside does", () => {
    const t = setup();
    addEntry(t.view, entry(6, 11));
    t.edit(0, 0, ">> ");
    expect(t.ranges()).toEqual([[9, 14]]);
    t.edit(9, 9, "X"); // at the start
    t.edit(15, 15, "Y"); // at the end
    expect(t.ranges()).toEqual([[10, 15]]);
    t.edit(12, 12, "--"); // inside
    expect(t.ranges()).toEqual([[10, 17]]);
  });

  test("deleting an entry's text removes it; undo restores it exactly; redo removes it again", () => {
    const t = setup();
    const id = addEntry(t.view, entry(6, 11, { keep: [1, 2] }))!;
    const saved = getEntry(t.state, id);
    t.edit(5, 11);
    expect(getEntries(t.state)).toEqual([]);
    t.run(undo);
    expect(t.state.doc.toString()).toBe("hello world");
    expect(getEntry(t.state, id)).toEqual(saved);
    t.run(redo);
    expect(getEntries(t.state)).toEqual([]);
    t.run(undo);
    expect(getEntry(t.state, id)).toEqual(saved);
  });

  test("a partial overlap trims the range; undo restores the original range", () => {
    const t = setup();
    const id = addEntry(t.view, entry(3, 8))!;
    t.edit(0, 5);
    expect(t.ranges()).toEqual([[0, 3]]);
    t.run(undo);
    expect(getEntry(t.state, id)).toMatchObject({ from: 3, to: 8 });
  });

  test("R1-02: a point entry stays before text inserted at it, through undo and redo", () => {
    const t = setup();
    const id = addEntry(t.view, entry(5, 5))!;
    t.edit(5, 5, "XYZ");
    expect(getEntry(t.state, id)).toMatchObject({ from: 5, to: 5 });
    t.run(undo);
    expect(getEntry(t.state, id)).toMatchObject({ from: 5, to: 5 });
    t.run(redo);
    expect(getEntry(t.state, id)).toMatchObject({ from: 5, to: 5 });
    t.edit(0, 0, "ab"); // text before it still moves it
    expect(getEntry(t.state, id)).toMatchObject({ from: 7, to: 7 });
  });

  test("a point entry persists through deletion around it", () => {
    const t = setup();
    addEntry(t.view, entry(5, 5));
    t.edit(2, 8);
    expect(t.ranges()).toEqual([[2, 2]]);
  });

  test("undo of an update restores the prior entry; undo of a remove brings it back", () => {
    const t = setup();
    const id = addEntry(t.view, entry(0, 5, "one"))!;
    updateEntry(t.view, id, { data: "two", from: 1 });
    t.run(undo);
    expect(getEntry(t.state, id)).toMatchObject({ data: "one", from: 0 });
    removeEntry(t.view, id);
    t.run(undo);
    expect(getEntry(t.state, id)).toMatchObject({ data: "one", from: 0 });
    t.run(undo); // the add
    expect(getEntries(t.state)).toEqual([]);
  });

  test("history entries recorded before later edits map through them", () => {
    const t = setup();
    const id = addEntry(t.view, entry(6, 11))!;
    removeEntry(t.view, id);
    t.edit(0, 0, "abc"); // its own undo step, after the remove
    t.run(undo); // the insert
    t.run(undo); // the remove: the entry comes back at its range
    expect(getEntry(t.state, id)).toMatchObject({ from: 6, to: 11 });
  });

  test("an effect bundled with a text change is one undo step", () => {
    const t = setup();
    const e: SidecarEntry = { id: "x", ...entry(0, 3) };
    t.view.dispatch({ changes: { from: 0, insert: "new" }, effects: setEntryEffect.of({ id: "x", entry: e }) });
    expect(getEntry(t.state, "x")).toEqual(e);
    t.run(undo);
    expect(t.state.doc.toString()).toBe("hello world");
    expect(getEntries(t.state)).toEqual([]);
  });
});

describe("values", () => {
  test("entriesEqual: by id and value, order-independent, deep data", () => {
    const a: SidecarEntry = { id: "a", ...entry(0, 1, { x: [1] }) };
    const b: SidecarEntry = { id: "b", ...entry(2, 3) };
    expect(entriesEqual([a, b], [b, a])).toBe(true);
    expect(entriesEqual([a], [{ ...a, data: { x: [1] } }])).toBe(true);
    expect(entriesEqual([a], [{ ...a, data: { x: [2] } }])).toBe(false);
    expect(entriesEqual([a], [{ ...a, to: 2 }])).toBe(false);
    expect(entriesEqual([a], [{ ...a, v: 2 }])).toBe(false);
    expect(entriesEqual([a], [{ ...a, kind: "other" }])).toBe(false);
    expect(entriesEqual([a], [{ ...a, id: "c" }])).toBe(false);
    expect(entriesEqual([a, b], [a])).toBe(false);
    expect(entriesEqual([], [])).toBe(true);
  });

  test("parseEntries keeps unknown kinds and opaque data, drops malformed or out-of-range entries", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = { id: "g", kind: "from-the-future", v: 9, from: 0, to: 4, data: { deep: { list: [1, "a", null] } } };
    const raw = [
      good,
      { id: "", kind: "k", v: 1, from: 0, to: 0 },
      { id: "x".repeat(129), kind: "k", v: 1, from: 0, to: 0 },
      { id: "n", kind: "", v: 1, from: 0, to: 0 },
      { id: "n", kind: "k", v: 1.5, from: 0, to: 0 },
      { id: "n", kind: "k", v: 1, from: 3, to: 2 },
      { id: "n", kind: "k", v: 1, from: 0, to: 6 },
      { id: "n", kind: "k", v: 1, from: -1, to: 0 },
      { id: "n", kind: "k", v: 1, from: "0", to: 0 },
      null,
      "str",
      { id: "nodata", kind: "k", v: 1, from: 5, to: 5 },
    ];
    expect(parseEntries(raw, 5)).toEqual([good, { id: "nodata", kind: "k", v: 1, from: 5, to: 5, data: null }]);
    expect(warn).toHaveBeenCalledTimes(10);
    expect(parseEntries({ not: "a list" }, 5)).toEqual([]);
    expect(parseEntries(null, 5)).toEqual([]);
    warn.mockRestore();
  });

  test("parseEntries: a later duplicate id wins", () => {
    const e = (data: string) => ({ id: "d", kind: "k", v: 1, from: 0, to: 0, data });
    expect(parseEntries([e("first"), e("second")], 0)).toEqual([e("second")]);
  });

  test("entriesFromDisk installs a loaded sidecar; a stale one only through a restorer (#16)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entries = [{ id: "e", kind: KIND, v: 1, from: 0, to: 2, data: null }];
    const none = { entries: [], dropped: {} };
    expect(entriesFromDisk(undefined, "hello")).toEqual(none);
    expect(entriesFromDisk({ status: "none" }, "hello")).toEqual(none);
    expect(entriesFromDisk({ status: "loaded", entries }, "hello")).toEqual({ entries, dropped: {} });
    expect(entriesFromDisk({ status: "stale", entries }, "hello")).toEqual(none);
    expect(entriesFromDisk({ status: "unreadable", reason: "bad" }, "hello")).toEqual(none);
    expect(entriesFromDisk({ status: "newer", version: 2 }, "hello")).toEqual(none);
    expect(warn).toHaveBeenCalledTimes(3);
    // A restorer gets its kind (that version only), offsets unchecked, loaded or stale; the rest of
    // a stale sidecar is dropped, of a loaded one kept (in range).
    const mine = { id: "m", kind: "mine", v: 1, from: 40, to: 50, data: null };
    const otherV = { ...mine, id: "m2", v: 2, from: 0, to: 1 };
    const restore = vi.fn((es: readonly SidecarEntry[]) => ({ kept: es.map((e) => ({ ...e, from: 1, to: 3 })), dropped: [es[0]] }));
    const restorer = { kind: "mine", v: 1, restore };
    const raw = [...entries, mine, otherV];
    expect(entriesFromDisk({ status: "stale", entries: raw }, "hello", [restorer])).toEqual({ entries: [{ ...mine, from: 1, to: 3 }], dropped: { mine: [mine] } });
    expect(restore).toHaveBeenLastCalledWith([mine], "hello");
    expect(entriesFromDisk({ status: "loaded", entries: raw }, "hello", [restorer]).entries).toEqual([{ ...mine, from: 1, to: 3 }, ...entries, otherV]);
    // A restorer's out-of-range result is still refused.
    restore.mockReturnValueOnce({ kept: [{ ...mine, from: 4, to: 9 }], dropped: [] });
    expect(entriesFromDisk({ status: "stale", entries: [mine] }, "hello", [restorer]).entries).toEqual([]);
    warn.mockRestore();
  });

  test("loaded entries are installed without a history step or generation bump", () => {
    const init = [{ id: "e", kind: KIND, v: 1, from: 0, to: 5, data: null }];
    const t = setup("hello world", init);
    expect(getEntries(t.state)).toBe(init);
    expect(getPersisted(t.state).generation).toBe(0);
    t.run(undo);
    expect(getEntries(t.state)).toBe(init);
  });
});

describe("round 2", () => {
  test("L2: the API refuses entries the loader would drop (kind, v, range: one check)", () => {
    const t = setup();
    expect(addEntry(t.view, { ...entry(0, 1), kind: "" })).toBeNull();
    expect(addEntry(t.view, { ...entry(0, 1), v: 1.5 })).toBeNull();
    expect(addEntry(t.view, { ...entry(0, 1), kind: 7 as unknown as string })).toBeNull();
    const id = addEntry(t.view, entry(0, 1))!;
    expect(updateEntry(t.view, id, { v: 1.5 })).toBe(false);
    expect(updateEntry(t.view, id, { v: Number.NaN })).toBe(false);
    expect(getEntry(t.state, id)).toMatchObject({ v: 1 });
    // Whatever the API accepts survives a load.
    expect(parseEntries(JSON.parse(JSON.stringify(getEntries(t.state))), t.state.doc.length)).toEqual(getEntries(t.state));
  });

  test("L3: deleting text under 20 000 entries and undoing it is not quadratic", () => {
    const n = 20_000;
    const text = "ab".repeat(n);
    const init = Array.from({ length: n }, (_, i) => ({ id: `e${i}`, kind: KIND, v: 1, from: 2 * i, to: 2 * i + 1, data: null }));
    const t = setup(text, init);
    const start = performance.now();
    t.edit(0, text.length);
    expect(getEntries(t.state)).toHaveLength(0);
    t.run(undo);
    expect(getEntries(t.state)).toHaveLength(n);
    t.run(redo);
    expect(getEntries(t.state)).toHaveLength(0);
    const ms = performance.now() - start;
    expect(ms).toBeLessThan(600);
  });

  test("R3-01: a text change and an entry effect in one transaction: untouched entries map, deleted ones stay deleted", () => {
    const init = [
      { id: "a", kind: KIND, v: 1, from: 0, to: 1, data: "A" },
      { id: "b", kind: KIND, v: 1, from: 6, to: 11, data: "B" },
    ];
    let t = setup("hello world", init);
    const a = { ...init[0], from: 2, to: 3, data: "changed" };
    t.view.dispatch({ changes: { from: 0, insert: "XX" }, effects: setEntryEffect.of({ id: "a", entry: a }) });
    expect(getEntry(t.state, "b")).toMatchObject({ from: 8, to: 13 });
    expect(getEntry(t.state, "a")).toEqual(a);
    t.run(undo);
    expect(getEntries(t.state)).toEqual(expect.arrayContaining(init));
    expect(getEntries(t.state)).toHaveLength(2);
    t.run(redo);
    expect(getEntry(t.state, "b")).toMatchObject({ from: 8, to: 13 });
    expect(getEntry(t.state, "a")).toEqual(a);

    t = setup("hello world", init);
    t.view.dispatch({ changes: { from: 6, to: 11 }, effects: setEntryEffect.of({ id: "a", entry: { ...init[0], data: "changed" } }) });
    expect(getEntry(t.state, "b")).toBeUndefined();
    t.run(undo);
    expect(getEntries(t.state)).toEqual(expect.arrayContaining(init));
    t.run(redo);
    expect(getEntry(t.state, "b")).toBeUndefined();
    expect(getEntry(t.state, "a")).toMatchObject({ data: "changed" });
  });

  test("R4-02: update then undo leaves equal entries in another order (Rust's no-op check is order-independent)", () => {
    const init = [
      { id: "a", kind: KIND, v: 1, from: 0, to: 1, data: "A" },
      { id: "b", kind: KIND, v: 1, from: 1, to: 2, data: "B" },
    ];
    const t = setup("ab", init);
    updateEntry(t.view, "a", { data: "temporary" });
    t.run(undo);
    expect(entriesEqual(init, getEntries(t.state))).toBe(true);
    expect(getEntries(t.state).map((e) => e.id)).toEqual(["b", "a"]);
  });

  test("R3-02: fractional endpoints are refused by addEntry, updateEntry and parseEntries", () => {
    const t = setup();
    const id = addEntry(t.view, entry(0, 1))!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const [from, to] of [[0.5, 1], [0, 1.5]]) {
      expect(addEntry(t.view, entry(from, to))).toBeNull();
      expect(updateEntry(t.view, id, { from, to })).toBe(false);
      expect(parseEntries([{ id: "fraction", ...entry(from, to) }], t.state.doc.length)).toEqual([]);
    }
    warn.mockRestore();
    expect(getEntries(t.state)).toEqual([{ id, ...entry(0, 1) }]);
  });
});
