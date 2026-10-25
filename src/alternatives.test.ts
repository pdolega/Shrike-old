import { describe, expect, test, vi } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { EditorView, keymap, type DecorationSet, type KeyBinding, type WidgetType } from "@codemirror/view";
import { deleteCharBackward, deleteCharForward, deleteGroupBackward, deleteGroupForward, historyField, indentMore, transposeChars, isolateHistory, redo, undo, undoDepth } from "@codemirror/commands";
import { AiClient, checkRequest, type AiCall, type AiOutcome, type AiRequest, type Completion } from "./ai";
import { applyChanges, getIdentity, getPersisted } from "./bridge";
import { createEditorState, setEditableEffect } from "./editor";
import { DocumentController, type Host } from "./controller";
import { getEntries, parseEntries, type Entries } from "./sidecar";
import {
  ALTERNATIVES_KIND,
  Alternatives,
  COUNT,
  MAX_SELECTION,
  SYSTEM_PROMPT,
  alternativesExtension,
  buildRequest,
  clipboardExtension,
  clipboardHandlers,
  getSession,
  parseAlternatives,
  replyBudget,
  sessionEffect,
  sessionField,
} from "./alternatives";

const TEXT = "Intro. The quick brown fox jumps. Outro.";
const SEL = { from: 7, to: 33 }; // "The quick brown fox jumps."
const OPTIONS = ["A fast brown fox leaps.", "The swift fox jumps.", "Quickly, the brown fox jumps."];
const flush = () => new Promise((r) => setTimeout(r, 0));
const completion = (text: string, stopReason: string | null = "end_turn"): Completion => ({ text, model: "m", stopReason });

/** An editor (the real extensions; update listeners run as in a view), a fake AiClient whose
 *  replies the test releases, and a fake key check. */
function setup(opts: { text?: string; key?: boolean | (() => Promise<boolean>) } = {}) {
  let state: EditorState = createEditorState(opts.text ?? TEXT, "source");
  let busy = false;
  const dispatched: TransactionSpec[] = [];
  const dispatch = (spec: TransactionSpec) => {
    dispatched.push(spec);
    const tr = state.update(spec);
    const startState = state;
    state = tr.state;
    for (const l of state.facet(EditorView.updateListener)) l({ startState, state, transactions: [tr] } as never);
  };
  const target = { get state() { return state; }, dispatch, isBusy: () => busy };
  const calls: Array<{ id: string; req: AiRequest; resolve: (o: AiOutcome) => void }> = [];
  const cancelled: string[] = [];
  const client = {
    request: (req: AiRequest): AiCall => {
      const id = `req-${calls.length + 1}`;
      let resolve!: (o: AiOutcome) => void;
      const result = new Promise<AiOutcome>((r) => (resolve = r));
      calls.push({ id, req, resolve });
      return { id, result };
    },
    cancel: (id: string) => {
      cancelled.push(id);
      calls.find((c) => c.id === id)?.resolve({ status: "dropped", reason: "cancelled" });
    },
  };
  const key = opts.key ?? true;
  const hasKey = vi.fn(typeof key === "function" ? key : async () => key);
  const notes: string[] = [];
  const alt = new Alternatives({ target, client, hasKey, notify: (m) => void notes.push(m) });
  const select = (from: number, to: number) => dispatch({ selection: { anchor: from, head: to } });
  const reply = async (i: number, outcome: AiOutcome | string) => {
    calls[i].resolve(typeof outcome === "string" ? { status: "ok", completion: completion(outcome), identity: getIdentity(state) } : outcome);
    await flush();
  };
  const run = (cmd: typeof undo) => cmd({ state, dispatch: (tr) => void (state = tr.state) });
  const edit = (from: number, to: number, insert: string) => dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
  /** Starts a session on SEL and delivers OPTIONS: the preview shows alternative 1. */
  const preview = async () => {
    if (state.selection.main.from !== SEL.from || state.selection.main.to !== SEL.to) select(SEL.from, SEL.to);
    const started = alt.start();
    await flush();
    await reply(calls.length - 1, JSON.stringify(OPTIONS));
    await started;
  };
  return {
    alt, target, calls, cancelled, hasKey, notes, dispatched, select, reply, run, edit, preview, dispatch,
    setBusy: (b: boolean) => void (busy = b),
    setState: (s: EditorState) => void (state = s),
    get state() { return state; },
    text: () => state.doc.toString(),
  };
}

/** Everything persisted or undoable: must be identical (same objects) while previewing. */
const snapshot = (s: EditorState) => ({
  doc: s.doc,
  history: s.field(historyField),
  persisted: getPersisted(s),
  entries: getEntries(s),
  selection: s.selection,
});

function decorations(s: EditorState): Array<{ from: number; to: number; text?: string; label?: string; cls?: string; replace: boolean }> {
  const out: ReturnType<typeof decorations> = [];
  for (const d of s.facet(EditorView.decorations)) {
    if (typeof d === "function") continue;
    (d as DecorationSet).between(0, s.doc.length, (from, to, deco) => {
      const w = deco.spec.widget as { text: string; label: string } | undefined;
      out.push({ from, to, text: w?.text, label: w?.label, cls: deco.spec.class, replace: from < to && !!w });
    });
  }
  return out;
}

describe("parseAlternatives", () => {
  const parse = (text: string, original = "x") => parseAlternatives(completion(text), original);

  test("a plain array, a fenced one, one inside prose", () => {
    expect(parse('["a", "b", "c"]')).toEqual({ ok: true, options: ["a", "b", "c"] });
    expect(parse('```json\n["a", "b", "c"]\n```')).toEqual({ ok: true, options: ["a", "b", "c"] });
    expect(parse('Here you go:\n["a [1]", "b", "c"]\nEnjoy.')).toEqual({ ok: true, options: ["a [1]", "b", "c"] });
  });

  test("line breaks normalized; the original's surrounding whitespace kept; markdown untouched", () => {
    expect(parse('["**a**\\r\\nb", " c ", "d\\re"]', "  x\n")).toEqual({ ok: true, options: ["  **a**\nb\n", "  c\n", "  d\ne\n"] });
  });

  test.each([
    ["no array", "Sorry, I can't."],
    ["invalid JSON", '["a", "b", c]'],
    ["two", '["a", "b"]'],
    ["four", '["a", "b", "c", "d"]'],
    ["a non-string", '["a", 2, "c"]'],
    ["an empty string", '["a", "", "c"]'],
    ["blank", '["a", "  \\n ", "c"]'],
    ["a lone surrogate", '["a", "\\ud800", "c"]'],
  ])("malformed: %s", (_, text) => {
    const r = parse(text);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ error: { code: "malformed_response", retryable: false } });
  });

  test("a reply cut off at max_tokens is malformed even if it parses", () => {
    expect(parseAlternatives(completion('["a", "b", "c"]', "max_tokens"), "x")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/cut off/) } });
  });
});

