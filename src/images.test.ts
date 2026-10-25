import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { EditorState, StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import { createEditorState, getMode, toggleModeEffect } from "./editor";
import { revealedRanges } from "./livePreview";
import {
  ImageCache,
  MAX_LOADS,
  allowFolder,
  buildImageDecorations,
  classify,
  getDocumentPath,
  imageCache,
  imageField,
  imagePreview,
  imageStatus,
  loadVisible,
  parseFrame,
  resetLoads,
  resolveSource,
  retryImages,
  scan,
  setDocumentPath,
  setImageHost,
  type ImageFile,
  type ImageHost,
  type ImageStatus,
} from "./images";

const DOC_PATH = "/d/notes/doc.md";

function stateOf(doc: string, { path = DOC_PATH as string | null, sel = 0 } = {}) {
  return createEditorState(doc, "rendered", undefined, undefined, undefined, path).update({ selection: { anchor: sel } }).state;
}
type Img = { from: number; to: number; src: string; alt: string };
function images(state: EditorState): Img[] {
  const out: Img[] = [];
  for (let it = state.field(imageField).images.iter(); it.value; it.next()) out.push({ from: it.from, to: it.to, src: it.value.src, alt: it.value.alt });
  return out;
}
const withStatus = (s: EditorState, src: string, status: ImageStatus) =>
  s.update({ effects: imageStatus.of({ epoch: s.field(imageField).epoch, path: getDocumentPath(s)!, src, status }) }).state;
const loaded = (s: EditorState, src: string, url = "blob:x") => withStatus(s, src, { ok: true, url });

type D = { from: number; to: number; replace: boolean; url?: string; code?: string };
function decos(state: EditorState): D[] {
  const out: D[] = [];
  buildImageDecorations(state).between(0, state.doc.length, (from, to, v) => {
    const w = v.spec.widget as { url?: string; code?: string };
    out.push({ from, to, replace: from !== to, url: w.url, code: w.code });
  });
  return out;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  setImageHost(null);
  imageCache.documentReplaced();
  resetLoads();
  vi.unstubAllGlobals();
});

describe("sources", () => {
  test("remote, Untitled, other schemes and local paths", () => {
    for (const src of ["https://a.b/x.png", "HTTP://a.b/x.png", "//a.b/x.png", "<https://a.b/x.png>", "&#104;ttps://a.b/x.png", "\\/\\/a.b/x.png"]) expect(classify(src, DOC_PATH), src).toBe("remote");
    expect(classify("https://a.b/x.png", null)).toBe("remote");
    expect(classify("x.png", null)).toBe("untitled");
    for (const src of ["data:image/png;base64,AA", "javascript:alert(1)", "", "<>", "?only=query", "#frag"]) expect(classify(src, DOC_PATH), src).toBe("unsupported");
    for (const src of ["x.png", "../x.png", "/abs/x.png", "file:///abs/x.png", "<a b.png>", "a%20b.png"]) expect(classify(src, DOC_PATH), src).toBe("local");
  });

  test("parseFrame: header then bytes; unchanged has no bytes", () => {
    const h = new TextEncoder().encode(JSON.stringify({ key: "k", mime: "image/gif", unchanged: false }));
    const buf = new Uint8Array(4 + h.length + 2);
    new DataView(buf.buffer).setUint32(0, h.length);
    buf.set(h, 4);
    buf.set([7, 9], 4 + h.length);
    const f = parseFrame(buf.buffer);
    expect([f.key, f.mime, [...f.bytes!]]).toEqual(["k", "image/gif", [7, 9]]);
  });
});

