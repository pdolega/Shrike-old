import type { EditorState, TransactionSpec } from "@codemirror/state";
import { applyChanges, getIdentity, type Change } from "./bridge";
import { addAgentMarks, nextMarkId, type MarkRange } from "./agentMarks";
import { insertedRanges, prefixBytes, prefixUnits, readWindow, resolveEdits, stringBytes, wellFormed, type AgentEdit } from "./agentEdits";
import type { AgentOpen } from "./controller";
import type { SidecarRead } from "./sidecar";

// Limits shared with src-tauri/src/mcp/types.rs.
export const GET_DEFAULT = 16_000;
export const GET_RESULT_MAX_BYTES = 12_000;
export const MAX_RANGES = 100;
export const MAIN_TEXT_MAX = 2_000;
const COMPOSITION_WAIT_MS = 1_000;
/** The most one character takes in serde_json: a C0 control as `\u00XX`. */
const MAX_CHAR_BYTES = 6;
const utf8 = new TextEncoder();

export type Op = "get_document" | "edit_document" | "open_file";
export type McpRequest = { reqId: number; op: Op; args: unknown; deadlineMs: number };
export type McpError = { code: string; message: string; retryable: boolean };
export type McpReply = { ok: true; value: unknown } | { ok: false; error: McpError };

/** The spec's error table, "Retryable" column (same as types.rs). */
const RETRYABLE = new Set(["not_running", "not_approved", "busy", "stale_revision", "dirty", "user_cancelled"]);

/** What the handler needs: the editor view and the document controller. */
export interface Deps {
  view: { readonly state: EditorState; dispatch(spec: TransactionSpec): void; readonly composing: boolean };
  controller: {
    readonly path: string | null;
    isBusy(): boolean;
    isClosing(): boolean;
    isDirty(): boolean;
    openForAgent(path: string, text: string, baseline: string, deadlineMs: number, now?: () => number, sidecar?: SidecarRead): AgentOpen;
  };
  /** Resolves when IME composition ends, or after `ms`. */
  compositionEnd(ms: number): Promise<void>;
}

class Fail extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const fail = (code: string, message: string): never => {
  throw new Fail(code, message);
};

/** `closing` first, then `busy`, for every op. */
function checkState(deps: Deps): void {
  if (deps.controller.isClosing() || deps.view.state.readOnly) fail("closing", "Shrike is quitting");
  if (deps.controller.isBusy()) fail("busy", "another action is in progress in Shrike (a dialog, load or save); retry shortly");
}

function checkDeadline(deadlineMs: number, now: () => number): void {
  if (now() > deadlineMs) fail("busy", "Shrike didn't get to the request in time; retry");
}

function checkIdentity(state: EditorState, documentId: string, revision: number): void {
  const cur = getIdentity(state);
  if (documentId !== cur.id) fail("wrong_document", "the open document was replaced since it was read; call get_document from 0");
  if (revision !== cur.revision)
    fail("stale_revision", `the document changed since revision ${revision}; current revision is ${cur.revision}. Call get_document again`);
}

type GetArgs = { from?: number; maxLength?: number; documentId?: string; revision?: number };

function getDocument(deps: Deps, args: GetArgs, deadlineMs: number, now: () => number): unknown {
  checkState(deps);
  checkDeadline(deadlineMs, now);
  const state = deps.view.state;
  if (args.documentId !== undefined && args.revision !== undefined) checkIdentity(state, args.documentId, args.revision);
  const { id, revision } = getIdentity(state);
  const doc = state.doc;
  const sel = state.selection;
  const main = sel.main;
  const others = sel.ranges.filter((_, i) => i !== sel.mainIndex);
  const ranges = [main, ...others].slice(0, MAX_RANGES).map((r) => ({ anchor: r.anchor, head: r.head }));
  // Only what mainText can use (+1 unit, so a pair at the cap is seen whole), not the whole selection.
  const mainHead = doc.sliceString(main.from, Math.min(main.to, main.from + MAIN_TEXT_MAX + 1));
  const from = args.from ?? 0;
  const result = {
    documentId: id,
    revision,
    path: deps.controller.path,
    dirty: deps.controller.isDirty(),
    length: doc.length,
    from,
    to: from,
    hasMore: false,
    text: "",
    selection: { rangeCount: sel.ranges.length, ranges, mainText: "", mainTextTruncated: true },
  };
  // Sizes at their largest, whatever the final values: `to` at `length` (most digits) and every
  // boolean `false` (one byte longer than `true`).
  const bytes = (r: typeof result) =>
    utf8.encode(JSON.stringify({ ...r, to: doc.length, hasMore: false, selection: { ...r.selection, mainTextTruncated: false } })).length;
  // mainText (≤ 2 000 units) gets what's left after the metadata and room for one whole document
  // character, so the result stays within the bound even for an all-escapes selection.
  const meta = bytes(result);
  const mainText = prefixBytes(wellFormed(prefixUnits(mainHead, MAIN_TEXT_MAX)), GET_RESULT_MAX_BYTES - meta - MAX_CHAR_BYTES);
  result.selection.mainText = mainText;
  result.selection.mainTextTruncated = mainText.length < main.to - main.from;
  const fixed = meta + stringBytes(mainText); // serde-exact, as JSON.stringify for well-formed text
  const window = readWindow(doc, from, args.maxLength ?? GET_DEFAULT, GET_RESULT_MAX_BYTES - fixed);
  if ("code" in window) return fail(window.code, window.message);
  return { ...result, to: window.to, hasMore: window.to < doc.length, text: window.text };
}

