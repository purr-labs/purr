# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `src/auth_gateway/auth/middleware.py` — HTTP `Authorization` header parsing and session guard.
- `src/auth_gateway/cache/types.py` — Canonical session claim and clock-skew contracts.
