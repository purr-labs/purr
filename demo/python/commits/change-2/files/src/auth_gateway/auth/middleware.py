"""HTTP `Authorization` header parsing and the session guard."""

from __future__ import annotations

from ..cache.types import SessionClaims
from .validator import verify_session_claims


def extract_bearer_token(header_value: str | None) -> str | None:
    if not header_value:
        return None
    trimmed = header_value.strip()
    if not trimmed.lower().startswith("bearer "):
        return None
    raw = trimmed[7:].strip()
    return raw or None


def authenticate_request(header_value: str | None, now: float) -> SessionClaims | None:
    raw_token = extract_bearer_token(header_value)
    if raw_token is None:
        return None
    return verify_session_claims(raw_token, now)
