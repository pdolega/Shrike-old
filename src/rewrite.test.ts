import { describe, expect, test } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { redo, undo, undoDepth } from "@codemirror/commands";
import { getIdentity, getPersisted } from "./bridge";
import { createEditorState, setEditableEffect } from "./editor";
import { getEntries } from "./sidecar";
import { AI_USER_EVENT, applyRewrite, type Rewrite } from "./rewrite";

function setup(text = "one two three") {
  let state: EditorState = createEditorState(text, "source");
  let busy = false;
  const events: (string | undefined)[] = [];
  const target = {
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => {
      const tr = state.update(spec);
      events.push(spec.userEvent);
      state = tr.state;
    },
    isBusy: () => busy,
  };
  const run = (cmd: typeof undo) => cmd({ state, dispatch: (tr) => void (state = tr.state) });
  const rw = (r: Partial<Rewrite>): Rewrite => ({ ...getIdentity(state), documentId: getIdentity(state).id, from: 4, to: 7, insert: "TWO", ...r });
  return { target, run, rw, events, setBusy: (b: boolean) => void (busy = b), get state() { return state; } };
}

const entry = { kind: "alternatives", v: 1, data: { original: "two" } };

describe("applyRewrite", () => {
  test("text and entry in one transaction and one undo group; undo restores both, redo re-applies both", () => {
    const t = setup();
    const r = applyRewrite(t.target, t.rw({ insert: "2nd", entry }));
    expect(r).toMatchObject({ ok: true, revision: 1 });
    expect(t.events).toEqual([AI_USER_EVENT]);
    expect(t.state.doc.toString()).toBe("one 2nd three");
    const e = getEntries(t.state);
    expect(e).toEqual([{ id: (r as { entryId: string }).entryId, kind: "alternatives", v: 1, from: 4, to: 7, data: { original: "two" } }]);
    expect(undoDepth(t.state)).toBe(1);
    t.run(undo);
    expect(t.state.doc.toString()).toBe("one two three");
    expect(getEntries(t.state)).toEqual([]);
    t.run(redo);
    expect(t.state.doc.toString()).toBe("one 2nd three");
    expect(getEntries(t.state)).toEqual(e);
  });

  test("the entry covers the inserted text even when it changes length", () => {
    const t = setup();
    applyRewrite(t.target, t.rw({ insert: "twenty-two", entry }));
    const [e] = getEntries(t.state);
    expect(t.state.sliceDoc(e.from, e.to)).toBe("twenty-two");
  });

  test("without an entry: only the text", () => {
    const t = setup();
    const r = applyRewrite(t.target, t.rw({}));
    expect(r).toEqual({ ok: true, revision: 1 });
    expect(getEntries(t.state)).toEqual([]);
    expect(t.state.doc.toString()).toBe("one TWO three");
  });

  test("refusals change nothing: stale revision, replaced document, busy, frozen, range, invalid entry, BOM, empty", () => {
    const t = setup();
    const before = getPersisted(t.state);
    const doc = t.state.doc;
    const refused = (r: Partial<Rewrite>, code: string) => {
      const res = applyRewrite(t.target, t.rw(r));
      expect(res).toMatchObject({ ok: false, code });
      expect(t.state.doc).toBe(doc);
      expect(getEntries(t.state)).toEqual([]);
    };
    refused({ revision: 1, entry }, "stale_revision");
    refused({ documentId: "other", entry }, "wrong_document");
    refused({ to: 99, entry }, "out_of_range");
    refused({ entry: { kind: "", v: 1, data: null } }, "invalid_arguments");
    refused({ entry: { kind: "alternatives", v: 1.5, data: null } }, "invalid_arguments");
    refused({ from: 0, to: 0, insert: "﻿x", entry }, "invalid_arguments");
    refused({ from: 2, to: 2, insert: "", entry }, "invalid_arguments");
    t.setBusy(true);
    refused({ entry }, "busy");
    t.setBusy(false);
    expect(getPersisted(t.state)).toEqual(before);
    t.target.dispatch({ effects: setEditableEffect(false) });
    refused({ entry }, "closing");
    expect(t.events.filter((e) => e === AI_USER_EVENT)).toEqual([]);
  });
});

test("round 4 (R4-01): a rewrite ending at the end of the document, or of the whole document, keeps its entry through undo and redo", () => {
  for (const from of [0, 4]) {
    const t = setup("one two");
    const r = applyRewrite(t.target, { ...t.rw({}), from, to: 7, insert: "replacement", entry });
    expect(r).toMatchObject({ ok: true });
    const entries = getEntries(t.state);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ from, to: from + "replacement".length, data: entry.data });
    t.run(undo);
    expect(t.state.doc.toString()).toBe("one two");
    expect(getEntries(t.state)).toEqual([]);
    t.run(redo);
    expect(t.state.doc.toString()).toBe("one two".slice(0, from) + "replacement");
    expect(getEntries(t.state)).toEqual(entries);
  }
});
