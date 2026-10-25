//! Sidecar file for non-markdown state (#13, docs/specs/2026-10-19-sidecar-design.md):
//! `<dir>/.<filename>.shrike.json` beside the document, at a path derived only by grants.rs
//! (`grants::sidecar_of` from a checked document path, `grants::sidecar_file` for a canonical
//! one). The entries are opaque here; this module owns the envelope (format, version, hash of the
//! markdown it belongs to), the size cap, the mode rule, and the rule that a sidecar it can't read
//! is never overwritten or deleted.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions, Permissions};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

/// Largest sidecar read or written.
const SIDECAR_MAX: u64 = 8 * 1024 * 1024;
const FORMAT: &str = "shrike-sidecar";
const VERSION: u64 = 1;

/// FNV-1a 64 of the markdown bytes: which text a sidecar's offsets belong to. Stable across builds.
pub fn text_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("fnv1a64:{h:016x}")
}

/// A `textHash` as [`text_hash`] writes it: `fnv1a64:` and 16 lowercase hex digits.
fn valid_hash(h: &str) -> bool {
    h.strip_prefix("fnv1a64:").is_some_and(|d| d.len() == 16 && d.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// What was found at a sidecar path. Only `Loaded` carries entries into the editor.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum SidecarRead {
    None,
    Loaded { entries: Value },
    /// Ours (v1), but written for other markdown (edited outside Shrike): its entries, for the
    /// kinds that can re-anchor by their text (#16 dim); the frontend drops the rest.
    Stale { entries: Value },
    Unreadable { reason: String },
    Newer { version: u64 },
}

/// Read the sidecar at `path` for the markdown `text` (exact bytes). Never fails: problems are
/// `Unreadable`. A symlink or non-file there is never followed.
pub fn read(path: &Path, text: &[u8]) -> SidecarRead {
    read_open(path, &text_hash(text)).0
}

/// [`read`] of the sidecar beside the document at canonical path `doc` (path from
/// [`crate::grants::sidecar_file`]): what loading a document carries.
pub fn read_beside(doc: &Path, text: &[u8]) -> SidecarRead {
    match crate::grants::sidecar_file(doc) {
        Some(p) => read(&p, text),
        None => SidecarRead::Unreadable { reason: format!("{} has no sidecar path.", doc.display()) },
    }
}

/// [`read`] against an already computed `hash`, plus the descriptor it read when that was a
/// regular file (opened without following a symlink): a save works on exactly that file.
fn read_open(path: &Path, hash: &str) -> (SidecarRead, Option<File>) {
    let unreadable = |reason: String| (SidecarRead::Unreadable { reason }, None);
    let f = match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (SidecarRead::None, None),
        Err(e) if e.raw_os_error() == Some(libc::ELOOP) => return unreadable("it is a symlink".into()),
        // The document's name leaves no room for a sidecar name: there can't be one.
        Err(e) if e.raw_os_error() == Some(libc::ENAMETOOLONG) => return (SidecarRead::None, None),
        Err(e) => return unreadable(e.to_string()),
    };
    match f.metadata() {
        Ok(m) if !m.is_file() => return unreadable("it is not a regular file".into()),
        Ok(_) => {}
        Err(e) => return unreadable(e.to_string()),
    }
    let mut bytes = Vec::new();
    if let Err(e) = (&f).take(SIDECAR_MAX + 1).read_to_end(&mut bytes) {
        return unreadable(e.to_string());
    }
    if bytes.len() as u64 > SIDECAR_MAX {
        return unreadable("it is larger than 8 MiB".into());
    }
    (parse(&bytes, hash), Some(f))
}

fn parse(bytes: &[u8], text_hash: &str) -> SidecarRead {
    let unreadable = |reason: &str| SidecarRead::Unreadable { reason: reason.into() };
    let Ok(Value::Object(mut v)) = serde_json::from_slice::<Value>(bytes) else { return unreadable("it is not a JSON object") };
    if v.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return unreadable("it is not a Shrike sidecar");
    }
    match v.get("version").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(n) if n > VERSION => return SidecarRead::Newer { version: n },
        _ => return unreadable("it has no valid version"),
    }
    let Some(entries @ Value::Array(_)) = v.remove("entries") else { return unreadable("it has no entries list") };
    let Some(hash) = v.get("textHash").and_then(Value::as_str).filter(|h| valid_hash(h)) else {
        return unreadable("it has no valid textHash");
    };
    if hash != text_hash {
        return SidecarRead::Stale { entries };
    }
    SidecarRead::Loaded { entries }
}

