import { describe, expect, test, vi } from "vitest";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { getIdentity } from "./bridge";
import { createEditorState } from "./editor";
import { AiClient, aiKeys, checkRequest, MAX_REQUEST_BYTES, type AiError, type AiOutcome, type AiRequest } from "./ai";
import { KeySheet, MIN_KEY_CHARS } from "./aiKeySheet";

/** An editor plus a fake Rust side whose replies the test releases one by one. */
async function setup() {
  let state: EditorState = createEditorState("hello", "source");
  const dispatch = vi.fn((spec: TransactionSpec) => void (state = state.update(spec).state));
  const calls: Array<{ cmd: string; args?: Record<string, unknown>; reply: (v: unknown) => void; fail: (e: unknown) => void }> = [];
  const invoke = vi.fn(
    (cmd: string, args?: Record<string, unknown>) =>
      new Promise<unknown>((reply, fail) => {
        if (cmd === "ai_cancel") return reply(true);
        if (cmd === "ai_page") return reply(1);
        calls.push({ cmd, args, reply, fail });
      }),
  ) as any;
  let n = 0;
  const client = new AiClient(() => getIdentity(state), invoke, () => `req-${++n}`);
  const type = (text: string) => dispatch({ changes: { from: state.doc.length, insert: text } });
  const replace = () => (state = createEditorState("other document", "source"));
  const ok = (i: number, text = "suggestion") => {
    const a = calls[i].args!;
    calls[i].reply({ requestId: a.requestId, documentId: a.documentId, revision: a.revision, ok: true, value: { text, model: "m", stopReason: "end_turn" } });
  };
  const err = (i: number, error: AiError) => {
    const a = calls[i].args!;
    calls[i].reply({ requestId: a.requestId, documentId: a.documentId, revision: a.revision, ok: false, error });
  };
  await client.ready();
  return { client, invoke, calls, dispatch, type, replace, ok, err, state: () => state };
}

const req = { messages: [{ role: "user" as const, content: "improve this" }] };
const errorOf = (code: AiError["code"]): AiError => ({ code, message: `${code} happened`, retryable: false });

