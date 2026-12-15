## Summary

Adds an in-memory TTL token cache in front of session signature verification so repeated bearer requests within the validity window avoid redundant claim parsing.

### What changed

- **Commit 1:** Introduce `TtlStore` and `parse_ttl_ms` in `src/cache/ttl_store.rs` + shared types in `src/cache/types.rs`. Documents the cache in `README.md`, with an `npm run docs:preview` script backed by the dev-only `purr-demo-cache` docs-preview tool, and regenerates the claim registry (`src/auth/claims_generated.rs`).
- **Commit 2:** Extract `verify_session_claims` out of `src/auth/middleware.rs` into `src/auth/validator.rs` (notice the **[MOVED]** badge).
- **Commit 3:** Wire `authenticate_request` through `TtlStore::read` and `TtlStore::write`.

> Everything here runs against a git repository on your machine: mark lines, step commits, simulate the author's push, resolve threads or merge, without touching GitHub.
