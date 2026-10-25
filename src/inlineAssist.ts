import type { Text } from "@codemirror/state";
import { Decoration, type DecorationSet, type Tooltip } from "@codemirror/view";
import { MAX_MAX_TOKENS, type AiError, type AiRequest, type Completion } from "./ai";
import { MAX_SELECTION, PASSAGE_IS_DATA, SessionController, TextWidget, cleanReply, keepEdges, malformed, neutralizeTags, passageBlock, refusals, replyTokens, restoreTags, thinking, type SessionBase, type SessionDeps } from "./aiSession";
import { wordDiff, type DiffOp } from "./wordDiff";

// Inline assist (#15, docs/specs/2026-10-19-inline-assist-design.md): ⌘K on a selection asks for
// a quick rewrite (a preset or a typed instruction), previews it as a word diff without editing
// the document, keeps it through the shared session's `commit` → `applyRewrite` (#14).

export { MAX_SELECTION };
/** Longest typed instruction (UTF-16 units). */
export const MAX_INSTRUCTION = 1_000;

/** `replace`: the result replaces the selection. `continue`: it is inserted after it. */
export type Mode = "replace" | "continue";

// The prompts, in one place.
export const PRESETS = [
  { id: "rewrite", label: "Rewrite", mode: "replace", instruction: "Rewrite the passage so it reads more clearly and flows better. Keep its meaning." },
  { id: "shorten", label: "Shorten", mode: "replace", instruction: "Shorten the passage: say the same in fewer words." },
  { id: "formal", label: "Formal", mode: "replace", instruction: "Change the tone of the passage to formal. Keep its meaning." },
  { id: "casual", label: "Casual", mode: "replace", instruction: "Change the tone of the passage to casual. Keep its meaning." },
  { id: "friendly", label: "Friendly", mode: "replace", instruction: "Change the tone of the passage to friendly. Keep its meaning." },
  { id: "continue", label: "Continue", mode: "continue", instruction: "Continue the passage: write what comes next, in its voice, about one paragraph." },
] as const satisfies ReadonlyArray<{ id: string; label: string; mode: Mode; instruction: string }>;
export type PresetId = (typeof PRESETS)[number]["id"];

/** A preset, or a typed instruction (always `replace`). */
export type Choice = { preset: PresetId } | { text: string };

export const REPLACE_SYSTEM = [
  "You edit a passage taken from a Markdown document, following the user's instruction.",
  "Keep the passage's Markdown (headings, emphasis, links, lists, code, line breaks) unless the instruction asks otherwise; the result must fit where the passage stood.",
  "Reply with only the edited passage: no preamble, no explanation, no quotes, no code fence.",
  PASSAGE_IS_DATA,
].join("\n");
export const CONTINUE_SYSTEM = [
  "You continue a passage taken from a Markdown document, following the user's instruction.",
  "Write only the new text that comes right after the passage, in the same language, voice and Markdown style; never repeat the passage.",
  "Begin with the space or line break that separates it from the passage, if one is needed.",
  "Reply with only the new text: no preamble, no explanation, no quotes, no code fence.",
  PASSAGE_IS_DATA,
].join("\n");

function presetOf(choice: Choice) {
  return "preset" in choice ? PRESETS.find((p) => p.id === choice.preset) : undefined;
}

export const modeOf = (choice: Choice): Mode => presetOf(choice)?.mode ?? "replace";

/** Reply tokens for one result of `passage`, uncapped: 1 024 + 1 per ASCII unit + 2 per other
 *  UTF-16 unit (#14's per-script approach, one result instead of three). */
export const replyBudget = (passage: string): number => replyTokens(passage, 1, 2);

/** The typed instruction, trimmed, if `choice` is one. */
const typedText = (choice: Choice): string | undefined => ("text" in choice ? choice.text.trim() : undefined);

export function buildRequest(passage: string, choice: Choice): AiRequest {
  const instruction = presetOf(choice)?.instruction ?? typedText(choice) ?? "";
  return {
    system: modeOf(choice) === "continue" ? CONTINUE_SYSTEM : REPLACE_SYSTEM,
    messages: [{ role: "user", content: `<instruction>\n${neutralizeTags(instruction)}\n</instruction>\n\n${passageBlock(passage)}` }],
    maxTokens: Math.min(MAX_MAX_TOKENS, replyBudget(passage)),
  };
}

