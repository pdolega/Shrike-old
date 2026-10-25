//! Images in the rendered view (#18, spec docs/specs/2026-10-19-tables-images-design.md): Rust
//! reads an image's bytes for the webview, which shows them through a `blob:` URL.
//!
//! A source resolves against the document's folder (`file://` is a path, remote never fetched) →
//! `realpath` → the canonical path must lie in a granted image folder (#6, a read-only folder
//! kind) → open once (no symlink at the last component; the descriptor's path must still be the
//! canonical one, or another name of it inside a granted folder; a regular file within the cap) →
//! read that descriptor → PNG/JPEG/GIF/WebP by magic bytes. Folders are granted only by
//! [`pick_image_folder`], a native panel Rust shows.

use std::ffi::OsString;
use std::future::Future;
use std::io::Read;
use std::os::unix::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, Window};

use crate::grants::{parent_dir, Grants, Op};
use crate::fdcheck::{fd_path, open_nofollow, resolves_to, same_file_at};
use crate::prompt::Parent;

/// The largest image read: 20 MiB.
pub const IMAGE_MAX: u64 = 20 * 1024 * 1024;


#[derive(Serialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum ImageCode {
    /// The document has no path yet.
    Untitled,
    /// http(s) or protocol-relative: never fetched.
    Remote,
    /// Not inside a granted image folder, or changed while being opened.
    Denied,
    /// Inside a granted folder, but no such file.
    Missing,
    /// Not a PNG, JPEG, GIF or WebP file, not a regular file, or a source that isn't a local path.
    Unsupported,
    TooLarge,
    Failed,
}

/// Why an image isn't shown (what `load_image` rejects with).
#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
pub struct ImageError {
    pub code: ImageCode,
    pub message: String,
}

fn fail(code: ImageCode, message: impl Into<String>) -> ImageError {
    ImageError { code, message: message.into() }
}

/// `%XX` escapes decoded to bytes; anything else (incl. a malformed escape) kept as is.
fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while let Some(&c) = b.get(i) {
        let hex = b.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
        match (c, hex) {
            (b'%', Some(v)) => {
                out.push(v);
                i += 3;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// The URL scheme of `src` (`https` in `https://…`), if it has one.
fn scheme(src: &str) -> Option<&str> {
    let (head, _) = src.split_once(':')?;
    let mut chars = head.chars();
    let ok = chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c));
    ok.then_some(head)
}

/// The local path the image source `src` of the document at `doc` (its canonical path, as Rust
/// gave it to the webview) names, lexically normalised: relative to the document's folder, an
/// absolute path, or a `file://` URL's path. Untitled (`doc` not an absolute
/// path), remote and other schemes are refused here, before any file system access.
pub fn source_path(doc: &str, src: &str) -> Result<PathBuf, ImageError> {
    // `src` arrives decoded (the webview unwraps `<…>` and decodes escapes): taken as is.
    let doc = Path::new(doc);
    if !doc.is_absolute() {
        return Err(fail(ImageCode::Untitled, "Save the document to show its images."));
    }
    if src.is_empty() {
        return Err(fail(ImageCode::Unsupported, "The image has no source."));
    }
    if src.starts_with("//") {
        return Err(fail(ImageCode::Remote, "Remote images are not loaded."));
    }
    let local = match scheme(src) {
        None => src,
        Some(s) if s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("https") => {
            return Err(fail(ImageCode::Remote, "Remote images are not loaded."));
        }
        Some(s) if s.eq_ignore_ascii_case("file") => {
            let rest = src.get(s.len() + 1..).and_then(|r| r.strip_prefix("//")).unwrap_or("");
            let host = &rest[..rest.find('/').unwrap_or(rest.len())];
            if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) || rest.len() == host.len() {
                return Err(fail(ImageCode::Unsupported, format!("{src} is not a local file.")));
            }
            &rest[host.len()..]
        }
        Some(s) => return Err(fail(ImageCode::Unsupported, format!("{s}: images are not loaded."))),
    };
    let path = PathBuf::from(OsString::from_vec(percent_decode(local)));
    Ok(lexical(&if path.is_absolute() { path } else { parent_dir(doc).join(path) }))
}

/// `path` with `.` and `..` resolved by name alone (no file system call; `..` at the root stays
/// at the root): what a URL means by them, and what the grant check judges first.
fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The image type of `bytes` by its magic bytes: PNG, JPEG, GIF or WebP only (no SVG: spec).
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// The most pixels an image may declare: 50 megapixels. Bounds the decoded size (a few MB of
/// file can declare a multi-GB bitmap) before WebKit sees the bytes.
pub const PIXELS_MAX: u64 = 50_000_000;

fn be16(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?)))
}

fn le16(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?)))
}

fn le24(b: &[u8], at: usize) -> Option<u64> {
    Some(le16(b, at)? | u64::from(*b.get(at + 2)?) << 16)
}

/// JPEG: the frame size from the first SOFn marker before the scan; None if there is none.
fn jpeg_size(b: &[u8]) -> Option<(u64, u64)> {
    let mut i = 2;
    loop {
        if *b.get(i)? != 0xff {
            return None;
        }
        while *b.get(i)? == 0xff {
            i += 1; // fill bytes
        }
        let marker = *b.get(i)?;
        i += 1;
        match marker {
            0x01 | 0xd0..=0xd7 => continue, // no length
            0xd8..=0xda => return None, // SOI again, EOI or the scan before any frame
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => return Some((be16(b, i + 5)?, be16(b, i + 3)?)),
            _ => i += usize::try_from(be16(b, i)?).ok()?.max(2),
        }
    }
}

/// The (width, height) an image's header declares, by type; None for a malformed header.
pub fn dimensions(mime: &str, b: &[u8]) -> Option<(u64, u64)> {
    match mime {
        "image/png" => {
            let ihdr = b.get(12..16)? == b"IHDR";
            let w = u32::from_be_bytes(b.get(16..20)?.try_into().ok()?);
            let h = u32::from_be_bytes(b.get(20..24)?.try_into().ok()?);
            ihdr.then_some((u64::from(w), u64::from(h)))
        }
        "image/gif" => Some((le16(b, 6)?, le16(b, 8)?)),
        "image/jpeg" => jpeg_size(b),
        "image/webp" => match b.get(12..16)? {
            b"VP8 " => (b.get(23..26)? == b"\x9d\x01\x2a").then_some((le16(b, 26)? & 0x3fff, le16(b, 28)? & 0x3fff)),
            b"VP8L" => {
                let bits = u32::from_le_bytes(b.get(21..25)?.try_into().ok()?);
                (*b.get(20)? == 0x2f).then_some((u64::from(bits & 0x3fff) + 1, u64::from((bits >> 14) & 0x3fff) + 1))
            }
            b"VP8X" => Some((le24(b, 24)? + 1, le24(b, 27)? + 1)),
            _ => None,
        },
        _ => None,
    }
}

/// An image that passed every check. `bytes` is None when the file still has the key the
/// webview already holds (`have`): its cached blob URL is current.
#[derive(Debug, PartialEq)]
pub struct Image {
    /// Canonical path + the file's (dev, inode, mtime, size): the webview's cache key.
    pub key: String,
    pub mime: &'static str,
    pub bytes: Option<Vec<u8>>,
}

/// Check and read the image `src` of the document at `doc` (see the module doc).
pub fn load(grants: &Grants, doc: &str, src: &str, have: Option<&str>) -> Result<Image, ImageError> {
    load_with(grants, doc, src, have, |_| {})
}