describe("image list (StateField)", () => {
  test("every inline image with its source and alt; reference images and code are not images", () => {
    const doc = "![alt](a.png) x ![](<b c.png> \"t\")\n\n![r][ref]\n\n`![c](c.png)`\n\n```\n![d](d.png)\n```\n\n[ref]: r.png\n";
    expect(images(stateOf(doc))).toEqual([
      { from: 0, to: 13, src: "a.png", alt: "alt" },
      { from: 16, to: 34, src: "<b c.png>", alt: "" },
    ]);
  });

  test("updates on edits: insert, change the source, delete; positions map through edits elsewhere", () => {
    let s = stateOf("intro\n\n![a](a.png)\n");
    expect(images(s)).toEqual([{ from: 7, to: 18, src: "a.png", alt: "a" }]);
    s = s.update({ changes: { from: 0, insert: "more " } }).state;
    expect(images(s)).toEqual([{ from: 12, to: 23, src: "a.png", alt: "a" }]);
    s = s.update({ changes: { from: 17, to: 18, insert: "b" } }).state; // a.png → b.png
    expect(images(s).map((i) => i.src)).toEqual(["b.png"]);
    s = s.update({ changes: { from: s.doc.length, insert: "\n![n](n.gif)" } }).state;
    expect(images(s).map((i) => i.src)).toEqual(["b.png", "n.gif"]);
    s = s.update({ changes: { from: 12, to: 13 } }).state; // "!" deleted: a link now
    expect(images(s).map((i) => i.src)).toEqual(["n.gif"]);
  });

  test("an edit inside a block that spans lines re-scans the whole block", () => {
    let s = stateOf("![a\nb](x.png)\n");
    expect(images(s).map((i) => i.src)).toEqual(["x.png"]);
    s = s.update({ changes: { from: 0, to: 1 } }).state;
    expect(images(s)).toEqual([]);
    s = s.update({ changes: { from: 0, insert: "!" } }).state;
    expect(images(s)).toEqual([{ from: 0, to: 13, src: "x.png", alt: "a\nb" }]);
  });

  test("images past the initially parsed part appear as background parsing extends the tree", () => {
    const doc = "![a](a.png)\n\n" + "filler paragraph text\n\n".repeat(2000) + "![z](z.png)\n";
    let s = stateOf(doc);
    expect(syntaxTree(s).length).toBeLessThan(doc.length); // only the start parsed at create
    expect(images(s).map((i) => i.src)).toEqual(["a.png"]);
    ensureSyntaxTree(s, doc.length, 5000); // as the background parser would
    s = s.update({ selection: { anchor: 1 } }).state; // the tree arrives with a non-edit transaction
    expect(syntaxTree(s).length).toBe(doc.length);
    expect(images(s).map((i) => i.src)).toEqual(["a.png", "z.png"]);
  });

  test("…also when the extended tree arrives with an edit", () => {
    const doc = "![a](a.png)\n\n" + "filler paragraph text\n\n".repeat(2000) + "![z](z.png)\n";
    let s = stateOf(doc);
    ensureSyntaxTree(s, doc.length, 5000);
    s = s.update({ changes: { from: 0, insert: "x " } }).state; // an edit at the start
    expect(syntaxTree(s).length).toBe(s.doc.length);
    expect(images(s).map((i) => i.src)).toEqual(["a.png", "z.png"]);
  });

  test("after any sequence of edits the list equals a fresh scan", () => {
    const parts = ["![a](a.png)", "text ", "\n", "\n\n", "![b](<y z.png>)", "`![c](q.png)`", "\n```\n![d](e.png)\n```\n", "](", "!", "[", ")", "> ![q](q.png)\n", "| ![t](t.png) |\n|---|\n", "```", "===\n", "- ", "    ", "<div>\n", "~~~\n"];
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
    let compared = 0;
    for (let round = 0; round < 150; round++) {
      let s = stateOf(parts.slice(0, 1 + rnd(parts.length)).join(""));
      for (let step = 0; step < 25; step++) {
        const len = s.doc.length;
        const from = rnd(len + 1);
        const to = rnd(3) === 0 ? Math.min(len, from + rnd(6)) : from;
        const before = s.doc.toString();
        const insert = rnd(4) === 0 ? "" : parts[rnd(parts.length)];
        s = s.update({ changes: { from, to, insert } }).state;
        // Under load the parse budget can leave the tree partial; later transactions extend it
        // (the growth path). Compared against a full parse with the same parser once complete.
        if (syntaxTree(s).length < s.doc.length) continue;
        compared++;
        const full = s.facet(language)!.parser.parse(s.doc.toString());
        const want = scan(s, full, 0, s.doc.length).map((r) => ({ from: r.from, to: r.to, src: r.value.src, alt: r.value.alt }));
        expect(images(s), JSON.stringify({ before, from, to, insert })).toEqual(want);
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});

describe("decorations", () => {
  const DOC = "Para one\n\n![pic](imgs/a.png)\n\nend\n";
  const IMG = { from: DOC.indexOf("!"), to: DOC.indexOf(")") + 1 };

  test("a loaded image off the cursor line is replaced by a widget over exactly its markdown", () => {
    const s = loaded(stateOf(DOC), "imgs/a.png", "blob:a");
    expect(decos(s)).toEqual([{ ...IMG, replace: true, url: "blob:a", code: undefined }]);
  });

  test("on the cursor line, or with a selection touching it, the raw markdown shows", () => {
    let s = loaded(stateOf(DOC, { sel: IMG.from + 3 }), "imgs/a.png");
    expect(decos(s)).toEqual([]);
    s = s.update({ selection: { anchor: 0, head: IMG.from } }).state;
    expect(decos(s)).toEqual([]);
    s = s.update({ selection: { anchor: DOC.length } }).state;
    expect(decos(s)[0].replace).toBe(true);
  });

  test("a revealed range (an AI preview) on the image's line shows the markdown", () => {
    let s = loaded(stateOf(DOC, { sel: DOC.length }), "imgs/a.png");
    s = s.update({ effects: StateEffect.appendConfig.of(revealedRanges.of({ from: IMG.from + 1, to: IMG.from + 2 })) }).state;
    expect(decos(s)).toEqual([]);
  });

  test("a multi-line image is active when the cursor is on any of its lines", () => {
    const doc = "x\n\n![a\nb](m.png)\n\ny\n";
    const second = doc.indexOf("b]");
    expect(decos(loaded(stateOf(doc), "m.png"))[0].replace).toBe(true);
    expect(decos(loaded(stateOf(doc, { sel: second }), "m.png"))).toEqual([]);
  });

  test("not loaded: the markdown stays and a placeholder follows it, saying why", () => {
    expect(decos(stateOf(DOC))).toEqual([{ from: IMG.to, to: IMG.to, replace: false, url: undefined, code: "loading" }]);
    for (const code of ["denied", "missing", "unsupported", "too_large", "failed"] as const) {
      const s = withStatus(stateOf(DOC), "imgs/a.png", { ok: false, code, message: "m" });
      expect(decos(s), code).toEqual([{ from: IMG.to, to: IMG.to, replace: false, url: undefined, code }]);
    }
  });

  test("Untitled and remote sources: placeholders, without any status", () => {
    expect(decos(stateOf(DOC, { path: null })).map((d) => d.code)).toEqual(["untitled"]);
    expect(decos(stateOf("![r](https://x.y/a.png)\n")).map((d) => d.code)).toEqual(["remote"]);
    expect(decos(stateOf("![r](data:image/png;base64,AA)\n")).map((d) => d.code)).toEqual(["unsupported"]);
  });

  test("nothing is ever hidden without a loaded image: the decorations replace no text", () => {
    const s = withStatus(stateOf(DOC), "imgs/a.png", { ok: false, code: "denied", message: "" });
    expect(decos(s).every((d) => !d.replace)).toBe(true);
  });
});

describe("source view and view toggles", () => {
  test("source view has no image list and no image decorations; ⌘/ back restores them, path kept", () => {
    const doc = "![a](a.png)\n";
    let s = createEditorState(doc, "source", undefined, undefined, undefined, DOC_PATH);
    expect(getMode(s)).toBe("source");
    expect(s.field(imageField, false)).toBeUndefined();
    s = s.update({ effects: toggleModeEffect(s) }).state;
    expect(getMode(s)).toBe("rendered");
    expect(images(s).map((i) => i.src)).toEqual(["a.png"]);
    expect(getDocumentPath(s)).toBe(DOC_PATH);
    s = loaded(s, "a.png");
    expect(decos(s.update({ selection: { anchor: doc.length } }).state)[0].replace).toBe(true);
    s = s.update({ effects: toggleModeEffect(s) }).state;
    expect(s.field(imageField, false)).toBeUndefined();
    expect(getDocumentPath(s)).toBe(DOC_PATH);
  });
});

describe("statuses", () => {
  test("a path change clears them; a result for the old path or epoch is dropped", () => {
    let s = stateOf("x\n\n![a](a.png)\n");
    const epoch = s.field(imageField).epoch;
    s = loaded(s, "a.png");
    expect(s.field(imageField).status.get("a.png")).toEqual({ ok: true, url: "blob:x" });
    s = s.update({ effects: setDocumentPath.of("/e/doc.md") }).state;
    expect(s.field(imageField).status.size).toBe(0);
    s = s.update({ effects: imageStatus.of({ epoch, path: DOC_PATH, src: "a.png", status: { ok: true, url: "blob:old" } }) }).state;
    s = s.update({ effects: imageStatus.of({ epoch, path: "/e/doc.md", src: "a.png", status: { ok: true, url: "blob:old" } }) }).state;
    expect(s.field(imageField).status.size).toBe(0);
  });

  test("retry clears only what didn't load", () => {
    let s = stateOf("![a](a.png) ![b](b.png)\n");
    s = loaded(s, "a.png");
    s = withStatus(s, "b.png", { ok: false, code: "denied", message: "" });
    s = s.update({ effects: retryImages.of(null) }).state;
    expect([...s.field(imageField).status.keys()]).toEqual(["a.png"]);
  });
});

/** A host whose `load` answers from `files` (src → result) and records calls. */
function fakeHost(files: Record<string, ImageFile | { code: string; message: string }>) {
  const calls: [string, string, string | null][] = [];
  const picks: (string | null)[] = [];
  let picked: string | null = null;
  const host: ImageHost = {
    load: async (doc, src, have) => {
      calls.push([doc, src, have]);
      const f = files[src];
      if (!f || "code" in f) throw f ?? { code: "missing", message: "" };
      return f;
    },
    pickFolder: async (doc) => (picks.push(doc), picked),
  };
  return { host, calls, picks, pick: (p: string | null) => void (picked = p) };
}
const png = (key: string): ImageFile => ({ key, mime: "image/png", bytes: new Uint8Array([0x89, 0x50]) });

/** A stand-in for the view: the current state, what's visible, and dispatch applying effects. */
function fakeView(state: EditorState, visible = [{ from: 0, to: state.doc.length }]) {
  const view = { state, visibleRanges: visible, dispatch: (spec: { effects: unknown }) => void (view.state = view.state.update(spec as never).state) };
  return view;
}

describe("loading", () => {
  test("permitted images load; results land in the field and the widget shows the blob URL", async () => {
    const { host, calls } = fakeHost({ "a.png": png("k1") });
    setImageHost(host);
    const doc = "x\n\n![a](a.png)\n";
    const view = fakeView(stateOf(doc));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    loadVisible(view, inflight, () => true); // once per epoch
    await flush();
    expect(calls).toEqual([[DOC_PATH, "a.png", null]]);
    const st = view.state.field(imageField).status.get("a.png") as { ok: true; url: string };
    expect(st.ok && st.url.startsWith("blob:")).toBe(true);
    expect(decos(view.state)[0]).toMatchObject({ replace: true, url: st.url });
  });

  test("remote, Untitled and other schemes are never requested", async () => {
    const { host, calls } = fakeHost({});
    setImageHost(host);
    for (const [doc, path] of [["![r](https://x.y/a.png) ![p](//x.y/b.png) ![d](data:image/png;base64,AA)\n", DOC_PATH], ["![a](a.png)\n", null]] as const) {
      const view = fakeView(stateOf(doc, { path }));
      loadVisible(view, new Set(), () => true);
    }
    await flush();
    expect(calls).toEqual([]);
  });

  test("denied/missing: the status says why; only visible images are requested", async () => {
    const { host, calls } = fakeHost({ "d.png": { code: "denied", message: "no access" } });
    setImageHost(host);
    const doc = "x\n\n![d](d.png)\n\n" + "line\n".repeat(50) + "![far](far.png)\n";
    const view = fakeView(stateOf(doc), [{ from: 0, to: 20 }]);
    loadVisible(view, new Set(), () => true);
    await flush();
    expect(calls.map((c) => c[1])).toEqual(["d.png"]);
    expect(view.state.field(imageField).status.get("d.png")).toEqual({ ok: false, code: "denied", message: "no access" });
    expect(decos(view.state)[0].code).toBe("denied");
  });

  test("a result arriving after the view is gone is not dispatched", async () => {
    const { host } = fakeHost({ "a.png": png("k") });
    setImageHost(host);
    const view = fakeView(stateOf("x\n\n![a](a.png)\n"));
    const dispatch = vi.spyOn(view, "dispatch");
    const host2 = vi.spyOn(host, "load");
    loadVisible(view, new Set(), () => false);
    await flush();
    expect(host2).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });

  test("the folder button: Rust's panel, with the document's path; a grant retries the images", async () => {
    const fake = fakeHost({ "a.png": { code: "denied", message: "" } });
    setImageHost(fake.host);
    const view = fakeView(stateOf("x\n\n![a](a.png)\n"));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    await flush();
    expect(view.state.field(imageField).status.get("a.png")).toMatchObject({ code: "denied" });
    fake.pick(null);
    expect(await allowFolder(view)).toBe(false);
    expect(view.state.field(imageField).status.size).toBe(1);
    fake.pick("/d/notes");
    expect(await allowFolder(view)).toBe(true);
    expect(fake.picks).toEqual([DOC_PATH, DOC_PATH]);
    expect(view.state.field(imageField).status.size).toBe(0);
    loadVisible(view, inflight, () => true); // the plugin's next update
    await flush();
    expect(fake.calls.map((c) => c[1])).toEqual(["a.png", "a.png"]);
  });
});

describe("cache", () => {
  function cache() {
    const made: string[] = [];
    const revoked: string[] = [];
    let n = 0;
    const c = new ImageCache((b) => (made.push(b.type), `blob:${++n}`), (u) => void revoked.push(u));
    return { c, made, revoked };
  }

  test("an unchanged file reuses its URL without the bytes; a changed one gets a new URL and the old is revoked", async () => {
    const { c, made, revoked } = cache();
    const files: Record<string, ImageFile> = { "a.png": png("k1") };
    const { host, calls } = fakeHost(files);
    expect(await c.load(host, DOC_PATH, "a.png")).toBe("blob:1");
    files["a.png"] = { key: "k1", mime: "", bytes: null };
    expect(await c.load(host, DOC_PATH, "a.png")).toBe("blob:1");
    expect(calls[1]).toEqual([DOC_PATH, "a.png", "k1"]);
    expect(made).toEqual(["image/png"]);
    files["a.png"] = png("k2");
    expect(await c.load(host, DOC_PATH, "a.png")).toBe("blob:2");
    expect(revoked).toEqual(["blob:1"]);
  });

  test("two sources of one file share a URL, revoked only when neither uses it", async () => {
    const { c, revoked } = cache();
    const files: Record<string, ImageFile> = { "a.png": png("k1"), "./a.png": png("k1") };
    const { host } = fakeHost(files);
    expect(await c.load(host, DOC_PATH, "a.png")).toBe("blob:1");
    expect(await c.load(host, DOC_PATH, "./a.png")).toBe("blob:1");
    files["a.png"] = png("k2");
    await c.load(host, DOC_PATH, "a.png");
    expect(revoked).toEqual([]);
    files["./a.png"] = png("k2");
    await c.load(host, DOC_PATH, "./a.png");
    expect(revoked).toEqual(["blob:1"]);
  });

  test("document replaced: every URL revoked, the next load sends no key, a late load is dropped", async () => {
    const { c, made, revoked } = cache();
    const files: Record<string, ImageFile> = { "a.png": png("k1") };
    const { host, calls } = fakeHost(files);
    await c.load(host, DOC_PATH, "a.png");
    c.documentReplaced();
    expect(revoked).toEqual(["blob:1"]);
    await c.load(host, DOC_PATH, "a.png");
    expect(calls[1][2]).toBeNull();
    let release!: () => void;
    const slow: ImageHost = { load: () => new Promise((r) => (release = () => r(png("k3")))), pickFolder: async () => null };
    const late = c.load(slow, DOC_PATH, "b.png");
    c.documentReplaced();
    release();
    await expect(late).rejects.toMatchObject({ code: "failed" });
    expect(made).toHaveLength(2);
  });
});

describe("widgets", () => {
  class El {
    children: El[] = [];
    listeners: Record<string, (e: { preventDefault(): void }) => void> = {};
    [k: string]: unknown;
    constructor(readonly tagName: string) {}
    appendChild(c: El) {
      this.children.push(c);
    }
    addEventListener(t: string, f: (e: { preventDefault(): void }) => void) {
      this.listeners[t] = f;
    }
  }
  const widgets = (s: EditorState) => {
    const out: { toDOM(v: EditorView): El; ignoreEvent(): boolean }[] = [];
    buildImageDecorations(s).between(0, s.doc.length, (_f, _t, v) => void out.push(v.spec.widget));
    return out;
  };

  test("a loaded image: span.cm-image > img with the blob URL and alt; clicks reach the editor", () => {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    const [w] = widgets(loaded(stateOf("x\n\n![An alt](a.png)\n"), "a.png", "blob:z"));
    const el = w.toDOM({} as EditorView);
    expect([el.tagName, el.className]).toEqual(["span", "cm-image"]);
    expect(el.children[0]).toMatchObject({ tagName: "img", src: "blob:z", alt: "An alt", draggable: false });
    expect(w.ignoreEvent()).toBe(false);
  });

  test("L2: the editor re-measures once the image has decoded (or failed)", () => {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    const [w] = widgets(loaded(stateOf("x\n\n![a](a.png)\n"), "a.png"));
    const requestMeasure = vi.fn();
    const view = { ...fakeView(loaded(stateOf("x\n\n![a](a.png)\n"), "a.png")), requestMeasure };
    const img = w.toDOM(view as unknown as EditorView).children[0];
    expect(Object.keys(img.listeners).sort()).toEqual(["error", "load"]);
    img.listeners.load({ preventDefault() {} });
    img.listeners.error({ preventDefault() {} });
    expect(requestMeasure).toHaveBeenCalledTimes(2);
  });

  test("L5: an image the browser can't decode becomes a failed placeholder with the markdown back", () => {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    const doc = "x\n\n![a](a.png)\n";
    const view = { ...fakeView(loaded(stateOf(doc), "a.png", "blob:bad")), requestMeasure: vi.fn() };
    view.dispatch = (spec) => void (view.state = view.state.update(spec as never).state);
    const [w] = widgets(view.state);
    const img = w.toDOM(view as unknown as EditorView).children[0];
    img.listeners.error({ preventDefault() {} });
    expect(view.state.field(imageField).status.get("a.png")).toEqual({ ok: false, code: "failed", message: "The image couldn't be decoded." });
    expect(decos(view.state)).toEqual([{ from: doc.indexOf(")") + 1, to: doc.indexOf(")") + 1, replace: false, url: undefined, code: "failed" }]);
    // A stale widget (the source has a newer URL) changes nothing.
    view.state = loaded(view.state, "a.png", "blob:new");
    img.listeners.error({ preventDefault() {} });
    expect(view.state.field(imageField).status.get("a.png")).toMatchObject({ ok: true, url: "blob:new" });
  });

  test("denied: a placeholder with the folder button, which asks Rust's panel", async () => {
    vi.stubGlobal("document", { createElement: (t: string) => new El(t) });
    const fake = fakeHost({});
    setImageHost(fake.host);
    const s = withStatus(stateOf("![a](a.png)\n"), "a.png", { ok: false, code: "denied", message: "why" });
    const [w] = widgets(s);
    const view = fakeView(s);
    const el = w.toDOM(view as unknown as EditorView);
    expect(el).toMatchObject({ className: "cm-image-placeholder", textContent: "No access to this image's folder", title: "why" });
    const button = el.children[0];
    expect(button).toMatchObject({ tagName: "button", className: "cm-image-allow", textContent: "Allow images from this folder…" });
    const prevent = vi.fn();
    button.listeners.mousedown({ preventDefault: prevent });
    button.listeners.click({ preventDefault: prevent });
    await flush();
    expect(fake.picks).toEqual([DOC_PATH]);
    expect(prevent).toHaveBeenCalledTimes(2);
    expect(w.ignoreEvent()).toBe(true);
    const [other] = widgets(withStatus(stateOf("![a](a.png)\n"), "a.png", { ok: false, code: "missing", message: "" }));
    expect(other.toDOM(view as unknown as EditorView).children).toEqual([]);
  });

  test("stylesheet styles the image and table classes", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    for (const cls of [".cm-image img", ".cm-image-placeholder", ".cm-image-allow", ".cm-table-header", ".cm-table-delim", ".cm-table-pipe"]) expect(css).toContain(cls);
  });
});

describe("round 1", () => {
  test("R1-03/L5: destinations decode as CommonMark reads them; query and fragment dropped", () => {
    const cases: [string, string][] = [
      ["a\\(b\\).png", "a(b).png"],
      ["x&amp;y.png", "x&y.png"],
      ["arch.png?raw=true", "arch.png"],
      ["a.png#frag", "a.png"],
      ["a\\#b.png", "a"], // decoded first, then the fragment goes (as a browser would)
      ["q&#63;.png", "q"],
      ["a%23b%3F.png", "a%23b%3F.png"], // the way to name a literal # or ?
      ["&#x41;&#66;.png", "AB.png"],
      ["&bogus;.png", "&bogus;.png"],
      ["&constructor;.png", "&constructor;.png"],
      ["&#0;.png", "�.png"],
      ["<a b.png?x>", "a b.png"],
      ["a\\b.png", "a\\b.png"], // not an escapable character: kept
      ["a%20b.png", "a%20b.png"], // percent-escapes are Rust's
    ];
    for (const [src, want] of cases) expect(resolveSource(src), src).toBe(want);
  });

  test("R1-03/L5: the host gets the decoded source; the status is kept under the source as written", async () => {
    const { host, calls } = fakeHost({ "x&y.png": png("k") });
    setImageHost(host);
    const view = fakeView(stateOf("x\n\n![a](x&amp;y.png?raw=true)\n"));
    loadVisible(view, new Set(), () => true);
    await flush();
    expect(calls).toEqual([[DOC_PATH, "x&y.png", null]]);
    expect(view.state.field(imageField).status.get("x&amp;y.png?raw=true")).toMatchObject({ ok: true });
  });

  test("L3: at most MAX_LOADS loads at once; the next starts when one ends", async () => {
    const pending: (() => void)[] = [];
    const calls: string[] = [];
    setImageHost({ load: (_d, src) => (calls.push(src), new Promise((r) => pending.push(() => r(png(src))))), pickFolder: async () => null });
    const doc = "x\n\n" + Array.from({ length: 6 }, (_, i) => `![${i}](${i}.png)`).join(" ") + "\n";
    const view = fakeView(stateOf(doc));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    loadVisible(view, inflight, () => true);
    expect(MAX_LOADS).toBe(4);
    expect(calls).toEqual(["0.png", "1.png", "2.png", "3.png"]);
    pending[0]();
    await flush();
    expect(calls).toEqual(["0.png", "1.png", "2.png", "3.png", "4.png"]);
    for (const p of pending.slice(1)) p();
    await flush();
    pending[5]?.();
    await flush();
    expect(calls).toHaveLength(6);
    expect(view.state.field(imageField).status.size).toBe(6);
  });

  test("L3: a result the field drops doesn't make the loader request again by itself", async () => {
    let release!: () => void;
    const calls: string[] = [];
    setImageHost({ load: (_d, src) => (calls.push(src), new Promise((r) => (release = () => r(png("k"))))), pickFolder: async () => null });
    const view = fakeView(stateOf("x\n\n![a](a.png)\n"));
    loadVisible(view, new Set(), () => true);
    view.state = view.state.update({ effects: retryImages.of(null) }).state; // new epoch: the result is stale
    release();
    for (let i = 0; i < 5; i++) await flush();
    expect(calls).toEqual(["a.png"]); // the plugin re-requests on the retry's own update
    expect(view.state.field(imageField).status.size).toBe(0);
  });

  test("L3: spellings resolving to one source are one load; each gets the result", async () => {
    const { host, calls } = fakeHost({ "a.png": png("k") });
    setImageHost(host);
    const view = fakeView(stateOf("x\n\n![1](a.png) ![2](<a.png>) ![3](a.png?v=2) ![4](a.png#top)\n"));
    loadVisible(view, new Set(), () => true);
    await flush();
    expect(calls).toEqual([[DOC_PATH, "a.png", null]]);
    const st = view.state.field(imageField).status;
    expect(["a.png", "<a.png>", "a.png?v=2", "a.png#top"].map((s) => st.get(s)?.ok)).toEqual([true, true, true, true]);
  });

  test("L6: an image on the active line isn't requested (nor shown as loading) until the cursor leaves", async () => {
    const { host, calls } = fakeHost({ "imgs/diagram.png": png("k") });
    setImageHost(host);
    const doc = "x\n\n![](imgs/diagram.png)\n";
    const view = fakeView(stateOf(doc, { sel: doc.indexOf("diagram") }));
    loadVisible(view, new Set(), () => true);
    await flush();
    expect(calls).toEqual([]);
    expect(decos(view.state)).toEqual([]);
    view.state = view.state.update({ selection: { anchor: 0 } }).state;
    loadVisible(view, new Set(), () => true);
    await flush();
    expect(calls.map((c) => c[1])).toEqual(["imgs/diagram.png"]);
  });

  test("L6: the plugin re-checks on a selection change", async () => {
    const { host, calls } = fakeHost({ "a.png": png("k") });
    setImageHost(host);
    const doc = "x\n\n![a](a.png)\n";
    const view = fakeView(stateOf(doc, { sel: doc.indexOf("a.png") }));
    const plugin = (imagePreview as unknown as { create(v: unknown): { update(u: unknown): void; destroy(): void } }[])[2].create(view);
    await flush();
    expect(calls).toEqual([]);
    const startState = view.state;
    view.state = view.state.update({ selection: { anchor: 0 } }).state;
    plugin.update({ viewportChanged: false, selectionSet: true, state: view.state, startState, view });
    await flush();
    expect(calls.map((c) => c[1])).toEqual(["a.png"]);
    plugin.destroy();
  });

  test("R1-04/L7: a source edited away lets go of its blob URL; so does the old base after a save moved the document", async () => {
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    const { host } = fakeHost({ "big1.png": png("k1"), "big2.png": png("k2") });
    setImageHost(host);
    const doc = "x\n\n![](big1.png)\n";
    const view = fakeView(stateOf(doc));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    await flush();
    const first = (view.state.field(imageField).status.get("big1.png") as { url: string }).url;
    const at = view.state.doc.toString().indexOf("1.png");
    view.state = view.state.update({ changes: { from: at, to: at + 1, insert: "2" } }).state;
    expect(view.state.field(imageField).status.has("big1.png")).toBe(false); // pruned with its source
    loadVisible(view, inflight, () => true);
    await flush();
    expect(revoked).toHaveBeenCalledWith(first);
    const second = (view.state.field(imageField).status.get("big2.png") as { url: string }).url;
    view.state = view.state.update({ effects: setDocumentPath.of("/elsewhere/doc.md") }).state;
    loadVisible(view, inflight, () => true);
    expect(revoked).toHaveBeenCalledWith(second);
    revoked.mockRestore();
  });

  test("R1-01: deleting a loaded image drops it from the list; nothing throws afterwards", async () => {
    let s = loaded(stateOf("intro\n\n![a](a.png)\n"), "a.png");
    const from = s.doc.toString().indexOf("!");
    s = s.update({ changes: { from, to: s.doc.length } }).state;
    expect(s.field(imageField).images.size).toBe(0);
    expect(() => decos(s.update({ selection: { anchor: 0 } }).state)).not.toThrow();
    // Deleted with the text around it too, at a block boundary.
    s = loaded(stateOf("a\n\n![b](b.png)\n\nc\n"), "b.png");
    s = s.update({ changes: { from: 1, to: s.doc.length - 2 } }).state;
    expect(s.field(imageField).images.size).toBe(0);
  });
});

describe("round 2", () => {
  test("L2: a pass that found every slot taken runs again when any read finishes, even with nothing to deliver", async () => {
    const pending: (() => void)[] = [];
    const calls: string[] = [];
    setImageHost({ load: (_d, src) => (calls.push(src), new Promise((r) => pending.push(() => r(png(src))))), pickFolder: async () => null });
    const row = "![](a.png) ![](b.png) ![](c.png) ![](d.png)";
    const doc = "x\n\n" + row + "\n\n" + "filler\n".repeat(40) + "![](e.png)\n";
    const view = fakeView(stateOf(doc), [{ from: 0, to: 3 + row.length }]);
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    expect(calls).toEqual(["a.png", "b.png", "c.png", "d.png"]);
    // The row is cut while its reads run; e.png scrolls into view; every slot is still taken.
    view.state = view.state.update({ changes: { from: 3, to: 3 + row.length } }).state;
    view.visibleRanges = [{ from: 0, to: view.state.doc.length }];
    loadVisible(view, inflight, () => true);
    expect(calls).toHaveLength(4);
    for (const p of pending) p(); // nothing to deliver: their sources are gone
    await flush();
    expect(calls).toEqual(["a.png", "b.png", "c.png", "d.png", "e.png"]);
    pending[4]();
    await flush();
  });

  test("R2-03: a read finishing after a save moved the document caches nothing", async () => {
    const create = vi.spyOn(URL, "createObjectURL");
    const pending: (() => void)[] = [];
    setImageHost({ load: () => new Promise((r) => pending.push(() => r(png("k")))), pickFolder: async () => null });
    const view = fakeView(stateOf("x\n\n![a](a.png)\n"));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    view.state = view.state.update({ effects: setDocumentPath.of("/elsewhere/doc.md") }).state;
    loadVisible(view, inflight, () => true); // the plugin's pass for the path change
    pending[0]();
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(view.state.field(imageField).status.size).toBe(0);
    pending[1]?.(); // the request under the new path
    await flush();
    expect(create).toHaveBeenCalledOnce();
    expect(view.state.field(imageField).status.get("a.png")).toMatchObject({ ok: true });
    create.mockRestore();
  });
});

describe("round 3", () => {
  test("R3-02: an older overlapping load finishing after a newer one caches nothing and serves the newer URL", async () => {
    const made: string[] = [];
    const revoked: string[] = [];
    const c = new ImageCache((b) => (made.push(b.type), `blob:${made.length}`), (u) => void revoked.push(u));
    const pending: ((f: ImageFile) => void)[] = [];
    const h: ImageHost = { load: () => new Promise((r) => pending.push(r)), pickFolder: async () => null };
    c.retain(DOC_PATH, new Set(["a.png"]));
    const older = c.load(h, DOC_PATH, "a.png");
    const newer = c.load(h, DOC_PATH, "a.png");
    pending[1](png("rev-2"));
    expect(await newer).toBe("blob:1");
    pending[0](png("rev-1"));
    expect(await older).toBe("blob:1");
    expect(made).toHaveLength(1);
    c.retain(DOC_PATH, new Set());
    expect(revoked).toEqual(["blob:1"]);
  });
});

describe("round 4", () => {
  test("F2: an edit that splits a block re-scans its earlier part (an image it exposed appears)", () => {
    const doc = "`x ![alt](a.png)\n`";
    let s = stateOf(doc);
    expect(images(s)).toEqual([]); // inside a two-line code span
    s = s.update({ changes: { from: doc.length - 1, to: doc.length, insert: "# heading" } }).state;
    expect(images(s).map((i) => i.src)).toEqual(["a.png"]);
  });

  test("F1: an unchanged reply whose URL was released mid-read asks again for the bytes", async () => {
    const made: string[] = [];
    const c = new ImageCache((b) => (made.push(b.type), `blob:${made.length}`), () => {});
    const calls: (string | null)[] = [];
    const pending: ((f: ImageFile) => void)[] = [];
    const h: ImageHost = { load: (_d, _s, have) => (calls.push(have), new Promise((r) => pending.push(r))), pickFolder: async () => null };
    c.retain(DOC_PATH, new Set(["a.png"]));
    const first = c.load(h, DOC_PATH, "a.png");
    pending[0](png("K"));
    expect(await first).toBe("blob:1");
    const again = c.load(h, DOC_PATH, "a.png"); // revalidation: have = K
    c.retain(DOC_PATH, new Set()); // deleted…
    c.retain(DOC_PATH, new Set(["a.png"])); // …and restored, while it runs
    pending[1]({ key: "K", mime: "", bytes: null });
    await flush();
    expect(calls).toEqual([null, "K", null]);
    pending[2](png("K"));
    expect(await again).toBe("blob:2");
  });

  test("F1: delete + undo during a revalidating load ends loaded, not failed", async () => {
    const files: Record<string, ImageFile> = { "a.png": png("K") };
    const fake = fakeHost(files);
    const pending: (() => void)[] = [];
    const haves: (string | null)[] = [];
    setImageHost({ load: (d, s, have) => (haves.push(have), new Promise((r) => pending.push(() => r(fake.host.load(d, s, have))))), pickFolder: async () => null });
    const doc = "x\n\n![a](a.png)\n";
    const view = fakeView(stateOf(doc));
    const inflight = new Set<string>();
    loadVisible(view, inflight, () => true);
    pending[0]();
    await flush();
    expect(view.state.field(imageField).status.get("a.png")).toMatchObject({ ok: true });
    // ⌘/ twice: a new image field; the next pass revalidates with the key it holds.
    view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
    view.state = view.state.update({ effects: toggleModeEffect(view.state) }).state;
    loadVisible(view, inflight, () => true);
    expect(haves).toEqual([null, "K"]);
    const at = doc.indexOf("!");
    const text = "![a](a.png)";
    view.state = view.state.update({ changes: { from: at, to: at + text.length } }).state;
    loadVisible(view, inflight, () => true);
    view.state = view.state.update({ changes: { from: at, insert: text } }).state;
    loadVisible(view, inflight, () => true);
    files["a.png"] = { key: "K", mime: "", bytes: null }; // Rust: unchanged
    pending[1]();
    await flush();
    files["a.png"] = png("K");
    pending[2]?.();
    await flush();
    expect(haves).toEqual([null, "K", null]);
    expect(view.state.field(imageField).status.get("a.png")).toMatchObject({ ok: true });
  });
});
