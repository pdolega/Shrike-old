//! Save guard for quits that arrive as `-[NSApplication terminate:]`: Dock → Quit, logout and
//! AppleScript `quit`. tao 0.37 has no `applicationShouldTerminate:`, so [`macos::install`] adds it
//! to tao's app delegate. While a window is open it answers `NSTerminateLater`, runs the frontend's
//! unsaved-changes guard, and the guard's outcome (`quit_app` / `quit_cancelled`) is sent back with
//! `replyToApplicationShouldTerminate:`.

use std::sync::atomic::{AtomicBool, Ordering};

/// What `applicationShouldTerminate:` answers.
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// `NSTerminateNow`
    Now,
    /// `NSTerminateCancel`
    Cancel,
    /// `NSTerminateLater`: the guard is running and [`TerminateGuard::finish`] will reply.
    Later,
}

/// The side effects of a terminate request, behind a trait so the state machine is testable.
pub trait Native {
    /// Start the frontend's unsaved-changes guard.
    fn ask_guard(&self);
    /// `replyToApplicationShouldTerminate:`
    fn reply(&self, approved: bool);
}

/// Whether a terminate request is waiting for the guard's reply.
#[derive(Default)]
pub struct TerminateGuard {
    pending: AtomicBool,
}

impl TerminateGuard {
    /// `approved`: quitting was already approved (the `Quitting` flag). `has_window`: there is a
    /// document to guard.
    pub fn should_terminate(&self, approved: bool, has_window: bool, native: &impl Native) -> Decision {
        if approved || !has_window {
            return Decision::Now;
        }
        if self.pending.swap(true, Ordering::SeqCst) {
            // A request is already waiting for its prompt: drop this one so prompts don't stack.
            return Decision::Cancel;
        }
        native.ask_guard();
        Decision::Later
    }

    /// The guard finished. Replies to the waiting request and returns true, or returns false if
    /// none was waiting (the quit came from ⌘Q or the close button).
    pub fn finish(&self, approved: bool, native: &impl Native) -> bool {
        if !self.pending.swap(false, Ordering::SeqCst) {
            return false;
        }
        native.reply(approved);
        true
    }
}

