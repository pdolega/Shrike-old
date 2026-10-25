import { describe, expect, test } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { Tree } from "@lezer/common";
import { createEditorState, toggleModeEffect, type ViewMode } from "./editor";
import { HUGE_PARAGRAPH, hugeParagraph, sectionLength } from "./hugeParagraph";
import { documentPath, imageField, scan } from "./images";
import { buildDecorations } from "./livePreview";

/** Markup of every inline kind; a section starting with it gets inline nodes at its first char. */
const UNIT = "`code` *em* **strong** ~~del~~ [link](https://x.y/z) ![img](a.png) <b>t</b> x*y [ref] ";
const filler = (n: number) => UNIT.repeat(Math.ceil(n / UNIT.length)).slice(0, n);

/** Every node as name:from-to, in document order: two trees are equal iff these are. */
function nodes(tree: Tree): string[] {
  const out: string[] = [];
  tree.iterate({ enter: (n) => void out.push(`${n.name}:${n.from}-${n.to}`) });
  return out;
}
/** Every node's name, in document order. */
function names(tree: Tree): string[] {
  const out: string[] = [];
  tree.iterate({ enter: (n) => void out.push(n.name) });
  return out;
}
const full = (s: EditorState) => ensureSyntaxTree(s, s.doc.length, 10_000)!;
const MODES: ViewMode[] = ["rendered", "source"];
/** The image list as from-to:src. */
function images(s: EditorState): string[] {
  const out: string[] = [];
  for (let it = s.field(imageField).images.iter(); it.value; it.next()) out.push(`${it.from}-${it.to}:${it.value.src}`);
  return out;
}
/** Block markup Lezer injects into a paragraph; every other child is inline syntax. */
const BLOCK_MARKS = new Set(["QuoteMark", "ListMark"]);
/** The paragraph nodes as [from, to, inline-parsed]: inline-parsed iff some descendant is an
 *  inline node (`Emphasis`, `Link`, …), not just the block markup injected into it. */
function paragraphs(tree: Tree): [number, number, boolean][] {
  const out: [number, number, boolean][] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name !== "Paragraph") return;
      let inline = false;
      n.node.toTree().iterate({ enter: (c) => void (c.name !== "Paragraph" && !BLOCK_MARKS.has(c.name) && (inline = true)) });
      out.push([n.from, n.to, inline]);
    },
  });
  return out;
}
/** The paragraphs of `text` in an editor in `mode`, fully parsed. */
const paras = (text: string, mode: ViewMode = "rendered") => paragraphs(full(createEditorState(text, mode)));

describe("a section over the threshold is not inline-parsed, in both views", () => {
  const huge = filler(HUGE_PARAGRAPH + 1);
  const doc = `small *em* para\n\n${huge}\n\n![pic](p.png) end\n`;
  const hugeFrom = doc.indexOf(huge);

  for (const mode of MODES) {
    test(mode, () => {
      expect(paras(doc, mode)).toEqual([
        [0, 15, true],
        [hugeFrom, hugeFrom + huge.length, false],
        [hugeFrom + huge.length + 2, doc.length - 1, true],
      ]);
    });
  }

  test("…and after switching views", () => {
    let s = createEditorState(doc, "rendered");
    for (let k = 0; k < 2; k++) {
      s = s.update({ effects: toggleModeEffect(s) }).state;
      expect(paragraphs(full(s))[1]).toEqual([hugeFrom, hugeFrom + huge.length, false]);
    }
  });

  test("exactly the threshold is still parsed; one more is not", () => {
    for (const [n, inline] of [[HUGE_PARAGRAPH, true], [HUGE_PARAGRAPH + 1, false]] as const) {
      expect(paras(filler(n), "source"), String(n)).toEqual([[0, n, inline]]);
    }
  });

  test("the cutoff is 32 KiB, whatever the constant says", () => {
    for (const [n, inline] of [[32768, true], [32769, false]] as const) {
      expect(paras("*em* " + "a".repeat(n - 5)), String(n)).toEqual([[0, n, inline]]);
    }
  });

  test("…in UTF-16 code units, trailing blanks included, in both views", () => {
    const astral = "*em* " + "😀".repeat(16382); // 32 769 units, 16 387 code points
    const trailing = "*em* " + "a".repeat(32768 - 5) + " "; // 32 769 units, the last a space
    expect([astral.length, trailing.length]).toEqual([32769, 32769]);
    for (const mode of MODES) {
      expect(paras(astral, mode), mode).toEqual([[0, 32769, false]]);
      expect(paras(astral.slice(0, -2), mode), mode).toEqual([[0, 32767, true]]);
      expect(paras(trailing, mode), mode).toEqual([[0, 32769, false]]);
    }
  });

  test("the length is the section's text: block markers in a quote don't count", () => {
    // 400 lines of 80: 31 999 units of text (newlines included), 32 799 with the "> " prefixes.
    const lines = Array.from({ length: 400 }, () => "*em* " + "a".repeat(74));
    const text = lines.join("\n");
    expect(text.length).toBe(31_999);
    const quoted = lines.map((l) => "> " + l).join("\n");
    expect(paras(text)).toEqual([[0, text.length, true]]);
    expect(paras(quoted)).toEqual([[2, quoted.length, true]]);
    // …nor list indentation, nor a nested quote's markers; real text past the cutoff still does.
    const listed = "- " + lines.join("\n  ");
    expect(paras(listed)).toEqual([[2, listed.length, true]]);
    const nested = lines.map((l) => "> > " + l).join("\n");
    expect(paras(nested)).toEqual([[4, nested.length, true]]);
    const over = [...lines, "*em* " + "a".repeat(800)].map((l) => "> " + l).join("\n");
    expect(paras(over)).toEqual([[2, over.length, false]]);
  });

  test("sectionLength: continuation-line leading blanks don't count, line breaks do", () => {
    expect(sectionLength("ab\n   cd\n\t e", 0)).toBe(7);
    expect(sectionLength("ab\n   cd", 100)).toBe(8); // not over the limit: the raw length
    expect(sectionLength("ab\ncd", 0)).toBe(5); // a continuation line starting with text keeps it
    expect(sectionLength("a\n\n  b", 0)).toBe(4); // every line break is a line start
    expect(sectionLength("😀\n  😀 ", 0)).toBe(6); // UTF-16 code units: a non-BMP character is 2
    expect(sectionLength("a  \n b  ", 0)).toBe(7); // trailing blanks count
  });

  test("block structure stays: a huge task keeps its marker, a huge heading its HeaderMark", () => {
    const task = createEditorState(`- [x] ${filler(HUGE_PARAGRAPH + 10)}\n`, "rendered");
    expect(new Set(names(full(task)))).toEqual(new Set(["Document", "BulletList", "ListItem", "ListMark", "Task", "TaskMarker"]));
    const heading = createEditorState(`# ${filler(HUGE_PARAGRAPH + 10)}\n`, "rendered");
    expect(names(full(heading))).toEqual(["Document", "ATXHeading1", "HeaderMark"]);
  });

  test("the rendered view draws no inline styling and the image list skips the huge paragraph", () => {
    let s = createEditorState(doc, "rendered", undefined, undefined, undefined, "/d/doc.md");
    full(s);
    s = s.update({ selection: { anchor: 0 } }).state; // the full tree arrives with a transaction
    const marks: string[] = [];
    buildDecorations(s, [{ from: 0, to: s.doc.length }]).between(hugeFrom, hugeFrom + huge.length, (from, to, d) => {
      if (from >= hugeFrom && to <= hugeFrom + huge.length) marks.push(String(d.spec.class ?? "replace"));
    });
    expect(marks).toEqual([]);
    const pic = doc.indexOf("![pic](p.png)");
    expect(images(s)).toEqual([`${pic}-${pic + 13}:p.png`]);
  });
});

