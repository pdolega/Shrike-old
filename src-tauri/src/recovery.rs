//! Crash recovery (#11): snapshots of the unsaved buffer in the app-support dir, never next to the
//! user's file.
//!
//! One file per document id, `<app_data_dir>/recovery/<id>.json` (dir 0700, files 0600), written
//! to a temp file in that dir and renamed over. Every ordering decision is made here, under one
//! mutex, so two writes completing in either order, or a write landing after a save or discard,
//! end the same way:
//! - a commit replaces a snapshot only for the same id and a greater generation, and only above
//!   the id's high-water;
//! - a discard (save succeeded, Don't Save, Reload, undo to clean, quit) raises the high-water and
//!   unlinks the file only if the generation on disk is at or below it, so a snapshot of edits
//!   typed during the save survives.
//!
//! Any snapshot on disk at launch is from a run that didn't exit cleanly (a clean exit discards the
//! open document's). [`take_recovery`] offers the newest one; see its doc for the others.
//!
//! Ownership: a page owns at most one id, the last it committed; committing another id discards
//! the previous one, so a page leaves at most one snapshot behind. When the page reloads (wry
//! reloads it after a content-process crash) its id is orphaned: the new page is offered it like
//! a crash snapshot, and a clean quit keeps it for the next launch unless it was recovered and
//! then saved or discarded. Each reload starts a new page epoch; a write the old page requested
//! that finishes after the reload is dropped (the crashed page's last completed snapshot is what
//! is offered), so it can never overwrite or block the new page's recovered document.
//!
//! One process per dir: [`Store::new`] takes an exclusive `flock` on `<dir>/.lock` for the
//! process lifetime. A process without it (a second instance, e.g. a dev build sharing the
//! identifier) keeps no snapshots at all: commits answer `unavailable`, discards and offers do
//! nothing.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::os::unix::io::AsRawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use rfd::{MessageButtons, MessageDialogResult};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Window};

use crate::grants::{recovery_file, Grants};
use crate::prompt::Dialogs;

/// Snapshot format version. A file with another version is never read (nor offered).
pub const VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone, Copy)]
pub enum Eol {
    #[serde(rename = "\n")]
    Lf,
    #[serde(rename = "\r\n")]
    CrLf,
    #[serde(rename = "\r")]
    Cr,
}

/// doc.ts `FileFormat`: how the `\n` text is encoded on save.
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone, Copy)]
pub struct Format {
    pub bom: bool,
    pub eol: Eol,
    pub mixed: bool,
}

/// What recovery restores. `version` and `saved_at` are set here on commit (whatever the webview
/// sent); `extra` is opaque (#13 sidecar state; null until then).
#[derive(Serialize, Deserialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default)]
    pub version: u32,
    pub id: String,
    /// Bumps on any persisted change (text or `extra`): orders snapshots of one id.
    pub generation: u64,
    /// The #8 text revision, restored as is.
    pub revision: u64,
    /// The editor's `\n`-only, BOM-free text.
    pub text: String,
    pub format: Format,
    /// Canonical path, or None for Untitled.
    pub path: Option<String>,
    /// #10 file identity from the last load or successful save.
    pub baseline: Option<String>,
    #[serde(default)]
    pub extra: serde_json::Value,
    /// Milliseconds since the epoch: which snapshot is newest.
    #[serde(default)]
    pub saved_at: u64,
}

#[derive(Serialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Committed {
    Written,
    /// At or below the id's high-water or the generation on disk, requested by a page that has
    /// since reloaded, or after quitting was approved: dropped.
    Stale,
    /// Another process holds the recovery dir: this one keeps no snapshots.
    Unavailable,
}

#[derive(Default, Debug)]
struct Entry {
    /// Highest generation saved or discarded: commits at or below it are dropped.
    high_water: Option<u64>,
    /// Generation of the file on disk (None: no file).
    on_disk: Option<u64>,
    /// Committed by this run: offered by it only once orphaned.
    live: bool,
    /// The current page's document: the last id it committed (at most one entry).
    owned: bool,
    /// Owned by a page that went away (webview content process crashed and reloaded): offered to
    /// the next page, and kept by a clean quit.
    orphaned: bool,
}

/// A snapshot written to its temp file, not yet renamed into place.
struct Prepared {
    id: String,
    file: PathBuf,
    generation: u64,
    /// Page epoch when the commit was requested.
    epoch: u64,
    tmp: tempfile::NamedTempFile,
}

/// Managed state. `dir` is None if the app-support dir couldn't be resolved (every call fails).
pub struct Store {
    dir: Option<PathBuf>,
    entries: Mutex<HashMap<String, Entry>>,
    /// The current page claimed its recovery offer.
    offered: AtomicBool,
    /// Earlier runs' snapshots were offered (once per process; later pages see only orphans).
    earlier_offered: AtomicBool,
    /// Page loads so far; changed only under the entries lock.
    epoch: AtomicU64,
    /// Quitting was approved ([`Store::close`]): every later commit is dropped.
    closed: AtomicBool,
    /// The held `flock` on `<dir>/.lock`; None: another process has the dir (or no dir).
    lock: Mutex<Option<fs::File>>,
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    before_job: Mutex<Option<Box<dyn Fn(&Store) + Send + Sync>>>,
}

const TEMP_PREFIX: &str = ".tmp";
const LOCK_FILE: &str = ".lock";

/// Exclusive, non-blocking `flock` on `<dir>/.lock` (dir created 0700 if needed). Released when the
/// file is closed, i.e. when the process exits, however it exits.
fn lock_dir(dir: &Path) -> Option<fs::File> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).ok()?;
    let f = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).mode(0o600).open(dir.join(LOCK_FILE)).ok()?;
    // SAFETY: flock on a descriptor we own; no memory is passed.
    (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0).then_some(f)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The one field [`Store::entry`] needs; the rest of the file is skipped.
#[derive(Deserialize)]
struct Header {
    generation: u64,
}

