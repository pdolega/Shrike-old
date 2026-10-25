//! Bridge protocol v1 (shim ↔ app): newline-delimited JSON over the Unix socket, private and
//! versioned (both ends ship in the same binary). Every line is capped at [`LINE_MAX`].

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

use super::types::{ClientInfo, ErrorCode, ToolError};

pub const PROTO: u32 = 1;
/// 2 MiB per line: above the worst case for any valid message (spec "Message cap").
pub const LINE_MAX: usize = 2 * 1024 * 1024;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// How long either end waits for the handshake line.
pub const HELLO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Unknown fields (e.g. a forged `ppid` in `hello`) are ignored: nothing here is trusted for identity.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ShimMsg {
    Hello { proto: u32, version: String, client: ClientInfo },
    Call { id: u64, tool: String, args: Value },
    Cancel { id: u64 },
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AppMsg {
    Welcome {
        proto: u32,
        version: String,
    },
    Error {
        code: ErrorCode,
        message: String,
    },
    Result {
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<ToolError>,
    },
}

impl AppMsg {
    pub fn result(id: u64, r: Result<Value, ToolError>) -> Self {
        match r {
            Ok(v) => AppMsg::Result { id, ok: true, value: Some(v), error: None },
            Err(e) => AppMsg::Result { id, ok: false, value: None, error: Some(e) },
        }
    }

    /// A `Result`'s outcome; a malformed one (ok without value, !ok without error) is `internal`.
    pub fn outcome(ok: bool, value: Option<Value>, error: Option<ToolError>) -> Result<Value, ToolError> {
        match (ok, value, error) {
            (true, Some(v), _) => Ok(v),
            (false, _, Some(e)) => Err(e),
            _ => Err(ToolError::internal("malformed reply from Shrike")),
        }
    }
}

#[derive(Debug)]
pub enum WireError {
    Io(std::io::Error),
    TooLarge,
    Json(serde_json::Error),
    /// EOF in the middle of a line.
    Truncated,
}

impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WireError::Io(e) => write!(f, "I/O error: {e}"),
            WireError::TooLarge => write!(f, "message over {LINE_MAX} bytes"),
            WireError::Json(e) => write!(f, "bad message: {e}"),
            WireError::Truncated => write!(f, "connection closed mid-message"),
        }
    }
}

