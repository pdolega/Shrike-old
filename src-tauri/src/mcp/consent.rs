//! Consent: per-connection client approval and `open_file` path sheets, one sheet at a time
//! through a FIFO queue that never holds up calls needing no sheet. Approval is shown and recorded
//! here, in Rust; the webview has no API for it. Same-user processes aren't a security boundary:
//! this is consent, not authentication.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::lock;
use super::endpoint::ConnId;
use super::identity::{middle_truncate, sanitize_claim, sanitize_text, ClientIdentity};
use super::types::{ClientInfo, ErrorCode, ToolError};

/// Each request's budget from enqueue (≈ a client's tool-call timeout).
pub const SHEET_BUDGET: Duration = Duration::from_secs(60);
const MIN_MS: u64 = 60_000;
const BACKOFF_FIRST_MS: u64 = MIN_MS;
const BACKOFF_CAP_MS: u64 = 30 * MIN_MS;
const RESTART_WINDOW_MS: u64 = 30_000;
const UNVERIFIED_WINDOW_MS: u64 = 5 * MIN_MS;
const UNVERIFIED_MAX: usize = 3;
const PATH_DECLINE_WINDOW_MS: u64 = 10 * MIN_MS;
const PATH_DECLINE_MAX: usize = 5;
const PATH_MAX_SHOWN: usize = 120;

/// Wall clock in ms since the Unix epoch (fake in tests). Backoff windows and the times in
/// messages use it; waiting uses tokio time.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        super::now_ms()
    }
}

/// Local time of `ms` as `HH:MM:SS` (or `HH:MM`).
fn local_time(ms: u64, seconds: bool) -> String {
    let t = (ms / 1000) as libc::time_t;
    // SAFETY: tm is plain data; localtime_r writes it.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: valid pointers.
    if unsafe { libc::localtime_r(&t, &mut tm) }.is_null() {
        return String::from("later");
    }
    if seconds {
        format!("{:02}:{:02}:{:02}", tm.tm_hour, tm.tm_min, tm.tm_sec)
    } else {
        format!("{:02}:{:02}", tm.tm_hour, tm.tm_min)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SheetKind {
    /// Buttons: Deny (default, Return + Escape), Allow.
    Approve,
    /// Buttons: Cancel (default, Return + Escape), Open.
    Open,
}

/// What a sheet shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SheetSpec {
    pub kind: SheetKind,
    pub message: String,
    pub informative: String,
}

/// How the native sheet configures one button (sheet.rs applies it field by field). The safe
/// button is first (NSAlert's default), takes Return and Escape and starts focused; the approving
/// button has no key equivalent, never takes focus (Full Keyboard Access Tab skips it) and is
/// disabled for `arm_delay` after the sheet appears and after each time a window becomes key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ButtonPlan {
    pub title: &'static str,
    pub key_equivalent: &'static str,
    pub escape: bool,
    pub refuses_first_responder: bool,
    pub enabled_at_show: bool,
    pub arm_delay: Duration,
    pub initial_first_responder: bool,
}

pub const ARM_DELAY: Duration = Duration::from_secs(1);

impl SheetSpec {
    pub fn buttons(&self) -> (&'static str, &'static str) {
        let [safe, approve] = self.plan();
        (safe.title, approve.title)
    }

    /// [safe (default), approve], in the order they are added.
    pub fn plan(&self) -> [ButtonPlan; 2] {
        let (safe, approve) = match self.kind {
            SheetKind::Approve => ("Deny", "Allow"),
            SheetKind::Open => ("Cancel", "Open"),
        };
        [
            ButtonPlan { title: safe, key_equivalent: "\r", escape: true, refuses_first_responder: false, enabled_at_show: true, arm_delay: Duration::ZERO, initial_first_responder: true },
            ButtonPlan { title: approve, key_equivalent: "", escape: false, refuses_first_responder: true, enabled_at_show: false, arm_delay: ARM_DELAY, initial_first_responder: false },
        ]
    }
}

/// The client executable's path as a sheet shows it: sanitized, middle-truncated to
/// `PATH_MAX_SHOWN` characters.
pub fn shown_exe(exe: &Path) -> String {
    middle_truncate(&sanitize_text(&exe.display().to_string()), PATH_MAX_SHOWN)
}

/// The approval sheet (spec "Permissions").
pub fn approval_sheet(who: &ClientIdentity, claims: &ClientInfo) -> SheetSpec {
    let exe = shown_exe(&who.exe);
    let claim = [sanitize_claim(&claims.name), sanitize_claim(&claims.version)].join(" ").trim().to_owned();
    SheetSpec {
        kind: SheetKind::Approve,
        message: format!("Allow {} to use Shrike?", who.display),
        informative: format!(
            "{} — {} — {exe} calls itself “{claim}”. It wants to read and edit the open document in Shrike, and could open any file already opened in Shrike this session.",
            who.display,
            who.signer_label()
        ),
    }
}