impl Store {
    /// Takes the dir's lock; if it got it, removes temp files a crash mid-write left (no other
    /// process uses the dir, so none is in flight).
    pub fn new(dir: Option<PathBuf>) -> Self {
        let lock = dir.as_deref().and_then(lock_dir);
        if lock.is_some() {
            for e in dir.as_deref().and_then(|d| fs::read_dir(d).ok()).into_iter().flatten().flatten() {
                if e.file_name().to_string_lossy().starts_with(TEMP_PREFIX) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        Store {
            dir,
            entries: Mutex::default(),
            offered: AtomicBool::new(false),
            earlier_offered: AtomicBool::new(false),
            epoch: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            lock: Mutex::new(lock),
            #[cfg(test)]
            before_job: Mutex::default(),
        }
    }

    /// This process holds the dir's lock.
    fn primary(&self) -> bool {
        self.lock.lock().unwrap_or_else(PoisonError::into_inner).is_some()
    }

    /// Runs at the start of a command's blocking job. Tests: whatever was set with
    /// `set_before_job` (e.g. a page reload landing between the invoke and the write).
    fn before_job(&self) {
        #[cfg(test)]
        if let Some(f) = self.before_job.lock().unwrap().as_ref() {
            f(self);
        }
    }

    #[cfg(test)]
    pub fn set_before_job(&self, f: impl Fn(&Store) + Send + Sync + 'static) {
        *self.before_job.lock().unwrap() = Some(Box::new(f));
    }

    /// Test hook: what this process exiting does to the dir's lock.
    #[cfg(test)]
    pub fn release_lock(&self) {
        self.lock.lock().unwrap().take();
    }

    /// The current page epoch (captured when a commit is requested).
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    fn entries(&self) -> MutexGuard<'_, HashMap<String, Entry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn dir(&self) -> Result<&Path, String> {
        self.dir.as_deref().ok_or_else(|| "Recovery folder unavailable.".to_owned())
    }

    fn file(&self, id: &str) -> Result<PathBuf, String> {
        recovery_file(self.dir()?, id)
    }

    /// The id's entry, loading `on_disk` from its file the first time (a snapshot left by an
    /// earlier run). A file that is there but unreadable counts as generation 0: any commit
    /// replaces it and any discard removes it.
    fn entry<'a>(map: &'a mut HashMap<String, Entry>, id: &str, file: &Path) -> &'a mut Entry {
        map.entry(id.to_owned()).or_insert_with(|| {
            let on_disk = match fs::read(file) {
                Ok(bytes) => Some(serde_json::from_slice::<Header>(&bytes).map_or(0, |h| h.generation)),
                Err(_) => None,
            };
            Entry { on_disk, ..Entry::default() }
        })
    }

    /// Commit `s` (see the module doc for when it is dropped).
    #[cfg(test)]
    pub fn commit(&self, s: Snapshot) -> Result<Committed, String> {
        self.commit_at(s, self.epoch())
    }

    /// [`Store::commit`] for a request made during page epoch `epoch`.
    pub fn commit_at(&self, s: Snapshot, epoch: u64) -> Result<Committed, String> {
        if !self.primary() {
            return Ok(Committed::Unavailable);
        }
        let p = self.prepare(s, epoch)?;
        self.finish(p)
    }

    /// The slow half, outside the lock: serialize and write a temp file in the recovery dir.
    fn prepare(&self, mut s: Snapshot, epoch: u64) -> Result<Prepared, String> {
        let file = self.file(&s.id)?;
        let dir = self.dir()?;
        let fail = |e: io::Error| format!("Could not write recovery snapshot: {e}");
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(fail)?;
        // `mode` applies only when creating; tighten a dir that already existed.
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(fail)?;
        s.version = VERSION;
        s.saved_at = now_ms();
        let bytes = serde_json::to_vec(&s).map_err(|e| format!("Could not encode recovery snapshot: {e}"))?;
        // NamedTempFile is created 0600; the rename keeps that mode.
        let mut tmp = tempfile::Builder::new().prefix(TEMP_PREFIX).tempfile_in(dir).map_err(fail)?;
        tmp.write_all(&bytes).map_err(fail)?;
        tmp.as_file().sync_all().map_err(fail)?;
        Ok(Prepared { id: s.id, file, generation: s.generation, epoch, tmp })
    }

    /// The decision and the rename, under the lock. A dropped commit's temp file is removed.
    fn finish(&self, p: Prepared) -> Result<Committed, String> {
        let file = &p.file;
        let mut map = self.entries();
        // Closed, or the page that asked has reloaded since: the temp file is removed on drop.
        if self.closed.load(Ordering::SeqCst) || p.epoch != self.epoch() {
            return Ok(Committed::Stale);
        }
        let e = Self::entry(&mut map, &p.id, file);
        let above = |mark: Option<u64>| mark.is_none_or(|m| p.generation > m);
        if !above(e.high_water) || !above(e.on_disk) {
            return Ok(Committed::Stale);
        }
        p.tmp.persist(file).map_err(|e| format!("Could not write recovery snapshot: {}", e.error))?;
        e.on_disk = Some(p.generation);
        e.live = true;
        e.orphaned = false;
        self.own(&mut map, &p.id)?;
        Ok(Committed::Written)
    }

    /// `id` (an entry in `map`) becomes the current page's. If the page owned another id, it moved
    /// on to another document: the previous one is done for good.
    fn own(&self, map: &mut HashMap<String, Entry>, id: &str) -> Result<(), String> {
        let previous = map.iter().find(|(k, e)| e.owned && *k != id).map(|(k, _)| k.clone());
        map.get_mut(id).expect("entry exists").owned = true;
        if let Some(prev) = previous {
            let prev_file = self.file(&prev)?;
            let e = map.get_mut(&prev).expect("found above");
            e.owned = false;
            Self::release(e, &prev_file, u64::MAX, true)?;
        }
        Ok(())
    }

    /// Raise `e`'s high-water to `high_water` and, if `delete`, delete its file if at or below it.
    fn release(e: &mut Entry, file: &Path, high_water: u64, delete: bool) -> Result<(), String> {
        e.high_water = Some(e.high_water.map_or(high_water, |m| m.max(high_water)));
        if delete && e.on_disk.is_some_and(|g| g <= high_water) {
            match fs::remove_file(file) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(format!("Could not delete recovery snapshot: {err}")),
            }
            e.on_disk = None;
        }
        Ok(())
    }

    /// Everything of `id` up to `high_water` is saved or dropped: raise the high-water, and delete
    /// the snapshot if its generation is at or below it.
    pub fn discard(&self, id: &str, high_water: u64) -> Result<(), String> {
        if !self.primary() {
            return Ok(());
        }
        let file = self.file(id)?;
        let mut map = self.entries();
        Self::release(Self::entry(&mut map, id, &file), &file, high_water, true)
    }

    /// The page that asked during `epoch` installed the recovered `id` (its Save/Don't Save guard
    /// passed and the load succeeded): `id` is that page's even before its first commit, so a
    /// reload orphans and re-offers it — exactly as a commit would make it the page's, including
    /// releasing the document it replaced. A page that reloaded since: nothing.
    /// `generation`: the snapshot's (an id not seen yet isn't read again).
    pub fn adopt(&self, id: &str, generation: u64, epoch: u64) -> Result<(), String> {
        if !self.primary() {
            return Ok(());
        }
        self.file(id)?;
        let mut map = self.entries();
        if epoch != self.epoch() {
            return Ok(());
        }
        // Its `orphaned` flag stays: this page was offered already, and a reload sets it anyway.
        map.entry(id.to_owned()).or_insert_with(|| Entry { on_disk: Some(generation), ..Entry::default() });
        self.own(&mut map, id)
    }

    /// Quitting was approved: delete the current page's snapshot (its document was saved or
    /// discarded; the frontend normally deleted it already) and drop all later commits. Under the
    /// lock, so a commit can't land in between. Orphaned snapshots (an earlier page's, not
    /// recovered) are kept for the next launch.
    pub fn close(&self) {
        let mut map = self.entries();
        self.closed.store(true, Ordering::SeqCst);
        for (id, e) in map.iter_mut().filter(|(_, e)| e.owned) {
            if let Ok(file) = self.file(id) {
                let _ = Self::release(e, &file, u64::MAX, true);
            }
        }
    }

    /// A page is (re)loading: the previous page's id is orphaned. The new page is offered recovery
    /// again only if this orphaned something (and then only orphans: earlier runs' snapshots are
    /// offered once per process).
    pub fn page_loaded(&self) {
        let mut map = self.entries();
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let mut orphaned = false;
        for e in map.values_mut().filter(|e| e.owned) {
            e.owned = false;
            e.orphaned = true;
            orphaned = true;
        }
        if orphaned {
            self.offered.store(false, Ordering::SeqCst);
        }
    }

    /// What [`take_recovery`] offers: nothing without the dir's lock, or if this page was offered
    /// already; the newest snapshot not committed by this run (or orphaned) the first time per
    /// process, then only this run's orphans.
    pub fn offer(&self) -> Option<Snapshot> {
        // Once per page.
        if !self.primary() || self.offered.swap(true, Ordering::SeqCst) {
            return None;
        }
        let orphans_only = self.earlier_offered.swap(true, Ordering::SeqCst);
        self.newest_where(orphans_only)
    }

    /// The newest readable snapshot of the current format not committed by this run (or orphaned).
    #[cfg(test)]
    pub fn newest(&self) -> Option<Snapshot> {
        self.newest_where(false)
    }

    /// [`Store::newest`], among this run's orphans only if `orphans_only`.
    fn newest_where(&self, orphans_only: bool) -> Option<Snapshot> {
        let dir = self.dir.as_deref()?;
        let mut best: Option<Snapshot> = None;
        for entry in fs::read_dir(dir).ok()?.flatten() {
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")).filter(|id| recovery_file(dir, id).is_ok()) else {
                continue;
            };
            let skip = match self.entries().get(id) {
                Some(e) => !e.orphaned && (e.live || orphans_only),
                None => orphans_only,
            };
            if skip {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else { continue };
            // `version` defaults to 0 when missing: only this format's files are read.
            let Ok(s) = serde_json::from_slice::<Snapshot>(&bytes) else { continue };
            if s.version != VERSION || s.id != id {
                continue;
            }
            if best.as_ref().is_none_or(|b| (s.saved_at, s.generation) > (b.saved_at, b.generation)) {
                best = Some(s);
            }
        }
        best
    }
}

