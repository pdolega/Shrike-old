import type { DocIdentity } from "./bridge";
import type { Invoke } from "./host";

// AI provider layer, webview side (#12; docs/specs/2026-10-19-ai-provider-design.md). Requests go
// to Rust (which holds the key and makes the HTTP call); this module binds each to the document
// identity it was made for and drops results that no longer apply. It never touches the editor:
// it only reads the identity.

export type AiErrorCode =
  | "no_key"
  | "key_store"
  | "invalid_request"
  | "auth"
  | "permission"
  | "bad_request"
  | "rate_limited"
  | "overloaded"
  | "server"
  | "network"
  | "timeout"
  | "malformed_response"
  | "refused"
  | "cancelled"
  | "busy"
  | "internal";
/** `retryAfterSecs`: `rate_limited` only, when the API sent a whole number of seconds. */
export type AiError = { code: AiErrorCode; message: string; retryable: boolean; retryAfterSecs?: number };

// Limits shared with src-tauri/src/ai/types.rs.
export const MAX_MAX_TOKENS = 16_000;
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const utf8 = new TextEncoder();
// A lone surrogate can't cross IPC as JSON text. With `u`, a well-formed pair is one code point,
// so this matches only unpaired halves (String.isWellFormed is ES2024; the build targets ES2022 /
// Safari 16). Defined here, not in bridge.ts: this module must not load CodeMirror.
export const LONE_SURROGATE = /\p{Cs}/u;

export interface AiMessage {
  role: "user" | "assistant";
  content: string;
}
/** The model is a setting on the Rust side, not part of a request. */
export interface AiRequest {
  system?: string;
  messages: AiMessage[];
  maxTokens?: number;
}
export interface Completion {
  text: string;
  model: string;
  stopReason: string | null;
}

/** What a request resolves to. `dropped`: the result no longer applies (cancelled, the document
 *  was replaced, or its revision moved) and was ignored. Errors are delivered even for a stale
 *  document (only a cancel drops them): they carry no text. */
export type AiOutcome =
  | { status: "ok"; completion: Completion; identity: DocIdentity }
  | { status: "error"; error: AiError }
  | { status: "dropped"; reason: "cancelled" | "replaced" | "stale" };

type Reply = { requestId: string; documentId: string; revision: number; ok: boolean; value?: Completion; error?: AiError };

export interface AiCall {
  id: string;
  result: Promise<AiOutcome>;
}

export class AiClient {
  /** `sent`: `ai_request` was invoked (so Rust may hold it and a cancel must reach Rust). */
  private pending = new Map<string, { bound: DocIdentity; resolve: (o: AiOutcome) => void; sent: boolean }>();
  /** This page's epoch (`ai_page`), sent with every request: after a reload Rust cancels whatever
   *  the old page sent, even requests it hasn't started yet. */
  private page: number | undefined;
  private pageLoad: Promise<number> | null = null;

