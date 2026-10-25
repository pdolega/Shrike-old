import { EditorState, StateEffect, StateField, type ChangeDesc, type Extension } from "@codemirror/state";
import { invertedEffects, isolateHistory } from "@codemirror/commands";
import { payloadChanged, type ViewTarget } from "./bridge";
import { mapSpan } from "./agentMarks";

/** Non-markdown document state (#13, docs/specs/2026-10-19-sidecar-design.md), saved in the
 *  sidecar file. `kind`: the consumer (#14 alternatives, #16 dim, …); `v`: that kind's schema
 *  version; `[from, to)`: UTF-16 offsets in the editor's text; `data`: any JSON. This layer never
 *  interprets kind, v or data: entries no consumer knows are kept and written back as they are. */
export interface SidecarEntry {
  readonly id: string;
  readonly kind: string;
  readonly v: number;
  readonly from: number;
  readonly to: number;
  readonly data: unknown;
}

export type Entries = readonly SidecarEntry[];

/** Rust `SidecarRead`: what `read_file` / `open_file` found beside the document. */
export type SidecarRead =
  | { status: "none" }
  | { status: "loaded"; entries: unknown }
  | { status: "stale"; entries: unknown }
  | { status: "unreadable"; reason: string }
  | { status: "newer"; version: number };

/** The #9 agent-mark rule (`mapSpan`): a non-empty range maps inward and its entry is removed
 *  once the range is deleted; a point persists. Null: removed; unmoved: the same object. */
function mapEntry(e: SidecarEntry, m: ChangeDesc): SidecarEntry | null {
  const span = mapSpan(e.from, e.to, e.from === e.to, m);
  if (!span) return null;
  return span.from === e.from && span.to === e.to ? e : { ...e, ...span };
}

/** Upsert `entry` (new-doc coordinates) under `id`, or remove `id` (`entry` null). */
export const setEntryEffect = StateEffect.define<{ id: string; entry: SidecarEntry | null }>({
  map: (v, m) => ({ id: v.id, entry: v.entry && mapEntry(v.entry, m) }),
});

/** Entries keep their identity through changes that don't move them, and the array its identity
 *  when nothing changed (no work per keystroke beyond the map). */
export const sidecarField = StateField.define<Entries>({
  create: () => [],
  update(entries, tr) {
    let out = entries;
    if (tr.docChanged && out.length) {
      const mapped: SidecarEntry[] = [];
      for (const e of out) {
        const m = mapEntry(e, tr.changes);
        if (m) mapped.push(m);
      }
      if (mapped.length !== out.length || mapped.some((e, i) => e !== out[i])) out = mapped;
    }
    // Through a map by id, so a transaction setting many entries (undo of a bulk delete) is linear.
    let byId: Map<string, SidecarEntry> | undefined;
    for (const e of tr.effects)
      if (e.is(setEntryEffect)) {
        byId ??= new Map(out.map((x) => [x.id, x]));
        byId.delete(e.value.id); // an upsert moves to the end
        if (e.value.entry) byId.set(e.value.id, e.value.entry);
      }
    return byId ? [...byId.values()] : out;
  },
});

/** Ties entries to undo history: undo of an add/update/remove restores the prior entry, and undo
 *  of a text change that touched an entry (e.g. deleted its range) restores it exactly. */
const sidecarHistory: Extension = invertedEffects.of((tr) => {
  if (!tr.docChanged && tr.effects.length === 0) return [];
  const before = tr.startState.field(sidecarField, false) ?? [];
  let byId: Map<string, SidecarEntry> | undefined; // built once, only if needed
  const prior = (id: string) => setEntryEffect.of({ id, entry: (byId ??= new Map(before.map((x) => [x.id, x]))).get(id) ?? null });
  const handled = new Set<string>();
  const out: StateEffect<unknown>[] = [];
  for (const e of tr.effects)
    if (e.is(setEntryEffect) && !handled.has(e.value.id)) {
      handled.add(e.value.id);
      out.push(prior(e.value.id));
    }
  if (tr.docChanged)
    for (const x of before) if (!handled.has(x.id) && tr.changes.touchesRange(x.from, x.to)) out.push(prior(x.id));
  return out;
});

