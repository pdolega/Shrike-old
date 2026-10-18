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
//! then saved or discarded.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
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
    /// At or below the id's high-water or the generation on disk: dropped.
    Stale,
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
    generation: u64,
    tmp: tempfile::NamedTempFile,
}

/// Managed state. `dir` is None if the app-support dir couldn't be resolved (every call fails).
pub struct Store {
    dir: Option<PathBuf>,
    entries: Mutex<HashMap<String, Entry>>,
    offered: AtomicBool,
    /// Quitting was approved ([`Store::close`]): every later commit is dropped.
    closed: AtomicBool,
}

const TEMP_PREFIX: &str = ".tmp";

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Only the header fields a decision needs; the rest of the file is skipped.
#[derive(Deserialize)]
struct Header {
    version: u32,
    generation: u64,
}

impl Store {
    /// Removes temp files a crash mid-write left in `dir` (one run at a time: none is in flight).
    pub fn new(dir: Option<PathBuf>) -> Self {
        if let Some(entries) = dir.as_deref().and_then(|d| fs::read_dir(d).ok()) {
            for e in entries.flatten() {
                if e.file_name().to_string_lossy().starts_with(TEMP_PREFIX) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        Store { dir, entries: Mutex::default(), offered: AtomicBool::new(false), closed: AtomicBool::new(false) }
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
    pub fn commit(&self, s: Snapshot) -> Result<Committed, String> {
        let p = self.prepare(s)?;
        self.finish(p)
    }

    /// The slow half, outside the lock: serialize and write a temp file in the recovery dir.
    fn prepare(&self, mut s: Snapshot) -> Result<Prepared, String> {
        self.file(&s.id)?;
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
        Ok(Prepared { id: s.id, generation: s.generation, tmp })
    }

    /// The decision and the rename, under the lock. A dropped commit's temp file is removed.
    fn finish(&self, p: Prepared) -> Result<Committed, String> {
        let file = self.file(&p.id)?;
        let mut map = self.entries();
        if self.closed.load(Ordering::SeqCst) {
            return Ok(Committed::Stale);
        }
        let e = Self::entry(&mut map, &p.id, &file);
        let above = |mark: Option<u64>| mark.is_none_or(|m| p.generation > m);
        if !above(e.high_water) || !above(e.on_disk) {
            return Ok(Committed::Stale);
        }
        p.tmp.persist(&file).map_err(|e| format!("Could not write recovery snapshot: {}", e.error))?;
        e.on_disk = Some(p.generation);
        e.live = true;
        e.orphaned = false;
        let previous = map.iter().find(|(id, e)| e.owned && **id != p.id).map(|(id, _)| id.clone());
        map.get_mut(&p.id).expect("entry just used").owned = true;
        if let Some(prev) = previous {
            // The page moved on to another document: the previous one is done for good.
            let prev_file = self.file(&prev)?;
            let e = map.get_mut(&prev).expect("found above");
            e.owned = false;
            Self::release(e, &prev_file, u64::MAX)?;
        }
        Ok(Committed::Written)
    }

    /// Raise `e`'s high-water to `high_water` and delete its file if at or below it.
    fn release(e: &mut Entry, file: &Path, high_water: u64) -> Result<(), String> {
        e.high_water = Some(e.high_water.map_or(high_water, |m| m.max(high_water)));
        if e.on_disk.is_some_and(|g| g <= high_water) {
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
        let file = self.file(id)?;
        let mut map = self.entries();
        Self::release(Self::entry(&mut map, id, &file), &file, high_water)
    }

    /// Quitting was approved: delete the current page's snapshot (its document was saved or
    /// discarded, and the frontend deleted it already; this catches an id the page planted) and drop
    /// all later commits. Under the lock, so a commit can't land in between. Orphaned snapshots
    /// (an earlier page's, not recovered) are kept for the next launch.
    pub fn close(&self) {
        let mut map = self.entries();
        self.closed.store(true, Ordering::SeqCst);
        for (id, e) in map.iter_mut() {
            if e.owned && e.on_disk.is_some() {
                if let Ok(file) = self.file(id) {
                    if fs::remove_file(file).is_ok() {
                        e.on_disk = None;
                    }
                }
            }
        }
    }

    /// A page is (re)loading: the previous page's id is orphaned, and the new page may be offered
    /// recovery again.
    pub fn page_loaded(&self) {
        let mut map = self.entries();
        for e in map.values_mut().filter(|e| e.owned) {
            e.owned = false;
            e.orphaned = true;
        }
        self.offered.store(false, Ordering::SeqCst);
    }

    /// True the first time only: recovery is offered once per page.
    fn claim_offer(&self) -> bool {
        !self.offered.swap(true, Ordering::SeqCst)
    }

    /// The newest readable snapshot of the current format not committed by this run (or orphaned).
    pub fn newest(&self) -> Option<Snapshot> {
        let dir = self.dir.as_deref()?;
        let mut best: Option<Snapshot> = None;
        for entry in fs::read_dir(dir).ok()?.flatten() {
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")).filter(|id| recovery_file(dir, id).is_ok()) else {
                continue;
            };
            if self.entries().get(id).is_some_and(|e| e.live && !e.orphaned) {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else { continue };
            if !serde_json::from_slice::<Header>(&bytes).is_ok_and(|h| h.version == VERSION) {
                continue;
            }
            let Ok(s) = serde_json::from_slice::<Snapshot>(&bytes) else { continue };
            if s.id != id {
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
/// document) and returned in canonical form; the snapshot stays on disk until saved or discarded.
fn resolve(store: &Store, grants: &Grants, mut s: Snapshot, choice: Choice) -> Result<Option<Snapshot>, String> {
    match choice {
        Choice::Recover => {
            s.path = s.path.map(|p| grants.grant_recovered(&p));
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
    tauri::async_runtime::spawn_blocking(move || app.state::<Store>().commit(snapshot))
        .await
        .map_err(|e| format!("Could not write recovery snapshot: {e}"))?
}

#[tauri::command]
pub async fn recovery_discard<R: Runtime>(app: AppHandle<R>, id: String, high_water: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Store>().discard(&id, high_water))
        .await
        .map_err(|e| format!("Could not delete recovery snapshot: {e}"))?
}

/// Once per page load, at its launch: if a snapshot from a run that didn't exit cleanly (or from a
/// page that crashed in this run) is on disk, ask
/// (sheet on `window`) whether to recover it. Single-document app: only the newest is offered;
/// any others stay on disk and are offered, newest first, by later launches (never deleted unasked).
#[tauri::command]
pub async fn take_recovery<R: Runtime>(app: AppHandle<R>, window: Window<R>) -> Result<Option<Snapshot>, String> {
    if !app.state::<Store>().claim_offer() {
        return Ok(None);
    }
    let a = app.clone();
    let found = tauri::async_runtime::spawn_blocking(move || a.state::<Store>().newest())
        .await
        .map_err(|e| format!("Could not read recovery snapshots: {e}"))?;
    let Some(s) = found else { return Ok(None) };
    let (title, detail) = text(&s);
    let shown = app.state::<Dialogs>().0.show(&window, title, &detail, buttons());
    let choice = choice(&shown.await);
    resolve(&app.state::<Store>(), &app.state::<Grants>(), s, choice)
}

#[cfg(test)]
pub fn store_dir(s: &Store) -> Option<&Path> {
    s.dir.as_deref()
}

/// `<app_data_dir>/recovery`.
pub fn store_for<R: Runtime>(app: &AppHandle<R>) -> Store {
    Store::new(app.path().app_data_dir().ok().map(|d| d.join("recovery")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prompt::{Dialog, Parent, Shown};
    use std::os::unix::fs::MetadataExt;
    use std::sync::Arc;

    const ID: &str = "0b9e2b4c-6d1f-4c8e-9a51-2f0d6c1e7a33";

    fn snap(id: &str, generation: u64, text: &str) -> Snapshot {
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
        Store::new(s.dir.clone())
    }

    fn on_disk(s: &Store, id: &str) -> Option<Snapshot> {
        let bytes = fs::read(s.file(id).unwrap()).ok()?;
        Some(serde_json::from_slice(&bytes).unwrap())
    }

    fn files(s: &Store) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(s.dir().unwrap())
            .map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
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
        let older = s.prepare(snap(ID, 4, "older")).unwrap();
        let newer = s.prepare(snap(ID, 5, "newer")).unwrap();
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
            let older = s.prepare(snap(ID, 2 * round + 1, "older")).unwrap();
            let newer = s.prepare(snap(ID, 2 * round + 2, "newer")).unwrap();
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
        let late = s.prepare(snap(ID, 2, "ab")).unwrap(); // snapshot of the text being saved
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
    fn no_dir_fails() {
        let s = Store::new(None);
        assert!(s.commit(snap(ID, 1, "x")).is_err());
        assert!(s.discard(ID, 1).is_err());
        assert!(s.newest().is_none());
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
        assert_eq!(relaunch(&next).newest().unwrap().text, "edit after recovery");
        // Saved: nothing offered.
        next.discard(ID, 51).unwrap();
        assert!(relaunch(&next).newest().is_none());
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
        assert!(s.claim_offer());
        assert!(s.newest().is_none());
        s.page_loaded(); // wry reloads the page
        assert!(s.claim_offer(), "the new page is offered recovery");
        let offered = s.newest().unwrap();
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
        assert!(s.claim_offer()); // offered, user chose Keep (or Escape)
        s.commit(snap(fresh, 1, "new page's document")).unwrap();
        assert!(on_disk(&s, ID).is_some(), "an orphan isn't owned by the new page: not discarded");
        s.close();
        assert!(on_disk(&s, fresh).is_none());
        assert_eq!(relaunch(&s).newest().unwrap().text, "crashed page");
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
    fn offered_once_per_run() {
        let (_d, s) = store();
        assert!(s.claim_offer());
        assert!(!s.claim_offer());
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
        assert_eq!(g.grant_recovered(p), p);
        assert!(g.is_granted(Path::new(p)));
    }

    #[test]
    fn commit_command_refuses_an_ungranted_path() {
        let (_d, s) = store();
        let dir = s.dir.clone().unwrap();
        let mut x = snap(ID, 1, "x");
        x.path = Some("/etc/hosts".into());
        let body = serde_json::json!({ "snapshot": x });
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let err = crate::ipc_test::invoke(builder, "recovery_commit", body).unwrap_err();
        assert!(err.to_string().contains("no access"), "{err}");
        assert!(!dir.exists());
        // Untitled, and the document's own (granted) path, are fine.
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let body = serde_json::json!({ "snapshot": snap(ID, 1, "x") });
        assert_eq!(crate::ipc_test::invoke(builder, "recovery_commit", body).unwrap(), "written");
        let builder = tauri::test::mock_builder().manage(Grants::default()).manage(Store::new(Some(dir.clone())));
        let body = serde_json::json!({ "id": ID, "highWater": 1 });
        assert_eq!(crate::ipc_test::invoke(builder, "recovery_discard", body).unwrap(), serde_json::Value::Null);
        assert!(!dir.join(format!("{ID}.json")).exists());
    }
}