/** One fenced code block and nothing else (no fence line inside). */
const FENCED = /^\s*```[^\n]*\n((?:(?!\n```)[\s\S])*)\n```\s*$/;
/** Scripts written without spaces between words. */
const NO_SPACE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** What goes between `passage` and its continuation `cont`: one space when neither side has
 *  whitespace at the seam, `cont` starts with a letter or digit, and neither seam character is in
 *  a script written without spaces. */
function seam(passage: string, cont: string): string {
  const last = Array.from(passage.slice(-2)).pop() ?? "";
  const first = String.fromCodePoint(cont.codePointAt(0) ?? 0x20);
  if (/\s/.test(last) || !/^[\p{L}\p{N}]/u.test(first) || NO_SPACE.test(last) || NO_SPACE.test(first)) return "";
  return " ";
}

/** Break strength of whitespace: 0 none, 1 spaces, 2 a line break, 3 a paragraph break (two). */
const strength = (ws: string) => {
  const n = ws.split("\n").length - 1;
  return n >= 2 ? 3 : n === 1 ? 2 : ws ? 1 : 0;
};
const BREAK = ["", " ", "\n", "\n\n"];
/** What follows the last line break in `s` (all of `s` without one). */
const lastLine = (s: string) => s.slice(s.lastIndexOf("\n") + 1);

/** Visual width of leading whitespace: a tab moves to the next multiple of `tabSize`. */
function columns(ws: string, tabSize: number): number {
  let col = 0;
  for (const ch of ws) col = advance(col, ch, tabSize);
  return col;
}

/** The column after one more character `ch` at `col`. */
const advance = (col: number, ch: string, tabSize: number) => (ch === "\t" ? (Math.floor(col / tabSize) + 1) * tabSize : col + 1);

/** What to append to the passage's indentation `column` so the line reaches the reply's indentation
 *  `reply`, in visual columns, never less (round 4, L R4-02): the reply's own whitespace from where
 *  it passes `column` exactly, else spaces for the missing columns. */
function indentFrom(column: string, reply: string, tabSize: number): string {
  const have = columns(column, tabSize);
  const need = columns(reply, tabSize);
  if (need <= have) return "";
  let col = 0;
  for (let i = 0; col <= have; col = advance(col, reply[i++], tabSize)) if (col === have) return reply.slice(i);
  return " ".repeat(need - have);
}

/** Continue's seam (round 3: the spec's table, exactly). `reply` has its trailing whitespace
 *  trimmed; `after` is the document text following the passage ("" at the end).
 *  Leading: the break the passage's trailing whitespace and the reply's leading whitespace make
 *  together (paragraph > line > space; none: the `seam` space rule); only what the passage lacks is
 *  added. First-line indentation: the larger of the column the passage already reached after its
 *  last line break and the reply's own, never reduced.
 *  Closing, by what follows: a letter or digit → the leading break's class again (a space when
 *  there was none, unless a no-space script meets); line break(s) → top up to the leading break's
 *  strength; anything else (punctuation, symbols, spaces, the end) → nothing.
 *  `closing` is returned apart: the cursor goes before it. */
function continuation(passage: string, reply: string, after: string, tabSize: number): { text: string; closing: string } {
  const lead = /^\s*/.exec(reply)![0];
  const text = reply.slice(lead.length);
  const tail = /\s*$/.exec(passage)![0];
  const want = strength(tail + lead);
  const have = strength(tail);
  // Line and paragraph breaks are one and two `\n`: strength − 1.
  const sep = want === 0 ? seam(passage, text) : want <= have ? "" : want === 1 ? lead : "\n".repeat(want - Math.max(have, 1));
  // Indentation: a new line from `sep` starts at column 0; otherwise the passage's own column counts.
  const replyIndent = lead.includes("\n") || tail.includes("\n") ? lastLine(lead) : "";
  const column = sep.includes("\n") || !tail.includes("\n") ? "" : lastLine(tail);
  const indent = indentFrom(column, replyIndent, tabSize);
  let closing = "";
  const next = /^\s*/.exec(after)![0];
  // No leading break before a letter or digit: `seam`'s space rule across the new text's end
  // (whole code points on both sides, round 4).
  if (/^[\p{L}\p{N}]/u.test(after)) closing = want > 0 ? BREAK[want] : seam(text, after);
  else if (next.includes("\n") && want >= 2) closing = "\n".repeat(Math.max(0, want - 1 - (next.split("\n").length - 1)));
  return { text: sep + indent + text + closing, closing };
}

/** A typed instruction that asks for a code block: a fenced reply is then the answer itself.
 *  "code block" / "code-block" / "codeblock", "fence(d|s)" / "fencing" as words (not "defence"),
 *  or a literal ``` (round 4, R4-01/R4-06). */
