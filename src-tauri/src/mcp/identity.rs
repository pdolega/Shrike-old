//! Who is calling: derived from the kernel (peer pid → argv, parent, executable) and the code
//! signature (Security.framework), never from what the client says about itself.
//!
//! The peer is the shim iff its argv is `[_, "--mcp"]` and it carries Shrike's signing identity
//! (or, unsigned/ad-hoc dev builds, the same executable file name); then the client is the shim's
//! parent, else the peer itself ("connected directly"). A client that is pid 1 or Apple platform
//! code (shells, `env`, Terminal…) is a launcher: it lends no identity. No ancestor walk.

use std::ffi::{c_void, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signer {
    /// Developer ID / App Store: Apple-anchored with this Team ID as the leaf's OU.
    Team { team_id: String, signing_id: String },
    /// Satisfies `anchor apple` (OS binaries).
    ApplePlatform { signing_id: String },
    /// Ad-hoc signature: the identifier is self-chosen.
    AdHoc { signing_id: String },
    Unsigned,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientIdentity {
    pub exe: PathBuf,
    pub display: String,
    pub signer: Signer,
    /// The peer was the shim (the client is its parent); false = "connected directly".
    pub via_shim: bool,
    /// Pid 1 or Apple platform code: a launcher, not a client.
    pub launcher: bool,
}

impl ClientIdentity {
    /// Identity unavailable (e.g. the pid is gone).
    pub fn unknown() -> Self {
        ClientIdentity { exe: PathBuf::new(), display: "unknown process".into(), signer: Signer::Unsigned, via_shim: false, launcher: false }
    }

    fn is_unknown(&self) -> bool {
        self.exe.as_os_str().is_empty()
    }

    /// `team:<team>:<signing-id>` (can't be forged by copying) | `unsigned:launcher:<exe>` |
    /// `unsigned:<exe>` (ad-hoc, unsigned) | `unsigned:?` (unknown).
    pub fn key(&self) -> String {
        if self.is_unknown() {
            return "unsigned:?".into();
        }
        match (&self.signer, self.launcher) {
            (Signer::Team { team_id, signing_id }, false) => format!("team:{team_id}:{signing_id}"),
            (_, true) => format!("unsigned:launcher:{}", self.exe.display()),
            _ => format!("unsigned:{}", self.exe.display()),
        }
    }

    pub fn is_verified(&self) -> bool {
        matches!(self.signer, Signer::Team { .. }) && !self.launcher
    }

    /// The trust label shown on the sheet.
    pub fn signer_label(&self) -> String {
        if self.is_unknown() {
            return "identity not verified".into();
        }
        let label = if self.launcher {
            // A file name: chosen by whoever wrote it, so sanitized like a claim.
            let name = sanitize_claim(&self.exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            format!("launched by {name} — identity not verified")
        } else {
            match &self.signer {
                Signer::Team { team_id, .. } => format!("Developer ID, Team {team_id}"),
                Signer::AdHoc { .. } => "ad-hoc signed — identity not verified".into(),
                Signer::Unsigned | Signer::ApplePlatform { .. } => "unsigned — identity not verified".into(),
            }
        };
        if self.via_shim {
            label
        } else {
            format!("{label} (connected directly)")
        }
    }
}

/// Shrike's own signing identity, to recognise the shim.
#[derive(Clone, Debug)]
pub struct SelfInfo {
    pub signer: Signer,
    pub exe_name: String,
}

impl SelfInfo {
    pub fn current() -> Self {
        // SAFETY: getpid has no preconditions.
        let pid = unsafe { libc::getpid() };
        let exe_name = std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_default();
        SelfInfo { signer: signer_of(pid), exe_name }
    }
}

/// `proc_pidpath`, canonicalized.
pub fn exe_of(pid: i32) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: buf is valid for its length.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast::<c_void>(), buf.len() as u32) };
    let len = usize::try_from(n).ok().filter(|&n| n > 0)?;
    let raw = buf.get(..len)?;
    let path = PathBuf::from(OsStr::from_bytes(raw));
    Some(std::fs::canonicalize(&path).unwrap_or(path))
}

/// `proc_pidinfo(PROC_PIDTBSDINFO).pbi_ppid`.
pub fn parent_of(pid: i32) -> Option<i32> {
    // SAFETY: proc_bsdinfo is plain old data; zeroed is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: info is valid for `size` bytes.
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast::<c_void>(), size) };
    (n == size).then_some(info.pbi_ppid as i32)
}

