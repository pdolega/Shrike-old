import { EditorState, type Extension, type StateEffect } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { ViewTarget } from "./bridge";
import { occurrences } from "./agentEdits";
import { cmp, mapSpan } from "./agentMarks";
import { commitEntries, getEntries, newEntryEffect, setEntryEffect, sidecarField, type Entries, type Restorer, type SidecarEntry } from "./sidecar";

/** Dim (#16, docs/specs/2026-10-19-dim-design.md): passages marked tentative, rendered faded. A
 *  dim range is a #13 sidecar entry `{ kind: "dim", v: 1, from, to, data: { text } }`, `text` the
 *  covered text; it maps through changes and history with every sidecar entry (edges exclusive). */
export const DIM_KIND = "dim";
const DIM_V = 1;

export const NOTHING_TO_DIM = "Select some text to dim.";
export const READ_ONLY = "The document can't be changed now.";

type Span = { from: number; to: number };

const isDim = (e: SidecarEntry) => e.kind === DIM_KIND && e.v === DIM_V;
const blank = (s: string) => s.trim() === "";
const textOf = (e: SidecarEntry): unknown => (e.data as { text?: unknown } | null)?.text;

function dims(state: EditorState): SidecarEntry[] {
  return getEntries(state).filter(isDim);
}

/** Spans sorted and merged, also those that only meet (`a.to === b.from`). */
export function union(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort(cmp)) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}

/** The dimmed text, as merged spans in document order. */
export function dimRanges(state: EditorState): Span[] {
  return union(dims(state));
}

/** Edit › Dim on the main selection: fully dimmed → undim it; otherwise dim the selection merged
 *  with every dim range it overlaps or touches. One undo step. An empty or whitespace-only
 *  selection, or a frozen editor (quitting: its sidecar effects pass the change filter), changes
 *  nothing and `notify`s. */
export function toggleDim(view: ViewTarget, notify: (message: string) => void): boolean {
  const { state } = view;
  if (state.readOnly) {
    notify(READ_ONLY);
    return false;
  }
  const { from, to } = state.selection.main;
  if (blank(state.sliceDoc(from, to))) {
    notify(NOTHING_TO_DIM);
    return false;
  }
  const all = dims(state);
  const covered = union(all).some((s) => s.from <= from && s.to >= to);
  const effects: StateEffect<unknown>[] = [];
  const add = (span: Span) => {
    const text = state.sliceDoc(span.from, span.to);
    if (blank(text)) return;
    const made = newEntryEffect({ kind: DIM_KIND, v: DIM_V, ...span, data: { text } }, state.doc.length);
    if (made) effects.push(made.effect);
  };
  if (covered) {
    // Cut the selection out of every dim range overlapping it; remainders stay dimmed.
    for (const e of all)
      if (e.from < to && e.to > from) {
        effects.push(setEntryEffect.of({ id: e.id, entry: null }));
        if (e.from < from) add({ from: e.from, to: from });
        if (e.to > to) add({ from: to, to: e.to });
      }
  } else {
    const span = { from, to };
    for (const e of all)
      if (e.from <= to && e.to >= from) {
        effects.push(setEntryEffect.of({ id: e.id, entry: null }));
        span.from = Math.min(span.from, e.from);
        span.to = Math.max(span.to, e.to);
      }
    add(span);
  }
  commitEntries(view, effects);
  return true;
}

/** For each of `positions` (ascending), the occurrence of `needle` in `text` whose start is nearest
 *  it (ties: the earlier); -1 if none. One linear scan of `text` (KMP, overlapping occurrences
 *  included), two pointers over the positions, stopped once every position is placed. */
function nearestOccurrences(text: string, needle: string, positions: readonly number[]): number[] {
  const out: number[] = [];
  let prev = -1; // the last occurrence before positions[out.length]
  for (const i of occurrences(text, needle)) {
    if (out.length === positions.length) break;
    for (let p = positions[out.length]; out.length < positions.length && p <= i; p = positions[out.length])
      out.push(prev < 0 || i - p < p - prev ? i : prev);
    prev = i;
  }
  while (out.length < positions.length) out.push(prev);
  return out;
}

/** The occurrence of `needle` in `text` whose start is nearest `pos` (ties: the earlier); -1 if
 *  none. */
export function nearestOccurrence(text: string, needle: string, pos: number): number {
  return nearestOccurrences(text, needle, [pos])[0];
}

/** Most dims one load restores; the rest are dropped (counted in the notice). A planted sidecar
 *  (up to 8 MiB) must not freeze the open. */
export const MAX_RESTORED_DIMS = 10_000;
/** Characters one load may scan to re-anchor: each distinct text costs the document's length plus
 *  its own (one linear scan); dims whose text would need more are dropped. */
export const SEARCH_BUDGET = 1 << 25;

/** Dims read beside the file: kept where their text still is at their offsets (inside the
 *  document), else re-anchored to its nearest occurrence (repeats allowed), else dropped and
 *  counted (also when the text is missing, past `MAX_RESTORED_DIMS`, or past `SEARCH_BUDGET`). A
 *  dim with empty or whitespace-only text is dropped silently: nothing to fade, nothing lost. Dims that end up
 *  overlapping merge (the first id stays); an entry kept in place and not merged is the same
 *  object, so an unchanged sidecar loads as written. Near-linear: one scan per distinct text, one
 *  sort, one sweep. */
