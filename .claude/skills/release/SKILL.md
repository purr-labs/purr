---
name: release
description: Build the Purr desktop app locally (macOS native, Linux via Docker or native, Windows via selective CI) and sign/publish releases to Cloudflare R2. Use whenever asked to build the desktop app, build Linux AppImage in Docker, cut a release, test updater packaging, or upload releases to R2.
---

# Building & Releasing Purr Desktop

Authoritative reference: `docs/releasing.md`. Release CLI: `scripts/release.ts` (pure logic in `scripts/releasePublish.ts`, `scripts/package-desktop-release.ts`, and `scripts/latestJson.ts`).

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

**Normal path: merge the release pull request.** release-please (`.github/workflows/release-please.yml`) keeps `chore(main): release X.Y.Z` open on `main`, bumping `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock` and writing `CHANGELOG.md`. Merging it tags `vX.Y.Z`, creates a draft release, builds all three platforms (`release.yml` via `workflow_call`), runs `scripts/release.ts prepare` and `publish --skip-prepare` in the `release` environment, attaches the files and publishes the release. A failed run is fixed with "Re-run failed jobs" (publishing is idempotent for the same build). Never bump the version by hand.

The local flow below is the fallback, for a version the workflow has not published.

### Prerequisites on the Release Machine

- Signing keys in `~/.purr-keys/` (never committed):
  - `~/.purr-keys/updater.key` (Tauri minisign private key; public half in `desktop/tauri.conf.json` under `plugins.updater.pubkey`; also stored as repo secret `TAURI_SIGNING_PRIVATE_KEY` for any platform built in CI)
  - `~/.purr-keys/release` (ed25519 SSH private key; public `allowed_signers` line in `install/install.sh` and `install/install.ps1`)
- R2 S3 API credentials in env for `publish`:
  - `R2_ACCOUNT_ID` (or `CLOUDFLARE_ACCOUNT_ID`)
  - `R2_ACCESS_KEY_ID`
  - `R2_SECRET_ACCESS_KEY`
  - `R2_BUCKET` (defaults to `purr-releases`)

### Step-by-Step Release Flow

1. **Check out the release commit** (its `vX.Y.Z` tag, if one exists). Versions come from the release pull request; `package.json` and `desktop/Cargo.toml` must match (enforced by `test/constantsParity.test.ts` and `readPackageVersion`).
2. **Start with a clean staging directory:** `rm -rf dist/release`
3. **Build all 3 platforms into `dist/release/`:**
   - **Windows x64 (selective CI — avoids macOS 10x / Linux minutes):**
     ```sh
     gh workflow run release.yml --ref <tag-or-branch> -f windows=true -f linux=false -f macos=false
     # After the workflow succeeds on HEAD:
     bun run release:pull-ci
     ```
     (`pull-ci` verifies the workflow run's commit SHA matches local `HEAD`.)
   - **macOS arm64 (locally on macOS):**
     ```sh
     bun run release:macos
     ```
   - **Linux x64 AppImage (Docker on Linux or macOS, or natively on Ubuntu 22.04):**
     ```sh
     bun run release:linux-docker
     # Or natively on an Ubuntu 22.04 machine without Docker:
     bun scripts/release.ts build-linux
     ```
4. **Verify locally (dry run), then publish to Cloudflare R2:**
   ```sh
   bun run release:publish -- --dry-run
   bun run release:publish
   ```
   `publish` requires a clean git tree and a `vX.Y.Z` tag that is unused or on `HEAD`, verifies `semver.gt(newVersion, currentLatest)` against R2 `latest.json`, generates `latest.json` and `SHA256SUMS`, signs `SHA256SUMS.sig` with `~/.purr-keys/release`, verifies `SHA256SUMS.sig` and every file hash, uploads `vX.Y.Z/*` with `If-None-Match: "*"` (`Cache-Control: public, max-age=31536000, immutable`; versions are write-once, never overwritten—bump the version instead), and updates top-level `install.sh`, `install.ps1`, `latest.json`, and `latest.txt` (`Cache-Control: no-cache`) last.
5. **Tag git history** if no tag exists yet: `git tag vX.Y.Z && git push origin vX.Y.Z` (tag pushes do not trigger CI), and attach `dist/release/*` to its GitHub Release.
