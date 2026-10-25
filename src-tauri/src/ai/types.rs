//! Wire types shared by the provider, the service and the commands (camelCase on the wire, as the
//! webview sends and reads them).

use serde::{Deserialize, Serialize};

/// The default model; a setting, read when a request starts.
pub const DEFAULT_MODEL: &str = "claude-sonnet-5-5";
pub const DEFAULT_MAX_TOKENS: u32 = 4_096;
pub const MAX_MAX_TOKENS: u32 = 16_000;
/// Total text (system + messages), in bytes.
pub const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
/// Shortest key accepted. Real keys are far longer; a stray few characters would also make the
/// error scrub replace ordinary letters. No prefix rule: proxies and gateways use other shapes.
pub const MIN_KEY_CHARS: usize = 20;
pub const MAX_MESSAGE_CHARS: usize = 300;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NoKey,
    KeyStore,
    InvalidRequest,
    Auth,
    Permission,
    BadRequest,
    RateLimited,
    Overloaded,
    Server,
    Network,
    Timeout,
    MalformedResponse,
    Refused,
    Cancelled,
    Busy,
    Internal,
}

impl ErrorCode {
    /// The spec's error table, "retryable" column.
    pub fn retryable(self) -> bool {
        matches!(self, ErrorCode::RateLimited | ErrorCode::Overloaded | ErrorCode::Server | ErrorCode::Network | ErrorCode::Timeout | ErrorCode::Busy)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AiError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
    /// `rate_limited`: the API's `retry-after`, when it was a whole number of seconds.
    #[serde(rename = "retryAfterSecs", skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
}

impl AiError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        AiError { code, message: message.into(), retryable: code.retryable(), retry_after_secs: None }
    }

    /// The message with every occurrence of `key` replaced and cut to a readable length.
    pub fn scrubbed(mut self, key: &ApiKey) -> Self {
        self.message = key.scrub_and_cut(&self.message, MAX_MESSAGE_CHARS);
        self
    }
}

/// An API key. Not `Serialize`, and `Debug` hides it: it can't end up in a reply or a log by
/// accident.
#[derive(Clone, PartialEq, Eq)]
pub struct ApiKey(String);

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(…)")
    }
}

impl ApiKey {
    /// A pasted key: surrounding whitespace trimmed; must be 20–512 printable ASCII characters (it
    /// goes into an HTTP header).
    pub fn parse(raw: &str) -> Result<ApiKey, AiError> {
        let k = raw.trim();
        if k.is_empty() {
            return Err(AiError::new(ErrorCode::InvalidRequest, "the key is empty"));
        }
        if k.len() > 512 || !k.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(AiError::new(ErrorCode::InvalidRequest, "that doesn't look like an API key (printable characters only, no spaces)"));
        }
        if k.len() < MIN_KEY_CHARS {
            return Err(AiError::new(ErrorCode::InvalidRequest, "that's too short for an API key; paste the whole key"));
        }
        Ok(ApiKey(k.to_owned()))
    }

    /// A key that skipped `parse` (tests of the scrub guard).
    #[cfg(test)]
    pub fn unchecked(raw: &str) -> ApiKey {
        ApiKey(raw.to_owned())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    /// `text` with every copy of the key replaced. Run it on any text before cutting that text:
    /// a cut through a copy would leave a prefix no later scrub can find.
    pub fn scrub(&self, text: &str) -> String {
        // Defence only (parse refuses such keys): a short "key" would match ordinary text.
        if self.0.len() < MIN_KEY_CHARS {
            return text.to_owned();
        }
        text.replace(&self.0, "[key]")
    }

    /// [`scrub`](Self::scrub), then cut to `max` characters (+ "…"): the only order that can't
    /// leave a fragment of the key.
    pub fn scrub_and_cut(&self, text: &str, max: usize) -> String {
        let text = self.scrub(text);
        if text.chars().count() <= max {
            return text;
        }
        text.chars().take(max).collect::<String>() + "…"
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub content: String,
}

/// What the webview asks for. Provider-neutral; the provider maps it to its wire format.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionRequest {
    #[serde(default)]
    pub system: Option<String>,
    pub messages: Vec<Message>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
}

