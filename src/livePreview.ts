import type { EditorState, Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

const ALWAYS_HIDE = new Set(["HeaderMark", "EmphasisMark", "CodeMark"]);
const MARK: Record<string, Decoration> = {
  StrongEmphasis: Decoration.mark({ class: "cm-strong" }),
  Emphasis: Decoration.mark({ class: "cm-em" }),
  InlineCode: Decoration.mark({ class: "cm-icode" }),
  Link: Decoration.mark({ class: "cm-link" }),
};
const HEADING = [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-h${n}` }));
const CODEBLOCK = Decoration.line({ class: "cm-codeblock" });
const QUOTE = Decoration.line({ class: "cm-quote" });
const HIDDEN = Decoration.replace({ hiddenMarker: true });
const PRIO = { heading: 3, code: 2, quote: 1 } as const;

/** A line is active (markers shown) if any selection range touches it, incl. an empty cursor range.
 *  Checked per visible line, so cost is independent of how many lines the selection spans. */
function isActive(state: EditorState, line: { from: number; to: number }): boolean {
  for (const r of state.selection.ranges) if (r.from <= line.to && r.to >= line.from) return true;
  return false;
}

export function buildDecorations(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): DecorationSet {
  const tree = syntaxTree(state);
  const inline: Range<Decoration>[] = [];
  const seen = new Set<string>();
  const lineDecos = new Map<number, { deco: Decoration; prio: number }>();

  const setLine = (pos: number, deco: Decoration, prio: number) => {
    const from = state.doc.lineAt(pos).from;
    const cur = lineDecos.get(from);
    if (!cur || cur.prio < prio) lineDecos.set(from, { deco, prio });
  };
  const eachLine = (a: number, b: number, fn: (lineFrom: number) => void) => {
    for (let pos = a; pos <= b; ) {
      const line = state.doc.lineAt(pos);
      fn(line.from);
      pos = line.to + 1;
    }
  };
  const add = (deco: Decoration, a: number, b: number, key: string) => {
    if (b <= a || seen.has(key + a + ":" + b)) return;
    seen.add(key + a + ":" + b);
    inline.push(deco.range(a, b));
  };
  /** Hide [a, b) clipped to [from, to], one piece per document line, skipping active lines. */
  const hide = (a: number, b: number, from: number, to: number) => {
    for (let pos = a; pos < b; ) {
      const line = state.doc.lineAt(pos);
      if (!isActive(state, line)) add(HIDDEN, Math.max(pos, from), Math.min(b, line.to, to), "hide");
      pos = line.to + 1;
    }
  };

  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const h = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
        if (h) setLine(node.from, HEADING[Number(h[1]) - 1], PRIO.heading);
        else if (name === "FencedCode")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, CODEBLOCK, PRIO.code));
        else if (name === "Blockquote")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, QUOTE, PRIO.quote));

        const mark = MARK[name];
        if (mark) add(mark, Math.max(node.from, from), Math.min(node.to, to), name);

        if (ALWAYS_HIDE.has(name)) {
          let end = node.to;
          if (name === "HeaderMark" && state.sliceDoc(end, end + 1) === " ") end++;
          hide(node.from, end, from, to);
        } else if (name === "Link" || name === "Image") {
          // Only inline links with a non-empty label hide syntax. Images, reference links and
          // bracketed text the parser calls Link (`arr[0]`, `[note]`, `foo[^1]`) stay fully visible.
          const marks = node.node.getChildren("LinkMark");
          if (name === "Link" && marks.length >= 2 && node.node.getChild("URL") && marks[0].to < marks[1].from) {
            hide(marks[0].from, marks[0].to, from, to); // "[" or "!["
            hide(marks[1].from, node.to, from, to); // "](url "title")" / "][ref]"
          }
          // Descend so emphasis/code inside the label is styled; URL/LinkTitle/LinkMark get no decorations.
        }
      },
    });
  }

  const out = inline;
  for (const [lineFrom, { deco }] of lineDecos) out.push(deco.range(lineFrom));
  return Decoration.set(out, true);
}

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view.state, view.visibleRanges);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = buildDecorations(u.state, u.view.visibleRanges);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
