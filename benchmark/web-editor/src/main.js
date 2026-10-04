// Benchmark editor: CodeMirror 6 + minimal Obsidian-style live preview.
// Shared verbatim by a-tauri, b-appkit-webview and d-electron.
import { EditorState, Compartment, RangeSetBuilder } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { shell } from "./shell.js";

const now = () => performance.timeOrigin + performance.now();

// ---- logging (buffered; flushed off the hot path) ----
let buf = [];
const log = (o) => buf.push(JSON.stringify(o));
const flush = () => { if (buf.length) { shell.log(buf.join("\n")); buf = []; } };
setInterval(flush, 500);

// ---- live preview ----
const HIDE = new Set(["HeaderMark", "EmphasisMark", "CodeMark", "LinkMark", "URL"]);
const MARK = {
  StrongEmphasis: Decoration.mark({ class: "cm-strong" }),
  Emphasis: Decoration.mark({ class: "cm-em" }),
  InlineCode: Decoration.mark({ class: "cm-icode" }),
  Link: Decoration.mark({ class: "cm-link" }),
};
const HEAD = [1, 2, 3, 4, 5, 6].map((n) => Decoration.line({ class: `cm-h${n}` }));
const CODEBLOCK = Decoration.line({ class: "cm-codeblock" });
const QUOTE = Decoration.line({ class: "cm-quote" });
const hidden = Decoration.replace({});

function build(view) {
  const { state } = view;
  const activeLines = new Set();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number, b = state.doc.lineAt(r.to).number;
    for (let l = a; l <= b; l++) activeLines.add(l);
  }
  const decos = [];
  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from, to,
      enter(node) {
        const name = node.name;
        const m = /^ATXHeading(\d)$/.exec(name);
        if (m) { decos.push(HEAD[+m[1] - 1].range(state.doc.lineAt(node.from).from)); return; }
        if (name === "FencedCode") {
          for (let p = node.from; p <= node.to;) {
            const line = state.doc.lineAt(p);
            if (line.from >= from && line.from <= to) decos.push(CODEBLOCK.range(line.from));
            p = line.to + 1;
          }
          return false;
        }
        if (name === "Blockquote") { decos.push(QUOTE.range(state.doc.lineAt(node.from).from)); return; }
        if (MARK[name]) decos.push(MARK[name].range(node.from, node.to));
        if (HIDE.has(name) && !activeLines.has(state.doc.lineAt(node.from).number)) {
          let end = node.to;
          if (name === "HeaderMark" && state.doc.sliceString(end, end + 1) === " ") end++;
          if (end > node.from) decos.push(hidden.range(node.from, end));
        }
      },
    });
  }
  decos.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  const b = new RangeSetBuilder();
  for (const d of decos) b.add(d.from, d.to, d.value);
  return b.finish();
}

const livePreview = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = build(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged || u.selectionSet ||
        syntaxTree(u.state) !== syntaxTree(u.startState)) this.decorations = build(u.view);
  }
}, { decorations: (v) => v.decorations });

const mode = new Compartment();

// ---- paint timing: rAF fires before paint; a message posted from it runs after the frame renders ----
const chan = new MessageChannel();
let pendingPaint = false;
chan.port1.onmessage = () => { pendingPaint = false; log({ ev: "paint", t: now() }); };
const paintProbe = EditorView.updateListener.of((u) => {
  if (u.docChanged && !pendingPaint) {
    pendingPaint = true;
    requestAnimationFrame(() => chan.port2.postMessage(0));
  }
});

async function main() {
  const cfg = await shell.init(); // { doc, autotype, scroll }
  const view = new EditorView({
    parent: document.getElementById("editor"),
    state: EditorState.create({
      doc: cfg.doc,
      extensions: [
        history(),
        keymap.of([
          { key: "Mod-/", run: (v) => { v.dispatch({ effects: mode.reconfigure(mode.get(v.state).length ? [] : [livePreview]) }); return true; } },
          ...defaultKeymap, ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage }),
        mode.of([livePreview]),
        paintProbe,
      ],
    }),
  });

  // cursor at end of the line in the middle of the doc
  const mid = view.state.doc.lineAt(Math.floor(view.state.doc.length / 2));
  view.dispatch({ selection: { anchor: mid.to }, effects: EditorView.scrollIntoView(mid.to, { y: "center" }) });
  view.focus();

  requestAnimationFrame(() => setTimeout(() => { log({ ev: "ready", t: now() }); flush(); }, 0));

  await new Promise((r) => setTimeout(r, 1000));
  if (cfg.autotype > 0) await autotype(view, cfg.autotype);
  if (cfg.scroll) await scrollTest(view);
  log({ ev: "done", t: now() });
  flush();
}

const CHARS = "the quick brown fox jumps over the lazy dog ";
async function autotype(view, n) {
  for (let i = 0; i < n; i++) {
    const pos = view.state.selection.main.head;
    log({ ev: "key", t: now() });
    view.dispatch({ changes: { from: pos, insert: CHARS[i % CHARS.length] }, selection: { anchor: pos + 1 }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function scrollTest(view) {
  const el = view.scrollDOM;
  el.scrollTop = 0;
  await new Promise((r) => setTimeout(r, 300));
  const end = performance.now() + 5000;
  let last = performance.now();
  await new Promise((resolve) => {
    const step = (ts) => {
      log({ ev: "frame", dt: ts - last });
      last = ts;
      el.scrollTop += 60;
      if (ts < end) requestAnimationFrame(step); else resolve();
    };
    requestAnimationFrame(step);
  });
}

main().catch((e) => { log({ ev: "error", msg: String(e && e.stack || e) }); flush(); });
