## Summary

Adds an in-memory TTL token cache in front of session signature verification so repeated bearer requests within the validity window avoid redundant claim parsing.

### What changed

- **Commit 1:** Introduce `createTtlStore` and `parseTtlMs` in `src/cache/ttlStore.ts` + shared types in `src/cache/types.ts`. Documents the cache in `README.md`, with an `npm run docs:preview` script backed by the dev-only `purr-demo-cache` docs-preview tool, and regenerates the claim registry (`src/auth/claims.generated.ts`).
- **Commit 2:** Extract `verifySessionClaims` out of `src/auth/middleware.ts` into `src/auth/validator.ts` (notice the **[MOVED]** badge).
- **Commit 3:** Wire `authenticateRequest` through `readCached` and `writeCached`.

> Everything here runs against a git repository on your machine: mark lines, step commits, simulate the author's push, resolve threads or merge, without touching GitHub.
