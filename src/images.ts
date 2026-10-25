import { RangeSet, RangeValue, type ChangeSet, StateEffect, StateField, type EditorState, type Extension, type Range, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { isActive, revealedRanges } from "./livePreview";

/** Images in the rendered view (#18, docs/specs/2026-10-19-tables-images-design.md). Every
 *  `![alt](src)` of the document is in a state field; off the active line a loaded one is replaced
 *  by an `<img>` (a `blob:` URL of bytes Rust read after its #6 folder check); anything else keeps
 *  its markdown, followed by a placeholder saying why. Source view has none of this. */

type Span = { from: number; to: number };

/** Spans sorted and merged, also those that only meet (`a.to === b.from`). */
function union(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}

const CODES = ["untitled", "remote", "denied", "missing", "unsupported", "too_large", "failed"] as const;
export type ImageCode = (typeof CODES)[number];

/** An image as `load_image` sends it: `bytes` null when the file still has the key sent as `have`. */
export interface ImageFile {
  key: string;
  mime: string;
  bytes: Uint8Array<ArrayBuffer> | null;
}

/** The Rust side (host.ts). `load` rejects with `{ code, message }`. `pickFolder`: Rust shows the
 *  folder panel and grants the folder picked (the webview names none); null if cancelled. */
export interface ImageHost {
  load(doc: string, src: string, have: string | null): Promise<ImageFile>;
  pickFolder(doc: string | null): Promise<string | null>;
}

/** `load_image`'s raw response: a 4-byte big-endian header length, the JSON header, the bytes. */
export function parseFrame(raw: ArrayBuffer): ImageFile {
  const n = new DataView(raw).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, n))) as { key: string; mime: string; unchanged: boolean };
  return { key: header.key, mime: header.mime, bytes: header.unchanged ? null : new Uint8Array(raw, 4 + n) };
}

// ---- The document's path (outside the view-mode compartment, so it survives ⌘/) ----

/** The controller sets it on load (createEditorState) and when a save moves the document. */
export const setDocumentPath = StateEffect.define<string | null>();

const documentPathField = StateField.define<string | null>({
  create: () => null,
  update: (v, tr) => {
    for (const e of tr.effects) if (e.is(setDocumentPath)) v = e.value;
    return v;
  },
});

/** For `createEditorState`: the document's canonical path, null for Untitled. */
export const documentPath = (path: string | null): Extension => documentPathField.init(() => path);

export const getDocumentPath = (state: EditorState): string | null => state.field(documentPathField, false) ?? null;

// ---- Sources ----

