import { describe, expect, test } from "vitest";
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { createEditorState, setEditableEffect, toggleModeEffect, getMode } from "./editor";
import { readFileSync } from "node:fs";
import { addEntry, getEntries, type Entries, type SidecarEntry } from "./sidecar";
import { DIM_KIND, MAX_RESTORED_DIMS, NOTHING_TO_DIM, READ_ONLY, SEARCH_BUDGET, dimDecorations, dimRanges, dimRestorer, droppedNotice, entriesForDisk, nearestOccurrence, toggleDim } from "./dim";

function setup(text: string, init?: Entries) {
  let state: EditorState = createEditorState(text, "source", undefined, undefined, init);
  const notes: string[] = [];
  const view = {
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
  };
  const select = (from: number, to: number) => view.dispatch({ selection: EditorSelection.single(from, to) });
  /** Select the first occurrence of `s` (or `[from, to)`) and toggle. */
  const toggle = (s: string | [number, number]) => {
    const [from, to] = typeof s === "string" ? [state.doc.toString().indexOf(s), state.doc.toString().indexOf(s) + s.length] : s;
    select(from, to);
    return toggleDim(view, (m) => void notes.push(m));
  };
  const type = (at: number, insert: string) => view.dispatch({ changes: { from: at, insert }, userEvent: "input.type" });
  const del = (from: number, to: number) => view.dispatch({ changes: { from, to }, userEvent: "delete" });
  const undoOnce = () => undo({ state, dispatch: (tr) => void (state = tr.state) });
  const redoOnce = () => redo({ state, dispatch: (tr) => void (state = tr.state) });
  /** The dimmed text, in document order. */
  const dimmed = () => dimRanges(state).map((r) => state.sliceDoc(r.from, r.to));
  return { view, notes, toggle, type, del, undoOnce, redoOnce, dimmed, select, get state() { return state; } };
}

const dim = (id: string, from: number, to: number, text: unknown, v = 1): SidecarEntry => ({ id, kind: DIM_KIND, v, from, to, data: { text } });

describe("mapping: edges are exclusive", () => {
  test("typing at either boundary doesn't extend the range; typing inside does", () => {
    const t = setup("one two three");
    t.toggle("two");
    t.type(4, "X"); // at `from`
    expect(t.dimmed()).toEqual(["two"]);
    t.type(t.state.doc.toString().indexOf("two") + 3, "Y"); // at `to`
    expect(t.dimmed()).toEqual(["two"]);
    expect(t.state.doc.toString()).toBe("one XtwoY three");
    t.type(6, "-"); // inside
    expect(t.dimmed()).toEqual(["t-wo"]);
  });

  test("deleting part of a range shrinks it; deleting all of it removes it", () => {
    const t = setup("one two three");
    t.toggle("two three");
    t.del(2, 6); // "e tw" crosses the start
    expect(t.state.doc.toString()).toBe("ono three");
    expect(t.dimmed()).toEqual(["o three"]);
    t.del(5, 9); // the end
    expect(t.dimmed()).toEqual(["o t"]);
    t.del(1, 5);
    expect(getEntries(t.state)).toEqual([]);
    expect(t.dimmed()).toEqual([]);
  });

  test("undo/redo restores ranges with the text", () => {
    const t = setup("one two three");
    t.toggle("two");
    t.del(4, 7);
    expect(t.dimmed()).toEqual([]);
    t.undoOnce();
    expect(t.dimmed()).toEqual(["two"]);
    t.redoOnce();
    expect(t.dimmed()).toEqual([]);
    t.undoOnce();
    t.undoOnce(); // the toggle itself
    expect(t.dimmed()).toEqual([]);
    expect(t.state.doc.toString()).toBe("one two three");
    t.redoOnce();
    expect(t.dimmed()).toEqual(["two"]);
  });

  test("a prefix insert keeps later ranges (shifted)", () => {
    const t = setup("one two three");
    t.toggle("three");
    t.type(0, "zero ");
    expect(t.dimmed()).toEqual(["three"]);
    expect(dimRanges(t.state)).toEqual([{ from: 13, to: 18 }]);
  });
});