describe("buildRequest", () => {
  test("the passage, the one system prompt, a token budget; a valid request", () => {
    const r = buildRequest("Some *text*.");
    expect(r.system).toBe(SYSTEM_PROMPT);
    expect(SYSTEM_PROMPT).toMatch(/exactly 3/);
    expect(SYSTEM_PROMPT).toMatch(/JSON array/);
    expect(SYSTEM_PROMPT).toMatch(/Markdown/);
    expect(r.messages).toEqual([{ role: "user", content: "<passage>\nSome *text*.\n</passage>" }]);
    expect(checkRequest(r)).toBeNull();
    expect(checkRequest(buildRequest("x".repeat(MAX_SELECTION)))).toBeNull();
  });
});

describe("starting", () => {
  test("no selection, a blank one, or one too long: a message, no key check, no request", async () => {
    const t = setup();
    await t.alt.start();
    t.select(6, 7); // " "
    await t.alt.start();
    expect(t.notes).toEqual(["Select the text to rewrite first.", "Select the text to rewrite first."]);
    const long = setup({ text: "y".repeat(MAX_SELECTION + 1) });
    long.select(0, MAX_SELECTION + 1);
    await long.alt.start();
    expect(long.notes[0]).toMatch(/select less/);
    for (const x of [t, long]) {
      expect(x.hasKey).not.toHaveBeenCalled();
      expect(x.calls).toEqual([]);
      expect(getSession(x.state)).toBeNull();
    }
  });

  test("no key: a message, no request, nothing changed", async () => {
    const t = setup({ key: false });
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    await t.alt.start();
    expect(t.notes).toEqual(["Set an Anthropic API key first (Shrike › AI API Key…)."]);
    expect(t.calls).toEqual([]);
    expect(getSession(t.state)).toBeNull();
    expect(snapshot(t.state)).toEqual(before);
  });

  test("a failing key check: a message, no request", async () => {
    const t = setup({ key: () => Promise.reject("keychain locked") });
    t.select(SEL.from, SEL.to);
    await t.alt.start();
    expect(t.notes[0]).toMatch(/keychain locked/);
    expect(t.calls).toEqual([]);
    expect(getSession(t.state)).toBeNull();
  });

  test("pending: a thinking mark over the selection, the request carries the selected text", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    void t.alt.start();
    await flush();
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].req).toEqual(buildRequest("The quick brown fox jumps."));
    expect(getSession(t.state)).toMatchObject({ phase: "pending", requestId: "req-1", ...SEL });
    expect(decorations(t.state)).toEqual([{ ...SEL, cls: "cm-alt-thinking", replace: false, text: undefined, label: undefined }]);
    // The cursor sits at the passage's end (typing must not replace it); nothing else moved.
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.to, head: SEL.to });
    expect({ ...snapshot(t.state), selection: null }).toEqual({ ...before, selection: null });
    expect(snapshot(t.state).doc).toBe(before.doc);
    expect(snapshot(t.state).history).toBe(before.history);
  });
});

describe("preview", () => {
  test("cycling shows each alternative in place, then the original; no document edits, no history", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    await t.preview();
    const cursor = t.state.selection;
    expect(cursor.main).toMatchObject({ anchor: SEL.to, head: SEL.to });
    const seen: Array<string | undefined> = [];
    for (let i = 0; i < 2 * (COUNT + 1); i++) {
      const s = getSession(t.state)!;
      expect(s.phase).toBe("preview");
      const [d] = decorations(t.state);
      seen.push(d.replace ? `${d.label}:${d.text}` : d.cls);
      expect(t.text()).toBe(TEXT);
      const now = snapshot(t.state);
      expect(now.doc).toBe(before.doc);
      expect(now.history).toBe(before.history);
      expect(now.entries).toBe(before.entries);
      expect(now.persisted).toEqual(before.persisted);
      expect(now.selection).toBe(cursor);
      t.alt.cycle(1);
    }
    expect(seen.slice(0, 4)).toEqual([`1/3:${OPTIONS[0]}`, `2/3:${OPTIONS[1]}`, `3/3:${OPTIONS[2]}`, "cm-alt-original"]);
    expect(seen.slice(4)).toEqual(seen.slice(0, 4));
    // Backwards wraps too.
    t.alt.cycle(-1);
    expect(decorations(t.state)[0].cls).toBe("cm-alt-original");
    t.alt.cycle(-1);
    expect(decorations(t.state)[0]).toMatchObject({ ...SEL, replace: true, text: OPTIONS[2], label: "3/3" });
    expect(undoDepth(t.state)).toBe(0);
    // The decorations are the only visible change: a session-free state shows none.
    expect(decorations(before.doc === t.state.doc ? t.state.update({ effects: sessionEffect.of(null) }).state : t.state)).toEqual([]);
  });

  test("the original stop marks the original text and labels it", async () => {
    const t = setup();
    await t.preview();
    for (let i = 0; i < COUNT; i++) t.alt.cycle(1);
    expect(decorations(t.state)).toEqual([
      { ...SEL, cls: "cm-alt-original", replace: false, text: undefined, label: undefined },
      { from: SEL.to, to: SEL.to, cls: undefined, replace: false, text: "", label: "original" },
    ]);
  });

  test("reject restores exactly the original view; the document never changed", async () => {
    const t = setup({ text: TEXT.slice(0, -1) });
    t.edit(TEXT.length - 1, TEXT.length - 1, "."); // some history first
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    await t.preview();
    t.alt.cycle(1);
    expect(t.alt.reject()).toBe(true);
    expect(getSession(t.state)).toBeNull();
    expect(decorations(t.state)).toEqual([]);
    const now = snapshot(t.state);
    expect(now.doc).toBe(before.doc);
    expect(now.history).toBe(before.history);
    expect(now.entries).toBe(before.entries);
    expect(now.persisted).toEqual(before.persisted);
    // Undo still undoes the user's own last edit, nothing else.
    t.run(undo);
    expect(t.text()).toBe(TEXT.slice(0, -1));
    expect(t.alt.reject()).toBe(false);
  });

  test("accepting while the original shows is a reject", async () => {
    const t = setup();
    await t.preview();
    for (let i = 0; i < COUNT; i++) t.alt.cycle(1);
    expect(t.alt.accept()).toBe(true);
    expect(t.text()).toBe(TEXT);
    expect(getSession(t.state)).toBeNull();
    expect(getEntries(t.state)).toEqual([]);
  });

  test("an unrelated edit ends the session (= reject): the edit is kept, nothing is rewritten", async () => {
    const t = setup();
    await t.preview();
    t.edit(TEXT.length, TEXT.length, "!");
    expect(getSession(t.state)).toBeNull();
    expect(decorations(t.state)).toEqual([]);
    expect(t.alt.accept()).toBe(false);
    expect(t.text()).toBe(TEXT + "!");
    expect(getEntries(t.state)).toEqual([]);
  });

  test("a new editor state (New/Open/Reload) has no session", async () => {
    const t = setup();
    await t.preview();
    t.setState(createEditorState(TEXT, "source"));
    expect(getSession(t.state)).toBeNull();
    expect(t.alt.accept()).toBe(false);
    expect(t.alt.cycle(1)).toBe(false);
  });

  test("running the command again ends the session and starts a new one", async () => {
    const t = setup();
    await t.preview();
    t.select(0, 6);
    void t.alt.start();
    await flush();
    expect(getSession(t.state)).toMatchObject({ phase: "pending", from: 0, to: 6, requestId: "req-2" });
    expect(t.text()).toBe(TEXT);
  });
});

