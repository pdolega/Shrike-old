import { describe, expect, test } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { buildDecorations } from "./livePreview";

type D = { from: number; to: number; cls?: string; hidden: boolean };

function stateOf(doc: string, selection: EditorSelection) {
  const state = EditorState.create({
    doc,
    selection,
    extensions: [markdown({ base: markdownLanguage }), EditorState.allowMultipleSelections.of(true)],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}
function decos(doc: string, selection: EditorSelection, ranges?: { from: number; to: number }[]): D[] {
  const state = stateOf(doc, selection);
  const out: D[] = [];
  buildDecorations(state, ranges ?? [{ from: 0, to: state.doc.length }]).between(0, state.doc.length, (from, to, v) => {
    out.push({ from, to, cls: v.spec.class, hidden: !!v.spec.hiddenMarker });
  });
  return out;
}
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
  test("select-all on a huge document costs O(visible lines), not O(selected lines)", () => {
    const doc = "**b** line\n".repeat(2_000_000);
    const state = EditorState.create({ doc, selection: EditorSelection.single(0, doc.length) });
    const visible = [{ from: 0, to: 2000 }];
    buildDecorations(state, visible); // warm up
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) buildDecorations(state, visible);
    expect((performance.now() - t0) / 5).toBeLessThan(10);
  });
});
