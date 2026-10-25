import { describe, expect, test, vi } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { EditorSelection, EditorState, StateEffect, type TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { getIdentity } from "./bridge";
import { DocumentController, type Host } from "./controller";
import { createEditorState } from "./editor";
import { hasAgentMarks, markedRanges } from "./agentMarks";
import { getEntries } from "./sidecar";
import { handleRequest, installMcp, GET_RESULT_MAX_BYTES, type Deps, type McpReply, type McpRequest, type Op } from "./mcp";

const FAR = Number.MAX_SAFE_INTEGER;
const utf8 = new TextEncoder();

function setup(files: Record<string, string> = {}) {
  let state!: EditorState;
  const view = {
    composing: false,
    get state() {
      return state;
    },
    dispatch: (spec: TransactionSpec) => void (state = state.update(spec).state),
  };
  const writes: Array<() => void> = [];
  const host: Host = {
    readFile: vi.fn(async (p: string) => ({ text: files[p], baseline: `${p}#0` })),
    writeFile: vi.fn(async (p: string, c: string) => {
      if (holdWrites) await new Promise<void>((r) => writes.push(r));
      files[p] = c;
      return { status: "saved" as const, path: p, baseline: `${p}#1` };
    }),
    pickOpenPath: vi.fn(async () => null),
    pickSavePath: vi.fn(async () => "/d/new.md"),
    askSaveChanges: vi.fn(async () => "discard" as const),
    askExternalChange: vi.fn(async () => "reload" as const),
    showError: vi.fn(async () => {}),
    setTitle: () => {},
    takeRecovery: vi.fn(async () => null),
  };
  let holdWrites = false;
  const controller = new DocumentController(
    host,
    { getState: () => state, setState: (s) => void (state = s), dispatch: view.dispatch, setEditable: () => {} },
    () => {},
  );
  let compositionEnds: (() => void) | undefined;
  const deps: Deps = {
    view,
    controller,
    compositionEnd: (ms) =>
      new Promise<void>((r) => {
        compositionEnds = r;
        setTimeout(r, ms);
      }),
  };
  const call = (op: Op, args: unknown, deadlineMs = FAR, now?: () => number) => handleRequest({ reqId: 1, op, args, deadlineMs }, deps, now);
  const ok = async (op: Op, args: unknown) => {
    const r = await call(op, args);
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.value as Record<string, any>;
  };
  const err = async (op: Op, args: unknown, deadlineMs = FAR, now?: () => number) => {
    const r = await call(op, args, deadlineMs, now);
    if (r.ok) throw new Error(`expected an error, got ${JSON.stringify(r.value)}`);
    return r.error;
  };
  const type = (text: string, at = state.doc.length) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  const load = (text: string) => controller.openForAgent("/d/doc.md", text, "b", FAR) === "opened" || (() => { throw new Error("load"); })();
  const id = () => getIdentity(state);
  return {
    view, controller, host, deps, call, ok, err, type, load, id, files,
    text: () => state.doc.toString(),
    state: () => state,
    setState: (s: EditorState) => void (state = s),
    holdWrites: () => void (holdWrites = true),
    releaseWrites: () => writes.splice(0).forEach((r) => r()),
    endComposition: () => compositionEnds?.(),
  };
}

const edit = (t: ReturnType<typeof setup>, edits: unknown[], extra: object = {}) => ({ documentId: t.id().id, revision: t.id().revision, edits, ...extra });

describe("get_document", () => {
  test("whole small document with metadata and selection", async () => {
    const t = setup();
    t.load("hello\nworld");
    const v = await t.ok("get_document", {});
    expect(v).toEqual({
      documentId: t.id().id,
      revision: 0,
      path: "/d/doc.md",
      dirty: false,
      length: 11,
      from: 0,
      to: 11,
      hasMore: false,
      text: "hello\nworld",
      selection: { rangeCount: 1, ranges: [{ anchor: 0, head: 0 }], mainText: "", mainTextTruncated: false },
    });
  });

  test("paging: stale after typing, wrong_document after New with an equal revision", async () => {
    const t = setup();
    t.load("x".repeat(20_000));
    const p1 = await t.ok("get_document", {});
    expect(p1.hasMore).toBe(true);
    const p2 = await t.ok("get_document", { from: p1.to, documentId: p1.documentId, revision: p1.revision });
    expect(p2.from).toBe(p1.to);
    t.type("!");
    expect((await t.err("get_document", { from: p1.to, documentId: p1.documentId, revision: p1.revision })).code).toBe("stale_revision");
    // New → a new id at revision 0, same number as the old first page.
    const t2 = setup();
    const first = await t2.ok("get_document", {});
    await t2.controller.newDocument();
    expect(t2.id().revision).toBe(first.revision);
    expect((await t2.err("get_document", { documentId: first.documentId, revision: first.revision })).code).toBe("wrong_document");
  });

  test("from beyond the document or inside a pair → out_of_range", async () => {
    const t = setup();
    t.load("a😀b");
    expect((await t.err("get_document", { from: 5 })).code).toBe("out_of_range");
    expect((await t.err("get_document", { from: 2 })).code).toBe("out_of_range");
    const v = await t.ok("get_document", { from: 0, maxLength: 2 });
    expect([v.text, v.to]).toEqual(["a", 1]);
    const w = await t.ok("get_document", { from: 1, maxLength: 2 });
    expect([w.text, w.to]).toEqual(["😀", 3]);
  });

  test("selection: main range first, then document order, ≤ 100, rangeCount; mainText capped", async () => {
    const t = setup();
    t.load("x".repeat(3000));
    // (The editor has a single range today; the tool reports all of them should that change.)
    t.setState(t.state().update({ effects: StateEffect.appendConfig.of(EditorState.allowMultipleSelections.of(true)) }).state);
    const ranges = Array.from({ length: 150 }, (_, i) => EditorSelection.cursor(i * 10));
    t.setState(t.state().update({ selection: EditorSelection.create(ranges, 149) }).state);
    const v = await t.ok("get_document", { maxLength: 2 });
    expect(v.selection.rangeCount).toBe(150);
    expect(v.selection.ranges).toHaveLength(100);
    expect(v.selection.ranges[0]).toEqual({ anchor: 1490, head: 1490 });
    expect(v.selection.ranges[1]).toEqual({ anchor: 0, head: 0 });
    t.setState(t.state().update({ selection: EditorSelection.single(0, 2500) }).state);
    const w = await t.ok("get_document", { maxLength: 2 });
    expect(w.selection.mainText).toHaveLength(2000);
    expect(w.selection.mainTextTruncated).toBe(true);
  });

  test("mainText never splits a pair at its cap", async () => {
    const t = setup();
    t.load("x".repeat(1999) + "😀" + "y");
    t.setState(t.state().update({ selection: EditorSelection.single(0, 2002) }).state);
    const v = await t.ok("get_document", { maxLength: 2 });
    expect(v.selection.mainText).toBe("x".repeat(1999));
    expect(v.selection.mainTextTruncated).toBe(true);
  });

  test("dirty reflects unsaved edits; busy and closing", async () => {
    const t = setup();
    t.type("x");
    expect((await t.ok("get_document", {})).dirty).toBe(true);
    t.holdWrites();
    const saving = t.controller.save();
    await Promise.resolve();
    expect((await t.err("get_document", {})).code).toBe("busy");
    t.releaseWrites();
    await saving;
    await t.controller.closeAndQuit(async () => {});
    expect((await t.err("get_document", {})).code).toBe("closing");
  });
});

/** Deterministic adversarial documents (spec "Output size"). */
function adversarial(): Record<string, string> {
  let x = 0x2545f491;
  const rnd = (n: number) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
  const from = (alphabet: string[], n: number) => Array.from({ length: n }, () => alphabet[rnd(alphabet.length)]).join("");
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  const code = ['"', "\\", '"', "\\", "\n", "\t", "a", "{", "}"];
  const cjk = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0x65e5 + i));
  const rare = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0xa000 + i));
  const astral = Array.from({ length: 100 }, (_, i) => String.fromCodePoint(0x1d400 + i));
  const emoji = Array.from({ length: 80 }, (_, i) => String.fromCodePoint(0x1f600 + i));
  const controls = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1)).filter((c) => c !== "\r");
  return {
    ascii: from(ascii, 40_000),
    code: from(code, 40_000),
    cjk: "日".repeat(40_000),
    cjkMixed: from(cjk, 40_000),
    rareBmp: from(rare, 40_000),
    astral: from(astral, 20_000),
    emoji: from(emoji, 20_000),
    controls: from(controls, 40_000),
    // Round 1 (R1-02): every character a 6-byte escape, and selected — mainText alone would be 12 000 B.
    controlsAllEscaped: "\u0001".repeat(40_000),
  };
}

