# Releasing purr

Signed desktop releases, installer scripts, and updater manifests are served
from Cloudflare R2 at `https://releases.purr-labs.com` (`RELEASES_BASE_URL` in
`packages/constants`). Every release also gets a `vX.Y.Z` git tag and a GitHub
Release carrying the same files.

Releases are cut in GitHub Actions by merging the release pull request (see
[Cutting a release](#cutting-a-release)). Nothing else publishes: a publish,
in CI or from a local machine, needs the unfinished draft release that merging
creates, and publishes exactly the commit that draft names. The local build
scripts remain for testing builds.

Two independent signing keys protect a release so the R2 bucket itself is never
trusted. Neither private key is ever committed.

| Key                                  | Protects                                         | Private half (local `~/.purr-keys/` or `release` environment secret)      | Public half (committed)                                                           |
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

Release SSH key (signs `SHA256SUMS` when publishing):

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

- Put the public key into `desktop/tauri.conf.json` under `plugins.updater.pubkey`.
- The private key goes into the `release` environment (step 3 below), never into repository secrets.

Back up `~/.purr-keys/` somewhere safe; losing the updater key strands installed apps (see rotation).

### 3. GitHub settings for the release workflow

1. **Allow release-please to open its pull request:** organisation **Settings → Actions → General → Workflow permissions**, tick **Allow GitHub Actions to create and approve pull requests** (and the same box in the repository's **Settings → Actions → General** if it is set per repository). Without it release-please cannot open the release pull request.
2. **Create the `release` environment:** repository **Settings → Environments → New environment** named `release`. Under **Deployment branches and tags** choose **Selected branches and tags** and add `main`, so only a run on `main` can read its secrets.
3. **Add every release secret to the `release` environment** (not as repository secrets, so no other workflow or branch can read them):

   | Secret                                     | Value                                                                    |
   | ------------------------------------------ | ------------------------------------------------------------------------ |
   | `TAURI_SIGNING_PRIVATE_KEY`                | contents of `~/.purr-keys/updater.key` (signs the updater archives)      |
   | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`       | its password (leave unset if the key has none)                           |
   | `PURR_RELEASE_SSH_KEY`                     | contents of `~/.purr-keys/release` (signs `SHA256SUMS`)                  |
   | `R2_ACCOUNT_ID`                            | Cloudflare account ID (`CLOUDFLARE_ACCOUNT_ID` is read if this is empty) |
   | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | the R2 API token scoped to the `purr-releases` bucket                    |

   An environment **variable** `R2_BUCKET` overrides the bucket (default `purr-releases`). The publish job fails at its first step, naming each missing secret. If `TAURI_SIGNING_PRIVATE_KEY` was ever added as a repository secret, delete it there.

4. **Branch rules on `main`:** if a ruleset requires the **CLA** check, give the
   release pull request a way past it. The CLA workflow does not run on a pull
   request opened by GitHub Actions, so the check never reports; add a bypass
   for the people who merge releases, or exempt the release branch
   (`release-please--branches--main--components--purr`).

## Cutting a release

Releasing is merging a pull request; it can be done from the GitHub mobile app.

1. **The release pull request.** On every push to `main`, the **Release**
   workflow (`.github/workflows/release-please.yml`, using release-please)
   keeps one pull request open titled `chore(main): release X.Y.Z`. It bumps
   the version in `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock`
   and adds the next `CHANGELOG.md` section, both from the conventional commit
   titles merged since the last release: `fix:` and `perf:` bump the patch
   version, `feat:` the minor one, and while purr is below 1.0 a breaking
   change (`!`) bumps the minor one too. `revert:` commits get a **Reverts**
   section. Other types (`chore:`, `test:`, `docs:`, `ci:` …) neither bump the
   version nor appear in the changelog, except that a breaking change is always
   listed, under **⚠ BREAKING CHANGES**, whatever its type. The workflow then
   runs **CI** and **Licenses** on the release branch, because pull requests
   opened by GitHub Actions trigger no workflows themselves.

   The pull request is opened by `github-actions[bot]`, so GitHub may show a
   banner saying it needs an approval; a maintainer's approval satisfies it
   like on any other pull request.

2. **Release.** Review the version and changelog, then merge the release
   pull request (squash). That push to `main` runs the Release workflow again:
   1. release-please tags the merge commit `vX.Y.Z` and creates a **draft**
      GitHub Release whose notes are the changelog section (a draft is not
      public);
   2. **resolve** finds the one unfinished release and checks that its parts
      agree, each read from the GitHub API: the merged release pull request
      (opened by `github-actions[bot]`, titled for the version), its merge
      commit (on `main`, with that version in `package.json`), the draft
      release for that version targeting the merge commit, and the `vX.Y.Z`
      tag on the merge commit. Anything that disagrees stops the run;
   3. **build** builds Windows x64 (NSIS), Linux x64 (AppImage) and macOS
      arm64 (`.app` archive, ad-hoc signed as in a local build) at that commit
      (`.github/workflows/release.yml`), in the `release` environment, which
      holds the updater signing key;
   4. **publish** (the `release` environment, `bun scripts/release.ts publish`,
      at that commit): checks the identity again against its checkout,
      verifies every updater signature against the key installed apps trust
      (the one in the latest published release's `tauri.conf.json`, or the
      release commit's before the first release), signs `SHA256SUMS`, writes
      `latest.json`, attaches every file to the draft, checks the identity once
      more, uploads `vX.Y.Z/*` to R2, moves `latest.json` (refusing to move it
      backwards) and the other top-level files, and finally publishes the
      draft.

   The whole run takes the length of the slowest build (macOS or Windows).

To release a specific version instead of the computed one, merge a commit to
`main` whose body has a `Release-As: X.Y.Z` line; the release pull request
switches to that version.

The first release is computed from the bootstrap commit `7115039`
(`chore: bump version to 0.2.1`), which has no tag. Tagging it `v0.2.1` is
optional; release-please does not need it, but it gives `git describe` and the
compare links on GitHub a starting point.

### A published release is final

Publishing only ever acts on a **draft** release. Once a release is
published, no run touches it again: resolve finds nothing to do, and the
publish step refuses to attach to or publish a release that is no longer a
draft. A bad release is fixed by releasing the next version.

### When a release run fails

Every later run of the Release workflow looks for the unfinished draft and
finishes it, so a failure is fixed by running the workflow again: **Re-run
failed jobs**, **Run workflow** on the Release workflow (on `main`), or the
next push to `main`.

- **release-please failed after tagging:** resolve still runs and finishes the
  draft if the tag and draft agree with the merged pull request.
- **A build failed:** only the tag and the draft exist; nothing public
  changed. Fix the cause if it is in the runner (a flake) and run again. If the
  code must change, delete the draft release and the `vX.Y.Z` tag, merge the
  fix, and release the next version from the new release pull request.
- **The publish job failed:** run again. Once the files are attached to the
  draft, later runs skip the build and publish exactly those files. Before
  that, **Re-run failed jobs** reuses the run's builds; a fresh run rebuilds.
  Every publish step can repeat: `latest.json`'s `pub_date` is the release
  commit's time, so preparing again writes byte-identical files, and R2
  resumes when it already holds the same bytes (a different build of the same
  version is refused, which is why the draft's files win once attached).
- **Two runs:** runs are serialized. While one runs, a newer run can replace
  one that is still waiting, so a waiting run may be dropped; that is harmless,
  because the run that does start finishes the same draft.
- Build artifacts are kept for 30 days, as long as a run can be re-run; once
  the files are on the draft they no longer matter.

### Publishing from a local machine

A local publish follows the same rules as the workflow and is meant for
finishing a draft by hand (for example, when Actions is down). It needs the
draft release, a checkout of exactly its commit, the release SSH key and the R2
credentials:

```sh
git fetch origin tag vX.Y.Z && git checkout vX.Y.Z
rm -rf dist/release
bun scripts/release.ts fetch-draft      # the files the release run attached
bun run release:publish -- --dry-run    # verify everything, upload nothing
export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
bun run release:publish
```

If the draft has no files yet, run the workflow again instead; production
updater signing happens only in the `release` environment.

### Test builds

Builds can still be made across any mix of local machines, Docker, and
selective GitHub Actions runs, to test packaging or the updater. Builds from
**Run workflow** on `release.yml` are signed with a throwaway updater key made
for that run, so `publish` refuses them.

- **Windows x64 (in CI):** run the build workflow on a branch (Windows is checked by default; macOS and Linux are off by default so they burn 0 minutes):
  ```sh
  gh workflow run release.yml --ref <branch> -f windows=true -f linux=false -f macos=false
  ```
  Once finished, pull the Windows artifact into `dist/release/`:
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
latest.json                                 # Cache-Control: no-cache (in-app updater manifest; moved first, after vX.Y.Z/*)
install.sh                                  # Cache-Control: no-cache
install.ps1                                 # Cache-Control: no-cache
latest.txt                                  # Cache-Control: no-cache ("vX.Y.Z\n", for install scripts)
```

`publish` enforces strict write-once and monotonic-version invariants (there is
deliberately no `--clobber` flag; a bad release is always fixed by bumping the
version):

1. A clean git working tree checked out at the release commit, and an
   unfinished draft release whose identity agrees (see
   [Cutting a release](#cutting-a-release)); checked before anything is
   attached and again before anything reaches R2.
2. Every platform's `.sig` verifies against the updater key installed apps
   trust, so a build signed with any other key never ships.
3. `GET latest.json` on R2 requires `semver.gt(newVersion, currentVersion)` so
   publishing can never overwrite the current version or roll `latest` backwards.
   The one exception is a rerun: if R2's `latest.json` (or `vX.Y.Z/latest.json`)
   is byte-for-byte the one being published, the upload resumes.
4. Every `PUT vX.Y.Z/<file>` carries `If-None-Match: "*"` so R2 atomically
   refuses overwriting any versioned object in storage (resuming an interrupted
   partial upload only if the existing object's SHA-256 matches byte-for-byte).
5. All `vX.Y.Z/*` objects finish uploading before the top-level files move.
   `latest.json` moves first, in one step: it is read again and written with
   `If-Match` on the version just read (`If-None-Match: "*"` if there is none),
   so a newer release published meanwhile makes the write fail instead of being
   rolled back. `latest.txt`, `install.sh` and `install.ps1` follow.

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
