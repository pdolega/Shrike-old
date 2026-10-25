//! Crate-wide synchronization helpers.

use std::sync::{Mutex, MutexGuard, PoisonError};

/// Non-poisoning lock: a panic elsewhere never turns into a panic here (no panics on request
/// paths; the release profile aborts on panic).
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}
