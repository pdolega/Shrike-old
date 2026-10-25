# Shrike AI provider layer — design

Status: implemented by #12 · 2026-10-19 · used by #14/#15 (the AI UI)

## Goal

One layer every AI feature calls: which provider and model, where the API key lives, and how a
request is bound to the document it was made for. Nothing here edits the document.

## Decisions

- **Provider: Anthropic Messages API only**, behind a Rust `Provider` trait (`ai/provider.rs`) so
  another provider is one more implementation. `POST {base}/v1/messages` with `x-api-key`,
  `anthropic-version: 2023-06-01`, JSON body `{model, max_tokens, system?, messages}`. No
  `thinking` field: current models run adaptive thinking when it is omitted; thinking blocks in the
  response are skipped, `text` blocks are concatenated.
- **Default model `claude-sonnet-5-5`**, a string setting (`Settings.model`), read when a request
  starts; no call site names a model. Not persisted and no UI yet (no settings store exists; #14/#15
  add the UI and persistence).
- **Key in the macOS login Keychain**: generic password, service `dev.shrike.app.ai`, account
  `anthropic` (`security-framework`). Saving deletes any existing item, then adds a fresh one
  (add-only, default access list): an item someone else created keeps its access list if updated
  in place, so it is never updated. Behind a `KeyStore` trait; tests use an in-memory fake and
  never touch the real Keychain. Keychain calls run on the blocking pool.
  *Limitation (reading):* the read sets no search list, so it returns the first item at that
  service/account in the user's keychain search list. Another program running as the user can plant
  one (`-A`, any app may read it) **at any time**: in the login keychain while Shrike has none (before
  the first save, after Clear), or in a keychain of its own placed ahead of login in the search list
  (`security list-keychains -d user -s …`), which wins even while the user's key is stored. Shrike
  then uses the planted key — the user's prompts and document text go to that account — and the
  sheet says "A key is set." Saving the user's own key deletes every matching item and adds a fresh
  one (above), which holds only until the item is planted again. Mitigations, not done here: pin the
  read (and write) to the login keychain (`kSecMatchSearchList`; small, but only checkable against
  the real Keychain), or the data-protection keychain with an access group, which needs a signed app
  with the keychain-access-groups entitlement (not set up yet). Until then: documented only.
  The key must be at least 20 characters (no prefix rule: gateways use other shapes); a failed save
  re-reads the status, since the old item is deleted before the new one is added.
- **The key never reaches the webview.** Commands: `ai_key_set(key)`, `ai_key_clear()`,
  `ai_key_status() → bool`. There is no getter. The key is read from the store by Rust at request
  time, sent only as `x-api-key`, and scrubbed from any error text before it leaves Rust. (It does
  pass through the webview once, when typed into the key sheet.)
- **Network from Rust only.** `reqwest` 0.13 with rustls (aws-lc-rs) and the platform verifier
  (macOS trust store). Already in the lockfile (via the `jsonschema` dev-dependency): no new crate
  is downloaded, it only becomes a normal dependency. The webview's CSP (`connect-src ipc:
  http://ipc.localhost`) already forbids it any network access. No system-proxy support yet.
- **Non-streaming** for this ticket. The interface is a request id plus one final reply; streaming
  will add `ai-delta` events keyed by the same request id and an opt-in flag on the request, so the
  final reply and today's callers stay unchanged.
- **Key entry UI:** Shrike › "AI API Key…" opens a small modal (`<dialog>`) in the window: a
  password field, Save, Clear key, Cancel, and whether a key is set. One operation at a time: while
  a save or clear is pending, the buttons are disabled and Escape is ignored; the field is emptied
  only once the key is stored. Nothing else; #14/#15 build the real AI UI.

## Request lifecycle

```
webview (src/ai.ts)                         Rust (src-tauri/src/ai/)
request(req) ── bind identity (id, rev) ──▶ ai_request{requestId, documentId, revision, request}
             mint requestId (UUID)            validate → register cancel token → key from store
                                              → provider.complete(key, model, req), under timeout
cancel(id) ─────────────────────────────▶   ai_cancel{requestId}: token cancelled → HTTP future
                                              dropped (connection closed) → reply `cancelled`
◀── reply {ok, value|error} ──────────────  exactly one reply per ai_request
deliver: pending? (no → ignore)
         documentId still current? (no → dropped "replaced")
         revision unchanged? (no → dropped "stale")
```

- The client mints the request id before invoking. Rust refuses a duplicate in-flight id
  (`invalid_request`). `ai_cancel` is handled inline while `ai_request` runs as a spawned future,
  so a cancel can reach Rust before its request registers: Rust then keeps the id as a tombstone
  (the last 64), and the request ends `cancelled` without reading the key or calling the provider. A request cancelled before it was
  sent (its page epoch still loading) is never sent, and Rust isn't told.
- The client checks the request shape (below) itself: a bad shape resolves `invalid_request`
  without reaching Rust.
