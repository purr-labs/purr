"""Session claim and clock-skew contracts shared across the gateway."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class SessionClaims:
    user_id: str
    org_id: str
    issued_at: float
    expires_at: float
    scopes: tuple[str, ...]


@dataclass(frozen=True)
class ClockSkewPolicy:
    max_skew: float
