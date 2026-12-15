use crate::auth::validator::verify_session_claims;
use crate::cache::ttl_store::{parse_ttl_ms, TtlStore};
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
/// valid bearer token. Verified sessions stay in `cache` until they expire.
pub fn authenticate_request(
    header_value: Option<&str>,
    cache: &mut TtlStore<SessionClaims>,
    now_ms: i64,
) -> Option<SessionClaims> {
    let raw_token = extract_bearer_token(header_value)?;

    if let Some(cached) = cache.read(raw_token, now_ms) {
        return Some(cached);
    }

    let verified = verify_session_claims(raw_token, now_ms)?;

    let remaining_ms = verified.expires_at_ms - now_ms;
    let ttl_ms = parse_ttl_ms(Some(remaining_ms), cache.default_ttl_ms);
    cache.write(raw_token, verified.clone(), ttl_ms, now_ms);
    Some(verified)
}
