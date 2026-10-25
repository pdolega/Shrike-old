import { describe, expect, test } from "vitest";
import { EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import { history, isolateHistory, redo, undo } from "@codemirror/commands";
import { addAgentMarks, setAgentMarks, agentMarks, agentMarksExtension, clearAgentMarks, hasAgentMarks, liveMarkIds, markedRanges, nextAgentChange, marksOfIds, nextMarkId, previousAgentChange, retireAgentMarks, type MarkRange } from "./agentMarks";
import { applyChanges, getIdentity } from "./bridge";
import { createEditorState } from "./editor";

/** The cases of the design probe (agent-marks-probe3.mjs), on the real extensions. */
function setup(doc = "") {
  let s = EditorState.create({ doc, extensions: [history(), agentMarksExtension] });
  const run = (cmd: typeof undo) => cmd({ state: s, dispatch: (tr) => void (s = tr.state) });
  const human = (from: number, to: number, insert = "") => {
    s = s.update({ changes: { from, to, insert }, annotations: [Transaction.userEvent.of("input.type"), isolateHistory.of("full")] }).state;
  };
  const agent = (changes: TransactionSpec["changes"], ranges: MarkRange[]) => {
    s = s.update({ changes, effects: addAgentMarks.of({ id: nextMarkId(), ranges }), annotations: [Transaction.userEvent.of("input.mcp"), isolateHistory.of("full")] }).state;
  };
  const marked = () => markedRanges(s).map((r) => (r.kind === "del" ? `|del@${r.from}` : s.doc.sliceString(r.from, r.to)));
  const effect = (e: TransactionSpec["effects"]) => void (s = s.update({ effects: e }).state);
  return { run, human, agent, marked, effect, text: () => s.doc.toString(), state: () => s };
}

describe("agent marks", () => {
  test("human delete of agent text, then undo/redo", () => {
    const t = setup();
    t.agent({ from: 0, insert: "ABC" }, [{ from: 0, to: 3, kind: "text" }]);
    expect(t.marked()).toEqual(["ABC"]);
    t.human(0, 3);
    expect(t.marked()).toEqual([]);
    t.run(undo);
    expect(t.marked()).toEqual(["ABC"]); // a highlight, not ⌫
    t.run(undo);
    expect(t.marked()).toEqual([]);
    t.run(redo);
    expect(t.marked()).toEqual(["ABC"]);
    t.run(redo);
    expect(t.marked()).toEqual([]);
    t.run(undo);
    expect(t.marked()).toEqual(["ABC"]);
    // Overwrite inside agent text keeps the surrounding mark; undo restores exactly ABC.
    t.human(1, 2, "x");
    expect(t.marked()).toEqual(["AxC"]);
    t.run(undo);
    expect(t.marked()).toEqual(["ABC"]);
  });

  test("replacement on a dirty doc: undo leaves the restored text unmarked, redo re-marks", () => {
    const t = setup();
    t.agent({ from: 0, insert: "ABC" }, [{ from: 0, to: 3, kind: "text" }]);
    t.human(3, 3, " old text");
    t.agent({ from: 4, to: 7, insert: "new" }, [{ from: 4, to: 7, kind: "text" }]);
    expect(t.marked()).toEqual(["ABC", "new"]);
    t.run(undo);
    expect(t.text()).toBe("ABC old text");
    expect(t.marked()).toEqual(["ABC"]);
    t.run(redo);
    expect(t.marked()).toEqual(["ABC", "new"]);
  });

  test("deletion marker survives unrelated edits, goes with its undo, back on redo", () => {
    const t = setup();
    t.agent({ from: 0, insert: "ABC new text" }, [{ from: 0, to: 12, kind: "text" }]);
    t.agent({ from: 7, to: 12 }, [{ from: 7, to: 7, kind: "del" }]);
    expect(t.marked()).toContain("|del@7");
    t.human(0, 1);
    expect(t.marked()).toContain("|del@6");
    t.run(undo);
    expect(t.marked()).toContain("|del@7");
    t.run(undo);
    expect(t.marked().some((m) => m.startsWith("|del"))).toBe(false);
    t.run(redo);
    expect(t.marked()).toContain("|del@7");
  });

  test("agent insert → unrelated human edit before it: the mark follows; undo/redo", () => {
    const t = setup("hello");
    t.agent({ from: 5, insert: " world" }, [{ from: 5, to: 11, kind: "text" }]);
    t.human(0, 0, ">> ");
    expect(t.marked()).toEqual([" world"]);
    t.run(undo);
    t.run(undo);
    expect(t.marked()).toEqual([]);
    t.run(redo);
    expect(t.marked()).toEqual([" world"]);
  });

  test("save retires ids: undo across a save never re-marks", () => {
    const t = setup();
    t.agent({ from: 0, insert: "ABC" }, [{ from: 0, to: 3, kind: "text" }]);
    t.human(3, 3, "d");
    t.effect(retireAgentMarks.of(marksOfIds(t.state(), liveMarkIds(t.state()))));
    expect(t.marked()).toEqual([]);
    t.run(undo);
    expect(t.marked()).toEqual([]);
    t.run(undo);
    t.run(redo);
    expect(t.marked()).toEqual([]);
  });

  test("clean-clear retires nothing: redo re-marks", () => {
    const t = setup("x");
    t.agent({ from: 1, insert: "bar" }, [{ from: 1, to: 4, kind: "text" }]);
    t.run(undo);
    t.effect(clearAgentMarks.of(null));
    t.run(redo);
    expect(t.marked()).toEqual(["bar"]);
  });

  test("no marks: empty field, no decorations work", () => {
    const s = createEditorState("abc", "source");
    expect(s.field(agentMarks).marks).toEqual([]);
    expect(hasAgentMarks(s)).toBe(false);
  });

  test("the mark shares the edit's undo step (bridge effects)", () => {
    let state = createEditorState("hello", "source");
    const target = { get state() { return state; }, dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state), isBusy: () => false };
    const { id, revision } = getIdentity(state);
    const r = applyChanges(target, id, revision, [{ from: 5, to: 5, insert: "!" }], [addAgentMarks.of({ id: nextMarkId(), ranges: [{ from: 5, to: 6, kind: "text" }] })]);
    expect(r.ok).toBe(true);
    expect(hasAgentMarks(state)).toBe(true);
    undo({ state, dispatch: (tr) => void (state = tr.state) });
    expect(state.doc.toString()).toBe("hello");
    expect(hasAgentMarks(state)).toBe(false);
  });

  test("next/previous select marks in order and wrap", () => {
    const t = setup("0123456789");
    t.agent({ from: 2, to: 3, insert: "a" }, [{ from: 2, to: 3, kind: "text" }]);
    t.agent({ from: 6, to: 8, insert: "bb" }, [{ from: 6, to: 8, kind: "text" }]);
    let state = t.state();
    const view = { get state() { return state; }, dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state) };
    const sel = () => [state.selection.main.from, state.selection.main.to];
    expect(nextAgentChange(view)).toBe(true);
    expect(sel()).toEqual([2, 3]);
    nextAgentChange(view);
    expect(sel()).toEqual([6, 8]);
    nextAgentChange(view);
    expect(sel()).toEqual([2, 3]);
    previousAgentChange(view);
    expect(sel()).toEqual([6, 8]);
    previousAgentChange(view);
    expect(sel()).toEqual([2, 3]);
    let empty = EditorState.create({ doc: "x", extensions: agentMarksExtension });
    expect(nextAgentChange({ get state() { return empty; }, dispatch: (s) => void (empty = empty.update(s).state) })).toBe(false);
  });

  test("round 1 (L5): a ⌫ point and inserted text at the same position are both reachable, both directions", () => {
    const t = setup("0123456789");
    // edit_document [{from:5,to:8,insert:""},{from:8,to:8,insert:"new"}] → ⌫ at 5 and "new" at [5,8).
    t.agent({ from: 5, to: 8 }, [{ from: 5, to: 5, kind: "del" }]);
    t.agent({ from: 5, insert: "new" }, [{ from: 5, to: 8, kind: "text" }]);
    let state = t.state();
    const view = { get state() { return state; }, dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state) };
    state = state.update({ selection: { anchor: 0 } }).state;
    const sel = () => [state.selection.main.from, state.selection.main.to];
    const forward: number[][] = [];
    for (let i = 0; i < 3; i++) (nextAgentChange(view), forward.push(sel()));
    expect(forward).toEqual([[5, 5], [5, 8], [5, 5]]);
    state = state.update({ selection: { anchor: 9 } }).state;
    const back: number[][] = [];
    for (let i = 0; i < 3; i++) (previousAgentChange(view), back.push(sel()));
    expect(back).toEqual([[5, 8], [5, 5], [5, 8]]);
  });

  test("verification (V-02): a saved deletion point hides only that id's deletion at that point", () => {
    const t = setup("abcdef");
    t.agent({ from: 0, to: 1 }, [{ from: 0, to: 0, kind: "del" }]);
    const id = liveMarkIds(t.state())[0];
    t.effect(retireAgentMarks.of(marksOfIds(t.state(), [id])));
    expect(t.marked()).toEqual([]);
    // The same id replayed with its saved point and another one: only the other one shows.
    t.effect(setAgentMarks.of({ id, ranges: [{ from: 0, to: 0, kind: "del" }, { from: 3, to: 3, kind: "del" }] }));
    expect(t.marked()).toEqual(["|del@3"]);
  });
});
