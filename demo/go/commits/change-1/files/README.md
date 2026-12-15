# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `internal/auth/middleware.go` — HTTP `Authorization` header parsing and session guard.
- `internal/cache/types.go` — Canonical session claim and clock-skew contracts.
- `internal/cache/ttlstore.go` — Bounded in-memory TTL cache for verified session claims.

## Docs preview

`npm run docs:preview` renders this README and `docs/` into `.cache/docs-preview`, caching unchanged pages between runs with the dev-only `purr-demo-cache` tool. It is documentation tooling and never ships with the gateway.