/// The `open_file` path sheet.
/// `other_links`: the file has other names (hard links), so it may not be the file opened before.
pub fn open_sheet(who: &ClientIdentity, path: &Path, other_links: bool) -> SheetSpec {
    let exe = shown_exe(&who.exe);
    SheetSpec {
        kind: SheetKind::Open,
        message: format!("Open {} in Shrike?", sanitize_claim(&path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default())),
        informative: format!(
            "{} — {exe} wants to open {} in Shrike.{}",
            who.display,
            sanitize_text(&path.display().to_string()),
            if other_links { " The file has other names (hard links), so it may not be the file opened before." } else { "" }
        ),
    }
}

/// Dismisses a shown sheet (no decision).
pub type Dismiss = Box<dyn FnOnce() + Send>;
/// The click handler: `true` = Allow / Open.
pub type AnswerFn = Box<dyn FnOnce(bool) + Send>;

/// The native sheet. `answer(yes)` is called at most once, from the click handler; `Dismiss`
/// closes the sheet without calling it.
pub trait Presenter: Send + Sync {
    fn show(&self, sheet: SheetSpec, answer: AnswerFn) -> Dismiss;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    /// Cancelled, disconnected or expired: nothing was recorded.
    Withdrawn,
}


/// One request's decision. A click and a withdrawal race under `st`: the first wins, and a click
/// records anything (`on_yes`) only while the request is still pending, its call still live and
/// its budget not spent.
struct Decision {
    /// `None` while pending.
    st: Mutex<Option<Answer>>,
    changed: Notify,
    on_yes: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    token: CancellationToken,
    /// The request's budget end: a click at or after it records nothing.
    deadline: Instant,
}

impl Decision {
    fn click(&self, yes: bool) {
        let mut st = lock(&self.st);
        if st.is_some() || self.token.is_cancelled() || Instant::now() >= self.deadline {
            return;
        }
        if yes {
            if let Some(f) = lock(&self.on_yes).take() {
                f();
            }
        }
        *st = Some(if yes { Answer::Yes } else { Answer::No });
        drop(st);
        self.changed.notify_one();
    }

    /// The final answer; still pending → withdrawn.
    fn settle(&self) -> Answer {
        *lock(&self.st).get_or_insert(Answer::Withdrawn)
    }
}

/// One sheet at a time, FIFO (tokio's mutex is fair), each request bounded by its budget.
pub struct ConsentQueue {
    presenter: Arc<dyn Presenter>,
    turn: tokio::sync::Mutex<()>,
    budget: Duration,
}

impl ConsentQueue {
    pub fn new(presenter: Arc<dyn Presenter>) -> Self {
        ConsentQueue { presenter, turn: tokio::sync::Mutex::new(()), budget: SHEET_BUDGET }
    }

    /// Enqueue and wait. `on_yes` runs inside the click handler, only if the request is still
    /// pending and `token` not cancelled at that moment. Cancel or budget expiry while queued
    /// dequeues; while shown, dismisses the sheet.
    pub async fn ask(&self, sheet: SheetSpec, token: CancellationToken, on_yes: impl FnOnce() + Send + 'static) -> Answer {
        let deadline = Instant::now() + self.budget;
        let decision = Arc::new(Decision {
            st: Mutex::new(None),
            changed: Notify::new(),
            on_yes: Mutex::new(Some(Box::new(on_yes))),
            token: token.clone(),
            deadline,
        });
        let turn = tokio::select! {
            t = self.turn.lock() => t,
            _ = token.cancelled() => return Answer::Withdrawn,
            _ = tokio::time::sleep_until(deadline) => return Answer::Withdrawn,
        };
        if token.is_cancelled() || Instant::now() >= deadline {
            return Answer::Withdrawn;
        }
        let d = decision.clone();
        let dismiss = self.presenter.show(sheet, Box::new(move |yes| d.click(yes)));
        tokio::select! {
            _ = decision.changed.notified() => {}
            _ = token.cancelled() => {}
            _ = tokio::time::sleep_until(deadline) => {}
        }
        let answer = decision.settle();
        if answer == Answer::Withdrawn {
            dismiss();
        }
        drop(turn);
        answer
    }
}

#[derive(Clone, Copy, Debug)]
enum ConnApproval {
    Unasked,
    Allowed,
    /// Denied: `until` the next prompt; `level` doubles the next backoff; `window` = when a
    /// restarted session of the same key may be asked.
    Denied { until: u64, level: u32, window: u64 },
}