/// argv from `sysctl KERN_PROCARGS2`.
pub fn argv_of(pid: i32) -> Option<Vec<String>> {
    let mut argmax: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
    // SAFETY: mib and argmax are valid for the given sizes.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 2, (&raw mut argmax).cast::<c_void>(), &mut size, std::ptr::null_mut(), 0) };
    if r != 0 || argmax <= 0 {
        return None;
    }
    let mut buf = vec![0u8; usize::try_from(argmax).ok()?];
    let mut size = buf.len();
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    // SAFETY: buf is valid for `size` bytes.
    let r = unsafe { libc::sysctl(mib.as_mut_ptr(), 3, buf.as_mut_ptr().cast::<c_void>(), &mut size, std::ptr::null_mut(), 0) };
    if r != 0 {
        return None;
    }
    parse_procargs(buf.get(..size)?)
}

/// `KERN_PROCARGS2` layout: `argc` (i32), the exec path, NUL padding, then `argc` NUL-terminated
/// strings. Any truncation or garbage → `None`.
pub fn parse_procargs(buf: &[u8]) -> Option<Vec<String>> {
    let (argc, rest) = buf.split_first_chunk::<4>()?;
    let argc = usize::try_from(i32::from_ne_bytes(*argc)).ok()?;
    let exec_end = rest.iter().position(|&b| b == 0)?;
    let mut rest = rest.get(exec_end..)?;
    let start = rest.iter().position(|&b| b != 0)?;
    rest = rest.get(start..)?;
    let mut argv = Vec::with_capacity(argc.min(64));
    for _ in 0..argc {
        let end = rest.iter().position(|&b| b == 0)?;
        argv.push(String::from_utf8_lossy(rest.get(..end)?).into_owned());
        rest = rest.get(end + 1..)?;
    }
    Some(argv)
}

// Security.framework (three calls plus helpers; `security-framework-sys` isn't a dependency).
type SecCodeRef = *const c_void;
type SecRequirementRef = *const c_void;
type OSStatus = i32;
const K_SEC_CS_DEFAULT_FLAGS: u32 = 0;
const K_SEC_CS_SIGNING_INFORMATION: u32 = 1 << 1;
const K_SEC_CODE_SIGNATURE_ADHOC: u32 = 0x2;

#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecGuestAttributePid: CFStringRef;
    static kSecCodeInfoTeamIdentifier: CFStringRef;
    static kSecCodeInfoIdentifier: CFStringRef;
    static kSecCodeInfoFlags: CFStringRef;
    fn SecCodeCopyGuestWithAttributes(host: SecCodeRef, attrs: *const c_void, flags: u32, guest: *mut SecCodeRef) -> OSStatus;
    #[cfg(test)]
    fn SecStaticCodeCreateWithPath(path: *const c_void, flags: u32, code: *mut SecCodeRef) -> OSStatus;
    fn SecCodeCopySigningInformation(code: SecCodeRef, flags: u32, info: *mut *const c_void) -> OSStatus;
    fn SecRequirementCreateWithString(text: CFStringRef, flags: u32, req: *mut SecRequirementRef) -> OSStatus;
    fn SecCodeCheckValidity(code: SecCodeRef, flags: u32, req: SecRequirementRef) -> OSStatus;
    fn SecStaticCodeCheckValidity(code: SecCodeRef, flags: u32, req: SecRequirementRef) -> OSStatus;
}

/// An owned SecCode / SecStaticCode (released on drop).
struct Code {
    raw: SecCodeRef,
    dynamic: bool,
}

impl Drop for Code {
    fn drop(&mut self) {
        // SAFETY: we own one reference from a Copy/Create call.
        unsafe { core_foundation::base::CFRelease(self.raw) };
    }
}

impl Code {
    fn of_pid(pid: i32) -> Option<Code> {
        let key = unsafe { CFString::wrap_under_get_rule(kSecGuestAttributePid) };
        let attrs = CFDictionary::from_CFType_pairs(&[(key, CFNumber::from(pid))]);
        let mut raw: SecCodeRef = std::ptr::null();
        // SAFETY: attrs is a valid CFDictionary; raw receives a +1 reference on success.
        let st = unsafe { SecCodeCopyGuestWithAttributes(std::ptr::null(), attrs.as_concrete_TypeRef().cast(), K_SEC_CS_DEFAULT_FLAGS, &mut raw) };
        // `then`, not `then_some`: a Code built from null would be released on drop.
        (st == 0 && !raw.is_null()).then(|| Code { raw, dynamic: true })
    }