describe("toggle", () => {
  test("dims a selection; toggling it again undims it; each is one undo step", () => {
    const t = setup("one two three");
    expect(t.toggle("two")).toBe(true);
    expect(t.dimmed()).toEqual(["two"]);
    expect(getEntries(t.state)).toEqual([{ id: expect.any(String), kind: "dim", v: 1, from: 4, to: 7, data: { text: "two" } }]);
    t.toggle("two");
    expect(t.dimmed()).toEqual([]);
    t.undoOnce();
    expect(t.dimmed()).toEqual(["two"]);
    t.undoOnce();
    expect(t.dimmed()).toEqual([]);
  });

  test("undim of part of a range keeps the rest dimmed, on both sides", () => {
    const t = setup("one two three four");
    t.toggle("two three four");
    t.toggle("three");
    expect(t.dimmed()).toEqual(["two ", " four"]);
    t.undoOnce();
    expect(t.dimmed()).toEqual(["two three four"]);
  });

  test("a whitespace-only remainder is dropped", () => {
    const t = setup("one two three");
    t.toggle("one two");
    t.toggle("two"); // leaves "one " → kept; then
    t.toggle("one");
    expect(getEntries(t.state)).toEqual([]); // " " is not a dim
  });

  test("a selection partly dimmed is dimmed as the union with what it overlaps or touches", () => {
    const t = setup("aaa bbb ccc ddd");
    t.toggle("aaa");
    t.toggle("ccc");
    t.toggle([2, 9]); // "a bbb c"
    expect(t.dimmed()).toEqual(["aaa bbb ccc"]);
    expect(getEntries(t.state)).toHaveLength(1);
    t.toggle([11, 15]); // " ddd" touches "ccc"'s end
    expect(t.dimmed()).toEqual(["aaa bbb ccc ddd"]);
    expect(getEntries(t.state)).toHaveLength(1);
    expect(getEntries(t.state)[0].data).toEqual({ text: "aaa bbb ccc ddd" });
    t.undoOnce();
    expect(getEntries(t.state)).toHaveLength(1);
    expect(t.dimmed()).toEqual(["aaa bbb ccc"]);
  });

  test("a selection covered by two touching dims is fully dimmed: undim cuts both", () => {
    const s = setup("aaa bbb", [dim("x", 0, 3, "aaa"), dim("y", 3, 7, " bbb")]);
    s.toggle([2, 5]);
    expect(s.dimmed()).toEqual(["aa", "bb"]);
  });

  test("empty or whitespace-only selection: no change, a notice", () => {
    const t = setup("one  two");
    expect(t.toggle([2, 2])).toBe(false);
    expect(t.toggle([3, 5])).toBe(false);
    expect(t.notes).toEqual([NOTHING_TO_DIM, NOTHING_TO_DIM]);
    expect(getEntries(t.state)).toEqual([]);
  });

  test("other kinds and other dim versions are left alone", () => {
    const other = { id: "o", kind: "alt", v: 1, from: 0, to: 3, data: null };
    const v2 = dim("v2", 4, 7, "two", 2);
    const t = setup("one two", [other, v2]);
    t.toggle("one two");
    t.toggle("one two");
    expect(getEntries(t.state)).toEqual([other, v2]);
    expect(t.dimmed()).toEqual([]);
  });
});