type EditArgs = { documentId: string; revision: number; edits: AgentEdit[] };

async function editDocument(deps: Deps, args: EditArgs, deadlineMs: number, now: () => number): Promise<unknown> {
  // `closing` wins over everything, the IME wait included (checked again after it).
  checkState(deps);
  if (deps.view.composing) {
    // Dispatching mid-composition breaks the IME: wait for it to end (≤ 1 s, never past the deadline).
    await deps.compositionEnd(Math.max(0, Math.min(COMPOSITION_WAIT_MS, deadlineMs - now())));
    checkState(deps); // quitting may have begun during the wait: `closing`, not `busy`
    if (deps.view.composing) fail("busy", "the user is composing text (IME); retry shortly");
  }
  // From here on (state checked above, after the only await), one synchronous block up to the
  // dispatch: nothing can interleave.
  const state = deps.view.state;
  checkIdentity(state, args.documentId, args.revision);
  const changes = resolveEdits(state.doc, args.edits);
  if ("code" in changes) return fail(changes.code, changes.message);
  checkDeadline(deadlineMs, now);
  const ranges = insertedRanges(changes);
  const marks = markRanges(changes, ranges);
  const effects = marks.length ? [addAgentMarks.of({ id: nextMarkId(), ranges: marks })] : [];
  const target = { get state() { return deps.view.state; }, dispatch: (s: TransactionSpec) => deps.view.dispatch(s), isBusy: () => deps.controller.isBusy() };
  const r = applyChanges(target, args.documentId, args.revision, changes, effects);
  if (!r.ok) return fail(r.code, r.message);
  return { documentId: args.documentId, revision: r.revision, ranges };
}

/** Marks for the agent's transaction: inserted text highlighted, a pure deletion as a ⌫ point. */
function markRanges(changes: readonly Change[], ranges: readonly { from: number; to: number }[]): MarkRange[] {
  const out: MarkRange[] = [];
  changes.forEach((c, i) => {
    const r = ranges[i];
    if (c.insert.length > 0) out.push({ from: r.from, to: r.to, kind: "text" });
    else if (c.to > c.from) out.push({ from: r.from, to: r.from, kind: "del" });
  });
  return out;
}

type OpenArgs = { path: string; text: string; baseline: string; sidecar?: SidecarRead };

function openFile(deps: Deps, args: OpenArgs, deadlineMs: number, now: () => number): unknown {
  const outcome = deps.controller.openForAgent(args.path, args.text, args.baseline, deadlineMs, now, args.sidecar);
  switch (outcome) {
    case "closing":
      return fail("closing", "Shrike is quitting");
    case "busy":
      return fail("busy", "another action is in progress in Shrike (a dialog, load or save); retry shortly");
    case "dirty":
      return fail("dirty", "the open document has unsaved changes; ask the user to save or discard them in Shrike, then retry");
  }
  const { id, revision } = getIdentity(deps.view.state);
  return { documentId: id, revision, path: deps.controller.path ?? args.path, length: deps.view.state.doc.length, alreadyOpen: outcome === "already_open" };
}

/** Never throws: every request gets exactly one reply; an exception → `internal` (no mutation
 *  happens after the single dispatch/load, so an exception means nothing changed). */
export async function handleRequest(req: McpRequest, deps: Deps, now: () => number = Date.now): Promise<McpReply> {
  try {
    let value: unknown;
    switch (req.op) {
      case "get_document":
        value = getDocument(deps, (req.args ?? {}) as GetArgs, req.deadlineMs, now);
        break;
      case "edit_document":
        value = await editDocument(deps, req.args as EditArgs, req.deadlineMs, now);
        break;
      case "open_file":
        value = openFile(deps, req.args as OpenArgs, req.deadlineMs, now);
        break;
      default:
        return reply("internal", `unknown op ${String(req.op)}`);
    }
    return { ok: true, value };
  } catch (e) {
    if (e instanceof Fail) return reply(e.code, e.message);
    console.error("Shrike MCP:", e);
    return reply("internal", `internal error: ${String(e)}; nothing was changed`);
  }
}

function reply(code: string, message: string): McpReply {
  return { ok: false, error: { code, message, retryable: RETRYABLE.has(code) } };
}

type Listen = <T>(event: string, handler: (e: { payload: T }) => void) => Promise<() => void>;
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

/** Answer Rust's "mcp-request" events; resolves once listening (then main.ts calls `mcp_ready`). */
export function installMcp(deps: Deps, listen: Listen, invoke: Invoke): Promise<() => void> {
  return listen<McpRequest>("mcp-request", (e) => {
    const req = e.payload;
    void handleRequest(req, deps)
      .then((r) => invoke("mcp_reply", { reqId: req.reqId, reply: r }))
      .catch((err) => console.error("Shrike MCP: reply failed", err));
  });
}