- **Drop rules (webview, at delivery):** a result is ignored if the request was cancelled (the
  promise already resolved `dropped: cancelled`), if the document was replaced (New/Open/recovery:
  `documentId` changed) or if the revision moved (any text change, human or agent). The check reads
  the editor state's identity field once at delivery; the caller's continuation runs in the same
  task, before any keystroke, and `applyChanges` (#8) re-checks the revision anyway.
- **Errors** are delivered unless cancelled — even for a stale or replaced document — so a missing
  key or a rate limit is never swallowed because the user kept typing. They carry no text and the
  client has no way to dispatch: they never touch the document.
- **Page reload** (wry content-process restart): the page-load hook cancels every in-flight request.
  The page can't name requests its old page sent that haven't registered yet, so every request
  carries the page epoch the page got from `ai_page` (once, before its first request); a page load
  moves the epoch, and a request carrying an older one ends `cancelled` without reading the key or
  calling the provider. (Taking the epoch when Tauri dispatches `ai_request` isn't possible: an
  async command's arguments are read inside its future.)
- **Timeout:** 300 s for the whole request (key read + HTTP), connect timeout 15 s. A cap of 8
  requests in flight (`busy` beyond).
- **No IPC or network on the keystroke path**: the client does work only in `request`, `cancel`
  and on a reply; identity lives in the editor state (#8) and costs nothing per keystroke.

## Errors

| code | when | retryable |
|---|---|---|
| `no_key` | no key in the Keychain | no |
| `key_store` | Keychain read/write failed | no |
| `invalid_request` | request failed validation in Rust (empty messages, bad role, size, duplicate id) | no |
| `auth` | HTTP 401 (key invalid or revoked) | no |
| `permission` | HTTP 402 / 403 (billing, access) | no |
| `bad_request` | HTTP 400, 404 (unknown model), 413, other 4xx | no |
| `rate_limited` | HTTP 429 (message carries `retry-after` when sent) | yes |
| `overloaded` | HTTP 529 | yes |
| `server` | other HTTP 5xx | yes |
| `network` | connect / TLS / I/O failure | yes |
| `timeout` | no reply within the timeout | yes |
| `malformed_response` | 2xx body that isn't a Messages response | no |
| `refused` | `stop_reason: "refusal"` | no |
| `cancelled` | cancelled (the client already dropped it) | no |
| `busy` | 8 requests already in flight | yes |
| `internal` | IPC failure or anything unexpected | no |

Messages are the API's own `error.message` (key scrubbed, then cut to 200 chars: scrubbing after a
cut would miss a copy the cut went through) or a fixed sentence;
never a raw body. `rate_limited` carries `retryAfterSecs` when `retry-after` was whole seconds (the
HTTP-date form is dropped: no date parser in the dependency graph, and the API sends seconds).

## Request shape (webview → Rust)

`{system?: string, messages: [{role: "user"|"assistant", content: string}], maxTokens?: number}`.
Non-empty messages (and no empty content: the API refuses empty text blocks), first `user`, total
text (system included) ≤ 2 MB of UTF-8, `maxTokens` 1–16 000 (default 4 096).

## Testing

- Rust: fake `KeyStore`; a local `tokio` TCP server stands in for the API (`base_url` is a
  constructor argument). Covered: headers (`anthropic-version`, `x-api-key` from the store), model
  from settings, success parsing, every error class, cancel while the server never answers (returns
  promptly, the server sees the connection close, no value), timeout, duplicate ids, cancel-all,
  key commands through Tauri's mock IPC, and that no command result carries the key.
- TS: `AiClient` against a fake `invoke`: each drop rule, errors delivered, IPC rejection →
  `internal`, a failure never dispatches.
- Manual (needs the GUI and a real key): set/clear the key through the menu and check Keychain
  Access shows `dev.shrike.app.ai`; planted item: `security add-generic-password -s
  dev.shrike.app.ai -a anthropic -w planted -A`, save a key in the sheet, then `security
  find-generic-password -s dev.shrike.app.ai -a anthropic -w` must ask for permission instead of
  printing the key (the planted `-A` item was replaced); reading limitation (documented, not fixed): (a) with no key set, plant
  one the same way (with a key of 20+ characters: shorter stored items are read as no key) and check the sheet says "A key is set."; (b) with the user's key saved, run the
  script below: it puts a throwaway keychain first in the search list, plants an item there and
  shows that the same search-list lookup Shrike's read makes (`find-generic-password`) returns the
  planted key; nothing is sent anywhere (checking the header Shrike actually sends would need a
  local stub and a base-URL override, which the app doesn't have). It saves the exact original
  search list first and restores it, and removes the throwaway keychain, on success and failure; key sheet: during
  a Save held up by a Keychain prompt, press Escape twice — the sheet must stay open; a real request round-trip (via a dev console call until #14/#15
  add UI); first Keychain read after rebuilding an unsigned app may show the macOS "wants to use
  your confidential information" prompt.

Manual step (b), in bash:

```bash
set -eu
kc=/tmp/shrike-test.keychain
orig=()  # the user search list, exactly as it is now
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"; line="${line#\"}"; orig+=("${line%\"}")
done < <(security list-keychains -d user)
printf 'saved search list:\n'; printf '  %s\n' "${orig[@]}"
restore() { security list-keychains -d user -s "${orig[@]}"; security delete-keychain "$kc" 2>/dev/null || true; }
trap restore EXIT
security create-keychain -p x "$kc"
security list-keychains -d user -s "$kc" "${orig[@]}"
security add-generic-password -s dev.shrike.app.ai -a anthropic -w planted-key-0123456789 -A "$kc"
security find-generic-password -s dev.shrike.app.ai -a anthropic -w   # prints planted-key-0123456789
```

After it exits, `security list-keychains -d user` must print the saved list unchanged.
