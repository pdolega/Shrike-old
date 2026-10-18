import { ChangeSet, StateField, type EditorState, type StateEffect, type TransactionSpec } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";

/** `id` is minted on New and Open; `revision` counts text changes (human or agent) under that id. */
export interface DocIdentity {
  id: string;
  revision: number;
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

export const AGENT_USER_EVENT = "input.mcp";

export const newDocumentId = (): string => crypto.randomUUID();

// Lives in the editor state, so the revision moves with the doc in the same transaction:
// nothing runs on the keystroke path beyond this field's update.
const identityField = StateField.define<DocIdentity>({
  create: () => ({ id: newDocumentId(), revision: 0 }),
  update: (v, tr) => (tr.docChanged ? { id: v.id, revision: v.revision + 1 } : v),
});

/** Extension for `createEditorState`. Default: a fresh document (new id, revision 0). Reload (#10)
 *  and recovery (#11) pass the kept id and a revision past the high-water mark. */
export const documentIdentity = (init?: DocIdentity) => (init ? identityField.init(() => init) : identityField);

export function getIdentity(state: EditorState): DocIdentity {
  return state.field(identityField);
}

export function readDocument(state: EditorState): DocIdentity & { text: string } {
  return { ...getIdentity(state), text: state.doc.toString() };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

function badOffset(state: EditorState, pos: number): boolean {
  if (pos < 0 || pos > state.doc.length) return true;
  if (pos === 0 || pos === state.doc.length) return false;
  const pair = state.sliceDoc(pos - 1, pos + 1);
  return isHigh(pair.charCodeAt(0)) && isLow(pair.charCodeAt(1));
}

/** No lone surrogates (String.isWellFormed is ES2024; the build targets ES2022 / Safari 16). */
function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isLow(c)) return false;
    if (isHigh(c)) {
      if (!isLow(text.charCodeAt(i + 1))) return false;
      i++;
    }
  }
  return true;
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
    if (!wellFormed(c.insert)) return fail("invalid_arguments", `change ${i}: insert has a lone surrogate`);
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
  const sorted = changes.map(({ from, to, insert }) => ({ from, to, insert })).sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < sorted.length; i++)
    if (sorted[i].from < sorted[i - 1].to)
      return fail("overlapping_edits", `[${sorted[i - 1].from}, ${sorted[i - 1].to}) and [${sorted[i].from}, ${sorted[i].to}) overlap`);
  const set = state.changes(sorted);
  // A leading U+FEFF would be taken for a BOM on save/reopen (doc.ts); elsewhere it is plain text.
  if (set.apply(state.doc).sliceString(0, 1) === "\uFEFF")
    return fail("invalid_arguments", "the document would start with U+FEFF (read as a byte order mark)");
  return set;
}

/** Apply `changes` (pre-edit coordinates, any order, touching allowed) plus `effects` as one
 *  transaction and one undo step that never merges with human edits. Any failure: no mutation. */
export function applyChanges(
  target: EditTarget,
  documentId: string,
  revision: number,
  changes: readonly Change[],
  effects?: readonly StateEffect<unknown>[],
): ApplyResult {
  const set = check(target, documentId, revision, changes);
  if (!(set instanceof ChangeSet)) return set;
  // No text change (only empty inserts): nothing to dispatch, not even effects (a mark over no
  // change means nothing), so history isn't split and the revision stays.
  if (set.empty) return { ok: true, revision };
  target.dispatch({
    changes: set,
    effects: effects ? [...effects] : undefined,
    annotations: isolateHistory.of("full"),
    userEvent: AGENT_USER_EVENT,
    scrollIntoView: false,
  });
  return { ok: true, revision: getIdentity(target.state).revision };
}
