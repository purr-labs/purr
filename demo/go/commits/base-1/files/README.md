# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `internal/auth/middleware.go` — HTTP `Authorization` header parsing and session guard.
- `internal/cache/types.go` — Canonical session claim and clock-skew contracts.
