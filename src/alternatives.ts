import { EditorSelection, EditorState, Prec, RangeSet, StateEffect, StateField, Transaction, type ChangeSet, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { LONE_SURROGATE, MAX_MAX_TOKENS, type AiCall, type AiError, type AiRequest, type Completion } from "./ai";
import { AGENT_USER_EVENT, getIdentity, type ApplyError, type EditTarget } from "./bridge";
import { AI_USER_EVENT, applyRewrite } from "./rewrite";

// Alternatives (#14, docs/specs/2026-10-19-alternatives-design.md): rewrite the selection three
// ways, preview each in place without editing the document, keep one through `applyRewrite`.

export const ALTERNATIVES_KIND = "alternatives";
/** Rewrites asked for per request. */
export const COUNT = 3;
/** Longest selection sent (UTF-16 units); a non-ASCII passage is limited further by `replyBudget`. */
export const MAX_SELECTION = 6_000;

// The prompt, in one place.
export const SYSTEM_PROMPT = [
  "You rewrite a passage taken from a Markdown document.",
  `Write exactly ${COUNT} alternative versions of the passage the user sends.`,
  "Each one keeps the passage's meaning and its Markdown (headings, emphasis, links, lists, code, line breaks) and fits where the passage stood.",
  "Make them differ from the original and from each other in wording, rhythm or length.",
  `Reply with only a JSON array of ${COUNT} strings: no prose, no code fence.`,
].join("\n");

/** Reply tokens to allow for `COUNT` rewrites of `passage`, uncapped: 1 024 + 2 per ASCII unit
 *  (English and markdown run ~2.5–4 characters per token, so three rewrites need ≤ 1.2 per
 *  character) + 4 per other UTF-16 unit (CJK runs up to ~1.3 tokens per character: three
 *  rewrites need ~4). Over `MAX_MAX_TOKENS`, the passage is refused rather than cut off. */
export function replyBudget(passage: string): number {
  let ascii = 0;
  for (let i = 0; i < passage.length; i++) if (passage.charCodeAt(i) < 0x80) ascii++;
  return 1_024 + 2 * ascii + 4 * (passage.length - ascii);
}

export function buildRequest(passage: string): AiRequest {
  return {
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: `<passage>\n${passage}\n</passage>` }],
    maxTokens: Math.min(MAX_MAX_TOKENS, replyBudget(passage)),
  };
}

const malformed = (message: string): { ok: false; error: AiError } => ({ ok: false, error: { code: "malformed_response", message, retryable: false } });

/** Bound on candidates generated and parsed (a reply full of brackets can't make parsing quadratic). */
const MAX_CANDIDATES = 64;

type Parsed = { ok: true; options: string[] } | { ok: false; error: AiError };

/** `parsed` as `COUNT` rewrites of `original`, or why not. */
function asOptions(parsed: unknown, original: string): Parsed {
  if (!Array.isArray(parsed) || parsed.length !== COUNT) return malformed(`The reply didn't hold exactly ${COUNT} alternatives.`);
  const lead = /^\s*/.exec(original)![0];
  const trail = /\s*$/.exec(original)![0];
  const options: string[] = [];
  for (const x of parsed) {
    if (typeof x !== "string" || x.trim() === "") return malformed("An alternative in the reply was empty or not text.");
    if (LONE_SURROGATE.test(x)) return malformed("An alternative in the reply wasn't valid text.");
    options.push(lead + x.replace(/\r\n?/g, "\n").trim() + trail);
  }
  return { ok: true, options };
}

/** Offsets of every match of `re` (global) in `text`, plus `add` to each (linear in `text`). */
const offsets = (text: string, re: RegExp, add: (m: RegExpExecArray) => number) => [...text.matchAll(re)].map((m) => m.index! + add(m));

/** Candidate slices of `t`, lazily, outermost first: each `[` that opens a string array with
 *  each `]` that closes one after it, then first `[` to last `]`. */