/// Make the sidecar at `path` hold `entries` for the markdown `text` just written: written
/// atomically (temp + rename) with [`sidecar_mode`], or removed when `entries` is empty.
/// - A sidecar this build can't read (`Unreadable`, `Newer`) is never replaced or removed: with no
///   entries it is left as is, with entries this fails.
/// - A loaded sidecar already holding the same entries for `text` (by id, any order) is not
///   rewritten; its mode is only narrowed.
/// - A read-only one is never replaced (`files::write_at_mode`) or removed (an empty-state save
///   fails: its entries would come back on load — a stale one's dims re-anchor, #16).
pub fn write(path: &Path, entries: &[Value], text: &[u8], mode: u32) -> Result<(), String> {
    write_with(path, entries, text, mode, || {}, |f, p| f.set_permissions(p))
}

/// [`write`] with its test seams: `after_read` runs once the existing sidecar is classified;
/// `chmod` sets a descriptor's permissions (`fchmod`).
fn write_with(
    path: &Path,
    entries: &[Value],
    text: &[u8],
    mode: u32,
    after_read: impl FnOnce(),
    chmod: impl FnOnce(&File, Permissions) -> std::io::Result<()>,
) -> Result<(), String> {
    let shown = path.display();
    if !entries.is_empty() && name_too_long(path) {
        return Err(format!("The document's file name is too long to keep editor state beside it ({shown}). Rename it to save this state."));
    }
    let hash = text_hash(text);
    let (existing, file) = read_open(path, &hash);
    after_read();
    match &existing {
        // Already holds these entries for this text (a no-op save): nothing to write, so a
        // read-only sidecar doesn't fail it. Its mode is narrowed through the descriptor just
        // read; failing that (e.g. another user's file) doesn't fail the save.
        SidecarRead::Loaded { entries: Value::Array(on_disk) } if same_entries(on_disk, entries) => {
            if let Some(Err(e)) = file.as_ref().map(|f| narrow(f, mode, chmod)) {
                eprintln!("shrike: could not restrict the sidecar {shown}: {e}");
            }
            return Ok(());
        }
        SidecarRead::Newer { .. } | SidecarRead::Unreadable { .. } if entries.is_empty() => return Ok(()),
        SidecarRead::Newer { version } => {
            let why = format!("it was written by a newer Shrike (format version {version})");
            return Err(format!("The sidecar {shown} was not replaced: {why}. Move it aside and save again."));
        }
        SidecarRead::Unreadable { reason } => {
            return Err(format!("The sidecar {shown} was not replaced: {reason}. Move it aside and save again."));
        }
        SidecarRead::None | SidecarRead::Loaded { .. } | SidecarRead::Stale { .. } => {}
    }
    if entries.is_empty() {
        let read_only = file.as_ref().is_some_and(|f| f.metadata().is_ok_and(|m| m.permissions().readonly()));
        return match existing {
            SidecarRead::None => Ok(()),
            _ if !read_only => std::fs::remove_file(path).map_err(|e| format!("Could not remove the sidecar {shown}: {e}")),
            // Read-only: never removed. Its entries would come back on load — a loaded one's for
            // this very text, a stale one's dims re-anchored by their text (#16) — so the save
            // must not count.
            _ => Err(format!("The sidecar {shown} is read-only, so its entries could not be removed.")),
        };
    }
    let doc = serde_json::json!({ "format": FORMAT, "version": VERSION, "textHash": hash, "entries": entries });
    let json = serde_json::to_string_pretty(&doc).map_err(|e| format!("Could not encode the sidecar: {e}"))? + "\n";
    if json.len() as u64 > SIDECAR_MAX {
        return Err(format!("Could not save the sidecar {shown}: it would be larger than 8 MiB."));
    }
    crate::files::write_at_mode(path, &json, None, |existing| sidecar_mode(existing, mode))?
        .map_err(|_| format!("Could not save the sidecar {shown}"))?;
    Ok(())
}