const ASKS_FOR_FENCE = /code[\s-]*block|\bfenc(?:e|ed|es|ing)\b|```/i;

export type Parsed = { ok: true; text: string; closing?: string } | { ok: false; error: AiError };

/** The text a reply holds for `mode`, or why not. Replace: trimmed, with the passage's edge
 *  whitespace (as #14). Continue: see `continuation` (`closing`, when present, ends `text`).
 *  `after`: the document text after the passage; `instruction`: the typed one, if any. A reply that
 *  is one fenced block is unwrapped only for replace, when the passage isn't fenced itself, the
 *  instruction doesn't ask for a code block, and the unwrapped text isn't just the passage (round 3,
 *  L R3-01). */
export function parseResult(c: Completion, original: string, mode: Mode, opts: { after?: string; instruction?: string; tabSize?: number } = {}): Parsed {
  if (c.stopReason === "max_tokens") return malformed("The reply was cut off; select less text.");
  const raw = c.text.replace(/\r\n?/g, "\n");
  const fenced = mode === "replace" ? FENCED.exec(raw) : null;
  const unwrap = fenced && !/^\s*```/.test(original) && !ASKS_FOR_FENCE.test(opts.instruction ?? "") && restoreTags(fenced[1]).trim() !== original.trim(); // the reply is tag-encoded (round 4, L R4-05)
  const { text: t, problem } = cleanReply(unwrap ? fenced[1] : raw);
  if (problem) return malformed(`The reply ${problem}; nothing was shown.`);
  if (t.trim() === "") return malformed("The reply was empty.");
  if (mode === "replace") return { ok: true, text: keepEdges(original, t) };
  const { text, closing } = continuation(original, t.trimEnd(), opts.after ?? "", opts.tabSize ?? 4);
  return closing ? { ok: true, text, closing } : { ok: true, text };
}

type Prompt = SessionBase & { phase: "prompt" };
type Pending = SessionBase & { phase: "pending"; mode: Mode };
/** `closing`: the trailing part of `result` the cursor goes before on accept (Continue). */
type Preview = SessionBase & { phase: "preview"; mode: Mode; result: string; closing: number; ops: readonly DiffOp[] };
export type Session = Prompt | Pending | Preview;

const target = Decoration.mark({ class: "cm-ia-target" });
const deleted = Decoration.mark({ class: "cm-ia-del" });
const inserted = (text: string) => Decoration.widget({ widget: new TextWidget(text, "", "cm-ia-ins"), side: -1 });

/** The diff over the document: deletions marked where they stand, insertions as widgets. */
function diffDecorations(s: Preview): DecorationSet {
  if (s.mode === "continue") return Decoration.set(inserted(s.result).range(s.to));
  const out = [];
  let pos = s.from;
  for (const op of s.ops) {
    if (op.type === "insert") out.push(inserted(op.text).range(pos));
    else {
      if (op.type === "delete") out.push(deleted.range(pos, pos + op.text.length));
      pos += op.text.length;
    }
  }
  return Decoration.set(out, true);
}

/** What a key in the prompt's field does: `null` leaves it to the field. Enter submits the typed
 *  instruction, or the highlighted preset when the field is blank; ↑/↓ move the highlight; Esc
 *  closes; Tab / ⇧Tab do nothing (round 4, L R4-01: the focus would leave the field for the page,
 *  with the prompt still open). Enter while an IME composes (or commits) is the IME's. */
export type PromptAction = { type: "submit"; choice: Choice } | { type: "close" } | { type: "highlight"; index: number } | { type: "stay" } | null;
export function promptKey(e: { key: string; isComposing?: boolean; keyCode?: number; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }, text: string, highlighted: number): PromptAction {
  // WebKit sends the Enter that commits a conversion after compositionend, with keyCode 229.
  if (e.isComposing || e.keyCode === 229) return null;
  if (e.key === "Escape") return { type: "close" };
  if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey)
    return { type: "submit", choice: text.trim() ? { text: text.trim() } : { preset: PRESETS[highlighted].id } };
  if (e.key === "ArrowDown") return { type: "highlight", index: (highlighted + 1) % PRESETS.length };
  if (e.key === "ArrowUp") return { type: "highlight", index: (highlighted + PRESETS.length - 1) % PRESETS.length };
  if (e.key === "Tab") return { type: "stay" };
  return null;
}

