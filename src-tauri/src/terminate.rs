//! Save guard for quits that arrive as `-[NSApplication terminate:]`: Dock → Quit, logout and
//! AppleScript `quit`. tao 0.37 has no `applicationShouldTerminate:`, so [`macos::install`] adds it
//! to tao's app delegate. While the frontend's guard is listening it answers `NSTerminateLater`,
//! asks the guard (event `quit-request` with a request id), and the guard's outcome is sent back
//! with `replyToApplicationShouldTerminate:`: `quit_app` (approval covers whatever request is
//! waiting) or `quit_cancelled` with that id.
//!
//! Boundary: dedup of repeated requests happens in `applicationShouldTerminate:`. Those requests
//! arrive as kAEQuitApplication Apple events, for which AppKit consults the delegate again (checked
//! live: a second `osascript quit` while the prompt was open got NSTerminateCancel). A direct
//! in-process `[NSApp terminate:]` while a request is pending would terminate without asking, so
//! nothing in Shrike may send it: the Quit menu item is a custom item, not muda's predefined
//! Quit (the only `terminate:` sender in tao/tauri/wry/muda/rfd).

use std::ffi::CStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// What `applicationShouldTerminate:` answers.
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// `NSTerminateNow`
    Now,
    /// `NSTerminateCancel`
    Cancel,
    /// `NSTerminateLater`: the guard is running and will answer through [`TerminateGuard`].
    Later,
}

/// The side effects of quitting, behind a trait so the state machine and the commands are testable.
pub trait Native {
    /// Start the frontend's unsaved-changes guard for terminate request `request`.
    fn ask_guard(&self, request: u64);
    /// `replyToApplicationShouldTerminate:`
    fn reply(&self, approved: bool);
    /// Exit directly (a quit that no terminate request is waiting on: ⌘Q, close button).
    fn exit(&self);
}

/// The app's [`Native`], as managed state (a fake in tests).
pub struct NativeHandle(pub Box<dyn Native + Send + Sync>);

#[derive(Default)]
struct State {
    /// The frontend's `quit-request` listener is installed.
    ready: bool,
    /// The guard approved quitting (`quit_app`): later requests terminate at once.
    approved: bool,
    /// Id of the request waiting for the guard's reply.
    pending: Option<u64>,
    last_id: u64,
}

/// Clones share the state.
#[derive(Clone, Default)]
pub struct TerminateGuard(Arc<Mutex<State>>);

impl TerminateGuard {
    /// `has_window`: there is a document to guard.
    pub fn should_terminate(&self, has_window: bool, native: &dyn Native) -> Decision {
        let mut s = self.0.lock().unwrap();
        // Before the frontend listens, nothing can be dirty yet (and nobody could answer).
        if s.approved || !has_window || !s.ready {
            return Decision::Now;
        }
        if s.pending.is_some() {
            // A request is already waiting for its prompt: drop this one so prompts don't stack.
            return Decision::Cancel;
        }
        s.last_id += 1;
        let id = s.last_id;
        s.pending = Some(id);
        drop(s);
        native.ask_guard(id);
        Decision::Later
    }

    /// `quit_app`: the guard approved, so the document needs nothing more. A waiting request gets
    /// YES whichever run approved (e.g. ⌘Q approved while a Dock quit arrived; AppKit then
    /// terminates — `app.exit` couldn't, as the pump holds the run loop until a reply). With none
    /// waiting (⌘Q, close button), exit directly. Later requests terminate at once.
    pub fn approve(&self, native: &dyn Native) {
        let mut s = self.0.lock().unwrap();
        s.approved = true;
        let pending = s.pending.take();
        drop(s);
        match pending {
            Some(_) => native.reply(true),
            None => native.exit(),
        }
    }

    /// `quit_cancelled`: the guard was cancelled or failed. Replies NO to `request` if it is the one
    /// waiting; a stale id (a newer request is waiting) is ignored.
    pub fn cancel(&self, request: Option<u64>, native: &dyn Native) {
        let mut s = self.0.lock().unwrap();
        if request.is_none() || s.pending != request {
            return;
        }
        s.pending = None;
        drop(s);
        native.reply(false);
    }

    /// `quit_guard_ready`: the frontend's listener is installed.
    pub fn set_ready(&self) {
        self.0.lock().unwrap().ready = true;
    }

