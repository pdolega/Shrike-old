//! The request registry: each in-flight request has a cancel token under the webview's request id;
//! cancelling it (or the timeout) drops the provider future, which aborts the HTTP request. A cancel
//! that arrives before its request registers (`ai_cancel` is handled inline, `ai_request`'s future
//! runs later) leaves a tombstone, so the request ends `cancelled` without reading the key or
//! calling the provider. A page reload can't name the ids its old page sent, so requests also carry
//! the page epoch the page was given (`page()`); `cancel_all` moves it, and a request from an
//! earlier page ends `cancelled` the same way, registered or not yet.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::keystore::KeyStore;
use super::provider::Provider;
use super::types::{AiError, AiReply, ApiKey, Completion, CompletionRequest, ErrorCode, DEFAULT_MODEL};
use crate::sync::lock;

pub const TIMEOUT: Duration = Duration::from_secs(300);
pub const MAX_IN_FLIGHT: usize = 8;
const MAX_ID_LEN: usize = 128;
/// Cancels of ids not (or no longer) in flight; oldest forgotten first. The client cancels at most
/// its own requests, so this only has to cover the few in the IPC queue at once.
pub const MAX_TOMBSTONES: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub model: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { model: DEFAULT_MODEL.into() }
    }
}

pub struct Ai {
    keys: Arc<dyn KeyStore>,
    provider: Arc<dyn Provider>,
    settings: Mutex<Settings>,
    registry: Mutex<Registry>,
    next: AtomicU64,
    timeout: Duration,
}

struct Registry {
    in_flight: HashMap<String, (u64, CancellationToken)>,
    tombstones: VecDeque<String>,
    /// The current page's epoch; bumped when a page starts loading.
    page: u64,
}

impl Default for Registry {
    fn default() -> Self {
        Registry { in_flight: HashMap::new(), tombstones: VecDeque::new(), page: 1 }
    }
}

/// Removes the request's entry however its future ends (reply, cancel, or dropped by the IPC layer).
struct Registered<'a> {
    ai: &'a Ai,
    id: String,
    seq: u64,
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        let mut reg = lock(&self.ai.registry);
        // Only our own entry: a cancelled id may already belong to a new request.
        if reg.in_flight.get(&self.id).is_some_and(|(seq, _)| *seq == self.seq) {
            reg.in_flight.remove(&self.id);
        }
    }
}

impl Ai {
    pub fn new(keys: Arc<dyn KeyStore>, provider: Arc<dyn Provider>, settings: Settings) -> Self {
        Ai { keys, provider, settings: Mutex::new(settings), registry: Mutex::default(), next: AtomicU64::new(1), timeout: TIMEOUT }
    }