/** The ⌘K prompt: an instruction field and the preset buttons. */
function promptDom(owner: InlineAssist): { dom: HTMLElement; input: HTMLInputElement; destroy: () => void } {
  const dom = document.createElement("div");
  dom.className = "cm-ia-prompt";
  const input = document.createElement("input");
  input.className = "cm-ia-input";
  input.placeholder = "Ask AI to edit the selection, or pick an action…";
  input.maxLength = MAX_INSTRUCTION;
  input.spellcheck = false;
  dom.appendChild(input);
  // A press anywhere on the panel but the field (a button, the padding, the gap between presets)
  // keeps the field's focus (round 4, L R4-01).
  dom.addEventListener("mousedown", (e) => {
    if (e.target !== input) e.preventDefault();
  });
  const row = document.createElement("div");
  row.className = "cm-ia-presets";
  dom.appendChild(row);
  let highlighted = 0;
  const buttons = PRESETS.map((p) => {
    const b = row.appendChild(button(p.label, "cm-ia-preset", () => owner.choose({ preset: p.id })));
    b.tabIndex = -1; // keyboard: ↑/↓ and Enter in the field
    return b;
  });
  const paint = () => buttons.forEach((b, i) => (b.className = i === highlighted ? "cm-ia-preset cm-ia-active" : "cm-ia-preset"));
  paint();
  // Whether the field holds the focus: when the prompt goes away (any end — Esc, another session,
  // a new document, an agent edit), CodeMirror removes it before `destroy`, and the focus must not
  // be left on nothing. A blur to another element means the user moved it themselves.
  let held = false;
  input.addEventListener("focus", () => void (held = true));
  input.addEventListener("blur", (e) => void (held &&= (e as FocusEvent).relatedTarget == null));
  const destroy = () => {
    if (!held) return;
    // Later, outside CodeMirror's update, and only if the focus is still nowhere (a new prompt may
    // have taken it).
    setTimeout(() => {
      const a = document.activeElement;
      if (!a || a === document.body || dom.contains(a)) owner.focusEditor();
    });
  };
  input.addEventListener("keydown", (e) => {
    const action = promptKey(e, input.value, highlighted);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action.type === "highlight") {
      highlighted = action.index;
      paint();
    } else if (action.type === "close") owner.close();
    else if (action.type === "submit") owner.choose(action.choice);
  });
  return { dom, input, destroy };
}

function button(label: string, cls: string, run: () => void): HTMLElement {
  const b = document.createElement("button");
  b.className = cls;
  b.textContent = label;
  b.addEventListener("mousedown", (e) => e.preventDefault()); // the focus stays where it is
  b.addEventListener("click", run);
  return b;
}

const hint = (text: string) => {
  const dom = document.createElement("div");
  dom.className = "cm-ia-bar";
  dom.textContent = text;
  return dom;
};

/** The text after `pos` that Continue's closing rule reads: its whitespace run, however long, up to
 *  a second line break, then the next two characters (round 4, L R4-04: a fixed window missed the
 *  line break after many trailing spaces). */
export function followingText(doc: Text, pos: number): string {
  // Spaces/tabs, a line break, spaces/tabs, a second line break: the run this rule reads.
  const RUN = /^[^\S\n]*(?:\n[^\S\n]*\n?)?/;
  for (let size = 64; ; size *= 4) {
    const chunk = doc.sliceString(pos, pos + size);
    const run = RUN.exec(chunk)![0].length;
    // The run ends inside the chunk (or the document ends): two more characters and done.
    if (run < chunk.length || pos + chunk.length >= doc.length) return doc.sliceString(pos, Math.min(doc.length, pos + run + 2));
  }
}

export interface InlineAssistDeps extends SessionDeps {
  /** Gives the editor the focus back (after the prompt). */
  focus: () => void;
}

const REFUSED = refusals("the suggestion was", "changed");

/** Edit › Inline Assist… (⌘K), its prompt and preview. One per editor view. */
export class InlineAssist extends SessionController<Session> {
  constructor(protected deps: InlineAssistDeps) {
    super(deps);
  }

