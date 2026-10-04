// Dump live-preview specs for spec/fixtures/*.md → *.golden.json (the native app's reference),
// whole document, unfiltered, in canonical order. `--check` fails if committed goldens are stale.
import { EditorState } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { previewSpecs } from "../src/preview.js";

const dir = new URL("../../spec/fixtures/", import.meta.url);
const check = process.argv.includes("--check");
const TYPE_ORDER = { line: 0, mark: 1, hide: 2 };
let stale = 0;

for (const name of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
  const doc = readFileSync(new URL(name, dir), "utf8");
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage })] });
  const specs = previewSpecs(state, 0, doc.length, ensureSyntaxTree(state, doc.length, 10_000))
    .sort((a, b) => a.from - b.from || TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || (a.to ?? 0) - (b.to ?? 0) || (a.cls ?? "").localeCompare(b.cls ?? ""));
  const out = `{"doc": ${JSON.stringify(name)}, "specs": [\n${specs.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`;
  const file = new URL(name.replace(/\.md$/, ".golden.json"), dir);
  if (check) {
    let old = ""; try { old = readFileSync(file, "utf8"); } catch {}
    if (old !== out) { console.error(`stale: ${file.pathname}`); stale++; }
  } else writeFileSync(file, out);
}
if (stale) process.exit(1);
