import { applyChanges, type ApplyError, type EditTarget } from "./bridge";
import { newEntryEffect, type SidecarEntry } from "./sidecar";

/** An AI rewrite of `[from, to)` (UTF-16 offsets of the text at `revision`) into `insert`, plus
 *  optionally a #13 entry over the inserted text recording what the rewrite replaced. */
export interface Rewrite {
  documentId: string;
  revision: number;
  from: number;
  to: number;
  insert: string;
  /** The entry's range is `[from, from + insert.length)` in the rewritten text. */
  entry?: Omit<SidecarEntry, "id" | "from" | "to">;
  /** Where the cursor ends, within `[from, from + insert.length]`; default: after the inserted text. */
  cursor?: number;
}

export type RewriteResult =
  | { ok: true; revision: number; entryId?: string }
  | { ok: false; code: ApplyError; message: string };

export const AI_USER_EVENT = "input.ai";

/** The one apply path for AI rewrites (#14 alternatives, #15): the #8 checks (frozen, busy,
 *  document id and revision, range), then the text change and the sidecar entry in ONE
 *  transaction — one undo group: undo restores the text (and the selection before it) and removes
 *  the entry, redo re-applies both. The cursor ends after the inserted text, so typing on appends
 *  to it. Any failure: nothing changes. */
export function applyRewrite(target: EditTarget, r: Rewrite): RewriteResult {
  if (r.from === r.to && r.insert === "") return { ok: false, code: "invalid_arguments", message: "nothing to rewrite" };
  let added: ReturnType<typeof newEntryEffect> = null;
  // A range outside the document: no entry to build, and `applyChanges` refuses it (its code).
  const inDoc = Number.isInteger(r.from) && Number.isInteger(r.to) && 0 <= r.from && r.from <= r.to && r.to <= target.state.doc.length;
  if (r.entry && inDoc) {
    const length = target.state.doc.length - (r.to - r.from) + r.insert.length;
    added = newEntryEffect({ ...r.entry, from: r.from, to: r.from + r.insert.length }, length);
    if (!added) return { ok: false, code: "invalid_arguments", message: "the sidecar entry is not valid" };
  }
  const res = applyChanges(target, r.documentId, r.revision, [{ from: r.from, to: r.to, insert: r.insert }], added ? [added.effect] : [], {
    userEvent: AI_USER_EVENT,
    selection: { anchor: r.cursor !== undefined && r.from <= r.cursor && r.cursor <= r.from + r.insert.length ? r.cursor : r.from + r.insert.length },
  });
  if (!res.ok) return res;
  return added ? { ok: true, revision: res.revision, entryId: added.id } : { ok: true, revision: res.revision };
}
