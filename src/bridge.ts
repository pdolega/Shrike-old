import { ChangeSet, StateEffect, StateField, codePointAt, codePointSize, type EditorState, type TransactionSpec } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { BOM } from "./doc";
import { LONE_SURROGATE } from "./ai";

/** `id` is minted on New and Open; `revision` counts text changes (human or agent) under that id. */
export interface DocIdentity {
  id: string;
  revision: number;
}

/** Identity plus the #11 `generation`: bumps on any persisted change, text or sidecar payload
 *  (#13), and orders recovery snapshots. `revision` bumps only on text changes, so a payload-only
 *  change never makes an agent's revision stale. */
export interface Persisted extends DocIdentity {
  generation: number;
}

/** A replacement of `[from, to)` in UTF-16 offsets of the in-memory (`\n`-only, BOM-free) doc. */
export interface Change {
  from: number;
  to: number;
  insert: string;
}

export type ApplyError =
  | "closing"
  | "busy"
  | "invalid_arguments"
  | "wrong_document"
  | "stale_revision"
  | "out_of_range"
  | "overlapping_edits";
export type ApplyResult = { ok: true; revision: number } | { ok: false; code: ApplyError; message: string };

/** What the bridge edits: an EditorView, or anything else holding the current state.
 *  `isBusy`: true while a controller action (prompt, dialog, load, save) runs or is queued. */
export interface EditTarget {
  readonly state: EditorState;
  dispatch(spec: TransactionSpec): void;
  isBusy(): boolean;
}

/** What editor commands outside the bridge need: the current state and a dispatch. */
export type ViewTarget = Pick<EditTarget, "state" | "dispatch">;

export const AGENT_USER_EVENT = "input.mcp";

// Lives in the editor state, so the revision moves with the doc in the same transaction:
// nothing runs on the keystroke path beyond this field's update.
const identityField = StateField.define<DocIdentity>({
  create: () => ({ id: crypto.randomUUID(), revision: 0 }),
  update: (v, tr) => (tr.docChanged ? { id: v.id, revision: v.revision + 1 } : v),
});

/** #13 hook: the sidecar payload changed (dispatch it with the change). Bumps the generation,
 *  not the revision, so the change is snapshotted without invalidating agents' revisions. */
export const payloadChanged = StateEffect.define<null>();

/** The document's path/baseline changed under unsaved edits (#11: a save completed while the
 *  user typed). Bumps the generation so the next snapshot, with the new path and baseline, orders
 *  above one taken with the old ones. */
export const metadataChanged = StateEffect.define<null>();

const generationField = StateField.define<number>({
  create: () => 0,
  update: (g, tr) => (tr.docChanged || tr.effects.some((e) => e.is(payloadChanged) || e.is(metadataChanged)) ? g + 1 : g),
});

/** Extension for `createEditorState`. Default: a fresh document (new id, revision and generation
 *  0). Reload (#10) passes the kept id and values past the high-water; recovery (#11) the
 *  snapshot's. */
export const documentIdentity = (init?: Persisted) =>
  init
    ? [identityField.init(() => ({ id: init.id, revision: init.revision })), generationField.init(() => init.generation)]
    : [identityField, generationField];

export function getIdentity(state: EditorState): DocIdentity {
  return state.field(identityField);
}

export function getGeneration(state: EditorState): number {
  return state.field(generationField);
}

export function getPersisted(state: EditorState): Persisted {
  return { ...state.field(identityField), generation: state.field(generationField) };
}

export function readDocument(state: EditorState): DocIdentity & { text: string } {
  return { ...getIdentity(state), text: state.doc.toString() };
}

/** Outside the doc, or between the two halves of a surrogate pair. */
function badOffset(state: EditorState, pos: number): boolean {
  if (pos < 0 || pos > state.doc.length) return true;
  const around = state.sliceDoc(pos - 1, pos + 1);
  return around.length === 2 && codePointSize(codePointAt(around, 0)) === 2;
}


const fail = (code: ApplyError, message: string): ApplyResult => ({ ok: false, code, message });

/** Validate everything against the current state; returns the change set to dispatch, or the error. */
function check(target: EditTarget, documentId: string, revision: number, changes: readonly Change[]): ApplyResult | ChangeSet {
  const state = target.state;
  if (state.readOnly) return fail("closing", "the editor is frozen");
  if (target.isBusy()) return fail("busy", "another action is in progress");
  if (changes.length === 0) return fail("invalid_arguments", "no changes");
  for (const [i, c] of changes.entries()) {
    // Inserts must already be in the doc's form (doc.ts): `\n`-only. Defense in depth: #9
    // normalizes agent text (\r\n, \r → \n) before calling.
    if (typeof c.insert !== "string") return fail("invalid_arguments", `change ${i}: insert is not a string`);
    if (c.insert.includes("\r")) return fail("invalid_arguments", `change ${i}: insert contains \\r`);
    if (LONE_SURROGATE.test(c.insert)) return fail("invalid_arguments", `change ${i}: insert has a lone surrogate`);
    if (!Number.isInteger(c.from) || !Number.isInteger(c.to)) return fail("invalid_arguments", `change ${i}: offsets must be integers`);
  }
  const cur = getIdentity(state);
  if (documentId !== cur.id) return fail("wrong_document", "the open document was replaced since it was read");
  if (revision !== cur.revision) return fail("stale_revision", `document changed since revision ${revision}; current revision is ${cur.revision}`);
  for (const [i, c] of changes.entries())
    if (badOffset(state, c.from) || badOffset(state, c.to) || c.from > c.to)
      return fail("out_of_range", `change ${i}: [${c.from}, ${c.to}) is not a range of the document (length ${state.doc.length})`);
  // Any input order: stable sort by (from, to), so an insert at a replacement's start goes before
  // it and equal insertion points keep input order; then only real overlaps fail (touching is fine).
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < sorted.length; i++)
    if (sorted[i].from < sorted[i - 1].to)
      return fail("overlapping_edits", `[${sorted[i - 1].from}, ${sorted[i - 1].to}) and [${sorted[i].from}, ${sorted[i].to}) overlap`);
  const set = state.changes(sorted);
  // A leading U+FEFF would be taken for a BOM on save/reopen (doc.ts); elsewhere it is plain text.
  if (set.apply(state.doc).sliceString(0, 1) === BOM)
    return fail("invalid_arguments", "the document would start with U+FEFF (read as a byte order mark)");
  return set;
}

/** Apply `changes` (pre-edit coordinates, any order, touching allowed) plus `effects` as one
 *  transaction and one undo step that never merges with human edits. Any failure: no mutation.
 *  `userEvent`: who made the edit (agents by default; #14 AI rewrites pass `input.ai`).
 *  `selection`: the selection after the edit (post-edit coordinates); default: mapped through it. */
export function applyChanges(
  target: EditTarget,
  documentId: string,
  revision: number,
  changes: readonly Change[],
  effects?: readonly StateEffect<unknown>[],
  { userEvent = AGENT_USER_EVENT, selection }: { userEvent?: string; selection?: { anchor: number; head?: number } } = {},
): ApplyResult {
  const set = check(target, documentId, revision, changes);
  if (!(set instanceof ChangeSet)) return set;
  // No text change (only empty inserts): nothing to dispatch, not even effects (a mark over no
  // change means nothing), so history isn't split and the revision stays.
  if (set.empty) return { ok: true, revision };
  target.dispatch({
    changes: set,
    selection,
    effects,
    annotations: isolateHistory.of("full"),
    userEvent,
    scrollIntoView: false,
  });
  return { ok: true, revision: getIdentity(target.state).revision };
}
