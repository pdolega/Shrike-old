// Benchmark editor: CodeMirror 6 + minimal Obsidian-style live preview.
// Editor for the tauri/ benchmark app.
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { previewSpecs, activeSpans, isActive } from "./preview.js";
import { shell } from "./shell.js";

const now = () => performance.timeOrigin + performance.now();

// ---- logging: buffered in memory, written only between measurement phases ----
let buf = [];
const log = (o) => buf.push(JSON.stringify(o));
const flush = async () => { if (buf.length) { const lines = buf.join("\n"); buf = []; await shell.log(lines); } };

// Resolves after the next frame is produced: rAF runs before rendering, a message posted from it
// runs after. A frame proxy, not proof of presentation (the end-to-end measurement covers that).
const afterFrame = () => new Promise((resolve) => requestAnimationFrame(() => {
  const c = new MessageChannel();
  c.port1.onmessage = resolve;
  c.port2.postMessage(0);
}));

// ---- live preview (rules in preview.js) ----
const DECO = {};
const styleDeco = (s) => (DECO[s.type + s.cls] ??= (s.type === "line" ? Decoration.line : Decoration.mark)({ class: `cm-${s.cls}` }));
const hidden = Decoration.replace({});

function build(view) {
  const active = activeSpans(view.state);
  const decos = [];
  for (const s of previewSpecs(view.state, view.visibleRanges[0]?.from ?? 0, view.visibleRanges.at(-1)?.to ?? 0)) {
    if (s.type === "hide") { if (!isActive(active, s.from)) decos.push(hidden.range(s.from, s.to)); }
    else decos.push(s.type === "line" ? styleDeco(s).range(s.from) : styleDeco(s).range(s.from, s.to));
  }
  return Decoration.set(decos, true);
}

const livePreview = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = build(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged || u.selectionSet ||
        syntaxTree(u.state) !== syntaxTree(u.startState)) this.decorations = build(u.view);
  }
}, { decorations: (v) => v.decorations });

const mode = new Compartment();

// ---- paint probe: first frame after a doc change, tagged with the key that caused it.
// Keys typed before that frame are coalesced into it (they have no paint of their own).
let lastKey = -1, probing = false;
const paintProbe = EditorView.updateListener.of((u) => {
  if (u.docChanged && !probing) {
    probing = true;
    const id = lastKey;
    afterFrame().then(() => { probing = false; log({ ev: "paint", id, t: now() }); });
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

  // ready = target viewport parsed, styled (livePreview rebuilds on tree change) and on screen
  while (!syntaxTreeAvailable(view.state, view.viewport.to)) await afterFrame();
  await afterFrame();
  log({ ev: "ready", t: now() });
  await flush();

  await new Promise((r) => setTimeout(r, 1000));
  if (cfg.autotype > 0) { await autotype(view, cfg.autotype); await flush(); }
  if (cfg.scroll) { await scrollTest(view); await flush(); }
  log({ ev: "done", t: now() });
  await flush();
}

const CHARS = "the quick brown fox jumps over the lazy dog ";
async function autotype(view, n) {
  for (let i = 0; i < n; i++) {
    const pos = view.state.selection.main.head;
    lastKey = i;
    log({ ev: "key", id: i, t: now() });
    view.dispatch({ changes: { from: pos, insert: CHARS[i % CHARS.length] }, selection: { anchor: pos + 1 }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 50));
  }
  while (probing) await afterFrame(); // last paint lands before the flush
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

main().catch((e) => { log({ ev: "error", msg: String(e?.stack || e) }); flush(); });