describe("restore on reopen", () => {
  const restore = (entries: SidecarEntry[], text: string) => dimRestorer.restore(entries, text);

  test("kept where the text matches (the same object); else re-anchored to the nearest occurrence", () => {
    const e = dim("a", 4, 7, "two");
    expect(restore([e], "one two").kept[0]).toBe(e);
    // "two" moved: the occurrence nearest offset 4.
    const text = "two one xx two";
    expect(restore([e], text).kept).toEqual([{ ...e, from: 0, to: 3 }]);
    expect(restore([dim("b", 10, 13, "two")], text).kept).toEqual([dim("b", 11, 14, "two")]);
  });

  test("nearestOccurrence: by distance from the stored offset, ties to the earlier, -1 when gone", () => {
    expect(nearestOccurrence("ab ab ab", "ab", 4)).toBe(3);
    expect(nearestOccurrence("ab ab ab", "ab", 5)).toBe(6);
    expect(nearestOccurrence("ab.ab", "ab", 1)).toBe(0); // 1 away vs 2 away
    expect(nearestOccurrence("ab..ab", "ab", 2)).toBe(0); // tie (2 and 2): the earlier
    expect(nearestOccurrence("xx", "ab", 0)).toBe(-1);
    expect(nearestOccurrence("aaaa", "aa", 3)).toBe(2); // overlapping occurrences count
  });

  test("dropped only if the text no longer appears (or is missing): counted; blank text dropped silently", () => {
    const r = restore([dim("a", 0, 3, "one"), dim("b", 4, 7, "gone"), dim("c", 0, 0, ""), dim("d", 0, 1, " "), dim("e", 0, 1, 5)], "one two");
    expect(r.kept.map((e) => e.id)).toEqual(["a"]);
    expect(r.dropped.map((e) => e.id).sort()).toEqual(["b", "e"]); // "gone" and the non-string; blank ones aren't reported (round 3, L2)
  });

  test("round 3 (L3): `to` past the document end is not in place — re-anchored, not lost", () => {
    const r = restore([dim("d", 7, 12, "abc")], "0123456abc");
    expect(r.kept).toEqual([dim("d", 7, 10, "abc")]);
    expect(r.dropped).toHaveLength(0);
    // Its text gone too: dropped and counted.
    expect(restore([dim("d", 7, 12, "abc")], "0123456").dropped).toHaveLength(1);
  });

  test("round 3 (L2): written entries leave out a dim covering only whitespace", () => {
    const t = setup("a b", [dim("w", 1, 2, " "), dim("x", 0, 1, "a")]);
    expect(entriesForDisk(t.state).map((e) => e.id)).toEqual(["x"]);
  });

  test("repeats allowed: two dims of the same text may land on the same occurrence, then merge", () => {
    const r = restore([dim("a", 0, 3, "foo"), dim("b", 20, 23, "foo")], "xx foo yy");
    expect(r.kept).toEqual([{ ...dim("a", 3, 6, "foo") }]);
    expect(r.dropped).toHaveLength(0);
  });

  test("overlapping restored dims merge; touching ones stay as written", () => {
    const r = restore([dim("a", 0, 5, "abcde"), dim("b", 3, 8, "defgh")], "abcdefgh");
    expect(r.kept).toEqual([{ ...dim("a", 0, 8, "abcdefgh") }]);
    const a = dim("a", 0, 3, "abc");
    const b = dim("b", 3, 5, "de");
    expect(restore([a, b], "abcde").kept).toEqual([a, b]);
  });

  test("notice text names the count", () => {
    expect(droppedNotice(1)).toBe("1 dimmed passage was removed: its text is no longer in the document.");
    expect(droppedNotice(3)).toBe("3 dimmed passages were removed: their text is no longer in the document.");
  });
});

describe("written entries", () => {
  test("each dim's text is what it covers at write time; other entries as held", () => {
    const other = { id: "o", kind: "alt", v: 1, from: 0, to: 3, data: { original: "x" } };
    const t = setup("one two", [other]);
    t.toggle("two");
    t.type(5, "-");
    const held = getEntries(t.state).find((e) => e.kind === DIM_KIND)!;
    expect(held.data).toEqual({ text: "two" }); // in memory: as made
    const written = entriesForDisk(t.state);
    expect(written[0]).toBe(other);
    expect(written[1]).toEqual({ ...held, data: { text: "t-wo" } });
    const plain = setup("x", [other]);
    expect(entriesForDisk(plain.state)).toBe(getEntries(plain.state));
  });
});

describe("rendering", () => {
  const classes = (state: EditorState) => {
    const out: [number, number, string][] = [];
    dimDecorations(state).between(0, state.doc.length, (from, to, d) => void out.push([from, to, d.spec.class]));
    return out;
  };

  test("one cm-dim mark per merged span", () => {
    const t = setup("aaa bbb ccc", [dim("a", 0, 3, "aaa"), dim("b", 3, 7, " bbb"), dim("c", 8, 11, "ccc")]);
    expect(classes(t.state)).toEqual([[0, 7, "cm-dim"], [8, 11, "cm-dim"]]);
    expect(classes(setup("x").state)).toEqual([]);
  });

  test("in both the source and the rendered view (outside the mode compartment)", () => {
    let state = createEditorState("one two", "rendered", undefined, undefined, [dim("a", 4, 7, "two")]);
    const marked = (s: EditorState) =>
      s.facet(EditorView.decorations).some((d) => {
        if (typeof d === "function") return false;
        let found = false;
        d.between(0, s.doc.length, (from, to, v) => void (found ||= v.spec.class === "cm-dim" && from === 4 && to === 7));
        return found;
      });
    expect(getMode(state)).toBe("rendered");
    expect(marked(state)).toBe(true);
    state = state.update({ effects: toggleModeEffect(state) }).state;
    expect(getMode(state)).toBe("source");
    expect(marked(state)).toBe(true);
  });

  test("decorations follow toggles and edits", () => {
    const t = setup("one two");
    t.toggle("two");
    expect(classes(t.state)).toEqual([[4, 7, "cm-dim"]]);
    t.type(0, ">");
    expect(classes(t.state)).toEqual([[5, 8, "cm-dim"]]);
    addEntry(t.view, { kind: "alt", v: 1, from: 0, to: 1, data: null });
    expect(classes(t.state)).toEqual([[5, 8, "cm-dim"]]);
  });
});