/// The one mode rule: rw bits only, never looser than the document (`doc`) or than the existing
/// sidecar (None: a new one, also never looser than the umask allows, #20).
fn sidecar_mode(existing: Option<u32>, doc: u32) -> u32 {
    existing.unwrap_or_else(crate::umask::new_file_mode) & doc & 0o666
}

/// Narrow the open sidecar `f`'s mode to [`sidecar_mode`], if that is stricter: never loosens it,
/// never touches the content, never resolves a path.
fn narrow(f: &File, mode: u32, chmod: impl FnOnce(&File, Permissions) -> std::io::Result<()>) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let cur = f.metadata()?.permissions().mode() & 0o7777;
    let want = sidecar_mode(Some(cur), mode);
    if want == cur {
        return Ok(());
    }
    chmod(f, Permissions::from_mode(want))
}

/// One entry as the editor holds it after a load (frontend `parseEntries`): kind, v, range, data
/// (absent → null, numbers as JS numbers); other fields ignored, numbers compared by value.
type Normal<'a> = (&'a str, f64, f64, f64, Value);

/// `v` with every number, at any depth, as an f64 — what JavaScript's JSON.parse makes of it, so
/// `1.0` and `1` compare equal.
fn js_numbers(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().and_then(serde_json::Number::from_f64).map_or_else(|| v.clone(), Value::Number),
        Value::Array(a) => Value::Array(a.iter().map(js_numbers).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), js_numbers(x))).collect()),
        _ => v.clone(),
    }
}

/// Entries by id, later duplicates winning (as a load collapses them); None if any isn't an entry.
fn by_id(entries: &[Value]) -> Option<BTreeMap<&str, Normal<'_>>> {
    let mut out = BTreeMap::new();
    for e in entries {
        let num = |k: &str| e.get(k).and_then(Value::as_f64);
        let normal = (e.get("kind")?.as_str()?, num("v")?, num("from")?, num("to")?, js_numbers(e.get("data").unwrap_or(&Value::Null)));
        out.insert(e.get("id")?.as_str()?, normal);
    }
    Some(out)
}

/// The same entries by id and value, order-independent — the frontend's `entriesEqual` over what
/// a load of `on_disk` yields.
fn same_entries(on_disk: &[Value], sent: &[Value]) -> bool {
    matches!((by_id(on_disk), by_id(sent)), (Some(a), Some(b)) if a == b)
}

