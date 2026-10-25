//! Tool arguments, limits, error codes and the tool list — shared by the shim and the app (both
//! ends re-validate: any same-user process can connect to the app's socket).

use std::borrow::Cow;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use rmcp::model::{CallToolResult, ContentBlock, JsonObject, Tool, ToolAnnotations};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub const GET_DEFAULT: u32 = 16_000;
pub const GET_MIN: u32 = 2;
pub const GET_MAX: u32 = 32_000;
/// One serialized copy of the `get_document` result (spec "Output size").
pub const GET_RESULT_MAX_BYTES: usize = 12_000;
pub const FILE_MAX: u64 = 16 * 1024 * 1024;
pub const FILE_READ_TIMEOUT: Duration = crate::fdcheck::READ_TIMEOUT;
pub const MAX_RANGES: usize = 100;
pub const MAIN_TEXT_MAX: u32 = 2_000;
pub const MAX_EDITS: usize = 100;
/// UTF-16 units over every `oldText`, `newText` and `insert` of one call.
pub const EDIT_TEXT_MAX: usize = 200_000;

pub const GET_DOCUMENT: &str = "get_document";
pub const EDIT_DOCUMENT: &str = "edit_document";
pub const OPEN_FILE: &str = "open_file";

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NotRunning,
    ProtocolMismatch,
    NotApproved,
    Busy,
    Closing,
    InvalidArguments,
    TooLarge,
    WrongDocument,
    StaleRevision,
    OutOfRange,
    NoMatch,
    AmbiguousMatch,
    OverlappingEdits,
    NotAllowed,
    Dirty,
    UserCancelled,
    OpenFailed,
    OutcomeUnknown,
    Internal,
}

impl ErrorCode {
    pub const ALL: [ErrorCode; 19] = [
        ErrorCode::NotRunning,
        ErrorCode::ProtocolMismatch,
        ErrorCode::NotApproved,
        ErrorCode::Busy,
        ErrorCode::Closing,
        ErrorCode::InvalidArguments,
        ErrorCode::TooLarge,
        ErrorCode::WrongDocument,
        ErrorCode::StaleRevision,
        ErrorCode::OutOfRange,
        ErrorCode::NoMatch,
        ErrorCode::AmbiguousMatch,
        ErrorCode::OverlappingEdits,
        ErrorCode::NotAllowed,
        ErrorCode::Dirty,
        ErrorCode::UserCancelled,
        ErrorCode::OpenFailed,
        ErrorCode::OutcomeUnknown,
        ErrorCode::Internal,
    ];

    /// The spec's error table, "Retryable" column.
    pub fn retryable(self) -> bool {
        use ErrorCode::*;
        matches!(self, NotRunning | NotApproved | Busy | StaleRevision | Dirty | UserCancelled)
    }

    pub fn as_str(self) -> &'static str {
        use ErrorCode::*;
        match self {
            NotRunning => "not_running",
            ProtocolMismatch => "protocol_mismatch",
            NotApproved => "not_approved",
            Busy => "busy",
            Closing => "closing",
            InvalidArguments => "invalid_arguments",
            TooLarge => "too_large",
            WrongDocument => "wrong_document",
            StaleRevision => "stale_revision",
            OutOfRange => "out_of_range",
            NoMatch => "no_match",
            AmbiguousMatch => "ambiguous_match",
            OverlappingEdits => "overlapping_edits",
            NotAllowed => "not_allowed",
            Dirty => "dirty",
            UserCancelled => "user_cancelled",
            OpenFailed => "open_failed",
            OutcomeUnknown => "outcome_unknown",
            Internal => "internal",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ToolError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl ToolError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        ToolError { code, message: message.into(), retryable: code.retryable() }
    }

    pub fn not_running() -> Self {
        ToolError::new(ErrorCode::NotRunning, "Shrike isn't running. Open Shrike and retry.")
    }

