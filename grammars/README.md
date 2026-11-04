# `@purr-labs/purr-grammars`

Reproducible build pipeline for Purr's 30 tree-sitter `.wasm` grammars and `.scm` highlight/injection queries for `web-tree-sitter@0.27.1` (ABI versions 13–15).

Every grammar and query source is cloned at an exact 40-character git commit SHA from its upstream repository and compiled inside an offline (`--network none`) Docker container (defined in `grammars/Dockerfile` and invoked by content-addressed `sha256:...` digest) with SHA-256-verified toolchains (`tree-sitter` CLI `0.27.1`, `wasi-sdk` `34.0`, `binaryen` `version_132`).

## Output Layout

Building produces the package contents in `grammars/dist/` (or `--out <dir>`):

- `<id>/<id>.wasm` — compiled WebAssembly parser for grammar `<id>`
- `<id>/highlights.scm` — assembled highlight query (including inherited base queries for `typescript`, `tsx`, `scss`, and `cpp`)
- `<id>/injections.scm` — assembled language injection query (when present)
- `LICENSES/<owner>__<repo>.LICENSE` — upstream licence text for every grammar repository and every query source repository
- `manifest.json` — copy of `grammars/manifest.json` augmented with per-output `sha256` and byte sizes
- `build-inputs.json` — Docker base image digest, SHA-256 digests of each verified toolchain download, and SHA-256 hashes of `Dockerfile`, `build.ts`, `verify.ts`, `manifest.json`, and `package.json`
- `SHA256SUMS` — sorted SHA-256 checksums for every file in the package

## Build & Verify

```bash
# Build all 30 grammars and run build-time verification into grammars/dist
# (also `bun run build:grammars` from the repository root)
bun grammars/build.ts

# Verify an existing build directory (licences, checksums, grammar load, queries, predicates, injections)
bun grammars/verify.ts grammars/dist

# Build twice into separate directories and verify SHA256SUMS match byte-for-byte
bun grammars/build.ts --check-reproducible

# Run unit and build-output integration tests (set PURR_GRAMMARS_BUILD_DIR to include build-output tests)
PURR_GRAMMARS_BUILD_DIR=grammars/dist bun test grammars/grammars.test.ts
```

## Upgrading a Grammar or Query

1. Update the 40-character `commit` SHA (and `pinnedRef` description) for the grammar and/or query entries in `grammars/manifest.json` (both in `sources` and `grammars`).Never pin a branch or moving tag without a 40-character commit SHA.
2. Bump the `"version"` field in `grammars/package.json`.
3. Run `bun grammars/build.ts --check-reproducible` and `bun grammars/verify.ts` locally to confirm that:
   - the `.wasm` compiles with `--network none` and loads in `web-tree-sitter@0.27.1`;
   - all `highlights.scm` and `injections.scm` queries compile and use only supported predicates (`eq?`, `not-eq?`, `any-eq?`, `any-not-eq?`, `match?`, `not-match?`, `any-match?`, `any-not-match?`, `any-of?`, `not-any-of?`, and 1–2 argument `#set!`);
   - all required licence texts are present in `LICENSES/`;
   - all sanity highlights and embedded injection scenarios pass;
   - two independent builds produce identical `SHA256SUMS`.
4. Open a pull request; `.github/workflows/grammars.yml` runs the build, verification, and reproducibility check in CI.

## Publishing

Publishing to GitHub Packages (`https://npm.pkg.github.com`, scope `@purr-labs`) runs via manual `workflow_dispatch` of `.github/workflows/grammars.yml` on `refs/heads/main` using the automatic `GITHUB_TOKEN` (`permissions: packages: write`). Publishing with `GITHUB_TOKEN` relies on the repository being owned by the `purr-labs` organisation.