/// [`load`]; `between` runs after `realpath` and the folder check, before `open` (a test hook
/// for swaps).
fn load_with(grants: &Grants, doc: &str, src: &str, have: Option<&str>, between: impl FnOnce(&Path)) -> Result<Image, ImageError> {
    let path = source_path(doc, src)?;
    let shown = path.display().to_string();
    // The one rule for what a failure may tell (spec "No existence oracle"): every answer about a
    // path outside the granted folders is the same `denied`, decided before any file system call
    // can observe it; `missing` only for a name absent inside a grant.
    let denied = || fail(ImageCode::Denied, format!("Shrike has no access to images in the folder of {shown}."));
    // 1–2. The lexical path (`..` already resolved by name) must be spelled inside a granted
    // folder (canonical or as picked, any case).
    // 2b. Those components must still resolve to the granted folder: not since replaced by a
    // symlink (itself or an ancestor), and an alias or case variant that names it. The first
    // matching grant that passes is used.
    let prefix = grants.image_folders_named(&path).into_iter().find_map(|(folder, n)| {
        let prefix: PathBuf = path.components().take(n).collect();
        resolves_to(&prefix, &folder).then_some(prefix)
    });
    let Some(prefix) = prefix else { return Err(denied()) };
    let canonical = match std::fs::canonicalize(&path) {
        // 3. Its realpath must be inside one too (a symlink pointing out).
        Ok(c) if grants.in_image_folder(&c) => c,
        Ok(_) => return Err(denied()),
        // 4. Unresolved: walk down from the granted folder. A symlink anywhere → denied, whether
        // or not its target exists; an absent name → missing.
        Err(e) => return Err(unresolved(&prefix, &path, &shown, e).unwrap_or_else(denied)),
    };
    let shown = canonical.display().to_string();
    // Only a regular file is opened: opening a device or FIFO has effects (a serial line's
    // DTR, a blocked writer released). The descriptor is checked again after `open`.
    if !std::fs::symlink_metadata(&canonical).is_ok_and(|m| m.file_type().is_file()) {
        return Err(fail(ImageCode::Unsupported, format!("{shown} is not a file.")));
    }
    between(&canonical);
    let file = open_nofollow(&canonical).map_err(|e| {
        // A folder on the way swapped for a symlink after realpath: whatever open found (or
        // didn't) out there is denied, never "not found".
        let parent_moved = canonical.parent().is_none_or(|p| !resolves_to(p, p));
        match e.raw_os_error() {
            Some(libc::ELOOP) => fail(ImageCode::Denied, format!("{shown} changed while it was being opened (a symlink).")),
            _ if parent_moved => fail(ImageCode::Denied, format!("{shown} changed while it was being opened.")),
            _ => fail(ImageCode::Failed, format!("Could not open {shown}: {e}")),
        }
    })?;
    // The kernel's name for the descriptor: the canonical path, or (a hard link) another name of
    // that same file inside a granted folder. A directory swapped in after realpath fails here.
    let named = match fd_path(&file) {
        Some(at) if at == canonical => true,
        Some(at) => grants.in_image_folder(&at) && same_file_at(&canonical, &file),
        None => false,
    };
    if !named {
        return Err(fail(ImageCode::Denied, format!("{shown} changed while it was being opened.")));
    }
    let meta = file.metadata().map_err(|e| fail(ImageCode::Failed, format!("Could not read {shown}: {e}")))?;
    if !meta.file_type().is_file() {
        return Err(fail(ImageCode::Unsupported, format!("{shown} is not a file.")));
    }
    let too_large = || fail(ImageCode::TooLarge, format!("{shown} is larger than {} MiB.", IMAGE_MAX >> 20));
    if meta.len() > IMAGE_MAX {
        return Err(too_large());
    }
    let key = format!("{shown}\n{}", crate::files::baseline(&meta));
    if have == Some(key.as_str()) {
        return Ok(Image { key, mime: "", bytes: None });
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    (&file).take(IMAGE_MAX + 1).read_to_end(&mut bytes).map_err(|e| fail(ImageCode::Failed, format!("Could not read {shown}: {e}")))?;
    if bytes.len() as u64 > IMAGE_MAX {
        return Err(too_large());
    }
    let mime = sniff(&bytes).ok_or_else(|| fail(ImageCode::Unsupported, format!("{shown} is not a PNG, JPEG, GIF or WebP image.")))?;
    let (w, h) = dimensions(mime, &bytes).filter(|&(w, h)| w > 0 && h > 0).ok_or_else(|| fail(ImageCode::Unsupported, format!("{shown} has a malformed image header.")))?;
    if w.saturating_mul(h) > PIXELS_MAX {
        return Err(fail(ImageCode::TooLarge, format!("{shown} is {w}×{h} pixels, more than {} megapixels.", PIXELS_MAX / 1_000_000)));
    }
    Ok(Image { key, mime, bytes: Some(bytes) })
}

/// Why `path` (inside the granted `folder`, lexically) didn't resolve: Some(missing) at the first
/// absent component (`NotFound` only), None (→ denied) at a symlink, Some(failed) with the OS
/// error otherwise (an unreadable folder, a file used as a folder: inside the grant, no oracle).
fn unresolved(folder: &Path, path: &Path, shown: &str, e: std::io::Error) -> Option<ImageError> {
    let mut at = folder.to_path_buf();
    for c in path.strip_prefix(folder).ok()?.components() {
        at.push(c);
        match std::fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return None,
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(fail(ImageCode::Missing, format!("{shown} was not found."))),
            Err(e) => return Some(fail(ImageCode::Failed, format!("Could not read {shown}: {e}"))),
        }
    }
    Some(fail(ImageCode::Failed, format!("Could not read {shown}: {e}")))
}

/// What `load_image` sends: a 4-byte big-endian header length, the JSON header `{ key, mime,
/// unchanged }`, then the bytes (none when unchanged).
pub fn frame(image: &Image) -> Vec<u8> {
    let header = serde_json::json!({ "key": image.key, "mime": image.mime, "unchanged": image.bytes.is_none() }).to_string();
    let body = image.bytes.as_deref().unwrap_or_default();
    let mut out = Vec::with_capacity(4 + header.len() + body.len());
    out.extend_from_slice(&u32::try_from(header.len()).unwrap_or(u32::MAX).to_be_bytes());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(body);
    out
}

/// A count of reads running on blocking threads, released when a read actually ends — not when
/// its caller gives up (a read on a hung mount keeps its thread past the timeout).
pub struct Slots {
    used: AtomicUsize,
    max: usize,
}

/// One taken slot; dropping it frees the slot.
pub struct Slot(&'static Slots);

impl Slots {
    pub const fn new(max: usize) -> Slots {
        Slots { used: AtomicUsize::new(0), max }
    }

    pub fn try_take(&'static self) -> Option<Slot> {
        self.used.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < self.max).then_some(n + 1)).ok().map(|_| Slot(self))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.used.fetch_sub(1, Ordering::AcqRel);
    }
}

/// At most 4 image reads on blocking threads at once (as the webview's own limit), counting
/// those that timed out but still run.
static READS: Slots = Slots::new(4);

