pub mod ai;
mod fdcheck;
mod files;
pub mod mcp;
mod grants;
mod images;
mod menu;
mod prompt;
mod recovery;
mod sidecar;
mod sync;
mod terminate;
mod umask;

use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::ipc::Invoke;
use tauri::{Emitter, Manager, RunEvent, Runtime};

use grants::Grants;
use terminate::{NativeHandle, TerminateGuard};

/// File passed on the command line or via Finder before the frontend was ready.
struct InitialFile(Mutex<Option<String>>);
struct Started(Instant);

#[tauri::command]
fn take_initial_file(state: tauri::State<InitialFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// The frontend approved quitting (after deleting the open document's snapshot). The store closes
/// first (`Store::close`: the page's own snapshot goes, orphans are kept). A waiting
/// Dock/logout/AppleScript terminate request gets its YES reply (AppKit then terminates);
/// otherwise exit.
#[tauri::command]
fn quit_app(guard: tauri::State<TerminateGuard>, native: tauri::State<NativeHandle>, store: tauri::State<recovery::Store>) {
    store.close();
    guard.approve(&*native.0);
}

/// The frontend's quit guard was cancelled or failed: terminate request `request`, if still
/// waiting, gets NO.
#[tauri::command]
fn quit_cancelled(guard: tauri::State<TerminateGuard>, native: tauri::State<NativeHandle>, request: Option<u64>) {
    guard.cancel(request, &*native.0);
}

/// The frontend's `quit-request` listener is installed: terminate requests may wait for it.
#[tauri::command]
fn quit_guard_ready(guard: tauri::State<TerminateGuard>) {
    guard.set_ready();
}

/// Answers `applicationShouldTerminate:` (Dock → Quit, logout, AppleScript quit): the guard
/// decides, deferring only while the window is open.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn should_terminate<R: Runtime>(app: &tauri::AppHandle<R>) -> terminate::Decision {
    let has_window = !app.webview_windows().is_empty();
    app.state::<TerminateGuard>().should_terminate(has_window, &*app.state::<NativeHandle>().0)
}

/// The page-load hook (registered in [`run`]). A page starting to load — at launch, or wry's
/// reload after a webview content-process crash: its quit listener and unsaved state are gone
/// (#7), and its recovery snapshot is orphaned so the new page is offered it (#11).
fn page_load<R: Runtime, M: Manager<R>>(m: &M, event: tauri::webview::PageLoadEvent) {
    if event != tauri::webview::PageLoadEvent::Started {
        return;
    }
    if let Some(native) = m.try_state::<NativeHandle>() {
        m.state::<TerminateGuard>().page_unloaded(&*native.0);
    }
    if let Some(store) = m.try_state::<recovery::Store>() {
        store.page_loaded();
    }
    // The new page has no MCP handler until it calls mcp_ready (pending requests time out).
    if let Some(frontend) = m.try_state::<Arc<mcp::frontend::Frontend>>() {
        frontend.set_ready(false);
    }
    // Nobody is left waiting for in-flight AI requests: abort them.
    if let Some(ai) = m.try_state::<Arc<ai::service::Ai>>() {
        ai.cancel_all();
    }
}

/// Prints launch-to-editable time when SHRIKE_TIMING is set (one call at boot; never on keystrokes).
#[tauri::command]
fn mark_ready(state: tauri::State<Started>) {
    if std::env::var_os("SHRIKE_TIMING").is_some() {
        eprintln!("shrike: ready in {} ms", state.0.elapsed().as_millis());
    }
}

/// Defines the app's command table, [`handlers`], and (for tests) the names it registers, from
/// one list so they can't drift apart.
macro_rules! commands {
    ($($($seg:ident)::+),* $(,)?) => {
        /// The app's command table; also used by the IPC tests, so they exercise the real registration.
        pub(crate) fn handlers<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$($($seg)::+),*]
        }

        /// Path of each registered command, e.g. "files :: read_file".
        #[cfg(test)]
        const COMMAND_PATHS: &[&str] = &[$(stringify!($($seg)::+)),*];
    };
}

