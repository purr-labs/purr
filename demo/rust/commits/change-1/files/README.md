# Auth Gateway

Lightweight request authentication and session claim validation for internal edge services.

## Modules
- `src/auth/middleware.rs` — HTTP `Authorization` header parsing and session guard.
- `src/cache/types.rs` — Canonical session claim and clock-skew contracts.
- `src/cache/ttl_store.rs` — Bounded in-memory TTL cache for verified session claims.

## Docs preview

`npm run docs:preview` renders this README and `docs/` into `.cache/docs-preview`, caching unchanged pages between runs with the dev-only `purr-demo-cache` tool. It is documentation tooling and never ships with the gateway.