describe("accept", () => {
  test("one undo group: text and sidecar entry; undo restores both, redo re-applies both", async () => {
    const t = setup({ text: TEXT.slice(0, -1) });
    t.edit(TEXT.length - 1, TEXT.length - 1, "."); // a human edit just before: must not merge with the rewrite
    t.select(SEL.from, SEL.to);
    await t.preview();
    t.alt.cycle(1);
    const depth = undoDepth(t.state);
    const rev = getIdentity(t.state).revision;
    expect(t.alt.accept()).toBe(true);
    const accepted = TEXT.slice(0, SEL.from) + OPTIONS[1] + TEXT.slice(SEL.to);
    expect(t.text()).toBe(accepted);
    expect(getIdentity(t.state).revision).toBe(rev + 1); // one transaction
    expect(undoDepth(t.state)).toBe(depth + 1);
    expect(getSession(t.state)).toBeNull();
    const entries = getEntries(t.state);
    expect(entries).toHaveLength(1);
    const [e] = entries;
    expect(e).toMatchObject({ kind: ALTERNATIVES_KIND, v: 1, from: SEL.from, to: SEL.from + OPTIONS[1].length });
    expect(e.data).toEqual({ original: "The quick brown fox jumps.", rejected: [OPTIONS[0], OPTIONS[2]] });
    expect(t.state.sliceDoc(e.from, e.to)).toBe(OPTIONS[1]);

    t.run(undo);
    expect(t.text()).toBe(TEXT);
    expect(getEntries(t.state)).toEqual([]);
    t.run(redo);
    expect(t.text()).toBe(accepted);
    expect(getEntries(t.state)).toEqual(entries);
    t.run(undo);
    t.run(undo); // the human edit, separately
    expect(t.text()).toBe(TEXT.slice(0, -1));
  });

  test("the first alternative, accepted straight away", async () => {
    const t = setup();
    await t.preview();
    t.alt.accept();
    expect(t.text()).toBe(TEXT.slice(0, SEL.from) + OPTIONS[0] + TEXT.slice(SEL.to));
    expect(getEntries(t.state)[0].data).toEqual({ original: TEXT.slice(SEL.from, SEL.to), rejected: [OPTIONS[1], OPTIONS[2]] });
  });

  test("refused when the text changed since the request (stale revision): message, nothing changes", async () => {
    const t = setup();
    await t.preview();
    const s = getSession(t.state)!;
    // The session ends on any text change, so a stale one can only be installed: the re-check is
    // the second line of defense.
    t.edit(TEXT.length, TEXT.length, "!");
    t.target.dispatch({ effects: sessionEffect.of(s) });
    const before = snapshot(t.state);
    expect(t.alt.accept()).toBe(true);
    expect(t.notes).toEqual(["The text changed since the alternatives were made; nothing was replaced."]);
    expect(snapshot(t.state)).toEqual({ ...before, persisted: before.persisted });
    expect(t.state.doc).toBe(before.doc);
    expect(getEntries(t.state)).toEqual([]);
    expect(getSession(t.state)).toBeNull();
  });

  test("refused when the document was replaced", async () => {
    const t = setup();
    await t.preview();
    const s = getSession(t.state)!;
    t.setState(createEditorState(TEXT, "source"));
    t.target.dispatch({ effects: sessionEffect.of(s) });
    const doc = t.state.doc;
    t.alt.accept();
    expect(t.notes).toEqual(["The document changed since the alternatives were made; nothing was replaced."]);
    expect(t.state.doc).toBe(doc);
    expect(getEntries(t.state)).toEqual([]);
  });

  test("busy (a save or dialog running): refused, the session stays; accepted once idle", async () => {
    const t = setup();
    await t.preview();
    t.setBusy(true);
    t.alt.accept();
    expect(t.notes).toEqual(["Shrike is busy; try again in a moment."]);
    expect(t.text()).toBe(TEXT);
    expect(getSession(t.state)?.phase).toBe("preview");
    t.setBusy(false);
    t.alt.accept();
    expect(t.text()).toBe(TEXT.slice(0, SEL.from) + OPTIONS[0] + TEXT.slice(SEL.to));
  });

  test("the sidecar entry survives save and reopen, and maps through later edits", async () => {
    const disk: Record<string, { text: string; sidecar: unknown }> = { "/a.md": { text: TEXT, sidecar: [] } };
    const host: Host = {
      readFile: async (p) => ({ text: disk[p].text, baseline: p, sidecar: { status: "loaded", entries: JSON.parse(JSON.stringify(disk[p].sidecar)) } }),
      writeFile: async (p, c, _b, sidecar: Entries) => {
        disk[p] = { text: c, sidecar: JSON.parse(JSON.stringify(sidecar)) };
        return { status: "saved", path: p, baseline: p };
      },
      pickOpenPath: async () => "/a.md",
      pickSavePath: async () => "/a.md",
      askSaveChanges: async () => "cancel",
      askExternalChange: async () => "cancel",
      showError: async (_t, m) => void console.error(m),
      setTitle: () => {},
      takeRecovery: async () => null,
    };
    let state!: EditorState;
    const editor = {
      getState: () => state,
      setState: (s: EditorState) => void (state = s),
      dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
      setEditable: () => {},
    };
    const c = new DocumentController(host, editor, () => {});
    await c.openPath("/a.md");
    const calls: Array<(o: AiOutcome) => void> = [];
    const alt = new Alternatives({
      target: { get state() { return state; }, dispatch: editor.dispatch, isBusy: () => c.isBusy() },
      client: { request: () => ({ id: "r", result: new Promise((r) => calls.push(r)) }), cancel: () => {} },
      hasKey: async () => true,
      notify: (m) => { throw new Error(m); },
    });
    editor.dispatch({ selection: { anchor: SEL.from, head: SEL.to } });
    const started = alt.start();
    await flush();
    calls[0]({ status: "ok", completion: completion(JSON.stringify(OPTIONS)), identity: getIdentity(state) });
    await started;
    alt.cycle(1);
    alt.accept();
    const [kept] = getEntries(state);
    expect(c.isDirty()).toBe(true);
    expect(await c.save()).toBe(true);
    expect(c.isDirty()).toBe(false);
    expect(disk["/a.md"].sidecar).toEqual([kept]);

    await c.newDocument();
    await c.openPath("/a.md");
    expect(state.doc.toString()).toBe(TEXT.slice(0, SEL.from) + OPTIONS[1] + TEXT.slice(SEL.to));
    expect(getEntries(state)).toEqual([kept]);
    expect(parseEntries(disk["/a.md"].sidecar, state.doc.length)).toEqual([kept]);

    // Typing before it shifts it; typing inside keeps it over the (grown) text.
    editor.dispatch({ changes: { from: 0, insert: ">> " } });
    expect(getEntries(state)[0]).toMatchObject({ from: kept.from + 3, to: kept.to + 3, data: kept.data });
    editor.dispatch({ changes: { from: kept.from + 5, insert: "very " } });
    expect(getEntries(state)[0]).toMatchObject({ from: kept.from + 3, to: kept.to + 8 });
    // Deleting its whole text removes it (the #13 rule); undo brings it back.
    const e = getEntries(state)[0];
    editor.dispatch({ changes: { from: e.from, to: e.to }, annotations: isolateHistory.of("full") });
    expect(getEntries(state)).toEqual([]);
    undo({ state, dispatch: (tr) => void (state = tr.state) });
    expect(getEntries(state)[0]).toEqual(e);
  });
});

