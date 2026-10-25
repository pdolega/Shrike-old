import { StateEffect, StateField, type ChangeDesc, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { invertedEffects } from "@codemirror/commands";
import type { ViewTarget } from "./bridge";

/** Agent edits stay visible until saved (spec "Agent edits are visible until saved"): `"text"` =
 *  inserted/replaced text (highlight), `"del"` = a pure deletion (zero-width ⌫ marker). */
export type MarkRange = { from: number; to: number; kind: "text" | "del" };
export type Mark = { id: number; ranges: MarkRange[] };
/** `retired`: per mark id, exactly the text (and deletion points) of that agent edit that a save
 *  wrote, mapped through later changes without ever absorbing text inserted after the save. A
 *  history replay of that id never marks it again; unsaved parts of the same edit (restored by
 *  undo) and every other id's marks are unaffected. */
type Marks = { marks: Mark[]; retired: readonly Mark[] };

/** The mapping rule shared with #13 sidecar entries: a range maps inward (from assoc +1, to
 *  assoc −1) and is null once empty (its text was deleted); a point maps with assoc −1 and
 *  persists. */
export function mapSpan(from: number, to: number, point: boolean, m: ChangeDesc): { from: number; to: number } | null {
  if (point) {
    const p = m.mapPos(from, -1);
    return { from: p, to: p };
  }
  const f = m.mapPos(from, 1);
  const t = m.mapPos(to, -1);
  return t > f ? { from: f, to: t } : null;
}

/** Text ranges map by [`mapSpan`] (dropped once a human deleted that agent text); a deletion
 *  point persists. */
function mapRanges(ranges: readonly MarkRange[], m: ChangeDesc): MarkRange[] {
  const out: MarkRange[] = [];
  for (const r of ranges) {
    const span = mapSpan(r.from, r.to, r.kind === "del", m);
    if (span) out.push({ ...span, kind: r.kind });
  }
  return out;
}

const mapMark = (v: Mark, m: ChangeDesc): Mark => ({ id: v.id, ranges: mapRanges(v.ranges, m) });

/** `span` minus `holes`. */
function cut(span: { from: number; to: number }, holes: readonly { from: number; to: number }[]): { from: number; to: number }[] {
  let pieces = [span];
  for (const h of holes)
    pieces = pieces.flatMap((p) => {
      if (h.to <= p.from || h.from >= p.to) return [p];
      const out: { from: number; to: number }[] = [];
      if (h.from > p.from) out.push({ from: p.from, to: h.from });
      if (h.to < p.to) out.push({ from: h.to, to: p.to });
      return out;
    });
  return pieces;
}

/** Saved ranges through a change: as marks map, but text the change inserted is never saved text —
 *  a saved span is split around every insertion inside it. */
function mapSaved(ranges: readonly MarkRange[], m: ChangeDesc): MarkRange[] {
  const inserted: { from: number; to: number }[] = [];
  m.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (toB > fromB) inserted.push({ from: fromB, to: toB });
  });
  return mapRanges(ranges, m).flatMap((r) => (r.kind === "del" ? [r] : cut(r, inserted).map((p) => ({ ...p, kind: "text" as const }))));
}

const mapSavedMarks = (v: readonly Mark[], m: ChangeDesc): Mark[] =>
  v.map((x) => ({ id: x.id, ranges: mapSaved(x.ranges, m) })).filter((x) => x.ranges.length > 0);

/** On the agent's own transaction (via the bridge's `effects`): mark `ranges` (new-doc coords). */
export const addAgentMarks = StateEffect.define<Mark>({ map: mapMark });
/** Replace an id's ranges; `[]` removes the id. */
export const setAgentMarks = StateEffect.define<Mark>({ map: mapMark });
/** After a successful save: these ranges (the marks of the agent edits in the written text) are
 *  saved text — clear their marks and never mark them again, e.g. when undo/redo across the save
 *  replays add/set (no inverse). Agent text not among them (undone, or deleted before the save
 *  and restored by undo) is still marked. */
export const retireAgentMarks = StateEffect.define<readonly Mark[]>({ map: mapSavedMarks });
/** The document became clean other than by saving: clear, retire nothing (no inverse). */
export const clearAgentMarks = StateEffect.define<null>();

let lastId = 0;
/** A fresh mark id. */
export function nextMarkId(): number {
  return ++lastId;
}

const marksOf = (state: EditorState): readonly Mark[] => state.field(agentMarks, false)?.marks ?? [];

/** Ids with marks in `state`: the agent edits whose text is in it. */
export function liveMarkIds(state: EditorState): number[] {
  return marksOf(state).map((m) => m.id);
}

/** The marks of `ids` in `state`. */
export function marksOfIds(state: EditorState, ids: readonly number[]): Mark[] {
  return marksOf(state).filter((m) => ids.includes(m.id));
}

/** `ranges` of mark `id` minus what was saved of that id: text cut around saved text, deletion
 *  points dropped where that id's deletion was saved. Other ids are never affected. */
function unretired(id: number, ranges: readonly MarkRange[], retired: readonly Mark[]): MarkRange[] {
  const saved = retired.filter((x) => x.id === id).flatMap((x) => x.ranges);
  if (saved.length === 0) return [...ranges];
  const holes = saved.filter((x) => x.kind === "text");
  return ranges.flatMap((r) =>
    r.kind === "del"
      ? saved.some((x) => x.kind === "del" && x.from === r.from) ? [] : [r]
      : cut(r, holes).map((p) => ({ ...p, kind: "text" as const })),
  );
}