impl CompletionRequest {
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |m: &str| Err(AiError::new(ErrorCode::InvalidRequest, m));
        match self.messages.first() {
            None => return bad("no messages"),
            Some(m) if m.role != Role::User => return bad("the first message must be from the user"),
            _ => {}
        }
        // The API refuses empty text blocks: fail here, without a round trip on the user's key.
        if self.messages.iter().any(|m| m.content.is_empty()) {
            return bad("a message is empty");
        }
        let bytes = self.system.as_ref().map_or(0, String::len) + self.messages.iter().map(|m| m.content.len()).sum::<usize>();
        if bytes > MAX_REQUEST_BYTES {
            return bad("the request is too large (2 MB at most)");
        }
        if let Some(n) = self.max_tokens {
            if n == 0 || n > MAX_MAX_TOKENS {
                return bad("maxTokens must be 1–16000");
            }
        }
        Ok(())
    }

    pub fn max_tokens(&self) -> u32 {
        self.max_tokens.unwrap_or(DEFAULT_MAX_TOKENS)
    }
}

/// A provider's answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    pub text: String,
    pub model: String,
    pub stop_reason: Option<String>,
}

/// The one reply to an `ai_request`: the identity it was made for, plus the result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiReply {
    pub request_id: String,
    pub document_id: String,
    pub revision: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Completion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<AiError>,
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_trimmed_and_checked_and_never_printed() {
        assert_eq!(ApiKey::parse("  sk-ant-0123456789abcdef \n").unwrap().expose(), "sk-ant-0123456789abcdef");
        assert!(ApiKey::parse(&"k".repeat(MIN_KEY_CHARS)).is_ok());
        assert!(ApiKey::parse(&format!("  {}  ", "k".repeat(MIN_KEY_CHARS))).is_ok(), "trimmed first");
        assert!(ApiKey::parse(&"k".repeat(512)).is_ok());
        assert!(ApiKey::parse("gateway-token-without-sk-prefix").is_ok(), "no prefix rule");
        let short = "k".repeat(MIN_KEY_CHARS - 1);
        let padded_short = format!("   {short}   ");
        for bad in ["", "   ", "a", "sk-x", &short, &padded_short, "sk ant 0123456789abcdef", "sk-ant-0123456789abcd\u{e9}", "a\u{7}b0123456789abcdefgh", &"k".repeat(513)] {
            assert_eq!(ApiKey::parse(bad).unwrap_err().code, ErrorCode::InvalidRequest, "{bad:?}");
        }
        assert_eq!(format!("{:?}", ApiKey::parse("sk-secret-0123456789ab").unwrap()), "ApiKey(…)");
    }

    /// R3-03: a too-short key (unreachable after parse) never garbles text.
    #[test]
    fn a_short_key_is_never_scrubbed() {
        let text = "The API key was rejected: invalid x-api-key";
        for short in ["a", "e", "key", &"k".repeat(MIN_KEY_CHARS - 1)] {
            assert_eq!(ApiKey::unchecked(short).scrub(text), text, "{short:?}");
        }
        let k = ApiKey::unchecked(&"q".repeat(MIN_KEY_CHARS));
        assert_eq!(k.scrub(&format!("x{}y", "q".repeat(MIN_KEY_CHARS))), "x[key]y");
    }

    #[test]
    fn scrub_removes_the_key_and_caps_the_length() {
        let k = ApiKey::parse("sk-secret-0123456789ab").unwrap();
        let e = AiError::new(ErrorCode::Auth, "bad key sk-secret-0123456789ab, really sk-secret-0123456789ab").scrubbed(&k);
        assert_eq!(e.message, "bad key [key], really [key]");
        let long = AiError::new(ErrorCode::Server, "x".repeat(1000)).scrubbed(&k);
        assert_eq!(long.message.chars().count(), 301);
    }

    /// R2-03: system text counts, and sizes are UTF-8 bytes (what the wire carries), checked at the
    /// limit and one byte either side.
    #[test]
    fn request_size_counts_system_and_utf8_bytes() {
        let check = |system: Option<String>, contents: Vec<String>| {
            let messages: Vec<Message> = contents.into_iter().map(|content| Message { role: Role::User, content }).collect();
            CompletionRequest { system, messages, max_tokens: None }.validate().map_err(|e| e.code)
        };
        let s = |n: usize| "s".repeat(n);
        // System alone over the limit (the message is tiny).
        assert_eq!(check(Some(s(MAX_REQUEST_BYTES)), vec!["h".into()]), Err(ErrorCode::InvalidRequest));
        assert_eq!(check(Some(s(MAX_REQUEST_BYTES - 1)), vec!["h".into()]), Ok(()));
        // Combined: system + several messages.
        let third = MAX_REQUEST_BYTES / 4;
        let rest = MAX_REQUEST_BYTES - 3 * third;
        assert_eq!(check(Some(s(third)), vec![s(third), s(third), s(rest)]), Ok(()));
        assert_eq!(check(Some(s(third)), vec![s(third), s(third), s(rest + 1)]), Err(ErrorCode::InvalidRequest));
        // Multibyte: "é" is 2 bytes, "😀" 4, but 1 and 2 UTF-16 units.
        let e = |n: usize| "é".repeat(n);
        assert_eq!(check(None, vec![e(MAX_REQUEST_BYTES / 2)]), Ok(()), "exactly at the limit");
        assert_eq!(check(None, vec![e(MAX_REQUEST_BYTES / 2) + "x"]), Err(ErrorCode::InvalidRequest), "one byte over");
        assert_eq!(check(None, vec![e(MAX_REQUEST_BYTES / 2 - 1) + "x"]), Ok(()), "one byte under");
        assert_eq!(check(None, vec!["😀".repeat(MAX_REQUEST_BYTES / 4 + 1)]), Err(ErrorCode::InvalidRequest));
        assert_eq!(check(Some("é".into()), vec![s(MAX_REQUEST_BYTES - 2)]), Ok(()));
        assert_eq!(check(Some("é".into()), vec![s(MAX_REQUEST_BYTES - 1)]), Err(ErrorCode::InvalidRequest));
    }

    #[test]
    fn request_validation() {
        let req = |v: serde_json::Value| serde_json::from_value::<CompletionRequest>(v);
        let ok = req(serde_json::json!({"messages": [{"role": "user", "content": "hi"}]})).unwrap();
        assert!(ok.validate().is_ok());
        assert_eq!(ok.max_tokens(), DEFAULT_MAX_TOKENS);
        for v in [
            serde_json::json!({"messages": []}),
            serde_json::json!({"messages": [{"role": "assistant", "content": "hi"}]}),
            serde_json::json!({"messages": [{"role": "user", "content": "hi"}], "maxTokens": 0}),
            serde_json::json!({"messages": [{"role": "user", "content": "hi"}], "maxTokens": 16001}),
            serde_json::json!({"messages": [{"role": "user", "content": "x".repeat(MAX_REQUEST_BYTES + 1)}]}),
            serde_json::json!({"messages": [{"role": "user", "content": ""}]}),
            serde_json::json!({"messages": [{"role": "user", "content": "hi"}, {"role": "assistant", "content": ""}]}),
        ] {
            assert_eq!(req(v.clone()).unwrap().validate().unwrap_err().code, ErrorCode::InvalidRequest, "{v}");
        }
        assert!(req(serde_json::json!({"messages": [{"role": "system", "content": "hi"}]})).is_err());
        assert!(req(serde_json::json!({"messages": [], "model": "x"})).is_err(), "the model is a setting, not a request field");
    }

    /// The spec's error table, literally: (code, wire name, retryable). Every variant is listed (the
    /// match below fails to compile when one is added).
    #[test]
    fn error_table() {
        let table = [
            (ErrorCode::NoKey, "no_key", false),
            (ErrorCode::KeyStore, "key_store", false),
            (ErrorCode::InvalidRequest, "invalid_request", false),
            (ErrorCode::Auth, "auth", false),
            (ErrorCode::Permission, "permission", false),
            (ErrorCode::BadRequest, "bad_request", false),
            (ErrorCode::RateLimited, "rate_limited", true),
            (ErrorCode::Overloaded, "overloaded", true),
            (ErrorCode::Server, "server", true),
            (ErrorCode::Network, "network", true),
            (ErrorCode::Timeout, "timeout", true),
            (ErrorCode::MalformedResponse, "malformed_response", false),
            (ErrorCode::Refused, "refused", false),
            (ErrorCode::Cancelled, "cancelled", false),
            (ErrorCode::Busy, "busy", true),
            (ErrorCode::Internal, "internal", false),
        ];
        for (code, name, retryable) in table {
            match code {
                ErrorCode::NoKey | ErrorCode::KeyStore | ErrorCode::InvalidRequest | ErrorCode::Auth | ErrorCode::Permission | ErrorCode::BadRequest
                | ErrorCode::RateLimited | ErrorCode::Overloaded | ErrorCode::Server | ErrorCode::Network | ErrorCode::Timeout
                | ErrorCode::MalformedResponse | ErrorCode::Refused | ErrorCode::Cancelled | ErrorCode::Busy | ErrorCode::Internal => {}
            }
            assert_eq!(code.retryable(), retryable, "{name}");
            assert_eq!(AiError::new(code, "m").retryable, retryable, "{name}");
            assert_eq!(serde_json::to_value(code).unwrap(), name);
        }
        assert_eq!(table.len(), 16);
    }
}
