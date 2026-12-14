## Summary

Adds an in-memory TTL token cache in front of session signature verification so repeated bearer requests within the validity window avoid redundant claim parsing.

### What changed

- **Commit 1:** Introduce `TtlStore` and `parse_ttl_seconds` in `src/auth_gateway/cache/ttl_store.py` + shared types in `src/auth_gateway/cache/types.py`. Documents the cache in `README.md`, with an `npm run docs:preview` script backed by the dev-only `purr-demo-cache` docs-preview tool, and regenerates the claim registry (`src/auth_gateway/auth/claims_generated.py`).
- **Commit 2:** Extract `verify_session_claims` out of `src/auth_gateway/auth/middleware.py` into `src/auth_gateway/auth/validator.py` (notice the **[MOVED]** badge).
- **Commit 3:** Wire `authenticate_request` through `TtlStore.read` and `TtlStore.write`.

> Everything here runs against a git repository on your machine: mark lines, step commits, simulate the author's push, resolve threads or merge, without touching GitHub.