describe("failures and cancelling: nothing changes", () => {
  const failed = async (outcome: AiOutcome | string) => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    const started = t.alt.start();
    await flush();
    await t.reply(0, outcome);
    await started;
    expect(getSession(t.state)).toBeNull();
    expect(decorations(t.state)).toEqual([]);
    const now = snapshot(t.state);
    expect(now.doc).toBe(before.doc);
    expect(now.history).toBe(before.history);
    expect(now.entries).toBe(before.entries);
    expect(now.persisted).toEqual(before.persisted);
    return t;
  };

  test("a request error: its message", async () => {
    const t = await failed({ status: "error", error: { code: "rate_limited", message: "Too many requests", retryable: true } });
    expect(t.notes).toEqual(["Too many requests"]);
  });

  test("a malformed or short reply: a message", async () => {
    expect((await failed('["only", "two"]')).notes).toEqual(["The reply didn't hold exactly 3 alternatives."]);
    expect((await failed("no list here")).notes).toEqual(["The reply had no list of alternatives."]);
  });

  test("a dropped result (stale / replaced): silently ended", async () => {
    expect((await failed({ status: "dropped", reason: "stale" })).notes).toEqual([]);
  });

  test("Esc while pending cancels the request via the client; the late reply is ignored", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const before = snapshot(t.state);
    const started = t.alt.start();
    await flush();
    expect(t.alt.reject()).toBe(true);
    expect(t.cancelled).toEqual(["req-1"]);
    await started;
    expect(getSession(t.state)).toBeNull();
    expect(t.notes).toEqual([]);
    expect(snapshot(t.state)).toEqual(before);
    expect(t.state.doc).toBe(before.doc);
  });

  test("Esc during the key check: no request is ever made", async () => {
    let answer!: (b: boolean) => void;
    const t = setup({ key: () => new Promise((r) => (answer = r)) });
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    expect(getSession(t.state)?.phase).toBe("pending");
    t.alt.reject();
    answer(true);
    await started;
    expect(t.calls).toEqual([]);
    expect(getSession(t.state)).toBeNull();
  });

  test("an edit while pending ends the session and cancels the request", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    await flush();
    t.edit(0, 0, "x");
    expect(getSession(t.state)).toBeNull();
    expect(t.cancelled).toEqual(["req-1"]);
    await started;
    expect(t.text()).toBe("x" + TEXT);
    expect(getEntries(t.state)).toEqual([]);
  });

  test("with the real AiClient: bound to the document's id and revision; an edit cancels it in Rust", async () => {
    let state: EditorState = createEditorState(TEXT, "source");
    const sent: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invoke = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      sent.push({ cmd, args });
      if (cmd === "ai_page") return Promise.resolve(1);
      return new Promise(() => {}); // never answers
    }) as never;
    const client = new AiClient(() => getIdentity(state), invoke);
    const dispatch = (spec: TransactionSpec) => {
      const startState = state;
      state = state.update(spec).state;
      for (const l of state.facet(EditorView.updateListener)) l({ startState, state } as never);
    };
    const alt = new Alternatives({ target: { get state() { return state; }, dispatch, isBusy: () => false }, client, hasKey: async () => true, notify: () => {} });
    dispatch({ changes: { from: 0, insert: "#" } });
    dispatch({ selection: { anchor: SEL.from + 1, head: SEL.to + 1 } });
    const started = alt.start();
    await flush();
    const req = sent.find((s) => s.cmd === "ai_request")!;
    expect(req.args).toMatchObject({ documentId: getIdentity(state).id, revision: 1, request: buildRequest(TEXT.slice(SEL.from, SEL.to)) });
    dispatch({ changes: { from: 0, insert: "x" } });
    await started;
    expect(sent.filter((s) => s.cmd === "ai_cancel")).toEqual([{ cmd: "ai_cancel", args: { requestId: req.args!.requestId } }]);
    expect(getSession(state)).toBeNull();
    expect(client.inFlight).toBe(0);
  });
});

test("the session field is part of every editor state", () => {
  const s = createEditorState("x", "source");
  expect(s.field(sessionField)).toBeNull();
});

