//! Rust → webview requests (Tauri event "mcp-request") and their replies (command `mcp_reply`).
//! Each request carries a wall-clock deadline the webview checks right before mutating; Rust
//! waits until deadline + 1 s, then answers `busy` (get_document: nothing could have changed) or
//! `outcome_unknown` (edit/open: only a hung or crashed webview gets here).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Runtime};
use tokio::sync::oneshot;

use super::{lock, now_ms};
use super::endpoint::Op;
use super::types::{ErrorCode, ToolError};

pub const DEADLINE: Duration = Duration::from_secs(5);
pub const GRACE: Duration = Duration::from_secs(1);

/// Where requests go: the main window's webview (production) or a fake.
pub trait Webview: Send + Sync {
    fn send(&self, request: Value) -> Result<(), String>;
}

pub struct TauriWebview<R: Runtime>(pub AppHandle<R>);

impl<R: Runtime> Webview for TauriWebview<R> {
    fn send(&self, request: Value) -> Result<(), String> {
        self.0.emit_to("main", "mcp-request", request).map_err(|e| e.to_string())
    }
}

pub struct Frontend {
    webview: Box<dyn Webview>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    /// Set by `mcp_ready` once the page's handler is installed; cleared when a page starts loading.
    ready: AtomicBool,
    next: AtomicU64,
    deadline: Duration,
    grace: Duration,
}

#[derive(Deserialize)]
struct WireError {
    code: String,
    message: String,
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    #[serde(default)]
    value: Option<Value>,
    #[serde(default)]
    error: Option<WireError>,
}

impl Frontend {
    pub fn new(webview: Box<dyn Webview>) -> Self {
        Frontend { webview, pending: Mutex::default(), ready: AtomicBool::new(false), next: AtomicU64::new(1), deadline: DEADLINE, grace: GRACE }
    }

    #[cfg(test)]
    fn with_times(mut self, deadline: Duration, grace: Duration) -> Self {
        self.deadline = deadline;
        self.grace = grace;
        self
    }

    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }

    /// Run `op` in the webview; at most deadline + grace.
    pub async fn request(&self, op: Op, args: Value) -> Result<Value, ToolError> {
        if !self.ready.load(Ordering::SeqCst) {
            return Err(ToolError::new(ErrorCode::Busy, "Shrike is starting; retry in a moment"));
        }
        let req_id = self.next.fetch_add(1, Ordering::SeqCst);
        let deadline_ms = now_ms() + self.deadline.as_millis() as u64;
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(req_id, tx);
        // `args` moved in, not copied as `json!` would (open_file carries the whole file).
        let mut request = serde_json::Map::new();
        request.insert("reqId".into(), req_id.into());
        request.insert("op".into(), op.as_str().into());
        request.insert("args".into(), args);
        request.insert("deadlineMs".into(), deadline_ms.into());
        let request = Value::Object(request);
        if let Err(e) = self.webview.send(request) {
            lock(&self.pending).remove(&req_id);
            return Err(ToolError::internal(format!("could not reach the editor: {e}")));
        }
        let reply = tokio::time::timeout(self.deadline + self.grace, rx).await;
        lock(&self.pending).remove(&req_id);
        match reply {
            Ok(Ok(value)) => parse_reply(value),
            // Timed out, or the page went away (reload) and its waiter was dropped.
            _ => Err(match op {
                Op::GetDocument => ToolError::new(ErrorCode::Busy, "Shrike didn't answer in time; retry"),
                Op::EditDocument | Op::OpenFile => ToolError::new(
                    ErrorCode::OutcomeUnknown,
                    "Shrike didn't answer in time. Call get_document to see whether the change was applied.",
                ),
            }),
        }
    }

    /// The webview's answer to `req_id` (late or unknown ids are dropped).
    pub fn reply(&self, req_id: u64, reply: Value) {
        if let Some(tx) = lock(&self.pending).remove(&req_id) {
            let _ = tx.send(reply);
        }
    }
}

fn parse_reply(v: Value) -> Result<Value, ToolError> {
    let r: Reply = serde_json::from_value(v).map_err(|e| ToolError::internal(format!("bad reply from the editor: {e}")))?;
    match (r.ok, r.value, r.error) {
        (true, Some(v), _) => Ok(v),
        (false, _, Some(e)) => {
            let code = serde_json::from_value::<ErrorCode>(Value::String(e.code.clone())).unwrap_or(ErrorCode::Internal);
            // Codes only Rust may produce never come from the webview.
            let code = match code {
                ErrorCode::NotRunning | ErrorCode::ProtocolMismatch | ErrorCode::NotApproved | ErrorCode::UserCancelled | ErrorCode::OutcomeUnknown => ErrorCode::Internal,
                c => c,
            };
            Err(ToolError::new(code, e.message))
        }
        _ => Err(ToolError::internal("malformed reply from the editor")),
    }
}