function* candidates(t: string): Generator<readonly [number, number]> {
  const starts = offsets(t, /\[\s*"/g, () => 0);
  const ends = offsets(t, /"\s*\]/g, (m) => m[0].length).reverse();
  for (const a of starts)
    for (const b of ends) {
      if (b <= a) break; // descending: no later end is after `a` either
      yield [a, b];
    }
  const first = t.indexOf("[");
  const last = t.lastIndexOf("]");
  if (first >= 0 && last > first) yield [first, last + 1];
}

/** The rewrites in a reply: a JSON array of exactly `COUNT` non-empty strings, possibly inside a
 *  code fence or prose (which may hold brackets of its own, e.g. a markdown link). Tries the
 *  `candidates`, at most `MAX_CANDIDATES` of them (generated one at a time, so the work stays
 *  bounded however many brackets the reply holds); the first that holds a valid list wins. Line
 *  breaks become `\n`; each rewrite gets the original's leading and trailing whitespace (a
 *  selection ending in a space or newline keeps it). */
export function parseAlternatives(c: Completion, original: string): Parsed {
  if (c.stopReason === "max_tokens") return malformed("The reply was cut off; select less text.");
  const t = c.text;
  let tried = 0;
  let failure: Parsed | null = null;
  for (const [a, b] of candidates(t)) {
    if (++tried > MAX_CANDIDATES) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(t.slice(a, b));
    } catch {
      continue;
    }
    const r = asOptions(parsed, original);
    if (r.ok) return r;
    failure ??= r;
  }
  if (tried === 0) return malformed("The reply had no list of alternatives.");
  return failure ?? malformed("The reply's list of alternatives wasn't valid JSON.");
}

/** `pending`: waiting for the reply (`requestId` once sent). `preview`: `index` < COUNT shows
 *  `options[index]` over `[from, to)`; `index` === COUNT shows the original. `anchor`/`head`: the
 *  user's selection, collapsed to `to` while the session runs and restored when it is rejected. */
type Base = { owner: Alternatives; token: number; from: number; to: number; anchor: number; head: number; original: string; documentId: string; revision: number };
export type Session = (Base & { phase: "pending"; requestId?: string }) | (Base & { phase: "preview"; options: readonly string[]; index: number });

/** Replaces the session (null ends it). State only: no text or history change. */
export const sessionEffect = StateEffect.define<Session | null>();

/** The session holds only while the selection is an empty cursor within `[from, to]` (edges
 *  included): a cursor elsewhere means the user moved on, and a selection would cover hidden
 *  text (typing or pasting over it, copying it). */
const leaves = (s: Session, sel: EditorSelection) => sel.ranges.some((r) => !r.empty || r.head < s.from || r.head > s.to);

/** Any text change ends the session (= reject): its range and revision no longer hold. So does a
 *  selection that `leaves` it (= reject; the new selection stays), and the editor freezing
 *  (quitting): the session's keys must never act on a passage the user left. */
export const sessionField = StateField.define<Session | null>({
  create: () => null,
  update(s, tr) {
    if (!s && tr.effects.length === 0) return null; // nothing to do (most keystrokes)
    if (tr.docChanged) return null;
    if (tr.state.readOnly && !tr.startState.readOnly) return null;
    for (const e of tr.effects) if (e.is(sessionEffect)) s = e.value;
    if (s && tr.selection && leaves(s, tr.state.selection)) return null;
    return s;
  },
  provide: (f) => EditorView.decorations.from(f, decorations),
});

class PreviewWidget extends WidgetType {
  private readonly breaks: number;
  constructor(readonly text: string, readonly label: string) {
    super();
    this.breaks = text.split("\n").length - 1;
  }
  eq(o: PreviewWidget): boolean {
    return o.text === this.text && o.label === this.label;
  }
  /** Rendered `pre-wrap`: CodeMirror's height map must count its line breaks. */
  get lineBreaks(): number {
    return this.breaks;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-alt-preview";
    span.textContent = this.text;
    const count = document.createElement("span");
    count.className = "cm-alt-count";
    count.textContent = this.label;
    span.appendChild(count);
    return span;
  }
}

const thinking = Decoration.mark({ class: "cm-alt-thinking" });
const original = Decoration.mark({ class: "cm-alt-original" });

function decorations(s: Session | null): DecorationSet {
  if (!s) return Decoration.none;
  if (s.phase === "pending") return s.to > s.from ? Decoration.set(thinking.range(s.from, s.to)) : Decoration.none;
  if (s.index === COUNT) {
    const label = Decoration.widget({ widget: new PreviewWidget("", "original"), side: 1 }).range(s.to);
    return Decoration.set(s.to > s.from ? [original.range(s.from, s.to), label] : [label]);
  }
  const widget = new PreviewWidget(s.options[s.index], `${s.index + 1}/${COUNT}`);
  return Decoration.set(Decoration.replace({ widget }).range(s.from, s.to));
}

export function getSession(state: EditorState): Session | null {
  return state.field(sessionField, false) ?? null;
}

/** The pending request a transaction ended (the session was replaced or ended), to cancel. */
function endedRequest(before: EditorState, after: EditorState): { owner: Alternatives; requestId: string } | null {
  const a = getSession(before);
  if (a?.phase !== "pending" || !a.requestId || getSession(after)?.token === a.token) return null;
  return { owner: a.owner, requestId: a.requestId };
}

const onSession = (run: (s: Session) => boolean) => (view: EditorView) => {
  const s = getSession(view.state);
  return s ? run(s) : false;
};

/** The selection to give back when `s` ends as a reject: the user's original one, unless they
 *  moved the cursor from the passage end meanwhile. */
function restoredSelection(s: Session, sel: EditorSelection): { anchor: number; head: number } | undefined {
  const untouched = sel.ranges.length === 1 && sel.main.empty && sel.main.head === s.to;
  return untouched ? { anchor: s.anchor, head: s.head } : undefined;
}

const reject = onSession((s) => s.owner.reject());

/** The preview's atomic range, built once per session value (CodeMirror asks on every cursor move). */
const atomicMark = Decoration.mark({});
const atomicRanges = new WeakMap<Session, RangeSet<Decoration>>();
function atomicOf(s: Session): RangeSet<Decoration> {
  let set = atomicRanges.get(s);
  if (!set) atomicRanges.set(s, (set = RangeSet.of(atomicMark.range(s.from, s.to))));
  return set;
}

/** Edits that may change the passage while a session runs (ending it, as any text change does):
 *  the accept itself and agent edits (#9 bridge). Explicit allowlist: every other user-initiated
 *  edit (any user event) is filtered. Undo/redo never reach a filter (CodeMirror's history
 *  dispatches them with `filter: false`), and transactions with no user event are programmatic,
 *  not user input: both pass. */
const PASS_THROUGH = [AI_USER_EVENT, AGENT_USER_EVENT];
const userEdit = (tr: Transaction) => tr.annotation(Transaction.userEvent) !== undefined && !PASS_THROUGH.some((e) => tr.isUserEvent(e));

/** The change replaces or deletes hidden text, or inserts strictly inside it. An insert at an
 *  edge (typing at the cursor) keeps the original and passes: it ends the session as any edit. */
function reachesInto(changes: ChangeSet, s: Session): boolean {
  let hit = false;
  changes.iterChangedRanges((fromA, toA) => {
    if (fromA < s.to && toA > s.from) hit = true;
  });
  return hit;
}

/** Deleting keys (standard and emacs-style bindings, macOS and others): during a session they
 *  reject it and edit nothing — the text under the preview is the hidden original. */
const DELETE_KEYS = ["Backspace", "Delete", "Mod-Backspace", "Alt-Backspace", "Mod-Delete", "Alt-Delete", "Ctrl-h", "Ctrl-d", "Ctrl-k", "Ctrl-Alt-h"];

/** Copy and cut while a session runs: the cursor sits at the passage end, and CodeMirror copies a
 *  collapsed selection line-wise, i.e. the hidden original. Nothing is copied; cut also rejects
 *  (no edit). Without a session: CodeMirror's own handling. */
const blockClipboard = (cut: boolean) => (e: ClipboardEvent, view: EditorView): boolean => {
  const s = getSession(view.state);
  if (!s) return false;
  e.preventDefault();
  if (cut) s.owner.reject();
  return true;
};
export const clipboardHandlers = { copy: blockClipboard(false), cut: blockClipboard(true) };

export const clipboardExtension = EditorView.domEventHandlers(clipboardHandlers);

/** For `createEditorState`. The keys are claimed only while a session is active. */
export const alternativesExtension: Extension = [
  sessionField,
  Prec.highest(
    keymap.of([
      { key: "Tab", run: onSession((s) => s.owner.cycle(1)) },
      { key: "Shift-Tab", run: onSession((s) => s.owner.cycle(-1)) },
      { key: "Enter", run: onSession((s) => s.owner.accept()) },
      { key: "Escape", run: reject },
      ...DELETE_KEYS.map((key) => ({ key, run: reject, shift: reject })),
    ]),
  ),
  clipboardExtension,
  // The preview covers the hidden original: the cursor skips it, and a user edit reaching into it
  // by any route (keys, menu, paste, a command) is dropped and ends the session instead.
  EditorView.atomicRanges.of((view) => {
    const s = getSession(view.state);
    return s?.phase === "preview" && s.to > s.from ? atomicOf(s) : RangeSet.empty;
  }),
  EditorState.transactionFilter.of((tr) => {
    const s = getSession(tr.startState);
    if (!s || !tr.docChanged || !userEdit(tr) || !reachesInto(tr.changes, s)) return tr;
    return { effects: sessionEffect.of(null), selection: restoredSelection(s, tr.startState.selection), annotations: Transaction.addToHistory.of(false) };
  }),
  // A pending session ended (Esc, a text change, a new session, freezing): stop its request. A new
  // editor state never reaches this listener: `documentReplaced` covers that case.
  EditorView.updateListener.of((u) => {
    const ended = endedRequest(u.startState, u.state);
    if (ended) ended.owner.cancelRequest(ended.requestId);
  }),
];

export interface AlternativesDeps {
  target: EditTarget;
  client: { request(req: AiRequest): AiCall; cancel(id: string): void };
  /** Whether an API key is stored (`ai_key_status`); checked before any request. */
  hasKey: () => Promise<boolean>;
  notify: (message: string) => void;
}

const BUSY = "Shrike is busy; try again in a moment.";
const REFUSED: Partial<Record<ApplyError, string>> = {
  stale_revision: "The text changed since the alternatives were made; nothing was replaced.",
  wrong_document: "The document changed since the alternatives were made; nothing was replaced.",
  busy: BUSY,
  closing: "Shrike is closing; nothing was replaced.",
};

let lastToken = 0;

/** Edit › Alternatives… and its session keys. One per editor view. */
export class Alternatives {
  constructor(private deps: AlternativesDeps) {}

  /** The active session, if this instance owns it. */
  private session(): Session | null {
    const s = getSession(this.deps.target.state);
    return s?.owner === this ? s : null;
  }

  private mine(token: number): Session | null {
    const s = this.session();
    return s?.token === token ? s : null;
  }

  /** Never a history event (`addToHistory: false` with no text change leaves history as it was). */
  private set(s: Session | null, selection?: { anchor: number; head?: number }): void {
    this.deps.target.dispatch({ effects: sessionEffect.of(s), selection, annotations: Transaction.addToHistory.of(false) });
  }

  /** The command: ask for alternatives to the selection. Resolves once the preview shows or the
   *  attempt ended (message shown). */
  async start(): Promise<void> {
    if (this.deps.target.state.readOnly) return this.deps.notify("Shrike is closing; alternatives aren't available.");
    if (this.deps.target.isBusy()) return this.deps.notify(BUSY);
    this.reject(); // a running session ends first (it may give back its selection)
    const state = this.deps.target.state;
    const sel = state.selection.main;
    if (sel.empty) return this.deps.notify("Select the text to rewrite first.");
    if (sel.to - sel.from > MAX_SELECTION) return this.deps.notify(`Alternatives work on up to ${MAX_SELECTION.toLocaleString("en-US")} characters; select less text.`);
    const original = state.sliceDoc(sel.from, sel.to);
    if (original.trim() === "") return this.deps.notify("Select the text to rewrite first.");
    if (replyBudget(original) > MAX_MAX_TOKENS) return this.deps.notify("That selection is too long for alternatives; select less text.");
    const { id: documentId, revision } = getIdentity(state);
    const token = ++lastToken;
    // The cursor goes to the end of the passage: typing while the session runs then ends it
    // without replacing the passage (still selected, it would be).
    const session: Session = { owner: this, token, from: sel.from, to: sel.to, anchor: sel.anchor, head: sel.head, original, documentId, revision, phase: "pending" };
    this.set(session, { anchor: sel.to });

    let hasKey: boolean;
    try {
      hasKey = await this.deps.hasKey();
    } catch (e) {
      return this.mine(token) ? this.fail(token, `Couldn't check the API key: ${String(e)}`) : undefined;
    }
    if (!this.mine(token)) return; // Esc, an edit or a new document while checking
    if (!hasKey) return this.fail(token, "Set an Anthropic API key first (Shrike › AI API Key…).");

    // The session is still active, so the text is unchanged: the request binds the same revision.
    const call = this.deps.client.request(buildRequest(original));
    this.set({ ...session, requestId: call.id }); // still this session: `mine(token)` held
    const outcome = await call.result;
    const s = this.mine(token);
    if (!s) return; // ended meanwhile (its request was cancelled)
    if (outcome.status === "dropped") return this.end();
    if (outcome.status === "error") return this.fail(token, outcome.error.message);
    const parsed = parseAlternatives(outcome.completion, original);
    if (!parsed.ok) return this.fail(token, parsed.error.message);
    // The cursor back at the end (it may have moved within the passage): the preview's range is
    // atomic, and a cursor inside it would sit in hidden text.
    this.set({ ...s, phase: "preview", options: parsed.options, index: 0 }, { anchor: s.to });
  }

  private fail(token: number, message: string): void {
    if (this.mine(token)) this.end();
    this.deps.notify(message);
  }

  /** Ends the session as a reject: gives back the user's selection, unless they moved the cursor. */
  private end(): void {
    const s = this.session();
    this.set(null, s ? restoredSelection(s, this.deps.target.state.selection) : undefined);
  }

  /** Tab / ⇧Tab: the next / previous alternative (the original is the last stop). */
  cycle(dir: 1 | -1): boolean {
    const s = this.session();
    if (!s) return false;
    if (s.phase === "preview") this.set({ ...s, index: (s.index + dir + COUNT + 1) % (COUNT + 1) });
    return true;
  }

  /** Enter: keep the alternative shown. One transaction via `applyRewrite`, checked against the
   *  revision the alternatives were made for. */
  accept(): boolean {
    const s = this.session();
    if (!s) return false;
    if (s.phase === "pending") return true; // consumed: nothing to keep yet
    if (s.index === COUNT) return this.reject();
    if (this.deps.target.isBusy()) {
      this.deps.notify(BUSY); // the session is kept: try again
      return true;
    }
    // The session ends with the passage selection back (no history event), so the rewrite's undo
    // restores it: undo, then ⌥⌘A again, works. Only while the session's text is current (its
    // offsets hold). The rewrite itself leaves the cursor after the inserted text.
    const cur = getIdentity(this.deps.target.state);
    const current = cur.id === s.documentId && cur.revision === s.revision;
    this.set(null, current ? { anchor: s.anchor, head: s.head } : undefined);
    const r = applyRewrite(this.deps.target, {
      documentId: s.documentId,
      revision: s.revision,
      from: s.from,
      to: s.to,
      insert: s.options[s.index],
      entry: { kind: ALTERNATIVES_KIND, v: 1, data: { original: s.original, rejected: s.options.filter((_, i) => i !== s.index) } },
    });
    if (!r.ok) this.deps.notify(REFUSED[r.code] ?? `The alternative wasn't applied: ${r.message}`);
    return true;
  }

  /** Esc: end the session (a pending request is cancelled by the extension's listener, as for
   *  any other end); the document was never changed. */
  reject(): boolean {
    if (!this.session()) return false;
    this.end();
    return true;
  }

  /** The controller is installing a new editor state (New/Open/Reload/recovery/agent open):
   *  this session vanishes with the old state, which no update listener sees, so its request is
   *  cancelled here. */
  documentReplaced(): void {
    const s = this.session();
    if (s?.phase === "pending" && s.requestId) this.cancelRequest(s.requestId);
  }

  cancelRequest(id: string): void {
    this.deps.client.cancel(id);
  }
}
