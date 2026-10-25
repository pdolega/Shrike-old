//! The whole MCP path without a GUI: the real `shrike --mcp` binary (as a client spawns it) →
//! Unix socket → the app's endpoint, consent and open_file policy → a fake webview. HOME is a
//! short temp dir, so the socket lives under it and nothing touches the user's app data.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use shrike_lib::mcp::app::AppHandler;
use shrike_lib::mcp::consent::{shown_exe, AnswerFn, Consent, Dismiss, Presenter, SheetSpec, SystemClock};
use shrike_lib::mcp::endpoint;
use shrike_lib::mcp::frontend::{Frontend, Webview};
use shrike_lib::mcp::identity::{SelfInfo, Signer};
use shrike_lib::mcp::open::GrantTable;

#[derive(Default)]
struct Grants(Mutex<Vec<PathBuf>>);

impl Grants {
    fn is(&self, p: &Path) -> bool {
        self.0.lock().unwrap().iter().any(|g| g == p)
    }
}

impl GrantTable for Grants {
    fn is_granted(&self, canonical: &Path) -> bool {
        self.is(canonical)
    }
    fn grant_mcp(&self, canonical: &Path) {
        self.0.lock().unwrap().push(canonical.to_path_buf());
    }
}

/// Answers every sheet with `answer`; records them.
struct Sheets {
    answer: Mutex<bool>,
    shown: Mutex<Vec<SheetSpec>>,
}

/// (A newtype: the trait and `Arc` are both foreign here.)
struct SheetsRef(Arc<Sheets>);

impl Presenter for SheetsRef {
    fn show(&self, sheet: SheetSpec, answer: AnswerFn) -> Dismiss {
        self.0.shown.lock().unwrap().push(sheet);
        answer(*self.0.answer.lock().unwrap());
        Box::new(|| {})
    }
}

/// Replies to each request like the editor would, after recording it.
#[derive(Default)]
struct FakeWebview {
    frontend: OnceLock<Arc<Frontend>>,
    seen: Mutex<Vec<Value>>,
}

struct WebviewRef(Arc<FakeWebview>);

impl Webview for WebviewRef {
    fn send(&self, req: Value) -> Result<(), String> {
        self.0.seen.lock().unwrap().push(req.clone());
        let me = self.0.clone();
        std::thread::spawn(move || {
            let value = match req["op"].as_str().unwrap() {
                "get_document" => json!({"documentId": "d", "revision": 1, "path": null, "dirty": false, "length": 2, "from": 0, "to": 2,
                    "hasMore": false, "text": "hi", "selection": {"rangeCount": 1, "ranges": [{"anchor": 0, "head": 0}], "mainText": "", "mainTextTruncated": false}}),
                "edit_document" => json!({"ok": false}),
                _ => json!({"documentId": "e", "revision": 0, "path": req["args"]["path"], "length": 4, "alreadyOpen": false}),
            };
            let reply = if req["op"] == "edit_document" {
                json!({"ok": false, "error": {"code": "stale_revision", "message": "current revision is 2", "retryable": true}})
            } else {
                json!({"ok": true, "value": value})
            };
            me.frontend.get().unwrap().reply(req["reqId"].as_u64().unwrap(), reply);
        });
        Ok(())
    }
}

struct Shim {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next: u64,
}

impl Shim {
    fn spawn(home: &Path, name: &str) -> Shim {
        let mut child = Command::new(env!("CARGO_BIN_EXE_shrike"))
            .arg("--mcp")
            .env("HOME", home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut s = Shim { child, stdin, stdout, next: 1 };
        s.request("initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": name, "version": "1.0"}}));
        writeln!(s.stdin, "{}", json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).unwrap();
        s
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        writeln!(self.stdin, "{}", json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).unwrap();
        loop {
            let mut line = String::new();
            assert!(self.stdout.read_line(&mut line).unwrap() > 0, "shim closed stdout");
            let v: Value = serde_json::from_str(&line).unwrap();
            if v["id"] == id {
                return v;
            }
        }
    }

    fn call(&mut self, tool: &str, args: Value) -> Value {
        self.request("tools/call", json!({"name": tool, "arguments": args}))["result"].clone()
    }
}

