import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { EditorSelection, EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import type { WidgetType } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { redo, undo, undoDepth } from "@codemirror/commands";
import { buildDecorations, livePreview, revealedRanges, taskClick, taskHandlers, taskToggle } from "./livePreview";
import { createEditorState, setEditableEffect } from "./editor";
import { decode, encode } from "./doc";
import { dimRanges, toggleDim } from "./dim";

type D = { from: number; to: number; cls?: string; hidden: boolean; widget?: WidgetType; checked?: boolean };

function stateOf(doc: string, selection: EditorSelection, extensions: Extension = []) {
  const state = EditorState.create({
    doc,
    selection,
    extensions: [markdown({ base: markdownLanguage }), EditorState.allowMultipleSelections.of(true), extensions],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}
function decosOf(state: EditorState, ranges?: { from: number; to: number }[]): D[] {
  const out: D[] = [];
  buildDecorations(state, ranges ?? [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, to, v) => {
    const widget = v.spec.widget as (WidgetType & { checked: boolean }) | undefined;
    out.push({ from, to, cls: v.spec.class, hidden: !!v.spec.hiddenMarker, widget, checked: widget?.checked });
  });
  return out;
}
const decos = (doc: string, selection: EditorSelection, ranges?: { from: number; to: number }[]) => decosOf(stateOf(doc, selection), ranges);
const cursor = (pos: number) => EditorSelection.single(pos);
const hiddenText = (doc: string, ds: D[]) => ds.filter((d) => d.hidden).map((d) => doc.slice(d.from, d.to));

const DOC = "## Title\n\nSome **bold** and *em* and `code`.\n";
const BODY = DOC.indexOf("Some");

describe("headings", () => {
  test("ATX heading line gets level class", () => {
    expect(decos(DOC, cursor(BODY)).some((d) => d.cls === "cm-h2" && d.from === 0)).toBe(true);
  });
  test("'## ' hidden when cursor elsewhere, shown on heading line", () => {
    expect(hiddenText(DOC, decos(DOC, cursor(BODY)))).toContain("## ");
    expect(hiddenText(DOC, decos(DOC, cursor(3)))).not.toContain("## ");
  });
  test("setext heading gets class; underline hidden off cursor", () => {
    const doc = "Title\n=====\n\nbody\n";
    const ds = decos(doc, cursor(doc.indexOf("body")));
    expect(ds.some((d) => d.cls === "cm-h1" && d.from === 0)).toBe(true);
    expect(hiddenText(doc, ds)).toContain("=====");
  });
  describe("multi-line setext (#20)", () => {
    const lineCls = (doc: string, ds: D[]) => {
      let at = 0;
      return doc.split("\n").slice(0, -1).map((l) => {
        const from = at;
        at += l.length + 1;
        return ds.filter((d) => d.from === from && d.to === from && d.cls).map((d) => d.cls).join(" ");
      });
    };
    test.each([
      ["=", "cm-h1"],
      ["-", "cm-h2"],
    ])("every text line styled, underline line unstyled and hidden off the cursor (%s)", (ch, cls) => {
      const doc = `one\ntwo *em*\nthree\n${ch.repeat(3)}\n\nbody\n`;
      const ds = decos(doc, cursor(doc.indexOf("body")));
      expect(lineCls(doc, ds)).toEqual([cls, cls, cls, "", "", ""]);
      expect(hiddenText(doc, ds)).toEqual(["*", "*", ch.repeat(3)]);
    });
    test("underline shown on its own line; per-line marker rule elsewhere", () => {
      const doc = "one\ntwo\n===\n";
      expect(hiddenText(doc, decos(doc, cursor(doc.indexOf("==="))))).toEqual([]);
      expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(["==="]);
      expect(lineCls(doc, decos(doc, cursor(doc.indexOf("==="))))).toEqual(["cm-h1", "cm-h1", ""]);
    });
    test("in a blockquote: every text line is a heading (precedence over quote)", () => {
      const doc = "> one\n> two\n> ===\n";
      expect(lineCls(doc, decos(doc, cursor(doc.length)))).toEqual(["cm-h1", "cm-h1", "cm-quote"]);
    });
    test("clipped to the visible ranges", () => {
      const doc = "one\ntwo\nthree\n===\n";
      const ds = decos(doc, cursor(doc.length), [{ from: doc.indexOf("two"), to: doc.indexOf("three") + 2 }]);
      expect(lineCls(doc, ds)).toEqual(["", "cm-h1", "cm-h1", ""]);
      const under = decos(doc, cursor(doc.length), [{ from: doc.indexOf("==="), to: doc.length }]);
      expect(lineCls(doc, under)).toEqual(["", "", "", ""]);
      expect(hiddenText(doc, under)).toEqual(["==="]);
    });
    test.each([
      ["thematic break after a blank", "a\n\n---"],
      ["not an underline", "a\n=== x"],
      ["equals in text", "a\n= b"],
      ["list then rule", "- a\n---"],
      ["code block then rule", "    a\n\n---"],
      ["inside a code fence", "```\na\n===\n```"],
    ])("never hides real text: %s", (_, src) => {
      const doc = `x\n\n${src}\n`;
      const ds = decos(doc, cursor(0));
      expect(hiddenText(doc, ds).filter((t) => /[=a-z]/.test(t))).toEqual([]);
      expect(ds.some((d) => d.cls?.startsWith("cm-h"))).toBe(false);
    });
  });
  test("heading inside blockquote is a heading (precedence over quote)", () => {
    const doc = "x\n\n> # Quoted\n";
    const line = doc.indexOf(">");
    const ds = decos(doc, cursor(0)).filter((d) => d.from === line && d.cls);
    expect(ds.map((d) => d.cls)).toEqual(["cm-h1"]);
  });
});

describe("inline", () => {
  test("bold/em/code marks applied", () => {
    const cls = decos(DOC, cursor(0)).map((d) => d.cls);
    expect(cls).toEqual(expect.arrayContaining(["cm-strong", "cm-em", "cm-icode"]));
  });
  test("markers hidden off the cursor line", () => {
    const h = hiddenText(DOC, decos(DOC, cursor(0)));
    expect(h.filter((s) => s === "**")).toHaveLength(2);
    expect(h.filter((s) => s === "*")).toHaveLength(2);
    expect(h.filter((s) => s === "`")).toHaveLength(2);
  });
  test("markers shown on the cursor line", () => {
    expect(hiddenText(DOC, decos(DOC, cursor(BODY + 2)))).toEqual(["## "]);
  });
});

describe("links", () => {
  test("labeled link: syntax, destination and title hidden as one range, label kept", () => {
    const doc = 'x\n\nsee [site](https://a.b "T") now\n';
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(["[", '](https://a.b "T")']);
  });
  test("reference link stays fully visible (only inline [label](url) syntax is hidden)", () => {
    const doc = "x\n\nsee [site][r] now\n\n[r]: https://a.b\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
  });
  test("multi-line title: no hidden range spans a newline; cursor line stays visible", () => {
    const doc = 'x\n\n[a](u "t1\nt2") end\n';
    const ds = decos(doc, cursor(doc.indexOf("t2")));
    const h = hiddenText(doc, ds);
    for (const t of h) expect(t).not.toContain("\n");
    expect(h.some((t) => t.includes("t2"))).toBe(false);
    expect(h).toContain('](u "t1');
  });
  test("bare URL stays visible", () => {
    const doc = "x\n\nsee https://a.b now\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
  });
  test("autolink stays visible", () => {
    const doc = "x\n\nsee <https://a.b> now\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
  });
  test.each(["arr[0]", "see [note]", "foo[^1]", "![](p.png)", "![alt](p.png)", "[](u)"])(
    "%s keeps every character visible",
    (src) => {
      const doc = `x\n\n${src}\n`;
      expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual([]);
    },
  );
  test("formatting inside a link label is styled and its markers hidden", () => {
    const doc = "x\n\n[**b** and `c`](u)\n";
    const ds = decos(doc, cursor(0));
    expect(hiddenText(doc, ds)).toEqual(["[", "**", "**", "`", "`", "](u)"]);
    expect(ds.some((d) => d.cls === "cm-strong")).toBe(true);
    expect(ds.some((d) => d.cls === "cm-icode")).toBe(true);
  });
  test("[text](url) still hides syntax", () => {
    const doc = "x\n\n[text](url)\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(["[", "](url)"]);
  });
});

describe("strikethrough", () => {
  test("styled, `~~` hidden off the cursor line", () => {
    const doc = "x\n\na ~~gone~~ b\n";
    const ds = decos(doc, cursor(0));
    expect(hiddenText(doc, ds)).toEqual(["~~", "~~"]);
    const s = ds.find((d) => d.cls === "cm-strike")!;
    expect(doc.slice(s.from, s.to)).toBe("~~gone~~");
  });
  test("stylesheet: .cm-strike draws a line through", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/^\.cm-strike \{ text-decoration: line-through; \}$/m);
  });
  test("`~~` shown on the cursor line, still styled", () => {
    const doc = "x\n\na ~~gone~~ b\n";
    const ds = decos(doc, cursor(doc.indexOf("b\n")));
    expect(hiddenText(doc, ds)).toEqual([]);
    expect(ds.some((d) => d.cls === "cm-strike")).toBe(true);
  });
  test("multi-line strikethrough: only the off-cursor line's marker is hidden", () => {
    const doc = "~~one\ntwo~~\n";
    expect(hiddenText(doc, decos(doc, cursor(doc.indexOf("two"))))).toEqual(["~~"]);
    expect(decos(doc, cursor(doc.indexOf("two"))).find((d) => d.hidden)!.from).toBe(0);
  });
  test("nested in emphasis and links: every marker hidden, label text kept", () => {
    const doc = "x\n\n**~~a~~** [~~b~~](u)\n";
    expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(["**", "~~", "~~", "**", "[", "~~", "~~", "](u)"]);
  });
  test.each([
    ["inline code", "`~~a~~`", ["`", "`"]],
    ["unclosed", "~~open", []],
    ["single tildes", "~a~ and ~b", []],
    ["escaped", "\\~~a~~", []],
    ["spaced", "~~ a ~~", []],
  ])("never hides real text: %s", (_, src, hidden) => {
    const doc = `x\n\n${src}\n`;
    const ds = decos(doc, cursor(0));
    expect(hiddenText(doc, ds)).toEqual(hidden);
    expect(ds.some((d) => d.cls === "cm-strike")).toBe(false);
  });
  test.each(["```\n~~a~~\n```", "~~~\n~~a~~\n~~~", "    ~~a~~"])("never hides real text in a code block: %j", (src) => {
    const doc = `x\n\n${src}\n`;
    const ds = decos(doc, cursor(0));
    expect(hiddenText(doc, ds).filter((t) => t === "~~")).toEqual([]);
    expect(ds.some((d) => d.cls === "cm-strike")).toBe(false);
  });
});

describe("task lists", () => {
  const boxes = (doc: string, ds: D[]) => ds.filter((d) => d.checked !== undefined).map((d) => [doc.slice(d.from, d.to), d.checked]);
  test.each([
    ["- [ ] a", false],
    ["- [x] a", true],
    ["- [X] a", true],
    ["* [ ] a", false],
    ["+ [x] a", true],
    ["1. [ ] a", false],
    ["2) [x] a", true],
    ["> - [ ] a", false],
  ])("%s: marker drawn as a checkbox off the cursor line", (src, checked) => {
    const doc = `x\n\n${src}\n`;
    const ds = decos(doc, cursor(0));
    expect(boxes(doc, ds)).toEqual([[src.match(/\[.\]/)![0], checked]]);
    expect(hiddenText(doc, ds).filter((t) => t !== ">")).toEqual([src.match(/\[.\]/)![0]]);
  });
  test("cursor line shows the raw marker (no checkbox)", () => {
    const doc = "x\n\n- [ ] a\n- [x] b\n";
    const ds = decos(doc, cursor(doc.indexOf("a\n")));
    expect(boxes(doc, ds)).toEqual([["[x]", true]]);
  });
  test("a revealed range shows the raw marker", () => {
    const doc = "x\n\n- [ ] a\n";
    expect(decosOf(stateOf(doc, cursor(0), revealedOf(doc.indexOf("a"))))).toEqual([]);
  });
  test("nested lists: each task gets its own checkbox", () => {
    const doc = "x\n\n- [ ] a\n  - [x] b\n    1. [ ] c\n";
    expect(boxes(doc, decos(doc, cursor(0)))).toEqual([["[ ]", false], ["[x]", true], ["[ ]", false]]);
  });
  test.each([
    ["not at item start", "- a [ ] b"],
    ["a link", "- [x](u)"],
    ["a reference", "- [x][r]\n\n[r]: u"],
    ["no text after", "- [ ]"],
    ["no list", "[ ] a"],
    ["no space inside", "- [] a"],
    ["other letter", "- [y] a"],
    ["inline code", "- `[ ]` a"],
    ["escaped", "- \\[ ] a"],
  ])("never hides real text: %s", (_, src) => {
    const doc = `x\n\n${src}\n`;
    const ds = decos(doc, cursor(0));
    expect(boxes(doc, ds)).toEqual([]);
    expect(hiddenText(doc, ds).filter((t) => t.includes("[ ]") || t.includes("[x]"))).toEqual([]);
  });
  test.each(["```\n- [ ] a\n```", "~~~\n- [x] a\n~~~"])("never a checkbox in a code block: %j", (src) => {
    const doc = `x\n\n${src}\n`;
    expect(boxes(doc, decos(doc, cursor(0)))).toEqual([]);
  });
  test("a checkbox is never clipped by a visible range", () => {
    const doc = "x\n\n- [ ] a\n";
    const at = doc.indexOf("[");
    expect(boxes(doc, decos(doc, cursor(0), [{ from: at + 1, to: doc.length }]))).toEqual([]);
    expect(boxes(doc, decos(doc, cursor(0), [{ from: at, to: at + 3 }]))).toEqual([["[ ]", false]]);
  });
});

const revealedOf = (pos: number) => revealedRanges.of({ from: pos, to: pos });

describe("checkbox widget", () => {
  afterEach(() => vi.unstubAllGlobals());
  const widgets = (s: EditorState) => decosOf(s).flatMap((d) => (d.widget ? [d.widget] : []));
  const doc = "x\n\n- [ ] a\n- [x] b\n- [X] c\n";
  test("toDOM: an unfocusable checkbox showing the source state ([ ] / [x] / [X])", () => {
    vi.stubGlobal("document", { createElement: (tagName: string) => ({ tagName }) });
    expect(widgets(stateOf(doc, cursor(0))).map((w) => w.toDOM({} as never))).toEqual(
      [false, true, true].map((checked) => ({ tagName: "input", type: "checkbox", className: "cm-task", checked, tabIndex: -1 })),
    );
  });
  test("a toggled marker redraws: unchecked and checked widgets are unequal both ways (eq)", () => {
    const text = "x\n\n- [ ] a\n";
    const before = stateOf(text, cursor(0));
    const after = before.update(taskToggle(before, text.indexOf("[ ]"))!).state;
    ensureSyntaxTree(after, after.doc.length, 5000);
    const widgetOf = (s: EditorState) => {
      const ws = widgets(s);
      expect(ws).toHaveLength(1);
      return ws[0];
    };
    const unchecked = widgetOf(before), checked = widgetOf(after);
    expect(unchecked.eq(checked)).toBe(false);
    expect(checked.eq(unchecked)).toBe(false);
    expect(unchecked.eq(widgetOf(before))).toBe(true);
  });
  test("forwards its events to the editor (ignoreEvent false), so taskClick sees them", () => {
    const ws = widgets(stateOf(doc, cursor(0)));
    expect(ws).toHaveLength(3);
    for (const w of ws) for (const type of ["mousedown", "click"]) expect(w.ignoreEvent({ type } as Event)).toBe(false);
  });
});

describe("task toggle", () => {
  const TEXT = "intro\n\n- [ ] a\n- [x] b\n- [X] c\n";
  const marker = (text: string, letter: string) => text.lastIndexOf("[", text.indexOf(` ${letter}\n`));
  function setup(text = TEXT) {
    let state = createEditorState(text, "rendered", undefined);
    state = state.update({ selection: { anchor: 2 } }).state;
    ensureSyntaxTree(state, state.doc.length, 5000);
    const dispatched: TransactionSpec[] = [];
    const view = {
      get state() { return state; },
      dispatch: (spec: TransactionSpec) => { dispatched.push(spec); state = state.update(spec).state; },
      posAtDOM: () => 0,
      set: (s: EditorState) => void (state = s),
    };
    const run = (cmd: typeof undo) => cmd({ state, dispatch: (tr) => void (state = tr.state) });
    return { view, dispatched, run, text: () => state.doc.toString() };
  }

  test.each([
    ["a", "[ ] a", "[x] a"],
    ["b", "[x] b", "[ ] b"],
    ["c", "[X] c", "[ ] c"],
  ])("toggles %s: only the marker letter changes", (letter, from, to) => {
    const t = setup();
    t.view.dispatch(taskToggle(t.view.state, marker(TEXT, letter))!);
    expect(t.text()).toBe(TEXT.replace(from, to));
    expect(t.view.state.selection.main.head).toBe(2);
  });
  test("one transaction, user event input.toggle, one undo step; undo/redo", () => {
    const t = setup();
    const depth = undoDepth(t.view.state);
    t.view.dispatch(taskToggle(t.view.state, marker(TEXT, "a"))!);
    t.view.dispatch(taskToggle(t.view.state, marker(TEXT, "a"))!); // quick second click: its own step
    expect(t.dispatched).toHaveLength(2);
    expect(t.dispatched[0].userEvent).toBe("input.toggle");
    expect(undoDepth(t.view.state)).toBe(depth + 2);
    t.run(undo);
    expect(t.text()).toBe(TEXT.replace("[ ] a", "[x] a"));
    t.run(undo);
    expect(t.text()).toBe(TEXT);
    expect(t.view.state.selection.main.head).toBe(2);
    t.run(redo);
    expect(t.text()).toBe(TEXT.replace("[ ] a", "[x] a"));
  });
  test.each([
    ["forward", 1, 4],
    ["reversed", 4, 1],
  ])("a %s selection on another line is kept as is", (_, anchor, head) => {
    const t = setup();
    t.view.set(t.view.state.update({ selection: EditorSelection.single(anchor, head) }).state);
    const sel = t.view.state.selection;
    t.view.dispatch(taskToggle(t.view.state, marker(TEXT, "a"))!);
    expect(t.text()).toBe(TEXT.replace("[ ] a", "[x] a"));
    expect(t.view.state.selection.eq(sel)).toBe(true);
  });
  test("typing right after a toggle is a separate undo step (the toggle is isolated)", () => {
    const t = setup();
    const pos = marker(TEXT, "a");
    t.view.dispatch(taskToggle(t.view.state, pos)!);
    t.view.dispatch({ changes: { from: pos + 2, insert: "y" }, userEvent: "input.type" });
    t.run(undo);
    expect(t.text()).toBe(TEXT.replace("[ ] a", "[x] a"));
  });
  test("not a task marker: null, nothing changes", () => {
    const text = "- a [ ] b\n- [x](u)\n- [ ] c\n";
    const t = setup(text);
    expect(taskToggle(t.view.state, text.indexOf("[ ] b"))).toBeNull();
    expect(taskToggle(t.view.state, text.indexOf("[x](u)"))).toBeNull();
    expect(taskToggle(t.view.state, text.indexOf("[ ] c") + 1)).toBeNull();
    expect(taskToggle(t.view.state, text.indexOf(" c"))).toBeNull();
    expect(taskToggle(t.view.state, text.indexOf("[ ] c"))).not.toBeNull();
  });
  test("a dim over the task line keeps its span (normal mapping, same length)", () => {
    const t = setup();
    const from = TEXT.indexOf("- [ ] a"), to = from + "- [ ] a".length;
    t.view.set(t.view.state.update({ selection: { anchor: from, head: to } }).state);
    expect(toggleDim(t.view as never, () => {})).toBe(true);
    t.view.set(t.view.state.update({ selection: { anchor: 2 } }).state);
    t.view.dispatch(taskToggle(t.view.state, marker(TEXT, "a"))!);
    expect(dimRanges(t.view.state)).toEqual([{ from, to }]);
    expect(t.text().slice(from, to)).toBe("- [x] a");
  });
  test("frozen editor: no toggle", () => {
    const t = setup();
    t.view.set(t.view.state.update({ effects: setEditableEffect(false) }).state);
    expect(taskToggle(t.view.state, marker(TEXT, "a"))).toBeNull();
  });
  test("CRLF-loaded document: toggles in place, saved with its CRLF", () => {
    const { text, format } = decode("- [ ] a\r\n- [x] b\r\n");
    const t = setup(text);
    t.view.dispatch(taskToggle(t.view.state, 2)!);
    t.view.dispatch(taskToggle(t.view.state, text.indexOf("[x]"))!);
    expect(encode(t.text(), format)).toBe("- [x] a\r\n- [ ] b\r\n");
  });

  describe("taskClick", () => {
    const event = (type: string, box: boolean) => {
      const target = { closest: (sel: string) => (box && sel === ".cm-task" ? target : null) };
      return { type, target, preventDefault: vi.fn() } as unknown as MouseEvent & { preventDefault: ReturnType<typeof vi.fn> };
    };
    test("mousedown on a checkbox: handled (no selection move, no focus), no change", () => {
      const t = setup();
      t.view.posAtDOM = () => marker(TEXT, "a");
      const e = event("mousedown", true);
      expect(taskClick(e, t.view)).toBe(true);
      expect(e.preventDefault).toHaveBeenCalled();
      expect(t.dispatched).toEqual([]);
    });
    test("click on a checkbox toggles the marker at its position; native toggle prevented", () => {
      const t = setup();
      t.view.posAtDOM = () => marker(TEXT, "b");
      const e = event("click", true);
      expect(taskClick(e, t.view)).toBe(true);
      expect(e.preventDefault).toHaveBeenCalled();
      expect(t.dispatched).toHaveLength(1);
      expect(t.text()).toBe(TEXT.replace("[x] b", "[ ] b"));
      expect(t.view.state.selection.main.head).toBe(2);
    });
    test("click on a frozen editor's checkbox: handled, nothing dispatched, native toggle prevented", () => {
      const t = setup();
      t.view.set(t.view.state.update({ effects: setEditableEffect(false) }).state);
      t.view.posAtDOM = () => marker(TEXT, "a");
      const e = event("click", true);
      expect(taskClick(e, t.view)).toBe(true);
      expect(e.preventDefault).toHaveBeenCalled();
      expect(t.dispatched).toEqual([]);
    });
    test("the plugin registers the checkbox handlers (CodeMirror routes widget events to them)", () => {
      // `domEventHandlers` is CodeMirror's internal field for a plugin's `eventHandlers`.
      expect((livePreview as unknown as { domEventHandlers: unknown }).domEventHandlers).toBe(taskHandlers);
    });
    test.each([
      ["mousedown", TEXT],
      ["click", TEXT.replace("[ ] a", "[x] a")],
    ])("registered %s handler routes to taskClick", (type, after) => {
      const t = setup();
      t.view.posAtDOM = () => marker(TEXT, "a");
      const e = event(type, true);
      expect(taskHandlers[type as "click" | "mousedown"](e, t.view as never)).toBe(true);
      expect(e.preventDefault).toHaveBeenCalled();
      expect(t.text()).toBe(after);
    });
    test.each(["mousedown", "click"])("%s elsewhere: not handled", (type) => {
      const t = setup();
      const e = event(type, false);
      expect(taskClick(e, t.view)).toBe(false);
      expect(e.preventDefault).not.toHaveBeenCalled();
    });
  });
});

describe("selection", () => {
  test("multi-line selection reveals markers on every selected line", () => {
    const doc = "# A\n\n**b**\n";
    expect(hiddenText(doc, decos(doc, EditorSelection.single(0, doc.length)))).toEqual([]);
  });
  test("lines outside a partial multi-line selection stay rendered", () => {
    const doc = "# A\n**b**\n*c*\n# D\n";
    const sel = EditorSelection.single(doc.indexOf("b"), doc.indexOf("c"));
    expect(hiddenText(doc, decos(doc, sel))).toEqual(["# ", "# "]);
  });
  test("multiple cursors: each cursor line is active", () => {
    const doc = "# A\n# B\n# C\n";
    const sel = EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(doc.indexOf("C"))]);
    expect(hiddenText(doc, decos(doc, sel))).toEqual(["# "]);
  });
  test("selection ending at a line start activates that line (lineAt semantics)", () => {
    const doc = "# A\n# B\n# C\n";
    const sel = EditorSelection.single(1, doc.indexOf("# B"));
    expect(hiddenText(doc, decos(doc, sel))).toEqual(["# "]);
  });
});

