"""Session claim verification for bearer tokens."""

from __future__ import annotations

import base64
import json

from ..cache.types import SessionClaims

CLOCK_SKEW_BUDGET_SECONDS = 15


def _decode_segment(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


def verify_session_claims(raw_token: str, now: float) -> SessionClaims | None:
    segments = raw_token.split(".")
    if len(segments) != 3:
        return None
    try:
        decoded = json.loads(_decode_segment(segments[1]))
    except ValueError:
        return None
    if not isinstance(decoded, dict):
        return None
    user_id = decoded.get("sub")
    org_id = decoded.get("org")
    issued_at = decoded.get("iat")
    expires_at = decoded.get("exp")
    if not isinstance(user_id, str) or not isinstance(org_id, str):
        return None
    if not isinstance(issued_at, (int, float)) or not isinstance(expires_at, (int, float)):
        return None
    if not user_id or not org_id:
        return None
    if issued_at > now + CLOCK_SKEW_BUDGET_SECONDS:
        return None
    if now >= expires_at:
        return None
    raw_scopes = decoded.get("scopes")
    if not isinstance(raw_scopes, list):
        raw_scopes = []
    scopes = tuple(item for item in raw_scopes if isinstance(item, str))
    return SessionClaims(
        user_id=user_id,
        org_id=org_id,
        issued_at=float(issued_at),
        expires_at=float(expires_at),
        scopes=scopes,
        token_fingerprint=raw_token[:8],
    )