describe("round 1: restore cost (L1)", () => {
  const timed = (fn: () => unknown) => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  test("a planted sidecar can't freeze the open: many dims past every occurrence, distinct absent needles, touching in-place dims", () => {
    const doc = "x".repeat(1_000_000);
    // Same needle, stored past every occurrence (the old early exit never fired): 100k entries.
    const far = Array.from({ length: 100_000 }, (_, i) => dim(`f${i}`, 2_000_000, 2_000_002, "xx"));
    let r!: ReturnType<typeof dimRestorer.restore>;
    expect(timed(() => (r = dimRestorer.restore(far, doc)))).toBeLessThan(3000);
    expect(r.kept).toHaveLength(1); // the restored ones all land on the last "xx", merged
    expect(r.dropped).toHaveLength(100_000 - MAX_RESTORED_DIMS);
    // Distinct needles that don't occur: each a full scan, bounded by the search budget.
    const absent = Array.from({ length: 100_000 }, (_, i) => dim(`a${i}`, 0, 3, `y${i}`));
    expect(timed(() => (r = dimRestorer.restore(absent, doc)))).toBeLessThan(3000);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toHaveLength(100_000);
    // Touching one-char dims in place: the merge is one sweep.
    const touching = Array.from({ length: 100_000 }, (_, i) => dim(`t${i}`, i, i + 1, "x"));
    expect(timed(() => (r = dimRestorer.restore(touching, doc)))).toBeLessThan(3000);
    expect(r.kept).toHaveLength(MAX_RESTORED_DIMS);
  });

  test("re-anchoring scans at most SEARCH_BUDGET characters: dims of further distinct texts are dropped", () => {
    const words = Array.from({ length: 40 }, (_, i) => `w${String(i).padStart(2, "0")}`);
    const doc = (words.join(" ") + " ").padEnd(SEARCH_BUDGET / 32 - 3, "."); // 32 scans (doc + 3-char text each) fit
    const moved = words.map((w, i) => dim(`m${i}`, 0, 0, w)); // none in place: each needs a scan
    const r = dimRestorer.restore(moved, doc);
    expect(r.kept).toHaveLength(32);
    expect(r.dropped).toHaveLength(8);
  });
});

describe("round 2", () => {
  /** Restores under a time bound (generous: a regression is seconds to minutes). */
  const fast = (entries: SidecarEntry[], text: string) => {
    const t0 = performance.now();
    const r = dimRestorer.restore(entries, text);
    expect(performance.now() - t0).toBeLessThan(3000);
    return r;
  };
  const at = (id: string, from: number, text: string) => dim(id, from, from + text.length, text);

  test("R2-01: long overlapping needles are linear (1 MiB / 512 KiB, periodic \"ab\", long \"x\")", () => {
    let r = fast([at("far", 2 << 20, "x".repeat(1 << 19))], "x".repeat(1 << 20));
    expect(r.kept.map((e) => e.from)).toEqual([(1 << 20) - (1 << 19)]);
    r = fast([at("x", 1_000_000, "x".repeat(250_000))], "x".repeat(500_000));
    expect(r.kept.map((e) => e.from)).toEqual([250_000]);
    const ab = "ab".repeat(200_000);
    r = fast([1, 2, 3].map((i) => at(`ab${i}`, 1e9, "ab".repeat(20_000 + i))), ab);
    expect(r.kept).toHaveLength(1); // all three land at the end, overlapping: merged
    expect(r.kept[0].to).toBe(ab.length);
    // Distinct long periodic texts, as many as the budget allows.
    const dash = "-".repeat(1 << 20);
    r = fast(Array.from({ length: 32 }, (_, i) => at(`d${i}`, 1e9, "-".repeat(100_000 + i))), dash);
    expect(r.kept).toHaveLength(1);
    expect(r.dropped).toHaveLength(32 - Math.floor(SEARCH_BUDGET / ((1 << 20) + 100_031)));
  });

  test("R2-02: a text's stored positions may arrive out of order", () => {
    const r = dimRestorer.restore([at("later", 19, "foo"), at("earlier", 1, "foo")], "foo.......foo.......foo");
    expect(r.kept.map((e) => [e.id, e.from, e.to])).toEqual([["earlier", 0, 3], ["later", 20, 23]]);
    expect(r.dropped).toHaveLength(0);
  });

  test("R2-03: a nested restored range can't shrink the outer one", () => {
    const r = dimRestorer.restore([at("outer", 0, "abcdefgh"), at("inner", 2, "cde")], "abcdefgh");
    expect(r.kept.map((e) => [e.id, e.from, e.to, e.data])).toEqual([["outer", 0, 8, { text: "abcdefgh" }]]);
  });
});