/** get_document on a bare state (custom path), as the round-2 repros build it. */
async function getOn(state: EditorState, path: string, args: object, composing = false, closing = false): Promise<McpReply> {
  const deps: Deps = {
    view: { state, composing, dispatch() {} },
    controller: { path, isBusy: () => closing, isClosing: () => closing, isDirty: () => false, openForAgent: () => "opened" },
    compositionEnd: async () => {},
  };
  return handleRequest({ reqId: 1, op: "get_document", args, deadlineMs: FAR }, deps);
}

async function finalPages(): Promise<Record<string, unknown>> {
  const codex = createEditorState("\u0001".repeat(1955), "source");
  const lens = createEditorState("\u0001".repeat(1954) + "xxxxx" + "\u0001".repeat(3), "source");
  const out: Record<string, unknown> = {};
  const a = await getOn(codex.update({ selection: EditorSelection.single(0, 1954) }).state, "/tmp/xxxxxx.md", { from: 1954, maxLength: 2 });
  const b = await getOn(lens.update({ selection: EditorSelection.single(0, 1959) }).state, "/d/doc.md", { from: 1961 });
  if (!a.ok || !b.ok) throw new Error("final page failed");
  out.finalPageCodex = a.value;
  out.finalPageLens = b.value;
  return out;
}