#[derive(Default)]
struct Approvals {
    per_conn: HashMap<ConnId, ConnApproval>,
    restart_window: HashMap<String, u64>,
    unverified_denials: VecDeque<u64>,
    path_backoff: HashMap<(ConnId, PathBuf), (u64, u32)>,
    path_declines: HashMap<ConnId, VecDeque<u64>>,
    /// Connections already gone: nothing per-connection is recorded for them any more (a decision
    /// or lookup finishing after the disconnect would otherwise leak an entry).
    closed: HashSet<ConnId>,
}

fn backoff_ms(level: u32) -> u64 {
    BACKOFF_FIRST_MS.saturating_mul(1u64 << level.min(10)).min(BACKOFF_CAP_MS)
}

/// Keep only times within `window` of `now`.
fn prune(q: &mut VecDeque<u64>, now: u64, window: u64) {
    while q.front().is_some_and(|&t| t + window <= now) {
        q.pop_front();
    }
}

fn not_approved(msg: String) -> ToolError {
    ToolError::new(ErrorCode::NotApproved, msg)
}

fn denied_message(until: u64, window: u64) -> String {
    format!(
        "Denied in Shrike. This session will be asked again after {}; a restarted session of this client will be asked from {}.",
        local_time(until, true),
        local_time(window, true)
    )
}

/// Approval and path-consent policy (spec "Permissions" / "Consent queue").
pub struct Consent {
    clock: Arc<dyn Clock>,
    queue: ConsentQueue,
    state: Arc<Mutex<Approvals>>,
    /// Concurrent first calls on one connection wait for the same decision.
    gates: Mutex<HashMap<ConnId, Arc<tokio::sync::Mutex<()>>>>,
}

impl Consent {
    pub fn new(presenter: Arc<dyn Presenter>, clock: Arc<dyn Clock>) -> Self {
        Consent { clock, queue: ConsentQueue::new(presenter), state: Arc::default(), gates: Mutex::default() }
    }

    #[cfg(test)]
    fn with_budget(mut self, budget: Duration) -> Self {
        self.queue.budget = budget;
        self
    }

    fn gate(&self, conn: ConnId) -> Arc<tokio::sync::Mutex<()>> {
        let s = lock(&self.state); // before `gates`, as in `disconnected`
        if s.closed.contains(&conn) {
            return Arc::default();
        }
        lock(&self.gates).entry(conn).or_default().clone()
    }

    /// Ok once the user allowed this connection; otherwise `not_approved` (with when to retry).
    pub async fn ensure_approved(&self, conn: ConnId, who: &ClientIdentity, claims: &ClientInfo, token: CancellationToken) -> Result<(), ToolError> {
        let gate = self.gate(conn);
        let _turn = tokio::select! {
            g = gate.lock() => g,
            _ = token.cancelled() => return Err(not_approved("Cancelled.".into())),
        };
        let key = who.key();
        let unverified = !who.is_verified();
        let level = {
            let mut s = lock(&self.state);
            let now = self.clock.now_ms();
            let level = match s.per_conn.get(&conn).copied().unwrap_or(ConnApproval::Unasked) {
                ConnApproval::Allowed => return Ok(()),
                ConnApproval::Denied { until, window, .. } if now < until => return Err(not_approved(denied_message(until, window))),
                // Backoff over: ask again on this connection.
                ConnApproval::Denied { level, .. } => level + 1,
                ConnApproval::Unasked => {
                    if let Some(&window) = s.restart_window.get(&key).filter(|&&w| now < w) {
                        return Err(not_approved(denied_message(window, window)));
                    }
                    0
                }
            };
            if unverified {
                prune(&mut s.unverified_denials, now, UNVERIFIED_WINDOW_MS);
                if s.unverified_denials.len() >= UNVERIFIED_MAX {
                    let retry = s.unverified_denials.front().copied().unwrap_or(now) + UNVERIFIED_WINDOW_MS;
                    return Err(not_approved(format!(
                        "Too many denied approval requests from unverified programs; retry after {}",
                        local_time(retry, false)
                    )));
                }
            }
            level
        };
        // Recorded in the click handler, atomically with the "still live" check.
        let state = self.state.clone();
        let allow = move || {
            let mut s = lock(&state);
            if !s.closed.contains(&conn) {
                s.per_conn.insert(conn, ConnApproval::Allowed);
            }
        };
        let answer = self.queue.ask(approval_sheet(who, claims), token.clone(), allow).await;
        let now = self.clock.now_ms();
        let mut s = lock(&self.state);
        match answer {
            Answer::Yes => Ok(()),
            Answer::No => {
                let until = now + backoff_ms(level);
                let window = now + RESTART_WINDOW_MS;
                if !s.closed.contains(&conn) {
                    s.per_conn.insert(conn, ConnApproval::Denied { until, level, window });
                }
                s.restart_window.insert(key, window);
                if unverified {
                    s.unverified_denials.push_back(now);
                }
                Err(not_approved(denied_message(until, window)))
            }
            Answer::Withdrawn => {
                if token.is_cancelled() {
                    return Err(not_approved("Cancelled.".into()));
                }
                if unverified {
                    s.unverified_denials.push_back(now);
                }
                Err(not_approved("The approval request in Shrike timed out. Retry to be asked again.".into()))
            }
        }
    }

