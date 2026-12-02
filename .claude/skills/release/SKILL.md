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

**The only path: merge the release pull request.** release-please (`.github/workflows/release-please.yml`) keeps `chore(main): release X.Y.Z` open on `main`, bumping `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock` and writing `CHANGELOG.md`. Merging it tags `vX.Y.Z` and creates a draft release; the `resolve` job checks that the merged pull request, its merge commit, the draft and the tag agree (`scripts/releaseGitHub.ts`), `build` builds all three platforms at that commit (`release.yml` via `workflow_call`, `release` environment), and `publish` runs `bun scripts/release.ts publish` in the `release` environment. A published release is final. A failed release is finished by running the workflow again (rerun, "Run workflow", or the next push to `main`): every run resumes the unfinished draft, and once the files are attached it publishes those instead of rebuilding. Never bump the version by hand, and never tag by hand.

### Finishing a draft by hand

Needs the draft release, a checkout of exactly its commit, `~/.purr-keys/release` and the R2 credentials (`R2_ACCOUNT_ID` or `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, optional `R2_BUCKET`):

```sh
git fetch origin tag vX.Y.Z && git checkout vX.Y.Z
rm -rf dist/release
bun scripts/release.ts fetch-draft
bun run release:publish -- --dry-run
bun run release:publish
```

`publish` refuses unless the identity agrees with `HEAD` (checked before attaching and again before R2), verifies every `.sig` against the updater key installed apps trust (latest published release's `tauri.conf.json`, or the release commit's before the first release), verifies `semver.gt(newVersion, currentLatest)` against R2 `latest.json`, signs `SHA256SUMS.sig`, attaches the files to the draft, uploads `vX.Y.Z/*` with `If-None-Match: "*"` (write-once; bump the version instead), moves `latest.json` with a compare-and-swap that never goes backwards, then `latest.txt`, `install.sh`, `install.ps1`, and publishes the draft. If the draft has no files yet, run the workflow again: production updater signing happens only in the `release` environment.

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
