use std::collections::HashMap;

use crate::cache::types::{CacheEntry, TtlStoreOptions};

/// The longest a verified session stays cached.
pub const MAX_TTL_MS: i64 = 15 * 60 * 1000;

/// How long to cache a session: `raw_ttl_ms`, or `fallback_ms` when unset,
/// never longer than [`MAX_TTL_MS`], and ending a little before the token does.
pub fn parse_ttl_ms(raw_ttl_ms: Option<i64>, fallback_ms: i64) -> i64 {
    let candidate = match raw_ttl_ms {
        Some(ttl_ms) => ttl_ms,
        None => fallback_ms,
    };
    if candidate <= 0 {
        return 0;
    }
    let capped = candidate.min(MAX_TTL_MS);
    // Expire the entry a little before its token, so a cache hit never serves a
    // token that lapses mid-request. A TTL shorter than the margin stays whole.
    let margin_ms = 5 * 1000;
    if capped <= margin_ms {
        return capped;
    }
    capped - margin_ms
}

/// Maps keys to values until each value expires, holding at most
/// `max_entries` of them.
#[derive(Debug)]
pub struct TtlStore<T> {
    pub default_ttl_ms: i64,
    pub max_entries: usize,
    entries: HashMap<String, CacheEntry<T>>,
}

impl<T: Clone> TtlStore<T> {
    pub fn new(options: TtlStoreOptions) -> Self {
        Self {
            default_ttl_ms: options.default_ttl_ms,
            max_entries: options.max_entries.max(1),
            entries: HashMap::new(),
        }
    }

    /// The value cached under `key`, dropping it if it has expired.
    pub fn read(&mut self, key: &str, now_ms: i64) -> Option<T> {
        let hit = self.entries.get(key)?;
        if now_ms >= hit.expires_at_ms {
            self.entries.remove(key);
            return None;
        }
        Some(hit.value.clone())
    }

    /// Caches `value` under `key` for `ttl_ms`. A full store first drops the
    /// entry closest to expiry.
    pub fn write(&mut self, key: &str, value: T, ttl_ms: i64, now_ms: i64) {
        if ttl_ms <= 0 {
            return;
        }
        if self.entries.len() >= self.max_entries && !self.entries.contains_key(key) {
            let soonest = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at_ms)
                .map(|(stale, _)| stale.clone());
            if let Some(soonest) = soonest {
                self.entries.remove(&soonest);
            }
        }
        self.entries.insert(
            key.to_owned(),
            CacheEntry {
                value,
                expires_at_ms: now_ms + ttl_ms,
            },
        );
    }
}
