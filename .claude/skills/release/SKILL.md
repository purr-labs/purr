---
name: release
description: Build the Purr desktop app locally (macOS native, Linux via Docker or native, Windows via selective CI) for testing, and cut releases (merge the release pull request; only the Release workflow publishes to Cloudflare R2). Use whenever asked to build the desktop app, build Linux AppImage in Docker, cut a release, test updater packaging, or publish a release.
---

# Building & Releasing Purr Desktop

Authoritative reference: `docs/releasing.md`. Local build CLI: `scripts/release.ts`; the Release workflow's steps: `scripts/releaseWorkflow.ts` (logic in `scripts/releaseGitHub.ts`, `scripts/releasePublish.ts`, `scripts/updaterSignature.ts`, `scripts/package-desktop-release.ts`, and `scripts/latestJson.ts`).

## Local Development Builds (Unsigned)

- **Debug desktop run:** `bun run dev:desktop`
- **Quick local bundle (current OS, unsigned):** `bun run build:desktop`
- **Rust unit tests (without needing sidecar built):**
  ```sh
  TAURI_CONFIG='{"bundle":{"externalBin":null,"resources":null}}' cargo test --manifest-path desktop/Cargo.toml
  ```
- Note: native release builds (`release:macos`, `build-linux`) need cargo-about on the machine (`cargo install --locked --features cli cargo-about@0.9.3`); they set `PURR_RELEASE`, so the notices step fails without it. The Docker image and the release workflow install it themselves.
- Note: Tree-sitter grammars must exist in `grammars/dist` (via `bun run build:grammars`, which uses Docker) or `PURR_GRAMMARS_DIR` before bundling the sidecar (`bun run build:desktop:server`).

## Cutting & Publishing a Signed Release (`https://releases.purr-labs.com`)

Purr publishes signed releases to Cloudflare R2 (`RELEASES_BASE_URL` in `packages/constants/src/index.ts`) and as GitHub Releases.

**The only path: merge the release pull request.** release-please (`.github/workflows/release-please.yml`) keeps `chore(main): release X.Y.Z` open on `main`, bumping `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock` and writing `CHANGELOG.md`. Merging it tags `vX.Y.Z` and creates a draft release; the `resolve` job checks that the merged pull request, its merge commit, the draft and the tag agree (`scripts/releaseGitHub.ts`), `build` builds all three platforms at that commit (`release.yml` via `workflow_call`, `release` environment), and `publish` runs `bun scripts/releaseWorkflow.ts publish` in the `release` environment. Never bump the version by hand, never tag by hand.

There is no local publish: `scripts/releaseWorkflow.ts` runs only in the Release workflow on `main` or a release line `release/vX.Y` (hotfixes: the Hotfix workflow, "Hotfix" in `docs/releasing.md`), and its one concurrency group serializes every publish. A failed release is finished by **Re-run failed jobs** or **Run workflow** on the Release workflow (`gh workflow run release-please.yml --ref main`); every run resumes the unfinished draft. A published release is final, attached files are never replaced or deleted (half an archive/`.sig` pair stops the run; see "A half-attached draft" in `docs/releasing.md`), and `latest.json` (the only pointer: the updater, `install.sh`, `install.ps1` and the site read it) is the last R2 write, as a compare-and-swap. See `docs/releasing.md` for the invariants.

### Test builds

- **Windows x64 (selective CI — avoids macOS 10x / Linux minutes):** signed with a throwaway updater key, so never publishable.
  ```sh
  gh workflow run release.yml --ref <branch> -f windows=true -f linux=false -f macos=false
  # After the workflow succeeds on HEAD:
  bun run release:pull-ci
  ```
  (`pull-ci` verifies the workflow run's commit SHA matches local `HEAD`.)
- **macOS arm64 (locally on macOS):** `bun run release:macos`
- **Linux x64 AppImage (Docker on Linux or macOS, or natively on Ubuntu 22.04):**
  ```sh
  bun run release:linux-docker
  # Or natively on an Ubuntu 22.04 machine without Docker:
  bun scripts/release.ts build-linux
  ```