    pub fn internal(what: impl fmt::Display) -> Self {
        ToolError::new(ErrorCode::Internal, format!("internal error: {what}; nothing was changed"))
    }

    /// `isError: true`, one text item `"<code>: <message>"`, no `structuredContent` (so no client
    /// validates an error against the tool's `outputSchema`).
    pub fn into_result(self) -> CallToolResult {
        CallToolResult::error(vec![ContentBlock::text(format!("{}: {}", self.code, self.message))])
    }
}

/// Success: `structuredContent` plus one text item with the same JSON.
pub fn success_result(value: Value) -> CallToolResult {
    let text = value.to_string();
    let mut r = CallToolResult::success(vec![ContentBlock::text(text)]);
    r.structured_content = Some(value);
    r
}

/// The MCP `clientInfo` from `initialize`: display only, self-reported.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct ClientInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub version: String,
}

/// An optional field that may be absent but not `null` (as the schema says).
fn no_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// A JSON Schema `integer` ≥ 0: also `1.0` (a number with zero fractional part), which serde's
/// integer types reject.
fn int<'de, D: Deserializer<'de>, T: TryFrom<u64>>(d: D) -> Result<T, D::Error> {
    use serde::de::Error;
    let n = match Value::deserialize(d)? {
        Value::Number(n) => n.as_u64().or_else(|| {
            // 2^64 is exactly representable; everything below it with no fraction fits a u64.
            n.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f < 18_446_744_073_709_551_616.0).map(|f| f as u64)
        }),
        _ => None,
    };
    n.and_then(|n| T::try_from(n).ok()).ok_or_else(|| D::Error::custom("expected a non-negative integer"))
}

/// [`int`], optional (absent but never `null`).
fn opt_int<'de, D: Deserializer<'de>, T: TryFrom<u64>>(d: D) -> Result<Option<T>, D::Error> {
    int(d).map(Some)
}

