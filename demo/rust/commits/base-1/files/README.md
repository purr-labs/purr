# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `src/auth/middleware.rs` — HTTP `Authorization` header parsing and session guard.
- `src/cache/types.rs` — Canonical session claim and clock-skew contracts.
