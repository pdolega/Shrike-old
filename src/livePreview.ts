import { Facet, type EditorState, type Range, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";

const ALWAYS_HIDE = new Set(["HeaderMark", "EmphasisMark", "CodeMark", "StrikethroughMark"]);
const MARK: Record<string, Decoration> = {
  StrongEmphasis: Decoration.mark({ class: "cm-strong" }),
  Emphasis: Decoration.mark({ class: "cm-em" }),
  Strikethrough: Decoration.mark({ class: "cm-strike" }),
  InlineCode: Decoration.mark({ class: "cm-icode" }),
  Link: Decoration.mark({ class: "cm-link" }),
};
const HEADING = [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-h${n}` }));
const CODEBLOCK = Decoration.line({ class: "cm-codeblock" });
const QUOTE = Decoration.line({ class: "cm-quote" });
/** Tables (#18) are styled source: line and mark decorations only, every character stays. */
const TABLE_HEADER = Decoration.line({ class: "cm-table cm-table-header" });
const TABLE_DELIM = Decoration.line({ class: "cm-table cm-table-delim" });
const TABLE_ROW = Decoration.line({ class: "cm-table" });
const TABLE_PIPE = Decoration.mark({ class: "cm-table-pipe" });
const HIDDEN = Decoration.replace({ hiddenMarker: true });
const PRIO = { heading: 3, code: 2, table: 2, quote: 1 } as const;

/** A GFM task marker (`[ ]`, `[x]`, `[X]`) drawn as a checkbox off the active line. Mouse events
 *  reach the editor (`taskClick`), which toggles the source instead of the native checkbox. */
class TaskBox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: TaskBox) {
    return other.checked === this.checked;
  }
  toDOM() {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task";
    box.checked = this.checked;
    box.tabIndex = -1;
    return box;
  }
  ignoreEvent() {
    return false;
  }
}
const TASK = [false, true].map((checked) => Decoration.replace({ widget: new TaskBox(checked), hiddenMarker: true }));

/** Ranges whose lines show their Markdown syntax as if the cursor were on them: an AI preview
 *  (#14/#15) draws over the real text, and a hidden marker or link destination would hide what
 *  it changes. */
export const revealedRanges = Facet.define<{ from: number; to: number }>({ compareInput: (a, b) => a.from === b.from && a.to === b.to });

/** A line is active (markers shown) if any selection range or revealed range touches it, incl. an
 *  empty cursor range. Checked per visible line, so cost is independent of how many lines the
 *  selection spans. */
export function isActive(state: EditorState, revealed: readonly { from: number; to: number }[], line: { from: number; to: number }): boolean {
  for (const r of state.selection.ranges) if (r.from <= line.to && r.to >= line.from) return true;
  for (const r of revealed) if (r.from <= line.to && r.to >= line.from) return true;
  return false;
}

export function buildDecorations(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
): DecorationSet {
  const tree = syntaxTree(state);
  const revealed = state.facet(revealedRanges);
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
  /** Hide [a, b) (or draw `deco` over it) clipped to [from, to], one piece per document line,
   *  skipping active lines. */
  const hide = (a: number, b: number, from: number, to: number, deco = HIDDEN) => {
    for (let pos = a; pos < b; ) {
      const line = state.doc.lineAt(pos);
      if (!isActive(state, revealed, line)) add(deco, Math.max(pos, from), Math.min(b, line.to, to), "hide");
      pos = line.to + 1;
    }
  };

  for (const { from, to } of ranges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const h = /^(ATX|Setext)Heading(\d)$/.exec(name);
        if (h) {
          const deco = HEADING[Number(h[2]) - 1];
          // A setext heading's text can span lines; each is styled. Its underline line is syntax:
          // no heading class (off the active line it is an empty line, the marker hidden).
          const mark = h[1] === "Setext" ? node.node.getChild("HeaderMark") : null;
          if (!mark) setLine(node.from, deco, PRIO.heading);
          else eachLine(Math.max(node.from, from), Math.min(state.doc.lineAt(mark.from).from - 1, to), (l) => setLine(l, deco, PRIO.heading));
        }
        else if (name === "FencedCode")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, CODEBLOCK, PRIO.code));
        else if (name === "Blockquote")
          eachLine(Math.max(node.from, from), Math.min(node.to, to), (l) => setLine(l, QUOTE, PRIO.quote));
        else if (name === "TableHeader") setLine(node.from, TABLE_HEADER, PRIO.table);
        else if (name === "TableRow") setLine(node.from, TABLE_ROW, PRIO.table);
        else if (name === "TableDelimiter") {
          // A Table's own delimiter child is the `|---|:-:|` row; in a header or row it is a pipe.
          if (node.node.parent?.name === "Table") setLine(node.from, TABLE_DELIM, PRIO.table);
          else add(TABLE_PIPE, Math.max(node.from, from), Math.min(node.to, to), name);
        }

        const mark = MARK[name];
        if (mark) add(mark, Math.max(node.from, from), Math.min(node.to, to), name);

        if (name === "TaskMarker") {
          // A checkbox is never clipped: it would cover part of the marker.
          if (node.from >= from && node.to <= to) hide(node.from, node.to, from, to, TASK[Number(taskChecked(state, node.from))]);
        } else if (ALWAYS_HIDE.has(name) || name === "CodeInfo") {
          let start = node.from, end = node.to;
          if (name === "HeaderMark" && state.sliceDoc(end, end + 1) === " ") end++;
          // An opening fence and its info string (```js) are hidden as one range, from whichever of
          // the two nodes a visible range reaches (the same range twice is added once).
          const next = name === "CodeMark" ? node.node.nextSibling : null;
          if (next?.name === "CodeInfo") end = next.to;
          if (name === "CodeInfo") start = node.node.prevSibling?.from ?? start;
          hide(start, end, from, to);
        } else if (name === "Link" || name === "Image") {
          // Only inline links with a non-empty label hide syntax. Reference links and bracketed
          // text the parser calls Link (`arr[0]`, `[note]`, `foo[^1]`) stay fully visible; images
          // are never hidden here (images.ts replaces a loaded one off the active line).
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

/** The task marker starting at `pos` is `[x]` or `[X]`. */
const taskChecked = (state: EditorState, pos: number) => state.sliceDoc(pos + 1, pos + 2) !== " ";

/** The toggle of the task marker starting at `pos` (`[ ]` ↔ `[x]`, `[X]` → `[ ]`): one isolated undo
 *  step, selection only mapped. Null when `pos` is not a task marker or the editor is read-only. */
export function taskToggle(state: EditorState, pos: number): TransactionSpec | null {
  if (state.readOnly) return null;
  const node = syntaxTree(state).resolveInner(pos, 1);
  if (node.name !== "TaskMarker" || node.from !== pos) return null;
  const insert = taskChecked(state, pos) ? " " : "x";
  return { changes: { from: pos + 1, to: pos + 2, insert }, userEvent: "input.toggle", annotations: isolateHistory.of("full") };
}

type TaskView = { state: EditorState; dispatch(spec: TransactionSpec): void; posAtDOM(node: Node): number };

/** Mouse on a task checkbox: the editor never moves the selection or focus there (mousedown) and
 *  the native checkbox never flips (click); the click toggles the source. */
export function taskClick(e: MouseEvent, view: TaskView): boolean {
  const box = (e.target as Element | null)?.closest?.(".cm-task");
  if (!box) return false;
  e.preventDefault();
  if (e.type === "click") {
    const spec = taskToggle(view.state, view.posAtDOM(box));
    if (spec) view.dispatch(spec);
  }
  return true;
}

/** The rendered view's checkbox handlers (registered on `livePreview`). */
export const taskHandlers = { mousedown: taskClick, click: taskClick };

export const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view.state, view.visibleRanges);
    }
    update(u: ViewUpdate) {
      const revealed = u.state.facet(revealedRanges) !== u.startState.facet(revealedRanges);
      if (u.docChanged || u.viewportChanged || u.selectionSet || revealed || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = buildDecorations(u.state, u.view.visibleRanges);
      }
    }
  },
  { decorations: (v) => v.decorations, eventHandlers: taskHandlers },
);