/// The sidecar name doesn't fit the file system's name limit (the document's name is 13 bytes
/// short of it).
fn name_too_long(path: &Path) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(e) if e.raw_os_error() == Some(libc::ENAMETOOLONG))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grants::tests::dir;
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    fn entries() -> Vec<Value> {
        vec![json!({ "id": "e1", "kind": "test", "v": 1, "from": 0, "to": 2, "data": { "x": [1, "y"] } })]
    }

    #[test]
    fn hash_is_fnv1a64() {
        assert_eq!(text_hash(b""), "fnv1a64:cbf29ce484222325");
        assert_eq!(text_hash(b"a"), "fnv1a64:af63dc4c8601ec8c");
        assert_ne!(text_hash(b"ab"), text_hash(b"ba"));
    }

    #[test]
    fn roundtrip_and_removal() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        assert_eq!(read(&p, b"text"), SidecarRead::None);
        write(&p, &[], b"text", 0o644).unwrap();
        assert!(!p.exists(), "no sidecar while state is empty");
        write(&p, &entries(), b"text", 0o644).unwrap();
        assert_eq!(read(&p, b"text"), SidecarRead::Loaded { entries: Value::Array(entries()) });
        let on_disk: Value = serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
        assert_eq!(on_disk["format"], "shrike-sidecar");
        assert_eq!(on_disk["version"], 1);
        assert_eq!(on_disk["textHash"], text_hash(b"text"));
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o644 & crate::umask::new_file_mode());
        write(&p, &[], b"text", 0o644).unwrap();
        assert!(!p.exists(), "emptied state removes it");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0, "no temp left");
    }

    #[test]
    fn other_markdown_is_stale_and_replaceable() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"old", 0o644).unwrap();
        assert_eq!(read(&p, b"new"), SidecarRead::Stale { entries: Value::Array(entries()) }, "entries delivered for re-anchoring (#16)");
        write(&p, &[], b"new", 0o644).unwrap();
        assert!(!p.exists(), "a stale sidecar is ours: removed");
        write(&p, &entries(), b"old", 0o644).unwrap();
        write(&p, &entries(), b"new", 0o644).unwrap();
        assert!(matches!(read(&p, b"new"), SidecarRead::Loaded { .. }));
    }

    fn unreadable(p: &Path) -> String {
        match read(p, b"t") {
            SidecarRead::Unreadable { reason } => reason,
            other => panic!("expected unreadable, got {other:?}"),
        }
    }

    #[test]
    fn corrupt_shapes_are_unreadable() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let hash = text_hash(b"t");
        for bad in [
            "{ not json".to_string(),
            "[]".to_string(),
            r#"{"version":1,"textHash":"x","entries":[]}"#.to_string(),
            format!(r#"{{"format":"shrike-sidecar","textHash":"{hash}","entries":[]}}"#),
            format!(r#"{{"format":"shrike-sidecar","version":0,"textHash":"{hash}","entries":[]}}"#),
            format!(r#"{{"format":"shrike-sidecar","version":1,"textHash":"{hash}","entries":{{}}}}"#),
        ] {
            fs::write(&p, &bad).unwrap();
            unreadable(&p);
        }
        fs::write(&p, format!(r#"{{"format":"shrike-sidecar","version":1,"textHash":"{hash}","entries":[]}}"#)).unwrap();
        assert_eq!(read(&p, b"t"), SidecarRead::Loaded { entries: json!([]) });
    }

    #[test]
    fn newer_version_is_reported() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        fs::write(&p, r#"{"format":"shrike-sidecar","version":7,"entries":"whatever"}"#).unwrap();
        assert_eq!(read(&p, b"t"), SidecarRead::Newer { version: 7 });
    }

    #[test]
    fn unreadable_or_newer_sidecar_is_never_replaced_or_removed() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        for content in ["{ corrupt", r#"{"format":"shrike-sidecar","version":2,"entries":[]}"#] {
            fs::write(&p, content).unwrap();
            write(&p, &[], b"t", 0o644).unwrap();
            assert_eq!(fs::read_to_string(&p).unwrap(), content, "empty state leaves it");
            let err = write(&p, &entries(), b"t", 0o644).unwrap_err();
            assert!(err.contains("not replaced") && err.contains("Move it aside"), "{err}");
            assert_eq!(fs::read_to_string(&p).unwrap(), content, "entries don't overwrite it");
        }
        let err = write(&p, &entries(), b"t", 0o644).unwrap_err();
        assert!(err.contains("newer Shrike (format version 2)"), "{err}");
    }

    #[test]
    fn symlink_at_sidecar_path_is_never_followed() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let target = dir.join("elsewhere.json");
        write(&target, &entries(), b"t", 0o644).unwrap(); // a valid sidecar, reached only via the link
        let before = fs::read_to_string(&target).unwrap();
        symlink(&target, &p).unwrap();
        assert!(unreadable(&p).contains("symlink"));
        assert!(write(&p, &entries(), b"t", 0o644).is_err());
        write(&p, &[], b"t", 0o644).unwrap();
        assert!(fs::symlink_metadata(&p).unwrap().file_type().is_symlink(), "link left in place");
        assert_eq!(fs::read_to_string(&target).unwrap(), before);
    }

    #[test]
    fn directory_at_sidecar_path_is_unreadable() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        fs::create_dir(&p).unwrap();
        assert!(unreadable(&p).contains("not a regular file"));
        assert!(write(&p, &entries(), b"t", 0o644).is_err());
    }

    #[test]
    fn size_cap_on_read_and_write() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let f = fs::File::create(&p).unwrap();
        f.set_len(SIDECAR_MAX + 1).unwrap();
        assert!(unreadable(&p).contains("larger than 8 MiB"));
        fs::remove_file(&p).unwrap();
        let big = vec![json!({ "id": "e", "kind": "k", "v": 1, "from": 0, "to": 0, "data": "x".repeat(SIDECAR_MAX as usize) })];
        let err = write(&p, &big, b"t", 0o644).unwrap_err();
        assert!(err.contains("larger than 8 MiB"), "{err}");
        assert!(!p.exists());
    }

    #[test]
    fn read_only_sidecar_fails_the_write() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"t", 0o644).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        let err = write(&p, &entries(), b"u", 0o644).unwrap_err();
        assert!(err.contains("read-only"), "{err}");
    }

    // --- Round 1. ---

    /// R1-01: a v1 envelope whose textHash is missing or malformed is unreadable (kept), not stale.
    #[test]
    fn malformed_text_hash_is_unreadable_and_preserved() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let entries = r#"[{"id":"important","kind":"alt","v":1,"from":0,"to":1,"data":"keep"}]"#;
        for hash in ["", r#","textHash":null"#, r#","textHash":42"#, r#","textHash":"fnv1a64:12""#, r#","textHash":"fnv1a64:zzzzzzzzzzzzzzzz""#, r#","textHash":"sha1:0123456789abcdef""#] {
            let raw = format!(r#"{{"format":"shrike-sidecar","version":1{hash},"entries":{entries}}}"#);
            fs::write(&p, &raw).unwrap();
            assert!(unreadable(&p).contains("textHash"), "{raw}");
            write(&p, &[], b"t", 0o644).unwrap();
            assert_eq!(fs::read_to_string(&p).unwrap(), raw, "empty save kept it");
            assert!(write(&p, &[json!({ "id": "replacement" })], b"t", 0o644).is_err());
            assert_eq!(fs::read_to_string(&p).unwrap(), raw, "non-empty save didn't replace it");
        }
    }

    /// Round-1 L3, refined in round 2 (L1) and by #16 round 1 (R1-01): a read-only sidecar is
    /// never removed, and an empty-state save over it fails — loaded (its entries would come
    /// back for this very text) or stale (its dims re-anchor on load).
    #[test]
    fn read_only_sidecar_is_never_removed_and_an_empty_save_over_it_fails() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"old", 0o644).unwrap();
        let before = fs::read_to_string(&p).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        let err = write(&p, &[], b"edited elsewhere", 0o644).unwrap_err();
        assert!(err.contains("read-only") && err.contains("could not be removed"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), before, "stale: left, and the save reports it");
        let err = write(&p, &[], b"old", 0o644).unwrap_err();
        assert!(err.contains("read-only") && err.contains("could not be removed"), "{err}");
        assert_eq!(fs::read_to_string(&p).unwrap(), before, "loaded: left, and the save reports it");
    }

    /// L4: a document name too long for a sidecar beside it: no sidecar on read, an honest error
    /// when there is state to save, nothing when there isn't.
    #[test]
    fn name_too_long_for_a_sidecar() {
        let (_d, dir) = dir();
        let doc = dir.join(format!("{}.md", "n".repeat(245)));
        fs::write(&doc, "t").unwrap(); // the document itself is a legal name
        let p = crate::grants::sidecar_file(&doc).unwrap();
        assert_eq!(read(&p, b"t"), SidecarRead::None);
        write(&p, &[], b"t", 0o644).unwrap();
        let err = write(&p, &entries(), b"t", 0o644).unwrap_err();
        assert!(err.contains("too long to keep editor state beside it") && !err.contains("Move it aside"), "{err}");
    }

    // --- Round 2. ---

    /// R2-02: an invalid digit anywhere in the hash makes it malformed (kept), not stale.
    #[test]
    fn invalid_hash_digit_at_each_position_is_unreadable_and_preserved() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        for position in 0..16 {
            let mut digits = b"0123456789abcdef".to_vec();
            digits[position] = b'z';
            let hash = format!("fnv1a64:{}", String::from_utf8(digits).unwrap());
            let raw = json!({ "format": "shrike-sidecar", "version": 1, "textHash": hash, "entries": [{ "id": "important", "data": "keep" }] }).to_string();
            fs::write(&p, &raw).unwrap();
            let status = read(&p, b"a");
            assert!(matches!(status, SidecarRead::Unreadable { .. }), "position {position}, hash {hash}: {status:?}");
            write(&p, &[], b"a", 0o600).unwrap();
            assert_eq!(fs::read_to_string(&p).unwrap(), raw);
            assert!(write(&p, &[json!({ "id": "replacement" })], b"a", 0o600).is_err());
            assert_eq!(fs::read_to_string(&p).unwrap(), raw);
        }
    }

    // --- Round 3. ---

    /// L1: saving exactly what a loaded sidecar already holds for this text writes nothing, so a
    /// read-only one doesn't fail a no-op save (nor does its mode change); changed entries are
    /// still refused.
    #[test]
    fn identical_save_over_a_loaded_sidecar_writes_nothing() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"t", 0o644).unwrap();
        let before = fs::read(&p).unwrap();
        let ino = fs::metadata(&p).unwrap().ino();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        write(&p, &entries(), b"t", 0o644).unwrap();
        let m = fs::metadata(&p).unwrap();
        assert_eq!((fs::read(&p).unwrap(), m.ino(), m.permissions().mode() & 0o777), (before.clone(), ino, 0o444), "untouched");
        // A private document still narrows the mode (never loosens), content untouched.
        write(&p, &entries(), b"t", 0o600).unwrap();
        let m = fs::metadata(&p).unwrap();
        assert_eq!((fs::read(&p).unwrap(), m.ino(), m.permissions().mode() & 0o777), (before, ino, 0o400));
        write(&p, &entries(), b"t", 0o666).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o400, "never loosened");
        let changed = vec![json!({ "id": "e1", "kind": "test", "v": 1, "from": 0, "to": 2, "data": "other" })];
        assert!(write(&p, &changed, b"t", 0o644).unwrap_err().contains("read-only"));
        // Same entries for other markdown (stale on disk) is a real change: refused too.
        assert!(write(&p, &entries(), b"u", 0o644).unwrap_err().contains("read-only"));
    }

    /// R3-03: replacing an existing executable sidecar keeps only rw bits.
    #[test]
    fn replacing_an_executable_sidecar_clears_execute_bits() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"a", 0o700).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
        let changed = vec![json!({ "id": "e1", "kind": "test", "v": 1, "from": 0, "to": 1, "data": "changed" })];
        write(&p, &changed, b"a", 0o700).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600, "rw bits only");
    }

    // --- Round 4. ---

    fn entry(id: &str, from: u64, data: Value) -> Value {
        json!({ "id": id, "kind": "test", "v": 1, "from": from, "to": from + 1, "data": data })
    }

    /// R4-01: narrowing goes through the descriptor the classification read opened, never a path:
    /// a symlink swapped in afterwards is not followed (its target's mode is unchanged).
    #[test]
    fn narrowing_never_follows_a_symlink_swapped_in_after_the_read() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let other = dir.join("ungranted.txt");
        let e = vec![entry("a", 0, json!("A"))];
        write(&p, &e, b"a", 0o644).unwrap();
        let moved = dir.join("moved.json");
        fs::write(&other, "someone else's file").unwrap();
        fs::set_permissions(&other, fs::Permissions::from_mode(0o644)).unwrap();
        let swap = || {
            fs::rename(&p, &moved).unwrap(); // the file that was read, still open
            symlink(&other, &p).unwrap();
        };
        write_with(&p, &e, b"a", 0o600, swap, |f, perm| f.set_permissions(perm)).unwrap();
        assert_eq!(fs::metadata(&other).unwrap().permissions().mode() & 0o777, 0o644, "symlink target untouched");
        assert_eq!(fs::metadata(&moved).unwrap().permissions().mode() & 0o777, 0o600, "the file that was read was narrowed");
    }

    /// L R4-3: a narrowing failure (EPERM on another user's sidecar) doesn't fail a no-op save.
    #[test]
    fn failed_narrowing_on_a_no_op_save_is_not_an_error() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let e = vec![entry("a", 0, json!("A"))];
        write(&p, &e, b"a", 0o644).unwrap();
        let before = fs::read(&p).unwrap();
        let eperm = |_: &File, _: Permissions| Err(std::io::Error::from_raw_os_error(libc::EPERM));
        write_with(&p, &e, b"a", 0o600, || {}, eperm).unwrap();
        assert_eq!(fs::read(&p).unwrap(), before);
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o644 & crate::umask::new_file_mode());
    }

    /// R4-02: the no-op check compares by id and value, order-independent, over what a load yields.
    #[test]
    fn no_op_check_is_by_id_and_load_normalized() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let (a, b) = (entry("a", 0, json!("A")), entry("b", 1, json!({ "k": [1, 2] })));
        write(&p, &[a.clone(), b.clone()], b"ab", 0o644).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        write(&p, &[b.clone(), a.clone()], b"ab", 0o644).expect("reordered (update + undo): still a no-op");
        assert!(write(&p, &[a.clone(), entry("b", 1, json!("other"))], b"ab", 0o644).unwrap_err().contains("read-only"));
        assert!(write(&p, std::slice::from_ref(&a), b"ab", 0o644).unwrap_err().contains("read-only"), "a removed entry is a change");
        // A hand-written sidecar: no data, an extra field, 1.0 for 1, a duplicate id (later wins).
        fs::set_permissions(&p, fs::Permissions::from_mode(0o644)).unwrap();
        let raw = json!({ "format": "shrike-sidecar", "version": 1, "textHash": text_hash(b"ab"), "entries": [
            { "id": "a", "kind": "test", "v": 1, "from": 0, "to": 1, "data": "stale duplicate" },
            { "id": "a", "kind": "test", "v": 1.0, "from": 0, "to": 1.0, "extra": true },
        ] });
        fs::write(&p, raw.to_string()).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        write(&p, &[entry("a", 0, Value::Null)], b"ab", 0o644).expect("what the editor loaded from it");
        assert_eq!(fs::read_to_string(&p).unwrap(), raw.to_string(), "not rewritten");
    }

    /// R4-04: the no-op path keeps only rw bits too (identical entries over a 0700 sidecar).
    #[test]
    fn no_op_save_over_an_executable_sidecar_clears_execute_bits() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        write(&p, &entries(), b"a", 0o700).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
        write(&p, &entries(), b"a", 0o700).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600, "rw bits only");
    }

    // --- Verification. ---

    /// V-01: numbers inside `data` compare with JS semantics (1.0 = 1, nested too): the editor
    /// sends back what JavaScript parsed, so an unchanged save over a read-only sidecar is a no-op.
    #[test]
    fn no_op_save_accepts_nested_json_numbers_normalized_by_javascript() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let raw = json!({ "format": "shrike-sidecar", "version": 1, "textHash": text_hash(b"a"), "entries": [
            { "id": "e", "kind": "test", "v": 1, "from": 0, "to": 1, "data": { "score": 1.0, "nested": [2.0] } },
        ] })
        .to_string();
        fs::write(&p, &raw).unwrap();
        assert!(raw.contains("1.0"));
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        let sent = vec![json!({ "id": "e", "kind": "test", "v": 1, "from": 0, "to": 1, "data": { "score": 1, "nested": [2] } })];
        let result = write(&p, &sent, b"a", 0o644);
        assert!(result.is_ok(), "unchanged loaded values must save cleanly: {result:?}");
        assert_eq!(fs::read_to_string(&p).unwrap(), raw);
        // A real change in a nested number is still a change.
        let changed = vec![json!({ "id": "e", "kind": "test", "v": 1, "from": 0, "to": 1, "data": { "score": 1, "nested": [3] } })];
        assert!(write(&p, &changed, b"a", 0o644).unwrap_err().contains("read-only"));
    }

    // --- #16 round 1. ---

    /// R1-01: undimming the last (re-anchored) dim and saving over a read-only stale sidecar must
    /// not report success — the dim would come back on reopen.
    #[test]
    fn stale_read_only_dim_removal_is_not_reported_as_saved() {
        let (_d, dir) = dir();
        let p = dir.join(".a.md.shrike.json");
        let dims = vec![json!({ "id": "d", "kind": "dim", "v": 1, "from": 4, "to": 7, "data": { "text": "two" } })];
        write(&p, &dims, b"one two", 0o644).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o444)).unwrap();
        assert_eq!(read(&p, b"prefix one two"), SidecarRead::Stale { entries: Value::Array(dims.clone()) });
        assert!(write(&p, &[], b"prefix one two", 0o644).unwrap_err().contains("read-only"));
        assert_eq!(read(&p, b"prefix one two"), SidecarRead::Stale { entries: Value::Array(dims) }, "left as it was");
    }
}
