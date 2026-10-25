//! The provider interface and its one implementation, the Anthropic Messages API. Network calls
//! happen here and nowhere else in Shrike.

use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::types::{AiError, ApiKey, Completion, CompletionRequest, ErrorCode, Message};

#[async_trait]
pub trait Provider: Send + Sync {
    /// One completion. Dropping the future aborts the request (the connection is closed).
    async fn complete(&self, key: &ApiKey, model: &str, req: &CompletionRequest) -> Result<Completion, AiError>;
}

pub const ANTHROPIC_URL: &str = "https://api.anthropic.com";
pub const ANTHROPIC_VERSION: &str = "2023-06-01";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Anthropic {
    client: reqwest::Client,
    base_url: String,
}

impl Anthropic {
    /// `base_url`: [`ANTHROPIC_URL`] in the app, a local test server in tests.
    pub fn new(base_url: &str) -> Result<Self, AiError> {
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            // The key travels in a header: never follow a redirect with it.
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("Shrike/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| AiError::new(ErrorCode::Internal, format!("couldn't set up the HTTP client: {e}")))?;
        Ok(Anthropic { client, base_url: base_url.trim_end_matches('/').to_owned() })
    }
}

#[async_trait]
impl Provider for Anthropic {
    async fn complete(&self, key: &ApiKey, model: &str, req: &CompletionRequest) -> Result<Completion, AiError> {
        let body = WireRequest { model, max_tokens: req.max_tokens(), system: req.system.as_deref(), messages: &req.messages };
        let resp = self
            .client
            .post(format!("{}/v1/messages", self.base_url))
            .header("x-api-key", key.expose())
            .header("anthropic-version", ANTHROPIC_VERSION)
            .json(&body)
            .send()
            .await
            .map_err(transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_owned);
        let bytes = resp.bytes().await.map_err(transport_error)?;
        if !(200..300).contains(&status) {
            return Err(status_error(status, &bytes, retry_after.as_deref(), key));
        }
        parse_message(&bytes)
    }
}

/// The Messages API request body, borrowing the request (no copy of up to 2 MB of text).
#[derive(Serialize)]
struct WireRequest<'a> {
    model: &'a str,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<&'a str>,
    messages: &'a [Message],
}

fn transport_error(e: reqwest::Error) -> AiError {
    if e.is_timeout() {
        AiError::new(ErrorCode::Timeout, "the Anthropic API didn't answer in time")
    } else {
        AiError::new(ErrorCode::Network, format!("couldn't reach the Anthropic API: {e}"))
    }
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    message: String,
}

/// The API's own detail is cut to this many characters, so the whole message stays within
/// [`super::types::MAX_MESSAGE_CHARS`] (and the retry hint is never cut off).
const MAX_DETAIL_CHARS: usize = 200;

/// A non-2xx answer, typed by status (spec, Errors). The message is the API's own, when it sent one,
/// with the key scrubbed before it is cut.
pub(crate) fn status_error(status: u16, body: &[u8], retry_after: Option<&str>, key: &ApiKey) -> AiError {
    let detail = serde_json::from_slice::<ErrorBody>(body).map(|b| b.error.message).unwrap_or_else(|_| format!("HTTP {status}"));
    let detail = key.scrub_and_cut(&detail, MAX_DETAIL_CHARS);
    let (code, what) = match status {
        401 => (ErrorCode::Auth, "The API key was rejected"),
        402 | 403 => (ErrorCode::Permission, "The API key isn't allowed to do this"),
        429 => (ErrorCode::RateLimited, "Rate limited"),
        529 => (ErrorCode::Overloaded, "The Anthropic API is overloaded"),
        500..=599 => (ErrorCode::Server, "The Anthropic API failed"),
        400..=499 => (ErrorCode::BadRequest, "The Anthropic API refused the request"),
        _ => (ErrorCode::MalformedResponse, "Unexpected answer from the Anthropic API"),
    };
    let mut e = AiError::new(code, format!("{what}: {detail}"));
    if code == ErrorCode::RateLimited {
        e.retry_after_secs = retry_after.and_then(retry_after_secs);
        if let Some(s) = e.retry_after_secs {
            e.message.push_str(&format!(" (retry after {s} s)"));
        }
    }
    e
}