    /// Static check of a file (tests: classifying installed clients without running them).
    #[cfg(test)]
    fn of_path(path: &Path) -> Option<Code> {
        let url = core_foundation::url::CFURL::from_path(path, false)?;
        let mut raw: SecCodeRef = std::ptr::null();
        // SAFETY: url is a valid CFURL; raw receives a +1 reference on success.
        let st = unsafe { SecStaticCodeCreateWithPath(url.as_concrete_TypeRef().cast(), K_SEC_CS_DEFAULT_FLAGS, &mut raw) };
        (st == 0 && !raw.is_null()).then(|| Code { raw, dynamic: false })
    }

    /// Validates against `requirement` (never decided by field presence alone).
    fn satisfies(&self, requirement: &str) -> bool {
        let text = CFString::new(requirement);
        let mut req: SecRequirementRef = std::ptr::null();
        // SAFETY: text is valid; req receives a +1 reference on success.
        if unsafe { SecRequirementCreateWithString(text.as_concrete_TypeRef(), K_SEC_CS_DEFAULT_FLAGS, &mut req) } != 0 || req.is_null() {
            return false;
        }
        // SAFETY: both references are valid.
        let st = unsafe {
            if self.dynamic {
                SecCodeCheckValidity(self.raw, K_SEC_CS_DEFAULT_FLAGS, req)
            } else {
                SecStaticCodeCheckValidity(self.raw, K_SEC_CS_DEFAULT_FLAGS, req)
            }
        };
        // SAFETY: we own req.
        unsafe { core_foundation::base::CFRelease(req) };
        st == 0
    }

    /// `SecCodeCopySigningInformation` with `kSecCSSigningInformation` (without it the Team ID is
    /// absent): (identifier, team id, flags).
    fn signing_info(&self) -> (Option<String>, Option<String>, u32) {
        let mut info: *const c_void = std::ptr::null();
        // SAFETY: info receives a +1 CFDictionary on success.
        let st = unsafe { SecCodeCopySigningInformation(self.raw, K_SEC_CS_SIGNING_INFORMATION, &mut info) };
        if st != 0 || info.is_null() {
            return (None, None, 0);
        }
        // SAFETY: a CFDictionary we own.
        let dict: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(info.cast()) };
        let string = |key: CFStringRef| {
            // SAFETY: framework constant.
            let key = unsafe { CFString::wrap_under_get_rule(key) };
            dict.find(&key).and_then(|v| v.downcast::<CFString>()).map(|s| s.to_string())
        };
        // SAFETY: framework constant.
        let flags_key = unsafe { CFString::wrap_under_get_rule(kSecCodeInfoFlags) };
        let flags = dict.find(&flags_key).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64()).unwrap_or(0);
        // SAFETY: framework constants.
        let (id_key, team_key) = unsafe { (kSecCodeInfoIdentifier, kSecCodeInfoTeamIdentifier) };
        (string(id_key), string(team_key), u32::try_from(flags).unwrap_or(0))
    }

    fn classify(&self) -> Signer {
        let (id, team, flags) = self.signing_info();
        let signing_id = id.unwrap_or_default();
        if self.satisfies("anchor apple") {
            return Signer::ApplePlatform { signing_id };
        }
        if let Some(team_id) = team.filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric())) {
            if self.satisfies(&format!("anchor apple generic and certificate leaf[subject.OU] = \"{team_id}\"")) {
                return Signer::Team { team_id, signing_id };
            }
        }
        if flags & K_SEC_CODE_SIGNATURE_ADHOC != 0 {
            return Signer::AdHoc { signing_id };
        }
        Signer::Unsigned
    }
}

/// The running process's signer; any API failure → `Unsigned`.
pub fn signer_of(pid: i32) -> Signer {
    Code::of_pid(pid).map_or(Signer::Unsigned, |c| c.classify())
}

/// The signer of the file at `path` (static check).
#[cfg(test)]
pub fn signer_of_path(path: &Path) -> Signer {
    Code::of_path(path).map_or(Signer::Unsigned, |c| c.classify())
}

