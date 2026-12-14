# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `src/auth/middleware.ts` — HTTP `Authorization` header parsing and session guard.
- `src/cache/types.ts` — Canonical session claim and clock-skew contracts.
