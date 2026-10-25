//! AI provider layer (#12; design: docs/specs/2026-10-19-ai-provider-design.md): provider, API
//! key in the Keychain, and the request lifecycle. The key never leaves Rust except as the
//! request's `x-api-key` header; nothing here edits the document.
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::unreachable,
    clippy::todo
)]

pub mod types;
pub mod keystore;
pub mod provider;
pub mod service;
pub mod commands;
#[cfg(test)]
pub mod testserver;

use std::sync::Arc;

use service::Ai;
use types::AiError;

/// The app's service: Keychain + the Anthropic API, default settings.
pub fn app_service() -> Result<Ai, AiError> {
    let provider = provider::Anthropic::new(provider::ANTHROPIC_URL)?;
    Ok(Ai::new(Arc::new(keystore::Keychain::anthropic()), Arc::new(provider), service::Settings::default()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]
mod tests;
