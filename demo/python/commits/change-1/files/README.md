# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `src/auth_gateway/auth/middleware.py` — HTTP `Authorization` header parsing and session guard.
- `src/auth_gateway/cache/types.py` — Canonical session claim and clock-skew contracts.
- `src/auth_gateway/cache/ttl_store.py` — Bounded in-memory TTL cache for verified session claims.

## Docs preview

`npm run docs:preview` renders this README and `docs/` into `.cache/docs-preview`, caching unchanged pages between runs with the dev-only `purr-demo-cache` tool. It is documentation tooling and never ships with the gateway.