    /// The page is (re)loading: its listener and its unsaved state are gone. A request it would
    /// have answered gets YES so quitting doesn't wedge.
    pub fn page_unloaded(&self, native: &dyn Native) {
        let mut s = self.0.lock().unwrap();
        s.ready = false;
        if s.pending.take().is_some() {
            drop(s);
            native.reply(true);
        }
    }

}

/// Set while AppKit waits for `replyToApplicationShouldTerminate:`; the pump runs until the reply.
pub struct ReplyLatch(AtomicBool);

impl ReplyLatch {
    pub const fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    pub fn arm(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn waiting(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    /// Releases the pump, then sends the reply.
    pub fn reply(&self, approved: bool, send: impl FnOnce(bool)) {
        self.0.store(false, Ordering::SeqCst);
        send(approved);
    }

    /// Runs `step` (one pass of the default run-loop mode) until [`ReplyLatch::reply`].
    pub fn pump(&self, mut step: impl FnMut()) {
        while self.waiting() {
            step();
        }
    }
}

/// Selectors [`macos::install`] adds to the app delegate.
pub const HOOK_SELECTORS: [&CStr; 2] = [c"applicationShouldTerminate:", c"shrikePumpUntilReplied:"];

/// Install only if the delegate has none of our selectors (a future tao may add
/// `applicationShouldTerminate:` itself; then its behaviour wins instead of a launch crash).
pub fn hooks_installable(responds: impl Fn(&CStr) -> bool) -> bool {
    !HOOK_SELECTORS.iter().any(|s| responds(s))
}

/// The production [`Native`]. `send_reply` delivers `replyToApplicationShouldTerminate:`
/// ([`AppNative::new`] uses `macos::reply`; tests record it).
pub struct AppNative<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    send_reply: fn(&tauri::AppHandle<R>, bool),
}

impl<R: tauri::Runtime> AppNative<R> {
    pub fn new(app: tauri::AppHandle<R>) -> Self {
        #[cfg(target_os = "macos")]
        let send_reply = macos::reply::<R>;
        #[cfg(not(target_os = "macos"))]
        let send_reply = |_: &tauri::AppHandle<R>, _: bool| {};
        Self { app, send_reply }
    }
}

impl<R: tauri::Runtime> Native for AppNative<R> {
    fn ask_guard(&self, request: u64) {
        use tauri::Emitter;
        let _ = self.app.emit("quit-request", request);
    }

    fn reply(&self, approved: bool) {
        (self.send_reply)(&self.app, approved);
    }