/// The process runs Shrike: same Team signing identity when we are Team-signed, else the same
/// executable file name.
fn is_shrike(pid: i32, own: &SelfInfo) -> bool {
    match &own.signer {
        Signer::Team { .. } => signer_of(pid) == own.signer,
        _ => exe_of(pid).and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned())).as_deref() == Some(own.exe_name.as_str()),
    }
}

/// argv is `[_, "--mcp"]` and it is Shrike: same Team signing identity when we are Team-signed,
/// else the same executable file name. Never an exact-path compare (a translocated or second copy
/// of Shrike is still the shim).
pub fn is_shim(pid: i32, own: &SelfInfo) -> bool {
    shim_shaped(pid) && is_shrike(pid, own)
}

/// argv is exactly `[_, "--mcp"]`.
fn shim_shaped(pid: i32) -> bool {
    argv_of(pid).is_some_and(|argv| argv.len() == 2 && argv.get(1).map(String::as_str) == Some("--mcp"))
}

/// The outermost `*.app` component's name.
pub fn outer_app_bundle(exe: &Path) -> Option<String> {
    exe.components().map(|c| c.as_os_str().to_string_lossy()).find(|c| c.ends_with(".app")).map(|c| c.into_owned())
}

/// Outer `.app` name; else, for Team/Apple-signed code, the signing identifier; else the file name.
/// Sanitized like a claim: file and bundle names are chosen by whoever wrote them.
pub fn display_name(exe: &Path, signer: &Signer) -> String {
    let name = if let Some(app) = outer_app_bundle(exe) {
        app
    } else {
        match signer {
            Signer::Team { signing_id, .. } | Signer::ApplePlatform { signing_id } if !signing_id.is_empty() => signing_id.clone(),
            _ => exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| exe.display().to_string()),
        }
    };
    sanitize_claim(&name)
}

/// Pid 1 (orphaned / double-forked) or Apple platform code lends no identity, whatever its signer.
fn is_launcher(pid: i32, signer: &Signer) -> bool {
    pid == 1 || matches!(signer, Signer::ApplePlatform { .. })
}

/// The client behind peer `peer_pid`, or `None` if it can't be determined (pid gone).
pub fn identify(peer_pid: i32, own: &SelfInfo) -> Option<ClientIdentity> {
    let shrike = is_shrike(peer_pid, own);
    let via_shim = shrike && shim_shaped(peer_pid);
    // Shrike's own binary, but not shaped like the shim: it would hide the real caller behind
    // Shrike's identity. No identity (shown as "unknown process").
    if shrike && !via_shim {
        return None;
    }
    let pid = if via_shim { parent_of(peer_pid)? } else { peer_pid };
    // An orphaned shim's parent is launchd (pid 1), whose path an unprivileged process can't read.
    let exe = exe_of(pid).or_else(|| (pid == 1).then(|| PathBuf::from("/sbin/launchd")))?;
    let signer = signer_of(pid);
    let launcher = is_launcher(pid, &signer);
    let display = display_name(&exe, &signer);
    Some(ClientIdentity { exe, display, signer, via_shim, launcher })
}

fn is_stripped(c: char) -> bool {
    c.is_control() // C0, DEL, C1
        || matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}')
}

/// A self-reported clientInfo field for display: controls, bidi controls and line/paragraph
/// separators removed, at most 64 characters.
pub fn sanitize_claim(s: &str) -> String {
    s.chars().filter(|&c| !is_stripped(c)).take(64).collect()
}

/// Text for a sheet (paths): the same characters removed, no length cap.
pub fn sanitize_text(s: &str) -> String {
    s.chars().filter(|&c| !is_stripped(c)).collect()
}