describe("AiClient", () => {
  test("a request carries the current documentId and revision and a fresh id", async () => {
    const t = await setup();
    t.type("!");
    const { id: before, revision } = getIdentity(t.state());
    const call = t.client.request(req);
    expect(call.id).toBe("req-1");
    expect(t.calls[0]).toMatchObject({ cmd: "ai_request", args: { requestId: "req-1", documentId: before, revision, page: 1, request: req } });
    expect(revision).toBe(1);
    t.ok(0, "done");
    expect(await call.result).toEqual({ status: "ok", completion: { text: "done", model: "m", stopReason: "end_turn" }, identity: { id: before, revision: 1 } });
    expect(t.client.inFlight).toBe(0);
  });

  test("dropped when the revision moved", async () => {
    const t = await setup();
    const call = t.client.request(req);
    t.type("x"); // the user typed while waiting
    t.ok(0);
    expect(await call.result).toEqual({ status: "dropped", reason: "stale" });
  });

  test("dropped when the document was replaced, even at the same revision", async () => {
    const t = await setup();
    const call = t.client.request(req);
    t.replace();
    expect(getIdentity(t.state()).revision).toBe(0);
    t.ok(0);
    expect(await call.result).toEqual({ status: "dropped", reason: "replaced" });
  });

  test("cancel resolves at once, tells Rust, and a later reply is ignored", async () => {
    const t = await setup();
    const call = t.client.request(req);
    t.client.cancel(call.id);
    expect(await call.result).toEqual({ status: "dropped", reason: "cancelled" });
    expect(t.invoke).toHaveBeenCalledWith("ai_cancel", { requestId: "req-1" });
    t.ok(0); // Rust's reply arrives anyway
    await Promise.resolve();
    expect(await call.result).toEqual({ status: "dropped", reason: "cancelled" });
    t.client.cancel(call.id); // twice: no second ai_cancel
    expect(t.invoke.mock.calls.filter((c: unknown[]) => c[0] === "ai_cancel")).toHaveLength(1);
  });

  test("cancelAll cancels every pending request", async () => {
    const t = await setup();
    const a = t.client.request(req);
    const b = t.client.request(req);
    t.client.cancelAll();
    expect(await a.result).toEqual({ status: "dropped", reason: "cancelled" });
    expect(await b.result).toEqual({ status: "dropped", reason: "cancelled" });
    expect(t.client.inFlight).toBe(0);
  });

  test("replies are matched to their own request", async () => {
    const t = await setup();
    const a = t.client.request(req);
    const b = t.client.request(req);
    t.ok(1, "for b");
    t.ok(0, "for a");
    expect(((await a.result) as any).completion.text).toBe("for a");
    expect(((await b.result) as any).completion.text).toBe("for b");
  });

  test("errors are delivered, even for a stale or replaced document, and never touch the text", async () => {
    const t = await setup();
    const codes: AiError["code"][] = ["no_key", "key_store", "auth", "permission", "bad_request", "rate_limited", "overloaded", "server", "network", "timeout", "malformed_response", "refused", "busy"];
    const outcomes: AiOutcome[] = [];
    for (const [i, code] of codes.entries()) {
      const call = t.client.request(req);
      if (i % 3 === 1) t.type("y");
      if (i % 3 === 2) t.replace();
      t.err(i, errorOf(code));
      outcomes.push(await call.result);
    }
    expect(outcomes).toEqual(codes.map((code) => ({ status: "error", error: errorOf(code) })));
    // Only the test's own typing was dispatched.
    expect(t.dispatch.mock.calls.map(([spec]) => (spec as any).changes.insert)).toEqual(codes.filter((_, i) => i % 3 === 1).map(() => "y"));
  });

  test("an IPC failure is an internal error, never a rejection", async () => {
    const t = await setup();
    const call = t.client.request(req);
    t.calls[0].fail("command ai_request not found");
    const r = await call.result;
    expect(r).toMatchObject({ status: "error", error: { code: "internal", retryable: false } });
    expect((r as any).error.message).toContain("not found");
  });

  test("a failed reply is an error even if it carries a value", async () => {
    const t = await setup();
    const call = t.client.request(req);
    const a = t.calls[0].args!;
    t.calls[0].reply({ ...a, ok: false, value: { text: "x", model: "m", stopReason: null }, error: errorOf("server") });
    expect(await call.result).toEqual({ status: "error", error: errorOf("server") });
  });

  test("a malformed ok reply is an error", async () => {
    const t = await setup();
    const call = t.client.request(req);
    t.calls[0].reply({ ok: true });
    expect(await call.result).toMatchObject({ status: "error", error: { code: "internal" } });
  });

  test("the client never dispatches: success, drop or failure", async () => {
    const t = await setup();
    const calls = [t.client.request(req), t.client.request(req), t.client.request(req)];
    t.ok(0);
    t.err(1, errorOf("server"));
    t.client.cancel(calls[2].id);
    await Promise.all(calls.map((c) => c.result));
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(t.state().doc.toString()).toBe("hello");
  });
});

describe("aiKeys", () => {
  test("thin forwards; no command returns the key", async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === "ai_key_status" ? true : undefined)) as any;
    const keys = aiKeys(invoke);
    expect(await keys.isSet()).toBe(true);
    await keys.set("sk-x");
    await keys.clear();
    expect(invoke.mock.calls).toEqual([["ai_key_status"], ["ai_key_set", { key: "sk-x" }], ["ai_key_clear"]]);
    expect(Object.keys(keys).sort()).toEqual(["clear", "isSet", "set"]);
  });
});

