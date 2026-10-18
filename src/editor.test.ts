import { expect, test, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { toggleBlockComment, toggleComment, undo } from "@codemirror/commands";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { payloadChanged } from "./bridge";
import { createEditorState, editorKeymap, getMode, setEditableEffect, toggleModeEffect } from "./editor";

test("starts in requested mode", () => {
  expect(getMode(createEditorState("x", "rendered"))).toBe("rendered");
  expect(getMode(createEditorState("x", "source"))).toBe("source");
});

test("toggle flips mode and never changes text or selection", () => {
  const text = "# a\n**b**\n";
  let s = createEditorState(text, "rendered");
  s = s.update({ selection: EditorSelection.single(3, 6) }).state;
  const t = s.update({ effects: toggleModeEffect(s) }).state;
  expect(getMode(t)).toBe("source");
  expect(t.doc.toString()).toBe(text);
  expect(t.selection.eq(s.selection)).toBe(true);
  const back = t.update({ effects: toggleModeEffect(t) }).state;
  expect(getMode(back)).toBe("rendered");
  expect(back.doc.toString()).toBe(text);
});

test("toggle keeps undo history", () => {
  let s = createEditorState("a", "rendered");
  s = s.update({ changes: { from: 1, insert: "b" }, userEvent: "input.type" }).state;
  s = s.update({ effects: toggleModeEffect(s) }).state;
  let after = s;
  undo({ state: s, dispatch: (tr) => (after = tr.state) });
  expect(after.doc.toString()).toBe("a");
});

test("frozen editor blocks commands (undo) and unfreezing restores them", () => {
  let s = createEditorState("a", "rendered");
  s = s.update({ changes: { from: 1, insert: "b" }, userEvent: "input.type" }).state;
  const frozen = s.update({ effects: setEditableEffect(false) }).state;
  expect(frozen.facet(EditorView.editable)).toBe(false);
  expect(frozen.readOnly).toBe(true);
  expect(undo({ state: frozen, dispatch: () => {} })).toBe(false);
  // Any dispatched change (e.g. markdown Enter/Backspace, which ignore readOnly) is dropped.
  expect(frozen.update({ changes: { from: 0, insert: "z" } }).state.doc.toString()).toBe("ab");
  const thawed = frozen.update({ effects: setEditableEffect(true) }).state;
  let after = thawed;
  expect(undo({ state: thawed, dispatch: (tr) => (after = tr.state) })).toBe(true);
  expect(after.doc.toString()).toBe("a");
});

test("Mod-/ is not bound in the editor (menu owns it; CM default would insert <!-- -->)", () => {
  expect(editorKeymap.some((b) => b.key === "Mod-/")).toBe(false);
});

test("no binding runs toggleComment or toggleBlockComment (any key would insert <!-- -->)", () => {
  expect(editorKeymap.some((b) => b.run === toggleComment || b.run === toggleBlockComment)).toBe(false);
});

test("the installed update listener calls onDocChanged on persisted changes only", () => {
  const changed = vi.fn();
  const run = (startState: ReturnType<typeof createEditorState>, state: ReturnType<typeof createEditorState>) => {
    for (const listener of state.facet(EditorView.updateListener)) listener({ startState, state } as ViewUpdate);
  };
  const s0 = createEditorState("", "source", changed);
  run(s0, s0.update({ changes: { from: 0, insert: "draft" } }).state);
  expect(changed).toHaveBeenCalledOnce();
  run(s0, s0.update({ effects: payloadChanged.of(null) }).state);
  expect(changed).toHaveBeenCalledTimes(2);
  run(s0, s0.update({ selection: { anchor: 0 } }).state);
  run(s0, s0.update({ effects: toggleModeEffect(s0) }).state);
  expect(changed).toHaveBeenCalledTimes(2);
});