/// Run `read` on a blocking thread holding a slot of `slots` until it ends, giving up waiting
/// after `limit`; `failed` ("busy") without starting anything when every slot is taken.
async fn limited<T: Send + 'static>(slots: &'static Slots, limit: std::time::Duration, read: impl FnOnce() -> Result<T, ImageError> + Send + 'static) -> Result<T, ImageError> {
    let Some(slot) = slots.try_take() else {
        return Err(fail(ImageCode::Failed, "Shrike is busy reading other images (a folder may not be responding)."));
    };
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        read()
    });
    match tokio::time::timeout(limit, task).await {
        Err(_) => Err(fail(ImageCode::Failed, "Reading the image timed out.")),
        Ok(Err(e)) => Err(fail(ImageCode::Failed, format!("Could not read the image: {e}"))),
        Ok(Ok(r)) => r,
    }
}

/// The image `src` of the document at `doc` (its canonical path; empty for Untitled), as a framed
/// raw response ([`frame`]); `have`: the cache key the webview holds for it.
#[tauri::command]
pub async fn load_image<R: Runtime>(app: AppHandle<R>, doc: String, src: String, have: Option<String>) -> Result<tauri::ipc::Response, ImageError> {
    let read = move || load(&app.state::<Grants>(), &doc, &src, have.as_deref()).map(|i| frame(&i));
    limited(&READS, crate::fdcheck::READ_TIMEOUT, read).await.map(tauri::ipc::Response::new)
}

pub type Picked = Pin<Box<dyn Future<Output = Option<PathBuf>> + Send>>;

/// The native folder panel boundary: shown on `parent`, starting in `start`; the folder chosen,
/// or None. Production: [`Panel`]; tests swap in a fake (no GUI).
pub trait FolderPicker: Send + Sync {
    fn pick(&self, parent: &dyn Parent, start: Option<PathBuf>) -> Picked;
}

/// rfd's folder panel as a sheet on the window.
pub struct Panel;

impl FolderPicker for Panel {
    fn pick(&self, parent: &dyn Parent, start: Option<PathBuf>) -> Picked {
        let mut dialog = rfd::AsyncFileDialog::new().set_title("Allow images from this folder").set_parent(parent);
        if let Some(dir) = start {
            dialog = dialog.set_directory(dir);
        }
        let picked = dialog.pick_folder();
        Box::pin(async move { picked.await.map(|h| h.path().to_path_buf()) })
    }
}

/// Managed state: the [`FolderPicker`] `pick_image_folder` uses.
pub struct FolderPickers(pub Box<dyn FolderPicker>);

/// Where the folder panel starts: the folder of `doc` only if `doc` is a granted file (the open
/// document), so the webview can't aim the panel elsewhere (as the Save panel).
fn panel_start(grants: &Grants, doc: Option<&str>) -> Option<PathBuf> {
    grants.granted_folder(Path::new(doc?), Op::Read)
}

/// "Allow images from this folder…": Rust shows the folder panel; the folder the user picks is
/// granted for images (read-only). The only way an image folder is granted; the webview names no
/// folder. Returns the granted folder's canonical path, or None if cancelled.
#[tauri::command]
pub async fn pick_image_folder<R: Runtime>(app: AppHandle<R>, window: Window<R>, doc: Option<String>) -> Result<Option<String>, String> {
    let grants = app.state::<Grants>();
    let start = panel_start(&grants, doc.as_deref());
    let Some(picked) = app.state::<FolderPickers>().0.pick(&window, start).await else { return Ok(None) };
    let canon = grants.grant_image_folder(&picked).map_err(|e| format!("Could not use {}: {e}", picked.display()))?;
    Ok(Some(canon.to_string_lossy().into_owned()))
}