describe("output bound", () => {
  test("Codex R2-01 repro: final page with a full escaped selection fits, for every path length", async () => {
    for (let n = 1900; n <= 2000; n++) {
      const state = createEditorState("\u0001".repeat(n + 1), "source").update({ selection: EditorSelection.single(0, n) }).state;
      for (let extra = 1; extra <= 6; extra++) {
        const r = await getOn(state, "/tmp/" + "x".repeat(extra) + ".md", { from: n, maxLength: 2 });
        if (!r.ok) throw new Error(r.error.message);
        expect(utf8.encode(JSON.stringify(r.value)).length, `n=${n} extra=${extra}`).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
      }
    }
  });

  test("Codex R2 repro: six-byte reserve for a truncated selection on the final page", async () => {
    const state = createEditorState("\u0001".repeat(4000), "source").update({ selection: EditorSelection.single(0, 4000) }).state;
    for (let extra = 1; extra <= 6; extra++) {
      const r = await getOn(state, "/tmp/" + "x".repeat(extra) + ".md", { from: 3999, maxLength: 2 });
      if (!r.ok) throw new Error(r.error.message);
      expect(utf8.encode(JSON.stringify(r.value)).length).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
    }
  });

  test("lens R2 repro: a selection that just fits, final page → ≤ 12 000 B", async () => {
    const v = (await finalPages()).finalPageLens;
    expect(utf8.encode(JSON.stringify(v)).length).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
  });

  test("Codex R1-02 repro: an all-escaped selection still fits; mainText shrinks and says so", async () => {
    const t = setup();
    t.load("\u0001".repeat(4000));
    t.setState(t.state().update({ selection: EditorSelection.single(0, 4000) }).state);
    const v = await t.ok("get_document", {});
    expect(utf8.encode(JSON.stringify(v)).length).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
    expect(v.selection.mainTextTruncated).toBe(true);
    expect(v.to).toBeGreaterThan(v.from); // still at least one document character
  });

  test("serialized result ≤ 12 000 bytes for adversarial text, mainText at its cap; fixtures for the Rust check", async () => {
    const fixtures: Record<string, unknown> = {};
    for (const [name, text] of Object.entries(adversarial())) {
      const t = setup();
      t.load(text);
      t.setState(t.state().update({ selection: EditorSelection.single(0, 4000) }).state);
      const v = await t.ok("get_document", {});
      const bytes = utf8.encode(JSON.stringify(v)).length;
      expect(bytes, name).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
      expect(bytes, name).toBeGreaterThan(GET_RESULT_MAX_BYTES - 12); // the budget is used, not wasted
      expect(v.hasMore, name).toBe(true);
      expect(v.to, name).toBeGreaterThan(v.from);
      expect(v.selection.mainTextTruncated, name).toBe(true);
      // Ids are random; a fixed one of the same length keeps the fixture stable (and its size).
      fixtures[name] = { ...v, documentId: "00000000-0000-4000-8000-000000000000" };
    }
    // Round 2 (R2-01): final pages whose whole escaped selection just fits (mainTextTruncated
    // false), from Codex's and the lens review's repros.
    for (const [name, v] of Object.entries(await finalPages())) {
      expect(utf8.encode(JSON.stringify(v)).length, name).toBeLessThanOrEqual(GET_RESULT_MAX_BYTES);
      fixtures[name] = { ...(v as object), documentId: "00000000-0000-4000-8000-000000000000" };
    }
    // English prose: ≈ 11 500 characters per page.
    const t = setup();
    t.load("The quick brown fox jumps over the lazy dog. ".repeat(1000));
    const v = await t.ok("get_document", {});
    expect(v.to).toBeGreaterThan(11_000);
    // The Rust conformance test (shim.rs) re-serializes these with serde_json.
    const path = new URL("../src-tauri/tests/fixtures/get_document_windows.json", import.meta.url);
    const json = JSON.stringify(fixtures, null, 1) + "\n";
    if (process.env.UPDATE_FIXTURES || !existsSync(path)) writeFileSync(path, json);
    expect(readFileSync(path, "utf8")).toBe(json);
  });
});