describe("round 1", () => {
  /** The installed Alternatives bindings (Tab, ⇧Tab, Enter, Esc), run as CodeMirror would. */
  const bindings = (s: EditorState): readonly KeyBinding[] => {
    const found = s.facet(keymap).find((b) => b.map((x) => x.key).join().startsWith("Tab,Shift-Tab,Enter,Escape,Backspace"));
    expect(found).toBeDefined();
    return found!;
  };
  const press = (t: ReturnType<typeof setup>, key: string) =>
    bindings(t.state).find((b) => b.key === key)!.run!({ get state() { return t.state; }, dispatch: t.target.dispatch } as unknown as EditorView);

  test("L1/R1-01: idle, the four keys pass through", () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    for (const key of ["Tab", "Shift-Tab", "Enter", "Escape"]) expect(press(t, key)).toBe(false);
    expect(t.text()).toBe(TEXT);
  });

  test("L1: pending, all four are consumed; Enter, Tab and ⇧Tab do nothing, Esc cancels", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    await flush();
    const before = snapshot(t.state);
    for (const key of ["Enter", "Tab", "Shift-Tab"]) {
      expect(press(t, key)).toBe(true);
      expect(snapshot(t.state)).toEqual(before);
      expect(getSession(t.state)?.phase).toBe("pending");
    }
    expect(t.cancelled).toEqual([]);
    expect(press(t, "Escape")).toBe(true);
    expect(t.cancelled).toEqual(["req-1"]);
    await started;
    expect(t.text()).toBe(TEXT);
  });

  test("R1-01: preview, the keys cycle, accept and reject", async () => {
    const t = setup();
    await t.preview();
    expect(press(t, "Tab")).toBe(true);
    expect(getSession(t.state)).toMatchObject({ index: 1 });
    expect(press(t, "Shift-Tab")).toBe(true);
    expect(press(t, "Shift-Tab")).toBe(true);
    expect(getSession(t.state)).toMatchObject({ index: COUNT });
    expect(press(t, "Escape")).toBe(true);
    expect(getSession(t.state)).toBeNull();
    expect(t.text()).toBe(TEXT);
    await t.preview();
    expect(press(t, "Enter")).toBe(true);
    expect(t.text()).toBe(TEXT.slice(0, SEL.from) + OPTIONS[0] + TEXT.slice(SEL.to));
  });

  test("R1-02/L2: busy or frozen: a message, no key check, no request, a running session kept", async () => {
    const t = setup();
    await t.preview();
    t.setBusy(true);
    void t.alt.start(); // not awaited: a regression would wait for a reply that never comes
    await flush();
    expect(t.notes).toEqual(["Shrike is busy; try again in a moment."]);
    expect(t.hasKey).toHaveBeenCalledTimes(1);
    expect(t.calls).toHaveLength(1);
    expect(getSession(t.state)?.phase).toBe("preview");
    const f = setup();
    f.select(SEL.from, SEL.to);
    f.target.dispatch({ effects: setEditableEffect(false) });
    await f.alt.start();
    expect(f.notes).toEqual(["Shrike is closing; alternatives aren't available."]);
    expect(f.hasKey).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  test("L3: a new editor state cancels the pending request (documentReplaced); a preview or no session: nothing to cancel", async () => {
    const t = setup();
    t.alt.documentReplaced();
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    await flush();
    t.alt.documentReplaced();
    t.setState(createEditorState("other", "source"));
    expect(t.cancelled).toEqual(["req-1"]);
    await started;
    expect(t.notes).toEqual([]);
    const p = setup();
    await p.preview();
    p.alt.documentReplaced();
    expect(p.cancelled).toEqual([]);
  });

  test("L3: through the controller: New / Open while pending cancels the request", async () => {
    const host = {
      readFile: async () => ({ text: "file", baseline: "b" }),
      writeFile: async () => ({ status: "saved" as const, path: "/a.md", baseline: "b" }),
      pickOpenPath: async () => "/a.md",
      pickSavePath: async () => null,
      askSaveChanges: async () => "discard" as const,
      askExternalChange: async () => "cancel" as const,
      showError: async () => {},
      setTitle: () => {},
      takeRecovery: async () => null,
    };
    let state!: EditorState;
    let alt!: Alternatives;
    const cancelled: string[] = [];
    const editor = {
      getState: () => state,
      setState: (s: EditorState) => (alt?.documentReplaced(), void (state = s)), // as main.ts wires it
      dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
      setEditable: () => {},
    };
    const c = new DocumentController(host, editor, () => {});
    alt = new Alternatives({
      target: { get state() { return state; }, dispatch: editor.dispatch, isBusy: () => c.isBusy() },
      client: { request: () => ({ id: "r", result: new Promise(() => {}) }), cancel: (id) => void cancelled.push(id) },
      hasKey: async () => true,
      notify: () => {},
    });
    editor.dispatch({ changes: { from: 0, insert: TEXT }, selection: { anchor: SEL.from, head: SEL.to } });
    void alt.start();
    await flush();
    await c.open();
    expect(state.doc.toString()).toBe("file");
    expect(cancelled).toEqual(["r"]);
  });

  test("R1-03: a multi-line preview reports its line breaks", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    await flush();
    await t.reply(0, JSON.stringify(["first\nsecond\nthird", "one line", "a\nb"]));
    await started;
    const widgetOf = () => {
      let w: { lineBreaks: number } | undefined;
      for (const d of t.state.facet(EditorView.decorations))
        if (typeof d !== "function") (d as DecorationSet).between(0, t.state.doc.length, (_f, _t, deco) => void (w = deco.spec.widget ?? w));
      return w!;
    };
    expect(widgetOf().lineBreaks).toBe(2);
    t.alt.cycle(1);
    expect(widgetOf().lineBreaks).toBe(0);
    t.alt.cycle(1);
    expect(widgetOf().lineBreaks).toBe(1);
    t.alt.cycle(1);
    expect(widgetOf().lineBreaks).toBe(0); // the "original" label
  });

  test("L4: the reply budget fits three CJK rewrites; a passage whose budget exceeds the cap is refused", async () => {
    const cjk = "我们明天开会讨论项目进度。".repeat(100); // 1 300 characters
    expect(replyBudget(cjk)).toBe(1_024 + 4 * cjk.length);
    expect(buildRequest(cjk).maxTokens).toBe(1_024 + 4 * 1_300);
    expect(buildRequest("x".repeat(MAX_SELECTION)).maxTokens).toBe(1_024 + 2 * MAX_SELECTION);
    expect(replyBudget("é a")).toBe(1_024 + 4 + 2 * 2);
    const big = "字".repeat(4_000); // within MAX_SELECTION, but 1 024 + 16 000 tokens > 16 000
    const t = setup({ text: big });
    t.select(0, big.length);
    void t.alt.start();
    await flush();
    expect(t.notes).toEqual([expect.stringMatching(/select less/)]);
    expect(t.hasKey).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    const ok = setup({ text: "字".repeat(3_744) }); // 1 024 + 4 × 3 744 = 15 000
    ok.select(0, 3_744);
    void ok.alt.start();
    await flush();
    expect(ok.calls).toHaveLength(1);
  });

  test("L5: typing or Backspace during the preview leaves the original intact; reject restores the selection", async () => {
    const t = setup();
    await t.preview();
    const at = t.state.selection.main.head;
    expect(at).toBe(SEL.to);
    t.edit(at, at, "x");
    expect(getSession(t.state)).toBeNull();
    expect(t.text()).toBe(TEXT.slice(0, SEL.to) + "x" + TEXT.slice(SEL.to));
    const r = setup();
    r.dispatch({ selection: { anchor: SEL.to, head: SEL.from } }); // a backwards selection
    await r.preview();
    r.alt.reject();
    expect(r.state.selection.main).toMatchObject({ anchor: SEL.to, head: SEL.from });
    // Moved meanwhile (to the passage start, still inside): kept where the user put it.
    const m = setup();
    await m.preview();
    m.select(SEL.from, SEL.from);
    expect(getSession(m.state)).not.toBeNull();
    expect(m.alt.reject()).toBe(true);
    expect(getSession(m.state)).toBeNull();
    expect(m.state.selection.main).toMatchObject({ anchor: SEL.from, head: SEL.from });
  });

  test("L6: '[' or ']' in prose around the array", () => {
    const parse = (text: string) => parseAlternatives(completion(text), "x");
    expect(parse('Here are rewrites of [the intro](#a):\n["x", "y", "z"]')).toEqual({ ok: true, options: ["x", "y", "z"] });
    expect(parse('["x", "y", "z"]\nSee [1] and [docs](https://e.x).')).toEqual({ ok: true, options: ["x", "y", "z"] });
    expect(parse('Note [a]: ["see [this](u)", "y", "z"] [end]')).toEqual({ ok: true, options: ["see [this](u)", "y", "z"] });
    expect(parse('[["a", "b", "c"]]')).toEqual({ ok: true, options: ["a", "b", "c"] }); // the inner list
    expect(parse('Options [draft]: ["a", "b"]')).toMatchObject({ ok: false, error: { message: "The reply didn't hold exactly 3 alternatives." } });
    expect(parse("[" + '"a", '.repeat(5_000) + "]")).toMatchObject({ ok: false });
  });

  test("L7: a key-check failure after the attempt ended shows nothing", async () => {
    let fail!: (e: unknown) => void;
    const t = setup({ key: () => new Promise((_, r) => (fail = r)) });
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    t.alt.reject();
    fail("keychain locked");
    await started;
    expect(t.notes).toEqual([]);
    expect(t.calls).toEqual([]);
  });
});