const RECOVER: &str = "Recover";
const DISCARD: &str = "Discard";

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Choice {
    Recover,
    Discard,
    /// Any other end of the dialog: nothing restored, nothing deleted (offered again next launch).
    Keep,
}

/// NSAlert's first button is the default (Return).
fn buttons() -> MessageButtons {
    MessageButtons::OkCancelCustom(RECOVER.into(), DISCARD.into())
}

/// Fails closed: only an explicit click acts.
fn choice(result: &MessageDialogResult) -> Choice {
    match result {
        MessageDialogResult::Custom(label) if label == RECOVER => Choice::Recover,
        MessageDialogResult::Custom(label) if label == DISCARD => Choice::Discard,
        _ => Choice::Keep,
    }
}

fn text(s: &Snapshot) -> (String, String) {
    let name = s.path.as_deref().map_or("Untitled", |p| p.rsplit('/').next().unwrap_or(p));
    let place = s.path.as_deref().map_or_else(|| "a new document".to_owned(), |p| p.to_owned());
    (
        format!("Shrike didn't quit normally. Recover your unsaved changes to “{name}”?"),
        format!("The changes were to {place}. Discard deletes them."),
    )
}

/// Acts on the user's choice. Recover: the original path is granted again (the user chose this
/// document); the snapshot stays on disk until saved or discarded.
/// The page takes the id only once it installed the snapshot (`recovery_adopt`).
fn resolve(store: &Store, grants: &Grants, s: Snapshot, choice: Choice) -> Result<Option<Snapshot>, String> {
    match choice {
        Choice::Recover => {
            if let Some(p) = &s.path {
                grants.grant_recovered(Path::new(p));
            }
            Ok(Some(s))
        }
        Choice::Discard => store.discard(&s.id, s.generation).map(|()| None),
        Choice::Keep => Ok(None),
    }
}

/// Commit a snapshot of the open document. Its path must be one this run has a grant for, so a
/// snapshot can't name a file the user never opened or saved here; snapshots under any other id
/// don't survive a clean exit ([`Store::close`]).
#[tauri::command]
pub async fn recovery_commit<R: Runtime>(app: AppHandle<R>, snapshot: Snapshot) -> Result<Committed, String> {
    if let Some(p) = &snapshot.path {
        if !app.state::<Grants>().is_granted(Path::new(p)) {
            return Err(format!("Recovery snapshot refused: no access to {p}."));
        }
    }
    // The epoch of the page asking, taken before any wait: if it reloads before the write runs,
    // the write is the old page's (and dropped).
    let epoch = app.state::<Store>().epoch();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        store.before_job();
        store.commit_at(snapshot, epoch)
    })
        .await
        .map_err(|e| format!("Could not write recovery snapshot: {e}"))?
}

/// The page installed recovered snapshot `id` (see [`Store::adopt`]). The page's epoch is taken at
/// invocation, like a commit's.
#[tauri::command]
pub async fn recovery_adopt<R: Runtime>(app: AppHandle<R>, id: String, generation: u64) -> Result<(), String> {
    let epoch = app.state::<Store>().epoch();
    tauri::async_runtime::spawn_blocking(move || {
        let store = app.state::<Store>();
        store.before_job();
        store.adopt(&id, generation, epoch)
    })
        .await
        .map_err(|e| format!("Could not record the recovered document: {e}"))?
}

#[tauri::command]
pub async fn recovery_discard<R: Runtime>(app: AppHandle<R>, id: String, high_water: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Store>().discard(&id, high_water))
        .await
        .map_err(|e| format!("Could not delete recovery snapshot: {e}"))?
}