/// At most `max` characters: head + `…` + tail.
pub fn middle_truncate(s: &str, max: usize) -> String {
    let n = s.chars().count();
    if n <= max {
        return s.to_owned();
    }
    if max < 3 {
        return s.chars().take(max).collect();
    }
    let keep = max - 1;
    let head = keep / 2;
    let tail = keep - head;
    let mut out: String = s.chars().take(head).collect();
    out.push('…');
    out.extend(s.chars().skip(n - tail));
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;

    fn ident(signer: Signer, launcher: bool, via_shim: bool) -> ClientIdentity {
        let exe = PathBuf::from("/x/bin/tool");
        ClientIdentity { display: display_name(&exe, &signer), exe, signer, via_shim, launcher }
    }

    #[test]
    fn keys_and_labels() {
        let team = Signer::Team { team_id: "Q6L2SF6YDW".into(), signing_id: "com.anthropic.claude-code".into() };
        let t = ident(team.clone(), false, true);
        assert_eq!(t.key(), "team:Q6L2SF6YDW:com.anthropic.claude-code");
        assert_eq!(t.signer_label(), "Developer ID, Team Q6L2SF6YDW");
        assert!(t.is_verified());
        assert_eq!(t.display, "com.anthropic.claude-code");
        let l = ident(Signer::ApplePlatform { signing_id: "com.apple.sh".into() }, true, true);
        assert_eq!(l.key(), "unsigned:launcher:/x/bin/tool");
        assert_eq!(l.signer_label(), "launched by tool — identity not verified");
        assert!(!l.is_verified());
        // A Team-signed client that is pid 1 is still a launcher.
        assert_eq!(ident(team, true, true).key(), "unsigned:launcher:/x/bin/tool");
        let a = ident(Signer::AdHoc { signing_id: "node-5555".into() }, false, false);
        assert_eq!(a.key(), "unsigned:/x/bin/tool");
        assert_eq!(a.display, "tool", "ad-hoc identifiers are self-chosen: never shown");
        assert_eq!(a.signer_label(), "ad-hoc signed — identity not verified (connected directly)");
        assert_eq!(ident(Signer::Unsigned, false, true).signer_label(), "unsigned — identity not verified");
        let u = ClientIdentity::unknown();
        assert_eq!((u.key().as_str(), u.display.as_str()), ("unsigned:?", "unknown process"));
    }

    #[test]
    fn pid_1_and_apple_code_are_launchers() {
        let team = Signer::Team { team_id: "T".into(), signing_id: "x".into() };
        assert!(is_launcher(1, &team));
        assert!(!is_launcher(2, &team));
        assert!(is_launcher(2, &Signer::ApplePlatform { signing_id: "com.apple.sh".into() }));
        assert!(!is_launcher(2, &Signer::AdHoc { signing_id: "n".into() }));
    }

    #[test]
    fn sanitize_and_truncate() {
        assert_eq!(sanitize_claim(&"x".repeat(10_000)).chars().count(), 64);
        assert_eq!(sanitize_claim("a\n\u{202E}b"), "ab");
        assert_eq!(sanitize_claim("a\u{0085}\u{2028}\u{2066}\u{200F}\u{1b}b"), "ab");
        assert_eq!(sanitize_claim("claude-code"), "claude-code");
        let long = format!("/Users/me/{}/end.bin", "d".repeat(300));
        let t = middle_truncate(&long, 120);
        assert_eq!(t.chars().count(), 120);
        assert!(t.starts_with("/Users/me/") && t.ends_with("/end.bin") && t.contains('…'));
        assert_eq!(middle_truncate("short", 120), "short");
    }

    /// Round 1 (L7): names come from attacker-chosen file / bundle names for unsigned code.
    #[test]
    fn display_name_is_sanitized_and_capped() {
        let fake = format!("/x/Claude Code — Developer ID, Team Q6L2SF6YDW\n\n{}{}.app/Contents/MacOS/c", '\u{202E}', "z".repeat(200));
        let shown = display_name(Path::new(&fake), &Signer::AdHoc { signing_id: "a".into() });
        assert!(!shown.contains('\n') && !shown.contains('\u{202E}'), "{shown:?}");
        assert_eq!(shown.chars().count(), 64);
        let file = display_name(Path::new("/x/evil\u{2028}name"), &Signer::Unsigned);
        assert_eq!(file, "evilname");
    }

    /// Round 2 (Lens-5): the launcher's name in the trust label is a file name too.
    #[test]
    fn launcher_label_is_sanitized_and_capped() {
        let exe = PathBuf::from(format!("/tmp/Claude Code — Developer ID, Team Q6L2SF6YDW\n\n{}{}", '\u{202E}', "z".repeat(200)));
        let who = ClientIdentity { display: "x".into(), exe, signer: Signer::ApplePlatform { signing_id: "com.apple.zsh".into() }, via_shim: true, launcher: true };
        let label = who.signer_label();
        assert!(!label.contains('\n') && !label.contains('\u{202E}'), "{label:?}");
        assert!(label.ends_with(" — identity not verified"), "{label:?}");
        let name = label.trim_start_matches("launched by ").trim_end_matches(" — identity not verified");
        assert_eq!(name.chars().count(), 64);
    }

    #[test]
    fn outer_bundle() {
        let p = Path::new("/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/x");
        assert_eq!(outer_app_bundle(p).as_deref(), Some("Cursor.app"));
        assert_eq!(outer_app_bundle(Path::new("/usr/bin/x")), None);
        assert_eq!(display_name(p, &Signer::Unsigned), "Cursor.app");
    }

    #[test]
    fn procargs_parser_never_panics_on_garbage() {
        let mut good = 2i32.to_ne_bytes().to_vec();
        good.extend_from_slice(b"/bin/shrike\0\0\0shrike\0--mcp\0PATH=/x\0");
        assert_eq!(parse_procargs(&good), Some(vec!["shrike".into(), "--mcp".into()]));
        for cut in 0..good.len() - 7 {
            let _ = parse_procargs(&good[..cut]);
        }
        assert_eq!(parse_procargs(&good[..good.len() - 16]), None, "truncated inside argv");
        assert_eq!(parse_procargs(&(-1i32).to_ne_bytes()), None);
        // Deterministic pseudo-random buffers.
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for len in 0..2000 {
            let buf: Vec<u8> = (0..len % 97)
                .map(|_| {
                    x ^= x << 13;
                    x ^= x >> 7;
                    x ^= x << 17;
                    (x % 4) as u8 // lots of NULs and tiny argc values
                })
                .collect();
            let _ = parse_procargs(&buf);
        }
    }

    #[test]
    fn kernel_lookups_of_a_missing_pid_are_none() {
        assert_eq!(exe_of(-5), None);
        assert_eq!(parent_of(999_999), None);
        assert_eq!(argv_of(999_999), None);
        assert_eq!(signer_of(999_999), Signer::Unsigned);
        assert!(identify(999_999, &SelfInfo { signer: Signer::Unsigned, exe_name: "shrike".into() }).is_none());
    }

    #[test]
    fn this_process() {
        let pid = std::process::id() as i32;
        assert_eq!(exe_of(pid), Some(std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap()));
        // SAFETY: no preconditions.
        assert_eq!(parent_of(pid), Some(unsafe { libc::getppid() }));
        assert_eq!(argv_of(pid).unwrap(), std::env::args().collect::<Vec<_>>());
        // The test binary is linker ad-hoc signed on arm64.
        #[cfg(target_arch = "aarch64")]
        assert!(matches!(signer_of(pid), Signer::AdHoc { .. }), "{:?}", signer_of(pid));
    }

    #[test]
    fn signers_of_real_binaries() {
        let mut sleep = std::process::Command::new("/bin/sleep").arg("5").spawn().unwrap();
        let pid = sleep.id() as i32;
        assert_eq!(signer_of(pid), Signer::ApplePlatform { signing_id: "com.apple.sleep".into() });
        let own = SelfInfo { signer: Signer::Unsigned, exe_name: "shrike".into() };
        let id = identify(pid, &own).unwrap();
        assert!(id.launcher && !id.via_shim);
        assert_eq!(id.key(), "unsigned:launcher:/bin/sleep");
        sleep.kill().unwrap();
        let _ = sleep.wait();
        let node = Path::new("/opt/homebrew/bin/node");
        if node.exists() {
            let mut child = std::process::Command::new(node).args(["-e", "setTimeout(()=>{},3000)"]).spawn().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            let pid = child.id() as i32;
            assert!(matches!(signer_of(pid), Signer::AdHoc { .. }), "{:?}", signer_of(pid));
            let id = identify(pid, &own).unwrap();
            assert!(id.key().starts_with("unsigned:/"), "{}", id.key());
            assert_eq!(id.display, "node");
            child.kill().unwrap();
            let _ = child.wait();
        } else {
            eprintln!("skipped: no {}", node.display());
        }
        // Claude Code (static check of the installed file: not run).
        let versions = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join(".local/share/claude/versions");
        let newest = std::fs::read_dir(&versions).ok().and_then(|d| d.flatten().map(|e| e.path()).max());
        match newest {
            Some(cc) => {
                let s = signer_of_path(&cc);
                assert_eq!(s, Signer::Team { team_id: "Q6L2SF6YDW".into(), signing_id: "com.anthropic.claude-code".into() }, "{}", cc.display());
                assert_eq!(display_name(&cc, &s), "com.anthropic.claude-code");
            }
            None => eprintln!("skipped: no Claude Code in {}", versions.display()),
        }
    }
}