const unwrap = (src: string) => {
  const s = src.trim();
  return s.startsWith("<") && s.endsWith(">") ? s.slice(1, -1) : s;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** What a local source names, as a browser reads the destination CommonMark gives it: `<…>`
 *  unwrapped, backslash escapes of ASCII punctuation and entity references (numeric, and the few
 *  named ones above) decoded, then a query or fragment (from the first `?` / `#`) dropped. A file
 *  name with a literal `?` or `#` is written `%3F` / `%23`: `%XX` stays, Rust decodes it. */
export function resolveSource(src: string): string {
  const decoded = unwrap(src).replace(/\\([!-\/:-@[-`{-~])|&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]+);/g, (m, esc?: string, ent?: string) => {
    if (esc !== undefined) return esc;
    if (ent![0] !== "#") return Object.hasOwn(ENTITIES, ent!) ? ENTITIES[ent!] : m;
    const code = ent![1] === "x" || ent![1] === "X" ? parseInt(ent!.slice(2), 16) : parseInt(ent!.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
  return decoded.split(/[?#]/, 1)[0];
}

type Kind = "local" | "remote" | "untitled" | "unsupported";

/** What a source is without asking Rust: remote and Untitled are never sent; Rust re-checks all. */
export const classify = (src: string, doc: string | null): Kind => kindOf(resolveSource(src), doc);

/** `classify` of an already resolved source (judged as decoded: `&#104;ttps://…` is remote). */
function kindOf(s: string, doc: string | null): Kind {
  if (/^(?:https?:)?\/\//i.test(s)) return "remote";
  if (doc === null) return "untitled";
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^file:/i.test(s)) return "unsupported";
  return s ? "local" : "unsupported";
}

// ---- Cache: per document session, keyed by Rust's canonical path + file state ----

/** Blob URLs of loaded images. Rust computes each file's key (canonical path + dev, inode, mtime,
 *  size); a source whose file still has the key it had reuses its URL without the bytes. */
export class ImageCache {
  private urls = new Map<string, string>(); // key → blob URL
  private keys = new Map<string, string>(); // doc \0 resolved src → key
  private session = 0;
  /** Each load's number, and per source the number of the load whose result it maps to: of
   *  overlapping loads of one source (a ⌘/ or retry mid-read), an older one finishing after a
   *  newer one committed caches nothing. */
  private seq = 0;
  private committed = new Map<string, number>(); // doc \0 resolved src → load number
  /** What the last `retain` kept: a load finishing for anything else is dropped. */
  private retained: { doc: string | null; srcs: ReadonlySet<string> } | null = null;
  /** The image list `retainList` last retained (an immutable value: the same list, same result). */
  private retainedList: object | null = null;

  constructor(
    private create: (b: Blob) => string = (b) => URL.createObjectURL(b),
    private revoke: (url: string) => void = (u) => URL.revokeObjectURL(u),
  ) {}

  /** The blob URL for the (resolved) source `src` of the document at `doc`. Rejects as
   *  `host.load` does. */
  async load(host: ImageHost, doc: string, src: string): Promise<string> {
    const session = this.session;
    const req = `${doc}\0${src}`;
    const held = this.keys.get(req);
    const have = held !== undefined && this.urls.has(held) ? held : null;
    const mine = ++this.seq;
    let file = await host.load(doc, src, have);
    // "Unchanged", but the URL it would reuse was released meanwhile (the source deleted and
    // restored, cut and pasted, during the read): ask once more, for the bytes.
    if (!file.bytes && !this.urls.has(file.key)) file = await host.load(doc, src, null);
    if (session !== this.session) throw { code: "failed", message: "The document was replaced." };
    // Deleted (or the document moved) while being read: nothing to cache it for.
    const kept = this.retained;
    if (kept && (kept.doc !== doc || !kept.srcs.has(src))) throw { code: "failed", message: "The image is no longer in the document." };
    if ((this.committed.get(req) ?? 0) > mine) {
      // Superseded: a newer load of this source already committed; serve its URL.
      const current = this.urls.get(this.keys.get(req) ?? "");
      if (current) return current;
      throw { code: "failed", message: "The image changed while loading." };
    }
    let url = this.urls.get(file.key);
    if (!url) {
      if (!file.bytes) throw { code: "failed", message: "The image changed while loading." };
      url = this.create(new Blob([file.bytes], { type: file.mime }));
      this.urls.set(file.key, url);
    }
    // Whatever the source mapped to before (an older revision, also one an overlapping load
    // committed) goes once nothing uses it.
    const prev = this.keys.get(req);
    this.keys.set(req, file.key);
    this.committed.set(req, mine);
    if (prev !== undefined && prev !== file.key) this.release(prev);
    return url;
  }

  /** `retain` for the image list `list` (an immutable value) and its resolved sources `srcs()`;
   *  nothing to do when that list and `doc` were the last ones retained. */
  retainList(doc: string | null, list: object, srcs: () => ReadonlySet<string>): void {
    if (list === this.retainedList && this.retained?.doc === doc) return;
    this.retain(doc, srcs());
    this.retainedList = list;
  }

  /** Keep only the sources `srcs` of the document at `doc` (the image list now): sources edited
   *  away, and every source of another document path (a save moved it), let go of their URLs. */
  retain(doc: string | null, srcs: ReadonlySet<string>): void {
    this.retained = { doc, srcs };
    this.retainedList = null;
    const dropped: string[] = [];
    for (const [req, key] of this.keys) {
      const cut = req.indexOf("\0");
      if (req.slice(0, cut) !== doc || !srcs.has(req.slice(cut + 1))) {
        this.keys.delete(req);
        this.committed.delete(req);
        dropped.push(key);
      }
    }
    for (const key of dropped) this.release(key);
  }

  /** Drop `key`'s URL once no source uses it. */
  private release(key: string) {
    for (const k of this.keys.values()) if (k === key) return;
    const url = this.urls.get(key);
    if (url) this.revoke(url);
    this.urls.delete(key);
  }

  /** New, Open, Reload, recovery: every URL is revoked; loads still running are dropped. */
  documentReplaced(): void {
    for (const url of this.urls.values()) this.revoke(url);
    this.urls.clear();
    this.keys.clear();
    this.committed.clear();
    this.retained = null;
    this.retainedList = null;
    this.session++;
  }
}

let host: ImageHost | null = null;
/** main.ts: the Rust side. Without one (tests that don't set it) images stay "loading". */
export const setImageHost = (h: ImageHost | null) => void (host = h);
export const imageCache = new ImageCache();

// ---- The image list and load results ----

export type ImageStatus = { ok: true; url: string } | { ok: false; code: ImageCode; message: string };

class ImageRef extends RangeValue {
  /** `src` as Rust is asked for it (`resolveSource`), computed once. */
  readonly resolved: string;
  constructor(readonly src: string, readonly alt: string) {
    super();
    this.resolved = resolveSource(src);
  }
  eq(other: ImageRef) {
    return other.src === this.src && other.alt === this.alt;
  }
}

/** `images`: every inline image `![alt](src)` (reference images aren't). `status`: load results by
 *  source for the current `path`; `epoch` moves when they are cleared (path change, retry), so a
 *  result requested before is dropped. */
interface Images {
  images: RangeSet<ImageRef>;
  status: ReadonlyMap<string, ImageStatus>;
  path: string | null;
  epoch: number;
}

export const imageStatus = StateEffect.define<{ epoch: number; path: string; src: string; status: ImageStatus }>();
/** A folder was granted: every image not loaded is requested again. */
export const retryImages = StateEffect.define<null>();

type Tree = ReturnType<typeof syntaxTree>;

/** The images whose node lies in [from, to]. */
export function scan(state: EditorState, tree: Tree, from: number, to: number): Range<ImageRef>[] {
  const out: Range<ImageRef>[] = [];
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name !== "Image") return;
      const url = node.node.getChild("URL");
      const marks = node.node.getChildren("LinkMark");
      if (url && marks.length >= 2 && node.from >= from && node.to <= to)
        out.push(new ImageRef(state.sliceDoc(url.from, url.to), state.sliceDoc(marks[0].to, marks[1].from)).range(node.from, node.to));
      return false;
    },
  });
  return out;
}

/** [from, to] widened to whole lines and to the top-level blocks there: an image lies in one block. */
function blockSpan(state: EditorState, tree: Tree, from: number, to: number): { from: number; to: number } {
  let a = state.doc.lineAt(from).from;
  let b = state.doc.lineAt(to).to;
  for (const [pos, side] of [[a, 1], [b, -1]] as const) {
    let n = tree.resolveInner(pos, side);
    while (n.parent?.parent) n = n.parent;
    if (n.parent) (a = Math.min(a, n.from)), (b = Math.max(b, n.to));
  }
  return { from: a, to: b };
}

/** Where the new tree's top-level blocks after `pos` line up with the old tree's again (same type
 *  and span, mapped back through `changes`): a change can re-parse blocks after it (an opening
 *  fence swallowing the rest of the document). The document's end if they never do. */
function resync(state: EditorState, tree: Tree, old: Tree, changes: ChangeSet, pos: number): number {
  const c = tree.cursor();
  if (!c.childAfter(pos)) return Math.max(pos, tree.length);
  const back = changes.invertedDesc;
  do {
    const from = back.mapPos(c.from, 1);
    const o = old.cursor();
    if (c.from >= pos && o.childAfter(from) && o.from === from && o.to === back.mapPos(c.to, -1) && o.name === c.name) return c.from;
    pos = Math.max(pos, c.to);
  } while (c.nextSibling());
  return state.doc.length;
}

/** The raw and the resolved sources of an image list, computed once per (immutable) list. */
const sourcesOf = new WeakMap<RangeSet<ImageRef>, { raw: Set<string>; resolved: Set<string> }>();
function sources(images: RangeSet<ImageRef>): { raw: Set<string>; resolved: Set<string> } {
  let out = sourcesOf.get(images);
  if (!out) {
    out = { raw: new Set(), resolved: new Set() };
    for (let it = images.iter(); it.value; it.next()) out.raw.add(it.value.src), out.resolved.add(it.value.resolved);
    sourcesOf.set(images, out);
  }
  return out;
}

/** Only the blocks a change touches are re-scanned, plus whatever background parsing added. */
function updateImages(images: RangeSet<ImageRef>, tr: Transaction): RangeSet<ImageRef> {
  const { state } = tr;
  const tree = syntaxTree(state);
  const old = syntaxTree(tr.startState);
  if (!tr.docChanged && tree === old) return images;
  const spans: { from: number; to: number }[] = [];
  let parsedTo = old.length;
  if (tr.docChanged) {
    images = images.map(tr.changes); // a deleted image collapses to a point: the filter below drops it
    parsedTo = tr.changes.mapPos(old.length, -1);
    tr.changes.iterChangedRanges((fa, ta, fb, tb) => {
      const span = blockSpan(state, tree, fb, tb);
      spans.push({ from: span.from, to: resync(state, tree, old, tr.changes, span.to) });
      // The block the change was in before: an edit splitting it leaves its earlier lines a block
      // of their own, which the new tree's block at the change no longer covers.
      const was = blockSpan(tr.startState, old, fa, ta);
      spans.push({ from: tr.changes.mapPos(was.from, -1), to: tr.changes.mapPos(was.to, 1) });
    });
  }
  if (tree.length > parsedTo) spans.push(blockSpan(state, tree, parsedTo, tree.length));
  else if (!tr.docChanged) spans.push({ from: 0, to: state.doc.length }); // re-parsed in place
  for (const s of union(spans)) {
    images = images.update({ add: scan(state, tree, s.from, s.to), sort: true, filterFrom: s.from, filterTo: s.to, filter: (f, t) => f < t && (t <= s.from || f >= s.to) });
  }
  return images;
}

export const imageField = StateField.define<Images>({
  create: (state) => ({
    images: RangeSet.of(scan(state, syntaxTree(state), 0, state.doc.length), true),
    status: new Map(),
    path: getDocumentPath(state),
    epoch: 0,
  }),
  update(v, tr) {
    const images = updateImages(v.images, tr);
    const path = getDocumentPath(tr.state);
    let { status, epoch } = v;
    if (path !== v.path) (status = new Map()), epoch++;
    else if (images !== v.images && status.size) {
      // Results of sources no longer in the document go (the cache lets their URLs go too).
      const live = sources(images).raw;
      if ([...status.keys()].some((src) => !live.has(src))) status = new Map([...status].filter(([src]) => live.has(src)));
    }
    let copied = false; // the results of several effects go into one copy
    for (const e of tr.effects) {
      if (e.is(retryImages)) {
        status = new Map([...status].filter(([, s]) => s.ok));
        (copied = true), epoch++;
      } else if (e.is(imageStatus) && e.value.epoch === epoch && e.value.path === path) {
        if (!copied) (status = new Map(status)), (copied = true);
        (status as Map<string, ImageStatus>).set(e.value.src, e.value.status);
      }
    }
    return images === v.images && status === v.status && epoch === v.epoch ? v : { images, status, path, epoch };
  },
});

// ---- Decorations ----

const LABEL: Record<ImageCode | "loading", string> = {
  loading: "Loading image…",
  untitled: "Save the document to show this image",
  remote: "Remote image not loaded",
  denied: "No access to this image's folder",
  missing: "Image not found",
  unsupported: "Image not shown",
  too_large: "Image larger than 20 MiB",
  failed: "Image could not be read",
};

class ImageWidget extends WidgetType {
  constructor(readonly url: string, readonly alt: string, readonly src: string) {
    super();
  }
  eq(other: ImageWidget) {
    return other.url === this.url && other.alt === this.alt && other.src === this.src;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-image";
    const img = document.createElement("img");
    // The line's height changes once the image decodes; CodeMirror doesn't observe content size.
    const measure = () => view.requestMeasure();
    img.addEventListener("load", measure);
    // Rust checked the header only: a body WebKit can't decode becomes a failed status (the
    // markdown and a placeholder come back) instead of a broken-image glyph.
    img.addEventListener("error", () => (measure(), decodeFailed(view, this.src, this.url)));
    img.src = this.url;
    img.alt = this.alt;
    img.draggable = false;
    wrap.appendChild(img);
    return wrap;
  }
  /** A click reaches the editor: the cursor goes there and the markdown shows. */
  ignoreEvent() {
    return false;
  }
}

/** What the image code needs of a view: its state and a dispatch of effects. */
type StateView = { state: EditorState; dispatch(spec: { effects: StateEffect<unknown> | readonly StateEffect<unknown>[] }): void };

/** The `<img>` for `src` couldn't decode `url`: a failed status, unless the source has moved on. */
export function decodeFailed(view: StateView, src: string, url: string): void {
  const v = view.state.field(imageField, false);
  const s = v?.status.get(src);
  if (!v || v.path === null || !s?.ok || s.url !== url) return;
  view.dispatch({ effects: imageStatus.of({ epoch: v.epoch, path: v.path, src, status: { ok: false, code: "failed", message: "The image couldn't be decoded." } }) });
}

class Placeholder extends WidgetType {
  constructor(readonly code: ImageCode | "loading", readonly message: string) {
    super();
  }
  eq(other: Placeholder) {
    return other.code === this.code && other.message === this.message;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("span");
    box.className = "cm-image-placeholder";
    box.textContent = LABEL[this.code];
    box.title = this.message;
    if (this.code === "denied") {
      const allow = document.createElement("button");
      allow.className = "cm-image-allow";
      allow.textContent = "Allow images from this folder…";
      allow.addEventListener("mousedown", (e) => e.preventDefault());
      allow.addEventListener("click", (e) => {
        e.preventDefault();
        allowFolder(view).catch((err) => console.error("Shrike: image folder", err));
      });
      box.appendChild(allow);
    }
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

/** The placeholder's button: Rust shows the folder panel; a grant retries every image. */
export async function allowFolder(view: StateView): Promise<boolean> {
  if (!host) return false;
  const granted = await host.pickFolder(getDocumentPath(view.state));
  if (granted !== null) view.dispatch({ effects: retryImages.of(null) });
  return granted !== null;
}

/** What `ref` shows as, given the field: a URL, a placeholder code, or "loading". */
function statusOf(v: Images, ref: ImageRef): ImageStatus | "loading" {
  const kind = kindOf(ref.resolved, v.path);
  if (kind === "local") return v.status.get(ref.src) ?? "loading";
  const message = kind === "untitled" ? "Save the document to show its images." : kind === "remote" ? "Remote images are not loaded." : "Only local images are shown.";
  return { ok: false, code: kind, message };
}

const linesOf = (state: EditorState, from: number, to: number) => ({ from: state.doc.lineAt(from).from, to: state.doc.lineAt(to).to });

export function buildImageDecorations(state: EditorState): DecorationSet {
  const v = state.field(imageField);
  const revealed = state.facet(revealedRanges);
  const out: Range<Decoration>[] = [];
  for (let it = v.images.iter(); it.value; it.next()) {
    const { from, to, value } = it;
    const s = statusOf(v, value);
    const active = isActive(state, revealed, linesOf(state, from, to));
    if (s !== "loading" && s.ok) {
      if (!active) out.push(Decoration.replace({ widget: new ImageWidget(s.url, value.alt, value.src) }).range(from, to));
    } else if (s !== "loading" || !active) {
      // (Loading on the active line: not requested while being typed, so no "Loading…" there.)
      const placeholder = s === "loading" ? new Placeholder("loading", "") : new Placeholder(s.code, s.message);
      out.push(Decoration.widget({ widget: placeholder, side: 1 }).range(to));
    }
  }
  return Decoration.set(out, true);
}

const imageDecorations = EditorView.decorations.compute([imageField, "selection", revealedRanges], buildImageDecorations);

const asStatus = (e: unknown): ImageStatus => {
  const err = e as { code?: unknown; message?: unknown } | null;
  return err && typeof err.code === "string" && (CODES as readonly string[]).includes(err.code)
    ? { ok: false, code: err.code as ImageCode, message: String(err.message ?? "") }
    : { ok: false, code: "failed", message: String(e) };
};

type LoadView = StateView & { visibleRanges: readonly { from: number; to: number }[] };

/** At most this many `load_image` calls at once (each may be a 20 MiB read). */
export const MAX_LOADS = 4;

/** `load_image` calls not yet settled, across epochs, document paths and plugin instances (a
 *  retry, a Save As or ⌘/ cancels no read already running). */
let outstanding = 0;
/** The last pass that found every slot taken: any finished load runs it again (while its view's
 *  `live`; a destroyed plugin forgets its own, so the old view isn't kept alive by it). */
let waiting: { live: () => boolean; run: () => void } | null = null;
/** Tests only: forget reads a test left pending forever (the count would carry into the next). */
export const resetLoads = () => void ((outstanding = 0), (waiting = null));

/** Request the local images in `view`'s visible ranges that have no result yet, at most
 *  `MAX_LOADS` reads outstanding in all, each resolved source once per epoch (`inflight` holds
 *  what this view requested: dedupe only; every spelling resolving to it when the read finishes
 *  gets the result). Images on the active line wait until the cursor leaves, so a path being
 *  typed isn't requested per keystroke. Remote and Untitled sources are never requested. Results
 *  are dispatched while `live()`; the cache keeps only the sources still in the document. */
export function loadVisible(view: LoadView, inflight: Set<string>, live: () => boolean): void {
  const { state } = view;
  const v = state.field(imageField);
  const { path, epoch } = v;
  imageCache.retainList(path, v.images, () => sources(v.images).resolved);
  waiting = null;
  const h = host;
  if (!h || path === null) return;
  const revealed = state.facet(revealedRanges);
  const prefix = `${epoch}\0${path}\0`;
  for (const { from, to } of view.visibleRanges) {
    v.images.between(from, to, (a, b, ref) => {
      const src = ref.resolved;
      const key = prefix + src;
      if (statusOf(v, ref) !== "loading" || inflight.has(key) || isActive(state, revealed, linesOf(state, a, b))) return;
      if (outstanding >= MAX_LOADS) {
        waiting = { live, run: () => void (live() && loadVisible(view, inflight, live)) };
        return false;
      }
      inflight.add(key);
      outstanding++;
      imageCache
        .load(h, path, src)
        .then((url): ImageStatus => ({ ok: true, url }), asStatus)
        .then((status) => {
          outstanding--;
          inflight.delete(key);
          if (live()) {
            const now = view.state.field(imageField);
            const spellings = new Set<string>();
            for (let it = now.images.iter(); it.value; it.next()) if (it.value.resolved === src) spellings.add(it.value.src);
            const effects = [...spellings].map((raw) => imageStatus.of({ epoch, path, src: raw, status }));
            if (effects.length) view.dispatch({ effects });
          }
          // A slot is free: the pass that found none runs again (this view's or another's).
          const next = waiting;
          waiting = null;
          next?.run();
        });
    });
  }
}

const imageLoader = ViewPlugin.fromClass(
  class {
    private inflight = new Set<string>();
    private alive = true;
    private readonly live = () => this.alive;
    constructor(view: EditorView) {
      loadVisible(view, this.inflight, this.live);
    }
    update(u: ViewUpdate) {
      if (u.viewportChanged || u.selectionSet || u.state.field(imageField) !== u.startState.field(imageField)) loadVisible(u.view, this.inflight, this.live);
    }
    destroy() {
      this.alive = false;
      if (waiting?.live === this.live) waiting = null;
    }
  },
);

/** The rendered view's images (inside the view-mode compartment, with `livePreview`). */
export const imagePreview: Extension = [imageField, imageDecorations, imageLoader];
