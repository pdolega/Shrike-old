//! The request lifecycle (service + commands) against a fake key store, a fake provider, and the
//! real Anthropic client talking to a local test server. No Keychain, no network.

use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};

use super::keystore::MemoryStore;
use super::provider::{Anthropic, Provider};
use super::service::{Ai, Settings, MAX_IN_FLIGHT};
use super::testserver::{self, Reply};
use super::types::{AiError, ApiKey, Completion, CompletionRequest, ErrorCode};
use super::*;
use crate::sync::lock;

enum Outcome {
    Ok(&'static str),
    Err(AiError),
    /// An error whose message quotes the key it was given.
    EchoKey,
    Hang,
}

#[derive(Default)]
struct FakeProvider {
    outcomes: Mutex<VecDeque<Outcome>>,
    /// (key, model) of each call.
    calls: Mutex<Vec<(String, String)>>,
}

impl FakeProvider {
    fn with(outcomes: Vec<Outcome>) -> Arc<Self> {
        Arc::new(FakeProvider { outcomes: Mutex::new(outcomes.into()), calls: Mutex::default() })
    }
}

#[async_trait]
impl Provider for FakeProvider {
    async fn complete(&self, key: &ApiKey, model: &str, _: &CompletionRequest) -> Result<Completion, AiError> {
        lock(&self.calls).push((key.expose().to_owned(), model.to_owned()));
        let next = lock(&self.outcomes).pop_front();
        match next {
            Some(Outcome::Ok(text)) => Ok(Completion { text: text.into(), model: model.into(), stop_reason: Some("end_turn".into()) }),
            Some(Outcome::Err(e)) => Err(e),
            Some(Outcome::EchoKey) => Err(AiError::new(ErrorCode::Auth, format!("invalid x-api-key {}", key.expose()))),
            Some(Outcome::Hang) | None => std::future::pending().await,
        }
    }
}

fn req() -> CompletionRequest {
    serde_json::from_value(json!({"messages": [{"role": "user", "content": "hi"}]})).unwrap()
}

/// A short timeout: a test whose cancel never lands fails in seconds, not after the real 300 s.
fn ai(store: MemoryStore, provider: Arc<dyn Provider>) -> Arc<Ai> {
    Arc::new(Ai::new(Arc::new(store), provider, Settings { model: "model-from-settings".into() }).with_timeout(Duration::from_secs(5)))
}

/// Until at least `n` requests are registered (fails after 1 s rather than spinning).
async fn wait_in_flight(ai: &Ai, n: usize) {
    let wait = async {
        while ai.in_flight() < n {
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(1), wait).await.unwrap_or_else(|_| panic!("{n} requests never registered"));
}

const SECRET: &str = "sk-ant-secret-0123456789";

#[tokio::test]
async fn success_carries_the_identity_and_uses_the_stored_key_and_the_model_setting() {
    let p = FakeProvider::with(vec![Outcome::Ok("hello"), Outcome::Ok("again")]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    let r = ai.request("r1".into(), "doc-a".into(), 7, 1, req()).await;
    assert!(r.ok);
    assert_eq!((r.request_id.as_str(), r.document_id.as_str(), r.revision), ("r1", "doc-a", 7));
    assert_eq!(r.value.unwrap().text, "hello");
    assert!(r.error.is_none());
    assert_eq!(lock(&p.calls)[0], (SECRET.to_owned(), "model-from-settings".to_owned()));
    // The setting is read per request.
    ai.set_model("other-model");
    assert!(ai.request("r2".into(), "doc-a".into(), 8, 1, req()).await.ok);
    assert_eq!(lock(&p.calls)[1].1, "other-model");
    assert_eq!(ai.in_flight(), 0);
}

#[test]
fn default_model_setting() {
    assert_eq!(Settings::default().model, "claude-sonnet-5-5");
}

#[tokio::test]
async fn no_key_and_store_failure_never_reach_the_provider() {
    let p = FakeProvider::with(vec![]);
    let e = ai(MemoryStore::default(), p.clone()).request("r".into(), "d".into(), 0, 1, req()).await.error.unwrap();
    assert_eq!(e.code, ErrorCode::NoKey);
    assert!(e.message.contains("AI API Key"));
    let store = MemoryStore::with(SECRET);
    store.fail.store(true, Ordering::SeqCst);
    let e = ai(store, p.clone()).request("r".into(), "d".into(), 0, 1, req()).await.error.unwrap();
    assert_eq!(e.code, ErrorCode::KeyStore);
    assert!(lock(&p.calls).is_empty());
}

#[tokio::test]
async fn invalid_requests_never_reach_the_provider() {
    let p = FakeProvider::with(vec![]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    let empty: CompletionRequest = serde_json::from_value(json!({"messages": []})).unwrap();
    assert_eq!(ai.request("r".into(), "d".into(), 0, 1, empty).await.error.unwrap().code, ErrorCode::InvalidRequest);
    assert_eq!(ai.request(String::new(), "d".into(), 0, 1, req()).await.error.unwrap().code, ErrorCode::InvalidRequest);
    assert_eq!(ai.request("x".repeat(129), "d".into(), 0, 1, req()).await.error.unwrap().code, ErrorCode::InvalidRequest);
    assert!(lock(&p.calls).is_empty());
}

#[tokio::test]
async fn provider_errors_pass_through_with_the_key_scrubbed() {
    let p = FakeProvider::with(vec![Outcome::Err(AiError::new(ErrorCode::RateLimited, "slow down")), Outcome::EchoKey]);
    let ai = ai(MemoryStore::with(SECRET), p);
    let e = ai.request("a".into(), "d".into(), 0, 1, req()).await.error.unwrap();
    assert_eq!((e.code, e.message.as_str(), e.retryable), (ErrorCode::RateLimited, "slow down", true));
    let r = ai.request("b".into(), "d".into(), 0, 1, req()).await;
    let e = r.error.clone().unwrap();
    assert_eq!(e.code, ErrorCode::Auth);
    assert!(!serde_json::to_string(&r).unwrap().contains(SECRET), "{}", e.message);
    assert!(e.message.contains("[key]"));
}

#[tokio::test]
async fn duplicate_in_flight_id_is_refused_and_reusable_after() {
    let p = FakeProvider::with(vec![Outcome::Hang, Outcome::Ok("x")]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    let a2 = ai.clone();
    let first = tokio::spawn(async move { a2.request("same".into(), "d".into(), 0, 1, req()).await });
    while lock(&p.calls).is_empty() {
        tokio::task::yield_now().await;
    }
    assert_eq!(ai.request("same".into(), "d".into(), 0, 1, req()).await.error.unwrap().code, ErrorCode::InvalidRequest);
    assert!(ai.cancel("same"));
    assert_eq!(first.await.unwrap().error.unwrap().code, ErrorCode::Cancelled);
    assert!(ai.request("same".into(), "d".into(), 0, 1, req()).await.ok);
}

#[tokio::test]
async fn too_many_in_flight_is_busy() {
    let p = FakeProvider::with((0..MAX_IN_FLIGHT).map(|_| Outcome::Hang).collect());
    let ai = ai(MemoryStore::with(SECRET), p);
    let mut hung = Vec::new();
    for i in 0..MAX_IN_FLIGHT {
        let a = ai.clone();
        hung.push(tokio::spawn(async move { a.request(format!("h{i}"), "d".into(), 0, 1, req()).await }));
    }
    wait_in_flight(&ai, MAX_IN_FLIGHT).await;
    let e = ai.request("one-more".into(), "d".into(), 0, 1, req()).await.error.unwrap();
    assert_eq!(e.code, ErrorCode::Busy);
    assert!(e.retryable);
    ai.cancel_all();
    for h in hung {
        assert_eq!(h.await.unwrap().error.unwrap().code, ErrorCode::Cancelled);
    }
    assert_eq!(ai.in_flight(), 0);
}

#[tokio::test]
async fn a_dropped_request_future_leaves_no_entry_and_an_old_one_never_removes_a_new_one() {
    let p = FakeProvider::with(vec![Outcome::Hang, Outcome::Hang]);
    let ai = ai(MemoryStore::with(SECRET), p);
    let a = ai.clone();
    let old = tokio::spawn(async move { a.request("id".into(), "d".into(), 0, 1, req()).await });
    wait_in_flight(&ai, 1).await;
    assert!(ai.cancel("id"));
    // Reused before the old future has finished unwinding.
    let a = ai.clone();
    let new = tokio::spawn(async move { a.request("id".into(), "d".into(), 0, 1, req()).await });
    old.await.unwrap();
    wait_in_flight(&ai, 1).await;
    tokio::task::yield_now().await;
    assert!(ai.cancel("id"), "the new request is still registered");
    new.await.unwrap();
    // Dropped (as when the IPC layer drops the command future).
    let a = ai.clone();
    let dropped = tokio::spawn(async move { a.request("gone".into(), "d".into(), 0, 1, req()).await });
    wait_in_flight(&ai, 1).await;
    dropped.abort();
    let _ = dropped.await;
    assert_eq!(ai.in_flight(), 0);
    assert!(!ai.cancel("gone"));
}

/// The real client against a server that never answers: cancel returns promptly, the HTTP
/// connection is closed (the request aborted), and no value is delivered.
#[tokio::test]
async fn cancel_mid_flight_aborts_the_http_request() {
    let server = testserver::start(vec![Reply::Never]).await;
    let ai = ai(MemoryStore::with(SECRET), Arc::new(Anthropic::new(&server.url).unwrap()));
    let a = ai.clone();
    let call = tokio::spawn(async move { a.request("c".into(), "d".into(), 3, 1, req()).await });
    server.request(0).await; // the request reached the server
    let start = Instant::now();
    assert!(ai.cancel("c"));
    let r = tokio::time::timeout(Duration::from_secs(1), call).await.expect("cancel returns promptly").unwrap();
    assert!(start.elapsed() < Duration::from_millis(500));
    assert!(!r.ok);
    assert!(r.value.is_none());
    assert_eq!(r.error.unwrap().code, ErrorCode::Cancelled);
    tokio::time::timeout(Duration::from_secs(2), server.closed()).await.expect("connection closed: request aborted");
    assert!(!ai.cancel("c"), "already gone");
}

#[tokio::test]
async fn timeout_aborts_the_http_request() {
    let server = testserver::start(vec![Reply::Never]).await;
    let ai = Arc::new(
        Ai::new(Arc::new(MemoryStore::with(SECRET)), Arc::new(Anthropic::new(&server.url).unwrap()), Settings::default())
            .with_timeout(Duration::from_millis(200)),
    );
    let start = Instant::now();
    let r = ai.request("t".into(), "d".into(), 0, 1, req()).await;
    assert!(start.elapsed() >= Duration::from_millis(200) && start.elapsed() < Duration::from_secs(2));
    let e = r.error.unwrap();
    assert_eq!(e.code, ErrorCode::Timeout);
    assert!(e.retryable);
    tokio::time::timeout(Duration::from_secs(2), server.closed()).await.expect("connection closed on timeout");
    assert_eq!(ai.in_flight(), 0);
}

#[tokio::test]
async fn end_to_end_through_the_real_client() {
    let ok = r#"{"type":"message","model":"m","stop_reason":"end_turn","content":[{"type":"text","text":"done"}]}"#;
    let server = testserver::start(vec![Reply::status(200, ok)]).await;
    let ai = ai(MemoryStore::with(SECRET), Arc::new(Anthropic::new(&server.url).unwrap()));
    let r = ai.request("e".into(), "d".into(), 1, 1, req()).await;
    assert_eq!(r.value.unwrap().text, "done");
    let got = server.request(0).await;
    assert_eq!(got.header("x-api-key"), Some(SECRET));
    let body: Value = serde_json::from_slice(&got.body).unwrap();
    assert_eq!(body["model"], "model-from-settings");
}

#[tokio::test]
async fn key_set_has_clear() {
    let store = Arc::new(MemoryStore::default());
    let ai = Ai::new(store.clone(), FakeProvider::with(vec![]), Settings::default());
    assert!(!ai.has_key().await.unwrap());
    ai.set_key("  sk-new-0123456789abcdef \n").await.unwrap();
    assert!(ai.has_key().await.unwrap());
    assert_eq!(lock(&store.key).as_ref().unwrap().expose(), "sk-new-0123456789abcdef");
    assert_eq!(ai.set_key("has space").await.unwrap_err().code, ErrorCode::InvalidRequest);
    assert_eq!(lock(&store.key).as_ref().unwrap().expose(), "sk-new-0123456789abcdef", "a rejected key changes nothing");
    ai.clear_key().await.unwrap();
    assert!(!ai.has_key().await.unwrap());
    ai.clear_key().await.unwrap();
    store.fail.store(true, Ordering::SeqCst);
    assert_eq!(ai.has_key().await.unwrap_err().code, ErrorCode::KeyStore);
}

// ---- Commands, through Tauri's mock IPC and the real command table.

fn app(ai: Arc<Ai>) -> tauri::Builder<tauri::test::MockRuntime> {
    tauri::test::mock_builder().manage(ai)
}

#[test]
fn commands_round_trip_and_no_reply_ever_carries_the_key() {
    let store = Arc::new(MemoryStore::with(SECRET));
    let p = FakeProvider::with(vec![Outcome::Ok("text"), Outcome::EchoKey]);
    let ai = Arc::new(Ai::new(store.clone(), p, Settings::default()));
    let call = |cmd: &str, body: Value| crate::ipc_test::invoke(app(ai.clone()), cmd, body);
    let mut seen = Vec::new();
    let status = call("ai_key_status", json!({})).unwrap();
    assert_eq!(status, json!(true));
    seen.push(status);
    let args = |id: &str| json!({"requestId": id, "documentId": "doc", "revision": 4, "page": 1, "request": {"messages": [{"role": "user", "content": "hi"}]}});
    let ok = call("ai_request", args("1")).unwrap();
    assert_eq!(ok, json!({"requestId": "1", "documentId": "doc", "revision": 4, "ok": true, "value": {"text": "text", "model": "claude-sonnet-5-5", "stopReason": "end_turn"}}));
    seen.push(ok);
    let err = call("ai_request", args("2")).unwrap();
    assert_eq!(err["ok"], false);
    assert_eq!(err["error"]["code"], "auth");
    seen.push(err);
    seen.push(call("ai_cancel", json!({"requestId": "nope"})).unwrap());
    seen.push(call("ai_key_set", json!({"key": "sk-other-0123456789abcdef"})).unwrap());
    let rejected = call("ai_key_set", json!({"key": "bad key"})).unwrap_err();
    assert_eq!(rejected["code"], "invalid_request");
    seen.push(rejected);
    seen.push(call("ai_key_clear", json!({})).unwrap());
    assert_eq!(call("ai_key_status", json!({})).unwrap(), json!(false));
    for v in &seen {
        let s = v.to_string();
        assert!(!s.contains(SECRET) && !s.contains("sk-other-0123456789abcdef"), "{s}");
    }
}

#[test]
fn ai_commands_are_registered_and_the_table_has_no_key_getter() {
    let ai = Arc::new(Ai::new(Arc::new(MemoryStore::default()), FakeProvider::with(vec![]), Settings::default()));
    for cmd in ["ai_request", "ai_key_set"] {
        let err = crate::ipc_test::invoke(app(ai.clone()), cmd, json!({})).unwrap_err().to_string();
        assert!(err.contains("missing required key"), "{cmd}: {err}");
    }
    let src = include_str!("commands.rs");
    let commands: Vec<&str> = src.match_indices("pub async fn ai_").chain(src.match_indices("pub fn ai_")).map(|(i, _)| &src[i..]).collect();
    assert_eq!(commands.len(), 6);
    // The same six, by the real command table (not only by this file's text).
    let registered: Vec<&str> = crate::COMMAND_PATHS.iter().filter(|p| p.contains("ai ::")).copied().collect();
    assert_eq!(registered.len(), commands.len(), "{registered:?}");
    for c in commands {
        let sig = &c[..c.find('{').unwrap()];
        assert!(!sig.contains("ApiKey") && !sig.contains("-> Result<String") && !sig.contains("-> String"), "a command may return the key: {sig}");
    }
}

/// A page starting to load (reload after a content-process crash) aborts every in-flight request.
#[test]
fn page_load_cancels_in_flight_requests() {
    let p = FakeProvider::with(vec![Outcome::Hang]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
    let a = ai.clone();
    let call = rt.spawn(async move { a.request("p".into(), "d".into(), 0, 1, req()).await });
    while lock(&p.calls).is_empty() {
        std::thread::sleep(Duration::from_millis(2));
    }
    let built = app(ai.clone()).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
    crate::page_load(&built, tauri::webview::PageLoadEvent::Finished);
    assert_eq!(ai.in_flight(), 1, "only a load that starts");
    crate::page_load(&built, tauri::webview::PageLoadEvent::Started);
    let r = rt.block_on(call).unwrap();
    assert_eq!(r.error.unwrap().code, ErrorCode::Cancelled);
    assert_eq!(ai.in_flight(), 0);
}

// ---- R1-01: a cancel handled before its request registers.

#[tokio::test]
async fn cancel_before_the_request_registers_ends_it_without_key_or_provider() {
    let store = MemoryStore::with(SECRET);
    store.fail.store(true, Ordering::SeqCst); // a key read would answer key_store, not cancelled
    let p = FakeProvider::with(vec![Outcome::Ok("never")]);
    let ai = ai(store, p.clone());
    assert!(!ai.cancel("early"), "not in flight yet");
    assert_eq!(ai.tombstones(), 1);
    let r = ai.request("early".into(), "d".into(), 0, 1, req()).await;
    assert_eq!(r.error.unwrap().code, ErrorCode::Cancelled);
    assert!(lock(&p.calls).is_empty());
    assert_eq!((ai.tombstones(), ai.in_flight()), (0, 0), "the tombstone is used up");
}

#[tokio::test]
async fn tombstones_are_bounded_and_oldest_go_first() {
    use super::service::MAX_TOMBSTONES;
    let p = FakeProvider::with(vec![Outcome::Ok("ran")]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    for i in 0..MAX_TOMBSTONES + 10 {
        ai.cancel(&format!("t{i}"));
    }
    ai.cancel("t20"); // repeated: not stored twice
    ai.cancel("");
    ai.cancel(&"x".repeat(129));
    assert_eq!(ai.tombstones(), MAX_TOMBSTONES);
    assert!(ai.request("t0".into(), "d".into(), 0, 1, req()).await.ok, "evicted: runs");
    let last = format!("t{}", MAX_TOMBSTONES + 9);
    assert_eq!(ai.request(last, "d".into(), 0, 1, req()).await.error.unwrap().code, ErrorCode::Cancelled);
}

/// Runs `child` (an ignored test in this binary) in its own process: the IPC race tests set
/// Tauri's global runtime, which can be done once per process.
fn run_child(child: &str) {
    crate::test_child::check(crate::test_child::spawn(child, ("SHRIKE_IPC_RACE_CHILD", "1")), child);
}

/// Through the real command table and mock IPC on a paused current-thread runtime: the page asks
/// for its epoch, sends two `ai_request`s that IPC accepts but whose async bodies haven't run, then
/// `between` happens; both must end `cancelled` with no HTTP request made.
fn ipc_race(between: impl FnOnce(&tauri::App<tauri::test::MockRuntime>, &tauri::WebviewWindow<tauri::test::MockRuntime>, &[&str])) {
    use tauri::test::MockRuntime;
    if std::env::var_os("SHRIKE_IPC_RACE_CHILD").is_none() {
        return;
    }
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tauri::async_runtime::set(rt.handle().clone());
    let ok = r#"{"type":"message","model":"m","stop_reason":"end_turn","content":[{"type":"text","text":"done"}]}"#;
    let server = rt.block_on(testserver::start(vec![Reply::status(200, ok), Reply::status(200, ok)]));
    let ai = ai(MemoryStore::with(SECRET), Arc::new(Anthropic::new(&server.url).unwrap()));
    let app = app(ai.clone()).invoke_handler(crate::handlers()).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
    let page = tauri::test::get_ipc_response(&window, crate::ipc_test::request("ai_page", json!({}))).unwrap().deserialize::<u64>().unwrap();
    let webview: &tauri::Webview<MockRuntime> = window.as_ref();
    let ids = ["early-1", "early-2"];
    let mut replies = Vec::new();
    for id in ids {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let body = json!({"requestId": id, "documentId": "doc", "revision": 0, "page": page, "request": {"messages": [{"role": "user", "content": "hi"}]}});
        webview.clone().on_message(crate::ipc_test::request("ai_request", body), Box::new(move |_, _, reply, _, _| drop(tx.send(reply))));
        replies.push(rx);
    }
    assert_eq!(ai.in_flight(), 0, "the requests' async bodies haven't run");
    between(&app, &window, &ids);
    for rx in replies {
        let reply = rt.block_on(async { tokio::time::timeout(Duration::from_secs(2), rx).await.unwrap().unwrap() });
        let text = format!("{reply:?}");
        assert!(text.contains("cancelled") && !text.contains("done"), "{text}");
    }
    assert_eq!(rt.block_on(server.count()), 0, "a cancelled request must not reach the provider");
    assert_eq!((ai.tombstones(), ai.in_flight()), (0, 0));
}


/// Codex's round-1 repro: `ai_cancel` handled before the requests register (as cancelAll right
/// after them).
#[test]
fn cancel_through_ipc_before_the_request_runs_sends_no_http() {
    run_child("ai::tests::ipc_cancel_race_child");
}

#[test]
#[ignore = "run in its own process by cancel_through_ipc_before_the_request_runs_sends_no_http"]
fn ipc_cancel_race_child() {
    ipc_race(|_, window, ids| {
        for id in ids {
            let r = tauri::test::get_ipc_response(window, crate::ipc_test::request("ai_cancel", json!({"requestId": id}))).unwrap();
            assert!(!r.deserialize::<bool>().unwrap());
        }
    });
}

/// Codex's round-2 repro: the page reloads (page-load hook) before the requests register.
#[test]
fn page_load_before_the_request_runs_sends_no_http() {
    run_child("ai::tests::ipc_page_load_race_child");
}

#[test]
#[ignore = "run in its own process by page_load_before_the_request_runs_sends_no_http"]
fn ipc_page_load_race_child() {
    ipc_race(|app, _, _| crate::page_load(app, tauri::webview::PageLoadEvent::Started));
}

#[tokio::test]
async fn a_request_from_an_earlier_page_is_cancelled_without_key_or_provider() {
    let store = MemoryStore::with(SECRET);
    store.fail.store(true, Ordering::SeqCst); // a key read would answer key_store
    let p = FakeProvider::with(vec![Outcome::Ok("never")]);
    let ai = ai(store, p.clone());
    let old = ai.page();
    ai.cancel_all();
    assert_eq!(ai.page(), old + 1);
    let r = ai.request("x".into(), "d".into(), 0, old, req()).await;
    assert_eq!(r.error.unwrap().code, ErrorCode::Cancelled);
    assert_eq!(ai.request("y".into(), "d".into(), 0, old + 7, req()).await.error.unwrap().code, ErrorCode::Cancelled, "not a page we gave out");
    assert!(lock(&p.calls).is_empty());
    assert_eq!(ai.in_flight(), 0);
}

/// Codex R3-01: through the real command table, `ai_page` hands the new page the epoch the
/// registry moved to — the new page's request runs, the old page's is cancelled.
#[test]
fn ai_page_after_a_page_load_gives_the_new_epoch() {
    let p = FakeProvider::with(vec![Outcome::Ok("new page works")]);
    let ai = ai(MemoryStore::with(SECRET), p.clone());
    let before = crate::ipc_test::invoke(app(ai.clone()), "ai_page", json!({})).unwrap();
    let built = app(ai.clone()).build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
    crate::page_load(&built, tauri::webview::PageLoadEvent::Started);
    let after = crate::ipc_test::invoke(app(ai.clone()), "ai_page", json!({})).unwrap();
    assert_eq!(after, json!(ai.page()), "ai_page exposes the registry's epoch");
    assert_ne!(after, before);
    let send = |id: &str, page: &Value| {
        let body = json!({"requestId": id, "documentId": "doc", "revision": 0, "page": page, "request": {"messages": [{"role": "user", "content": "hi"}]}});
        crate::ipc_test::invoke(app(ai.clone()), "ai_request", body).unwrap()
    };
    let old = send("old-page", &before);
    assert_eq!((old["ok"].clone(), old["error"]["code"].clone()), (json!(false), json!("cancelled")));
    let new = send("new-page", &after);
    assert_eq!(new["ok"], true, "{new}");
    assert_eq!(new["value"]["text"], "new page works");
    assert_eq!(lock(&p.calls).len(), 1, "only the new page's request reached the provider");
}

/// Codex R4-03: the configured timeout is the deadline (not a multiple of it), and the app's is the
/// spec's 300 s.
#[tokio::test]
async fn the_timeout_is_the_configured_deadline() {
    assert_eq!(super::service::TIMEOUT, Duration::from_secs(300));
    let p = FakeProvider::with(vec![Outcome::Hang]);
    let ai = Ai::new(Arc::new(MemoryStore::with(SECRET)), p, Settings::default()).with_timeout(Duration::from_millis(200));
    let start = Instant::now();
    let reply = tokio::time::timeout(Duration::from_millis(300), ai.request("deadline".into(), "d".into(), 0, ai.page(), req())).await;
    assert!(start.elapsed() >= Duration::from_millis(200), "not before the deadline");
    let reply = reply.expect("a 200 ms timeout answers before 300 ms");
    assert_eq!(reply.error.unwrap().code, ErrorCode::Timeout);
}

/// Codex R4-04: the spec's limit, literally: eight in flight, the ninth is `busy` at once.
#[tokio::test]
async fn the_ninth_request_in_flight_is_busy() {
    let ai = ai(MemoryStore::with(SECRET), FakeProvider::with(vec![]));
    let mut hung = Vec::new();
    for i in 0..8 {
        let a = ai.clone();
        hung.push(tokio::spawn(async move { a.request(format!("fixed-{i}"), "d".into(), 0, 1, req()).await }));
    }
    wait_in_flight(&ai, 8).await;
    let ninth = tokio::time::timeout(Duration::from_millis(200), ai.request("ninth".into(), "d".into(), 0, 1, req())).await;
    ai.cancel_all();
    for h in hung {
        assert_eq!(h.await.unwrap().error.unwrap().code, ErrorCode::Cancelled, "all eight were admitted");
    }
    assert_eq!(ninth.expect("refused immediately").error.unwrap().code, ErrorCode::Busy);
}