  /** `identity`: the open document's current identity (`getIdentity(view.state)`), read only when a
   *  request starts and when its reply arrives. */
  constructor(
    private identity: () => DocIdentity,
    private invoke: Invoke,
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  /** Start a request bound to the current document identity. The promise never rejects. A request
   *  that fails the spec's shape rules resolves `invalid_request` without reaching Rust. */
  request(req: AiRequest): AiCall {
    const id = this.newId();
    const invalid = checkRequest(req);
    if (invalid) return { id, result: Promise.resolve({ status: "error", error: { code: "invalid_request", message: invalid, retryable: false } }) };
    const bound = { ...this.identity() };
    const result = new Promise<AiOutcome>((resolve) => this.pending.set(id, { bound, resolve, sent: false }));
    if (this.page !== undefined) this.send(id, this.page, req);
    else
      this.ready().then(
        (page) => this.send(id, page, req),
        (e) => this.failed(id, e),
      );
    return { id, result };
  }

  /** A method, not a closure in `request`: the reply handlers then keep only the id alive, not
   *  the request text (up to 2 MB, for up to 300 s). */
  private send(id: string, page: number, req: AiRequest): void {
    const p = this.pending.get(id);
    if (!p) return; // cancelled while the page epoch was fetched
    p.sent = true;
    this.invoke<Reply>("ai_request", { requestId: id, documentId: p.bound.id, revision: p.bound.revision, page, request: req }).then(
      (r) => this.deliver(id, r),
      (e) => this.failed(id, e),
    );
  }

  private failed(id: string, e: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.deliver(id, { requestId: id, documentId: p.bound.id, revision: p.bound.revision, ok: false, error: { code: "internal", message: `AI request failed: ${String(e)}`, retryable: false } });
  }

  /** Fetches this page's epoch (once). Optional: `request` fetches it when needed. */
  ready(): Promise<number> {
    if (this.page !== undefined) return Promise.resolve(this.page);
    return (this.pageLoad ??= this.invoke<number>("ai_page").then(
      (p) => (this.page = p),
      (e) => {
        this.pageLoad = null; // asked again by the next request
        throw e;
      },
    ));
  }

  /** Resolves the request `dropped: cancelled` now; Rust aborts the HTTP request. A request not
   *  sent yet (page epoch still loading) never will be, so Rust isn't told (no tombstone). */
  cancel(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.resolve({ status: "dropped", reason: "cancelled" });
    if (p.sent) this.invoke("ai_cancel", { requestId: id }).catch((e) => console.error("Shrike AI: cancel failed", e));
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  get inFlight(): number {
    return this.pending.size;
  }

  private deliver(id: string, r: Reply): void {
    const p = this.pending.get(id);
    if (!p) return; // cancelled: ignored
    this.pending.delete(id);
    if (!r.ok || !r.value) {
      p.resolve({ status: "error", error: r.error ?? { code: "internal", message: "malformed AI reply", retryable: false } });
      return;
    }
    const cur = this.identity();
    if (cur.id !== p.bound.id) return p.resolve({ status: "dropped", reason: "replaced" });
    if (cur.revision !== p.bound.revision) return p.resolve({ status: "dropped", reason: "stale" });
    p.resolve({ status: "ok", completion: r.value, identity: p.bound });
  }
}

/** Why `req` doesn't fit the request shape Rust accepts (types.rs `CompletionRequest`), or null.
 *  Checked here so a shape bug is `invalid_request`, not an IPC argument error (`internal`). */
export function checkRequest(req: AiRequest): string | null {
  if (typeof req !== "object" || req === null) return "the request is not an object";
  const extra = Object.keys(req).filter((k) => !["system", "messages", "maxTokens"].includes(k));
  if (extra.length) return `unknown request field ${extra[0]}`;
  if (req.system !== undefined && typeof req.system !== "string") return "system must be a string";
  if (req.system && LONE_SURROGATE.test(req.system)) return "system has a lone surrogate";
  if (!Array.isArray(req.messages) || req.messages.length === 0) return "no messages";
  let bytes = req.system ? utf8.encode(req.system).length : 0;
  for (const [i, m] of req.messages.entries()) {
    if (typeof m !== "object" || m === null) return `message ${i} is not an object`;
    if (Object.keys(m).some((k) => k !== "role" && k !== "content")) return `message ${i} has an unknown field`;
    if (m.role !== "user" && m.role !== "assistant") return `message ${i}: role must be user or assistant`;
    if (typeof m.content !== "string") return `message ${i}: content must be a string`;
    if (m.content === "") return `message ${i} is empty`;
    if (LONE_SURROGATE.test(m.content)) return `message ${i}: content has a lone surrogate`;
    bytes += utf8.encode(m.content).length;
  }
  if (req.messages[0].role !== "user") return "the first message must be from the user";
  if (bytes > MAX_REQUEST_BYTES) return "the request is too large (2 MB at most)";
  if (req.maxTokens !== undefined && !(Number.isInteger(req.maxTokens) && req.maxTokens >= 1 && req.maxTokens <= MAX_MAX_TOKENS))
    return `maxTokens must be an integer 1–${MAX_MAX_TOKENS}`;
  return null;
}

/** The key commands. There is no getter: the key never comes back to the webview. */
export function aiKeys(invoke: Invoke) {
  return {
    isSet: () => invoke<boolean>("ai_key_status"),
    set: (key: string) => invoke<void>("ai_key_set", { key }),
    clear: () => invoke<void>("ai_key_clear"),
  };
}
export type AiKeys = ReturnType<typeof aiKeys>;
