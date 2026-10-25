import { describe, expect, test, vi } from "vitest";
import { EditorSelection, StateEffect, StateField, type EditorState, type TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { AGENT_USER_EVENT, applyChanges, getIdentity, getPersisted, readDocument, type ApplyError, type Change, type EditTarget } from "./bridge";
import { DocumentController, type ExternalChoice, type Host, type SaveChoice } from "./controller";
import { createEditorState, setEditableEffect, toggleModeEffect } from "./editor";

/** A controller over a real EditorState (no DOM in this test env); the target dispatches like a view. */
function setup(files: Record<string, string> = {}, ask: () => Promise<SaveChoice> = async () => "discard") {
  // Baseline = the file's contents (enough here; controller.test.ts models identity).
  let external: ExternalChoice = "cancel";
  const host: Host = {
    readFile: vi.fn(async (p: string) => {
      if (!(p in files)) throw `Could not read ${p}`;
      return { text: files[p], baseline: files[p] };
    }),
    writeFile: vi.fn(async (p: string, c: string, baseline: string | null) => {
      if (baseline !== null && files[p] !== baseline) return { status: p in files ? "changed" as const : "deleted" as const };
      files[p] = c;
      return { status: "saved" as const, path: p, baseline: c };
    }),
    pickOpenPath: vi.fn(async () => Object.keys(files)[0] ?? null),
    pickSavePath: vi.fn(async () => "/tmp/new.md"),
    askSaveChanges: vi.fn(ask),
    askExternalChange: vi.fn(async () => external),
    showError: vi.fn(async () => {}),
    setTitle: () => {},
    takeRecovery: async () => null,
  };
  let state!: EditorState;
  const editor = {
    getState: () => state,
    setState: (s: EditorState) => void (state = s),
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
    setEditable: (on: boolean) => void (state = state.update({ effects: setEditableEffect(on) }).state),
  };
  const c = new DocumentController(host, editor, () => {});
  const target: EditTarget = {
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
    isBusy: () => c.isBusy(),
  };
  const type = (text: string, at = state.doc.length) =>
    target.dispatch({ changes: { from: at, insert: text }, selection: EditorSelection.cursor(at + text.length), userEvent: "input.type" });
  const run = (cmd: typeof undo) => cmd({ state, dispatch: (tr) => (state = tr.state) });
  const text = () => state.doc.toString();
  /** Apply against `held` (default: the current identity), expect `code`, and no state change. */
  const rejects = (code: ApplyError, changes: Change[], held = getIdentity(state)) => {
    const before = state;
    const r = applyChanges(target, held.id, held.revision, changes);
    expect(r).toMatchObject({ ok: false, code });
    expect(state).toBe(before);
    return r;
  };
  const onExternalChange = (choice: ExternalChoice) => void (external = choice);
  return { c, host, files, target, type, run, text, rejects, onExternalChange, getState: () => state };
}

/** Read, then apply against what was read (the agent's view of the doc). */
function agentEdit(t: EditTarget, changes: Change[], effects?: StateEffect<unknown>[]) {
  const { id, revision } = getIdentity(t.state);
  return applyChanges(t, id, revision, changes, effects);
}

describe("identity", () => {
  test("revision bumps on every text change, never on selection or mode changes", () => {
    const { target, type, run, getState } = setup();
    const r0 = getIdentity(getState());
    expect(r0.revision).toBe(0);
    type("a");
    expect(getIdentity(getState())).toEqual({ id: r0.id, revision: 1 });
    target.dispatch({ selection: EditorSelection.cursor(0) });
    target.dispatch({ effects: toggleModeEffect(getState()) });
    expect(getIdentity(getState()).revision).toBe(1);
    run(undo); // undo is a text change too: revisions only move forward
    expect(getIdentity(getState()).revision).toBe(2);
    run(redo);
    expect(getIdentity(getState()).revision).toBe(3);
  });

  test("New and Open mint a fresh id; save keeps it", async () => {
    const { c, files, type, getState } = setup({ "/a.md": "A" });
    const first = getIdentity(getState()).id;
    type("x");
    await c.save();
    expect(files["/tmp/new.md"]).toBe("x");
    expect(getIdentity(getState()).id).toBe(first);
    await c.newDocument();
    const second = getIdentity(getState()).id;
    expect(second).not.toBe(first);
    await c.openPath("/a.md");
    const third = getIdentity(getState());
    expect(third.id).not.toBe(second);
    expect(third.revision).toBe(0);
  });

  test("a kept identity (Reload/recovery hook) is carried over", () => {
    const s = createEditorState("x", "source", undefined, { id: "kept", revision: 41, generation: 50 });
    expect(getIdentity(s)).toEqual({ id: "kept", revision: 41 });
    expect(getPersisted(s.update({ changes: { from: 0, insert: "y" } }).state)).toEqual({ id: "kept", revision: 42, generation: 51 });
  });

  test("documentIdentity() with no argument mints a new id per state", () => {
    const a = createEditorState("", "source");
    const b = createEditorState("", "source");
    expect(getIdentity(a).id).not.toBe(getIdentity(b).id);
  });

  test("readDocument returns text with the identity it belongs to", () => {
    const { type, getState } = setup();
    type("hi");
    const { id, revision } = getIdentity(getState());
    expect(readDocument(getState())).toEqual({ id, revision, text: "hi" });
  });
});

describe("applyChanges", () => {
  test("applies at UTF-16 offsets and returns the new revision", () => {
    const { target, type, text, getState } = setup();
    type("hello world");
    const r = agentEdit(target, [{ from: 0, to: 5, insert: "HELLO" }, { from: 11, to: 11, insert: "!" }]);
    expect(r).toEqual({ ok: true, revision: 2 });
    expect(getIdentity(getState()).revision).toBe(2);
    expect(text()).toBe("HELLO world!");
  });

  test("typing between read and apply → stale_revision, nothing changed", () => {
    const { type, text, getState, rejects } = setup();
    type("abc");
    const { id, revision } = readDocument(getState());
    type("d");
    const r = rejects("stale_revision", [{ from: 0, to: 1, insert: "X" }], { id, revision });
    expect(!r.ok && r.message).toContain("current revision is 2");
    expect(text()).toBe("abcd");
  });

  test("New between read and apply → wrong_document, nothing changed", async () => {
    const { c, type, getState, rejects } = setup();
    type("abc");
    const { id, revision } = readDocument(getState());
    await c.newDocument();
    rejects("wrong_document", [{ from: 0, to: 0, insert: "X" }], { id, revision });
  });

  test("Open between read and apply → wrong_document even with an equal revision", async () => {
    const { c, text, getState, rejects } = setup({ "/a.md": "file" });
    const { id, revision } = readDocument(getState()); // revision 0
    await c.openPath("/a.md"); // new doc, also revision 0
    expect(getIdentity(getState()).revision).toBe(revision);
    rejects("wrong_document", [{ from: 0, to: 0, insert: "X" }], { id, revision });
    expect(text()).toBe("file");
  });

  test("non-BMP characters: offsets are UTF-16 code units", () => {
    const { target, type, text } = setup();
    type("😀 a 𝄞b");
    // "😀" = 2 units, so "a" is at 3; "𝄞" spans 5..7 and "b" is at 7.
    expect(agentEdit(target, [{ from: 3, to: 4, insert: "A" }, { from: 7, to: 8, insert: "B" }]).ok).toBe(true);
    expect(text()).toBe("😀 A 𝄞B");
  });

  test("offset inside a surrogate pair → out_of_range, nothing changed", () => {
    const { type, rejects } = setup();
    type("😀x");
    rejects("out_of_range", [{ from: 1, to: 1, insert: "X" }]);
    rejects("out_of_range", [{ from: 0, to: 1, insert: "X" }]);
  });

  test("CRLF + BOM file: offsets index the decoded doc; save re-encodes", async () => {
    const { c, files, target, text } = setup({ "/w.md": "﻿a\r\nb\r\nc\r\n" });
    await c.openPath("/w.md");
    expect(text()).toBe("a\nb\nc\n");
    // "c" is at 4 in the decoded doc (it would be 7 on disk with BOM and CRLF).
    expect(agentEdit(target, [{ from: 4, to: 5, insert: "C" }]).ok).toBe(true);
    expect(text()).toBe("a\nb\nC\n");
    await c.save();
    expect(files["/w.md"]).toBe("﻿a\r\nb\r\nC\r\n");
  });

  test.each<[string, Change[]]>([
    ["beyond length", [{ from: 2, to: 4, insert: "" }]],
    ["from beyond length", [{ from: 4, to: 4, insert: "" }]],
    ["exactly one past the end", [{ from: 3, to: 4, insert: "" }]],
    ["negative", [{ from: -1, to: 0, insert: "" }]],
    ["from > to", [{ from: 2, to: 1, insert: "" }]],
    ["second change bad", [{ from: 0, to: 1, insert: "X" }, { from: 2, to: 9, insert: "" }]],
  ])("out_of_range: %s → rejected, nothing changed", (_name, changes) => {
    const { type, rejects } = setup();
    type("abc");
    rejects("out_of_range", changes);
  });

  test.each<[string, Change[]]>([
    ["overlapping", [{ from: 0, to: 2, insert: "X" }, { from: 1, to: 3, insert: "Y" }]],
    ["overlapping, given in reverse", [{ from: 1, to: 3, insert: "Y" }, { from: 0, to: 2, insert: "X" }]],
    ["insert inside a later-listed replacement", [{ from: 2, to: 2, insert: "Y" }, { from: 1, to: 3, insert: "X" }]],
    ["insert inside a replaced range", [{ from: 0, to: 2, insert: "X" }, { from: 1, to: 1, insert: "Y" }]],
  ])("overlapping_edits: %s → rejected, nothing changed", (_name, changes) => {
    const { type, rejects } = setup();
    type("abc");
    rejects("overlapping_edits", changes);
  });

  test.each<[string, Change[]]>([
    ["no changes", []],
    ["CRLF in insert", [{ from: 0, to: 0, insert: "X\r\nY" }]],
    ["lone CR in insert", [{ from: 0, to: 0, insert: "\r" }]],
    ["U+FEFF inserted at the start", [{ from: 0, to: 0, insert: "\uFEFFx" }]],
    ["U+FEFF replacing the start", [{ from: 0, to: 2, insert: "\uFEFF" }]],
    ["CR in a later change", [{ from: 0, to: 0, insert: "ok" }, { from: 1, to: 1, insert: "\r" }]],
    ["lone high surrogate", [{ from: 0, to: 0, insert: "a\uD83D" }]],
    ["lone high surrogate before a letter", [{ from: 0, to: 0, insert: "\uD83Da" }]],
    ["lone low surrogate", [{ from: 0, to: 0, insert: "\uDE00b" }]],
    ["reversed pair", [{ from: 0, to: 0, insert: "\uDE00\uD83D" }]],
    ["not an integer", [{ from: 0.5, to: 1, insert: "" }]],
    ["to not an integer", [{ from: 0, to: 1.5, insert: "" }]],
    ["NaN", [{ from: NaN, to: 1, insert: "" }]],
    ["insert not a string", [{ from: 0, to: 0, insert: 5 as unknown as string }]],
  ])("invalid_arguments: %s → rejected, nothing changed", (_name, changes) => {
    const { type, rejects } = setup();
    type("abc");
    rejects("invalid_arguments", changes);
  });

  test("empty changes do not split history: type, apply([]), type, undo → both typings undone", () => {
    const { target, type, run, text } = setup();
    type("ab");
    expect(agentEdit(target, [])).toMatchObject({ ok: false, code: "invalid_arguments" });
    type("c");
    run(undo);
    expect(text()).toBe("");
  });

  test.each(["human", "agent"] as const)("%s same-length replacement bumps the revision; held revision → stale_revision", (writer) => {
    const { target, type, getState, text } = setup();
    type("cat");
    const held = readDocument(getState());
    const change = { from: 1, to: 2, insert: "u" };
    if (writer === "human") target.dispatch({ changes: change, userEvent: "input.type" });
    else expect(applyChanges(target, held.id, held.revision, [change]).ok).toBe(true);
    expect(getIdentity(getState()).revision).toBe(held.revision + 1);
    const edited = getState();
    expect(applyChanges(target, held.id, held.revision, [{ from: 0, to: 3, insert: "dog" }])).toMatchObject({ ok: false, code: "stale_revision" });
    expect(getState()).toBe(edited);
    expect(text()).toBe("cut");
  });

  test.each(["quit", "new"] as const)("busy while the save prompt for %s is pending; works after Cancel", async (action) => {
    let answer!: (c: SaveChoice) => void;
    const { c, target, type, text, rejects } = setup({}, () => new Promise((res) => (answer = res)));
    type("abc");
    expect(c.isBusy()).toBe(false);
    const done = action === "quit" ? c.closeAndQuit(async () => {}) : c.newDocument();
    expect(c.isBusy()).toBe(true);
    await vi.waitFor(() => expect(answer).toBeDefined());
    rejects("busy", [{ from: 0, to: 0, insert: "X" }]);
    answer("cancel");
    await done;
    expect(c.isBusy()).toBe(false);
    expect(agentEdit(target, [{ from: 0, to: 0, insert: "X" }]).ok).toBe(true);
    expect(text()).toBe("Xabc");
  });

  test("busy until every queued action settles: second prompt still open after the first is cancelled", async () => {
    const answers: Array<(c: SaveChoice) => void> = [];
    const { c, type, rejects } = setup({}, () => new Promise((res) => answers.push(res)));
    type("abc");
    const first = c.newDocument();
    const second = c.newDocument();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]("cancel");
    await first;
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(c.isBusy()).toBe(true);
    rejects("busy", [{ from: 0, to: 0, insert: "X" }]);
    answers[1]("cancel");
    await second;
    expect(c.isBusy()).toBe(false);
  });

  test("closing is reported before busy", async () => {
    const { c, target, type, getState } = setup();
    type("abc");
    void c.closeAndQuit(() => new Promise(() => {})); // exit never resolves: frozen and still busy
    await vi.waitFor(() => expect(getState().readOnly).toBe(true));
    expect(c.isBusy()).toBe(true);
    expect(agentEdit(target, [{ from: 0, to: 0, insert: "X" }])).toMatchObject({ ok: false, code: "closing" });
  });

  test("non-overlapping changes in any order apply in place", () => {
    const { target, type, text } = setup();
    type("abc");
    expect(agentEdit(target, [{ from: 2, to: 3, insert: "C" }, { from: 0, to: 1, insert: "A" }]).ok).toBe(true);
    expect(text()).toBe("AbC");
  });

  test("unsorted input: equal insertion points keep input order, touching is fine", () => {
    const { target, type, text } = setup();
    type("abc");
    const r = agentEdit(target, [
      { from: 3, to: 3, insert: "!" },
      { from: 1, to: 1, insert: "1" },
      { from: 1, to: 3, insert: "BC" },
      { from: 1, to: 1, insert: "2" },
      { from: 0, to: 1, insert: "A" },
    ]);
    expect(r.ok).toBe(true);
    expect(text()).toBe("A12BC!");
  });

  test("no-op (empty inserts only, no effects) → ok, same revision, no dispatch, history not split", () => {
    const { target, type, run, text, getState } = setup();
    type("ab");
    const before = getState();
    const { revision } = getIdentity(before);
    expect(agentEdit(target, [{ from: 1, to: 1, insert: "" }, { from: 2, to: 2, insert: "" }])).toEqual({ ok: true, revision });
    expect(getState()).toBe(before);
    type("c");
    run(undo);
    expect(text()).toBe("");
  });

  test("inserts with well-formed surrogate pairs are accepted", () => {
    const { target, type, text } = setup();
    type("ab");
    expect(agentEdit(target, [{ from: 1, to: 1, insert: "😀\uD834\uDD1E" }]).ok).toBe(true);
    expect(text()).toBe("a😀𝄞b");
  });

  test("effects-only apply does not split history: type, apply(no-op + effect), type, undo → both typings undone", () => {
    const mark = StateEffect.define<number>();
    const { target, type, run, text } = setup();
    type("ab");
    expect(agentEdit(target, [{ from: 2, to: 2, insert: "" }], [mark.of(1)]).ok).toBe(true);
    type("c");
    run(undo);
    expect(text()).toBe("");
  });

  test("no-op text change with effects: ok, same revision, nothing dispatched (not even the effects)", () => {
    const mark = StateEffect.define<number>();
    const seen: number[] = [];
    const probe = StateField.define<null>({
      create: () => null,
      update: (v, tr) => (tr.effects.forEach((e) => e.is(mark) && seen.push(e.value as number)), v),
    });
    const { target, type, getState } = setup();
    type("ab");
    target.dispatch({ effects: StateEffect.appendConfig.of(probe) });
    const before = getState();
    const { revision } = getIdentity(before);
    expect(agentEdit(target, [{ from: 1, to: 1, insert: "" }], [mark.of(3)])).toEqual({ ok: true, revision });
    expect(seen).toEqual([]);
    expect(getState()).toBe(before);
  });

  test("U+FEFF: allowed mid-text; rejected when deleting the text before a mid-doc U+FEFF", () => {
    const { target, type, text, rejects } = setup();
    type("ab");
    expect(agentEdit(target, [{ from: 1, to: 1, insert: "x\uFEFFy" }]).ok).toBe(true);
    expect(agentEdit(target, [{ from: 0, to: 0, insert: "z\uFEFF" }]).ok).toBe(true);
    expect(text()).toBe("z\uFEFFax\uFEFFyb");
    rejects("invalid_arguments", [{ from: 0, to: 1, insert: "" }]);
  });

  test.each<[string, Change[], string]>([
    ["deletion", [{ from: 1, to: 4, insert: "" }], "aefghi"],
    ["deletion plus an insertion", [{ from: 1, to: 4, insert: "" }, { from: 9, to: 9, insert: "!" }], "aefghi!"],
    ["shortening replacement plus a later edit", [{ from: 1, to: 4, insert: "X" }, { from: 9, to: 9, insert: "!" }], "aXefghi!"],
    ["lengthening replacement plus a later edit", [{ from: 1, to: 2, insert: "LONG" }, { from: 9, to: 9, insert: "!" }], "aLONGcdefghi!"],
  ])("%s (pre-edit coordinates): text, revision, dirty, one-step undo/redo", async (_name, changes, expected) => {
    const { c, target, run, text, getState } = setup({ "/a.md": "abcdefghi" });
    await c.openPath("/a.md");
    const held = readDocument(getState());
    expect(applyChanges(target, held.id, held.revision, changes)).toEqual({ ok: true, revision: held.revision + 1 });
    expect(text()).toBe(expected);
    expect(c.isDirty()).toBe(true);
    run(undo);
    expect(text()).toBe("abcdefghi");
    expect(c.isDirty()).toBe(false);
    run(redo);
    expect(text()).toBe(expected);
  });

  test("touching ranges and equal insertion points are fine (input order kept)", () => {
    const { target, type, text } = setup();
    type("abc");
    const r = agentEdit(target, [
      { from: 0, to: 1, insert: "A" },
      { from: 1, to: 1, insert: "1" },
      { from: 1, to: 1, insert: "2" },
      { from: 1, to: 3, insert: "BC" },
      { from: 3, to: 3, insert: "!" },
    ]);
    expect(r.ok).toBe(true);
    expect(text()).toBe("A12BC!");
  });

  test("frozen editor (quit approved) → closing, nothing changed", async () => {
    const { c, type, getState, rejects } = setup();
    type("abc");
    const { id, revision } = getIdentity(getState());
    c.closeAndQuit(async () => {});
    await vi.waitFor(() => expect(getState().readOnly).toBe(true));
    rejects("closing", [{ from: 0, to: 0, insert: "X" }], { id, revision });
  });

  test("extra effects are applied in the same transaction as the text change", () => {
    const mark = StateEffect.define<number>();
    const seen: Array<{ docChanged: boolean; marks: number[]; userEvent: boolean }> = [];
    const probe = StateField.define<null>({
      create: () => null,
      update: (v, tr) => {
        const marks = tr.effects.filter((e) => e.is(mark)).map((e) => e.value as number);
        if (marks.length || tr.docChanged) seen.push({ docChanged: tr.docChanged, marks, userEvent: tr.isUserEvent(AGENT_USER_EVENT) });
        return v;
      },
    });
    const { target, type, getState } = setup();
    type("abc");
    seen.length = 0;
    target.dispatch({ effects: StateEffect.appendConfig.of(probe) });
    const r = agentEdit(target, [{ from: 1, to: 2, insert: "B" }], [mark.of(7), mark.of(8)]);
    expect(r.ok).toBe(true);
    expect(seen).toEqual([{ docChanged: true, marks: [7, 8], userEvent: true }]);
    expect(getState().doc.toString()).toBe("aBc");
  });
});

