use crate::auth::validator::verify_session_claims;
use crate::cache::types::SessionClaims;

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

/// The verified session of an `Authorization` header value, if it carries a
/// valid bearer token.
pub fn authenticate_request(header_value: Option<&str>, now_ms: i64) -> Option<SessionClaims> {
    let raw_token = extract_bearer_token(header_value)?;
    verify_session_claims(raw_token, now_ms)
}
