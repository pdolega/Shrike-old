// Live-preview rules as a pure function of editor state. main.js turns the specs into CM6
// decorations; tools/golden.mjs dumps them as the reference the native app must reproduce
// (rules: ../../spec/live-preview.md). Positions are UTF-16 offsets.
import { syntaxTree } from "@codemirror/language";

const MARK = { StrongEmphasis: "strong", Emphasis: "em", InlineCode: "icode", Link: "link", Autolink: "link" };
const HIDE = new Set(["EmphasisMark", "CodeMark"]);
const HEADING = { ATXHeading1: "h1", ATXHeading2: "h2", ATXHeading3: "h3", ATXHeading4: "h4", ATXHeading5: "h5", ATXHeading6: "h6" };
const BLOCK = { FencedCode: { cls: "codeblock", inline: false }, Blockquote: { cls: "quote", inline: true } };
const LINKLIKE = new Set(["Link", "Autolink", "Image"]);

// Specs for the range [from, to] (the visible range; constructs overlapping it are included whole):
//   {type: "line", from, cls}   from = line start; at most one per (line, cls)
//   {type: "mark", from, to, cls}
//   {type: "hide", from, to}    never spans a line break. Unfiltered: callers drop the ones on active lines.
export function previewSpecs(state, from, to, tree = syntaxTree(state)) {
  const { doc } = state;
  const specs = [];
  const lined = new Set();
  const line = (pos, cls) => {
    const start = doc.lineAt(pos).from;
    if (!lined.has(start + cls)) { lined.add(start + cls); specs.push({ type: "line", from: start, cls }); }
  };
  const hide = (a, b) => { // split at line breaks: CM6 can't replace them from a plugin, and each line filters on its own
    for (let l = doc.lineAt(a); a < b; l = doc.line(l.number + 1), a = l.from) {
      const end = Math.min(b, l.to);
      if (end > a) specs.push({ type: "hide", from: a, to: end });
      if (l.number === doc.lines) break;
    }
  };

  tree.iterate({
    from, to,
    enter(node) {
      const name = node.name;
      if (HEADING[name]) {
        line(node.from, HEADING[name]);
        // hide everything around the content: "## " before, " ##" after
        const [open, close] = node.node.getChildren("HeaderMark");
        const text = doc.sliceString(node.from, node.to), off = node.from;
        const contentFrom = open.to + /^\s*/.exec(text.slice(open.to - off))[0].length;
        hide(open.from, contentFrom);
        if (close) hide(Math.max(contentFrom, off + text.slice(0, close.from - off).trimEnd().length), node.to);
        return;
      }
      if (BLOCK[name]) {
        const { cls, inline } = BLOCK[name];
        for (let l = doc.lineAt(Math.max(node.from, from)); ; l = doc.line(l.number + 1)) {
          line(l.from, cls);
          if (l.to >= Math.min(node.to, to)) break;
        }
        return inline;
      }
      if (MARK[name]) specs.push({ type: "mark", from: node.from, to: node.to, cls: MARK[name] });
      if (HIDE.has(name)) hide(node.from, node.to);
      else if (name === "Link") {
        // [text](url "title") / [text][ref] → keep only `text`: hide "[" and everything from "]" on
        const close = node.node.getChildren("LinkMark")[1];
        hide(node.from, node.from + 1);
        if (close) hide(close.from, node.to);
      } else if (name === "Autolink") {
        hide(node.from, node.from + 1);
        hide(node.to - 1, node.to);
      } else if (name === "URL" && !LINKLIKE.has(node.node.parent?.name)) {
        specs.push({ type: "mark", from: node.from, to: node.to, cls: "link" }); // bare GFM URL
      }
    },
  });
  return specs;
}

// Active lines = lines touched by any selection range, as [lineFrom, lineTo] position spans.
export function activeSpans(state) {
  return state.selection.ranges.map((r) => [state.doc.lineAt(r.from).from, state.doc.lineAt(r.to).to]);
}

export const isActive = (spans, pos) => spans.some(([a, b]) => pos >= a && pos <= b);
