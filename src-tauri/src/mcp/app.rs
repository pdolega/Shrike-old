//! The app's MCP service: per-call admission (client approval, `open_file` policy) and the FIFO
//! job (the webview request), plus startup in the Tauri app.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};
use tokio_util::sync::CancellationToken;

use super::lock;
use super::consent::{Consent, SystemClock};
use super::endpoint::{self, Admitted, ConnId, ConnState, Handler, Op};
use super::frontend::Frontend;
use super::identity::{identify, ClientIdentity, SelfInfo};
use super::open::{admit_open, GrantTable};
use super::types::{parse, OpenFileArgs, ToolError};

pub struct AppHandler {
    consent: Consent,
    grants: Arc<dyn GrantTable>,
    frontend: Arc<Frontend>,
    own: Arc<SelfInfo>,
    /// Kernel-derived identity per connection, computed on its first call.
    identities: Mutex<HashMap<ConnId, ClientIdentity>>,
    /// Connections already gone: a lookup finishing after its disconnect must not re-cache.
    /// (Locked before `identities`.)
    closed: Mutex<HashSet<ConnId>>,
}

impl AppHandler {
    pub fn new(consent: Consent, grants: Arc<dyn GrantTable>, frontend: Arc<Frontend>, own: SelfInfo) -> Self {
        AppHandler { consent, grants, frontend, own: Arc::new(own), identities: Mutex::default(), closed: Mutex::default() }
    }

    async fn identity(&self, conn: &ConnState) -> ClientIdentity {
        if let Some(id) = lock(&self.identities).get(&conn.id) {
            return id.clone();
        }
        let (pid, own) = (conn.peer.pid, self.own.clone());
        // Kernel and Security.framework lookups: off the async workers.
        let found = tokio::task::spawn_blocking(move || pid.and_then(|p| identify(p, &own))).await.ok().flatten();
        let id = found.unwrap_or_else(ClientIdentity::unknown);
        let closed = lock(&self.closed);
        if !closed.contains(&conn.id) {
            lock(&self.identities).insert(conn.id, id.clone());
        }
        id
    }
}

#[async_trait]
impl Handler for AppHandler {
    async fn admit(&self, conn: &ConnState, op: Op, args: Value, token: CancellationToken) -> Result<Admitted, ToolError> {
        let who = self.identity(conn).await;
        self.consent.ensure_approved(conn.id, &who, &conn.client, token.clone()).await?;
        match op {
            Op::OpenFile => {
                let a: OpenFileArgs = parse(args)?;
                admit_open(conn.id, &who, &a.path, &self.consent, self.grants.clone(), token).await
            }
            Op::GetDocument | Op::EditDocument => Ok(Admitted { op, args }),
        }
    }

    async fn run(&self, job: Admitted) -> Result<Value, ToolError> {
        self.frontend.request(job.op, job.args).await
    }

    fn disconnected(&self, conn: ConnId) {
        self.consent.disconnected(conn);
        let mut closed = lock(&self.closed);
        closed.insert(conn);
        lock(&self.identities).remove(&conn);
    }
}

/// The app's #6 grant table (Tauri managed state).
struct AppGrants<R: Runtime>(AppHandle<R>);

impl<R: Runtime> GrantTable for AppGrants<R> {
    fn is_granted(&self, canonical: &Path) -> bool {
        self.0.state::<crate::grants::Grants>().is_granted(canonical)
    }
    fn grant_mcp(&self, canonical: &Path) {
        self.0.state::<crate::grants::Grants>().grant_mcp(canonical)
    }
}

/// Bind the socket (synchronously, before the event loop runs any webview command) and serve MCP
/// on the async runtime. Any failure: logged, MCP disabled, the app runs normally.
pub fn start<R: Runtime>(app: &AppHandle<R>, frontend: Arc<Frontend>) -> Option<endpoint::Endpoint> {
    let base = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("shrike: MCP disabled: no app data dir: {e}");
            return None;
        }
    };
    let bound = endpoint::prepare_dir(&base).and_then(|dir| endpoint::bind(&dir));
    let (ep, listener) = match bound {
        Ok(b) => b,
        Err(e) => {
            eprintln!("shrike: MCP disabled: {e}");
            return None;
        }
    };
    let consent = Consent::new(Arc::new(super::sheet::SheetPresenter::new(app.clone())), Arc::new(SystemClock));
    let grants = Arc::new(AppGrants(app.clone()));
    tauri::async_runtime::spawn(async move {
        // Our own code-signing check can take a while: off the main thread, not in the launch
        // path. Connections wait in the listen backlog meanwhile.
        let own = tokio::task::spawn_blocking(SelfInfo::current)
            .await
            .unwrap_or(SelfInfo { signer: super::identity::Signer::Unsigned, exe_name: String::new() });
        endpoint::spawn(listener, Arc::new(AppHandler::new(consent, grants, frontend, own)));
    });
    Some(ep)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use crate::mcp::consent::tests::FakePresenter;
    use crate::mcp::endpoint::Peer;
    use crate::mcp::frontend::Webview;
    use crate::mcp::identity::Signer;

    struct NoWebview;
    impl Webview for NoWebview {
        fn send(&self, _: Value) -> Result<(), String> {
            Ok(())
        }
    }

    fn handler() -> Arc<AppHandler> {
        let consent = Consent::new(Arc::new(Arc::new(FakePresenter::default())), Arc::new(SystemClock));
        let frontend = Arc::new(Frontend::new(Box::new(NoWebview)));
        Arc::new(AppHandler::new(consent, Arc::new(crate::grants::Grants::default()), frontend, SelfInfo { signer: Signer::Unsigned, exe_name: "shrike".into() }))
    }

    fn conn(id: ConnId) -> ConnState {
        // SAFETY: no preconditions.
        ConnState { id, peer: Peer { uid: unsafe { libc::geteuid() }, pid: Some(std::process::id() as i32) }, client: Default::default() }
    }

    /// Codex round 2 (R2-06): disconnect while the first identity lookup waits for the blocking
    /// pool; the late result must not be cached.
    #[test]
    fn disconnect_during_identity_lookup_leaves_no_cache_entry() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(1).build().unwrap();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let blocker = rt.spawn_blocking(move || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        entered_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        rt.block_on(async {
            let h = handler();
            let hh = h.clone();
            let pending = tokio::spawn(async move { hh.identity(&conn(123)).await });
            tokio::task::yield_now().await;
            h.disconnected(123);
            release_tx.send(()).unwrap();
            pending.await.unwrap();
            blocker.await.unwrap();
            assert!(!lock(&h.identities).contains_key(&123), "disconnected connection reinserted into identity cache");
        });
    }

    /// Live connections cache their identity; disconnect removes it.
    #[tokio::test]
    async fn identity_is_cached_while_connected_and_dropped_on_disconnect() {
        let h = handler();
        h.identity(&conn(5)).await;
        assert!(lock(&h.identities).contains_key(&5));
        h.disconnected(5);
        assert!(!lock(&h.identities).contains_key(&5));
    }
}