    #[cfg(test)]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn settings(&self) -> Settings {
        lock(&self.settings).clone()
    }

    pub fn set_model(&self, model: &str) {
        lock(&self.settings).model = model.to_owned();
    }

    /// The epoch to send with this page's requests (`ai_page`).
    pub fn page(&self) -> u64 {
        lock(&self.registry).page
    }

    /// Run one request; exactly one reply. `cancel(request_id)` ends it promptly with `cancelled`, as
    /// does a page load after `page` was handed out.
    pub async fn request(&self, request_id: String, document_id: String, revision: u64, page: u64, req: CompletionRequest) -> AiReply {
        let result = self.run(&request_id, page, &req).await;
        let (ok, value, error) = match result {
            Ok(v) => (true, Some(v), None),
            Err(e) => (false, None, Some(e)),
        };
        AiReply { request_id, document_id, revision, ok, value, error }
    }

    async fn run(&self, request_id: &str, page: u64, req: &CompletionRequest) -> Result<Completion, AiError> {
        if !valid_id(request_id) {
            return Err(AiError::new(ErrorCode::InvalidRequest, "bad request id"));
        }
        let token = CancellationToken::new();
        let seq = self.next.fetch_add(1, Ordering::SeqCst);
        {
            let mut reg = lock(&self.registry);
            if let Some(i) = reg.tombstones.iter().position(|t| t == request_id) {
                reg.tombstones.remove(i);
                return Err(AiError::new(ErrorCode::Cancelled, "cancelled"));
            }
            // Same lock as cancel_all's bump and drain: registered before it → drained; after → here.
            if page != reg.page {
                return Err(AiError::new(ErrorCode::Cancelled, "cancelled: the page that sent it has gone"));
            }
            req.validate()?;
            let map = &mut reg.in_flight;
            if map.contains_key(request_id) {
                return Err(AiError::new(ErrorCode::InvalidRequest, "a request with this id is already in flight"));
            }
            if map.len() >= MAX_IN_FLIGHT {
                return Err(AiError::new(ErrorCode::Busy, "too many AI requests in flight; retry when one finishes"));
            }
            map.insert(request_id.to_owned(), (seq, token.clone()));
        }
        let _registered = Registered { ai: self, id: request_id.to_owned(), seq };
        let work = async {
            let keys = self.keys.clone();
            let key = tokio::task::spawn_blocking(move || keys.get())
                .await
                .map_err(|e| AiError::new(ErrorCode::Internal, format!("key lookup failed: {e}")))??
                .ok_or_else(|| AiError::new(ErrorCode::NoKey, "No API key is set. Add one in Shrike › AI API Key…"))?;
            let model = self.settings().model;
            self.provider.complete(&key, &model, req).await.map_err(|e| e.scrubbed(&key))
        };
        tokio::select! {
            // Cancelling drops `work`: the HTTP request's connection is closed.
            _ = token.cancelled() => Err(AiError::new(ErrorCode::Cancelled, "cancelled")),
            r = tokio::time::timeout(self.timeout, work) => {
                r.unwrap_or_else(|_| Err(AiError::new(ErrorCode::Timeout, format!("no answer from the AI provider within {} s", self.timeout.as_secs()))))
            }
        }
    }

    /// Cancel `request_id`: true if it was in flight; otherwise it is remembered, so a request
    /// with that id arriving later ends `cancelled` at once.
    pub fn cancel(&self, request_id: &str) -> bool {
        let mut reg = lock(&self.registry);
        match reg.in_flight.remove(request_id) {
            Some((_, t)) => {
                t.cancel();
                true
            }
            None => {
                if !valid_id(request_id) || reg.tombstones.iter().any(|t| t == request_id) {
                    return false;
                }
                if reg.tombstones.len() >= MAX_TOMBSTONES {
                    reg.tombstones.pop_front();
                }
                reg.tombstones.push_back(request_id.to_owned());
                false
            }
        }
    }

    /// The page went away (reload): nobody is waiting for these, nor for any request it sent that
    /// hasn't registered yet.
    pub fn cancel_all(&self) {
        let mut reg = lock(&self.registry);
        reg.page += 1;
        for (_, (_, t)) in reg.in_flight.drain() {
            t.cancel();
        }
    }

    #[cfg(test)]
    pub fn in_flight(&self) -> usize {
        lock(&self.registry).in_flight.len()
    }

    #[cfg(test)]
    pub fn tombstones(&self) -> usize {
        lock(&self.registry).tombstones.len()
    }

    pub async fn has_key(&self) -> Result<bool, AiError> {
        let keys = self.keys.clone();
        blocking(move || keys.get().map(|k| k.is_some())).await
    }

    pub async fn set_key(&self, raw: &str) -> Result<(), AiError> {
        let key = ApiKey::parse(raw)?;
        let keys = self.keys.clone();
        blocking(move || keys.set(&key)).await
    }

    pub async fn clear_key(&self) -> Result<(), AiError> {
        let keys = self.keys.clone();
        blocking(move || keys.clear()).await
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_LEN
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, AiError> + Send + 'static) -> Result<T, AiError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| AiError::new(ErrorCode::Internal, format!("Keychain call failed: {e}")))?
}
