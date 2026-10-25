//! The consent sheet: a native `NSAlert` as a sheet on the main window, focus-safe.
//!
//! - Never activates the app; if Shrike isn't frontmost, the Dock icon bounces and the sheet waits.
//! - Deny / Cancel is the first button (Return) and also takes Escape; Allow / Open has no key
//!   equivalent, refuses first responder (Full Keyboard Access Tab never lands on it) and is
//!   disabled for 1 s after the sheet appears and after each time a window becomes key, so a stray
//!   Return, Tab+Space or a click already on its way can't approve.
//! - Withdrawn (cancel, disconnect, expiry): the sheet is ended with no decision.
//!
//! Not the rfd/dialog-plugin boundary (prompt.rs): it can't withdraw a sheet, disable a button or
//! bind Escape to a non-"Cancel" default.
//!
//! AppKit objects live on the main thread only, in [`SHEETS`], addressed by id.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{MainThreadMarker, Message};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertSecondButtonReturn, NSAlertStyle, NSApplication, NSButton, NSEvent, NSEventMask,
    NSModalResponse, NSModalResponseAbort, NSRequestUserAttentionType, NSWindow, NSWindowDidBecomeKeyNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSString};
use tauri::{AppHandle, Manager, Runtime};

use super::consent::{AnswerFn, ButtonPlan, Dismiss, Presenter, SheetSpec};

const ESCAPE_KEY_CODE: u16 = 53;

struct Shown {
    parent: Retained<NSWindow>,
    alert: Retained<NSAlert>,
    /// The button Escape clicks (the plan's `escape` one).
    escape: Retained<NSButton>,
    approve: Retained<NSButton>,
    /// The plan's arm delay for `approve`.
    arm_delay: std::time::Duration,
    answer: Option<AnswerFn>,
    monitor: Option<Retained<AnyObject>>,
    observer: Option<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    /// Bumped on each disarm; a re-enable for an older generation is ignored.
    generation: u64,
    /// The Dock-bounce request, cancelled when the sheet goes.
    attention: Option<isize>,
}

thread_local! {
    static SHEETS: RefCell<HashMap<u64, Shown>> = RefCell::new(HashMap::new());
}

static NEXT: AtomicU64 = AtomicU64::new(1);

pub struct SheetPresenter<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> SheetPresenter<R> {
    pub fn new(app: AppHandle<R>) -> Self {
        SheetPresenter { app }
    }
}

impl<R: Runtime> Presenter for SheetPresenter<R> {
    fn show(&self, sheet: SheetSpec, answer: AnswerFn) -> Dismiss {
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        let app = self.app.clone();
        let parent = app.get_webview_window("main").and_then(|w| w.ns_window().ok()).map(|p| p as usize);
        let shown = app.clone();
        let ran = self.app.run_on_main_thread(move || match parent {
            Some(p) => present(&shown, id, p, &sheet, answer),
            // No window to attach to: nobody answers; the request expires (no decision recorded).
            None => drop(answer),
        });
        if let Err(e) = ran {
            eprintln!("shrike: could not show the MCP consent sheet: {e}");
        }
        Box::new(move || {
            let _ = app.run_on_main_thread(move || withdraw(id));
        })
    }
}

/// Disable the approve button and re-enable it after its arm delay (unless re-disarmed meanwhile).
fn disarm<R: Runtime>(app: &AppHandle<R>, id: u64) {
    // No AppKit call while SHEETS is borrowed (a re-entrant callback would panic → abort).
    let found = SHEETS.with(|s| {
        s.borrow_mut().get_mut(&id).map(|sh| {
            sh.generation += 1;
            (sh.approve.clone(), sh.generation, sh.arm_delay)
        })
    });
    let Some((approve, generation, delay)) = found else { return };
    approve.setEnabled(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        let _ = app.run_on_main_thread(move || {
            let armed = SHEETS.with(|s| s.borrow().get(&id).filter(|sh| sh.generation == generation).map(|sh| sh.approve.clone()));
            if let Some(approve) = armed {
                approve.setEnabled(true);
            }
        });
    });
}