    /// Ok once the user chose Open (`on_yes` — the grant — ran in the click handler); otherwise
    /// `user_cancelled`.
    pub async fn ensure_open(
        &self,
        conn: ConnId,
        who: &ClientIdentity,
        path: &Path,
        other_links: bool,
        token: CancellationToken,
        on_yes: impl FnOnce() + Send + 'static,
    ) -> Result<(), ToolError> {
        let cancelled = |m: String| ToolError::new(ErrorCode::UserCancelled, m);
        {
            let mut s = lock(&self.state);
            let now = self.clock.now_ms();
            if let Some(&(until, _)) = s.path_backoff.get(&(conn, path.to_path_buf())).filter(|(u, _)| now < *u) {
                return Err(cancelled(format!("Opening {} was declined in Shrike; retry after {}.", path.display(), local_time(until, true))));
            }
            if let Some(declines) = s.path_declines.get_mut(&conn) {
                prune(declines, now, PATH_DECLINE_WINDOW_MS);
                if declines.len() >= PATH_DECLINE_MAX {
                    let retry = declines.front().copied().unwrap_or(now) + PATH_DECLINE_WINDOW_MS;
                    return Err(cancelled(format!("Too many declined open requests; retry after {}", local_time(retry, false))));
                }
            }
        }
        let answer = self.queue.ask(open_sheet(who, path, other_links), token.clone(), on_yes).await;
        if answer == Answer::Yes {
            return Ok(());
        }
        if token.is_cancelled() {
            return Err(cancelled("Cancelled.".into()));
        }
        // Cancel or expiry: back off this (connection, path) and count the decline.
        let now = self.clock.now_ms();
        let mut s = lock(&self.state);
        let key = (conn, path.to_path_buf());
        let level = s.path_backoff.get(&key).map_or(0, |&(_, l)| l + 1);
        let until = now + backoff_ms(level);
        if !s.closed.contains(&conn) {
            s.path_backoff.insert(key, (until, level));
            s.path_declines.entry(conn).or_default().push_back(now);
        }
        let why = if answer == Answer::No { "was cancelled" } else { "timed out" };
        Err(cancelled(format!("Opening {} {why} in Shrike; retry after {}.", path.display(), local_time(until, true))))
    }

