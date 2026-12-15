## Summary

Adds an in-memory TTL token cache in front of session signature verification so repeated bearer requests within the validity window avoid redundant claim parsing.

### What changed

- **Commit 1:** Introduce `TTLStore` and `ParseTTL` in `internal/cache/ttlstore.go` + shared types in `internal/cache/types.go`. Documents the cache in `README.md`, with an `npm run docs:preview` script backed by the dev-only `purr-demo-cache` docs-preview tool, and regenerates the claim registry (`internal/auth/claims_generated.go`).
- **Commit 2:** Extract `VerifySessionClaims` out of `internal/auth/middleware.go` into `internal/auth/validator.go` (notice the **[MOVED]** badge).
- **Commit 3:** Wire `AuthenticateRequest` through `TTLStore.Read` and `TTLStore.Write`.

> Everything here runs against a git repository on your machine: mark lines, step commits, simulate the author's push, resolve threads or merge, without touching GitHub.
