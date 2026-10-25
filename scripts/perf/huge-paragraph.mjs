// #19 repro: one 1 MB paragraph with inline markup, a scripted edit trace, and the parse cost of
// each edit with plain markdown() ("before") and with the huge-paragraph guard ("after").
// Machine-dependent and informational; not part of `npm test`.
//   node scripts/perf/huge-paragraph.mjs [--size 1000000] [--edits 20] [--before-edits 3] [--write out.md]
// --write saves the document (for the manual keystroke-to-paint check) to a new file and exits.
// Node >= 22.18 or >= 23.6 (imports the TypeScript module directly: unflagged type stripping).
import { writeFileSync } from "node:fs";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { hugeParagraph } from "../../src/hugeParagraph.ts";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : Number(process.argv[i + 1]);
};
const SIZE = arg("size", 1_000_000);
const EDITS = arg("edits", 20);
const BEFORE_EDITS = arg("before-edits", 3);

const UNIT = "Some prose with *emphasis*, **strong**, `code`, a [link](https://example.com/x) and ~~strike~~. ";
const para = UNIT.repeat(Math.ceil(SIZE / UNIT.length)).slice(0, SIZE);
const doc = `# Title\n\nIntro paragraph.\n\n${para}\n\nOutro *paragraph*.\n`;
const start = doc.indexOf(para);
const out = process.argv.indexOf("--write");
if (out >= 0) {
  writeFileSync(process.argv[out + 1], doc, { flag: "wx" }); // never overwrite (or follow a planted link)
  process.exit(0);
}

function run(label, ext, edits) {
  let t = performance.now(); // EditorState.create parses too: the initial time includes it
  let s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, ...ext })] });
  ensureSyntaxTree(s, s.doc.length, 600_000);
  const initial = performance.now() - t;
  let [from, to] = [start, start + SIZE];
  let x = 0; // where the last "x" was typed
  const per = [];
  for (let i = 0; i < edits; i++) {
    t = performance.now();
    // The trace, on the huge paragraph [from, to): type "x" at its middle, backspace that "x",
    // type "*" at its end, type "a" at its start.
    let change;
    switch (i % 4) {
      case 0:
        x = from + ((to - from) >> 1);
        change = { from: x, insert: "x" };
        break;
      case 1:
        if (s.sliceDoc(x, x + 1) !== "x") throw new Error("backspace misses the typed x");
        change = { from: x, to: x + 1 };
        break;
      case 2:
        change = { from: to, insert: "*" };
        break;
      default:
        change = { from, insert: "a" };
    }
    const tr = s.update({ changes: change });
    s = tr.state;
    ensureSyntaxTree(s, s.doc.length, 600_000); // a full incremental re-parse after the edit
    per.push(performance.now() - t);
    // The paragraph's span follows the edit: text typed at either edge joins it.
    [from, to] = [tr.changes.mapPos(from, -1), tr.changes.mapPos(to, 1)];
  }
  if (s.sliceDoc(from - 2, from) !== "\n\n" || s.sliceDoc(to, to + 2) !== "\n\n") throw new Error("trace lost the paragraph");
  per.sort((a, b) => a - b);
  const f = (x) => x.toFixed(1).padStart(8);
  const m = per.length >> 1;
  const median = per.length % 2 ? per[m] : (per[m - 1] + per[m]) / 2;
  const edited = per.length ? `median ${f(median)} ms, max ${f(per[per.length - 1])} ms` : "none";
  console.log(`${label.padEnd(7)} initial ${f(initial)} ms | per edit (n=${edits}) ${edited}`);
}

console.log(`paragraph ${SIZE} chars, doc ${doc.length} chars, node ${process.version}`);
run("before", {}, BEFORE_EDITS);
run("after", { extensions: hugeParagraph() }, EDITS);