commands![
    files::read_file,
    files::write_file,
    files::pick_open_path,
    files::pick_save_path,
    prompt::ask_external_change,
    images::load_image,
    images::pick_image_folder,
    recovery::recovery_adopt,
    recovery::recovery_commit,
    recovery::recovery_discard,
    recovery::take_recovery,
    take_initial_file,
    quit_app,
    quit_cancelled,
    quit_guard_ready,
    mark_ready,
    mcp::frontend::mcp_reply,
    mcp::frontend::mcp_ready,
    ai::commands::ai_request,
    ai::commands::ai_cancel,
    ai::commands::ai_page,
    ai::commands::ai_key_status,
    ai::commands::ai_key_set,
    ai::commands::ai_key_clear,
];

/// The app's managed state (all but [`NativeHandle`], which needs the built app). Shared with a
/// test so a command's state lookup can't fail only in the real app.
fn manage_state<R: Runtime>(
    builder: tauri::Builder<R>,
    initial: Option<String>,
    grants: Grants,
    started: Instant,
) -> tauri::Builder<R> {
    builder
        .manage(InitialFile(Mutex::new(initial)))
        .manage(grants)
        .manage(prompt::Dialogs(Box::new(prompt::Sheet)))
        .manage(images::FolderPickers(Box::new(images::Panel)))
        .manage(TerminateGuard::default())
        .manage(Started(started))
}

pub fn run() {
    let started = Instant::now();
    // First: no other thread exists yet (see umask::UMASK).
    umask::init();
    let grants = Grants::default();
    let initial = std::env::args().skip(1).find(|a| !a.starts_with('-')).map(|a| grants.grant_launch(&a));
    let app = manage_state(tauri::Builder::default(), initial, grants, started)
        .plugin(tauri_plugin_dialog::init())
        .menu(menu::build)
        .on_page_load(|webview, payload| page_load(webview, payload.event()))
        .on_menu_event(|app, event| {
            let _ = app.emit("menu", event.id().as_ref());
        })
        .invoke_handler(handlers())
        .build(tauri::generate_context!())
        .expect("error while building Shrike");

    app.manage(NativeHandle(Box::new(terminate::AppNative::new(app.handle().clone()))));
    app.manage(recovery::Store::new(recovery::store_dir_for(app.handle())));
    // AI (#12): without it (HTTP client setup failed) the editor runs; AI commands then fail to find
    // their state, which the webview reports as `internal`.
    match ai::app_service() {
        Ok(service) => {
            app.manage(Arc::new(service));
        }
        Err(e) => eprintln!("shrike: AI disabled: {}", e.message),
    }
    let frontend = Arc::new(mcp::frontend::Frontend::new(Box::new(mcp::frontend::TauriWebview(app.handle().clone()))));
    app.manage(frontend.clone());
    // MCP endpoint (#9): bound here, before the event loop runs any webview command (the bind's
    // temporary umask can't affect a save); holds the single-instance lock while the app runs.
    if let Some(endpoint) = mcp::app::start(app.handle(), frontend) {
        app.manage(endpoint);
    }
    #[cfg(target_os = "macos")]
    {
        let handle = app.handle().clone();
        terminate::macos::install(move || should_terminate(&handle));
    }

    app.run(|app, event| match event {
        // Exit request with code None while the window is open: route through the frontend's
        // unsaved-changes guard, which calls quit_app when it's safe. (Dock → Quit, logout and
        // AppleScript quit don't reach here; they go through terminate::macos.)
        RunEvent::ExitRequested { code: None, api, .. }
            if !app.state::<TerminateGuard>().approved() && !app.webview_windows().is_empty() =>
        {
            api.prevent_exit();
            let _ = app.emit("menu", "quit");
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if let Some(path) = urls.iter().find_map(|u| u.to_file_path().ok()) {
                let p = app.state::<Grants>().grant_launch(&path.to_string_lossy());
                *app.state::<InitialFile>().0.lock().unwrap() = Some(p.clone());
                let _ = app.emit("open-path", p);
            }
        }
        _ => {}
    });
}

/// Runs an ignored test of this binary alone in its own process (`--exact --ignored`, one thread),
/// with one environment variable set: for state that is per process and set once (Tauri's global
/// runtime, the umask).
#[cfg(test)]
pub(crate) mod test_child {
    use std::process::{Child, Command, Stdio};