// Tests: stands in for the rfd crate in this module, so `Panel::pick` runs (and records which
// panel it asked for) without opening a GUI.
#[cfg(test)]
mod rfd {
    use std::path::{Path, PathBuf};
    pub struct AsyncFileDialog;
    pub struct Handle(PathBuf);
    impl Handle {
        pub fn path(&self) -> &Path { &self.0 }
    }
    impl AsyncFileDialog {
        pub fn new() -> Self { Self }
        pub fn set_title(self, _: &str) -> Self { self }
        pub fn set_parent(self, _: &dyn crate::prompt::Parent) -> Self { self }
        pub fn set_directory(self, _: PathBuf) -> Self { self }
        pub fn pick_folder(self) -> std::future::Ready<Option<Handle>> {
            std::future::ready(Some(Handle(PathBuf::from("r4-chosen-folder"))))
        }
        #[allow(dead_code)] // what `Panel::pick` must not ask for: the test sees "r4-chosen-file"
        pub fn pick_file(self) -> std::future::Ready<Option<Handle>> {
            std::future::ready(Some(Handle(PathBuf::from("r4-chosen-file"))))
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
pub(crate) mod tests {
    use super::*;
    use std::ffi::CString;
    use std::fs::File;
    use std::os::unix::ffi::OsStrExt;
    use crate::grants::tests::dir;
    use std::fs;
    use std::os::unix::fs::{symlink, OpenOptionsExt};
    use std::sync::{Arc, Mutex};

    // 1×1 headers of each type (what `dimensions` reads), plus a little body.
    pub(crate) const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\0\0\0\0";
    const JPEG: &[u8] = b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xc0\0\x11\x08\0\x01\0\x01\x03\x01\x22\0\x02\x11\x01\x03\x11\x01";
    const GIF: &[u8] = b"GIF89a\x01\0\x01\0\0\0\0";
    const WEBP: &[u8] = b"RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\0\0\0";

    fn png_of(w: u32, h: u32) -> Vec<u8> {
        [&PNG[..16], &w.to_be_bytes(), &h.to_be_bytes(), &PNG[24..]].concat()
    }
    fn gif_of(w: u16, h: u16) -> Vec<u8> {
        [&b"GIF89a"[..], &w.to_le_bytes(), &h.to_le_bytes(), b"\0\0\0"].concat()
    }
    /// APP0, DQT and DHT segments (DHT is 0xC4, inside the SOFn range but not a frame), then
    /// SOF2 (progressive, after a fill byte) with `h` and `w`.
    fn jpeg_of(w: u16, h: u16) -> Vec<u8> {
        [&JPEG[..20], b"\xff\xdb\0\x04\0\0", b"\xff\xc4\0\x04\0\0", b"\xff\xff\xc2\0\x11\x08", &h.to_be_bytes(), &w.to_be_bytes(), b"\x03\x01\x22\0"].concat()
    }
    fn webp(chunk: &[u8; 4], data: &[u8]) -> Vec<u8> {
        [&b"RIFF\0\0\0\0WEBP"[..], chunk, &(data.len() as u32).to_le_bytes(), data].concat()
    }
    fn vp8_of(w: u16, h: u16) -> Vec<u8> {
        webp(b"VP8 ", &[&b"\0\0\0\x9d\x01\x2a"[..], &w.to_le_bytes(), &h.to_le_bytes(), b"\0\0"].concat())
    }
    fn vp8l_of(w: u32, h: u32) -> Vec<u8> {
        let bits = (w - 1) | (h - 1) << 14;
        webp(b"VP8L", &[&[0x2f][..], &bits.to_le_bytes(), b"\0"].concat())
    }
    fn vp8x_of(w: u32, h: u32) -> Vec<u8> {
        webp(b"VP8X", &[&[0u8; 4][..], &(w - 1).to_le_bytes()[..3], &(h - 1).to_le_bytes()[..3]].concat())
    }
    const SVG: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";

    /// A document `doc.md` in `<tmp>/notes` with `imgs/a.png`; the notes folder granted for images.
    fn setup() -> (tempfile::TempDir, PathBuf, Grants) {
        let (d, root) = dir();
        let notes = root.join("notes");
        fs::create_dir_all(notes.join("imgs")).unwrap();
        fs::write(notes.join("doc.md"), "x").unwrap();
        fs::write(notes.join("imgs/a.png"), PNG).unwrap();
        let g = Grants::default();
        g.grant_image_folder(&notes).unwrap();
        (d, root, g)
    }

    fn doc(root: &Path) -> String {
        root.join("notes/doc.md").to_string_lossy().into_owned()
    }

    fn code(r: Result<Image, ImageError>) -> ImageCode {
        r.unwrap_err().code
    }

    #[test]
    fn permitted_image_loads() {
        let (_d, root, g) = setup();
        let img = load(&g, &doc(&root), "imgs/a.png", None).unwrap();
        assert_eq!((img.mime, img.bytes.as_deref()), ("image/png", Some(PNG)));
        let canonical = root.join("notes/imgs/a.png");
        assert_eq!(img.key, format!("{}\n{}", canonical.display(), crate::files::baseline(&fs::metadata(&canonical).unwrap())));
        // Absolute path and file:// URL inside the granted folder; percent-escapes; <…>.
        fs::write(root.join("notes/imgs/b c.gif"), GIF).unwrap();
        let abs = root.join("notes/imgs/b c.gif");
        assert_eq!(load(&g, &doc(&root), &abs.to_string_lossy(), None).unwrap().mime, "image/gif");
        let url = format!("file://{}", abs.to_string_lossy().replace(' ', "%20"));
        assert_eq!(load(&g, &doc(&root), &url, None).unwrap().mime, "image/gif");
        let url = format!("file://localhost{}", abs.to_string_lossy().replace(' ', "%20"));
        assert_eq!(load(&g, &doc(&root), &url, None).unwrap().mime, "image/gif");
        // The source arrives decoded (L5): no `<…>` unwrapping or trimming here.
        assert_eq!(code(load(&g, &doc(&root), "<imgs/b c.gif>", None)), ImageCode::Missing);
        assert_eq!(code(load(&g, &doc(&root), " imgs/b c.gif", None)), ImageCode::Missing);
        fs::write(root.join("notes/<a>.png"), PNG).unwrap();
        assert_eq!(load(&g, &doc(&root), "<a>.png", None).unwrap().mime, "image/png");
        assert_eq!(load(&g, &doc(&root), "./imgs/b%20c.gif", None).unwrap().mime, "image/gif");
    }

    #[test]
    fn relative_sources_resolve_against_the_documents_folder() {
        let (_d, root, g) = setup();
        // A same-named file next to the process cwd or the folder above must not be what loads.
        fs::write(root.join("a.png"), JPEG).unwrap();
        g.grant_image_folder(&root).unwrap();
        fs::write(root.join("notes/a.png"), GIF).unwrap();
        assert_eq!(load(&g, &doc(&root), "a.png", None).unwrap().mime, "image/gif");
        assert_eq!(source_path(&doc(&root), "imgs/a.png").unwrap(), root.join("notes/imgs/a.png"));
        assert_eq!(source_path("/x/y/doc.md", "../z.png").unwrap(), Path::new("/x/z.png"), "lexically normalised");
        assert_eq!(source_path("/x/y/doc.md", "./a/../../../../b/./c.png").unwrap(), Path::new("/b/c.png"));
        assert_eq!(source_path("/x/y/doc.md", "/abs/z.png").unwrap(), Path::new("/abs/z.png"));
    }

    #[test]
    fn untitled_remote_and_other_schemes_never_touch_the_file_system() {
        for d in ["", "Untitled.md", "rel/doc.md"] {
            assert_eq!(source_path(d, "a.png").unwrap_err().code, ImageCode::Untitled, "{d:?}");
        }
        for src in ["https://example.com/a.png", "HTTP://example.com/a.png", "//example.com/a.png"] {
            assert_eq!(source_path("/d/doc.md", src).unwrap_err().code, ImageCode::Remote, "{src}");
        }
        for src in ["data:image/png;base64,AAAA", "javascript:alert(1)", "file://host/a.png", "file:a.png", "file://", ""] {
            assert_eq!(source_path("/d/doc.md", src).unwrap_err().code, ImageCode::Unsupported, "{src:?}");
        }
    }

    #[test]
    fn traversal_outside_the_granted_folder_is_refused() {
        let (_d, root, g) = setup();
        fs::write(root.join("secret.png"), PNG).unwrap();
        assert_eq!(code(load(&g, &doc(&root), "../secret.png", None)), ImageCode::Denied);
        assert_eq!(code(load(&g, &doc(&root), "imgs/../../secret.png", None)), ImageCode::Denied);
        assert_eq!(code(load(&g, &doc(&root), "imgs/..%2F..%2Fsecret.png", None)), ImageCode::Denied);
        assert_eq!(code(load(&g, &doc(&root), &root.join("secret.png").to_string_lossy(), None)), ImageCode::Denied);
        // A sibling whose name extends the granted folder's is not inside it.
        fs::create_dir(root.join("notes-x")).unwrap();
        fs::write(root.join("notes-x/a.png"), PNG).unwrap();
        assert_eq!(code(load(&g, &doc(&root), "../notes-x/a.png", None)), ImageCode::Denied);
        // Traversal that comes back inside is fine.
        assert!(load(&g, &doc(&root), "imgs/../imgs/a.png", None).is_ok());
    }

    #[test]
    fn symlink_escapes_are_refused() {
        let (_d, root, g) = setup();
        fs::create_dir(root.join("outside")).unwrap();
        fs::write(root.join("outside/s.png"), PNG).unwrap();
        symlink(root.join("outside/s.png"), root.join("notes/imgs/link.png")).unwrap();
        symlink(root.join("outside"), root.join("notes/out")).unwrap();
        assert_eq!(code(load(&g, &doc(&root), "imgs/link.png", None)), ImageCode::Denied);
        assert_eq!(code(load(&g, &doc(&root), "out/s.png", None)), ImageCode::Denied);
        // A symlink staying inside the folder is judged by its target: allowed.
        symlink(root.join("notes/imgs/a.png"), root.join("notes/in.png")).unwrap();
        assert!(load(&g, &doc(&root), "in.png", None).is_ok());
    }

    #[test]
    fn last_component_swapped_for_a_symlink_after_the_check_fails_on_open() {
        let (_d, root, g) = setup();
        fs::write(root.join("notes/imgs/other.png"), JPEG).unwrap();
        let r = load_with(&g, &doc(&root), "imgs/a.png", None, |p| {
            fs::remove_file(p).unwrap();
            symlink(root.join("notes/imgs/other.png"), p).unwrap();
        });
        let e = r.unwrap_err();
        assert_eq!(e.code, ImageCode::Denied);
        assert!(e.message.contains("(a symlink)"), "refused by O_NOFOLLOW: {}", e.message);
    }

    #[test]
    fn directory_swapped_for_a_symlink_after_the_check_is_caught_by_the_descriptor_path() {
        let (_d, root, g) = setup();
        fs::create_dir(root.join("outside")).unwrap();
        fs::write(root.join("outside/a.png"), PNG).unwrap();
        let r = load_with(&g, &doc(&root), "imgs/a.png", None, |_| {
            fs::rename(root.join("notes/imgs"), root.join("notes/imgs-old")).unwrap();
            symlink(root.join("outside"), root.join("notes/imgs")).unwrap();
        });
        let e = r.unwrap_err();
        assert_eq!(e.code, ImageCode::Denied);
        assert!(e.message.contains("changed while it was being opened."), "{}", e.message);
    }

    #[test]
    fn hard_link_inside_the_folder_loads() {
        let (_d, root, g) = setup();
        fs::hard_link(root.join("notes/imgs/a.png"), root.join("notes/b.png")).unwrap();
        let held = File::open(root.join("notes/imgs/a.png")).unwrap();
        assert!(load(&g, &doc(&root), "b.png", None).is_ok());
        drop(held);
    }

    #[test]
    fn types_by_magic_bytes_only() {
        let (_d, root, g) = setup();
        for (name, bytes, mime) in [("j.png", JPEG, "image/jpeg"), ("g.jpg", GIF, "image/gif"), ("w.bin", WEBP, "image/webp"), ("p", PNG, "image/png")] {
            fs::write(root.join("notes").join(name), bytes).unwrap();
            assert_eq!(load(&g, &doc(&root), name, None).unwrap().mime, mime, "{name}");
        }
        for (name, bytes) in [("s.svg", SVG), ("t.png", b"not an image".as_slice()), ("e.png", b"".as_slice()), ("r.webp", b"RIFF\0\0\0\0WAVE".as_slice())] {
            fs::write(root.join("notes").join(name), bytes).unwrap();
            assert_eq!(code(load(&g, &doc(&root), name, None)), ImageCode::Unsupported, "{name}");
        }
        fs::create_dir(root.join("notes/d.png")).unwrap();
        assert_eq!(code(load(&g, &doc(&root), "d.png", None)), ImageCode::Unsupported);
        let fifo = root.join("notes/pipe.png");
        let c = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: valid path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        assert_eq!(code(load(&g, &doc(&root), "pipe.png", None)), ImageCode::Unsupported, "a FIFO, and the open didn't block");
    }

    #[test]
    fn header_dimensions_of_each_type() {
        assert_eq!(dimensions("image/png", &png_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/gif", &gif_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/jpeg", &jpeg_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/jpeg", JPEG), Some((1, 1)));
        assert_eq!(dimensions("image/webp", &vp8_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/webp", &vp8l_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/webp", &vp8x_of(640, 480)), Some((640, 480)));
        assert_eq!(dimensions("image/webp", WEBP), Some((1, 1)));
    }

    #[test]
    fn malformed_headers_are_refused() {
        let (_d, root, g) = setup();
        let mut no_ihdr = png_of(1, 1);
        no_ihdr[12..16].copy_from_slice(b"IDAT");
        let mut sos_first = JPEG[..2].to_vec();
        sos_first.extend_from_slice(b"\xff\xda\0\x02");
        let mut bad_vp8 = vp8_of(1, 1);
        bad_vp8[23] = 0;
        let mut bad_vp8l = vp8l_of(1, 1);
        bad_vp8l[20] = 0;
        let cases: [(&str, Vec<u8>); 11] = [
            ("short.png", PNG[..20].to_vec()),
            ("idat.png", no_ihdr),
            ("zero.png", png_of(0, 1)),
            ("short.gif", b"GIF89a\x01".to_vec()),
            ("zero.gif", gif_of(5, 0)),
            ("sos.jpg", sos_first),
            ("cut.jpg", JPEG[..24].to_vec()),
            ("nojunk.jpg", b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01x".to_vec()),
            ("vp8.webp", bad_vp8),
            ("vp8l.webp", bad_vp8l),
            ("other.webp", webp(b"VP8Z", b"0123456789")),
        ];
        for (name, bytes) in cases {
            fs::write(root.join("notes").join(name), &bytes).unwrap();
            assert_eq!(code(load(&g, &doc(&root), name, None)), ImageCode::Unsupported, "{name}");
        }
    }

    #[test]
    fn pixel_budget_is_50_megapixels() {
        let (_d, root, g) = setup();
        let ok: [(&str, Vec<u8>); 6] = [
            ("p.png", png_of(5000, 10000)),
            ("g.gif", gif_of(5000, 10000)),
            ("j.jpg", jpeg_of(5000, 10000)),
            ("a.webp", vp8_of(5000, 10000)),
            ("b.webp", vp8l_of(5000, 10000)),
            ("c.webp", vp8x_of(5000, 10000)),
        ];
        for (name, bytes) in ok {
            fs::write(root.join("notes").join(name), &bytes).unwrap();
            assert!(load(&g, &doc(&root), name, None).is_ok(), "{name} at exactly 50 MP");
        }
        let big: [(&str, Vec<u8>); 7] = [
            ("p.png", png_of(5001, 10000)),
            ("huge.png", png_of(u32::MAX, u32::MAX)),
            ("g.gif", gif_of(5001, 10000)),
            ("j.jpg", jpeg_of(5001, 10000)),
            ("a.webp", vp8_of(5001, 10000)),
            ("b.webp", vp8l_of(5001, 10000)),
            ("c.webp", vp8x_of(5001, 10000)),
        ];
        for (name, bytes) in big {
            fs::write(root.join("notes").join(name), &bytes).unwrap();
            let e = load(&g, &doc(&root), name, None).unwrap_err();
            assert_eq!(e.code, ImageCode::TooLarge, "{name}");
            assert!(e.message.contains("50 megapixels"), "{}", e.message);
        }
    }

    #[test]
    fn denied_message_never_tells_whether_an_ungranted_file_exists_or_where_it_points() {
        let (_d, root, g) = setup();
        let docp = doc(&root);
        let target = root.join("x.png");
        fs::write(&target, PNG).unwrap();
        let existing = load(&g, &docp, "../x.png", None).unwrap_err();
        fs::remove_file(&target).unwrap();
        let missing = load(&g, &docp, "../x.png", None).unwrap_err();
        assert_eq!(existing, missing);
        assert_eq!(existing.code, ImageCode::Denied);
        // A symlink outside the folders: named as typed, its target never shown.
        fs::create_dir(root.join("Secret Place")).unwrap();
        fs::write(root.join("Secret Place/t.png"), PNG).unwrap();
        symlink(root.join("Secret Place/t.png"), root.join("link.png")).unwrap();
        let e = load(&g, &docp, &root.join("link.png").to_string_lossy(), None).unwrap_err();
        assert!(!e.message.contains("Secret Place"), "{}", e.message);
        assert_eq!(e.message, format!("Shrike has no access to images in the folder of {}.", root.join("link.png").display()));
    }

    /// Round 2 (R2-01, L6, L7, L4): one rule — outside the grants every answer is the same
    /// `denied`; `missing` only for an absent name inside a grant.
    #[test]
    fn traversal_through_an_outside_directory_is_not_a_directory_oracle() {
        let (_d, root, g) = setup();
        fs::create_dir(root.join("Exists")).unwrap();
        let docp = doc(&root);
        for name in ["imgs/a.png", "imgs/none.png"] {
            let via_existing = load(&g, &docp, &root.join("Exists/../notes").join(name).to_string_lossy(), None);
            let via_missing = load(&g, &docp, &root.join("Missing/../notes").join(name).to_string_lossy(), None);
            match (via_existing, via_missing) {
                (Ok(a), Ok(b)) => assert_eq!(a.key, b.key, "{name}"),
                (Err(a), Err(b)) => assert_eq!(a.code, b.code, "{name}"),
                (a, b) => panic!("{name}: {a:?} vs {b:?}"),
            }
        }
        // Leaving the grant by `..` is judged by name before any file system call.
        let out = |p: &str| load(&g, &docp, &root.join(p).to_string_lossy(), None).unwrap_err();
        assert_eq!(out("notes/../Exists/x.png").code, ImageCode::Denied);
        assert_eq!(out("notes/../Exists/x.png").message.replace("Exists", "Missing"), out("notes/../Missing/x.png").message);
    }

    #[test]
    fn symlinks_out_of_a_grant_are_denied_whether_or_not_the_target_exists() {
        let (_d, root, g) = setup();
        fs::write(root.join("there.png"), PNG).unwrap();
        symlink(root.join("there.png"), root.join("notes/imgs/to-existing.png")).unwrap();
        symlink(root.join("gone.png"), root.join("notes/imgs/to-missing.png")).unwrap();
        fs::create_dir(root.join("outdir")).unwrap();
        symlink(root.join("outdir"), root.join("notes/dir-existing")).unwrap();
        symlink(root.join("no-dir"), root.join("notes/dir-missing")).unwrap();
        let e = |src: &str| load(&g, &doc(&root), src, None).unwrap_err();
        assert_eq!(e("imgs/to-existing.png").code, ImageCode::Denied);
        assert_eq!(e("imgs/to-missing.png").code, ImageCode::Denied);
        assert_eq!(e("dir-existing/x.png").code, ImageCode::Denied);
        assert_eq!(e("dir-missing/x.png").code, ImageCode::Denied);
        // A dangling symlink pointing inside the grant: still a symlink on an unresolved path.
        symlink(root.join("notes/imgs/nope.png"), root.join("notes/imgs/inside-dangling.png")).unwrap();
        assert_eq!(e("imgs/inside-dangling.png").code, ImageCode::Denied);
    }

    #[test]
    fn a_missing_subfolder_inside_a_grant_is_missing() {
        let (_d, root, g) = setup();
        let e = load(&g, &doc(&root), "imgs/typo/deeper/a.png", None).unwrap_err();
        assert_eq!(e.code, ImageCode::Missing);
        // A file used as a folder: not "not found" (L7: missing only for NotFound), failed.
        assert_eq!(code(load(&g, &doc(&root), "imgs/a.png/x.png", None)), ImageCode::Failed);
    }


    #[test]
    fn r2_ungranted_symlink_target_existence_is_not_an_oracle() {
        let (_d, root, g) = setup();
        let target = root.join("outside.png");
        fs::write(&target, PNG).unwrap();
        symlink(&target, root.join("notes/imgs/link.png")).unwrap();
        let existing = load(&g, &doc(&root), "imgs/link.png", None).unwrap_err();
        assert_eq!(existing.code, ImageCode::Denied);
        fs::remove_file(&target).unwrap();
        let absent = load(&g, &doc(&root), "imgs/link.png", None).unwrap_err();
        assert_eq!(existing, absent);
    }

    #[test]
    fn r2_jpeg_tem_marker_is_standalone() {
        let bytes = [&JPEG[..2], b"\xff\x01", &JPEG[2..]].concat();
        assert_eq!(dimensions("image/jpeg", &bytes), Some((1, 1)));
    }


    #[test]
    fn r3_replaced_grant_root_cannot_probe_an_outside_file() {
        let (_d, root, g) = setup();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        let target = outside.join("probe.png");
        fs::write(&target, PNG).unwrap();
        fs::rename(root.join("notes"), root.join("saved-notes")).unwrap();
        symlink(&outside, root.join("notes")).unwrap();
        let existing = load(&g, &doc(&root), "probe.png", None).unwrap_err();
        assert_eq!(existing.code, ImageCode::Denied);
        fs::remove_file(&target).unwrap();
        let absent = load(&g, &doc(&root), "probe.png", None).unwrap_err();
        assert_eq!(existing, absent);
    }

    #[test]
    fn r3_replaced_grant_ancestor_cannot_probe_an_outside_file() {
        let (_d, root, _) = setup();
        let g = Grants::default();
        g.grant_image_folder(&root.join("notes/imgs")).unwrap();
        let outside = root.join("outside");
        fs::create_dir_all(outside.join("imgs")).unwrap();
        let target = outside.join("imgs/probe.png");
        fs::write(&target, PNG).unwrap();
        fs::rename(root.join("notes"), root.join("saved-notes")).unwrap();
        symlink(&outside, root.join("notes")).unwrap();
        let existing = load(&g, &doc(&root), "imgs/probe.png", None).unwrap_err();
        assert_eq!(existing.code, ImageCode::Denied);
        fs::remove_file(&target).unwrap();
        let absent = load(&g, &doc(&root), "imgs/probe.png", None).unwrap_err();
        assert_eq!(existing, absent);
    }

    #[test]
    fn r3_directory_swap_during_open_cannot_probe_outside_existence() {
        let probe = |present: bool| {
            let (_d, root, g) = setup();
            let outside = root.join("outside");
            fs::create_dir(&outside).unwrap();
            if present {
                fs::write(outside.join("a.png"), PNG).unwrap();
            }
            load_with(&g, &doc(&root), "imgs/a.png", None, |_| {
                fs::rename(root.join("notes/imgs"), root.join("notes/imgs-saved")).unwrap();
                symlink(&outside, root.join("notes/imgs")).unwrap();
            }).unwrap_err()
        };
        let existing = probe(true);
        let absent = probe(false);
        assert_eq!((existing.code, absent.code), (ImageCode::Denied, ImageCode::Denied));
    }

    /// Round 3 (L4): an absolute source spelled through the folder as picked (here the
    /// non-canonical `/var/…` of `/private/var/…`) or in another case loads; realpath
    /// containment stays exact.
    #[test]
    fn absolute_sources_through_the_picked_alias_or_another_case_load() {
        let d = tempfile::tempdir().unwrap();
        let picked = d.path().join("shots"); // /var/folders/… (a symlinked spelling on macOS)
        fs::create_dir(&picked).unwrap();
        fs::write(picked.join("a.png"), PNG).unwrap();
        let canonical = fs::canonicalize(&picked).unwrap();
        let g = Grants::default();
        assert_eq!(g.grant_image_folder(&picked).unwrap(), canonical);
        let docp = canonical.join("doc.md").to_string_lossy().into_owned();
        for src in [picked.join("a.png"), canonical.join("a.png")] {
            assert!(load(&g, &docp, &src.to_string_lossy(), None).is_ok(), "{}", src.display());
        }
        if picked != canonical {
            // The alias only counts while it still resolves to the grant.
            assert_eq!(load(&g, &docp, &d.path().join("shots-other/a.png").to_string_lossy(), None).unwrap_err().code, ImageCode::Denied);
        }
        // Case variants (case-insensitive APFS): of a subfolder and of the grant itself.
        let upper = |p: &Path| p.to_string_lossy().replace("/shots", "/SHOTS");
        if fs::canonicalize(upper(&canonical)).is_err() {
            eprintln!("skipped: case-sensitive volume");
            return;
        }
        assert!(load(&g, &docp, &upper(&canonical.join("a.png")), None).is_ok());
        assert!(load(&g, &docp, "A.PNG", None).is_ok());
        fs::create_dir(canonical.join("Sub")).unwrap();
        fs::write(canonical.join("Sub/b.png"), PNG).unwrap();
        assert!(load(&g, &docp, "sub/b.png", None).is_ok());
    }

    #[test]
    fn an_unreadable_folder_inside_a_grant_is_failed_with_the_os_error() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, root, g) = setup();
        let locked = root.join("notes/locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let e = load(&g, &doc(&root), "locked/a.png", None).unwrap_err();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(e.code, ImageCode::Failed, "{e:?}");
        assert!(e.message.contains("ermission denied"), "{}", e.message);
    }

    static ONE: Slots = Slots::new(1);

    /// Round 3 (L2): a read that timed out keeps its slot until it actually ends; meanwhile
    /// another is refused at once (busy) without starting.
    #[tokio::test]
    async fn a_timed_out_read_keeps_its_slot_until_it_ends() {
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let (ended_tx, ended) = std::sync::mpsc::channel::<()>();
        let e = limited(&ONE, std::time::Duration::from_millis(50), move || {
            wait.recv().unwrap();
            ended_tx.send(()).unwrap();
            Ok(())
        })
        .await
        .unwrap_err();
        assert!(e.message.contains("timed out"), "{}", e.message);
        let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let s2 = started.clone();
        let busy = limited(&ONE, std::time::Duration::from_secs(5), move || {
            s2.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        })
        .await.unwrap_err();
        assert!(busy.message.contains("busy"), "{}", busy.message);
        assert!(!started.load(std::sync::atomic::Ordering::SeqCst), "nothing started while busy");
        go.send(()).unwrap();
        ended.recv().unwrap();
        while ONE.used.load(Ordering::SeqCst) != 0 {
            tokio::task::yield_now().await;
        }
        limited(&ONE, std::time::Duration::from_secs(5), || Ok(())).await.unwrap();
    }


    #[tokio::test]
    async fn r4_production_slots_admit_four_reads_and_command_loads() {
        let permits: Vec<_> = (0..4).map(|_| READS.try_take().expect("production must admit four image reads")).collect();
        assert!(READS.try_take().is_none(), "production must refuse a fifth image read");
        drop(permits);
        let (_d, root, grants) = setup();
        let app = tauri::test::mock_builder().manage(grants)
            .build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        let result = load_image(app.handle().clone(), doc(&root), "imgs/a.png".into(), None).await;
        if let Err(error) = result {
            panic!("a permitted image must load through the production command: {error:?}");
        }
    }

    struct R4NoGuiParent;
    impl raw_window_handle::HasWindowHandle for R4NoGuiParent {
        fn window_handle(&self) -> Result<raw_window_handle::WindowHandle<'_>, raw_window_handle::HandleError> {
            Err(raw_window_handle::HandleError::Unavailable)
        }
    }
    impl raw_window_handle::HasDisplayHandle for R4NoGuiParent {
        fn display_handle(&self) -> Result<raw_window_handle::DisplayHandle<'_>, raw_window_handle::HandleError> {
            Err(raw_window_handle::HandleError::Unavailable)
        }
    }

    #[tokio::test]
    async fn r4_native_panel_adapter_requests_a_folder() {
        // The test-only rfd recorder returns a different sentinel for each selection mode.
        // It does not inspect native handles or open any dialog.
        let picked = Panel.pick(&R4NoGuiParent, Some(PathBuf::from("/start"))).await;
        assert_eq!(picked, Some(PathBuf::from("r4-chosen-folder")));
    }

    /// Round 4 (F3): a FIFO in a granted folder is never opened — opening it would release a
    /// writer blocked on it.
    #[test]
    fn a_fifo_is_refused_without_being_opened() {
        let (_d, root, g) = setup();
        let fifo = root.join("notes/pipe.png");
        let c = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: valid path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let (opened_tx, opened) = std::sync::mpsc::channel();
        let path = fifo.clone();
        let writer = std::thread::spawn(move || {
            let f = std::fs::OpenOptions::new().write(true).open(&path); // blocks until a reader opens
            opened_tx.send(()).unwrap();
            drop(f);
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(code(load(&g, &doc(&root), "pipe.png", None)), ImageCode::Unsupported);
        let released = opened.recv_timeout(std::time::Duration::from_millis(200)).is_ok();
        // Let a still-blocked writer finish (non-blocking: there may be no writer left).
        let unblock = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(&fifo).unwrap();
        writer.join().unwrap();
        drop(unblock);
        assert!(!released, "loading the image must not open the FIFO");
    }

    /// Round 4 (F5): of two grants matching a source, a stale one (its folder replaced by a
    /// symlink) must not shadow the valid one, whatever the set's order.
    #[test]
    fn a_stale_grant_never_shadows_a_valid_one() {
        for _ in 0..24 {
            let (_d, root) = dir();
            fs::create_dir(root.join("Notes")).unwrap();
            fs::write(root.join("Notes/a.png"), PNG).unwrap();
            let g = Grants::default();
            g.grant_image_folder(&root.join("Notes")).unwrap(); // G1: canonical <root>/Notes
            fs::create_dir(root.join("Dropbox")).unwrap();
            fs::rename(root.join("Notes"), root.join("Dropbox/Notes")).unwrap();
            symlink(root.join("Dropbox/Notes"), root.join("Notes")).unwrap();
            g.grant_image_folder(&root.join("Notes")).unwrap(); // G2: canonical Dropbox/Notes, picked <root>/Notes
            let docp = root.join("Dropbox/Notes/doc.md").to_string_lossy().into_owned();
            assert!(load(&g, &docp, &root.join("Notes/a.png").to_string_lossy(), None).is_ok());
        }
    }

    #[test]
    fn size_cap_is_20_mib() {
        const MIB_20: usize = 20 * 1024 * 1024; // the spec's number, not the constant under test
        let (_d, root, g) = setup();
        let mut at_cap = PNG.to_vec();
        at_cap.resize(MIB_20, 0);
        fs::write(root.join("notes/max.png"), &at_cap).unwrap();
        assert_eq!(load(&g, &doc(&root), "max.png", None).unwrap().bytes.unwrap().len(), MIB_20);
        at_cap.push(0);
        fs::write(root.join("notes/big.png"), &at_cap).unwrap();
        assert_eq!(code(load(&g, &doc(&root), "big.png", None)), ImageCode::TooLarge);
    }

    #[test]
    fn missing_is_reported_only_inside_a_granted_folder() {
        let (_d, root, g) = setup();
        assert_eq!(code(load(&g, &doc(&root), "imgs/none.png", None)), ImageCode::Missing);
        assert_eq!(code(load(&g, &doc(&root), "../none.png", None)), ImageCode::Denied);
        assert_eq!(code(load(&g, &doc(&root), "../nodir/none.png", None)), ImageCode::Denied);
        // Ungranted existing and ungranted missing look the same.
        fs::write(root.join("x.png"), PNG).unwrap();
        let a = load(&g, &doc(&root), "../x.png", None).unwrap_err();
        let b = load(&g, &doc(&root), "../y.png", None).unwrap_err();
        assert_eq!((a.code, b.code), (ImageCode::Denied, ImageCode::Denied));
    }

    #[test]
    fn no_folder_grant_means_denied_even_for_a_granted_document() {
        let (_d, root) = dir();
        fs::write(root.join("doc.md"), "x").unwrap();
        fs::write(root.join("a.png"), PNG).unwrap();
        let g = Grants::default();
        g.grant(&root.join("doc.md")).unwrap();
        g.grant(&root.join("a.png")).unwrap(); // even a file grant on the image itself
        assert_eq!(code(load(&g, &root.join("doc.md").to_string_lossy(), "a.png", None)), ImageCode::Denied);
    }

    #[test]
    fn folder_grant_is_read_only_and_for_images_only() {
        let (_d, root, g) = setup();
        let md = root.join("notes/doc.md");
        assert!(g.check(&md, Op::Read).is_err(), "a folder grant never lets read_file in");
        assert!(g.check(&md, Op::Write).is_err());
        assert!(g.check(&root.join("notes/imgs/a.png"), Op::Read).is_err());
        assert!(crate::files::write_granted(&g, &root.join("notes/imgs/a.png"), "x").is_err());
        assert_eq!(fs::read(root.join("notes/imgs/a.png")).unwrap(), PNG);
        assert!(g.grant_image_folder(&md).is_err(), "only a folder");
        assert!(g.grant_image_folder(&root.join("nope")).is_err());
    }

    #[test]
    fn unchanged_key_skips_the_bytes_and_a_change_sends_them() {
        let (_d, root, g) = setup();
        let first = load(&g, &doc(&root), "imgs/a.png", None).unwrap();
        let again = load(&g, &doc(&root), "imgs/a.png", Some(&first.key)).unwrap();
        assert_eq!((again.key.as_str(), again.bytes), (first.key.as_str(), None));
        let mut grown = PNG.to_vec();
        grown.push(1);
        fs::write(root.join("notes/imgs/a.png"), &grown).unwrap();
        let changed = load(&g, &doc(&root), "imgs/a.png", Some(&first.key)).unwrap();
        assert_ne!(changed.key, first.key);
        assert_eq!(changed.bytes.as_deref(), Some(grown.as_slice()));
        // Same bytes, but the file replaced (new inode): a new key.
        fs::remove_file(root.join("notes/imgs/a.png")).unwrap();
        fs::write(root.join("notes/imgs/a.png"), &grown).unwrap();
        assert_ne!(load(&g, &doc(&root), "imgs/a.png", Some(&changed.key)).unwrap().key, changed.key);
    }

    #[test]
    fn frame_layout() {
        let f = frame(&Image { key: "k".into(), mime: "image/png", bytes: Some(vec![1, 2]) });
        let n = u32::from_be_bytes(f[..4].try_into().unwrap()) as usize;
        let header: serde_json::Value = serde_json::from_slice(&f[4..4 + n]).unwrap();
        assert_eq!(header, serde_json::json!({ "key": "k", "mime": "image/png", "unchanged": false }));
        assert_eq!(&f[4 + n..], [1, 2]);
        let f = frame(&Image { key: "k".into(), mime: "", bytes: None });
        let n = u32::from_be_bytes(f[..4].try_into().unwrap()) as usize;
        assert_eq!(f.len(), 4 + n);
        assert!(String::from_utf8_lossy(&f[4..]).contains("\"unchanged\":true"));
    }

    /// Ends every panel with `result`; records where it started.
    struct FakePicker {
        result: Option<PathBuf>,
        starts: Arc<Mutex<Vec<Option<PathBuf>>>>,
    }

    impl FolderPicker for FakePicker {
        fn pick(&self, _: &dyn Parent, start: Option<PathBuf>) -> Picked {
            self.starts.lock().unwrap().push(start);
            let r = self.result.clone();
            Box::pin(async move { r })
        }
    }

    /// `pick_image_folder` through the app's IPC handler with the panel ending in `result`.
    fn pick(grants: Grants, result: Option<PathBuf>, doc: Option<&str>) -> (Result<serde_json::Value, serde_json::Value>, Vec<Option<PathBuf>>, tauri::App<tauri::test::MockRuntime>) {
        let starts = Arc::new(Mutex::new(Vec::new()));
        let picker = FakePicker { result, starts: starts.clone() };
        let builder = tauri::test::mock_builder().manage(grants).manage(FolderPickers(Box::new(picker)));
        let (app, got) = crate::ipc_test::invoke_keeping(builder, "pick_image_folder", serde_json::json!({ "doc": doc }));
        let starts = starts.lock().unwrap().clone();
        (got, starts, app)
    }

    #[test]
    fn folder_is_granted_only_through_the_panel() {
        let (_d, root) = dir();
        let notes = root.join("notes");
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("doc.md"), "x").unwrap();
        fs::write(notes.join("a.png"), PNG).unwrap();
        let docp = notes.join("doc.md").to_string_lossy().into_owned();
        // Cancelled: nothing granted.
        let (got, _, app) = pick(Grants::default(), None, Some(&docp));
        assert_eq!(got.unwrap(), serde_json::Value::Null);
        assert_eq!(code(load(&app.state::<Grants>(), &docp, "a.png", None)), ImageCode::Denied);
        // Picked: exactly the picked folder (canonical), whatever the webview named as `doc`.
        let elsewhere = root.join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        fs::write(elsewhere.join("e.png"), PNG).unwrap();
        let (got, _, app) = pick(Grants::default(), Some(notes.join("../notes")), Some(&elsewhere.join("x.md").to_string_lossy()));
        assert_eq!(got.unwrap(), serde_json::json!(notes.to_string_lossy()));
        let g = app.state::<Grants>();
        assert!(load(&g, &docp, "a.png", None).is_ok());
        assert_eq!(code(load(&g, &elsewhere.join("x.md").to_string_lossy(), "e.png", None)), ImageCode::Denied);
        assert!(g.check(&notes.join("doc.md"), Op::Read).is_err(), "read-only, images only");
        // A file picked (not a folder): an error, nothing granted.
        let (got, _, app) = pick(Grants::default(), Some(notes.join("a.png")), None);
        assert!(got.is_err());
        assert_eq!(code(load(&app.state::<Grants>(), &docp, "a.png", None)), ImageCode::Denied);
    }

    #[test]
    fn panel_starts_in_the_folder_of_a_granted_document_only() {
        let (_d, root) = dir();
        fs::write(root.join("doc.md"), "x").unwrap();
        let docp = root.join("doc.md").to_string_lossy().into_owned();
        let (_, starts, _app) = pick(Grants::default(), None, Some(&docp));
        assert_eq!(starts, [None], "ungranted document: the webview can't aim the panel");
        let g = Grants::default();
        g.grant(&root.join("doc.md")).unwrap();
        let (_, starts, _app) = pick(g, None, Some(&docp));
        assert_eq!(starts, [Some(root.clone())]);
        let (_, starts, _app) = pick(Grants::default(), None, None);
        assert_eq!(starts, [None]);
    }

    /// The only caller of `grant_image_folder` outside tests is `pick_image_folder`.
    #[test]
    fn image_folders_are_granted_only_by_the_panel_command() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut callers = Vec::new();
        let mut stack = vec![src];
        while let Some(d) = stack.pop() {
            for e in fs::read_dir(d).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                    continue;
                }
                let text = fs::read_to_string(&p).unwrap();
                let code = text.split("#[cfg(test)]").next().unwrap();
                for (i, _) in code.match_indices(".grant_image_folder(") {
                    let fn_start = code[..i].rfind("fn ").unwrap();
                    let name: String = code[fn_start + 3..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                    callers.push(format!("{}:{name}", p.file_name().unwrap().to_string_lossy()));
                }
            }
        }
        assert_eq!(callers, ["images.rs:pick_image_folder"]);
    }

    #[test]
    fn csp_allows_blob_images_only() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let img = csp.split(';').map(str::trim).find(|d| d.starts_with("img-src")).expect("img-src directive");
        assert_eq!(img, "img-src 'self' blob:");
        assert!(csp.contains("default-src 'self'"));
        assert!(!csp.contains("data:") && !csp.contains("asset:") && !csp.contains("http://asset.localhost"));
    }
}