impl Drop for Shim {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn text(result: &Value) -> String {
    result["content"][0]["text"].as_str().unwrap().to_owned()
}

struct App {
    sheets: Arc<Sheets>,
    webview: Arc<FakeWebview>,
    frontend: Arc<Frontend>,
    grants: Arc<Grants>,
    _endpoint: endpoint::Endpoint,
}

fn start_app(rt: &tokio::runtime::Runtime, home: &Path) -> App {
    let base: PathBuf = home.join("Library/Application Support/dev.shrike.app");
    let dir = endpoint::prepare_dir(&base).unwrap();
    let (ep, listener) = endpoint::bind(&dir).unwrap();
    let sheets = Arc::new(Sheets { answer: Mutex::new(true), shown: Mutex::default() });
    let webview = Arc::new(FakeWebview::default());
    let frontend = Arc::new(Frontend::new(Box::new(WebviewRef(webview.clone()))));
    webview.frontend.set(frontend.clone()).ok().unwrap();
    let grants = Arc::new(Grants::default());
    let consent = Consent::new(Arc::new(SheetsRef(sheets.clone())), Arc::new(SystemClock));
    let own = SelfInfo { signer: Signer::Unsigned, exe_name: "shrike".into() };
    let handler = Arc::new(AppHandler::new(consent, grants.clone(), frontend.clone(), own));
    let _guard = rt.enter();
    endpoint::spawn(listener, handler);
    App { sheets, webview, frontend, grants, _endpoint: ep }
}

#[test]
fn shim_to_app_to_webview() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let home = tempfile::Builder::new().prefix("shr").tempdir_in("/tmp").unwrap();
    let home = std::fs::canonicalize(home.path()).unwrap();
    let app = start_app(&rt, &home);

    // Starting: the page hasn't called mcp_ready yet → busy (after approval).
    let mut a = Shim::spawn(&home, "e2e");
    let r = a.call("get_document", json!({}));
    assert_eq!(r["isError"], true);
    assert!(text(&r).starts_with("busy: Shrike is starting"), "{r}");
    app.frontend.set_ready(true);

    // Approved once (the sheet names this test process as the client, the claim quoted).
    let r = a.call("get_document", json!({}));
    assert_eq!(r["structuredContent"]["text"], "hi", "{r}");
    let sheets = app.sheets.shown.lock().unwrap().clone();
    assert_eq!(sheets.len(), 1);
    let me = std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
    // The sheet middle-truncates long paths (a long worktree path), so compare the shown form.
    assert!(sheets[0].informative.contains(&format!("{} calls itself “e2e 1.0”", shown_exe(&me))), "{}", sheets[0].informative);
    assert!(sheets[0].informative.contains("ad-hoc signed — identity not verified") || sheets[0].informative.contains("unsigned — identity not verified"));

    // Webview errors come back as tool errors.
    let r = a.call("edit_document", json!({"documentId": "d", "revision": 1, "edits": [{"oldText": "h", "newText": "H"}]}));
    assert_eq!(text(&r), "stale_revision: current revision is 2");

    // open_file: path sheet, grant, then the webview gets the canonical path and the text.
    let docs = home.join("docs");
    std::fs::create_dir(&docs).unwrap();
    std::fs::write(docs.join("a.md"), "body").unwrap();
    std::os::unix::fs::symlink(docs.join("a.md"), docs.join("link.md")).unwrap();
    let r = a.call("open_file", json!({"path": docs.join("link.md")}));
    assert_eq!(r["structuredContent"]["path"], docs.join("a.md").to_str().unwrap(), "{r}");
    assert_eq!(app.sheets.shown.lock().unwrap().len(), 2);
    assert!(app.grants.is(&docs.join("a.md")));
    let sent = app.webview.seen.lock().unwrap().last().unwrap().clone();
    assert_eq!((sent["op"].as_str(), sent["args"]["text"].as_str()), (Some("open_file"), Some("body")));
    assert!(sent["deadlineMs"].as_u64().unwrap() > 0);
    assert_eq!(app.sheets.shown.lock().unwrap().len(), 2, "approved connections aren't asked again");
    let r = a.call("open_file", json!({"path": "relative.md"}));
    assert!(text(&r).starts_with("invalid_arguments: "), "{r}");

    // A second session: asked again; Deny → not_approved with the retry times; the webview is never reached.
    *app.sheets.answer.lock().unwrap() = false;
    let mut b = Shim::spawn(&home, "other");
    let seen = app.webview.seen.lock().unwrap().len();
    let r = b.call("get_document", json!({}));
    assert!(text(&r).starts_with("not_approved: Denied in Shrike. This session will be asked again after "), "{r}");
    assert_eq!(app.sheets.shown.lock().unwrap().len(), 3);
    let r = b.call("get_document", json!({}));
    assert!(text(&r).starts_with("not_approved: "), "{r}");
    assert_eq!(app.sheets.shown.lock().unwrap().len(), 3, "no sheet during the backoff");
    assert_eq!(app.webview.seen.lock().unwrap().len(), seen);
    // The app goes away: not_running, the shim stays up.
    drop(app);
    drop(rt);
    std::thread::sleep(Duration::from_millis(100));
    let r = a.call("get_document", json!({}));
    assert!(text(&r).starts_with("not_running: "), "{r}");
}