  decorations(base: SessionBase): DecorationSet {
    const s = base as Session;
    if (s.phase === "preview") return diffDecorations(s);
    return Decoration.set((s.phase === "prompt" ? target : thinking).range(s.from, s.to));
  }

  tooltip(base: SessionBase): Tooltip | null {
    const s = base as Session;
    // Below the passage end, where the cursor is (scrolled into view on start): the passage start
    // may be above the viewport, and a tooltip anchored off-screen is hidden.
    const create: Tooltip["create"] =
      s.phase === "prompt"
        ? () => {
            const { dom, input, destroy } = promptDom(this);
            return { dom, mount: () => input.focus(), destroy };
          }
        : s.phase === "pending"
          ? () => ({ dom: hint("Working… (Esc cancels)") })
          : () => {
              const dom = hint("");
              dom.appendChild(button("Accept ⏎", "cm-ia-accept", () => this.accept()));
              dom.appendChild(button("Discard ⎋", "cm-ia-discard", () => this.reject()));
              return { dom };
            };
    return { pos: s.to, create };
  }

  /** Only while the preview hides the original: in the prompt and pending phases the passage shows
   *  as it is, so an edit inside it goes through and ends the session as any text change (round 3,
   *  L R3-03: it was dropped, keystroke and all). */
  guardsPassage(s: SessionBase): boolean {
    return s.phase === "preview";
  }

  /** The command: open the prompt over the selection. No request yet. */
  start(): void {
    const base = this.begin({
      closing: "Shrike is closing; inline assist isn't available.",
      empty: "Select the text to work on first.",
      tooLong: `Inline assist works on up to ${MAX_SELECTION.toLocaleString("en-US")} characters; select less text.`,
    });
    // The cursor goes to the end of the passage, as for #14: typing ends the session without
    // replacing the passage.
    if (base) this.set({ ...base, phase: "prompt" }, { anchor: base.to }, true);
  }

  /** The prompt's Enter or a preset click: ask, then preview. The editor gets the focus back (the
   *  preview's keys are the editor's). */
  choose(choice: Choice): void {
    this.deps.focus();
    void this.submit(choice);
  }

  /** The prompt's Esc. The focus goes back to the editor now (the field's own key). */
  close(): void {
    this.reject();
    this.focusEditor();
  }

  /** The prompt went away while its field held the focus (any end path). */
  focusEditor(): void {
    this.deps.focus();
  }

  /** Resolves once the preview shows or the attempt ended (message shown). */
  async submit(choice: Choice): Promise<void> {
    const s = this.session();
    if (s?.phase !== "prompt") return;
    if (typedText(choice) === "") return;
    const mode = modeOf(choice);
    const pending: Pending = { ...s, phase: "pending", mode };
    this.set(pending);
    const done = await this.ask(pending, buildRequest(s.original, choice));
    if (!done) return;
    const state = this.deps.target.state;
    const parsed = parseResult(done.completion, s.original, mode, { after: followingText(state.doc, s.to), instruction: typedText(choice), tabSize: state.tabSize });
    if (!parsed.ok) return this.fail(s.token, parsed.error.message);
    if (mode === "replace" && parsed.text === s.original) return this.fail(s.token, "The AI suggested no change.");
    const ops = mode === "replace" ? wordDiff(s.original, parsed.text) : [];
    // The cursor back at the end (it may have moved within the passage): the preview's range is atomic.
    this.set({ ...done.s, phase: "preview", mode, result: parsed.text, closing: parsed.closing?.length ?? 0, ops }, { anchor: s.to });
  }

  /** Tab / ⇧Tab: consumed while a session runs (nothing to cycle). */
  cycle(): boolean {
    return this.session() !== null;
  }

  /** Enter: keep the suggestion. Continue inserts after the passage; the rest replace it. */
  accept(): boolean {
    const s = this.session();
    if (!s) return false;
    if (s.phase !== "preview") return true; // consumed: nothing to keep yet
    const at = s.mode === "continue" ? { from: s.to, to: s.to } : { from: s.from, to: s.to };
    // The cursor ends after the new text, before a closing break (round 3, L R3-04).
    return this.commit(s, { ...at, insert: s.result, cursor: at.from + s.result.length - s.closing }, REFUSED, "The suggestion wasn't applied");
  }
}