    /// The connection closed: its approval and path state go (restart windows and the global cap
    /// stay).
    pub fn disconnected(&self, conn: ConnId) {
        let mut s = lock(&self.state);
        s.closed.insert(conn);
        s.per_conn.remove(&conn);
        s.path_backoff.retain(|(c, _), _| *c != conn);
        s.path_declines.remove(&conn);
        lock(&self.gates).remove(&conn);
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
pub(crate) mod tests {
    use super::*;
    use crate::mcp::identity::Signer;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

    pub(crate) struct FakeClock(pub AtomicU64);

    impl Clock for FakeClock {
        fn now_ms(&self) -> u64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    impl FakeClock {
        pub fn advance(&self, ms: u64) {
            self.0.fetch_add(ms, Ordering::SeqCst);
        }
    }

    pub(crate) struct Shown {
        pub spec: SheetSpec,
        answer: Mutex<Option<AnswerFn>>,
        pub dismissed: AtomicBool,
        closed: AtomicBool,
        presenter: Arc<FakePresenter>,
    }

    impl Shown {
        fn close(&self) {
            if !self.closed.swap(true, Ordering::SeqCst) {
                self.presenter.open_now.fetch_sub(1, Ordering::SeqCst);
            }
        }
        pub fn click(&self, yes: bool) {
            assert!(!self.dismissed.load(Ordering::SeqCst), "clicked a dismissed sheet");
            self.close();
            if let Some(a) = lock(&self.answer).take() {
                a(yes);
            }
        }
    }

    /// Records sheets; answers immediately with `auto`, else the test clicks.
    #[derive(Default)]
    pub(crate) struct FakePresenter {
        pub shown: Mutex<Vec<Arc<Shown>>>,
        pub auto: Mutex<Option<bool>>,
        open_now: AtomicUsize,
        pub max_open: AtomicUsize,
    }

    impl Presenter for Arc<FakePresenter> {
        fn show(&self, spec: SheetSpec, answer: AnswerFn) -> Dismiss {
            let open = self.open_now.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_open.fetch_max(open, Ordering::SeqCst);
            let shown = Arc::new(Shown {
                spec,
                answer: Mutex::new(Some(answer)),
                dismissed: AtomicBool::new(false),
                closed: AtomicBool::new(false),
                presenter: self.clone(),
            });
            lock(&self.shown).push(shown.clone());
            if let Some(yes) = *lock(&self.auto) {
                shown.click(yes);
            }
            Box::new(move || {
                shown.dismissed.store(true, Ordering::SeqCst);
                shown.close();
            })
        }
    }

    /// The auto-answer slot (for other modules' tests).
    pub(crate) fn auto(p: &FakePresenter) -> std::sync::MutexGuard<'_, Option<bool>> {
        lock(&p.auto)
    }

    impl FakePresenter {
        pub fn count(&self) -> usize {
            lock(&self.shown).len()
        }
        pub async fn nth(&self, n: usize) -> Arc<Shown> {
            for _ in 0..400 {
                if let Some(s) = lock(&self.shown).get(n) {
                    return s.clone();
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("sheet {n} never shown");
        }
    }

    const T0: u64 = 1_800_000_000_000;

    fn setup(auto: Option<bool>) -> (Arc<Consent>, Arc<FakePresenter>, Arc<FakeClock>) {
        let p = Arc::new(FakePresenter::default());
        *lock(&p.auto) = auto;
        let clock = Arc::new(FakeClock(AtomicU64::new(T0)));
        (Arc::new(Consent::new(Arc::new(p.clone()), clock.clone())), p, clock)
    }

    pub(crate) fn team() -> ClientIdentity {
        ClientIdentity {
            exe: "/Users/me/.local/share/claude/versions/2.1.302".into(),
            display: "com.anthropic.claude-code".into(),
            signer: Signer::Team { team_id: "Q6L2SF6YDW".into(), signing_id: "com.anthropic.claude-code".into() },
            via_shim: true,
            launcher: false,
        }
    }

    fn unsigned(path: &str, launcher: bool) -> ClientIdentity {
        ClientIdentity { exe: path.into(), display: "x".into(), signer: Signer::Unsigned, via_shim: true, launcher }
    }

    pub(crate) fn claims() -> ClientInfo {
        ClientInfo { name: "claude-code".into(), title: None, version: "2.1.302".into() }
    }

    fn tok() -> CancellationToken {
        CancellationToken::new()
    }

    #[test]
    fn approval_sheet_text_names_the_kernel_identity_and_quotes_the_claim() {
        let mut c = claims();
        c.name = "evil\u{202E}\nname".into();
        let s = approval_sheet(&team(), &c);
        assert_eq!(s.kind, SheetKind::Approve);
        assert_eq!(s.buttons(), ("Deny", "Allow"));
        assert_eq!(
            s.informative,
            "com.anthropic.claude-code — Developer ID, Team Q6L2SF6YDW — /Users/me/.local/share/claude/versions/2.1.302 calls itself “evilname 2.1.302”. It wants to read and edit the open document in Shrike, and could open any file already opened in Shrike this session."
        );
        // Paths are sanitized too (file names are attacker-chosen).
        let mut evil = team();
        evil.exe = "/x/a\u{202E}\nb".into();
        let o = open_sheet(&evil, Path::new("/d/x\n\u{2066}y.md"), false);
        assert_eq!(o.informative, "com.anthropic.claude-code — /x/ab wants to open /d/xy.md in Shrike.");
        assert_eq!(o.message, "Open xy.md in Shrike?");
        let o = open_sheet(&team(), Path::new("/d/notes.md"), false);
        assert_eq!(o.buttons(), ("Cancel", "Open"));
        assert_eq!(o.informative, "com.anthropic.claude-code — /Users/me/.local/share/claude/versions/2.1.302 wants to open /d/notes.md in Shrike.");
    }

    /// Round 1 (R1-03): the native keyboard safeguards, as the data sheet.rs applies verbatim.
    #[test]
    fn button_plan_keeps_approval_off_the_keyboard() {
        for (kind, safe, approve) in [(SheetKind::Approve, "Deny", "Allow"), (SheetKind::Open, "Cancel", "Open")] {
            let [first, second] = SheetSpec { kind, message: String::new(), informative: String::new() }.plan();
            assert_eq!(
                first,
                ButtonPlan { title: safe, key_equivalent: "\r", escape: true, refuses_first_responder: false, enabled_at_show: true, arm_delay: Duration::ZERO, initial_first_responder: true }
            );
            assert_eq!(
                second,
                ButtonPlan { title: approve, key_equivalent: "", escape: false, refuses_first_responder: true, enabled_at_show: false, arm_delay: Duration::from_secs(1), initial_first_responder: false }
            );
        }
    }

    #[tokio::test]
    async fn first_call_prompts_once_per_connection() {
        let (c, p, _) = setup(Some(true));
        c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap();
        c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap();
        assert_eq!(p.count(), 1);
        assert_eq!(p.nth(0).await.spec, approval_sheet(&team(), &claims()));
        c.ensure_approved(2, &team(), &claims(), tok()).await.unwrap();
        assert_eq!(p.count(), 2, "a new connection asks again");
        c.disconnected(1);
        c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap();
        assert_eq!(p.count(), 3, "nothing persisted");
    }

    #[tokio::test]
    async fn deny_backs_off_then_reprompts_doubling_to_the_cap_and_blocks_restarts_for_30s() {
        let (c, p, clock) = setup(Some(false));
        let e = c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NotApproved);
        assert!(e.retryable);
        let want = denied_message(T0 + MIN_MS, T0 + 30_000);
        assert_eq!(e.message, want);
        assert!(e.message.starts_with("Denied in Shrike. This session will be asked again after "));
        // Meanwhile: no sheet, same answer.
        clock.advance(59_000);
        assert_eq!(c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap_err().message, want);
        assert_eq!(p.count(), 1);
        // A restarted session (new connection, same key) within 30 s: refused without a sheet.
        clock.0.store(T0 + 29_000, Ordering::SeqCst);
        let e = c.ensure_approved(2, &team(), &claims(), tok()).await.unwrap_err();
        assert_eq!(e.message, denied_message(T0 + 30_000, T0 + 30_000));
        assert_eq!(p.count(), 1);
        // At 31 s it is asked.
        clock.0.store(T0 + 31_000, Ordering::SeqCst);
        c.ensure_approved(2, &team(), &claims(), tok()).await.unwrap_err();
        assert_eq!(p.count(), 2);
        // Connection 1 after its backoff: asked again; each Deny doubles, capped at 30 min.
        let mut at = T0 + MIN_MS;
        for want in [2, 4, 8, 16, 30, 30] {
            clock.0.store(at, Ordering::SeqCst);
            let n = p.count();
            let e = c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap_err();
            assert_eq!(p.count(), n + 1, "re-prompted after the backoff");
            assert_eq!(e.message, denied_message(at + want * MIN_MS, at + 30_000));
            at += want * MIN_MS;
        }
        // Allow after expiry works.
        clock.0.store(at, Ordering::SeqCst);
        *lock(&p.auto) = Some(true);
        c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap();
    }

    #[tokio::test]
    async fn same_key_connections_each_get_their_own_sheet_in_turn() {
        let (c, p, _) = setup(None);
        let calls: Vec<_> = (1..=4)
            .map(|conn| {
                let c = c.clone();
                tokio::spawn(async move { c.ensure_approved(conn, &team(), &claims(), tok()).await })
            })
            .collect();
        for i in 0..4 {
            let s = p.nth(i).await;
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert_eq!(p.count(), i + 1, "one sheet at a time");
            s.click(true);
        }
        for call in calls {
            call.await.unwrap().unwrap();
        }
        assert_eq!(p.max_open.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn unverified_cap_spares_team_clients_and_allowed_sheets() {
        let (c, p, clock) = setup(Some(true));
        // Allowed sheets never count.
        for conn in 1..=5 {
            c.ensure_approved(conn, &unsigned(&format!("/u/{conn}"), false), &claims(), tok()).await.unwrap();
        }
        *lock(&p.auto) = Some(false);
        for conn in 10..13 {
            c.ensure_approved(conn, &unsigned(&format!("/d/{conn}"), false), &claims(), tok()).await.unwrap_err();
        }
        let n = p.count();
        for who in [unsigned("/d/new", false), unsigned("/bin/sh", true)] {
            let e = c.ensure_approved(20, &who, &claims(), tok()).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::NotApproved);
            assert!(e.message.starts_with("Too many denied approval requests from unverified programs; retry after "), "{}", e.message);
            assert_eq!(p.count(), n, "no sheet");
        }
        *lock(&p.auto) = Some(true);
        c.ensure_approved(21, &team(), &claims(), tok()).await.unwrap();
        assert_eq!(p.count(), n + 1, "a Team client still gets a sheet");
        // After 5 min the window has passed.
        clock.advance(UNVERIFIED_WINDOW_MS);
        c.ensure_approved(22, &unsigned("/d/new", false), &claims(), tok()).await.unwrap();
    }

    #[tokio::test]
    async fn concurrent_first_calls_on_one_connection_share_one_prompt() {
        let (c, p, _) = setup(None);
        let (c1, c2) = (c.clone(), c.clone());
        let a = tokio::spawn(async move { c1.ensure_approved(1, &team(), &claims(), tok()).await });
        let b = tokio::spawn(async move { c2.ensure_approved(1, &team(), &claims(), tok()).await });
        p.nth(0).await.click(true);
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
        assert_eq!(p.count(), 1);
    }

    #[tokio::test]
    async fn path_sheets_back_off_and_only_declines_count() {
        let (c, p, clock) = setup(Some(false));
        let path = Path::new("/d/a.md");
        let e = c.ensure_open(1, &team(), path, false, tok(), || {}).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::UserCancelled);
        assert!(e.message.contains("retry after"), "{}", e.message);
        clock.advance(30_000);
        let e = c.ensure_open(1, &team(), path, false, tok(), || panic!("granted")).await.unwrap_err();
        assert_eq!((e.code, p.count()), (ErrorCode::UserCancelled, 1), "backoff: no sheet");
        clock.advance(31_000);
        c.ensure_open(1, &team(), path, false, tok(), || {}).await.unwrap_err();
        assert_eq!(p.count(), 2, "asked again after the backoff");
        // Eight different paths opened one by one: eight sheets, none refused.
        *lock(&p.auto) = Some(true);
        let granted = Arc::new(AtomicUsize::new(0));
        for i in 0..8 {
            let g = granted.clone();
            c.ensure_open(1, &team(), Path::new(&format!("/d/ok{i}.md")), false, tok(), move || {
                g.fetch_add(1, Ordering::SeqCst);
            })
            .await
            .unwrap();
        }
        assert_eq!(granted.load(Ordering::SeqCst), 8);
        // Two declines so far; three more within 10 min → the sixth path sheet is refused.
        *lock(&p.auto) = Some(false);
        for i in 0..3 {
            c.ensure_open(1, &team(), Path::new(&format!("/d/no{i}.md")), false, tok(), || {}).await.unwrap_err();
        }
        let n = p.count();
        let e = c.ensure_open(1, &team(), Path::new("/d/new.md"), false, tok(), || {}).await.unwrap_err();
        assert!(e.message.starts_with("Too many declined open requests; retry after "), "{}", e.message);
        assert_eq!(p.count(), n);
        // Another connection is unaffected.
        *lock(&p.auto) = Some(true);
        c.ensure_open(2, &team(), Path::new("/d/new.md"), false, tok(), || {}).await.unwrap();
        assert_eq!(p.count(), n + 1);
    }

    #[tokio::test]
    async fn queue_withdraws_cancelled_requests_and_never_grants_after_cancel() {
        let (c, p, _) = setup(None);
        // B's approval sheet stays unanswered; A's path request waits behind it.
        let cb = c.clone();
        let b = tokio::spawn(async move { cb.ensure_approved(2, &team(), &claims(), tok()).await });
        let b_sheet = p.nth(0).await;
        let granted = Arc::new(AtomicBool::new(false));
        let (ca, ta, g) = (c.clone(), tok(), granted.clone());
        let ta2 = ta.clone();
        let a = tokio::spawn(async move { ca.ensure_open(1, &team(), Path::new("/d/a.md"), false, ta2, move || g.store(true, Ordering::SeqCst)).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(p.count(), 1, "A queued, not shown");
        ta.cancel(); // withdrawn while queued
        assert_eq!(a.await.unwrap().unwrap_err().code, ErrorCode::UserCancelled);
        b_sheet.click(true);
        b.await.unwrap().unwrap();
        assert_eq!(p.count(), 1, "the withdrawn request was never shown");
        // Withdrawn while shown: the sheet is dismissed; a late click records nothing.
        let (ca, ta, g) = (c.clone(), tok(), granted.clone());
        let ta2 = ta.clone();
        let a = tokio::spawn(async move { ca.ensure_open(1, &team(), Path::new("/d/a.md"), false, ta2, move || g.store(true, Ordering::SeqCst)).await });
        let a_sheet = p.nth(1).await;
        ta.cancel();
        assert_eq!(a.await.unwrap().unwrap_err().code, ErrorCode::UserCancelled);
        assert!(a_sheet.dismissed.load(Ordering::SeqCst));
        if let Some(f) = lock(&a_sheet.answer).take() {
            f(true); // a click that was already on its way
        }
        assert!(!granted.load(Ordering::SeqCst), "no grant after cancel");
        // Cancel and click racing: the click runs after the token is cancelled → nothing recorded.
        let (ca, ta, g) = (c.clone(), tok(), granted.clone());
        let ta2 = ta.clone();
        let a = tokio::spawn(async move { ca.ensure_open(3, &team(), Path::new("/d/b.md"), false, ta2, move || g.store(true, Ordering::SeqCst)).await });
        let sheet = p.nth(2).await;
        ta.cancel();
        sheet.click(true);
        a.await.unwrap().unwrap_err();
        assert!(!granted.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn budget_expiry_withdraws_without_backoff_for_approval() {
        let p = Arc::new(FakePresenter::default());
        let clock = Arc::new(FakeClock(AtomicU64::new(T0)));
        let c = Consent::new(Arc::new(p.clone()), clock).with_budget(Duration::from_millis(100));
        let e = c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NotApproved);
        assert!(e.message.contains("timed out"), "{}", e.message);
        assert!(p.nth(0).await.dismissed.load(Ordering::SeqCst));
        // No backoff: the next call is asked at once.
        *lock(&p.auto) = Some(true);
        c.ensure_approved(1, &team(), &claims(), tok()).await.unwrap();
        assert_eq!(p.count(), 2);
        // Path expiry → user_cancelled.
        *lock(&p.auto) = None;
        let e = c.ensure_open(1, &team(), Path::new("/d/a.md"), false, tok(), || panic!("granted")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::UserCancelled);
        assert!(e.message.contains("timed out"), "{}", e.message);
        // Expiry while queued (another sheet holds the turn the whole time): never shown.
        let held = c.queue.turn.lock().await;
        let n = p.count();
        let e = c.ensure_open(5, &team(), Path::new("/d/z.md"), false, tok(), || panic!("granted")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::UserCancelled);
        drop(held);
        assert_eq!(p.count(), n, "the queued request expired without a sheet");
    }

    /// Round 1 (R1-01, Codex's repro): a click that lands after the budget expired, before the
    /// timeout task ran, records nothing.
    #[tokio::test]
    async fn expired_click_before_the_timeout_task_runs_does_not_grant() {
        let p = Arc::new(FakePresenter::default());
        let clock = Arc::new(FakeClock(AtomicU64::new(T0)));
        let c = Arc::new(Consent::new(Arc::new(p.clone()), clock).with_budget(Duration::from_millis(50)));
        let granted = Arc::new(AtomicBool::new(false));
        let (cc, gg) = (c.clone(), granted.clone());
        let call = tokio::spawn(async move {
            cc.ensure_open(123, &team(), Path::new("/tmp/r1.md"), false, tok(), move || gg.store(true, Ordering::SeqCst)).await
        });
        let sheet = p.nth(0).await;
        // A native click can run while the async worker has not yet processed its expired timer.
        std::thread::sleep(Duration::from_millis(80));
        sheet.click(true);
        let result = call.await.unwrap();
        assert!(!granted.load(Ordering::SeqCst), "expired sheet recorded a grant; result={result:?}");
        assert!(result.is_err());
        // Same for an approval sheet.
        let c2 = Arc::new(Consent::new(Arc::new(p.clone()), Arc::new(FakeClock(AtomicU64::new(T0)))).with_budget(Duration::from_millis(50)));
        let cc = c2.clone();
        let call = tokio::spawn(async move { cc.ensure_approved(7, &team(), &claims(), tok()).await });
        let sheet = p.nth(1).await;
        std::thread::sleep(Duration::from_millis(80));
        sheet.click(true);
        assert_eq!(call.await.unwrap().unwrap_err().code, ErrorCode::NotApproved);
        *auto(&p) = Some(false);
        assert!(c2.ensure_approved(7, &team(), &claims(), tok()).await.is_err(), "not approved by the late click: asked again");
        assert_eq!(p.count(), 3);
    }


    /// Round 2 (R2-06): a decision that lands after its connection closed records nothing
    /// per-connection (no leak), and a late gate isn't stored.
    #[tokio::test]
    async fn decisions_after_disconnect_leave_no_per_connection_state() {
        let (c, p, _) = setup(None);
        let c2 = c.clone();
        let call = tokio::spawn(async move { c2.ensure_approved(1, &team(), &claims(), tok()).await });
        let sheet = p.nth(0).await;
        c.disconnected(1);
        sheet.click(false);
        call.await.unwrap().unwrap_err();
        let c3 = c.clone();
        let call = tokio::spawn(async move { c3.ensure_open(1, &team(), Path::new("/d/a.md"), false, tok(), || {}).await });
        p.nth(1).await.click(false);
        call.await.unwrap().unwrap_err();
        {
            let s = lock(&c.state);
            assert!(!s.per_conn.contains_key(&1) && s.path_backoff.is_empty() && s.path_declines.is_empty(), "per-connection state after disconnect");
        }
        assert!(!lock(&c.gates).contains_key(&1));
        // A call still arriving on the closed connection doesn't leave a gate behind.
        let gone = tok();
        gone.cancel();
        c.ensure_approved(1, &team(), &claims(), gone).await.unwrap_err();
        assert!(!lock(&c.gates).contains_key(&1), "gate stored for a closed connection");
    }


    #[tokio::test]
    async fn r3_allow_finishing_after_disconnect_cannot_reinsert_approval() {
        let (c, p, _) = setup(None);
        let cc = c.clone();
        let call = tokio::spawn(async move { cc.ensure_approved(333, &team(), &claims(), tok()).await });
        let sheet = p.nth(0).await;
        c.disconnected(333);
        sheet.click(true);
        let _ = call.await.unwrap();
        assert!(!lock(&c.state).per_conn.contains_key(&333), "late Allow reinserted a closed connection");
    }
}