describe("edit_document", () => {
  test("applies, marks, reports ranges in input order and the new revision; dirty", async () => {
    const t = setup();
    t.load("one two three");
    const v = await t.ok("edit_document", edit(t, [{ oldText: "three", newText: "3" }, { from: 0, to: 3, insert: "1" }]));
    expect(t.text()).toBe("1 two 3");
    expect(v).toEqual({ documentId: t.id().id, revision: 1, ranges: [{ from: 6, to: 7 }, { from: 0, to: 1 }] });
    expect(t.controller.isDirty()).toBe(true);
    expect(markedRanges(t.state()).map((r) => [r.from, r.to, r.kind])).toEqual([[0, 1, "text"], [6, 7, "text"]]);
    // A pure deletion is a ⌫ point.
    await t.ok("edit_document", edit(t, [{ oldText: " two", newText: "" }]));
    expect(markedRanges(t.state()).some((r) => r.kind === "del" && r.from === 1)).toBe(true);
  });

  test("every rejection leaves text and revision unchanged", async () => {
    const t = setup();
    t.load("a b a 😀");
    const before = { text: t.text(), ...t.id() };
    const cases: Array<[unknown[], string, object?]> = [
      [[{ oldText: "zzz", newText: "" }], "no_match"],
      [[{ oldText: "a", newText: "" }], "ambiguous_match"],
      [[{ from: 0, to: 3, insert: "" }, { from: 2, to: 4, insert: "" }], "overlapping_edits"],
      [[{ from: 0, to: 99, insert: "" }], "out_of_range"],
      [[{ from: 7, to: 7, insert: "x" }], "out_of_range"],
      [[{ from: 0, to: 0, insert: "﻿" }], "invalid_arguments"],
      [[{ from: 0, to: 1, insert: "x" }], "wrong_document", { documentId: "other" }],
      [[{ from: 0, to: 1, insert: "x" }], "stale_revision", { revision: 7 }],
    ];
    for (const [edits, code, extra] of cases) {
      const e = await t.err("edit_document", edit(t, edits, extra));
      expect(e.code, JSON.stringify(edits)).toBe(code);
      expect(t.text()).toBe(before.text);
      expect(t.id()).toEqual({ id: before.id, revision: before.revision });
    }
    expect(hasAgentMarks(t.state())).toBe(false);
  });

  test("stale message names the current revision; retryable flags follow the table", async () => {
    const t = setup();
    t.type("x");
    const e = await t.err("edit_document", edit(t, [{ from: 0, to: 0, insert: "y" }], { revision: 0 }));
    expect(e).toEqual({ code: "stale_revision", message: expect.stringContaining("current revision is 1"), retryable: true });
    expect((await t.err("edit_document", edit(t, [{ oldText: "q", newText: "" }]))).retryable).toBe(false);
  });

  test("one undo step: typing, agent edit, typing → ⌘Z thrice restores each step", async () => {
    const t = setup();
    t.type("abc");
    await t.ok("edit_document", edit(t, [{ from: 3, to: 3, insert: "XYZ" }]));
    t.type("def");
    const steps = [t.text()];
    for (let i = 0; i < 3; i++) {
      let s = t.state();
      undo({ state: s, dispatch: (tr) => (s = tr.state) });
      t.setState(s);
      steps.push(t.text());
    }
    expect(steps).toEqual(["abcXYZdef", "abcXYZ", "abc", ""]);
  });

  test("dirty after an edit on a clean document; undo back → clean", async () => {
    const t = setup();
    t.load("hello");
    await t.ok("edit_document", edit(t, [{ from: 5, to: 5, insert: "!" }]));
    expect(t.controller.isDirty()).toBe(true);
    let s = t.state();
    undo({ state: s, dispatch: (tr) => (s = tr.state) });
    t.setState(s);
    expect(t.controller.isDirty()).toBe(false);
    redo({ state: s, dispatch: (tr) => (s = tr.state) });
    t.setState(s);
    expect(t.controller.isDirty()).toBe(true);
  });

  test("CRLF + BOM file: agent edit lands on the right line, save keeps CRLF and BOM", async () => {
    const t = setup();
    expect(t.controller.openForAgent("/d/w.md", "﻿line1\r\nline2\r\nline3\r\n", "b", FAR)).toBe("opened");
    await t.ok("edit_document", edit(t, [{ oldText: "line2\r\n", newText: "LINE2\r\nnew\r\n" }]));
    expect(t.text()).toBe("line1\nLINE2\nnew\nline3\n");
    expect(await t.controller.save()).toBe(true);
    expect(t.files["/d/w.md"]).toBe("﻿line1\r\nLINE2\r\nnew\r\nline3\r\n");
  });

  test("stale after typing and after Reload (same id); wrong_document after New and Open", async () => {
    const t = setup({ "/d/r.md": "disk" });
    t.load("x");
    const held = t.id();
    t.type("y");
    expect((await t.err("edit_document", { documentId: held.id, revision: held.revision, edits: [{ from: 0, to: 0, insert: "z" }] })).code).toBe("stale_revision");
    // Reload (#10): same id, newer revision.
    const r = setup({ "/d/r.md": "disk" });
    await r.controller.openPath("/d/r.md");
    const before = r.id();
    r.type("!");
    r.files["/d/r.md"] = "changed";
    (r.host.writeFile as any).mockImplementationOnce(async () => ({ status: "changed" }));
    await r.controller.save(); // external change → Reload
    expect(r.text()).toBe("changed");
    expect(r.id().id).toBe(before.id);
    expect((await r.err("edit_document", { documentId: before.id, revision: before.revision, edits: [{ from: 0, to: 0, insert: "z" }] })).code).toBe("stale_revision");
    // New and Open mint ids.
    const n = setup({ "/d/o.md": "O" });
    const old = n.id();
    await n.controller.newDocument();
    expect((await n.err("edit_document", { documentId: old.id, revision: 0, edits: [{ from: 0, to: 0, insert: "z" }] })).code).toBe("wrong_document");
    const old2 = n.id();
    await n.controller.openPath("/d/o.md");
    expect((await n.err("edit_document", { documentId: old2.id, revision: 0, edits: [{ from: 0, to: 0, insert: "z" }] })).code).toBe("wrong_document");
  });

  test("busy while a save awaits a slow write; closing (not busy) after quit, for all three ops", async () => {
    const t = setup();
    t.type("abc");
    t.holdWrites();
    const saving = t.controller.save();
    await Promise.resolve();
    expect((await t.err("edit_document", edit(t, [{ from: 0, to: 0, insert: "x" }]))).code).toBe("busy");
    expect((await t.err("open_file", { path: "/d/x.md", text: "", baseline: "b" })).code).toBe("busy");
    t.releaseWrites();
    await saving;
    // Quit approved while a save would be queued: closing wins.
    await t.controller.closeAndQuit(async () => {});
    const pending = t.controller.save(); // a no-op once closing
    expect((await t.err("edit_document", edit(t, [{ from: 0, to: 0, insert: "x" }]))).code).toBe("closing");
    expect((await t.err("get_document", {})).code).toBe("closing");
    expect((await t.err("open_file", { path: "/d/x.md", text: "", baseline: "b" })).code).toBe("closing");
    await pending;
  });

  test("deadline: past on entry → busy; slow resolution past it → busy; no mutation", async () => {
    const t = setup();
    t.load("hello world");
    expect((await t.err("edit_document", edit(t, [{ from: 0, to: 0, insert: "x" }]), 100, () => 101)).code).toBe("busy");
    expect(t.text()).toBe("hello world");
    // The clock passes the deadline while the oldText search runs (doc.toString).
    let clock = 0;
    const real = t.state();
    const doc = new Proxy(real.doc, {
      get(target, prop) {
        if (prop === "toString") return () => ((clock = 200), target.toString());
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const proxied = new Proxy(real, {
      get(target, prop) {
        if (prop === "doc") return doc;
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const deps: Deps = { ...t.deps, view: { composing: false, state: proxied, dispatch: t.view.dispatch } };
    const r = await handleRequest({ reqId: 1, op: "edit_document", deadlineMs: 100, args: edit(t, [{ oldText: "world", newText: "there" }]) }, deps, () => clock);
    expect(r).toMatchObject({ ok: false, error: { code: "busy" } });
    expect(t.text()).toBe("hello world");
  });

  test("Codex R2-05 repro: closing wins over the IME wait", async () => {
    const state = createEditorState("hello", "source");
    const deps: Deps = {
      view: { state, composing: true, dispatch() {} },
      controller: { path: null, isBusy: () => true, isClosing: () => true, isDirty: () => false, openForAgent: () => "closing" },
      compositionEnd: async () => {},
    };
    const r = await handleRequest({ reqId: 1, op: "edit_document", args: { documentId: getIdentity(state).id, revision: 0, edits: [{ from: 0, to: 0, insert: "x" }] }, deadlineMs: FAR }, deps);
    expect(r).toMatchObject({ ok: false, error: { code: "closing" } });
  });

  test("Codex R3-03 repro: closing begun during the IME wait wins over busy", async () => {
    const state = createEditorState("hello", "source");
    let closing = false;
    const deps: Deps = {
      view: { state, composing: true, dispatch() {} },
      controller: { path: null, isBusy: () => closing, isClosing: () => closing, isDirty: () => false, openForAgent: () => "closing" },
      compositionEnd: async () => {
        closing = true;
      },
    };
    const args = { documentId: getIdentity(state).id, revision: 0, edits: [{ from: 0, to: 0, insert: "x" }] };
    const r = await handleRequest({ reqId: 1, op: "edit_document", args, deadlineMs: FAR }, deps);
    expect(r).toMatchObject({ ok: false, error: { code: "closing" } });
  });

  test("IME: waits for composition end, then applies; still composing at the deadline → busy", async () => {
    const t = setup();
    t.load("abc");
    t.view.composing = true;
    const pending = t.call("edit_document", edit(t, [{ from: 3, to: 3, insert: "!" }]));
    await new Promise((r) => setTimeout(r, 10));
    t.view.composing = false;
    t.endComposition();
    expect(await pending).toMatchObject({ ok: true });
    expect(t.text()).toBe("abc!");
    // Still composing when the wait (bounded by the 20 ms deadline) ends.
    t.view.composing = true;
    const r = await t.call("edit_document", edit(t, [{ from: 0, to: 0, insert: "x" }]), 20, () => 0);
    expect(r).toMatchObject({ ok: false, error: { code: "busy" } });
    expect(t.text()).toBe("abc!");
  });
});

describe("open_file", () => {
  test("opened / already_open / dirty / busy past deadline", async () => {
    const t = setup();
    const v = await t.ok("open_file", { path: "/d/a.md", text: "AB", baseline: "b" });
    expect(v).toEqual({ documentId: t.id().id, revision: 0, path: "/d/a.md", length: 2, alreadyOpen: false });
    t.type("x");
    const again = await t.ok("open_file", { path: "/d/a.md", text: "other", baseline: "b" });
    expect(again).toMatchObject({ alreadyOpen: true, length: 3 });
    expect(t.text()).toBe("ABx");
    expect((await t.err("open_file", { path: "/d/b.md", text: "B", baseline: "b" })).code).toBe("dirty");
    expect(t.host.askSaveChanges).not.toHaveBeenCalled();
    const c = setup();
    expect((await c.err("open_file", { path: "/d/b.md", text: "B", baseline: "b" }, 100, () => 101)).code).toBe("busy");
    expect(c.controller.path).toBeNull();
  });
});

describe("open_file sidecar (#13)", () => {
  test("the sidecar Rust read beside the file is installed with the text; a non-loaded one gives none", async () => {
    const t = setup();
    const entries = [{ id: "e", kind: "test-kind", v: 1, from: 0, to: 2, data: { k: 1 } }];
    await t.ok("open_file", { path: "/d/a.md", text: "AB", baseline: "b", sidecar: { status: "loaded", entries } });
    expect(getEntries(t.view.state)).toEqual(entries);
    expect(t.controller.isDirty()).toBe(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.ok("open_file", { path: "/d/b.md", text: "AB", baseline: "b", sidecar: { status: "newer", version: 3 } });
    expect(getEntries(t.view.state)).toEqual([]);
    warn.mockRestore();
  });

  test("R4-03: ranges are validated against the BOM-free LF text, not the raw file", async () => {
    const t = setup();
    const good = { id: "good", kind: "test-kind", v: 1, from: 0, to: 3, data: "kept" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.ok("open_file", { path: "/d/a.md", text: "\uFEFFA\r\nB", baseline: "b", sidecar: { status: "loaded", entries: [good, { ...good, id: "past-end", to: 4 }] } });
    warn.mockRestore();
    expect(t.text()).toBe("A\nB");
    expect(getEntries(t.view.state)).toEqual([good]);
  });
});

describe("always one reply", () => {
  test("an exception → internal, nothing thrown", async () => {
    const t = setup();
    const deps: Deps = { ...t.deps, controller: { ...t.deps.controller, isClosing: () => false, isBusy: () => { throw new Error("boom"); }, isDirty: () => false, path: null, openForAgent: () => "opened" } };
    const r = await handleRequest({ reqId: 1, op: "get_document", args: {}, deadlineMs: FAR }, deps);
    expect(r).toEqual({ ok: false, error: { code: "internal", message: expect.stringContaining("boom"), retryable: false } });
  });

  test("installMcp answers each request exactly once via mcp_reply", async () => {
    const t = setup();
    let handler!: (e: { payload: McpRequest }) => void;
    const listen = vi.fn(async (_: string, h: (e: { payload: any }) => void) => ((handler = h), () => {}));
    const replies: Array<{ reqId: number; reply: McpReply }> = [];
    const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) => void replies.push(args as never));
    await installMcp(t.deps, listen as never, invoke);
    expect(listen).toHaveBeenCalledWith("mcp-request", expect.any(Function));
    handler({ payload: { reqId: 7, op: "get_document", args: {}, deadlineMs: FAR } });
    handler({ payload: { reqId: 8, op: "get_document", args: null, deadlineMs: 0 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.every((c) => c[0] === "mcp_reply")).toBe(true);
    expect(replies.map((r) => [r.reqId, r.reply.ok])).toEqual([[7, true], [8, false]]);
  });
});


describe("verification: fresh agent changes after saving", () => {
  test("V-01: fresh replacement inside saved agent text has a highlight", async () => {
    const t = setup();
    let identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 0, to: 0, insert: "ABC" }] });
    expect(await t.controller.save()).toBe(true);
    identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 1, to: 2, insert: "X" }] });
    expect(t.files["/d/new.md"]).toBe("ABC");
    expect(t.text()).toBe("AXC");
    expect(t.controller.isDirty()).toBe(true);
    expect(markedRanges(t.state()).map(r => t.state().sliceDoc(r.from, r.to))).toEqual(["X"]);
    expect(t.controller.title()).toBe("new.md • — edited by agent");
  });

  test("V-02: fresh deletion at a saved deletion point has a marker", async () => {
    const t = setup();
    t.load("ABC");
    let identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 0, to: 1, insert: "" }] });
    expect(await t.controller.save()).toBe(true);
    identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 0, to: 1, insert: "" }] });
    expect(t.files["/d/doc.md"]).toBe("BC");
    expect(t.text()).toBe("C");
    expect(t.controller.isDirty()).toBe(true);
    expect(markedRanges(t.state())).toEqual([{ from: 0, to: 0, kind: "del" }]);
    expect(t.controller.title()).toBe("doc.md • — edited by agent");
  });

  test("V guard: fresh deletion elsewhere is not suppressed by a saved deletion", async () => {
    const t = setup();
    t.load("ABC");
    let identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 0, to: 1, insert: "" }] });
    expect(await t.controller.save()).toBe(true);
    identity = t.id();
    await t.ok("edit_document", { documentId: identity.id, revision: identity.revision, edits: [{ from: 1, to: 2, insert: "" }] });
    expect(t.text()).toBe("B");
    expect(markedRanges(t.state())).toEqual([{ from: 1, to: 1, kind: "del" }]);
  });
});
