import { Decoration, type DecorationSet } from "@codemirror/view";
import { MAX_MAX_TOKENS, type AiError, type AiRequest, type Completion } from "./ai";
import { MAX_SELECTION, PASSAGE_IS_DATA, SessionController, TextWidget, aiSessionExtension, cleanReply, keepEdges, malformed, passageBlock, refusals, replyTokens, thinking, type SessionBase, type SessionDeps } from "./aiSession";

export { MAX_SELECTION, clipboardExtension, clipboardHandlers, getSession, sessionEffect, sessionField } from "./aiSession";

// Alternatives (#14, docs/specs/2026-10-19-alternatives-design.md): rewrite the selection three
// ways, preview each in place without editing the document, keep one through `applyRewrite`. The
// session mechanism (field, keys, filters, lifecycle) is shared with #15: src/aiSession.ts.

export const ALTERNATIVES_KIND = "alternatives";
/** Rewrites asked for per request. */
export const COUNT = 3;

// The prompt, in one place.
export const SYSTEM_PROMPT = [
  "You rewrite a passage taken from a Markdown document.",
  `Write exactly ${COUNT} alternative versions of the passage the user sends.`,
  "Each one keeps the passage's meaning and its Markdown (headings, emphasis, links, lists, code, line breaks) and fits where the passage stood.",
  "Make them differ from the original and from each other in wording, rhythm or length.",
  `Reply with only a JSON array of ${COUNT} strings: no prose, no code fence.`,
  PASSAGE_IS_DATA,
].join("\n");

/** Reply tokens to allow for `COUNT` rewrites of `passage`, uncapped: 1 024 + 2 per ASCII unit
 *  (English and markdown run ~2.5–4 characters per token, so three rewrites need ≤ 1.2 per
 *  character) + 4 per other UTF-16 unit (CJK runs up to ~1.3 tokens per character: three
 *  rewrites need ~4). Over `MAX_MAX_TOKENS`, the passage is refused rather than cut off. */
export const replyBudget = (passage: string): number => replyTokens(passage, 2, 4);

export function buildRequest(passage: string): AiRequest {
  return {
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: passageBlock(passage) }],
    maxTokens: Math.min(MAX_MAX_TOKENS, replyBudget(passage)),
  };
}

/** Bound on candidates generated and parsed (a reply full of brackets can't make parsing quadratic). */
const MAX_CANDIDATES = 64;

type Parsed = { ok: true; options: string[] } | { ok: false; error: AiError };

/** `parsed` as `COUNT` rewrites of `original`, or why not. */
function asOptions(parsed: unknown, original: string): Parsed {
  if (!Array.isArray(parsed) || parsed.length !== COUNT) return malformed(`The reply didn't hold exactly ${COUNT} alternatives.`);
  const options: string[] = [];
  for (const x of parsed) {
    if (typeof x !== "string" || x.trim() === "") return malformed("An alternative in the reply was empty or not text.");
    const { text, problem } = cleanReply(x);
    if (problem) return malformed(`An alternative in the reply ${problem}.`);
    options.push(keepEdges(original, text));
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
 *  `options[index]` over `[from, to)`; `index` === COUNT shows the original. */
export type Session = (SessionBase & { phase: "pending" }) | (SessionBase & { phase: "preview"; options: readonly string[]; index: number });

const original = Decoration.mark({ class: "cm-alt-original" });

/** For `createEditorState` (the shared session extension: #14 and #15 sessions). */
export const alternativesExtension = aiSessionExtension;

export type AlternativesDeps = SessionDeps;

const REFUSED = refusals("the alternatives were", "replaced");

/** Edit › Alternatives… and its session keys. One per editor view. */
export class Alternatives extends SessionController<Session> {
  decorations(base: SessionBase): DecorationSet {
    const s = base as Session;
    if (s.phase === "pending") return s.to > s.from ? Decoration.set(thinking.range(s.from, s.to)) : Decoration.none;
    if (s.index === COUNT) {
      const label = Decoration.widget({ widget: new TextWidget("", "original"), side: 1 }).range(s.to);
      return Decoration.set(s.to > s.from ? [original.range(s.from, s.to), label] : [label]);
    }
    const widget = new TextWidget(s.options[s.index], `${s.index + 1}/${COUNT}`);
    return Decoration.set(Decoration.replace({ widget }).range(s.from, s.to));
  }

  /** The command: ask for alternatives to the selection. Resolves once the preview shows or the
   *  attempt ended (message shown). */
  async start(): Promise<void> {
    const base = this.begin(
      {
        closing: "Shrike is closing; alternatives aren't available.",
        empty: "Select the text to rewrite first.",
        tooLong: `Alternatives work on up to ${MAX_SELECTION.toLocaleString("en-US")} characters; select less text.`,
      },
    );
    if (!base) return;
    if (replyBudget(base.original) > MAX_MAX_TOKENS) return this.deps.notify("That selection is too long for alternatives; select less text.");
    // The cursor goes to the end of the passage: typing while the session runs then ends it
    // without replacing the passage (still selected, it would be).
    const session: Session = { ...base, phase: "pending" };
    this.set(session, { anchor: base.to });
    const done = await this.ask(session, buildRequest(base.original));
    if (!done) return;
    const parsed = parseAlternatives(done.completion, base.original);
    if (!parsed.ok) return this.fail(base.token, parsed.error.message);
    // The cursor back at the end (it may have moved within the passage): the preview's range is
    // atomic, and a cursor inside it would sit in hidden text.
    this.set({ ...done.s, phase: "preview", options: parsed.options, index: 0 }, { anchor: base.to });
  }

  /** Tab / ⇧Tab: the next / previous alternative (the original is the last stop). */
  cycle(dir: 1 | -1): boolean {
    const s = this.session();
    if (!s) return false;
    if (s.phase === "preview") this.set({ ...s, index: (s.index + dir + COUNT + 1) % (COUNT + 1) });
    return true;
  }

  /** Enter: keep the alternative shown, with a sidecar entry of the other options. */
  accept(): boolean {
    const s = this.session();
    if (!s) return false;
    if (s.phase === "pending") return true; // consumed: nothing to keep yet
    if (s.index === COUNT) return this.reject();
    return this.commit(
      s,
      {
        from: s.from,
        to: s.to,
        insert: s.options[s.index],
        entry: { kind: ALTERNATIVES_KIND, v: 1, data: { original: s.original, rejected: s.options.filter((_, i) => i !== s.index) } },
      },
      REFUSED,
      "The alternative wasn't applied",
    );
  }
}
