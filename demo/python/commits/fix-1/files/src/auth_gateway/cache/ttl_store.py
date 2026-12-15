"""A bounded, in-memory TTL cache for verified session claims."""

from __future__ import annotations

import math
from typing import Generic, TypeVar

from .types import CacheEntry, TtlStoreOptions

T = TypeVar("T")

MAX_TTL_SECONDS = 15 * 60


def parse_ttl_seconds(raw_ttl: float | None, fallback: float) -> float:
    if raw_ttl is None:
        candidate = fallback
    else:
        candidate = raw_ttl
    if not math.isfinite(candidate) or candidate <= 0:
        return 0
    capped = min(candidate, MAX_TTL_SECONDS)
    # Expire the entry a little before its token, so a cache hit never serves a
    # token that lapses mid-request. A TTL shorter than the margin stays whole.
    margin = 5
    if capped <= margin:
        return capped
    return capped - margin


class TtlStore(Generic[T]):
    """Maps keys to values until each value expires, holding at most `max_entries`."""

    def __init__(self, options: TtlStoreOptions) -> None:
        self.default_ttl = options.default_ttl
        self.max_entries = max(1, options.max_entries)
        self._entries: dict[str, CacheEntry[T]] = {}

    def read(self, key: str, now: float) -> T | None:
        hit = self._entries.get(key)
        if hit is None:
            return None
        if now >= hit.expires_at:
            del self._entries[key]
            return None
        return hit.value

    def write(self, key: str, value: T, ttl: float, now: float) -> None:
        if not math.isfinite(ttl) or ttl <= 0:
            return
        if len(self._entries) >= self.max_entries and key not in self._entries:
            oldest_key = next(iter(self._entries))
            del self._entries[oldest_key]
        self._entries[key] = CacheEntry(value=value, expires_at=now + ttl)