describe("Reload (#10)", () => {
  test("an agent edit at the pre-Reload revision → stale_revision; the same id at the new revision applies", async () => {
    const { c, files, type, rejects, onExternalChange, target, text, getState } = setup({ "/a.md": "A" });
    await c.openPath("/a.md");
    type("x");
    const held = getIdentity(getState()); // the agent read the dirty buffer
    files["/a.md"] = "theirs"; // external change (baseline = contents here)
    onExternalChange("reload");
    expect(await c.save()).toBe(false);
    expect(text()).toBe("theirs");
    rejects("stale_revision", [{ from: 0, to: 0, insert: "late " }], held);
    const now = getIdentity(getState());
    expect(now.id).toBe(held.id);
    expect(now.revision).toBeGreaterThan(held.revision);
    expect(applyChanges(target, now.id, now.revision, [{ from: 0, to: 0, insert: ">" }])).toEqual({ ok: true, revision: now.revision + 1 });
    expect(text()).toBe(">theirs");
  });
});

describe("history and dirty", () => {
  test("type, agent edit, type, undo → last typing, then the agent edit as one step, then the first typing", () => {
    const { target, type, run, text } = setup();
    type("a");
    type("b");
    expect(agentEdit(target, [{ from: 0, to: 0, insert: ">" }, { from: 2, to: 2, insert: "XY" }]).ok).toBe(true);
    type("c"); // adjacent to the agent's insert, same tick: would merge without isolation
    type("d");
    expect(text()).toBe(">abXYcd");
    run(undo);
    expect(text()).toBe(">abXY");
    run(undo);
    expect(text()).toBe("ab");
    run(undo);
    expect(text()).toBe("");
    run(redo);
    run(redo);
    expect(text()).toBe(">abXY");
  });

  test("control: adjacent typing in the same tick merges into one undo step", () => {
    const { type, run, text } = setup();
    type("ab");
    type("c");
    run(undo);
    expect(text()).toBe("");
  });

  test("agent edit leaves the document dirty; undo back to the saved text is clean", async () => {
    const { c, target, run } = setup({ "/a.md": "saved" });
    await c.openPath("/a.md");
    expect(c.isDirty()).toBe(false);
    expect(agentEdit(target, [{ from: 5, to: 5, insert: "!" }]).ok).toBe(true);
    expect(c.isDirty()).toBe(true);
    expect(c.title()).toBe("a.md •");
    run(undo);
    expect(c.isDirty()).toBe(false);
  });
});

test("round 4 (R4-04): an explicit post-edit selection keeps both endpoints, forwards and backwards", () => {
  for (const selection of [{ anchor: 4, head: 14 }, { anchor: 14, head: 4 }]) {
    let state = createEditorState("one two three", "source");
    const target: EditTarget = { get state() { return state; }, dispatch: (spec) => void (state = state.update(spec).state), isBusy: () => false };
    const { id, revision } = getIdentity(state);
    expect(applyChanges(target, id, revision, [{ from: 4, to: 7, insert: "twenty-two" }], [], { selection })).toEqual({ ok: true, revision: 1 });
    expect(state.selection.main).toMatchObject(selection);
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe("twenty-two");
  }
});
