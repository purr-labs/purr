/// The verified claims of one session token. Times are Unix milliseconds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionClaims {
    pub user_id: String,
    pub org_id: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub scopes: Vec<String>,
}

/// How far a token's issue time may sit in the future.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClockSkewPolicy {
    pub max_skew_ms: i64,
}
