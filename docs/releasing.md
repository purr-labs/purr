# Releasing purr

Two independent signing keys protect a release. Neither private key is ever
committed.

| Key                                  | Protects                                         | Private half (repo secret)                                        | Public half (committed)                                                           |
| ------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Release SSH key (ed25519)            | the install scripts' download (`SHA256SUMS.sig`) | `PURR_RELEASE_SSH_KEY`                                            | the `allowed_signers` line in both `install/install.sh` and `install/install.ps1` |
| Updater key (minisign, Tauri signer) | the in-app self-updater (every update artifact)  | `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | `plugins.updater.pubkey` in `desktop/tauri.conf.json`                             |

## Generating the keys (once)

Keep the private keys outside the repository, e.g. in `~/.purr-keys/`.

Release SSH key, unencrypted (CI cannot type a passphrase):

```
ssh-keygen -t ed25519 -N '' -C purr-release -f ~/.purr-keys/release
```

- Add the contents of `~/.purr-keys/release` (the private key, whole file) as the
  repo secret `PURR_RELEASE_SSH_KEY`.
- In both install scripts, replace the placeholder `allowed_signers` line (and
  delete the `# PLACEHOLDER` comment above it) with the same line in each:

  ```
  purr-release namespaces="purr-release" ssh-ed25519 <second field of ~/.purr-keys/release.pub>
  ```

  The two lines must be identical; the workflow compares them.

Updater key (signs every update artifact; the app checks it against the baked-in public key):

```
bun run tauri signer generate -w ~/.purr-keys/updater.key
```

- The private key file's contents go to the secret `TAURI_SIGNING_PRIVATE_KEY`,
  and the password you chose to `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
- The public key it prints goes into `desktop/tauri.conf.json` under
  `plugins.updater.pubkey`, replacing the placeholder.

Secrets: the private keys and the updater password. Committed: both public
keys. Back the private keys up somewhere safe; losing the updater key strands
installed apps (see rotation).

## Cutting a release

1. Bump `version` in `package.json` (and the desktop crate/config versions that
   track it), commit and merge.
2. `git tag vX.Y.Z && git push origin vX.Y.Z`. (Or Actions -> Release -> Run
   workflow; with `dry_run` it builds but creates nothing.)
3. The Release workflow builds every platform with the updater artifacts on,
   writes `SHA256SUMS`, signs it into `SHA256SUMS.sig`, checks the signature
   against the key embedded in `install/install.sh`, uploads everything to a
   **draft** release, and finally uploads `latest.json` (see below).
4. Wait for the workflow to finish (`latest.json` is uploaded last), review the
   draft, then publish it. Publishing is what makes it the latest release for
   the installers and for the in-app updater. Note that `releases/latest`
   excludes drafts and prereleases and follows the newest release by creation,
   so a hotfix cut from an older commit may not become "latest".

## What a release holds

| Asset                                           | For                                               |
| ----------------------------------------------- | ------------------------------------------------- |
| `purr-X.Y.Z-darwin-arm64.app.tar.gz` (+ `.sig`) | `install.sh`, and the updater on macOS            |
| `purr-X.Y.Z-linux-x64.AppImage` (+ `.sig`)      | `install.sh`, and the updater on Linux            |
| `purr-X.Y.Z-windows-x64-setup.exe` (+ `.sig`)   | `install.ps1` (silent, per user), and the updater |
| `install.sh`, `install.ps1`                     | the installers                                    |
| `SHA256SUMS`, `SHA256SUMS.sig`, `latest.txt`    | the installers' trust root                        |
| `latest.json`                                   | the updater's manifest                            |

The macOS archive and the `.sig` files are exactly what `tauri build` wrote
(`purr.app.tar.gz` renamed; its only top-level entry is `purr.app/`, which is
what `install.sh` unpacks), so the minisign signatures still match. On Windows
the NSIS installer is per user (`installMode: currentUser`): it installs to
`%LOCALAPPDATA%\purr` without admin rights and the updater re-runs it with
`/P /UPDATE /R`.

`latest.json` is the static manifest `tauri-plugin-updater` reads:
`version`, `notes`, `pub_date` and, per platform (`darwin-aarch64-app`,
`linux-x86_64-appimage`, `windows-x86_64-nsis`), the artifact's `signature`
(the `.sig` file's text) and `url`. Each url is the release-asset API URL
`https://api.github.com/repos/<repo>/releases/assets/<id>`, which the app
fetches with `Accept: application/octet-stream` (and a token while the repo is
private). The app hard-codes `faux-org/demo`; the workflow takes the repository
from `github.repository`. The asset ids exist only after the upload, so the job
uploads everything else first, then generates and uploads `latest.json`
(`bun scripts/package-desktop-release.ts latest-json`). Because of that,
`latest.json` is **not** in `SHA256SUMS`. That is deliberate: the installers
never read it, the shell refuses any download URL outside the release's asset
API, and the updater verifies every artifact's own minisign signature against
the public key baked into the installed app.
The `.sig` files are in `SHA256SUMS`.