/** Every transaction changing entries — an API call, undo, redo — moves the #11 generation, so
 *  recovery snapshots it; the #8 text revision stays. */
const bumpsGeneration: Extension = EditorState.transactionExtender.of((tr) =>
  tr.effects.some((e) => e.is(setEntryEffect)) ? { effects: payloadChanged.of(null) } : null,
);

/** For `createEditorState`, after `history()`; `init`: the entries loaded with the document. */
export const sidecarExtension = (init: Entries = []): Extension => [
  init.length ? sidecarField.init(() => init) : sidecarField,
  sidecarHistory,
  bumpsGeneration,
];

export function getEntries(state: EditorState): Entries {
  return state.field(sidecarField, false) ?? [];
}

export function getEntry(state: EditorState, id: string): SidecarEntry | undefined {
  return getEntries(state).find((e) => e.id === id);
}

/** Same entries by value: same ids with the same kind, v, range and data (order-independent). */
export function entriesEqual(a: Entries, b: Entries): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const byId = new Map(b.map((e) => [e.id, e]));
  return a.every((x) => {
    const y = byId.get(x.id);
    return y !== undefined && (x === y || (x.kind === y.kind && x.v === y.v && x.from === y.from && x.to === y.to &&
      (x.data === y.data || JSON.stringify(x.data) === JSON.stringify(y.data))));
  });
}

const MAX_ID = 128;

/** The one validity rule for an entry, from the API or from a sidecar file / snapshot: what the
 *  API accepts, a load keeps. */
function validEntry(e: Partial<SidecarEntry> | null, docLength: number): e is SidecarEntry {
  return typeof e === "object" && e !== null &&
    typeof e.id === "string" && e.id.length > 0 && e.id.length <= MAX_ID &&
    typeof e.kind === "string" && e.kind.length > 0 &&
    Number.isInteger(e.v) && Number.isInteger(e.from) && Number.isInteger(e.to) &&
    0 <= e.from! && e.from! <= e.to! && e.to! <= docLength;
}

/** Entries from untrusted JSON (a sidecar file, a recovery snapshot) for a doc of `docLength`.
 *  A structurally invalid or out-of-range entry is dropped (logged); a later duplicate id wins. */
export function parseEntries(raw: unknown, docLength: number): Entries {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, SidecarEntry>();
  for (const x of raw as unknown[]) {
    const e = x as Partial<SidecarEntry> | null;
    if (!validEntry(e, docLength)) {
      console.warn("Shrike: dropped an invalid sidecar entry", x);
      continue;
    }
    byId.delete(e.id);
    byId.set(e.id, { id: e.id, kind: e.kind, v: e.v, from: e.from, to: e.to, data: e.data ?? null });
  }
  return [...byId.values()];
}

/** A kind whose entries find their place again by content (#16 dim): `restore` gets that kind's
 *  entries (version `v`) as read, offsets unchecked, and returns those it placed in `text` (valid
 *  ranges) and those it dropped. */
export interface Restorer {
  readonly kind: string;
  readonly v: number;
  restore(entries: readonly SidecarEntry[], text: string): { kept: SidecarEntry[]; dropped: SidecarEntry[] };
}

/** Entries to install from what was read beside the file `text`, and how many each restorer
 *  dropped (by kind). `loaded`: restorer kinds are restored (placed by their content), the rest
 *  kept as read. `stale` (the markdown changed elsewhere): only restorer kinds come back; every
 *  other entry is dropped, its offsets no longer meaning anything. Unreadable/newer: none. */