describe("blocks", () => {
  test("fenced code lines get cm-codeblock", () => {
    const doc = "x\n\n```\nlet a\n```\n";
    expect(decos(doc, cursor(0)).filter((d) => d.cls === "cm-codeblock")).toHaveLength(3);
  });
  describe("fence info string (#20)", () => {
    test.each([
      ["```js\nlet a\n```", ["```js", "```"], 3],
      ["```js title=\"a b\"\nlet a\n```", ['```js title="a b"', "```"], 3],
      ["~~~ py\nz\n~~~", ["~~~ py", "~~~"], 3],
      ["````md\n```\n````", ["````md", "````"], 3],
      ["```\nlet a\n```", ["```", "```"], 3],
      ["> ```js\n> a\n> ```", ["```js", "```"], 3],
      ["- a\n\n  ```js\n  b\n  ```", ["```js", "```"], 3], // the list item's own lines are no code
    ])("%j: fence and info hidden as one range off the cursor line", (src, hidden, codeLines) => {
      const doc = `x\n\n${src}\n`;
      const ds = decos(doc, cursor(0));
      expect(hiddenText(doc, ds)).toEqual(hidden);
      expect(ds.filter((d) => d.cls === "cm-codeblock")).toHaveLength(codeLines);
    });
    test("shown on the cursor line (and in a revealed range); the other fence stays hidden", () => {
      const doc = "x\n\n```js\nlet a\n```\n";
      expect(hiddenText(doc, decos(doc, cursor(doc.indexOf("js"))))).toEqual(["```"]);
      expect(hiddenText(doc, decosOf(stateOf(doc, cursor(0), revealedOf(doc.indexOf("js")))))).toEqual(["```"]);
    });
    test("clipped to a visible range that cuts the info string", () => {
      const doc = "x\n\n```javascript\nlet a\n```\n";
      const at = doc.indexOf("script");
      expect(hiddenText(doc, decos(doc, cursor(0), [{ from: at, to: doc.length }]))).toEqual(["script", "```"]);
      expect(hiddenText(doc, decos(doc, cursor(0), [{ from: 0, to: doc.indexOf("java") + 2 }]))).toEqual(["```ja"]);
    });
    test.each([
      ["code text after an info-less fence", "```\njs\n```", ["```", "```"]],
      ["inline code with a word after", "a `` `js` `` b", ["``", "``"]],
      ["unclosed fence", "```js\nlet a", ["```js"]],
      ["indented code", "    ```js\n    a", []],
    ])("never hides real text: %s", (_, src, hidden) => {
      const doc = `x\n\n${src}\n`;
      expect(hiddenText(doc, decos(doc, cursor(0)))).toEqual(hidden);
    });
  });
  test("blockquote line gets cm-quote", () => {
    const doc = "x\n\n> quoted\n";
    expect(decos(doc, cursor(0)).some((d) => d.cls === "cm-quote")).toBe(true);
  });
});