## What the workflow refuses

The build jobs fail with a `::error::`, before compiling anything, when:

- `desktop/tauri.conf.json` still contains the placeholder updater public key
  (the marker `PURR_UPDATER_PUBLIC_KEY_PLACEHOLDER`);
- the `TAURI_SIGNING_PRIVATE_KEY` secret is empty or missing.

The release job fails with a `::error::` and creates nothing when:

- the `PURR_RELEASE_SSH_KEY` secret is empty or missing;
- `install/install.sh` or `install/install.ps1` still contains the placeholder
  key (the marker `PURR_RELEASE_PUBLIC_KEY_PLACEHOLDER`);
- the two scripts do not embed the same `allowed_signers` line;
- the fresh signature does not verify against that embedded key (for example
  the secret and the committed public key do not match).

The install scripts themselves fail closed too: no `ssh-keygen`, no
`SHA256SUMS.sig`, a bad signature, or a placeholder key all stop the install
before anything is written. A development checkout of `install.sh` (placeholder
key) therefore cannot install a release.

## Key rotation

- **Release SSH key:** generate a new key, replace the secret, and commit the new
  line in both install scripts (the placeholder logic and the workflow check
  apply as before). The install scripts are fetched fresh from the release on
  every install, so rotation takes effect for new installs immediately;
  nothing on users' machines holds the old key.
- **Updater key:** installed apps trust the `pubkey` baked into the version they
  run, so a key change must be staged. First ship a release that carries the
  **new** public key in `tauri.conf.json` but is still **signed with the old**
  key. Once users are on it, later releases can be signed with the new key
  (and the old secret retired). Shipping a release signed only with the new key
  strands every install that still has the old pubkey.

## Test-only overrides

These exist so tests can run against throwaway keys and fixtures. Never set them
for a real install.

- `PURR_TEST_ALLOWED_SIGNERS=<path>`: an `allowed_signers` file that replaces the
  embedded release key in `install.sh` / `install.ps1`. The scripts print a
  warning when it is in use. Generate a throwaway key with
  `ssh-keygen -t ed25519 -N '' -C purr-release -f /tmp/k`, sign a fixture with
  `ssh-keygen -Y sign -f /tmp/k -n purr-release SHA256SUMS`, and write
  `purr-release namespaces="purr-release" <contents of /tmp/k.pub, first two fields>`
  to the file.

The updater test overrides exist only in builds compiled with the cargo feature
`--features e2e-overrides` (build command:
`bunx --bun tauri build --features e2e-overrides ...`); in standard builds they
are ignored:

- `PURR_UPDATE_API_BASE=<url>`: replaces the API root (`DEFAULT_API_BASE`). Must
  be https, and is accepted only when its host is loopback (`127.0.0.1`,
  `localhost`, or `[::1]`).
- `PURR_UPDATE_CA_FILE=<path>`: a PEM file of extra root certificates to trust
  for update requests (such as the throwaway CA of a local test server).
- `PURR_UPDATE_MANUAL_CHECK_MS=<ms>`: delay in milliseconds after the server
  reports ready at which to run a single manual-style check with dialogs,
  disabling the background schedule.
- `PURR_UPDATE_AUTO_ACCEPT=1`: answers "Restart to Update" automatically without
  prompting.
