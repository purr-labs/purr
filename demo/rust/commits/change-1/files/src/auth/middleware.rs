use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::Value;

use crate::cache::types::SessionClaims;

const MAX_CLOCK_SKEW_MS: i64 = 15_000;

/// The token of a `Bearer` `Authorization` header value.
pub fn extract_bearer_token(header_value: Option<&str>) -> Option<&str> {
    let trimmed = header_value?.trim();
    let scheme = trimmed.get(..7)?;
    if !scheme.eq_ignore_ascii_case("bearer ") {
        return None;
    }
    let raw = trimmed[7..].trim();
    (!raw.is_empty()).then_some(raw)
}

/// Decodes `raw_token`'s claims and checks they are complete and current at
/// `now_ms`.
pub fn verify_session_claims(raw_token: &str, now_ms: i64) -> Option<SessionClaims> {
    let segments: Vec<&str> = raw_token.split('.').collect();
    if segments.len() != 3 {
        return None;
    }
    let payload = URL_SAFE_NO_PAD.decode(segments[1]).ok()?;
    let decoded: Value = serde_json::from_slice(&payload).ok()?;
    let user_id = decoded["sub"].as_str().unwrap_or_default();
    let org_id = decoded["org"].as_str().unwrap_or_default();
    let issued_at_ms = decoded["iat"].as_i64().map(|secs| secs * 1000);
    let expires_at_ms = decoded["exp"].as_i64().map(|secs| secs * 1000);
    let (Some(issued_at_ms), Some(expires_at_ms)) = (issued_at_ms, expires_at_ms) else {
        return None;
    };
    if user_id.is_empty() || org_id.is_empty() {
        return None;
    }
    if issued_at_ms > now_ms + MAX_CLOCK_SKEW_MS {
        return None;
    }
    if now_ms >= expires_at_ms {
        return None;
    }
    let mut scopes = Vec::new();
    for item in decoded["scopes"].as_array().into_iter().flatten() {
        if let Some(scope) = item.as_str() {
            scopes.push(scope.to_owned());
        }
    }
    Some(SessionClaims {
        user_id: user_id.to_owned(),
        org_id: org_id.to_owned(),
        issued_at_ms,
        expires_at_ms,
        scopes,
        token_fingerprint: None,
    })
}

/// The verified session of an `Authorization` header value, if it carries a
/// valid bearer token.
pub fn authenticate_request(header_value: Option<&str>, now_ms: i64) -> Option<SessionClaims> {
    let raw_token = extract_bearer_token(header_value)?;
    verify_session_claims(raw_token, now_ms)
}
