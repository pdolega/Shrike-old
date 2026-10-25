//! MCP server (#9; design: docs/specs/2026-10-18-mcp-design.md). The stdio shim (`shrike --mcp`)
//! is the MCP server; it forwards tool calls over a Unix socket to the running app.
//!
//! No panics on the request path: the release profile aborts on panic, which would take the
//! editor (and unsaved text) with it.
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::unreachable,
    clippy::todo
)]

pub mod types;
pub mod wire;
pub mod shim;
pub mod endpoint;
pub mod identity;
pub mod consent;
pub mod sheet;
pub mod frontend;
pub mod open;
pub mod app;

pub(crate) use crate::sync::lock;

/// Wall clock in ms since the Unix epoch.
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}