describe("page epoch (R2-02)", () => {
  function raw(pageReplies: Array<number | Error>) {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "ai_page") {
        const r = pageReplies.shift()!;
        if (r instanceof Error) throw r;
        return r;
      }
      if (cmd === "ai_cancel") return true;
      return new Promise(() => {}); // ai_request: never answers
    }) as any;
    const state = createEditorState("x", "source");
    return { calls, client: new AiClient(() => getIdentity(state), invoke) };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test("fetched once, then sent with every request", async () => {
    const { calls, client } = raw([7]);
    client.request(req);
    client.request(req);
    await tick();
    client.request(req);
    expect(calls.filter((c) => c.cmd === "ai_page")).toHaveLength(1);
    const sent = calls.filter((c) => c.cmd === "ai_request");
    expect(sent.map((c) => c.args!.page)).toEqual([7, 7, 7]);
  });

  test("a failed fetch fails that request as internal and is retried by the next", async () => {
    const { calls, client } = raw([new Error("no state"), 3]);
    const a = client.request(req);
    expect(await a.result).toMatchObject({ status: "error", error: { code: "internal" } });
    client.request(req);
    await tick();
    expect(calls.filter((c) => c.cmd === "ai_page")).toHaveLength(2);
    expect(calls.find((c) => c.cmd === "ai_request")!.args!.page).toBe(3);
  });

  test("cancelled while the epoch is fetched: the request is never sent", async () => {
    const { calls, client } = raw([5]);
    const a = client.request(req);
    client.cancel(a.id);
    await tick();
    expect(await a.result).toEqual({ status: "dropped", reason: "cancelled" });
    expect(calls.some((c) => c.cmd === "ai_request")).toBe(false);
    expect(calls.some((c) => c.cmd === "ai_cancel")).toBe(false); // nothing for Rust to tombstone
  });
});

describe("request shape (F5)", () => {
  const user = (content: string) => ({ role: "user" as const, content });
  test("a malformed request is invalid_request and never reaches Rust", async () => {
    const bad: unknown[] = [
      { messages: [] },
      { messages: [{ role: "assistant", content: "hi" }] },
      { messages: [{ role: "system", content: "hi" }] },
      { messages: [{ role: "user", content: 3 }] },
      { messages: [{ role: "user", content: "hi", extra: 1 }] },
      { messages: [user("hi")], maxTokens: 1.5 },
      { messages: [user("hi")], maxTokens: 0 },
      { messages: [user("hi")], maxTokens: 16_001 },
      { messages: [user("hi")], maxTokens: "100" },
      { messages: [user("hi")], model: "x" },
      { messages: [user("hi")], system: 5 },
      { messages: [user("\ud800")] },
      { messages: [user("x".repeat(MAX_REQUEST_BYTES - 1))], system: "éé" },
      { messages: "hi" },
      { messages: [user("")] },
      { messages: [user("hi"), { role: "assistant", content: "" }] },
    ];
    for (const req of bad) {
      const t = await setup();
      const r = await t.client.request(req as AiRequest).result;
      expect(r, JSON.stringify(req).slice(0, 80)).toMatchObject({ status: "error", error: { code: "invalid_request", retryable: false } });
      expect(t.invoke.mock.calls.filter((c: unknown[]) => c[0] !== "ai_page")).toEqual([]);
      expect(t.client.inFlight).toBe(0);
    }
  });

  test("sizes count system text and UTF-8 bytes, at the limit and one byte either side (R2-03)", () => {
    const s = (n: number) => "s".repeat(n);
    const ok = (system: string | undefined, ...contents: string[]) => checkRequest({ system, messages: contents.map(user) });
    // System alone over the limit.
    expect(ok(s(MAX_REQUEST_BYTES), "h")).not.toBeNull();
    expect(ok(s(MAX_REQUEST_BYTES - 1), "h")).toBeNull();
    // Combined.
    const q = MAX_REQUEST_BYTES / 4;
    expect(ok(s(q), s(q), s(q), s(q))).toBeNull();
    expect(ok(s(q), s(q), s(q), s(q + 1))).not.toBeNull();
    // Multibyte: "é" is 2 UTF-8 bytes (1 UTF-16 unit), "😀" 4 bytes (2 units).
    const e = (n: number) => "é".repeat(n);
    expect(ok(undefined, e(MAX_REQUEST_BYTES / 2))).toBeNull();
    expect(ok(undefined, e(MAX_REQUEST_BYTES / 2) + "x")).not.toBeNull();
    expect(ok(undefined, e(MAX_REQUEST_BYTES / 2 - 1) + "x")).toBeNull();
    expect(ok(undefined, "😀".repeat(600_000))).not.toBeNull(); // Codex's case: 1.2 M units, 2.4 MB
    expect(ok("é", s(MAX_REQUEST_BYTES - 2))).toBeNull();
    expect(ok("é", s(MAX_REQUEST_BYTES - 1))).not.toBeNull();
  });

  test("valid shapes pass", () => {
    expect(checkRequest({ messages: [user("hi")] })).toBeNull();
    expect(checkRequest({ system: "s", messages: [user("hi"), { role: "assistant", content: "a" }, user("b")], maxTokens: 16_000 })).toBeNull();
    expect(checkRequest({ messages: [user("x".repeat(MAX_REQUEST_BYTES))], maxTokens: 1 })).toBeNull();
    expect(checkRequest({ messages: [user("😀")] })).toBeNull();
  });
});

