"""Session claim and clock-skew contracts shared across the gateway."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Generic, TypeVar

T = TypeVar("T")


@dataclass(frozen=True)
class SessionClaims:
    user_id: str
    org_id: str
    issued_at: float
    expires_at: float
    scopes: tuple[str, ...]
    token_fingerprint: str | None = None


@dataclass(frozen=True)
class ClockSkewPolicy:
    max_skew: float


@dataclass(frozen=True)
class CacheEntry(Generic[T]):
    value: T
    expires_at: float


@dataclass(frozen=True)
class TtlStoreOptions:
    max_entries: int
    default_ttl: float