fn present<R: Runtime>(app: &AppHandle<R>, id: u64, parent: usize, sheet: &SheetSpec, answer: AnswerFn) {
    let Some(mtm) = MainThreadMarker::new() else { return drop(answer) };
    // SAFETY: Tauri's main window handle is a live NSWindow, used on the main thread.
    let Some(parent) = (unsafe { (parent as *mut NSWindow).as_ref() }) else { return drop(answer) };
    let parent = parent.retain();
    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(NSAlertStyle::Warning);
    alert.setMessageText(&NSString::from_str(&sheet.message));
    alert.setInformativeText(&NSString::from_str(&sheet.informative));
    // Applied verbatim from the plan (unit-tested in consent.rs); the safe button is added first.
    let add = |b: &ButtonPlan| {
        let button = alert.addButtonWithTitle(&NSString::from_str(b.title));
        button.setKeyEquivalent(&NSString::from_str(b.key_equivalent));
        button.setRefusesFirstResponder(b.refuses_first_responder);
        button.setEnabled(b.enabled_at_show);
        button
    };
    let [safe_plan, approve_plan] = sheet.plan();
    let safe = add(&safe_plan);
    let approve = add(&approve_plan);
    let window = alert.window();
    if safe_plan.initial_first_responder {
        window.setInitialFirstResponder(Some(&safe));
    }

    let escape = if approve_plan.escape { approve.clone() } else { safe.clone() };
    let done = RcBlock::new(move |response: NSModalResponse| finish(id, response));
    SHEETS.with(|s| {
        s.borrow_mut().insert(id, Shown {
            parent: parent.clone(),
            alert: alert.clone(),
            escape,
            approve,
            arm_delay: approve_plan.arm_delay,
            answer: Some(answer),
            monitor: None,
            observer: None,
            generation: 0,
            attention: None,
        })
    });
    alert.beginSheetModalForWindow_completionHandler(&parent, Some(&done));
    window.makeFirstResponder(Some(&safe));

    // Escape → the safe button (NSAlert binds Escape only to a button titled "Cancel").
    let esc = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a valid event.
        let e = unsafe { event.as_ref() };
        let ours = SHEETS.with(|s| {
            s.borrow().get(&id).and_then(|sh| {
                let key = NSApplication::sharedApplication(mtm).keyWindow();
                (key.as_deref() == Some(&*sh.alert.window())).then(|| sh.escape.clone())
            })
        });
        match ours {
            Some(escape) if e.keyCode() == ESCAPE_KEY_CODE => {
                // SAFETY: plain button click on the main thread.
                unsafe { escape.performClick(None) };
                std::ptr::null_mut()
            }
            _ => event.as_ptr(),
        }
    });
    // SAFETY: the block lives as long as the monitor (removed in `cleanup`).
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &esc) };

    // Re-arm the 1 s delay whenever a window becomes key (e.g. the user switches back to Shrike).
    let a = app.clone();
    let became_key = RcBlock::new(move |_: NonNull<NSNotification>| disarm(&a, id));
    // SAFETY: valid name and block; the observer is removed in `cleanup`.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidBecomeKeyNotification),
            None,
            None,
            &became_key,
        )
    };
    SHEETS.with(|s| {
        if let Some(sh) = s.borrow_mut().get_mut(&id) {
            sh.monitor = monitor;
            sh.observer = Some(observer);
        }
    });
    disarm(app, id);
    let ns_app = NSApplication::sharedApplication(mtm);
    if !ns_app.isActive() {
        let request = ns_app.requestUserAttention(NSRequestUserAttentionType::CriticalRequest);
        SHEETS.with(|s| {
            if let Some(sh) = s.borrow_mut().get_mut(&id) {
                sh.attention = Some(request);
            }
        });
    }
}

fn cleanup(sh: &mut Shown) {
    if let (Some(request), Some(mtm)) = (sh.attention.take(), MainThreadMarker::new()) {
        NSApplication::sharedApplication(mtm).cancelUserAttentionRequest(request);
    }
    if let Some(m) = sh.monitor.take() {
        // SAFETY: a monitor returned by addLocalMonitor….
        unsafe { NSEvent::removeMonitor(&m) };
    }
    if let Some(o) = sh.observer.take() {
        // SAFETY: an observer returned by addObserverForName….
        unsafe { NSNotificationCenter::defaultCenter().removeObserver(o.as_ref()) };
    }
}

/// The sheet ended: by a click (answer), or by [`withdraw`] (already removed: no answer).
fn finish(id: u64, response: NSModalResponse) {
    let Some(mut sh) = SHEETS.with(|s| s.borrow_mut().remove(&id)) else { return };
    cleanup(&mut sh);
    if let Some(answer) = sh.answer.take() {
        if response == NSAlertSecondButtonReturn {
            answer(true);
        } else if response == NSAlertFirstButtonReturn {
            answer(false);
        }
    }
}

fn withdraw(id: u64) {
    let Some(mut sh) = SHEETS.with(|s| s.borrow_mut().remove(&id)) else { return };
    cleanup(&mut sh);
    sh.answer = None;
    sh.parent.endSheet_returnCode(&sh.alert.window(), NSModalResponseAbort);
}