describe("crossing the threshold while typing", () => {
  test("re-parses to what a fresh parse gives, both ways, in both views", () => {
    for (const mode of MODES) {
      const base = filler(HUGE_PARAGRAPH - 1);
      let s = createEditorState(`intro\n\n${base}\n\nend *x*\n`, mode);
      const at = 7 + base.length;
      full(s);
      const steps: [string, boolean][] = [];
      for (const change of [{ from: at, insert: "ab" }, { from: at, to: at + 2 }, { from: 7, insert: "**" }, { from: 7, to: 9 }, { from: at - 5, insert: "\n\n" }, { from: at - 5, to: at - 3 }]) {
        s = s.update({ changes: change }).state;
        const tree = full(s);
        expect(nodes(tree), `${mode} ${JSON.stringify(change)}`).toEqual(nodes(s.facet(language)!.parser.parse(s.doc.toString())));
        steps.push([JSON.stringify(change), paragraphs(tree)[1][2]]);
      }
      // over, back under, over (two characters at its start), under, split in two (both under), joined.
      expect(steps.map((x) => x[1]), mode).toEqual([false, true, false, true, true, true]);
    }
  });

  test("after any sequence of edits the tree and the image list equal a fresh parse's (small threshold)", () => {
    const LIMIT = 20;
    const parts = ["![a](a.png)", "text ", "words and more words ", "a", "bb ", "lorem ipsum ", "\n", "\n\n", "*em* ", "`c` ", "![b](b.png) ", "](", "!", "[", ")", "> ", "- [ ] ", "# ", "| ![t](t.png) |\n|---|\n", "```\n"];
    let seed = 19;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
    const plainOver = (tree: Tree) => paragraphs(tree).filter(([f, t, inl]) => !inl && t - f > LIMIT).length;
    let compared = 0;
    let crossings = 0;
    for (let round = 0; round < 120; round++) {
      let doc = "";
      for (let i = 1 + rnd(12); i > 0; i--) doc += parts[rnd(parts.length)];
      let s = EditorState.create({ doc, extensions: [documentPath("/d/doc.md"), markdown({ base: markdownLanguage, extensions: hugeParagraph(LIMIT) }), imageField] });
      let before = plainOver(full(s));
      s = s.update({ selection: { anchor: 0 } }).state;
      for (let step = 0; step < 25; step++) {
        const len = s.doc.length;
        const from = rnd(len + 1);
        const to = rnd(3) === 0 ? Math.min(len, from + rnd(30)) : from;
        const insert = rnd(3) === 0 ? "" : parts[rnd(parts.length)];
        s = s.update({ changes: { from, to, insert } }).state;
        if (syntaxTree(s).length < s.doc.length) continue; // compared once the budget allowed a full parse
        compared++;
        const fresh = s.facet(language)!.parser.parse(s.doc.toString());
        expect(nodes(syntaxTree(s)), JSON.stringify({ from, to, insert })).toEqual(nodes(fresh));
        expect(images(s)).toEqual(scan(s, fresh, 0, s.doc.length).map((r) => `${r.from}-${r.to}:${r.value.src}`));
        const now = plainOver(fresh);
        if (now !== before) crossings++;
        before = now;
      }
    }
    expect(compared).toBeGreaterThan(2000);
    expect(crossings).toBeGreaterThan(200); // a paragraph crossed LIMIT (either way) in that many edits
  });
});