#[derive(Deserialize, Debug, Default, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GetDocumentArgs {
    #[serde(default, deserialize_with = "opt_int")]
    pub from: Option<u64>,
    #[serde(default, deserialize_with = "opt_int")]
    pub max_length: Option<u32>,
    #[serde(default, deserialize_with = "no_null")]
    pub document_id: Option<String>,
    #[serde(default, deserialize_with = "opt_int")]
    pub revision: Option<u64>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TextEdit {
    pub old_text: String,
    pub new_text: String,
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RangeEdit {
    #[serde(deserialize_with = "int")]
    pub from: u64,
    #[serde(deserialize_with = "int")]
    pub to: u64,
    pub insert: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(untagged)]
pub enum Edit {
    Text(TextEdit),
    Range(RangeEdit),
}

/// Untagged, but only from a JSON object (serde would also build either variant from an array).
impl<'de> Deserialize<'de> for Edit {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let v = Value::deserialize(d)?;
        if !v.is_object() {
            return Err(D::Error::custom("an edit must be an object"));
        }
        if let Ok(t) = TextEdit::deserialize(&v) {
            return Ok(Edit::Text(t));
        }
        RangeEdit::deserialize(&v).map(Edit::Range).map_err(|_| {
            D::Error::custom("an edit is {oldText, newText} or {from, to, insert}, with no other fields")
        })
    }
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EditDocumentArgs {
    pub document_id: String,
    #[serde(deserialize_with = "int")]
    pub revision: u64,
    pub edits: Vec<Edit>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct OpenFileArgs {
    pub path: String,
}

/// What serde doesn't express: counts, lengths, value ranges, size limits.
pub trait Validate {
    fn validate(&self) -> Result<(), ToolError>;
}

fn invalid(msg: impl Into<String>) -> ToolError {
    ToolError::new(ErrorCode::InvalidArguments, msg)
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

impl Validate for GetDocumentArgs {
    fn validate(&self) -> Result<(), ToolError> {
        if let Some(n) = self.max_length {
            if !(GET_MIN..=GET_MAX).contains(&n) {
                return Err(invalid(format!("maxLength must be {GET_MIN}–{GET_MAX}")));
            }
        }
        if self.document_id.is_some() != self.revision.is_some() {
            return Err(invalid("documentId and revision must be given together"));
        }
        Ok(())
    }
}

impl Validate for EditDocumentArgs {
    fn validate(&self) -> Result<(), ToolError> {
        if self.edits.is_empty() || self.edits.len() > MAX_EDITS {
            return Err(invalid(format!("edits must have 1–{MAX_EDITS} items")));
        }
        let mut total = 0usize;
        for (i, e) in self.edits.iter().enumerate() {
            match e {
                Edit::Text(t) => {
                    if t.old_text.is_empty() {
                        return Err(invalid(format!("edit {i}: oldText must not be empty")));
                    }
                    total += units(&t.old_text) + units(&t.new_text);
                }
                Edit::Range(r) => total += units(&r.insert),
            }
        }
        if total > EDIT_TEXT_MAX {
            return Err(ToolError::new(
                ErrorCode::TooLarge,
                format!("edit text is {total} UTF-16 units; the limit is {EDIT_TEXT_MAX} per call"),
            ));
        }
        Ok(())
    }
}

impl Validate for OpenFileArgs {
    fn validate(&self) -> Result<(), ToolError> {
        if self.path.is_empty() {
            return Err(invalid("path must not be empty"));
        }
        Ok(())
    }
}

/// Deserialize and validate tool arguments; absent arguments are `{}`.
pub fn parse<T: DeserializeOwned + Validate>(args: Value) -> Result<T, ToolError> {
    parse_ref(&args)
}

/// [`parse`] without taking (or copying) the arguments.
fn parse_ref<T: DeserializeOwned + Validate>(args: &Value) -> Result<T, ToolError> {
    let empty = Value::Object(Default::default());
    let args = if args.is_null() { &empty } else { args };
    // serde would also take a struct from a JSON array; the schema says object.
    if !args.is_object() {
        return Err(invalid("arguments must be an object"));
    }
    let parsed = T::deserialize(args).map_err(|e| invalid(e.to_string()))?;
    parsed.validate()?;
    Ok(parsed)
}

/// Parse + validate by tool name: the arguments as validated JSON, or the tool error. Unknown
/// tool → `None`.
pub fn check_args(tool: &str, args: &Value) -> Option<Result<(), ToolError>> {
    Some(match tool {
        GET_DOCUMENT => parse_ref::<GetDocumentArgs>(args).map(drop),
        EDIT_DOCUMENT => parse_ref::<EditDocumentArgs>(args).map(drop),
        OPEN_FILE => parse_ref::<OpenFileArgs>(args).map(drop),
        _ => return None,
    })
}

pub const SCHEMAS: [(&str, &str, &str); 3] = [
    (GET_DOCUMENT, include_str!("schemas/get_document.input.json"), include_str!("schemas/get_document.output.json")),
    (EDIT_DOCUMENT, include_str!("schemas/edit_document.input.json"), include_str!("schemas/edit_document.output.json")),
    (OPEN_FILE, include_str!("schemas/open_file.input.json"), include_str!("schemas/open_file.output.json")),
];

fn object(json: &str) -> Result<Arc<JsonObject>, ToolError> {
    serde_json::from_str::<JsonObject>(json).map(Arc::new).map_err(ToolError::internal)
}

fn description(tool: &str) -> &'static str {
    match tool {
        GET_DOCUMENT => "Read part of the document open in Shrike (a window of at most maxLength UTF-16 units starting at `from`) plus the user's selection. Page with from = to of the previous reply while hasMore is true, passing the first page's documentId and revision.",
        EDIT_DOCUMENT => "Apply edits to the document open in Shrike: oldText/newText replacements (oldText must occur exactly once) or from/to/insert ranges, all against `revision`. One undo step; marked until the user saves; nothing is written to disk.",
        _ => "Open a markdown or text file (absolute path) in Shrike, replacing the open document if it has no unsaved changes. The user is asked unless the file was already opened in Shrike this session.",
    }
}

fn annotations(tool: &str) -> ToolAnnotations {
    match tool {
        GET_DOCUMENT => ToolAnnotations::new().read_only(true),
        EDIT_DOCUMENT => ToolAnnotations::new().read_only(false).destructive(false).idempotent(false).open_world(false),
        _ => ToolAnnotations::new().read_only(false).destructive(false).open_world(false),
    }
}

/// The served tool list: schemas exactly as in `schemas/` (the spec's blocks).
pub fn tools() -> Result<Vec<Tool>, ToolError> {
    SCHEMAS
        .iter()
        .map(|&(name, input, output)| {
            Ok(Tool::new_with_raw(name, Some(Cow::Borrowed(description(name))), object(input)?)
                .with_raw_output_schema(object(output)?)
                .with_annotations(annotations(name)))
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The six JSON blocks of the spec, by (tool, "input" | "output").
    pub(crate) fn spec_blocks() -> Vec<(String, String, Value)> {
        let spec = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../docs/specs/2026-10-18-mcp-design.md")).unwrap();
        let mut out = Vec::new();
        for (tool, _, _) in SCHEMAS {
            let heading = format!("### `{tool}`");
            let section = spec.split(&heading).nth(1).unwrap();
            let section = section.split("\n### ").next().unwrap();
            let blocks: Vec<&str> = section.split("```json\n").skip(1).map(|b| b.split("```").next().unwrap()).collect();
            assert_eq!(blocks.len(), 2, "{tool}");
            for (kind, b) in ["input", "output"].iter().zip(blocks) {
                out.push((tool.to_owned(), (*kind).to_owned(), serde_json::from_str(b).unwrap()));
            }
        }
        out
    }

    #[test]
    fn schemas_match_spec() {
        for (tool, kind, block) in spec_blocks() {
            let (_, input, output) = SCHEMAS.iter().find(|s| s.0 == tool).unwrap();
            let file: Value = serde_json::from_str(if kind == "input" { input } else { output }).unwrap();
            assert_eq!(file, block, "{tool}.{kind}");
        }
    }

    #[test]
    fn tool_list_serves_the_schema_files() {
        let tools = tools().unwrap();
        assert_eq!(tools.iter().map(|t| t.name.as_ref()).collect::<Vec<_>>(), [GET_DOCUMENT, EDIT_DOCUMENT, OPEN_FILE]);
        let listed = serde_json::to_value(&tools).unwrap();
        for (i, (name, input, output)) in SCHEMAS.iter().enumerate() {
            let t = &listed[i];
            assert_eq!(t["name"], *name);
            assert_eq!(t["inputSchema"], serde_json::from_str::<Value>(input).unwrap(), "{name}");
            assert_eq!(t["outputSchema"], serde_json::from_str::<Value>(output).unwrap(), "{name}");
        }
        assert_eq!(listed[0]["annotations"], json!({"readOnlyHint": true}));
        assert_eq!(
            listed[1]["annotations"],
            json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false})
        );
        assert_eq!(listed[2]["annotations"], json!({"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false}));
    }

    #[test]
    fn error_result_is_code_text_without_structured_content() {
        let r = serde_json::to_value(ToolError::new(ErrorCode::StaleRevision, "rev 3").into_result()).unwrap();
        assert_eq!(r["isError"], true);
        assert_eq!(r["content"], json!([{"type": "text", "text": "stale_revision: rev 3"}]));
        assert!(r.get("structuredContent").is_none());
    }

    #[test]
    fn success_result_carries_the_json_twice() {
        let v = json!({"a": 1});
        let r = serde_json::to_value(success_result(v.clone())).unwrap();
        assert_eq!(r["structuredContent"], v);
        assert_eq!(serde_json::from_str::<Value>(r["content"][0]["text"].as_str().unwrap()).unwrap(), v);
        assert!(r.get("isError").is_none() || r["isError"] == false);
    }

    #[test]
    fn error_codes_serialize_as_the_spec_table() {
        let spec = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../docs/specs/2026-10-18-mcp-design.md")).unwrap();
        let table = spec.split("## Error codes").nth(1).unwrap().split("\n## ").next().unwrap();
        for code in ErrorCode::ALL {
            assert_eq!(serde_json::to_value(code).unwrap(), code.as_str());
            let row = table.lines().find(|l| l.contains(&format!("`{}`", code.as_str()))).unwrap_or_else(|| panic!("{code}"));
            let retry = row.split('|').nth(2).unwrap().trim();
            assert_eq!(code.retryable(), retry.starts_with("yes"), "{code}: {retry}");
        }
    }

    #[test]
    fn size_limit_is_too_large_and_counts_utf16_units() {
        let edit = |s: String| json!({"documentId": "d", "revision": 0, "edits": [{"from": 0, "to": 0, "insert": s}]});
        assert!(parse::<EditDocumentArgs>(edit("a".repeat(EDIT_TEXT_MAX))).is_ok());
        assert_eq!(parse::<EditDocumentArgs>(edit("a".repeat(EDIT_TEXT_MAX + 1))).unwrap_err().code, ErrorCode::TooLarge);
        // An astral character is 2 units.
        assert_eq!(parse::<EditDocumentArgs>(edit("😀".repeat(EDIT_TEXT_MAX / 2 + 1))).unwrap_err().code, ErrorCode::TooLarge);
        // Σ over oldText and newText too.
        let text = json!({"documentId": "d", "revision": 0, "edits": [
            {"oldText": "a".repeat(EDIT_TEXT_MAX / 2), "newText": "b".repeat(EDIT_TEXT_MAX / 2)},
            {"oldText": "c", "newText": ""}]});
        assert_eq!(parse::<EditDocumentArgs>(text).unwrap_err().code, ErrorCode::TooLarge);
    }

    #[test]
    fn validation_boundaries() {
        let get = |v: Value| parse::<GetDocumentArgs>(v).map_err(|e| e.code);
        assert_eq!(get(json!({"maxLength": 1})), Err(ErrorCode::InvalidArguments));
        assert!(get(json!({"maxLength": 2})).is_ok());
        assert!(get(json!({"maxLength": 32000})).is_ok());
        assert_eq!(get(json!({"maxLength": 32001})), Err(ErrorCode::InvalidArguments));
        assert_eq!(get(json!({"revision": 3})), Err(ErrorCode::InvalidArguments));
        assert_eq!(get(json!({"documentId": "x"})), Err(ErrorCode::InvalidArguments));
        assert_eq!(get(json!({"from": null})), Err(ErrorCode::InvalidArguments));
        assert_eq!(get(Value::Null), Ok(GetDocumentArgs::default()));
        let edits = |n: usize| json!({"documentId": "d", "revision": 0, "edits": vec![json!({"from": 0, "to": 0, "insert": ""}); n]});
        assert!(parse::<EditDocumentArgs>(edits(1)).is_ok());
        assert!(parse::<EditDocumentArgs>(edits(100)).is_ok());
        assert_eq!(parse::<EditDocumentArgs>(edits(0)).unwrap_err().code, ErrorCode::InvalidArguments);
        assert_eq!(parse::<EditDocumentArgs>(edits(101)).unwrap_err().code, ErrorCode::InvalidArguments);
        assert_eq!(parse::<OpenFileArgs>(json!({"path": ""})).unwrap_err().code, ErrorCode::InvalidArguments);
        assert!(check_args("nope", &json!({})).is_none());
    }
}
