//! Save guard for quits that arrive as `-[NSApplication terminate:]`: Dock → Quit, logout and
//! AppleScript `quit`. tao 0.37 has no `applicationShouldTerminate:`, so [`macos::install`] adds it
//! to tao's app delegate. While the frontend's guard is listening it answers `NSTerminateLater`,
//! asks the guard (event `quit-request` with a request id), and the guard's outcome (`quit_app` /
//! `quit_cancelled` with that id) is sent back with `replyToApplicationShouldTerminate:`.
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
    /// Id of the request waiting for the guard's reply.
    pending: Option<u64>,
    last_id: u64,
}

/// Clones share the state.
#[derive(Clone, Default)]
pub struct TerminateGuard(Arc<Mutex<State>>);

impl TerminateGuard {
    /// `approved`: quitting was already approved (the `Quitting` flag). `has_window`: there is a
    /// document to guard.
    pub fn should_terminate(&self, approved: bool, has_window: bool, native: &dyn Native) -> Decision {
        let mut s = self.0.lock().unwrap();
        // Before the frontend listens, nothing can be dirty yet (and nobody could answer).
        if approved || !has_window || !s.ready {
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

    /// `quit_app`: the guard approved. Replies YES to request `request` if it is the one waiting;
    /// otherwise (⌘Q, close button, stale id) exits directly.
    pub fn approve(&self, request: Option<u64>, native: &dyn Native) {
        if !self.finish(request, true, native) {
            native.exit();
        }
    }

    /// `quit_cancelled`: the guard was cancelled or failed. Replies NO to `request` if it is the one
    /// waiting; a stale id (a newer request is waiting) is ignored.
    pub fn cancel(&self, request: Option<u64>, native: &dyn Native) {
        self.finish(request, false, native);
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

    fn finish(&self, request: Option<u64>, approved: bool, native: &dyn Native) -> bool {
        let mut s = self.0.lock().unwrap();
        if request.is_none() || s.pending != request {
            return false;
        }
        s.pending = None;
        drop(s);
        native.reply(approved);
        true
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

/// The production [`Native`].
pub struct AppNative<R: tauri::Runtime>(pub tauri::AppHandle<R>);

impl<R: tauri::Runtime> Native for AppNative<R> {
    fn ask_guard(&self, request: u64) {
        use tauri::Emitter;
        let _ = self.0.emit("quit-request", request);
    }

    fn reply(&self, approved: bool) {
        #[cfg(target_os = "macos")]
        macos::reply(&self.0, approved);
        #[cfg(not(target_os = "macos"))]
        let _ = approved;
    }

    fn exit(&self) {
        self.0.exit(0);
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
        assert_eq!(g.should_terminate(true, true, &n), Decision::Now);
        assert_eq!(g.should_terminate(false, false, &n), Decision::Now);
        let not_ready = TerminateGuard::default();
        assert_eq!(not_ready.should_terminate(false, true, &n), Decision::Now);
        assert!(n.calls().is_empty());
    }

    #[test]
    fn listening_defers_to_the_guard_and_replies_its_outcome_once() {
        let (g, n) = ready();
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
        assert_eq!(n.calls(), ["ask 1"], "no reply before the guard finishes");
        g.approve(Some(1), &n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "approval replies YES and does not exit directly");
        g.cancel(Some(1), &n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "answered request: no second reply");

        let (g, n) = ready();
        g.should_terminate(false, true, &n);
        g.cancel(Some(1), &n);
        assert_eq!(n.calls(), ["ask 1", "reply false"]);
    }

    #[test]
    fn approval_without_a_matching_request_exits_directly() {
        let (g, n) = ready();
        g.approve(None, &n); // ⌘Q / close button
        assert_eq!(n.calls(), ["exit"]);
        g.cancel(None, &n);
        assert_eq!(n.calls(), ["exit"], "cancel with nothing pending is a no-op");
    }

    #[test]
    fn stale_or_missing_ids_do_not_answer_the_pending_request() {
        let (g, n) = ready();
        g.should_terminate(false, true, &n);
        g.cancel(Some(1), &n);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later); // request 2
        g.cancel(Some(1), &n); // late reply from the finished guard run
        g.cancel(None, &n); // a ⌘Q guard cancelled
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2"]);
        g.approve(Some(2), &n);
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2", "reply true"]);
    }

    #[test]
    fn repeated_requests_while_pending_do_not_stack() {
        let (g, n) = ready();
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Cancel);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Cancel);
        assert_eq!(n.calls(), ["ask 1"]);
        g.cancel(Some(1), &n);
        // After Cancel, a new request prompts again.
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
        assert_eq!(n.calls(), ["ask 1", "reply false", "ask 2"]);
    }

    #[test]
    fn page_unload_while_pending_replies_yes_and_stops_deferring() {
        let (g, n) = ready();
        g.should_terminate(false, true, &n);
        g.page_unloaded(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"]);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Now, "no listener until ready again");
        g.page_unloaded(&n);
        assert_eq!(n.calls(), ["ask 1", "reply true"], "nothing pending: no reply");
        g.set_ready();
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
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
}