/// `retry-after` as whole seconds. The HTTP-date form is dropped (no date parser in the
/// dependency graph; the API sends seconds).
fn retry_after_secs(v: &str) -> Option<u64> {
    let v = v.trim();
    if v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    v.parse().ok()
}

#[derive(Deserialize)]
struct MessageBody {
    #[serde(rename = "type")]
    kind: String,
    content: Vec<Block>,
    model: String,
    stop_reason: Option<String>,
}

#[derive(Deserialize)]
struct Block {
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
}

/// A 2xx body: `text` blocks concatenated, every other block (thinking, …) skipped.
pub(crate) fn parse_message(bytes: &[u8]) -> Result<Completion, AiError> {
    let malformed = |why: &str| AiError::new(ErrorCode::MalformedResponse, format!("unexpected answer from the Anthropic API: {why}"));
    let m: MessageBody = serde_json::from_slice(bytes).map_err(|e| malformed(&e.to_string()))?;
    if m.kind != "message" {
        return Err(malformed(&format!("type {:?}", m.kind)));
    }
    if m.stop_reason.as_deref() == Some("refusal") {
        return Err(AiError::new(ErrorCode::Refused, "The model declined this request"));
    }
    let mut text = String::new();
    for b in m.content.iter().filter(|b| b.kind == "text") {
        text.push_str(b.text.as_deref().ok_or_else(|| malformed("a text block without text"))?);
    }
    Ok(Completion { text, model: m.model, stop_reason: m.stop_reason })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use crate::ai::testserver::{self, Reply};
    use crate::ai::types::MAX_MESSAGE_CHARS;

    fn key() -> ApiKey {
        ApiKey::parse("sk-test-key-0123456789").unwrap()
    }

    fn req() -> CompletionRequest {
        serde_json::from_value(json!({"system": "be brief", "messages": [{"role": "user", "content": "hi"}], "maxTokens": 77})).unwrap()
    }

    const OK: &str = r#"{"type":"message","model":"m-1","stop_reason":"end_turn","content":[{"type":"thinking","thinking":""},{"type":"text","text":"Hel"},{"type":"text","text":"lo"}]}"#;

    #[tokio::test]
    async fn request_shape_and_success() {
        let server = testserver::start(vec![Reply::status(200, OK)]).await;
        let got = Anthropic::new(&server.url).unwrap().complete(&key(), "model-from-settings", &req()).await.unwrap();
        assert_eq!(got, Completion { text: "Hello".into(), model: "m-1".into(), stop_reason: Some("end_turn".into()) });
        let r = server.request(0).await;
        assert_eq!(r.method_path, "POST /v1/messages");
        assert_eq!(r.header("x-api-key"), Some("sk-test-key-0123456789"));
        assert_eq!(r.header("anthropic-version"), Some("2023-06-01"));
        assert_eq!(r.header("content-type"), Some("application/json"));
        let body: Value = serde_json::from_slice(&r.body).unwrap();
        assert_eq!(body, json!({"model": "model-from-settings", "max_tokens": 77, "system": "be brief", "messages": [{"role": "user", "content": "hi"}]}));
    }

    #[tokio::test]
    async fn no_system_no_field() {
        let server = testserver::start(vec![Reply::status(200, OK)]).await;
        let r: CompletionRequest = serde_json::from_value(json!({"messages": [{"role": "user", "content": "hi"}]})).unwrap();
        Anthropic::new(&server.url).unwrap().complete(&key(), "m", &r).await.unwrap();
        let body: Value = serde_json::from_slice(&server.request(0).await.body).unwrap();
        assert_eq!(body, json!({"model": "m", "max_tokens": 4096, "messages": [{"role": "user", "content": "hi"}]}));
    }

    #[tokio::test]
    async fn every_status_class_maps_to_its_code() {
        let api = |m: &str| format!(r#"{{"type":"error","error":{{"type":"x","message":"{m}"}}}}"#);
        // (status, code, retryable): the spec's table, not computed from `retryable()`.
        let cases = [
            (400, ErrorCode::BadRequest, false),
            (401, ErrorCode::Auth, false),
            (402, ErrorCode::Permission, false),
            (403, ErrorCode::Permission, false),
            (404, ErrorCode::BadRequest, false),
            (413, ErrorCode::BadRequest, false),
            (429, ErrorCode::RateLimited, true),
            (500, ErrorCode::Server, true),
            (503, ErrorCode::Server, true),
            (529, ErrorCode::Overloaded, true),
            (302, ErrorCode::MalformedResponse, false),
        ];
        let replies = cases.iter().map(|(s, _, _)| Reply::status(*s, &api(&format!("detail {s}"))).with_header("retry-after", "7")).collect();
        let server = testserver::start(replies).await;
        let a = Anthropic::new(&server.url).unwrap();
        for (status, code, retryable) in cases {
            let e = a.complete(&key(), "m", &req()).await.unwrap_err();
            assert_eq!(e.code, code, "{status}");
            assert_eq!(e.retryable, retryable, "{status}");
            assert!(e.message.contains(&format!("detail {status}")), "{status}: {}", e.message);
            assert_eq!(e.message.contains("retry after 7 s"), status == 429, "{}", e.message);
        }
    }

    #[test]
    fn retry_after_is_a_typed_field_and_survives_a_long_message() {
        let long = format!(r#"{{"type":"error","error":{{"type":"rate_limit_error","message":"{}"}}}}"#, "m".repeat(290));
        let e = status_error(429, long.as_bytes(), Some("7"), &key());
        assert_eq!(e.retry_after_secs, Some(7));
        assert!(e.message.ends_with(" (retry after 7 s)"), "{}", e.message);
        let k = ApiKey::parse("sk-x-0123456789abcdef").unwrap();
        let scrubbed = e.clone().scrubbed(&k);
        assert!(scrubbed.message.ends_with(" (retry after 7 s)") && scrubbed.message.chars().count() <= MAX_MESSAGE_CHARS, "{}", scrubbed.message);
        assert_eq!(serde_json::to_value(&e).unwrap()["retryAfterSecs"], 7);
        for bad in ["Wed, 21 Oct 2026 07:28:00 GMT", "1.5", "-3", "+3", "", " ", "99999999999999999999999"] {
            let e = status_error(429, b"{}", Some(bad), &key());
            assert_eq!(e.retry_after_secs, None, "{bad:?}");
            assert!(!e.message.contains("retry after"), "{bad:?}: {}", e.message);
            assert!(serde_json::to_value(&e).unwrap().get("retryAfterSecs").is_none());
        }
        assert_eq!(status_error(429, b"{}", Some(" 30 "), &key()).retry_after_secs, Some(30));
        assert_eq!(status_error(503, b"{}", Some("7"), &key()).retry_after_secs, None, "only for rate_limited");
        assert_eq!(status_error(429, b"{}", None, &key()).retry_after_secs, None);
    }

    /// R2-01: a copy of the key crossing the 200-char cut, repeated, or at the very end never
    /// leaves a fragment: the detail is scrubbed before it is cut.
    #[test]
    fn the_key_is_scrubbed_before_the_detail_is_cut() {
        let k = key(); // sk-test-key
        let secret = k.expose();
        let body = |m: &str| json!({"type": "error", "error": {"type": "authentication_error", "message": m}}).to_string();
        let mut details = Vec::new();
        // The key starting at every offset around the cut.
        for start in (MAX_DETAIL_CHARS - secret.len() - 2)..=(MAX_DETAIL_CHARS + 2) {
            details.push(format!("{}{secret} trailing text", "x".repeat(start)));
        }
        details.push(format!("{secret} {secret} {}{secret}{secret}", "y".repeat(180)));
        details.push(format!("{}{secret}", "z".repeat(150)));
        details.push(format!("{}{secret}", "z".repeat(MAX_DETAIL_CHARS - secret.len())));
        for d in details {
            for status in [401, 429] {
                let e = status_error(status, body(&d).as_bytes(), Some("7"), &k);
                for n in 4..=secret.len() {
                    assert!(!e.message.contains(&secret[..n]), "{n}-char key prefix in {:?}", e.message);
                }
                assert_eq!(e.clone().scrubbed(&k), e, "the backstop scrub has nothing left to do");
            }
        }
        let typed = status_error(429, body(&format!("{}{secret}", "x".repeat(195))).as_bytes(), Some("7"), &k);
        assert_eq!(typed.retry_after_secs, Some(7));
        assert!(typed.message.ends_with(" (retry after 7 s)"));
    }

    /// Codex's round-2 repro, end to end through the service.
    #[tokio::test]
    async fn a_key_crossing_the_cut_never_reaches_the_reply() {
        use crate::ai::keystore::MemoryStore;
        use crate::ai::service::{Ai, Settings};
        let secret = "sk-ant-secret-0123456789";
        let detail = format!("{}{}", "x".repeat(MAX_DETAIL_CHARS - secret.len() + 1), secret);
        let server = testserver::start(vec![Reply::status(401, &json!({"error": {"message": detail}}).to_string())]).await;
        let ai = Ai::new(std::sync::Arc::new(MemoryStore::with(secret)), std::sync::Arc::new(Anthropic::new(&server.url).unwrap()), Settings::default());
        let reply = ai.request("prefix".into(), "doc".into(), 0, ai.page(), req()).await;
        let json = serde_json::to_string(&reply).unwrap();
        assert!(!json.contains(&secret[..secret.len() - 1]), "{json}");
        assert_eq!(reply.error.unwrap().code, ErrorCode::Auth);
    }

    #[test]
    fn error_without_api_body_names_the_status() {
        assert_eq!(status_error(502, b"<html>bad gateway</html>", None, &key()).message, "The Anthropic API failed: HTTP 502");
    }

    /// Codex R4-02: block texts are joined exactly as sent — boundary spaces, newlines and leading
    /// indentation (Markdown) survive.
    #[test]
    fn text_blocks_are_concatenated_verbatim() {
        let cases: [&[&str]; 5] = [
            &["First ", "second\n\n    code\n"],
            &["  indented", " tail  "],
            &["\n", "\n\n", "x\n"],
            &["- item\n", "  - nested\n", "\t`tab`"],
            &[" ", "", " "],
        ];
        for blocks in cases {
            let content: Vec<Value> = blocks.iter().map(|t| json!({"type": "text", "text": t})).collect();
            let body = json!({"type": "message", "model": "m", "stop_reason": "end_turn", "content": content}).to_string();
            assert_eq!(parse_message(body.as_bytes()).unwrap().text, blocks.concat(), "{blocks:?}");
        }
    }

    #[test]
    fn malformed_and_refused_bodies() {
        for bad in ["", "not json", r#"{"type":"error","content":[],"model":"m"}"#, r#"{"type":"message","model":"m"}"#, r#"{"type":"message","model":"m","content":[{"type":"text"}]}"#] {
            assert_eq!(parse_message(bad.as_bytes()).unwrap_err().code, ErrorCode::MalformedResponse, "{bad}");
        }
        let refusal = r#"{"type":"message","model":"m","stop_reason":"refusal","content":[{"type":"text","text":"partial"}]}"#;
        assert_eq!(parse_message(refusal.as_bytes()).unwrap_err().code, ErrorCode::Refused);
        let empty = r#"{"type":"message","model":"m","stop_reason":"max_tokens","content":[]}"#;
        assert_eq!(parse_message(empty.as_bytes()).unwrap().text, "");
    }

    #[tokio::test]
    async fn network_failure() {
        // A port nothing listens on.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        drop(l);
        let e = Anthropic::new(&url).unwrap().complete(&key(), "m", &req()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Network);
        assert!(e.retryable);
    }

    #[tokio::test]
    async fn connection_dropped_mid_answer_is_network() {
        let server = testserver::start(vec![Reply::Hangup]).await;
        let e = Anthropic::new(&server.url).unwrap().complete(&key(), "m", &req()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Network);
    }

    #[tokio::test]
    async fn redirects_are_not_followed() {
        let server = testserver::start(vec![Reply::status(307, "").with_header("location", "http://127.0.0.1:1/steal")]).await;
        let e = Anthropic::new(&server.url).unwrap().complete(&key(), "m", &req()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::MalformedResponse);
        assert_eq!(server.count().await, 1);
    }
}