    fn exit(&self) {
        self.app.exit(0);
    }
}

#[cfg(target_os = "macos")]
pub mod macos {
    use super::{hooks_installable, Decision, ReplyLatch, HOOK_SELECTORS};
    use objc2::ffi::class_addMethod;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply, NSEventMask, NSModalPanelRunLoopMode};
    use objc2_foundation::{NSArray, NSDate, NSDefaultRunLoopMode};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Runtime};

    type Hook = Box<dyn Fn() -> Decision + Send + Sync>;
    static HOOK: OnceLock<Hook> = OnceLock::new();
    static LATCH: ReplyLatch = ReplyLatch::new();

    /// `replyToApplicationShouldTerminate:` on the main thread.
    pub fn reply<R: Runtime>(app: &AppHandle<R>, approved: bool) {
        fn now(mtm: MainThreadMarker, approved: bool) {
            LATCH.reply(approved, |a| NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(a));
        }
        match MainThreadMarker::new() {
            Some(mtm) => now(mtm, approved),
            None => {
                let _ = app.run_on_main_thread(move || now(MainThreadMarker::new().unwrap(), approved));
            }
        }
    }

    /// Adds `applicationShouldTerminate:` (answered by `decide`) to the app delegate tao installed.
    /// Call after the Tauri app is built (tao sets the delegate then) and before it runs.
    pub fn install(decide: impl Fn() -> Decision + Send + Sync + 'static) {
        let mtm = MainThreadMarker::new().expect("terminate hook must be installed on the main thread");
        let Some(delegate) = NSApplication::sharedApplication(mtm).delegate() else {
            eprintln!("shrike: no app delegate; Dock/logout quit save guard not installed");
            return;
        };
        let delegate: &AnyObject = (*delegate).as_ref();
        let class = delegate.class();
        if !hooks_installable(|name| class.responds_to(Sel::register(name))) {
            eprintln!("shrike: app delegate already implements applicationShouldTerminate:; save guard hook not installed");
            return;
        }
        if HOOK.set(Box::new(decide)).is_err() {
            return;
        }
        type ShouldTerminate = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply;
        type Pump = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);
        let class = class as *const _ as *mut _;
        unsafe {
            let should_terminate = std::mem::transmute::<ShouldTerminate, Imp>(should_terminate);
            let pump = std::mem::transmute::<Pump, Imp>(pump);
            // NSApplicationTerminateReply is an NSUInteger ("Q").
            class_addMethod(class, Sel::register(HOOK_SELECTORS[0]), should_terminate, c"Q@:@".as_ptr());
            class_addMethod(class, Sel::register(HOOK_SELECTORS[1]), pump, c"v@:@".as_ptr());
        }
    }

    unsafe extern "C-unwind" fn should_terminate(this: &AnyObject, _: Sel, _: *mut AnyObject) -> NSApplicationTerminateReply {
        match HOOK.get().map_or(Decision::Now, |decide| decide()) {
            Decision::Now => NSApplicationTerminateReply::TerminateNow,
            Decision::Cancel => NSApplicationTerminateReply::TerminateCancel,
            Decision::Later => {
                LATCH.arm();
                // After NSTerminateLater AppKit runs the run loop only in NSModalPanelRunLoopMode,
                // where tao (and with it the webview's IPC) never runs. Schedule `pump` in that mode.
                let modes = NSArray::from_slice(&[NSModalPanelRunLoopMode]);
                let _: () = msg_send![this, performSelector: sel!(shrikePumpUntilReplied:), withObject: std::ptr::null::<AnyObject>(), afterDelay: 0.0f64, inModes: &*modes];
                NSApplicationTerminateReply::TerminateLater
            }
        }
    }

    /// Runs the default run-loop mode (tao, the webview, the save sheet) until the guard replies.
    unsafe extern "C-unwind" fn pump(_: &AnyObject, _: Sel, _: *mut AnyObject) {
        let app = NSApplication::sharedApplication(MainThreadMarker::new().unwrap());
        LATCH.pump(|| {
            autoreleasepool(|_| {
                let until = NSDate::dateWithTimeIntervalSinceNow(0.1);
                if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(NSEventMask::Any, Some(&until), NSDefaultRunLoopMode, true) {
                    app.sendEvent(&event);
                }
            })
        });
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Records every native call; clones share the log.
    #[derive(Clone, Default)]
    pub struct Fake(pub Arc<Mutex<Vec<String>>>);

    impl Fake {
        pub fn calls(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }
    }

    impl Native for Fake {
        fn ask_guard(&self, request: u64) {
            self.0.lock().unwrap().push(format!("ask {request}"));
        }
        fn reply(&self, approved: bool) {
            self.0.lock().unwrap().push(format!("reply {approved}"));
        }
        fn exit(&self) {
            self.0.lock().unwrap().push("exit".into());
        }
    }

    fn ready() -> (TerminateGuard, Fake) {
        let g = TerminateGuard::default();
        g.set_ready();
        (g, Fake::default())
    }

    #[test]
    fn approved_windowless_or_not_listening_terminates_now_without_the_guard() {
        let (g, n) = ready();
        assert_eq!(g.should_terminate(false, &n), Decision::Now);
        let not_ready = TerminateGuard::default();
        assert_eq!(not_ready.should_terminate(true, &n), Decision::Now);
        assert!(n.calls().is_empty());
        g.approve(&n); // ⌘Q approved, nothing waiting → exit; a request racing the exit terminates
        assert_eq!(g.should_terminate(true, &n), Decision::Now);
        assert_eq!(n.calls(), ["exit"]);
    }

    #[test]
    fn listening_defers_to_the_guard_and_replies_its_outcome_once() {
        let (g, n) = ready();
        assert_eq!(g.should_terminate(true, &n), Decision::Later);
        assert_eq!(n.calls(), ["ask 1"], "no reply before the guard finishes");
        g.approve(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "approval replies YES and does not exit directly");
        g.cancel(Some(1), &n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "answered request: no second reply");

        let (g, n) = ready();
        g.should_terminate(true, &n);
        g.cancel(Some(1), &n);
        assert_eq!(n.calls(), ["ask 1", "reply false"]);
    }

    #[test]
    fn approval_with_nothing_waiting_exits_directly() {
        let (g, n) = ready();
        g.cancel(None, &n);
        assert!(n.calls().is_empty(), "cancel with nothing pending is a no-op");
        g.approve(&n); // ⌘Q / close button
        assert_eq!(n.calls(), ["exit"]);
    }

    #[test]
    fn approval_from_another_run_answers_the_waiting_request() {
        // ⌘Q approved (quit_app in flight) while a Dock quit arrived: it gets YES, no app.exit.
        let (g, n) = ready();
        g.should_terminate(true, &n);
        g.approve(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"]);
    }

    #[test]
    fn stale_or_missing_ids_do_not_answer_the_pending_request() {
        let (g, n) = ready();
        g.should_terminate(true, &n);
        g.cancel(Some(1), &n);
        assert_eq!(g.should_terminate(true, &n), Decision::Later); // request 2
        g.cancel(Some(1), &n); // late reply from the finished guard run
        g.cancel(None, &n); // a ⌘Q guard cancelled
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2"]);
        g.approve(&n);
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2", "reply true"]);
    }

    #[test]
    fn repeated_requests_while_pending_do_not_stack() {
        let (g, n) = ready();
        assert_eq!(g.should_terminate(true, &n), Decision::Later);
        assert_eq!(g.should_terminate(true, &n), Decision::Cancel);
        assert_eq!(g.should_terminate(true, &n), Decision::Cancel);
        assert_eq!(n.calls(), ["ask 1"]);
        g.cancel(Some(1), &n);
        // After Cancel, a new request prompts again.
        assert_eq!(g.should_terminate(true, &n), Decision::Later);
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2"]);
    }

    #[test]
    fn page_unload_while_pending_replies_yes_and_stops_deferring() {
        let (g, n) = ready();
        g.should_terminate(true, &n);
        g.page_unloaded(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"]);
        assert_eq!(g.should_terminate(true, &n), Decision::Now, "no listener until ready again");
        g.page_unloaded(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "nothing pending: no reply");
        g.set_ready();
        assert_eq!(g.should_terminate(true, &n), Decision::Later);
    }

    #[test]
    fn latch_reply_releases_the_pump_then_sends() {
        let latch = ReplyLatch::new();
        assert!(!latch.waiting());
        latch.arm();
        let mut steps = 0;
        let mut sent = Vec::new();
        latch.pump(|| {
            steps += 1;
            assert!(steps <= 3, "pump kept running after the reply");
            if steps == 3 {
                latch.reply(false, |a| sent.push(a));
            }
        });
        assert_eq!((steps, sent, latch.waiting()), (3, vec![false], false));
        latch.arm();
        latch.reply(true, |_| assert!(!latch.waiting(), "released before the reply is sent"));
    }

    #[test]
    fn hooks_install_only_on_a_delegate_without_them() {
        assert!(hooks_installable(|_| false));
        assert!(!hooks_installable(|s| s == c"applicationShouldTerminate:"));
        assert!(!hooks_installable(|s| s == c"shrikePumpUntilReplied:"));
    }

    static SENT: Mutex<Vec<bool>> = Mutex::new(Vec::new());

    #[test]
    fn app_native_forwards_the_reply_value_unchanged() {
        let app = tauri::test::mock_app();
        let native = AppNative { app: app.handle().clone(), send_reply: |_, a| SENT.lock().unwrap().push(a) };
        native.reply(false);
        native.reply(true);
        assert_eq!(*SENT.lock().unwrap(), [false, true]);
    }

    static CANCEL_SENT: Mutex<Vec<bool>> = Mutex::new(Vec::new());

    #[test]
    fn app_native_emits_the_pending_request_id_and_that_id_answers_it() {
        use tauri::Listener;
        let app = tauri::test::mock_app();
        let emitted = Arc::new(Mutex::new(Vec::new()));
        let seen = emitted.clone();
        app.listen("quit-request", move |e| seen.lock().unwrap().push(e.payload().to_owned()));
        let native = AppNative { app: app.handle().clone(), send_reply: |_, a| CANCEL_SENT.lock().unwrap().push(a) };
        let g = TerminateGuard::default();
        g.set_ready();
        for _ in 0..2 {
            assert_eq!(g.should_terminate(true, &native), Decision::Later);
            let id: u64 = emitted.lock().unwrap().last().expect("quit-request emitted").parse().unwrap();
            g.cancel(Some(id), &native); // what the frontend sends back after Cancel
        }
        assert_eq!(*emitted.lock().unwrap(), ["1", "2"]);
        assert_eq!(*CANCEL_SENT.lock().unwrap(), [false, false], "each emitted id answered its own request");
    }
}