describe("cancelAll right after requests (R1-01)", () => {
  test("tells Rust about every request, before any reply", async () => {
    const t = await setup();
    const a = t.client.request(req);
    const b = t.client.request(req);
    t.client.cancelAll();
    const cancels = t.invoke.mock.calls.filter((c: unknown[]) => c[0] === "ai_cancel").map((c: unknown[]) => c[1]);
    expect(cancels).toEqual([{ requestId: a.id }, { requestId: b.id }]);
  });
});

describe("KeySheet (F3)", () => {
  function keys() {
    const pending: Array<{ op: string; resolve: (v?: unknown) => void; reject: (e: unknown) => void }> = [];
    const call = (op: string) => new Promise<any>((resolve, reject) => pending.push({ op, resolve, reject }));
    const k = { isSet: vi.fn(() => call("isSet")), set: vi.fn((_: string) => call("set")), clear: vi.fn(() => call("clear")) };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    /** The next Keychain call, which must be `op` (waits for it to be made). */
    const next = async (op: string) => {
      for (let i = 0; i < 20 && pending.length === 0; i++) await tick();
      const p = pending.shift()!;
      expect(p?.op).toBe(op);
      return p;
    };
    return { k, pending, tick, next };
  }
  const KEY = "sk-new-0123456789abcdef";

  async function opened() {
    const f = keys();
    const changed = vi.fn();
    const sheet = new KeySheet(f.k, changed);
    const refreshed = sheet.refresh();
    f.pending.shift()!.resolve(true);
    await refreshed;
    return { ...f, sheet, changed };
  }

  test("a pending save blocks clear, close and a second save", async () => {
    const { k, pending, sheet, tick } = await opened();
    expect(sheet.canClear).toBe(true);
    sheet.field = KEY;
    const saving = sheet.save();
    expect(sheet.busy).toBe(true);
    expect(sheet.canClose).toBe(false);
    expect(sheet.canClear).toBe(false);
    await sheet.clear();
    expect(await sheet.save()).toBe(false);
    expect(k.clear).not.toHaveBeenCalled();
    expect(k.set).toHaveBeenCalledTimes(1);
    expect(k.set).toHaveBeenCalledWith(KEY);
    expect(sheet.field).toBe(KEY); // not emptied before the key is stored
    pending.shift()!.resolve();
    expect(await saving).toBe(true);
    await tick();
    expect(sheet.field).toBe("");
    expect(sheet.canClose).toBe(true);
    expect(sheet.keySet).toBe(true);
  });

  test("a key refused by format keeps the field and the status, with no Keychain re-read (lens R4-01)", async () => {
    const { k, pending, sheet, tick } = await opened();
    const bad = "bad key 0123456789abcdef";
    sheet.field = bad;
    const saving = sheet.save();
    pending.shift()!.reject({ code: "invalid_request", message: "that doesn't look like an API key", retryable: false });
    expect(await saving).toBe(false);
    await tick();
    expect(k.isSet).toHaveBeenCalledTimes(1); // the opening refresh only
    expect(pending).toHaveLength(0);
    expect(sheet.field).toBe(bad);
    expect(sheet.error).toBe("that doesn't look like an API key");
    expect(sheet.keySet).toBe(true);
    expect(sheet.canClose).toBe(true);
  });

  test("a failed clear keeps the status and Clear available for a retry (R4-05)", async () => {
    const { next, sheet } = await opened();
    const clearing = sheet.clear();
    (await next("clear")).reject("delete denied");
    await clearing;
    expect(sheet.error).toBe("delete denied");
    expect(sheet.keySet).toBe(true);
    expect(sheet.canClear).toBe(true);
    expect(sheet.canClose).toBe(true);
    const retry = sheet.clear();
    (await next("clear")).resolve();
    await retry;
    expect(sheet.keySet).toBe(false);
  });

  test("a failed save re-reads the status: the old key may be gone (lens R3-01)", async () => {
    const { next, sheet } = await opened();
    expect(sheet.keySet).toBe(true);
    sheet.field = KEY;
    const saving = sheet.save();
    (await next("set")).reject({ code: "key_store", message: "couldn't save the API key in the Keychain: OSStatus -25308", retryable: false });
    (await next("isSet")).resolve(false); // deleted, then the add failed
    expect(await saving).toBe(false);
    expect(sheet.keySet).toBe(false);
    expect(sheet.error).toBe("couldn't save the API key in the Keychain: OSStatus -25308. The previous key may have been removed.");
    expect(sheet.field).toBe(KEY);
    // The re-read itself failing: status unknown, not "A key is set.".
    const again = sheet.save();
    (await next("set")).reject("boom");
    (await next("isSet")).reject("locked");
    expect(await again).toBe(false);
    expect(sheet.keySet).toBeNull();
    expect(sheet.error).toBe("boom");
  });

  test("a key shorter than the minimum is refused without calling Rust (R3-03)", async () => {
    const { k, sheet } = await opened();
    for (const field of ["", "   ", "sk-x", "k".repeat(MIN_KEY_CHARS - 1), `  ${"k".repeat(MIN_KEY_CHARS - 1)}  `]) {
      sheet.field = field;
      expect(await sheet.save()).toBe(false);
      expect(sheet.error).not.toBe("");
      expect(sheet.field).toBe(field);
    }
    expect(k.set).not.toHaveBeenCalled();
    expect(MIN_KEY_CHARS).toBe(20);
  });

  test("a pending clear blocks save and close; clear needs a key", async () => {
    const { k, pending, sheet } = await opened();
    const clearing = sheet.clear();
    expect(sheet.canClose).toBe(false);
    sheet.field = KEY;
    expect(await sheet.save()).toBe(false);
    expect(k.set).not.toHaveBeenCalled();
    pending.shift()!.resolve();
    await clearing;
    expect(sheet.keySet).toBe(false);
    expect(sheet.canClear).toBe(false);
    await sheet.clear();
    expect(k.clear).toHaveBeenCalledTimes(1);
  });

  test("Clear stays available when the status can't be read (R2-04)", async () => {
    const f = keys();
    const sheet = new KeySheet(f.k);
    const refreshed = sheet.refresh();
    f.pending.shift()!.reject({ code: "key_store", message: "couldn't read the API key in the Keychain: the stored key isn't text", retryable: false });
    await refreshed;
    expect(sheet.keySet).toBeNull();
    expect(sheet.error).toContain("isn't text");
    expect(sheet.canClear).toBe(true);
    const clearing = sheet.clear();
    expect(f.k.clear).toHaveBeenCalledTimes(1);
    f.pending.shift()!.resolve();
    await clearing;
    expect(sheet.keySet).toBe(false);
    expect(sheet.canClear).toBe(false);
  });

  test("a close requested while busy is refused; the result still lands on the open sheet (R2-05)", async () => {
    const { pending, next, sheet } = await opened();
    sheet.field = KEY;
    const saving = sheet.save();
    expect(sheet.canClose).toBe(false);
    expect(sheet.canClose).toBe(false); // a second Escape: still no
    (await next("set")).reject({ code: "key_store", message: "nope", retryable: false });
    expect(sheet.canClose).toBe(false); // still busy while the status is re-read
    (await next("isSet")).resolve(true);
    expect(await saving).toBe(false);
    expect(sheet.error).toBe("nope");
    expect(sheet.field).toBe(KEY);
    expect(sheet.canClose).toBe(true);
    // And a clear: refused while pending, its result applied.
    const clearing = sheet.clear();
    expect(sheet.canClose).toBe(false);
    pending.shift()!.resolve();
    await clearing;
    expect(sheet.keySet).toBe(false);
    expect(sheet.canClose).toBe(true);
  });

  test("a string rejection (IPC error) is shown as is", async () => {
    const { pending, sheet } = await opened();
    const clearing = sheet.clear();
    pending.shift()!.reject("command ai_key_clear not found");
    await clearing;
    expect(sheet.error).toBe("command ai_key_clear not found");
  });
});