#[cfg(target_os = "macos")]
pub mod macos {
    use super::{Decision, Native};
    use objc2::ffi::class_addMethod;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply, NSEventMask, NSModalPanelRunLoopMode};
    use objc2_foundation::{NSArray, NSDate, NSDefaultRunLoopMode};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Runtime};

    type Hook = Box<dyn Fn() -> Decision + Send + Sync>;
    static HOOK: OnceLock<Hook> = OnceLock::new();
    /// Set while AppKit waits for `replyToApplicationShouldTerminate:`; keeps [`pump`] running.
    static AWAITING_REPLY: AtomicBool = AtomicBool::new(false);

    /// The production [`Native`]: emits the frontend's quit action and replies to AppKit.
    pub struct AppKit<'a, R: Runtime>(pub &'a AppHandle<R>);

    impl<R: Runtime> Native for AppKit<'_, R> {
        fn ask_guard(&self) {
            use tauri::Emitter;
            let _ = self.0.emit("menu", "quit");
        }

        fn reply(&self, approved: bool) {
            match MainThreadMarker::new() {
                Some(mtm) => reply_now(mtm, approved),
                None => {
                    let _ = self.0.run_on_main_thread(move || reply_now(MainThreadMarker::new().unwrap(), approved));
                }
            }
        }
    }

    fn reply_now(mtm: MainThreadMarker, approved: bool) {
        AWAITING_REPLY.store(false, Ordering::SeqCst);
        NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(approved);
    }

    /// Adds `applicationShouldTerminate:` (answered by `decide`) to the app delegate tao installed.
    /// Call after the Tauri app is built (tao sets the delegate then) and before it runs.
    pub fn install(decide: impl Fn() -> Decision + Send + Sync + 'static) {
        let mtm = MainThreadMarker::new().expect("terminate hook must be installed on the main thread");
        if HOOK.set(Box::new(decide)).is_err() {
            return;
        }
        let delegate = NSApplication::sharedApplication(mtm).delegate().expect("tao sets the app delegate");
        let delegate: &AnyObject = (*delegate).as_ref();
        let class = delegate.class() as *const _ as *mut _;
        type ShouldTerminate = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply;
        type Pump = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject);
        unsafe {
            let should_terminate = std::mem::transmute::<ShouldTerminate, Imp>(should_terminate);
            let pump = std::mem::transmute::<Pump, Imp>(pump);
            // NSApplicationTerminateReply is an NSUInteger ("Q").
            let added = class_addMethod(class, sel!(applicationShouldTerminate:), should_terminate, c"Q@:@".as_ptr()).as_bool()
                && class_addMethod(class, sel!(shrikePumpUntilReplied:), pump, c"v@:@".as_ptr()).as_bool();
            assert!(added, "app delegate already implements applicationShouldTerminate:");
        }
    }

    unsafe extern "C-unwind" fn should_terminate(this: &AnyObject, _: Sel, _: *mut AnyObject) -> NSApplicationTerminateReply {
        match HOOK.get().map_or(Decision::Now, |decide| decide()) {
            Decision::Now => NSApplicationTerminateReply::TerminateNow,
            Decision::Cancel => NSApplicationTerminateReply::TerminateCancel,
            Decision::Later => {
                AWAITING_REPLY.store(true, Ordering::SeqCst);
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
        while AWAITING_REPLY.load(Ordering::SeqCst) {
            autoreleasepool(|_| {
                let until = NSDate::dateWithTimeIntervalSinceNow(0.1);
                if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(NSEventMask::Any, Some(&until), NSDefaultRunLoopMode, true) {
                    app.sendEvent(&event);
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Fake {
        asked: RefCell<u32>,
        replies: RefCell<Vec<bool>>,
    }

    impl Native for Fake {
        fn ask_guard(&self) {
            *self.asked.borrow_mut() += 1;
        }
        fn reply(&self, approved: bool) {
            self.replies.borrow_mut().push(approved);
        }
    }

    #[test]
    fn approved_or_windowless_terminates_now_without_the_guard() {
        let (g, n) = (TerminateGuard::default(), Fake::default());
        assert_eq!(g.should_terminate(true, true, &n), Decision::Now);
        assert_eq!(g.should_terminate(false, false, &n), Decision::Now);
        assert_eq!(*n.asked.borrow(), 0);
        assert!(!g.finish(true, &n), "nothing was pending");
        assert!(n.replies.borrow().is_empty());
    }

    #[test]
    fn open_window_defers_to_the_guard_and_replies_its_outcome_once() {
        for approved in [true, false] {
            let (g, n) = (TerminateGuard::default(), Fake::default());
            assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
            assert_eq!(*n.asked.borrow(), 1);
            assert!(n.replies.borrow().is_empty(), "no reply before the guard finishes");
            assert!(g.finish(approved, &n));
            assert_eq!(*n.replies.borrow(), [approved]);
            assert!(!g.finish(approved, &n), "second finish is a no-op");
            assert_eq!(*n.replies.borrow(), [approved]);
        }
    }

    #[test]
    fn repeated_requests_while_pending_do_not_stack() {
        let (g, n) = (TerminateGuard::default(), Fake::default());
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Cancel);
        assert_eq!(g.should_terminate(false, true, &n), Decision::Cancel);
        assert_eq!(*n.asked.borrow(), 1);
        assert!(g.finish(false, &n));
        assert_eq!(*n.replies.borrow(), [false]);
        // After Cancel, a new request prompts again.
        assert_eq!(g.should_terminate(false, true, &n), Decision::Later);
        assert_eq!(*n.asked.borrow(), 2);
    }
}