/// At each page's boot: if [`Store::offer`] finds a snapshot from a run that didn't exit cleanly
/// (or from a page that crashed in this run), ask (sheet on `window`) whether to recover it.
/// Single-document app: only the newest is offered; any others stay on disk and are offered,
/// newest first, by later launches (never deleted unasked).
#[tauri::command]
pub async fn take_recovery<R: Runtime>(app: AppHandle<R>, window: Window<R>) -> Result<Option<Snapshot>, String> {
    let a = app.clone();
    let found = tauri::async_runtime::spawn_blocking(move || a.state::<Store>().offer())
        .await
        .map_err(|e| format!("Could not read recovery snapshots: {e}"))?;
    let Some(s) = found else { return Ok(None) };
    let (title, detail) = text(&s);
    let shown = app.state::<Dialogs>().0.show(&window, title, &detail, buttons());
    let choice = choice(&shown.await);
    resolve(&app.state::<Store>(), &app.state::<Grants>(), s, choice)
}

/// `<app_data_dir>/recovery`.
pub fn store_dir_for<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("recovery"))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::prompt::{Dialog, Parent, Shown};
    use std::os::unix::fs::MetadataExt;
    use std::sync::Arc;

    const ID: &str = "0b9e2b4c-6d1f-4c8e-9a51-2f0d6c1e7a33";

    pub(crate) fn snap(id: &str, generation: u64, text: &str) -> Snapshot {
        Snapshot {
            version: 0,
            id: id.into(),
            generation,
            revision: generation,
            text: text.into(),
            format: Format { bom: false, eol: Eol::Lf, mixed: false },
            path: None,
            baseline: None,
            extra: serde_json::Value::Null,
            saved_at: 0,
        }
    }

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(Some(d.path().join("recovery")));
        (d, s)
    }

    /// A new run (fresh process state) against the same dir.
    fn relaunch(s: &Store) -> Store {
        s.release_lock(); // that process is gone: its lock with it
        Store::new(s.dir.clone())
    }

    fn on_disk(s: &Store, id: &str) -> Option<Snapshot> {
        let bytes = fs::read(s.file(id).unwrap()).ok()?;
        Some(serde_json::from_slice(&bytes).unwrap())
    }

    fn files(s: &Store) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(s.dir().unwrap())
            .map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != LOCK_FILE).collect())
            .unwrap_or_default();
        v.sort();
        v
    }

    #[test]
    fn commit_writes_versioned_0600_file_in_0700_dir_and_roundtrips() {
        let (_d, s) = store();
        let mut x = snap(ID, 3, "a\nb\n");
        x.format = Format { bom: true, eol: Eol::CrLf, mixed: true };
        x.path = Some("/d/a.md".into());
        x.baseline = Some("1:2:3.000000004:5".into());
        x.extra = serde_json::json!({ "opaque": [1, 2] });
        assert_eq!(s.commit(x.clone()).unwrap(), Committed::Written);
        let got = on_disk(&s, ID).unwrap();
        assert_eq!(got.version, VERSION);
        assert!(got.saved_at > 0);
        assert_eq!(Snapshot { version: 0, saved_at: 0, ..got.clone() }, x);
        let json: serde_json::Value = serde_json::from_slice(&fs::read(s.file(ID).unwrap()).unwrap()).unwrap();
        assert_eq!(json["format"]["eol"], "\r\n");
        assert_eq!(json["version"], 1);
        assert_eq!(fs::metadata(s.file(ID).unwrap()).unwrap().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(s.dir().unwrap()).unwrap().mode() & 0o777, 0o700);
        assert_eq!(files(&s), [format!("{ID}.json")], "no temp file left");
    }

    #[test]
    fn existing_dir_is_tightened_to_0700() {
        let (_d, s) = store();
        fs::create_dir_all(s.dir().unwrap()).unwrap();
        fs::set_permissions(s.dir().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        s.commit(snap(ID, 1, "x")).unwrap();
        assert_eq!(fs::metadata(s.dir().unwrap()).unwrap().mode() & 0o777, 0o700);
    }

    #[test]
    fn newer_generation_replaces_older_and_equal_or_older_is_stale() {
        let (_d, s) = store();
        assert_eq!(s.commit(snap(ID, 2, "two")).unwrap(), Committed::Written);
        assert_eq!(s.commit(snap(ID, 2, "two again")).unwrap(), Committed::Stale);
        assert_eq!(s.commit(snap(ID, 1, "one")).unwrap(), Committed::Stale);
        assert_eq!(on_disk(&s, ID).unwrap().text, "two");
        assert_eq!(s.commit(snap(ID, 3, "three")).unwrap(), Committed::Written);
        assert_eq!(on_disk(&s, ID).unwrap().text, "three");
        assert_eq!(files(&s).len(), 1, "stale temp files removed");
    }

    #[test]
    fn reversed_completion_of_two_writes_keeps_the_newer() {
        let (_d, s) = store();
        let older = s.prepare(snap(ID, 4, "older"), s.epoch()).unwrap();
        let newer = s.prepare(snap(ID, 5, "newer"), s.epoch()).unwrap();
        assert_eq!(s.finish(newer).unwrap(), Committed::Written);
        assert_eq!(s.finish(older).unwrap(), Committed::Stale);
        assert_eq!(on_disk(&s, ID).unwrap().text, "newer");
        assert_eq!(files(&s), [format!("{ID}.json")]);
    }

    #[test]
    fn reversed_completion_from_two_threads() {
        let (_d, s) = store();
        let s = Arc::new(s);
        for round in 0..20u64 {
            let older = s.prepare(snap(ID, 2 * round + 1, "older"), s.epoch()).unwrap();
            let newer = s.prepare(snap(ID, 2 * round + 2, "newer"), s.epoch()).unwrap();
            let s2 = s.clone();
            let t = std::thread::spawn(move || s2.finish(newer).unwrap());
            let a = s.finish(older).unwrap();
            let b = t.join().unwrap();
            assert_eq!(on_disk(&s, ID).unwrap().generation, 2 * round + 2);
            assert!(b == Committed::Written, "{a:?} {b:?}");
        }
    }

    #[test]
    fn write_finishing_after_save_deleted_it_does_not_recreate_it() {
        let (_d, s) = store();
        s.commit(snap(ID, 1, "a")).unwrap();
        let late = s.prepare(snap(ID, 2, "ab"), s.epoch()).unwrap(); // snapshot of the text being saved
        s.discard(ID, 2).unwrap(); // the save succeeded at generation 2
        assert!(on_disk(&s, ID).is_none());
        assert_eq!(s.finish(late).unwrap(), Committed::Stale);
        assert!(files(&s).is_empty(), "{:?}", files(&s));
        // Below the high-water too.
        assert_eq!(s.commit(snap(ID, 1, "a")).unwrap(), Committed::Stale);
        // Edits after the save are kept.
        assert_eq!(s.commit(snap(ID, 3, "abc")).unwrap(), Committed::Written);
    }

    #[test]
    fn discard_does_not_delete_a_newer_snapshot() {
        // Edits typed during the save were committed at 6 before the save's discard at 4.
        let (_d, s) = store();
        s.commit(snap(ID, 6, "typed during save")).unwrap();
        s.discard(ID, 4).unwrap();
        assert_eq!(on_disk(&s, ID).unwrap().generation, 6);
        assert_eq!(s.commit(snap(ID, 5, "older")).unwrap(), Committed::Stale);
        s.discard(ID, 6).unwrap();
        assert!(on_disk(&s, ID).is_none());
    }

    #[test]
    fn high_water_only_rises() {
        let (_d, s) = store();
        s.discard(ID, 9).unwrap();
        s.discard(ID, 3).unwrap();
        assert_eq!(s.commit(snap(ID, 9, "x")).unwrap(), Committed::Stale);
        assert_eq!(s.commit(snap(ID, 10, "x")).unwrap(), Committed::Written);
    }

    #[test]
    fn discard_with_nothing_on_disk_is_fine_and_ids_are_independent() {
        let (_d, s) = store();
        s.discard(ID, 1).unwrap();
        let other = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(other, 1, "b")).unwrap();
        s.discard(ID, 100).unwrap();
        assert_eq!(on_disk(&s, other).unwrap().text, "b");
    }

    #[test]
    fn bad_ids_are_refused() {
        let (_d, s) = store();
        for id in ["", "../x", "a/b", "a.json", &"a".repeat(65), "a b"] {
            assert!(s.commit(snap(id, 1, "x")).is_err(), "{id:?}");
            assert!(s.discard(id, 1).is_err(), "{id:?}");
        }
        assert!(files(&s).is_empty());
    }

    #[test]
    fn no_dir_keeps_nothing() {
        let s = Store::new(None);
        assert_eq!(s.commit(snap(ID, 1, "x")).unwrap(), Committed::Unavailable);
        assert!(s.discard(ID, 1).is_ok());
        assert!(s.offer().is_none());
    }

    #[test]
    fn forced_termination_then_relaunch_offers_the_last_commit() {
        let (_d, s) = store();
        for g in 1..=50 {
            s.commit(snap(ID, g, &"x".repeat(g as usize))).unwrap();
        }
        assert!(s.newest().is_none(), "this run's own snapshot is never offered to it");
        drop(s.entries()); // no clean-exit path: just a new run against the same dir
        let next = relaunch(&s);
        let got = next.newest().unwrap();
        assert_eq!((got.id.as_str(), got.generation, got.text.len()), (ID, 50, 50));
        // The recovered document continues from its generation: its next edit replaces the file,
        // a replay of the same generation doesn't.
        assert_eq!(next.commit(snap(ID, 50, "replay")).unwrap(), Committed::Stale);
        assert_eq!(next.commit(snap(ID, 51, "edit after recovery")).unwrap(), Committed::Written);
        let after = relaunch(&next);
        assert_eq!(after.newest().unwrap().text, "edit after recovery");
        // Saved: nothing offered.
        after.discard(ID, 51).unwrap();
        assert!(relaunch(&after).newest().is_none());
    }

    #[test]
    fn relaunch_discard_uses_the_generation_on_disk() {
        let (_d, s) = store();
        s.commit(snap(ID, 7, "x")).unwrap();
        let next = relaunch(&s);
        next.discard(ID, 6).unwrap();
        assert!(on_disk(&next, ID).is_some());
        next.discard(ID, 7).unwrap();
        assert!(on_disk(&next, ID).is_none());
    }

    #[test]
    fn newest_picks_latest_and_skips_other_versions_and_garbage() {
        let (_d, s) = store();
        let a = "aaaaaaaa-0000-0000-0000-000000000000";
        let b = "bbbbbbbb-0000-0000-0000-000000000000";
        s.commit(snap(a, 1, "older")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let s = relaunch(&s); // a later run (one page owns one id)
        s.commit(snap(b, 1, "newer")).unwrap();
        let dir = s.dir().unwrap().to_path_buf();
        fs::write(dir.join("cccccccc-0000-0000-0000-000000000000.json"), b"{not json").unwrap();
        let mut future = serde_json::to_value(snap("dddddddd-0000-0000-0000-000000000000", 1, "v2")).unwrap();
        future["version"] = 2.into();
        future["savedAt"] = u64::MAX.into();
        fs::write(dir.join("dddddddd-0000-0000-0000-000000000000.json"), future.to_string()).unwrap();
        let mut renamed = snap(a, 1, "mismatched id");
        renamed.version = VERSION;
        renamed.saved_at = u64::MAX;
        fs::write(dir.join("eeeeeeee-0000-0000-0000-000000000000.json"), serde_json::to_vec(&renamed).unwrap()).unwrap();
        fs::write(dir.join(".tmpXYZ"), b"partial").unwrap();
        let next = relaunch(&s);
        assert_eq!(next.newest().unwrap().text, "newer");
        // The other stays for a later launch.
        next.discard(b, 1).unwrap();
        assert_eq!(relaunch(&next).newest().unwrap().text, "older");
    }

    #[test]
    fn unreadable_file_for_an_id_is_replaced_by_a_commit_and_removed_by_a_discard() {
        let (_d, s) = store();
        fs::create_dir_all(s.dir().unwrap()).unwrap();
        fs::write(s.file(ID).unwrap(), b"garbage").unwrap();
        assert_eq!(s.commit(snap(ID, 1, "x")).unwrap(), Committed::Written);
        fs::write(s.file(ID).unwrap(), b"garbage").unwrap();
        let next = relaunch(&s);
        next.discard(ID, 0).unwrap();
        assert!(on_disk(&next, ID).is_none());
    }

    /// Ends every dialog with `result`; records (title, buttons).
    struct Fake(MessageDialogResult, Arc<Mutex<Vec<(String, String)>>>);

    impl Dialog for Fake {
        fn show(&self, _: &dyn Parent, title: String, _: &str, buttons: MessageButtons) -> Shown {
            self.1.lock().unwrap().push((title, format!("{buttons:?}")));
            let r = self.0.clone();
            Box::pin(async move { r })
        }
    }

    /// take_recovery through the real IPC table, with the dialog ending in `result`.
    fn take(dir: &Path, grants: Grants, result: MessageDialogResult) -> (serde_json::Value, Vec<(String, String)>) {
        let shown = Arc::new(Mutex::new(Vec::new()));
        let builder = tauri::test::mock_builder()
            .manage(Dialogs(Box::new(Fake(result, shown.clone()))))
            .manage(grants)
            .manage(Store::new(Some(dir.to_path_buf())));
        let got = crate::ipc_test::invoke(builder, "take_recovery", serde_json::json!({})).unwrap();
        let shown = shown.lock().unwrap().clone();
        (got, shown)
    }

    #[test]
    fn take_recovery_prompt_fails_closed() {
        let (d, s) = store();
        let file = d.path().join("a.md");
        fs::write(&file, "on disk").unwrap();
        let file = fs::canonicalize(file).unwrap();
        let mut x = snap(ID, 3, "unsaved");
        x.path = Some(file.to_string_lossy().into_owned());
        s.commit(x).unwrap();
        s.release_lock(); // that run is over; each `take` below is a launch
        let dir = s.dir().unwrap();
        // Any end but an explicit click: nothing restored, nothing deleted.
        for other in [
            MessageDialogResult::Cancel,
            MessageDialogResult::Ok,
            MessageDialogResult::Custom("recover".into()),
            MessageDialogResult::Custom(String::new()),
        ] {
            let (got, shown) = take(dir, Grants::default(), other.clone());
            assert_eq!(got, serde_json::Value::Null, "{other:?}");
            assert_eq!(shown.len(), 1);
            assert!(shown[0].0.contains("“a.md”"), "{shown:?}");
            assert!(on_disk(&s, ID).is_some());
        }
        // Recover: the snapshot comes back, the path is granted, the file stays until saved.
        let grants = Grants::default();
        let resolved = resolve(&relaunch(&s), &grants, relaunch(&s).newest().unwrap(), Choice::Recover).unwrap().unwrap();
        assert_eq!((resolved.text.as_str(), resolved.generation), ("unsaved", 3));
        assert!(grants.is_granted(&file));
        assert!(on_disk(&s, ID).is_some());
        let (got, _) = take(dir, Grants::default(), MessageDialogResult::Custom(RECOVER.into()));
        assert_eq!(got["text"], "unsaved");
        assert_eq!(got["id"], ID);
        assert_eq!(got["format"]["eol"], "\n");
        // Discard: deleted.
        let (got, _) = take(dir, Grants::default(), MessageDialogResult::Custom(DISCARD.into()));
        assert_eq!(got, serde_json::Value::Null);
        assert!(on_disk(&s, ID).is_none());
        // Nothing left: no prompt.
        let (_, shown) = take(dir, Grants::default(), MessageDialogResult::Custom(RECOVER.into()));
        assert!(shown.is_empty());
    }

    #[test]
    fn close_deletes_the_pages_snapshot_and_drops_later_commits() {
        let (_d, s) = store();
        let earlier = "eeeeeeee-0000-0000-0000-000000000000";
        s.commit(snap(earlier, 1, "from an earlier run")).unwrap();
        let s = relaunch(&s);
        let planted = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 2, "open document")).unwrap();
        s.commit(snap(planted, 1, "planted")).unwrap();
        s.close();
        assert!(on_disk(&s, ID).is_none());
        assert!(on_disk(&s, planted).is_none());
        assert_eq!(on_disk(&s, earlier).unwrap().text, "from an earlier run", "not this run's: kept");
        assert_eq!(s.commit(snap(ID, 3, "late")).unwrap(), Committed::Stale);
        assert_eq!(files(&s), [format!("{earlier}.json")]);
    }

    #[test]
    fn a_page_owns_one_id_committing_another_discards_the_previous() {
        let (_d, s) = store();
        let planted = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 3, "open document")).unwrap();
        assert_eq!(s.commit(snap(planted, 1, "planted")).unwrap(), Committed::Written);
        assert!(on_disk(&s, ID).is_none(), "previous id discarded");
        assert_eq!(s.commit(snap(ID, 4, "late")).unwrap(), Committed::Stale, "for good");
        assert_eq!(files(&s), [format!("{planted}.json")]);
        // Same id again (Reload keeps it): nothing discarded.
        s.commit(snap(planted, 2, "planted 2")).unwrap();
        assert_eq!(on_disk(&s, planted).unwrap().text, "planted 2");
    }

    #[test]
    fn page_reload_orphans_its_snapshot_offers_it_and_a_clean_quit_keeps_it() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "before the content process crashed")).unwrap();
        assert!(s.offer().is_none(), "its own snapshot isn't offered to the page");
        s.page_loaded(); // wry reloads the page
        let offered = s.offer().expect("the new page is offered recovery");
        assert_eq!((offered.id.as_str(), offered.generation), (ID, 5));
        // Recover → restored with its id; the snapshot stays until saved or discarded.
        let got = resolve(&s, &Grants::default(), offered, Choice::Recover).unwrap().unwrap();
        assert_eq!(got.text, "before the content process crashed");
        assert!(on_disk(&s, ID).is_some());
        // The new page edits it: it owns the id again, and its commit continues past it.
        assert_eq!(s.commit(snap(ID, 6, "edited after recovery")).unwrap(), Committed::Written);
        assert!(s.newest().is_none(), "the page's own snapshot again: never offered to it");
        s.close();
        assert!(on_disk(&s, ID).is_none(), "owned again: a clean quit deletes it");
    }

    #[test]
    fn orphan_not_recovered_survives_close_while_the_new_pages_own_snapshot_goes() {
        let (_d, s) = store();
        let fresh = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 5, "crashed page")).unwrap();
        s.page_loaded();
        assert!(s.offer().is_some()); // offered, user chose Keep (or Escape)
        s.commit(snap(fresh, 1, "new page's document")).unwrap();
        assert!(on_disk(&s, ID).is_some(), "an orphan isn't owned by the new page: not discarded");
        s.close();
        assert!(on_disk(&s, fresh).is_none());
        assert_eq!(relaunch(&s).newest().unwrap().text, "crashed page");
    }

    #[test]
    fn epoch_old_page_write_finishing_after_reload_is_dropped_its_last_completed_one_offered() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "before crash")).unwrap();
        let pending = s.prepare(snap(ID, 6, "latest before crash"), s.epoch()).unwrap();
        s.page_loaded();
        assert_eq!(s.finish(pending).unwrap(), Committed::Stale);
        assert_eq!(files(&s), [format!("{ID}.json")], "no rename, temp removed");
        assert_eq!(s.offer().unwrap().text, "before crash");
    }

    #[test]
    fn epoch_last_completed_snapshot_survives_clean_quit() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "before crash")).unwrap();
        let pending = s.prepare(snap(ID, 6, "latest before crash"), s.epoch()).unwrap();
        s.page_loaded();
        s.finish(pending).unwrap();
        s.close();
        assert_eq!(relaunch(&s).newest().map(|x| x.text), Some("before crash".into()));
    }

    #[test]
    fn epoch_old_page_write_does_not_touch_the_new_pages_snapshot() {
        let (_d, s) = store();
        let fresh = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 5, "crashed page")).unwrap();
        let pending = s.prepare(snap(ID, 6, "crashed page latest"), s.epoch()).unwrap();
        let other = s.prepare(snap("22222222-0000-0000-0000-000000000000", 1, "old page, other id"), s.epoch()).unwrap();
        s.page_loaded();
        s.discard(ID, 5).unwrap(); // the new page discards the offered snapshot
        s.commit(snap(fresh, 1, "new page unsaved work")).unwrap();
        assert_eq!(s.finish(pending).unwrap(), Committed::Stale);
        assert_eq!(s.finish(other).unwrap(), Committed::Stale);
        assert_eq!(files(&s), [format!("{fresh}.json")]);
        s.close();
        assert!(files(&s).is_empty());
    }

    #[test]
    fn epoch_stale_page_never_overwrites_the_edited_recovery_of_the_same_id() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "last completed snapshot")).unwrap();
        let pending = s.prepare(snap(ID, 20, "old page text"), s.epoch()).unwrap();
        s.page_loaded();
        let recovered = resolve(&s, &Grants::default(), s.offer().unwrap(), Choice::Recover).unwrap().unwrap();
        assert_eq!(recovered.generation, 5);
        assert_eq!(s.commit(snap(ID, 6, "new page edited recovery")).unwrap(), Committed::Written);
        assert_eq!(s.finish(pending).unwrap(), Committed::Stale);
        assert_eq!(on_disk(&s, ID).unwrap().text, "new page edited recovery");
    }

    #[test]
    fn epoch_stale_write_after_the_offer_does_not_block_recovered_edits() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "last completed snapshot")).unwrap();
        let pending = s.prepare(snap(ID, 20, "old page text"), s.epoch()).unwrap();
        s.page_loaded();
        let recovered = resolve(&s, &Grants::default(), s.offer().unwrap(), Choice::Recover).unwrap().unwrap();
        s.finish(pending).unwrap();
        assert_eq!(s.commit(snap(ID, recovered.generation + 1, "edited")).unwrap(), Committed::Written);
    }

    #[test]
    fn commit_command_takes_the_epoch_at_invocation() {
        let (_d, s) = store();
        let dir = s.dir.clone().unwrap();
        s.release_lock();
        let store = Store::new(Some(dir.clone()));
        // The page reloads between the invoke and the blocking write.
        store.set_before_job(Store::page_loaded);
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(store);
        let body = serde_json::json!({ "snapshot": snap(ID, 1, "old page") });
        assert_eq!(crate::ipc_test::invoke(builder, "recovery_commit", body).unwrap(), "stale");
        assert!(!dir.join(format!("{ID}.json")).exists());
    }

    #[test]
    fn recovered_and_installed_id_is_owned_before_its_first_commit_so_a_reload_re_offers_it() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "crashed")).unwrap();
        s.page_loaded();
        let got = resolve(&s, &Grants::default(), s.offer().unwrap(), Choice::Recover).unwrap().unwrap();
        s.adopt(&got.id, got.generation, s.epoch()).unwrap(); // the frontend installed it
        assert!(s.offer().is_none());
        s.page_loaded(); // crashes again before any edit
        assert_eq!(s.offer().unwrap().text, "crashed");
        assert!(on_disk(&s, ID).is_some(), "adopting deletes nothing");
    }

    #[test]
    fn recover_cancelled_at_the_guard_keeps_the_offered_snapshot() {
        let (_d, s) = store();
        let typed = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 5, "crashed")).unwrap();
        s.page_loaded();
        let offered = s.offer().unwrap();
        s.commit(snap(typed, 1, "typed before the prompt")).unwrap();
        resolve(&s, &Grants::default(), offered, Choice::Recover).unwrap();
        // The Save/Don't Save guard was cancelled: no adopt. The typed doc keeps committing.
        s.commit(snap(typed, 2, "typed more")).unwrap();
        s.close();
        assert!(on_disk(&s, ID).is_some(), "not installed: kept for the next launch");
    }

    #[test]
    fn adopt_after_the_guard_replaces_the_typed_document() {
        let (_d, s) = store();
        let typed = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 5, "crashed")).unwrap();
        s.page_loaded();
        let offered = s.offer().unwrap();
        s.commit(snap(typed, 1, "typed, then Don't Save")).unwrap();
        resolve(&s, &Grants::default(), offered, Choice::Recover).unwrap();
        s.adopt(ID, 5, s.epoch()).unwrap();
        assert!(on_disk(&s, typed).is_none(), "the replaced document is done");
        assert_eq!(s.commit(snap(typed, 2, "late")).unwrap(), Committed::Stale);
        s.page_loaded();
        assert_eq!(s.offer().unwrap().text, "crashed");
    }

    #[test]
    fn adopt_from_a_page_that_reloaded_since_does_nothing() {
        let (_d, s) = store();
        s.commit(snap(ID, 5, "crashed")).unwrap();
        s.page_loaded();
        let offered = s.offer().unwrap();
        let epoch = s.epoch();
        s.page_loaded(); // nothing owned: no new offer
        s.adopt(&offered.id, offered.generation, epoch).unwrap();
        let fresh = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(fresh, 1, "next page's own")).unwrap();
        assert!(on_disk(&s, ID).is_some(), "not adopted, so not released by the next page's commit");
    }

    #[test]
    fn adopt_command_takes_the_epoch_at_invocation() {
        let fresh = "11111111-2222-3333-4444-555555555555";
        // `reload_before_job`: the page reloads between the invoke and the blocking job.
        let adopt_then_commit_fresh = |reload_before_job: bool| {
            let (d, s) = store();
            s.commit(snap(ID, 5, "crashed")).unwrap();
            let dir = s.dir.clone().unwrap();
            s.release_lock();
            let store = Store::new(Some(dir.clone()));
            store.page_loaded(); // the page that is offered ID
            if reload_before_job {
                store.set_before_job(Store::page_loaded);
            }
            let builder = tauri::test::mock_builder().manage(Grants::default()).manage(store);
            let body = serde_json::json!({ "id": ID, "generation": 5 });
            let (app, got) = crate::ipc_test::invoke_keeping(builder, "recovery_adopt", body);
            assert_eq!(got.unwrap(), serde_json::Value::Null);
            // The current page then commits its own document.
            app.state::<Store>().commit(snap(fresh, 1, "current page's")).unwrap();
            let kept = dir.join(format!("{ID}.json")).exists();
            drop(d);
            kept
        };
        assert!(!adopt_then_commit_fresh(false), "adopted, then replaced: released");
        assert!(adopt_then_commit_fresh(true), "the asking page was gone: not adopted, kept");
    }

    #[test]
    fn a_second_process_keeps_no_snapshots_and_touches_nothing() {
        let (_d, first) = store();
        first.commit(snap(ID, 1, "first process's open draft")).unwrap();
        let dir = first.dir().unwrap().to_path_buf();
        fs::write(dir.join(".tmpInFlight"), b"first process writing").unwrap();
        let second = Store::new(Some(dir.clone()));
        assert!(first.primary() && !second.primary());
        assert!(dir.join(".tmpInFlight").exists(), "no cleanup without the lock");
        assert!(second.offer().is_none());
        second.discard(ID, 1).unwrap();
        assert!(on_disk(&first, ID).is_some(), "not its snapshot to delete");
        let own = "33333333-0000-0000-0000-000000000000";
        assert_eq!(second.commit(snap(own, 1, "second's")).unwrap(), Committed::Unavailable);
        assert_eq!(files(&first), [".tmpInFlight".to_owned(), format!("{ID}.json")], "no file, no temp from the second");
        // The first exits while the second still runs: the next launch sees only the first's.
        first.release_lock();
        let next = Store::new(Some(dir.clone()));
        assert!(next.primary());
        assert_eq!(next.offer().unwrap().text, "first process's open draft");
        assert!(!dir.join(".tmpInFlight").exists());
        assert!(dir.join(LOCK_FILE).exists(), "the lock file isn't cleaned up or listed");
        // Adopting (or closing) there touches nothing either: the id stays the primary's.
        second.adopt(ID, 1, second.epoch()).unwrap();
        second.close();
        assert_eq!(on_disk(&next, ID).unwrap().text, "first process's open draft");
        // A secondary started while the first was primary stays without snapshots.
        assert_eq!(second.commit(snap(own, 2, "still second's")).unwrap(), Committed::Unavailable);
    }

    #[test]
    fn earlier_runs_snapshots_are_offered_once_per_process_reloads_offer_only_orphans() {
        let (_d, s) = store();
        let earlier = "eeeeeeee-0000-0000-0000-000000000000";
        s.commit(snap(earlier, 1, "earlier run")).unwrap();
        let s = relaunch(&s);
        assert_eq!(s.offer().unwrap().text, "earlier run"); // the user chose Keep
        assert!(s.offer().is_none(), "once per page");
        s.page_loaded(); // a reload with nothing to orphan: no new offer
        assert!(s.offer().is_none());
        s.commit(snap(ID, 1, "this run")).unwrap();
        s.page_loaded();
        // Make the earlier run's look newest: still not offered again.
        let mut e: serde_json::Value = serde_json::from_slice(&fs::read(s.file(earlier).unwrap()).unwrap()).unwrap();
        e["savedAt"] = u64::MAX.into();
        fs::write(s.file(earlier).unwrap(), e.to_string()).unwrap();
        assert_eq!(s.offer().unwrap().text, "this run"); // the user chose Keep again
        assert!(s.offer().is_none());
        // This page never committed: its reload orphans nothing, so no new offer of that orphan.
        s.page_loaded();
        assert!(s.offer().is_none());
    }

    #[test]
    fn temp_files_left_by_a_crash_are_removed_at_launch() {
        let (_d, s) = store();
        s.commit(snap(ID, 1, "x")).unwrap();
        let dir = s.dir().unwrap();
        fs::write(dir.join(".tmpAbC123"), b"whole document").unwrap();
        fs::write(dir.join("notes.txt"), b"not ours").unwrap();
        let next = relaunch(&s);
        assert_eq!(files(&next), [format!("{ID}.json"), "notes.txt".to_owned()]);
    }

    #[test]
    fn offered_once_per_page() {
        let (_d, s) = store();
        s.commit(snap(ID, 1, "x")).unwrap();
        let s = relaunch(&s);
        assert!(s.offer().is_some());
        assert!(s.offer().is_none());
    }

    #[test]
    fn prompt_text_and_buttons() {
        let (t, d) = text(&snap(ID, 1, "x"));
        assert!(t.contains("“Untitled”") && d.contains("a new document"), "{t} {d}");
        let mut x = snap(ID, 1, "x");
        x.path = Some("/d/notes.md".into());
        let (t, d) = text(&x);
        assert!(t.contains("“notes.md”") && d.contains("/d/notes.md"), "{t} {d}");
        assert_eq!(format!("{:?}", buttons()), format!("{:?}", MessageButtons::OkCancelCustom("Recover".into(), "Discard".into())));
    }

    #[test]
    fn recovered_path_whose_folder_is_gone_stays_addressable() {
        let g = Grants::default();
        let p = "/no/such/folder/a.md";
        g.grant_recovered(Path::new(p));
        assert!(g.is_granted(Path::new(p)));
    }

    #[test]
    fn commit_command_refuses_an_ungranted_path() {
        let (_d, s) = store();
        let dir = s.dir.clone().unwrap();
        s.release_lock(); // each IPC app below is a run of its own against the dir
        let mut x = snap(ID, 1, "x");
        x.path = Some("/etc/hosts".into());
        let body = serde_json::json!({ "snapshot": x });
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let err = crate::ipc_test::invoke(builder, "recovery_commit", body).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        assert!(!dir.join(format!("{ID}.json")).exists());
        // Untitled, and the document's own (granted) path, are fine.
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let body = serde_json::json!({ "snapshot": snap(ID, 1, "x") });
        assert_eq!(crate::ipc_test::invoke(builder, "recovery_commit", body).unwrap(), "written");
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let body = serde_json::json!({ "id": ID, "highWater": 1 });
        assert_eq!(crate::ipc_test::invoke(builder, "recovery_discard", body).unwrap(), serde_json::Value::Null);
        assert!(!dir.join(format!("{ID}.json")).exists());
    }



    #[test]
    fn v_adoption_cancelled_guard_preserves_the_offered_snapshot() {
        let (_d, s) = store();
        let typed = "11111111-2222-3333-4444-555555555555";
        s.commit(snap(ID, 5, "crashed work to recover")).unwrap();
        s.page_loaded();
        let offered = s.offer().unwrap();
        // The new page has typed in its Untitled doc, but its first autosave has not run.
        // take_recovery resolves Recover before controller.recover asks its Save guard.
        resolve(&s, &Grants::default(), offered, Choice::Recover).unwrap();
        // The frontend guard is cancelled: Untitled remains current. Its first timer now fires.
        assert_eq!(s.commit(snap(typed, 1, "typed before recovery prompt")).unwrap(), Committed::Written);
        assert_eq!(on_disk(&s, ID).map(|x| x.text), Some("crashed work to recover".into()));
    }
}