/// Read one line (without buffering more than [`LINE_MAX`] of it) and parse it. `None` = clean EOF.
pub async fn read_msg<T: DeserializeOwned>(r: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<T>, WireError> {
    let mut line = Vec::new();
    loop {
        let buf = r.fill_buf().await.map_err(WireError::Io)?;
        if buf.is_empty() {
            return if line.is_empty() { Ok(None) } else { Err(WireError::Truncated) };
        }
        let (take, done) = match buf.iter().position(|&b| b == b'\n') {
            Some(i) => (i, true),
            None => (buf.len(), false),
        };
        if line.len() + take > LINE_MAX {
            return Err(WireError::TooLarge);
        }
        line.extend_from_slice(buf.get(..take).unwrap_or_default());
        r.consume(if done { take + 1 } else { take });
        if done {
            return serde_json::from_slice(&line).map(Some).map_err(WireError::Json);
        }
    }
}

/// Serialize and write one line; refuses (without writing) a message over [`LINE_MAX`].
pub async fn write_msg<T: Serialize>(w: &mut (impl AsyncWrite + Unpin), m: &T) -> Result<(), WireError> {
    let mut bytes = serde_json::to_vec(m).map_err(WireError::Json)?;
    if bytes.len() > LINE_MAX {
        return Err(WireError::TooLarge);
    }
    bytes.push(b'\n');
    w.write_all(&bytes).await.map_err(WireError::Io)?;
    w.flush().await.map_err(WireError::Io)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use crate::mcp::types::{parse, EditDocumentArgs, EDIT_TEXT_MAX};
    use serde_json::json;
    use tokio::io::BufReader;

    async fn round_trip<T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug>(m: T) {
        let mut buf = Vec::new();
        write_msg(&mut buf, &m).await.unwrap();
        assert_eq!(buf.iter().filter(|&&b| b == b'\n').count(), 1);
        let mut r = BufReader::new(&buf[..]);
        assert_eq!(read_msg::<T>(&mut r).await.unwrap(), Some(m));
        assert!(read_msg::<T>(&mut r).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn every_message_round_trips() {
        let client = ClientInfo { name: "claude-code".into(), title: None, version: "2.1.302".into() };
        round_trip(ShimMsg::Hello { proto: PROTO, version: VERSION.into(), client }).await;
        round_trip(ShimMsg::Call { id: 7, tool: "edit_document".into(), args: json!({"a": [1]}) }).await;
        round_trip(ShimMsg::Cancel { id: 7 }).await;
        round_trip(AppMsg::Welcome { proto: PROTO, version: VERSION.into() }).await;
        round_trip(AppMsg::Error { code: ErrorCode::ProtocolMismatch, message: "m".into() }).await;
        round_trip(AppMsg::result(7, Ok(json!({"x": 1})))).await;
        round_trip(AppMsg::result(7, Err(ToolError::new(ErrorCode::StaleRevision, "m")))).await;
    }

    #[test]
    fn spec_example_lines_parse() {
        let line = r#"{"type":"result","id":7,"ok":false,"error":{"code":"stale_revision","message":"…","retryable":true}}"#;
        let m: AppMsg = serde_json::from_str(line).unwrap();
        assert_eq!(m, AppMsg::result(7, Err(ToolError::new(ErrorCode::StaleRevision, "…"))));
    }

    #[test]
    fn unknown_type_is_rejected_and_unknown_hello_fields_are_dropped() {
        assert!(serde_json::from_str::<ShimMsg>(r#"{"type":"approve","id":1}"#).is_err());
        let forged = r#"{"type":"hello","proto":1,"version":"0.0.1","ppid":1,"client":{"name":"n","version":"v","pid":4}}"#;
        let m: ShimMsg = serde_json::from_str(forged).unwrap();
        assert_eq!(m, ShimMsg::Hello { proto: 1, version: "0.0.1".into(), client: ClientInfo { name: "n".into(), title: None, version: "v".into() } });
        assert!(!serde_json::to_string(&m).unwrap().contains("ppid"));
    }

    #[tokio::test]
    async fn oversize_lines_are_refused_both_ways() {
        let mut line = vec![b'x'; LINE_MAX + 1];
        line.push(b'\n');
        let mut r = BufReader::with_capacity(4096, &line[..]);
        assert!(matches!(read_msg::<Value>(&mut r).await, Err(WireError::TooLarge)));
        // Exactly LINE_MAX is fine.
        let s = format!("\"{}\"\n", "x".repeat(LINE_MAX - 2));
        assert!(read_msg::<Value>(&mut BufReader::new(s.as_bytes())).await.unwrap().is_some());
        let mut out = Vec::new();
        let big = ShimMsg::Call { id: 1, tool: "t".into(), args: json!("x".repeat(LINE_MAX)) };
        assert!(matches!(write_msg(&mut out, &big).await, Err(WireError::TooLarge)));
        assert!(out.is_empty(), "nothing written");
        assert!(matches!(read_msg::<Value>(&mut BufReader::new(&b"{\"a\""[..])).await, Err(WireError::Truncated)));
    }

    #[test]
    fn worst_case_edit_call_fits_a_line() {
        for unit in ["\u{1}", "漢", "😀", "\""] {
            let n = EDIT_TEXT_MAX / unit.encode_utf16().count();
            let args = json!({"documentId": "0b9e2b4c-6d1f-4c8e-9a51-2f0d6c1e7a33", "revision": u64::MAX,
                "edits": [{"from": u64::MAX, "to": u64::MAX, "insert": unit.repeat(n)}]});
            parse::<EditDocumentArgs>(args.clone()).unwrap();
            let line = serde_json::to_vec(&ShimMsg::Call { id: u64::MAX, tool: "edit_document".into(), args }).unwrap();
            assert!(line.len() < LINE_MAX, "{unit:?}: {}", line.len());
        }
    }
}
