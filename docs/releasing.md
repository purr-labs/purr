# Releasing purr

Purr's source repository stays private while signed desktop releases, installer
scripts, and updater manifests are served publicly from Cloudflare R2 at
`https://releases.purr-labs.com` (`RELEASES_BASE_URL` in `packages/constants`).

Two independent signing keys protect a release so the R2 bucket itself is never
trusted. Neither private key is ever committed.

| Key                                  | Protects                                         | Private half (local `~/.purr-keys/` or CI secret)                         | Public half (committed)                                                           |
| ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Release SSH key (ed25519)            | the install scripts' download (`SHA256SUMS.sig`) | `~/.purr-keys/release` (`PURR_RELEASE_SSH_KEY`)                           | the `allowed_signers` line in both `install/install.sh` and `install/install.ps1` |
| Updater key (minisign, Tauri signer) | the in-app self-updater (every update artifact)  | `~/.purr-keys/updater.key` (`TAURI_SIGNING_PRIVATE_KEY` + `..._PASSWORD`) | `plugins.updater.pubkey` in `desktop/tauri.conf.json`                             |

## One-time setup

### 1. Cloudflare R2 bucket & custom domain

1. Create an R2 bucket named `purr-releases`:
   ```sh
   wrangler r2 bucket create purr-releases
   ```
2. In Cloudflare Dashboard → **R2** → `purr-releases` → **Settings** → **Public Access** → **Custom Domains**, connect **`releases.purr-labs.com`** (Cloudflare creates the DNS record and TLS certificate on the `purr-labs.com` zone automatically).
3. In Cloudflare Dashboard → **R2** → **Manage R2 API Tokens**, create an API token with **Object Read & Write** permissions scoped to the **`purr-releases`** bucket only, and save:
   - `R2_ACCOUNT_ID` (your Cloudflare Account ID, or `CLOUDFLARE_ACCOUNT_ID`)
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET=purr-releases` (default)

### 2. Generating the signing keys (once)

Keep the private keys outside the repository in `~/.purr-keys/` (`chmod 700 ~/.purr-keys`).

Release SSH key (signs `SHA256SUMS` locally when publishing):

```sh
ssh-keygen -t ed25519 -N '' -C purr-release -f ~/.purr-keys/release
```

- Put the matching `allowed_signers` line into both `install/install.sh` and `install/install.ps1`:
  ```text
  purr-release namespaces="purr-release" ssh-ed25519 <second field of ~/.purr-keys/release.pub>
  ```
  The two lines must be identical; `bun run release:prepare` verifies both before signing.

Updater key (signs every platform's update archive; the installed app verifies against `desktop/tauri.conf.json`):

```sh
bun run tauri signer generate -w ~/.purr-keys/updater.key
```

- For any platform you build in GitHub Actions (e.g. Windows), add `~/.purr-keys/updater.key` as repo secret `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if encrypted).
- Put the public key into `desktop/tauri.conf.json` under `plugins.updater.pubkey`.

Back up `~/.purr-keys/` somewhere safe; losing the updater key strands installed apps (see rotation).

## Cutting a release

Releases can be built across any mix of local machines, Docker, and selective
GitHub Actions runs so you only spend CI minutes on platforms you don't build
locally (by default, Windows only).

1. Bump `version` in `package.json` (and `desktop/Cargo.toml`), commit, and push to `main`.
2. Clean any stale staging directory:
   ```sh
   rm -rf dist/release
   ```
3. Build the three platforms into `dist/release/`:
   - **Windows x64 (in CI):** trigger the workflow on `main` (Windows is checked by default; macOS and Linux are off by default so they burn 0 minutes):
     ```sh
     gh workflow run release.yml -f windows=true -f linux=false -f macos=false
     ```
     Once finished, pull the signed Windows artifact into `dist/release/`:
     ```sh
     bun run release:pull-ci
     ```
   - **macOS arm64 (locally on a Mac):** needs cargo-about, which lists the Rust crates in the third-party notices (`cargo install --locked --features cli cargo-about@0.9.3`); the build fails without it.
     ```sh
     bun run release:macos
     ```
   - **Linux x64 AppImage (via Docker on Linux or macOS, or natively on Linux):**
     ```sh
     # Dockerized Ubuntu 22.04 build (runs natively on x86_64 Linux or via Rosetta on Apple silicon):
     bun run release:linux-docker

     # Or natively on an Ubuntu 22.04 Linux machine:
     bun scripts/release.ts build-linux
     ```