export function entriesFromDisk(
  read: SidecarRead | undefined,
  text: string,
  restorers: readonly Restorer[] = [],
): { entries: Entries; dropped: Record<string, SidecarEntry[]> } {
  const dropped: Record<string, SidecarEntry[]> = {};
  if (!read || read.status === "none") return { entries: [], dropped };
  if (read.status !== "loaded" && read.status !== "stale") {
    // Kept on disk: unreadable/newer are never overwritten.
    console.warn("Shrike: sidecar not loaded", read);
    return { entries: [], dropped };
  }
  // One pass: each entry to its restorer, or to the rest. No spreads: up to 8 MiB of entries.
  const byRestorer = new Map<Restorer, SidecarEntry[]>();
  const others: SidecarEntry[] = [];
  for (const e of parseEntries(read.entries, Number.MAX_SAFE_INTEGER)) { // ranges checked below
    const r = restorers.find((x) => x.kind === e.kind && x.v === e.v);
    if (!r) others.push(e);
    else if (byRestorer.has(r)) byRestorer.get(r)!.push(e);
    else byRestorer.set(r, [e]);
  }
  const entries: SidecarEntry[] = [];
  for (const r of restorers) {
    const mine = byRestorer.get(r);
    if (!mine) continue;
    const { kept, dropped: gone } = r.restore(mine, text);
    for (const e of kept) if (validEntry(e, text.length)) entries.push(e);
    if (gone.length) dropped[r.kind] = dropped[r.kind]?.concat(gone) ?? gone;
  }
  if (read.status === "stale") {
    if (others.length) console.warn("Shrike: dropped sidecar entries written for other text", others);
  } else
    for (const e of others) {
      if (validEntry(e, text.length)) entries.push(e);
      else console.warn("Shrike: dropped an invalid sidecar entry", e);
    }
  return { entries, dropped };
}


let lastId = 0;
/** A fresh entry id: unique per document (time + counter + random, no collisions across sessions). */
function nextEntryId(): string {
  return `${Date.now().toString(36)}-${(++lastId).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Each API call is its own undo step: `effects` (several for a kind's compound change, #16 dim
 *  toggle) in one transaction. */
export const commitEntries = (view: ViewTarget, effects: StateEffect<unknown> | readonly StateEffect<unknown>[]) =>
  view.dispatch({ effects, annotations: isolateHistory.of("full"), userEvent: "sidecar", scrollIntoView: false });

/** A new entry under a fresh id, as the effect that adds it (to bundle with a text change), for
 *  a document of `docLength` (after that change); null if it isn't valid (empty kind, non-integer
 *  v, range not in the document). */
export function newEntryEffect(entry: Omit<SidecarEntry, "id">, docLength: number): { id: string; effect: StateEffect<unknown> } | null {
  const id = nextEntryId();
  const next = { ...entry, id, data: entry.data ?? null };
  if (!validEntry(next, docLength)) return null;
  return { id, effect: setEntryEffect.of({ id, entry: next }) };
}

/** Add an entry over `[from, to)`; returns its id, or null if it isn't valid (empty kind,
 *  non-integer v, range not in the document). */
export function addEntry(view: ViewTarget, entry: Omit<SidecarEntry, "id">): string | null {
  const added = newEntryEffect(entry, view.state.doc.length);
  if (!added) return null;
  commitEntries(view, added.effect);
  return added.id;
}

/** Change an entry's v, range or data; false if there is no such entry or the result isn't valid. */
export function updateEntry(view: ViewTarget, id: string, patch: Partial<Omit<SidecarEntry, "id" | "kind">>): boolean {
  const cur = getEntry(view.state, id);
  if (!cur) return false;
  const next = { ...cur, ...patch, id, data: (patch.data === undefined ? cur.data : patch.data) ?? null };
  if (!validEntry(next, view.state.doc.length)) return false;
  commitEntries(view, setEntryEffect.of({ id, entry: next }));
  return true;
}

/** Remove an entry; false if there is none. */
export function removeEntry(view: ViewTarget, id: string): boolean {
  if (!getEntry(view.state, id)) return false;
  commitEntries(view, setEntryEffect.of({ id, entry: null }));
  return true;
}