describe("ranges", () => {
  const doc = "**aaaa bbbb cccc**\n";
  test("marks are clipped to the visible range", () => {
    const ds = decos(doc, cursor(doc.length), [{ from: 7, to: 11 }]);
    for (const d of ds.filter((d) => !d.hidden)) {
      expect(d.from).toBeGreaterThanOrEqual(7);
      expect(d.to).toBeLessThanOrEqual(11);
    }
    expect(ds.some((d) => d.cls === "cm-strong")).toBe(true);
  });
  test("each decoration appears once when ranges both intersect one multi-line node", () => {
    const doc = "x\n\n> aa **b**\n> cc `d`\n> ee *f*\n";
    const ds = decos(doc, cursor(0), [
      { from: 0, to: doc.indexOf("ee") },
      { from: doc.indexOf("cc"), to: doc.length },
    ]);
    const keys = ds.map((d) => `${d.from}:${d.to}:${d.cls}:${d.hidden}`);
    expect(ds.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("performance", () => {
  /** Builds the decorations for `visible` under a select-all, counting the document line lookups,
   *  the document traversal (iterator steps and sliced characters: round 1, R1-02) and the
   *  line-overlap checks against the selection (structural, not wall time: #20). */
  function work(lines: number, visible: { from: number; to: number }) {
    const doc = "**b** line\n".repeat(lines);
    const state = EditorState.create({ doc, selection: EditorSelection.single(0, doc.length), extensions: markdown({ base: markdownLanguage }) });
    ensureSyntaxTree(state, visible.to, 5000); // what the view has parsed: at least the visible part
    const text = state.doc as unknown as Record<string, (...args: unknown[]) => unknown>;
    /** Replaces `text[name]` with a call to it that also hands its result to `seen`. */
    const wrap = <T,>(name: string, seen: (out: T) => void) => {
      const real = text[name].bind(text);
      text[name] = (...args) => {
        const out = real(...args) as T;
        seen(out);
        return out;
      };
    };
    let lookups = 0, traversed = 0;
    wrap("lineAt", () => lookups++);
    for (const name of ["iter", "iterRange", "iterLines"])
      wrap<{ next(skip?: number): unknown }>(name, (it) => {
        const next = it.next.bind(it);
        it.next = (skip) => (traversed++, next(skip));
      });
    for (const name of ["sliceString", "toString"]) wrap<string>(name, (out) => (traversed += out.length));
    const sel = state.selection as unknown as { ranges: readonly unknown[] };
    const ranges = sel.ranges;
    let checks = 0;
    Object.defineProperty(sel, "ranges", { get: () => (checks++, ranges) });
    const ds = decosOf(state, [visible]);
    return { lookups, traversed, checks, decos: ds.length };
  }
  test("select-all on a huge document costs O(visible lines), not O(selected lines)", () => {
    const visible = { from: 0, to: 2199 }; // 200 lines of "**b** line"
    const small = work(1_000, visible);
    const huge = work(200_000, visible);
    // The same visible text, the same work, whatever the document and selection size.
    expect(huge).toEqual(small);
    expect(huge.decos).toBe(200); // cm-strong per line; every line is selected, so no marker is hidden
    // Bounded by the visible lines: one lookup and one selection check per marker (two per line).
    expect(huge.lookups).toBeLessThanOrEqual(200 * 2);
    expect(huge.checks).toBeLessThanOrEqual(200 * 2);
    expect(huge.traversed).toBeLessThanOrEqual(visible.to); // at most the visible text, once
  });
});

describe("tables (#18): styled source", () => {
  const TABLE = "x\n\n| Name | Qty |\n|:-----|----:|\n| pear | 3   |\n| fig  | 12  |\n\nend\n";
  const lineAt = (doc: string, text: string) => doc.indexOf(text);

  test("header, delimiter row and body rows get line classes; pipes are marked", () => {
    const ds = decos(TABLE, cursor(0));
    const lineCls = (text: string) => ds.filter((d) => d.from === lineAt(TABLE, text) && d.from === d.to).map((d) => d.cls);
    expect(lineCls("| Name")).toEqual(["cm-table cm-table-header"]);
    expect(lineCls("|:----")).toEqual(["cm-table cm-table-delim"]);
    expect(lineCls("| pear")).toEqual(["cm-table"]);
    expect(lineCls("| fig")).toEqual(["cm-table"]);
    const pipes = ds.filter((d) => d.cls === "cm-table-pipe");
    expect(pipes.map((d) => TABLE.slice(d.from, d.to))).toEqual(Array(9).fill("|"));
    expect(ds.some((d) => d.from === lineAt(TABLE, "x") && d.cls?.startsWith("cm-table"))).toBe(false);
  });

  test("never hides real text: no table character is hidden or replaced, on or off the cursor line", () => {
    for (const sel of [0, TABLE.indexOf("pear"), TABLE.indexOf(":-")]) {
      const ds = decos(TABLE, cursor(sel));
      expect(ds.filter((d) => d.hidden || d.widget)).toEqual([]);
    }
  });

  test("cell text stays the document text: inline markers in a cell follow the usual rule only", () => {
    const doc = "a\n\n| **b** | c |\n|---|---|\n| d | e |\n";
    const off = hiddenText(doc, decos(doc, cursor(0)));
    expect(off).toEqual(["**", "**"]);
    expect(hiddenText(doc, decos(doc, cursor(doc.indexOf("b"))))).toEqual([]);
  });

});
