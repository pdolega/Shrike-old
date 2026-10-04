// Bundle src/ → dist/ (static files the Tauri app serves).
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true }); // dist/ is embedded whole by tauri/
mkdirSync("dist");
await build({
  entryPoints: ["src/main.js"], bundle: true, minify: true,
  format: "esm", target: "safari17", outfile: "dist/main.js",
});
for (const f of ["index.html", "style.css"]) cpSync(`src/${f}`, `dist/${f}`);