describe("round 1", () => {
  test("L3: a frozen editor (quitting) refuses Dim with a notice; nothing changes", () => {
    const t = setup("one two");
    t.toggle("two");
    t.view.dispatch({ effects: setEditableEffect(false) });
    const before = getEntries(t.state);
    expect(t.toggle("one")).toBe(false);
    expect(t.toggle("two")).toBe(false);
    expect(getEntries(t.state)).toBe(before);
    expect(t.notes).toEqual([READ_ONLY, READ_ONLY]);
  });

  test("R1-02: .cm-dim fades with the opacity token, set below 1 in light and dark", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/^\.cm-dim \{ opacity: var\(--dim-opacity\); \}$/m);
    const tokens = [...css.matchAll(/--dim-opacity: ([\d.]+);/g)].map((m) => Number(m[1]));
    expect(tokens).toHaveLength(2); // :root and the dark-scheme :root
    for (const v of tokens) expect(v > 0 && v < 1).toBe(true);
    const dark = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
    expect(dark.indexOf("--dim-opacity")).toBeLessThan(dark.indexOf("}"));
  });
});

describe("round 4", () => {
  test("R4-01: undo restores a dim whose mapped survivor was blank; redo re-applies (Codex's repro)", () => {
    const t = setup("foo  ");
    t.toggle([0, 5]);
    t.view.dispatch({ changes: [{ from: 0, to: 3 }, { from: 4, insert: "X" }], userEvent: "input.mcp" });
    expect(t.state.doc.toString()).toBe(" X ");
    expect(t.dimmed()).toEqual([" X "]);
    t.undoOnce();
    expect(t.state.doc.toString()).toBe("foo  ");
    expect(t.dimmed()).toEqual(["foo  "]);
    t.redoOnce();
    expect(t.dimmed()).toEqual([" X "]);
  });

  test("R4-01: the lens's repro (delete the start, insert between the spaces)", () => {
    const t = setup("a  ");
    t.toggle([0, 3]);
    t.view.dispatch({ changes: [{ from: 0, to: 1 }, { from: 2, insert: "b" }] });
    expect(t.dimmed()).toEqual([" b "]);
    t.undoOnce();
    expect(t.state.doc.toString()).toBe("a  ");
    expect(t.dimmed()).toEqual(["a  "]);
    t.redoOnce();
    expect(t.dimmed()).toEqual([" b "]);
  });

  test("R4-03: blank cleanup leaves other kinds and unknown dim versions alone", () => {
    const t = setup("foo  ", [
      { id: "alt", kind: "alt", v: 1, from: 0, to: 5, data: { original: "different" } },
      dim("future", 0, 5, "foo  ", 2),
    ]);
    t.del(0, 3);
    expect(getEntries(t.state).map((e) => [e.id, e.from, e.to])).toEqual([["alt", 0, 2], ["future", 0, 2]]);
  });

  test("R4-04: the decoration union keeps the outer extent of nested ranges", () => {
    const t = setup("abcdefgh", [dim("outer", 0, 8, "abcdefgh"), dim("inner", 2, 5, "cde")]);
    const marked: [number, number][] = [];
    dimDecorations(t.state).between(0, 8, (from, to) => void marked.push([from, to]));
    expect(marked).toEqual([[0, 8]]);
  });
});