describe("round 2", () => {
  const viewOf = (t: ReturnType<typeof setup>) => ({ get state() { return t.state; }, dispatch: t.target.dispatch }) as unknown as EditorView;
  const keyBindings = (s: EditorState) => s.facet(keymap).find((b) => b[0]?.key === "Tab" && b[2]?.key === "Enter")!;
  const press = (t: ReturnType<typeof setup>, key: string) => keyBindings(t.state).find((b) => b.key === key)!.run!(viewOf(t));

  test("L1: a selection moved outside the passage ends the session (reject); Enter then reaches the editor", async () => {
    const t = setup();
    await t.preview();
    t.select(TEXT.length, TEXT.length); // clicked elsewhere
    expect(getSession(t.state)).toBeNull();
    expect(t.state.selection.main).toMatchObject({ anchor: TEXT.length, head: TEXT.length }); // the new selection stays
    expect(press(t, "Enter")).toBe(false); // falls through to insertNewline
    expect(press(t, "Tab")).toBe(false);
    expect(t.text()).toBe(TEXT);
    expect(getEntries(t.state)).toEqual([]);
    // A cursor at an edge is fine; one step past an edge ends it.
    const e = setup();
    await e.preview();
    e.select(SEL.from, SEL.from);
    expect(getSession(e.state)?.phase).toBe("preview");
    e.select(SEL.from - 1, SEL.from - 1);
    expect(getSession(e.state)).toBeNull();
    const u = setup();
    await u.preview();
    u.select(SEL.to + 1, SEL.to + 1);
    expect(getSession(u.state)).toBeNull();
  });

  test("L1: a pending session ends too, and its request is cancelled", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    void t.alt.start();
    await flush();
    t.select(0, 3);
    expect(getSession(t.state)).toBeNull();
    expect(t.cancelled).toEqual(["req-1"]);
  });

  test("R2-01/L2: deleting keys reject without editing: the whole original survives", async () => {
    for (const key of ["Backspace", "Delete", "Mod-Backspace", "Alt-Backspace", "Mod-Delete", "Alt-Delete", "Ctrl-h", "Ctrl-d", "Ctrl-k", "Ctrl-Alt-h"]) {
      const t = setup();
      await t.preview();
      const doc = t.state.doc;
      expect(press(t, key)).toBe(true);
      expect(t.state.doc).toBe(doc);
      expect(getSession(t.state)).toBeNull();
      expect(t.state.selection.main).toMatchObject({ anchor: SEL.from, head: SEL.to }); // as Esc
    }
    const idle = setup();
    expect(press(idle, "Backspace")).toBe(false);
  });

  test("R2-01/L2: delete commands reaching the hidden original by another route edit nothing (atomic range + filter)", async () => {
    for (const cmd of [deleteCharBackward, deleteGroupBackward]) {
      for (const phase of ["preview", "pending"]) {
        const t = setup();
        if (phase === "preview") await t.preview();
        else {
          t.select(SEL.from, SEL.to);
          void t.alt.start();
          await flush();
        }
        const history = t.state.field(historyField);
        cmd(viewOf(t));
        expect(t.text()).toBe(TEXT);
        expect(getSession(t.state)).toBeNull();
        expect(t.state.field(historyField)).toBe(history);
      }
    }
    // Forward from the cursor (the passage end) deletes text after the passage: an ordinary edit
    // that ends the session; the original is intact.
    for (const cmd of [deleteCharForward, deleteGroupForward]) {
      const t = setup();
      await t.preview();
      cmd(viewOf(t));
      expect(t.text().length).toBeLessThan(TEXT.length);
      expect(t.text().slice(0, SEL.to)).toBe(TEXT.slice(0, SEL.to));
      expect(getSession(t.state)).toBeNull();
    }
    // Atomic only while previewing: no session, a deletion is an ordinary edit.
    const t = setup();
    t.select(SEL.to, SEL.to);
    deleteCharBackward(viewOf(t));
    expect(t.text()).toBe(TEXT.slice(0, SEL.to - 1) + TEXT.slice(SEL.to));
  });

  test("R2-01: while previewing, the passage is one atomic range (the cursor skips the hidden original); not while pending or idle", async () => {
    const atomic = (t: ReturnType<typeof setup>) => {
      const out: Array<[number, number]> = [];
      for (const f of t.state.facet(EditorView.atomicRanges)) f(viewOf(t)).between(0, t.state.doc.length, (from, to) => void out.push([from, to]));
      return out;
    };
    const t = setup();
    expect(atomic(t)).toEqual([]);
    t.select(SEL.from, SEL.to);
    void t.alt.start();
    await flush();
    expect(atomic(t)).toEqual([]);
    await t.reply(0, JSON.stringify(OPTIONS));
    expect(atomic(t)).toEqual([[SEL.from, SEL.to]]);
    t.alt.reject();
    expect(atomic(t)).toEqual([]);
  });

  test("R2-02/L3: candidate generation is bounded: a bracket-heavy reply parses at most 64 slices, quickly", () => {
    // A counting stand-in (no call log: an unbounded regression makes millions of calls), which
    // stops parsing past the budget so such a regression fails on the count, not out of memory.
    const real = JSON.parse;
    let calls = 0;
    JSON.parse = ((text: string) => (++calls > 64 ? (() => { throw new SyntaxError("over budget"); })() : real(text))) as typeof JSON.parse;
    try {
      const text = '["a"],'.repeat(5_000) + '["x", "y", "z"]';
      const t0 = performance.now();
      const r = parseAlternatives(completion(text), "x");
      const ms = performance.now() - t0;
      expect(calls).toBeLessThanOrEqual(64);
      expect(r.ok).toBe(false); // the valid list is past the attempt budget
      expect(ms).toBeLessThan(500);
    } finally {
      JSON.parse = real;
    }
  });

  test("R2-04: an earlier string-array candidate that isn't the list doesn't stop the search", () => {
    expect(parseAlternatives(completion('Draft ["discard"]\nRewrites ["a", "b", "c"]'), "x")).toEqual({ ok: true, options: ["a", "b", "c"] });
  });

  test("R2-03: a cursor moved after the passage is kept (the session ended; nothing restores the old selection)", async () => {
    const t = setup();
    await t.preview();
    t.select(SEL.to + 2, SEL.to + 2);
    expect(t.alt.reject()).toBe(false);
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.to + 2, head: SEL.to + 2 });
  });

  test("L4: undo after accepting restores the passage selection, so ⌥⌘A works again", async () => {
    const t = setup();
    await t.preview();
    t.alt.accept();
    expect(t.text()).not.toBe(TEXT);
    t.run(undo);
    expect(t.text()).toBe(TEXT);
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.from, head: SEL.to });
    void t.alt.start();
    await flush();
    expect(t.notes).toEqual([]);
    expect(t.calls).toHaveLength(2);
  });

  test("L4: accept refused as busy keeps the session with the cursor off the hidden passage", async () => {
    const t = setup();
    await t.preview();
    t.setBusy(true);
    t.alt.accept();
    expect(getSession(t.state)?.phase).toBe("preview");
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.to, head: SEL.to });
  });
});