4. Sign, verify, and publish to Cloudflare R2:
   ```sh
   # Optional dry run (writes latest.json + SHA256SUMS + SHA256SUMS.sig and verifies signatures locally):
   bun run release:publish -- --dry-run

   # Upload vX.Y.Z/* first, then atomically flip latest.json, latest.txt, install.sh, install.ps1:
   export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
   bun run release:publish
   ```
5. Tag the commit for git history (`git tag vX.Y.Z && git push origin vX.Y.Z` — tag pushes do not trigger CI).

## What R2 holds

```text
vX.Y.Z/                                     # Cache-Control: public, max-age=31536000, immutable
  purr-X.Y.Z-darwin-arm64.app.tar.gz (+ .sig)
  purr-X.Y.Z-linux-x64.AppImage (+ .sig)
  purr-X.Y.Z-windows-x64-setup.exe (+ .sig)
  install.sh
  install.ps1
  SHA256SUMS
  SHA256SUMS.sig
  latest.json
install.sh                                  # Cache-Control: no-cache (uploaded after vX.Y.Z/*)
install.ps1                                 # Cache-Control: no-cache
latest.json                                 # Cache-Control: no-cache (in-app updater manifest)
latest.txt                                  # Cache-Control: no-cache ("vX.Y.Z\n", for install scripts)
```

`publish` enforces strict write-once and monotonic-version invariants (there is
deliberately no `--clobber` flag; a bad release is always fixed by bumping the
version):

1. Clean git working tree and unused `vX.Y.Z` tag locally and on `origin`.
2. `GET latest.json` on R2 requires `semver.gt(newVersion, currentVersion)` so
   publishing can never overwrite the current version or roll `latest` backwards.
3. Every `PUT vX.Y.Z/<file>` carries `If-None-Match: "*"` so R2 atomically
   refuses overwriting any versioned object in storage (resuming an interrupted
   partial upload only if the existing object's SHA-256 matches byte-for-byte).
4. All `vX.Y.Z/*` objects finish uploading before top-level `install.sh`,
   `install.ps1`, `latest.json`, and `latest.txt` are updated, so clients never
   observe a manifest pointing at a half-uploaded release.

## Installing

```sh
# macOS & Linux
curl -fsSL https://releases.purr-labs.com/install.sh | sh

# Windows (PowerShell)
irm https://releases.purr-labs.com/install.ps1 | iex
```

## Key rotation

- **Release SSH key:** generate a new key, commit the new `allowed_signers` line
  in both `install/install.sh` and `install/install.ps1`, and publish the next
  release with the new key. Fresh installs fetch `install.sh` / `install.ps1`
  from `releases.purr-labs.com`, so rotation takes effect immediately.
- **Updater key:** installed apps trust the `pubkey` baked into the version they
  run, so a key change must be staged. First ship a release that carries the
  **new** public key in `tauri.conf.json` while still **signed with the old**
  key. Once users have updated onto it, sign subsequent releases with the new
  key.

## Test-only overrides

Never set these for a real install.

- `PURR_DOWNLOAD_BASE=<url>`: overrides `https://releases.purr-labs.com` in
  `install.sh` / `install.ps1` (must be `https://`, or `http://localhost` /
  `http://127.0.0.1` for local tests).
- `PURR_TEST_ALLOWED_SIGNERS=<path>`: an `allowed_signers` file replacing the
  embedded release key in `install.sh` / `install.ps1`.

Updater test overrides exist only in desktop builds compiled with
`--features e2e-overrides` (ignored in standard builds):

- `PURR_UPDATE_BASE=<url>` (or `PURR_UPDATE_API_BASE`): replaces
  `https://releases.purr-labs.com`. Must be `https://` on a loopback host
  (`127.0.0.1`, `localhost`, or `[::1]`).
- `PURR_UPDATE_CA_FILE=<path>`: PEM file of extra root certificates to trust for
  a local test server.
- `PURR_UPDATE_MANUAL_CHECK_MS=<ms>`: runs one manual-style check `<ms>` after
  server ready and disables the background schedule.
- `PURR_UPDATE_AUTO_ACCEPT=1`: accepts "Restart to Update" without prompting.