export const dimRestorer: Restorer = {
  kind: DIM_KIND,
  v: DIM_V,
  restore(entries, text) {
    const dropped: SidecarEntry[] = entries.slice(MAX_RESTORED_DIMS);
    const placed: SidecarEntry[] = [];
    const moving = new Map<string, SidecarEntry[]>(); // by text: entries not at their offsets
    for (const e of entries.slice(0, MAX_RESTORED_DIMS)) {
      const t = textOf(e);
      if (typeof t !== "string") dropped.push(e);
      else if (blank(t)) continue;
      else if (e.to <= text.length && text.slice(e.from, e.to) === t) placed.push(e);
      else {
        const same = moving.get(t);
        if (same) same.push(e);
        else moving.set(t, [e]);
      }
    }
    let budget = SEARCH_BUDGET;
    for (const [t, es] of moving) {
      const cost = text.length + t.length;
      if (budget < cost) {
        for (const e of es) dropped.push(e);
        continue;
      }
      budget -= cost;
      es.sort((a, b) => a.from - b.from);
      nearestOccurrences(text, t, es.map((e) => e.from)).forEach((at, i) => {
        if (at < 0) dropped.push(es[i]);
        else placed.push({ ...es[i], from: at, to: at + t.length });
      });
    }
    // Overlap only (not touching): a loaded sidecar's touching dims stay as written.
    placed.sort(cmp);
    const kept: SidecarEntry[] = [];
    let first: SidecarEntry | undefined;
    let end = 0;
    let n = 0;
    const flush = () => {
      if (first) kept.push(n === 1 ? first : { ...first, to: end, data: { text: text.slice(first.from, end) } });
    };
    for (const e of placed) {
      if (first && e.from < end) {
        end = Math.max(end, e.to);
        n++;
      } else {
        flush();
        [first, end, n] = [e, e.to, 1];
      }
    }
    flush();
    return { kept, dropped };
  },
};

/** A 53-bit string hash (cyrb53): a short key for content seen before, not a security check. */
function contentHash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Which dims a load dropped, as a short key (their ids and stored text, order-independent): the
 *  controller shows a removal notice once per path and key. */
export function droppedKey(gone: readonly SidecarEntry[]): string {
  const ids = gone.map((e) => [e.id, textOf(e) ?? null] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return contentHash(JSON.stringify(ids));
}

/** The notice after a load dropped `n` dims. */
export function droppedNotice(n: number): string {
  return n === 1
    ? "1 dimmed passage was removed: its text is no longer in the document."
    : `${n} dimmed passages were removed: their text is no longer in the document.`;
}

/** Entries as written (save, recovery snapshot): each dim's `text` is what it covers now; a dim
 *  covering only whitespace is not written. */
export function entriesForDisk(state: EditorState): Entries {
  const entries = getEntries(state);
  if (!entries.some(isDim)) return entries;
  const out: SidecarEntry[] = [];
  for (const e of entries) {
    if (!isDim(e)) {
      out.push(e);
      continue;
    }
    const text = state.sliceDoc(e.from, e.to);
    if (blank(text)) continue;
    const data = typeof e.data === "object" && e.data !== null && !Array.isArray(e.data) ? e.data : {};
    out.push({ ...e, data: { ...data, text } });
  }
  return out;
}

/** An edit that leaves a dim covering only whitespace removes it in the same transaction (undo
 *  restores it with the text). Only dims the change touches are checked, and never one the
 *  transaction sets itself: undo/redo restore an entry's exact prior range, which can differ from
 *  the old range mapped through the change (round 4, R4-01). */
const dropBlankDims: Extension = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged) return null;
  const effects: StateEffect<unknown>[] = [];
  let set: Set<string> | undefined; // ids the transaction's own effects set
  for (const e of getEntries(tr.startState)) {
    if (!isDim(e) || !tr.changes.touchesRange(e.from, e.to)) continue;
    set ??= new Set(tr.effects.flatMap((x) => (x.is(setEntryEffect) ? [x.value.id] : [])));
    if (set.has(e.id)) continue;
    const span = mapSpan(e.from, e.to, false, tr.changes);
    if (span && blank(tr.newDoc.sliceString(span.from, span.to))) effects.push(setEntryEffect.of({ id: e.id, entry: null }));
  }
  return effects.length ? { effects } : null;
});

const dimMark = Decoration.mark({ class: "cm-dim" });

/** One `cm-dim` mark per merged span (overlapping marks would fade twice). */
export function dimDecorations(state: EditorState): DecorationSet {
  return Decoration.set(dimRanges(state).map((s) => dimMark.range(s.from, s.to)));
}

/** For `createEditorState`: dims rendered in both view modes (outside the mode compartment). */
export const dimExtension: Extension = [EditorView.decorations.compute([sidecarField], dimDecorations), dropBlankDims];