describe("round 3", () => {
  const viewOf = (t: ReturnType<typeof setup>) => ({ get state() { return t.state; }, dispatch: t.target.dispatch }) as unknown as EditorView;
  /** Starts a session on SEL and waits until its request is sent; `done`: the start() promise
   *  (not awaited here: it settles only with the reply). */
  const pending = async (t: ReturnType<typeof setup>) => {
    t.select(SEL.from, SEL.to);
    const done = t.alt.start();
    await flush();
    return { done };
  };
  const accepted = TEXT.slice(0, SEL.from) + OPTIONS[0] + TEXT.slice(SEL.to);

  test("L1: after accept the cursor sits after the inserted text: typing appends, never replaces it", async () => {
    const t = setup();
    await t.preview();
    t.alt.accept();
    const end = SEL.from + OPTIONS[0].length;
    expect(t.state.selection.main).toMatchObject({ anchor: end, head: end });
    t.edit(end, end, "!");
    expect(t.text()).toBe(TEXT.slice(0, SEL.from) + OPTIONS[0] + "!" + TEXT.slice(SEL.to));
    t.run(undo);
    t.run(undo);
    expect(t.text()).toBe(TEXT);
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.from, head: SEL.to });
  });

  test("R3-03: accept → undo restores a backwards passage selection", async () => {
    const t = setup();
    t.dispatch({ selection: { anchor: SEL.to, head: SEL.from } });
    await t.preview();
    t.alt.accept();
    expect(t.text()).toBe(accepted);
    t.run(undo);
    expect(t.text()).toBe(TEXT);
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.to, head: SEL.from });
  });

  test("L2/L3/R3-02: any non-empty selection ends the session (pending and preview), so nothing can be typed over or copied from hidden text", async () => {
    for (const phase of ["pending", "preview"]) {
      for (const [a, h] of [[SEL.from + 2, SEL.to - 2], [SEL.from + 2, SEL.to + 1], [SEL.to, SEL.from], [SEL.from - 1, SEL.from + 1]]) {
        const t = setup();
        let started: Promise<void> | undefined;
        if (phase === "pending") started = (await pending(t)).done;
        else await t.preview();
        t.select(a, h);
        expect(getSession(t.state)).toBeNull();
        expect(t.state.selection.main).toMatchObject({ anchor: a, head: h }); // the new selection stays
        if (started) {
          expect(t.cancelled).toEqual(["req-1"]);
          await started;
        }
        expect(t.text()).toBe(TEXT);
      }
    }
  });

  test("L2: a cursor moved within the passage while pending goes back to its end when the preview opens", async () => {
    const t = setup();
    const started = (await pending(t)).done;
    t.select(SEL.from + 3, SEL.from + 3);
    expect(getSession(t.state)?.phase).toBe("pending");
    await t.reply(0, JSON.stringify(OPTIONS));
    await started;
    expect(getSession(t.state)?.phase).toBe("preview");
    expect(t.state.selection.main).toMatchObject({ anchor: SEL.to, head: SEL.to });
  });

  test("L2: user edits reaching into the hidden text are dropped and end the session: typing over it, paste, Ctrl-t, indentMore", async () => {
    const intact = async (phase: string, edit: (t: ReturnType<typeof setup>) => void, text = TEXT, sel = SEL) => {
      const t = setup({ text });
      t.select(sel.from, sel.to);
      const started = t.alt.start();
      await flush();
      if (phase === "preview") {
        await t.reply(0, JSON.stringify(OPTIONS));
        await started;
        expect(getSession(t.state)?.phase).toBe("preview");
      }
      const history = t.state.field(historyField);
      edit(t);
      expect(t.text()).toBe(text);
      expect(getSession(t.state)).toBeNull();
      expect(t.state.field(historyField)).toBe(history);
      return t;
    };
    for (const phase of ["pending", "preview"]) {
      await intact(phase, (t) => t.dispatch({ changes: { from: SEL.from + 4, to: SEL.from + 9, insert: "x" }, userEvent: "input.type" }));
      await intact(phase, (t) => t.dispatch({ changes: { ...SEL, insert: "pasted" }, userEvent: "input.paste" }));
      await intact(phase, (t) => t.dispatch({ changes: { from: SEL.from, to: SEL.from + 3, insert: "" }, userEvent: "move.drop" }));
      await intact(phase, (t) => expect(transposeChars(viewOf(t))).toBe(true));
      const lines = "a\nfirst line\nsecond line\nz";
      await intact(phase, (t) => expect(indentMore(viewOf(t))).toBe(true), lines, { from: 2, to: 23 });
    }
    // Typing at the cursor (the passage end) is an insert at the edge: kept, the session ends.
    const t = setup();
    await t.preview();
    t.edit(SEL.to, SEL.to, "x");
    expect(t.text()).toBe(TEXT.slice(0, SEL.to) + "x" + TEXT.slice(SEL.to));
    expect(getSession(t.state)).toBeNull();
  });

  test("R3-01: pass-throughs reach the passage: an MCP edit (revision moves), the accept, undo and redo; unannotated programmatic changes too", async () => {
    for (const phase of ["pending", "preview"]) {
      const t = setup();
      let started: Promise<void> | undefined;
      if (phase === "pending") started = (await pending(t)).done;
      else await t.preview();
      const before = getIdentity(t.state);
      const r = applyChanges(t.target, before.id, before.revision, [{ ...SEL, insert: "MCP" }]);
      expect(r).toEqual({ ok: true, revision: before.revision + 1 });
      expect(t.text()).toBe(TEXT.slice(0, SEL.from) + "MCP" + TEXT.slice(SEL.to));
      expect(getSession(t.state)).toBeNull();
      if (started) {
        expect(t.cancelled).toEqual(["req-1"]);
        await started;
      }
    }
    // Undo and redo of a human edit inside the passage, each while a preview is open.
    const u = setup();
    u.edit(SEL.from, SEL.from + 3, "A"); // "The" → "A": the passage is now [7, 31)
    const edited = u.text();
    const previewOver = async (from: number, to: number) => {
      u.select(from, to);
      const started = u.alt.start();
      await flush();
      await u.reply(u.calls.length - 1, JSON.stringify(OPTIONS));
      await started;
      expect(getSession(u.state)?.phase).toBe("preview");
    };
    await previewOver(SEL.from, SEL.to - 2);
    u.run(undo);
    expect(u.text()).toBe(TEXT);
    expect(getSession(u.state)).toBeNull();
    await previewOver(SEL.from, SEL.to);
    u.run(redo);
    expect(u.text()).toBe(edited);
    expect(getSession(u.state)).toBeNull();
    const p = setup();
    await p.preview();
    p.dispatch({ changes: { ...SEL, insert: "programmatic" } });
    expect(p.text()).toBe(TEXT.slice(0, SEL.from) + "programmatic" + TEXT.slice(SEL.to));
  });

  test("L4: the editor freezing (quit) ends a pending session and cancels its request; a preview ends too", async () => {
    const t = setup();
    const started = (await pending(t)).done;
    t.dispatch({ effects: setEditableEffect(false) });
    expect(getSession(t.state)).toBeNull();
    expect(t.cancelled).toEqual(["req-1"]);
    await started;
    expect(t.notes).toEqual([]);
    const p = setup();
    await p.preview();
    p.dispatch({ effects: setEditableEffect(false) });
    expect(getSession(p.state)).toBeNull();
    expect(p.text()).toBe(TEXT);
  });

  test("L4: accept refused as `closing` says so", async () => {
    const t = setup();
    await t.preview();
    const s = getSession(t.state)!;
    t.dispatch({ effects: setEditableEffect(false) });
    t.dispatch({ effects: sessionEffect.of(s) }); // only installable: freezing ends sessions
    t.alt.accept();
    expect(t.notes).toEqual(["Shrike is closing; nothing was replaced."]);
    expect(t.text()).toBe(TEXT);
  });
});

