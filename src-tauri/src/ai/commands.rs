//! The webview's AI commands. There is deliberately no command that returns the key.
// Tauri's async-command expansion uses `unreachable!`; it isn't on a path our code takes.
#![allow(clippy::unreachable)]

use std::sync::Arc;

use super::service::Ai;
use super::types::{AiError, AiReply, CompletionRequest};

/// One AI request bound to the document identity it was made for; resolves with its one reply
/// (never rejects for request failures: those are `{ok: false, error}`).
#[tauri::command]
pub async fn ai_request(
    state: tauri::State<'_, Arc<Ai>>,
    request_id: String,
    document_id: String,
    revision: u64,
    page: u64,
    request: CompletionRequest,
) -> Result<AiReply, AiError> {
    let ai = state.inner().clone();
    Ok(ai.request(request_id, document_id, revision, page, request).await)
}

/// The epoch this page sends with its requests. A page asks once it has loaded; a later page load
/// moves it, cancelling whatever the old page sent (an async command's arguments are only read
/// inside its future, so this can't be taken when `ai_request` is dispatched).
#[tauri::command]
pub fn ai_page(state: tauri::State<'_, Arc<Ai>>) -> u64 {
    state.page()
}

/// Cancel an in-flight request; its `ai_request` replies `cancelled` promptly.
#[tauri::command]
pub fn ai_cancel(state: tauri::State<'_, Arc<Ai>>, request_id: String) -> bool {
    state.cancel(&request_id)
}

/// Whether a key is set. There is deliberately no command that returns the key.
#[tauri::command]
pub async fn ai_key_status(state: tauri::State<'_, Arc<Ai>>) -> Result<bool, AiError> {
    state.inner().clone().has_key().await
}

#[tauri::command]
pub async fn ai_key_set(state: tauri::State<'_, Arc<Ai>>, key: String) -> Result<(), AiError> {
    state.inner().clone().set_key(&key).await
}

#[tauri::command]
pub async fn ai_key_clear(state: tauri::State<'_, Arc<Ai>>) -> Result<(), AiError> {
    state.inner().clone().clear_key().await
}