/// The webview's reply to an "mcp-request".
#[tauri::command]
pub fn mcp_reply(state: tauri::State<'_, Arc<Frontend>>, req_id: u64, reply: Value) {
    state.reply(req_id, reply);
}

/// Called by main.ts only after `installMcp` resolved (not `mark_ready`, which runs even when boot
/// failed): from now on requests reach a handler.
#[tauri::command]
pub fn mcp_ready(state: tauri::State<'_, Arc<Frontend>>) {
    state.set_ready(true);
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default, Clone)]
    struct Fake(Arc<Mutex<Vec<Value>>>);

    impl Webview for Fake {
        fn send(&self, request: Value) -> Result<(), String> {
            lock(&self.0).push(request);
            Ok(())
        }
    }

    fn frontend(fake: &Fake) -> Arc<Frontend> {
        let f = Frontend::new(Box::new(fake.clone())).with_times(Duration::from_millis(100), Duration::from_millis(50));
        f.set_ready(true);
        Arc::new(f)
    }

    #[tokio::test]
    async fn not_ready_is_busy_and_nothing_is_sent() {
        let fake = Fake::default();
        let f = Frontend::new(Box::new(fake.clone()));
        let e = f.request(Op::EditDocument, json!({})).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Busy);
        assert!(lock(&fake.0).is_empty());
    }

    #[tokio::test]
    async fn request_carries_op_args_and_a_deadline_and_gets_its_reply() {
        let fake = Fake::default();
        let f = frontend(&fake);
        let f2 = f.clone();
        let call = tokio::spawn(async move { f2.request(Op::GetDocument, json!({"from": 3})).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        let sent = lock(&fake.0)[0].clone();
        assert_eq!(sent["op"], "get_document");
        assert_eq!(sent["args"], json!({"from": 3}));
        let deadline = sent["deadlineMs"].as_u64().unwrap();
        assert!(deadline > now_ms() && deadline <= now_ms() + 100);
        f.reply(999, json!({"ok": true, "value": 1})); // unknown id: dropped
        f.reply(sent["reqId"].as_u64().unwrap(), json!({"ok": true, "value": {"x": 1}}));
        assert_eq!(call.await.unwrap().unwrap(), json!({"x": 1}));
    }

    #[tokio::test]
    async fn webview_errors_pass_through_and_rust_only_codes_are_refused() {
        let fake = Fake::default();
        let f = frontend(&fake);
        for (code, want) in [("stale_revision", ErrorCode::StaleRevision), ("wrong_document", ErrorCode::WrongDocument), ("closing", ErrorCode::Closing), ("dirty", ErrorCode::Dirty), ("not_approved", ErrorCode::Internal), ("bogus", ErrorCode::Internal)] {
            let f2 = f.clone();
            let call = tokio::spawn(async move { f2.request(Op::EditDocument, json!({})).await });
            tokio::time::sleep(Duration::from_millis(5)).await;
            let id = lock(&fake.0).last().unwrap()["reqId"].as_u64().unwrap();
            f.reply(id, json!({"ok": false, "error": {"code": code, "message": "m", "retryable": true}}));
            let e = call.await.unwrap().unwrap_err();
            assert_eq!(e.code, want, "{code}");
            assert_eq!(e.retryable, want.retryable(), "retryable comes from the table, not the webview");
        }
    }

    #[tokio::test]
    async fn no_reply_by_deadline_plus_grace() {
        let fake = Fake::default();
        let f = frontend(&fake);
        let start = tokio::time::Instant::now();
        assert_eq!(f.request(Op::GetDocument, json!({})).await.unwrap_err().code, ErrorCode::Busy);
        assert!(start.elapsed() >= Duration::from_millis(150));
        let e = f.request(Op::EditDocument, json!({})).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::OutcomeUnknown);
        assert!(e.message.contains("get_document"));
        assert!(!e.retryable);
        assert_eq!(f.request(Op::OpenFile, json!({})).await.unwrap_err().code, ErrorCode::OutcomeUnknown);
        assert!(lock(&f.pending).is_empty(), "waiters cleaned up");
        // A late reply after the timeout is dropped.
        f.reply(1, json!({"ok": true, "value": 1}));
    }
}