describe("round 4", () => {
  test("R4-03: the request carries the passage exactly: indentation and trailing newline included", () => {
    const passage = "    const value = 1;\n";
    expect(buildRequest(passage).messages).toEqual([{ role: "user", content: `<passage>\n${passage}\n</passage>` }]);
  });

  test("R4-05: the budget cap: 3 743 and 3 744 CJK units start a request, 3 745 is refused before the key check", async () => {
    for (const length of [3_743, 3_744, 3_745]) {
      const text = "字".repeat(length);
      expect(replyBudget(text)).toBe(1_024 + 4 * length);
      const t = setup({ text });
      t.select(0, length);
      void t.alt.start();
      await flush();
      if (length <= 3_744) {
        expect(t.calls).toHaveLength(1);
        expect(t.calls[0].req.maxTokens).toBe(1_024 + 4 * length);
      } else {
        expect(t.calls).toEqual([]);
        expect(t.hasKey).not.toHaveBeenCalled();
        expect(t.notes).toEqual([expect.stringMatching(/select less/)]);
        expect(getSession(t.state)).toBeNull();
      }
    }
  });

  type Preview = WidgetType & { text: string; label: string };
  const widgetOf = (s: EditorState): Preview => {
    let found: Preview | undefined;
    for (const d of s.facet(EditorView.decorations))
      if (typeof d !== "function") (d as DecorationSet).between(0, s.doc.length, (_f, _t, deco) => void (found = deco.spec.widget ?? found));
    expect(found).toBeDefined();
    return found!;
  };

  test("R4-02: widgets differing in text or label are never equal (CodeMirror must not reuse the old DOM)", async () => {
    const t = setup();
    await t.preview();
    const first = widgetOf(t.state);
    t.alt.cycle(1);
    const second = widgetOf(t.state);
    expect(first.eq(second)).toBe(false);
    const Widget = first.constructor as new (text: string, label: string) => Preview;
    expect(first.eq(new Widget(first.text, first.label))).toBe(true);
    expect(first.eq(new Widget(first.text, "2/3"))).toBe(false);
    expect(first.eq(new Widget("other", first.label))).toBe(false);
  });

  class FakeElement {
    className = "";
    children: FakeElement[] = [];
    own = "";
    set textContent(v: string) {
      this.own = v;
      this.children = [];
    }
    get textContent(): string {
      return this.own + this.children.map((c) => c.textContent).join("");
    }
    appendChild(c: FakeElement) {
      this.children.push(c);
      return c;
    }
  }

  test("R4-02: the widget's DOM shows the alternative's literal text (no markup) and its counter", async () => {
    const t = setup();
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    await flush();
    await t.reply(0, JSON.stringify(["<strong>A</strong> rewrite.", "b", "c"]));
    await started;
    vi.stubGlobal("document", { createElement: () => new FakeElement() });
    try {
      const el = widgetOf(t.state).toDOM({} as EditorView) as unknown as FakeElement;
      expect(el.className).toBe("cm-alt-preview");
      expect(el.own).toBe("<strong>A</strong> rewrite.");
      expect(el.children.map((c) => [c.className, c.textContent])).toEqual([["cm-alt-count", "1/3"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("Codex R4 probe: freezing during the key check ends the session; no request follows", async () => {
    let answer!: (b: boolean) => void;
    const t = setup({ key: () => new Promise((r) => (answer = r)) });
    t.select(SEL.from, SEL.to);
    const started = t.alt.start();
    t.dispatch({ effects: setEditableEffect(false) });
    expect(getSession(t.state)).toBeNull();
    answer(true);
    await started;
    expect(t.calls).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  const clipboardEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
  const viewOf = (t: ReturnType<typeof setup>) => ({ get state() { return t.state; }, dispatch: t.target.dispatch }) as unknown as EditorView;

  test("F1: copy and cut while a session runs put nothing on the clipboard; cut rejects without an edit; idle: CodeMirror's own", async () => {
    for (const phase of ["pending", "preview"]) {
      const t = setup();
      t.select(SEL.from, SEL.to);
      const started = t.alt.start();
      await flush();
      if (phase === "preview") {
        await t.reply(0, JSON.stringify(OPTIONS));
        await started;
      }
      const copy = clipboardEvent();
      expect(clipboardHandlers.copy(copy as unknown as ClipboardEvent, viewOf(t))).toBe(true);
      expect(copy.defaultPrevented).toBe(true);
      expect(getSession(t.state)?.phase).toBe(phase); // copying doesn't end it
      const doc = t.state.doc;
      const cut = clipboardEvent();
      expect(clipboardHandlers.cut(cut as unknown as ClipboardEvent, viewOf(t))).toBe(true);
      expect(cut.defaultPrevented).toBe(true);
      expect(t.state.doc).toBe(doc);
      expect(getSession(t.state)).toBeNull();
      expect(t.state.selection.main).toMatchObject({ anchor: SEL.from, head: SEL.to }); // as Esc
    }
    // Installed with the rest (every editor state has alternativesExtension: see the session field test).
    expect(alternativesExtension).toContain(clipboardExtension);
    const idle = setup();
    for (const h of [clipboardHandlers.copy, clipboardHandlers.cut]) {
      const e = clipboardEvent();
      expect(h(e as unknown as ClipboardEvent, viewOf(idle))).toBe(false);
      expect(e.defaultPrevented).toBe(false);
    }
  });
});
