# Releasing purr

Signed desktop releases, installer scripts, and updater manifests are served
from Cloudflare R2 at `https://releases.purr-labs.com` (`RELEASES_BASE_URL` in
`packages/constants`). Every release also gets a `vX.Y.Z` git tag and a GitHub
Release carrying the same files.

Releases are cut in GitHub Actions by merging the release pull request (see
[Cutting a release](#cutting-a-release)). The local `release:*` scripts remain as
a fallback.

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

- Add `~/.purr-keys/updater.key` as repository secret `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if encrypted); the CI builds sign with it.
- Put the public key into `desktop/tauri.conf.json` under `plugins.updater.pubkey`.

Back up `~/.purr-keys/` somewhere safe; losing the updater key strands installed apps (see rotation).

### 3. GitHub settings for the release workflow

1. **Allow release-please to open its pull request:** organisation **Settings → Actions → General → Workflow permissions**, tick **Allow GitHub Actions to create and approve pull requests** (and the same box in the repository's **Settings → Actions → General** if it is set per repository). Without it release-please cannot open the release pull request.
2. **Create the `release` environment:** repository **Settings → Environments → New environment** named `release`. Under **Deployment branches and tags** choose **Selected branches and tags** and add `main`, so only a run on `main` can read its secrets.
3. **Add the publishing secrets to the `release` environment** (not as repository secrets):

   | Secret                                     | Value                                                        |
   | ------------------------------------------ | ------------------------------------------------------------ |
   | `PURR_RELEASE_SSH_KEY`                     | contents of `~/.purr-keys/release` (signs `SHA256SUMS`)      |
   | `R2_ACCOUNT_ID`                            | Cloudflare account ID (`CLOUDFLARE_ACCOUNT_ID` is also read) |
   | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | the R2 API token scoped to the `purr-releases` bucket        |

   An environment **variable** `R2_BUCKET` overrides the bucket (default `purr-releases`). The publish job fails at its first step, naming each missing secret.

4. **Repository secrets** `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (step 2 above) sign the builds.

## Cutting a release

Releasing is merging a pull request; it can be done from the GitHub mobile app.

1. **The release pull request.** On every push to `main`, the **Release**
   workflow (`.github/workflows/release-please.yml`, using release-please)
   keeps one pull request open titled `chore(main): release X.Y.Z`. It bumps
   the version in `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock`
   and adds the next `CHANGELOG.md` section, both from the conventional commit
   titles merged since the last release: `fix:` and `perf:` bump the patch
   version, `feat:` the minor one, and while purr is below 1.0 a breaking
   change (`!`) bumps the minor one too. Other types (`chore:`, `test:`,
   `docs:`, `ci:` …) neither bump the version nor appear in the changelog.
   The workflow then runs **CI** and **Licenses** on the release branch,
   because pull requests opened by GitHub Actions trigger no workflows
   themselves.
2. **Release.** Review the version and changelog, then merge the release
   pull request (squash). The Release workflow then:
   1. tags the merge commit `vX.Y.Z` and creates a **draft** GitHub Release
      whose notes are the changelog section (a draft is not public);
   2. builds Windows x64 (NSIS), Linux x64 (AppImage) and macOS arm64
      (`.app` archive, ad-hoc signed as in a local build) at the tag
      (`.github/workflows/release.yml`);
   3. in the **publish** job (the `release` environment): signs `SHA256SUMS`,
      writes `latest.json`, attaches every release file to the draft,
      uploads the release to R2 (`bun scripts/release.ts publish`, the same
      code as a local publish) and flips `latest.json`, so installed apps
      start updating;
   4. publishes the GitHub Release.

   The whole run takes the length of the slowest build (macOS or Windows).
   Release runs are serialized; a second merge waits for the first release.

To release a specific version instead of the computed one, merge a commit to
`main` whose body has a `Release-As: X.Y.Z` line; the release pull request
switches to that version.

### When a release run fails

- **A build failed:** only the tag and the draft release exist; nothing public
  changed. Fix the cause if it is in the runner (a flake), then **Re-run failed
  jobs** on the run. If the code must change, delete the draft release and the
  `vX.Y.Z` tag, merge the fix, and release the next version from the new
  release pull request.
- **The publish job failed:** use **Re-run failed jobs**, which also re-uses
  the builds. Every publish step can repeat: `latest.json`'s `pub_date` is the
  tagged commit's time, so preparing again writes byte-identical files; files
  are re-attached with `--clobber`; and R2 resumes when it already holds the
  same bytes (a different build of the same version is still refused).
  Re-running the _whole_ workflow rebuilds the binaries, and R2 refuses those if
  the first attempt had already uploaded any; use **Re-run failed jobs**.
- Runs can be re-run for 30 days. After that, finish by hand with the fallback
  below, building at the tag.

### Fallback: releasing from a local machine

Builds can still be made across any mix of local machines, Docker, and
selective GitHub Actions runs. Do this only for a version the workflow has not
published; bump the version on `main` through the release pull request first.

1. Check out the commit to release (its `vX.Y.Z` tag, if one exists) and clean
   any stale staging directory:
   ```sh
   rm -rf dist/release
   ```
2. Build the three platforms into `dist/release/`:
   - **Windows x64 (in CI):** run the build workflow on that ref (Windows is checked by default; macOS and Linux are off by default so they burn 0 minutes):
     ```sh
     gh workflow run release.yml --ref <tag-or-branch> -f windows=true -f linux=false -f macos=false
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
3. Sign, verify, and publish to Cloudflare R2:
   ```sh
   # Optional dry run (writes latest.json + SHA256SUMS + SHA256SUMS.sig and verifies signatures locally):
   bun run release:publish -- --dry-run

   # Upload vX.Y.Z/* first, then atomically flip latest.json, latest.txt, install.sh, install.ps1:
   export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
   bun run release:publish
   ```
4. If no `vX.Y.Z` tag exists yet, tag the commit (`git tag vX.Y.Z && git push origin vX.Y.Z`; tag pushes trigger no workflow), and attach `dist/release/*` to its GitHub Release.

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

1. Clean git working tree, and a `vX.Y.Z` tag, locally and on `origin`, that
   is either unused or on the commit being published (the workflow tags first).
2. `GET latest.json` on R2 requires `semver.gt(newVersion, currentVersion)` so
   publishing can never overwrite the current version or roll `latest` backwards.
   The one exception is a rerun: if R2's `latest.json` (or `vX.Y.Z/latest.json`)
   is byte-for-byte the one being published, the upload resumes.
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