export const agentMarks = StateField.define<Marks>({
  create: () => ({ marks: [], retired: [] }),
  update(value, tr) {
    let { marks, retired } = value;
    if (tr.docChanged && marks.length) marks = marks.map((m) => mapMark(m, tr.changes));
    if (tr.docChanged && retired.length) retired = mapSavedMarks(retired, tr.changes);
    for (const e of tr.effects) {
      if (e.is(addAgentMarks) || e.is(setAgentMarks)) {
        const ranges = unretired(e.value.id, e.value.ranges, retired);
        marks = [...marks.filter((m) => m.id !== e.value.id), { id: e.value.id, ranges }];
      } else if (e.is(retireAgentMarks) && e.value.length) {
        const added = e.value;
        const known = (id: number, r: MarkRange) =>
          retired.some((x) => x.id === id && x.ranges.some((y) => y.kind === r.kind && y.from === r.from && y.to === r.to));
        const fresh = added.map((x) => ({ id: x.id, ranges: x.ranges.filter((r) => !known(x.id, r)) })).filter((x) => x.ranges.length > 0);
        if (fresh.length) retired = [...retired, ...fresh];
        marks = marks.map((m) => ({ id: m.id, ranges: unretired(m.id, m.ranges, added) }));
      } else if (e.is(clearAgentMarks)) marks = [];
    }
    // Filter only when needed, so a transaction that changes nothing keeps the same value (no
    // decoration rebuild per keystroke).
    if (marks.some((m) => m.ranges.length === 0)) marks = marks.filter((m) => m.ranges.length > 0);
    return marks === value.marks && retired === value.retired ? value : { marks, retired };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => decorations(v.marks)),
});

class DeletionMarker extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-agent-del";
    span.textContent = "⌫";
    span.title = "Deleted by an agent";
    return span;
  }
}

const textMark = Decoration.mark({ class: "cm-agent-edit" });
const delMark = Decoration.widget({ widget: new DeletionMarker(), side: -1 });

function decorations(marks: readonly Mark[]): DecorationSet {
  if (marks.length === 0) return Decoration.none;
  const out: Range<Decoration>[] = [];
  for (const m of marks) for (const r of m.ranges) out.push(r.kind === "del" ? delMark.range(r.from) : textMark.range(r.from, r.to));
  return Decoration.set(out, true);
}

/** Ties marks to undo history: undo restores the exact prior marks whenever text under or next to
 *  a mark changed, and undo of an agent edit removes exactly its marks. */
export const agentMarksHistory: Extension = invertedEffects.of((tr) => {
  if (!tr.docChanged && tr.effects.length === 0) return [];
  const field = tr.startState.field(agentMarks, false);
  const before = field?.marks ?? [];
  const prior = (id: number): Mark => before.find((m) => m.id === id) ?? { id, ranges: [] };
  const out: StateEffect<unknown>[] = [];
  // Retired ranges a change touched come back with the text on undo/redo (deleting saved agent
  // text and undoing never re-marks it). First, so add/set in the same transaction see them.
  if (tr.docChanged) {
    const touched = (field?.retired ?? [])
      .map((x) => ({ id: x.id, ranges: x.ranges.filter((r) => tr.changes.touchesRange(r.from, r.to)) }))
      .filter((x) => x.ranges.length > 0);
    if (touched.length) out.push(retireAgentMarks.of(touched));
  }
  const handled = new Set<number>();
  for (const e of tr.effects)
    if (e.is(addAgentMarks) || e.is(setAgentMarks)) {
      handled.add(e.value.id);
      out.push(setAgentMarks.of(prior(e.value.id)));
    }
  if (tr.docChanged)
    for (const m of before)
      if (!handled.has(m.id) && m.ranges.some((r) => tr.changes.touchesRange(r.from, r.to))) out.push(setAgentMarks.of(m));
  return out;
});

/** For `createEditorState`, after `history()`. */
export const agentMarksExtension: Extension = [agentMarks, agentMarksHistory];

export function hasAgentMarks(state: EditorState): boolean {
  return marksOf(state).length > 0;
}

/** Position order: by `from`, then `to` (a ⌫ point before text starting at the same place). */
export const cmp = (a: { from: number; to: number }, b: { from: number; to: number }) => a.from - b.from || a.to - b.to;

/** Every marked range, by position. */
export function markedRanges(state: EditorState): MarkRange[] {
  return marksOf(state).flatMap((m) => m.ranges).sort(cmp);
}

function jump(view: ViewTarget, pick: (ranges: MarkRange[], at: { from: number; to: number }) => MarkRange | undefined): boolean {
  const ranges = markedRanges(view.state);
  if (ranges.length === 0) return false;
  const r = pick(ranges, view.state.selection.main);
  if (!r) return false;
  view.dispatch({ selection: { anchor: r.from, head: r.to }, scrollIntoView: true });
  return true;
}

/** Edit → Next Agent Change: select the next mark after the selection (wraps). */
export function nextAgentChange(view: ViewTarget): boolean {
  return jump(view, (rs, at) => rs.find((r) => cmp(r, at) > 0) ?? rs[0]);
}

/** Edit → Previous Agent Change (wraps). */
export function previousAgentChange(view: ViewTarget): boolean {
  return jump(view, (rs, at) => [...rs].reverse().find((r) => cmp(r, at) < 0) ?? rs[rs.length - 1]);
}