    pub fn spawn(test: &str, (key, value): (&str, &str)) -> Child {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--ignored", "--test-threads=1", "--nocapture"])
            .env(key, value)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    /// Waits for `child`; it must have run exactly its one test, passing.
    pub fn check(child: Child, what: &str) {
        let out = child.wait_with_output().unwrap();
        let log = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success() && log.contains("1 passed"), "{what}: {log}");
    }
}

/// Drives commands through Tauri's mock IPC with the real [`handlers`] table.
#[cfg(test)]
pub(crate) mod ipc_test {
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_context, noop_assets, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    /// Invoke `cmd` on an app built from `builder` (pre-loaded with whatever state the test needs).
    pub fn invoke(
        builder: tauri::Builder<MockRuntime>,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        let (app, got) = invoke_keeping(builder, cmd, body);
        // The test app is never dropped: end its run as an exit would, releasing the recovery lock.
        if let Some(store) = tauri::Manager::try_state::<crate::recovery::Store>(&app) {
            store.release_lock();
        }
        got
    }

    /// An IPC call of `cmd` from the main page, as the webview sends it.
    pub fn request(cmd: &str, body: serde_json::Value) -> InvokeRequest {
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        }
    }

    /// [`invoke`], handing back the still-running app to inspect afterwards.
    pub fn invoke_keeping(
        builder: tauri::Builder<MockRuntime>,
        cmd: &str,
        body: serde_json::Value,
    ) -> (tauri::App<MockRuntime>, Result<serde_json::Value, serde_json::Value>) {
        let app = builder.invoke_handler(crate::handlers()).build(mock_context(noop_assets())).unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let got = get_ipc_response(&webview, request(cmd, body)).map(|b| b.deserialize::<serde_json::Value>().unwrap());
        (app, got)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::mock_builder;
    use recovery::tests::snap;
    use terminate::tests::Fake;

    /// Command names the frontend invokes: every `invoke("name"` / `invoke<T>("name"` in src/*.ts.
    fn frontend_commands() -> Vec<String> {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src");
        let mut names = Vec::new();
        for entry in std::fs::read_dir(src).unwrap() {
            let path = entry.unwrap().path();
            let file = path.file_name().unwrap().to_string_lossy().into_owned();
            if !file.ends_with(".ts") || file.ends_with(".test.ts") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            for (i, _) in text.match_indices("invoke") {
                let mut rest = &text[i + "invoke".len()..];
                if let Some(generic) = rest.strip_prefix('<') {
                    rest = &generic[generic.find('>').map_or(0, |e| e + 1)..];
                }
                if let Some(call) = rest.strip_prefix("(\"") {
                    names.push(call[..call.find('"').unwrap()].to_owned());
                }
            }
        }
        names
    }

    fn registered() -> Vec<&'static str> {
        COMMAND_PATHS.iter().map(|p| p.rsplit("::").next().unwrap().trim()).collect()
    }

    #[test]
    fn every_command_the_frontend_invokes_is_registered() {
        let invoked = frontend_commands();
        let registered = registered();
        // Every registered command is used (also proves the scan finds them all).
        for name in &registered {
            assert!(invoked.iter().any(|n| n == name), "scan missed {name}: {invoked:?}");
        }
        for name in &invoked {
            assert!(registered.contains(&name.as_str()), "frontend invokes {name}, not in handlers(): {registered:?}");
        }
    }

    /// Routed through the real table, i.e. not "command … not found". pick_open_path would open a
    /// native panel, which can't run on the mock runtime; its name is covered by the test above,
    /// which reads the same list `handlers()` is built from. Quit commands: see below.
    #[test]
    fn commands_are_routed_through_handlers() {
        let app = || manage_state(mock_builder(), None, Grants::default(), Instant::now());
        // Missing arguments fail in argument parsing, after routing and before any I/O or panel.
        for cmd in ["read_file", "write_file", "pick_save_path", "ask_external_change", "recovery_commit", "recovery_discard", "recovery_adopt", "load_image"] {
            let err = ipc_test::invoke(app(), cmd, serde_json::json!({})).unwrap_err().to_string();
            assert!(err.contains("missing required key"), "{cmd}: {err}");
        }
        assert_eq!(ipc_test::invoke(app(), "take_initial_file", serde_json::json!({})).unwrap(), serde_json::Value::Null);
        assert_eq!(ipc_test::invoke(app(), "mark_ready", serde_json::json!({})).unwrap(), serde_json::Value::Null);
        let err = ipc_test::invoke(app(), "no_such_command", serde_json::json!({})).unwrap_err().to_string();
        assert!(err.contains("not found"), "{err}");
    }

    /// mcp_ready / mcp_reply through the real table, against the managed `Arc<Frontend>`.
    #[test]
    fn mcp_commands_reach_the_frontend() {
        struct Sent(std::sync::Mutex<Vec<serde_json::Value>>);
        impl mcp::frontend::Webview for Arc<Sent> {
            fn send(&self, request: serde_json::Value) -> Result<(), String> {
                self.0.lock().unwrap().push(request);
                Ok(())
            }
        }
        let sent = Arc::new(Sent(Mutex::default()));
        let frontend = Arc::new(mcp::frontend::Frontend::new(Box::new(sent.clone())));
        let app = || mock_builder().manage(frontend.clone());
        assert_eq!(ipc_test::invoke(app(), "mcp_ready", serde_json::json!({})).unwrap(), serde_json::Value::Null);
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let f = frontend.clone();
        let call = rt.spawn(async move { f.request(mcp::endpoint::Op::GetDocument, serde_json::json!({})).await });
        while sent.0.lock().unwrap().is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let req_id = sent.0.lock().unwrap()[0]["reqId"].clone();
        let reply = serde_json::json!({ "reqId": req_id, "reply": { "ok": true, "value": { "x": 1 } } });
        assert_eq!(ipc_test::invoke(app(), "mcp_reply", reply).unwrap(), serde_json::Value::Null);
        assert_eq!(rt.block_on(call).unwrap().unwrap(), serde_json::json!({ "x": 1 }));
        // A page starting to load drops readiness until the new page calls mcp_ready.
        let built = app().build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        page_load(&built, tauri::webview::PageLoadEvent::Started);
        let e = rt.block_on(frontend.request(mcp::endpoint::Op::GetDocument, serde_json::json!({}))).unwrap_err();
        assert_eq!(e.code, mcp::types::ErrorCode::Busy);
    }

    #[test]
    fn production_state_resolves_for_every_command() {
        let app = manage_state(mock_builder(), Some("/a.md".into()), Grants::default(), Instant::now())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        // The lookups the commands do (by type: a wrongly typed registration fails here).
        assert!(app.try_state::<prompt::Dialogs>().is_some());
        assert!(app.try_state::<images::FolderPickers>().is_some());
        assert!(app.try_state::<Grants>().is_some());
        assert!(app.try_state::<TerminateGuard>().is_some());
        assert!(app.try_state::<Started>().is_some());
        assert_eq!(app.state::<InitialFile>().0.lock().unwrap().as_deref(), Some("/a.md"));
    }

    #[test]
    fn recovery_store_lives_in_the_app_support_dir() {
        // Only the path: building the Store would take the lock in the real Application Support.
        let app = mock_builder().build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        assert_eq!(recovery::store_dir_for(app.handle()), Some(app.path().app_data_dir().unwrap().join("recovery")));
        // No dir: nothing is kept, nothing fails.
        let store = || mock_builder().manage(Grants::default()).manage(recovery::Store::new(None));
        let discard = ipc_test::invoke(store(), "recovery_discard", serde_json::json!({ "id": "x", "highWater": 0 }));
        assert_eq!(discard.unwrap(), serde_json::Value::Null);
        let snapshot = snap("x", 1, "");
        let commit = ipc_test::invoke(store(), "recovery_commit", serde_json::json!({ "snapshot": snapshot }));
        assert_eq!(commit.unwrap(), "unavailable");
    }

    /// App with the quit state, a fake native side, and (if `pending`) terminate request 1 waiting.
    fn quit_app_state(pending: bool) -> (tauri::Builder<tauri::test::MockRuntime>, Fake, TerminateGuard) {
        let fake = Fake::default();
        let guard = TerminateGuard::default();
        guard.set_ready();
        if pending {
            assert_eq!(guard.should_terminate(true, &fake), terminate::Decision::Later);
        }
        let builder = mock_builder()
            .manage(guard.clone())
            .manage(NativeHandle(Box::new(fake.clone())))
            .manage(recovery::Store::new(None));
        (builder, fake, guard)
    }

    #[test]
    fn quit_commands_answer_the_pending_terminate_request() {
        // Approved while a request waits: YES reply, no direct exit; later requests terminate now.
        let (b, fake, guard) = quit_app_state(true);
        ipc_test::invoke(b, "quit_app", serde_json::json!({})).unwrap();
        assert_eq!(fake.calls(), ["ask 1", "reply true"]);
        assert!(guard.approved(), "ExitRequested lets the exit through");
        assert_eq!(guard.should_terminate(true, &fake), terminate::Decision::Now);
        // Cancelled: NO reply.
        let (b, fake, _) = quit_app_state(true);
        ipc_test::invoke(b, "quit_cancelled", serde_json::json!({ "request": 1 })).unwrap();
        assert_eq!(fake.calls(), ["ask 1", "reply false"]);
        // ⌘Q / close button: nothing pending → exit directly.
        let (b, fake, _) = quit_app_state(false);
        ipc_test::invoke(b, "quit_app", serde_json::json!({})).unwrap();
        assert_eq!(fake.calls(), ["exit"]);
        let (b, fake, _) = quit_app_state(false);
        ipc_test::invoke(b, "quit_cancelled", serde_json::json!({})).unwrap();
        assert!(fake.calls().is_empty());
        // Readiness: before quit_guard_ready requests terminate now; after, they wait for the guard.
        let (b, fake, guard) = quit_app_state(false);
        guard.page_unloaded(&fake);
        assert_eq!(guard.should_terminate(true, &fake), terminate::Decision::Now);
        ipc_test::invoke(b, "quit_guard_ready", serde_json::json!({})).unwrap();
        assert_eq!(guard.should_terminate(true, &fake), terminate::Decision::Later);
    }

    #[test]
    fn quit_app_deletes_this_runs_snapshots_before_exiting() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("recovery");
        let fake = Fake::default();
        let b = mock_builder().manage(TerminateGuard::default()).manage(NativeHandle(Box::new(fake.clone())));
        let store = recovery::Store::new(Some(dir.clone()));
        let mut s = snap("planted-1", 1, "x");
        store.commit(s.clone()).unwrap();
        s.id = "open-doc".into();
        store.commit(s).unwrap(); // the page's id (the planted one was discarded by this commit)
        ipc_test::invoke(b.manage(store), "quit_app", serde_json::json!({})).unwrap();
        assert_eq!(fake.calls(), ["exit"]);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).filter(|n| n != ".lock").collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn page_start_orphans_the_snapshot_and_reopens_recovery() {
        let d = tempfile::tempdir().unwrap();
        let app = mock_builder()
            .manage(TerminateGuard::default())
            .manage(recovery::Store::new(Some(d.path().to_path_buf())))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let s = snap("crashed", 1, "x");
        let store = app.state::<recovery::Store>();
        store.commit(s).unwrap();
        assert!(store.offer().is_none());
        page_load(&app, tauri::webview::PageLoadEvent::Finished);
        assert!(store.offer().is_none(), "only a load that starts");
        page_load(&app, tauri::webview::PageLoadEvent::Started);
        assert_eq!(store.offer().unwrap().id, "crashed");
    }

    /// The mock runtime fires no page loads, so check the registration [`run`] makes by reading it.
    #[test]
    fn run_registers_the_page_load_hook() {
        let src = include_str!("lib.rs");
        let run = &src[src.find("pub fn run()").unwrap()..];
        let run = &run[..run.find("\n}\n").unwrap()];
        assert_eq!(run.matches(".on_page_load(|webview, payload| page_load(webview, payload.event()))").count(), 1);
    }

    #[test]
    fn terminate_hook_defers_with_a_window_and_terminates_now_without() {
        let app = mock_builder()
            .manage(TerminateGuard::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(NativeHandle(Box::new(terminate::AppNative::new(app.handle().clone()))));
        app.state::<TerminateGuard>().set_ready();
        let emitted = terminate::tests::record(&app, "quit-request");
        assert_eq!(should_terminate(app.handle()), terminate::Decision::Now, "no window");
        assert!(emitted.lock().unwrap().is_empty());
        tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        assert_eq!(should_terminate(app.handle()), terminate::Decision::Later, "window open");
        assert_eq!(*emitted.lock().unwrap(), ["1"]);
    }
}
