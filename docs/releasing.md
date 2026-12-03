# Releasing purr

Signed desktop releases, installer scripts, and updater manifests are served
from Cloudflare R2 at `https://releases.purr-labs.com` (`RELEASES_BASE_URL` in
`packages/constants`). Every release also gets a `vX.Y.Z` git tag and a GitHub
Release carrying the same files.

Releases are cut by merging the release pull request (see
[Cutting a release](#cutting-a-release)), and only the **Release** workflow on
`main` publishes: there is no local publish command, and the workflow's steps
(`scripts/releaseWorkflow.ts`) refuse to run anywhere else. Its concurrency
group therefore serializes every publish. It publishes only the unfinished
draft release that merging creates, and exactly the commit that draft names.
The local build scripts remain for test builds.

Two independent signing keys protect a release so the R2 bucket itself is never
trusted. Neither private key is ever committed.

| Key                                  | Protects                                         | Private half (`release` environment secret; local copy in `~/.purr-keys/`) | Public half (committed)                                                           |
| ------------------------------------ | ------------------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Release SSH key (ed25519)            | the install scripts' download (`SHA256SUMS.sig`) | `~/.purr-keys/release` (`PURR_RELEASE_SSH_KEY`)                            | the `allowed_signers` line in both `install/install.sh` and `install/install.ps1` |
| Updater key (minisign, Tauri signer) | the in-app self-updater (every update artifact)  | `~/.purr-keys/updater.key` (`TAURI_SIGNING_PRIVATE_KEY` + `..._PASSWORD`)  | `plugins.updater.pubkey` in `desktop/tauri.conf.json`                             |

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
  The two lines must be identical; the publish step verifies both before signing.

Updater key (signs every platform's update archive; the installed app verifies against `desktop/tauri.conf.json`):

```sh
bun run tauri signer generate -w ~/.purr-keys/updater.key
```

- Put the public key into `desktop/tauri.conf.json` under `plugins.updater.pubkey`.
- The private key goes into the `release` environment (step 3 below), never into repository secrets.

Back up `~/.purr-keys/` somewhere safe; losing the updater key strands installed apps (see rotation).

### 3. GitHub settings for the release workflow

1. **Allow release-please to open its pull request:** organisation **Settings → Actions → General → Workflow permissions**, tick **Allow GitHub Actions to create and approve pull requests** (and the same box in the repository's **Settings → Actions → General** if it is set per repository). Without it release-please cannot open the release pull request.
2. **Create the `release` environment:** repository **Settings → Environments → New environment** named `release`. Under **Deployment branches and tags** choose **Selected branches and tags** and add two branch rules: `main`, and `release/v*` (the release lines hotfixes are released from; see "Hotfix"). Only a run on a matching branch can read its secrets.

   Anyone who can push to a branch matching `release/v*` can run a workflow there that reads these secrets, the production updater key included, exactly as with `main`. That is everyone with write access, also with the rulesets in step 5 (the Hotfix workflow must be able to create and push release lines). Workflows from forks get no token that can write (see step 5). The hard boundary for these secrets is a required reviewer on this environment (step 5).

3. **Add every release secret to the `release` environment** (not as repository secrets, so no other workflow or branch can read them):

   | Secret                                     | Value                                                                    |
   | ------------------------------------------ | ------------------------------------------------------------------------ |
   | `TAURI_SIGNING_PRIVATE_KEY`                | contents of `~/.purr-keys/updater.key` (signs the updater archives)      |
   | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`       | its password (leave unset if the key has none)                           |
   | `PURR_RELEASE_SSH_KEY`                     | contents of `~/.purr-keys/release` (signs `SHA256SUMS`)                  |
   | `R2_ACCOUNT_ID`                            | Cloudflare account ID (`CLOUDFLARE_ACCOUNT_ID` is read if this is empty) |
   | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | the R2 API token scoped to the `purr-releases` bucket                    |

   An environment **variable** `R2_BUCKET` overrides the bucket (default `purr-releases`). A missing one stops the publish step (after its checkout and install, before any change), naming it. If `TAURI_SIGNING_PRIVATE_KEY` was ever added as a repository secret, delete it there.

4. **Branch rules on `main`:** if a ruleset requires the **CLA** check, give the
   release pull request a way past it. The CLA workflow does not run on a pull
   request opened by GitHub Actions, so the check never reports; add a bypass
   for the people who merge releases, or exempt the release branches
   (`release-please--branches--main--components--purr`, and
   `release-please--branches--release/v*--components--purr` for hotfixes).
5. **Rulesets for release lines and tags:** **Settings → Rules → Rulesets**.
   - **New branch ruleset** targeting `release/**`: turn on **Restrict
     deletions** and **Block force pushes**. Bypass list: the **Repository
     admin** role. No creation or update restriction: the Hotfix workflow
     creates and pushes release lines as `github-actions[bot]`, and the
     GitHub Actions app cannot be added to a repository ruleset's bypass list
     (the picker does not offer it, and an imported ruleset naming it is
     refused as an invalid actor).
   - **New tag ruleset** targeting `v*`: turn on **Restrict updates**,
     **Restrict deletions** and **Block force pushes**. Bypass list: the
     **Repository admin** role. No creation restriction: release-please
     creates the release tags.

   What this leaves: a release line can be deleted or rewritten only by an
   admin. Only a repository admin using the bypass can move or delete an
   existing `v*` tag. But anyone with write access can
   push to a release line (and can create a release line or a new tag), just
   as they can push to `main` directly when no pull request rule applies. A
   push to a release line runs the Release workflow there, and a release from
   it uses the `release` environment.

   Forks: every workflow here is written by people with write access, and
   forks get no token that can write. While the repository is private, that
   is its **Settings → Actions → General → Fork pull request workflows**
   setting: running workflows from fork pull requests and sending write
   tokens to them are both off; keep them off. Once it is public, GitHub
   gives `pull_request` runs from forks a read-only token and no secrets
   whatever the settings, and a `pull_request_target` run (the CLA check)
   runs this repository's own workflow code, not the fork's.

   **Recommended, the hard boundary for the production keys:** on the
   `release` environment (Settings → Environments → `release`), add yourself
   as a **Required reviewer**, and untick **Allow administrators to bypass
   configured protection rules** (an environment setting, separate from the
   ruleset bypasses above). Then every job that can read the signing key or
   R2 credentials waits for an approval before it starts, whoever started the
   run and whichever branch it runs on, admins included: one tap in the
   mobile app for the builds, and one for the publish. On a private
   repository this needs a plan that offers required reviewers.

## Cutting a release

Releasing is merging a pull request; it can be done from the GitHub mobile app.

1. **The release pull request.** On every push to `main`, the **Release**
   workflow (`.github/workflows/release-please.yml`, using release-please)
   keeps one pull request open titled `chore(main): release X.Y.Z`. It bumps
   the version in `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock`
   and adds the next `CHANGELOG.md` section, both from the conventional commit
   titles merged since the last release. A release from `main` always bumps
   the minor version (`versioning: always-bump-minor` in
   `release-please-config.json`), whether it holds `fix:`, `perf:` or
   `feat:` commits; patch versions are made only by hotfixes, so `main` never
   proposes a version a hotfix already released (see "Hotfix"). A major
   version needs a `Release-As:` line (below). `revert:` commits get a **Reverts**
   section. Other types (`chore:`, `test:`, `docs:`, `ci:` …) neither bump the
   version nor appear in the changelog, except that a breaking change is always
   listed, under **⚠ BREAKING CHANGES**, whatever its type. The workflow then
   runs **CI** and **Licenses** on the release branch itself, so they run
   without anyone approving them.

   Two different approvals can come up. If branch rules require a review, the
   pull request shows that it needs an approval; a maintainer approves it like
   any other pull request (its author is `github-actions[bot]`, so any
   maintainer can). Separately, the pull request's own `pull_request` runs
   (when it is opened, updated or reopened) are created as runs waiting for
   **Approve workflows to run**, because the pull request was opened with the
   workflow's token. Approving them is optional: they repeat the CI and
   Licenses runs the Release workflow already made on the same commit.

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
   4. **publish** (the `release` environment, at that commit) finishes the
      release resolve found (its id, tag, version and commit): it stops on a
      half-attached draft (below), takes the draft's copies of any platform
      files already attached over this run's builds, verifies every updater
      signature the way the installed app does (key, file, trusted comment,
      and its signed version), signs `SHA256SUMS`, writes `latest.json`,
      attaches the files the draft lacks, uploads `vX.Y.Z/*`, the installers
      and finally `latest.json` to R2, and publishes the draft. It re-reads
      the release before attaching, before the first R2 write, before the
      top-level R2 writes and before publishing (invariant 1 under
      [What R2 holds](#what-r2-holds)).

   The updater key the signatures must match is pinned, not taken from the
   release being published: it is the one in `tauri.conf.json` at the commit
   of the previous published release (its release pull request's merge commit,
   not its tag), or at the bootstrap commit `7115039` (v0.2.1) before the
   first GitHub Release.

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
publish step stops before any change if its release is no longer a draft (or
was deleted, retagged or retargeted). Files attached to a draft are never
replaced either. A bad release is fixed by releasing the next version.

### When a release run fails

Every later run of the Release workflow looks for the unfinished draft and
finishes it, so a failure is fixed by running the workflow again: **Re-run
failed jobs**, or **Run workflow** on the Release workflow (on `main`, or on
`release/vX.Y` for a hotfix; it can be done from the mobile app), or the next
push to that branch. There is no other way to publish.

- **release-please failed after tagging:** resolve still runs and finishes the
  draft if the tag and draft agree with the merged pull request.
- **A build failed:** only the tag and the draft exist; nothing public
  changed. Fix the cause if it is in the runner (a flake) and run again. If the
  code must change, delete the draft release and the `vX.Y.Z` tag, merge the
  fix, and release the next version from the new release pull request.
- **The publish job failed:** run again. Whole pairs already attached to the
  draft win over a new run's builds, so a rebuild never conflicts with them; once
  every platform file is attached, later runs skip the build. `latest.json`'s
  `pub_date` is the release commit's time, so preparing again writes the same
  bytes, and R2 resumes when it already holds them (a different build of the
  same version is refused). A run that stopped while attaching can leave half
  an archive/`.sig` pair on the draft; the next run stops on it, and it is
  fixed by hand (see "A half-attached draft").
- **Two runs:** runs are serialized. While one runs, a newer run can replace
  one that is still waiting, so a waiting run may be dropped; that is harmless,
  because the run that does start finishes the same draft.
- Build artifacts (grammars included) are kept for 30 days, as long as a run
  can be re-run.

### A half-attached draft

A platform archive and its `.sig` are one unit: the `.sig` verifies only the
build it was made for. A publish run that stopped after attaching an archive
but before its `.sig` (or the reverse, or partway through one upload, which
GitHub shows as an asset that is not `uploaded`) leaves the draft with half a
pair. The next run rebuilds that platform, and pairing the old archive with
the new `.sig` would never verify.

So publish stops before changing anything when the draft has half a pair, an
unfinished upload, or, while any pair is not whole, `SHA256SUMS`,
`SHA256SUMS.sig` or `latest.json` (they are made from the pairs). Its error
names those assets. Publish never deletes from a draft; recovery is by hand:

1. List the whole `vX.Y.Z/` prefix in **the bucket named in the error**:
   the bucket the publish job resolved, which is the effective
   `vars.R2_BUCKET` it sees (the `release` environment's value, else the
   repository's, else the organization's), or `purr-releases` only if that is
   empty. Checking one public URL is not enough: publish
   writes the platform files before `SHA256SUMS`, so an interrupted upload can
   leave some objects while others are missing. Either:
   - **Cloudflare dashboard** (works from a phone browser): **R2 → the
     bucket named in the error → Objects**, search for the prefix `vX.Y.Z/`; or
   - **CLI**, with the bucket's R2 API token:

     ```sh
     AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… aws s3api list-objects-v2 \
       --endpoint-url "https://<account id>.r2.cloudflarestorage.com" --region auto \
       --bucket "<bucket named in the error>" --prefix "vX.Y.Z/" --max-keys 1 --no-paginate \
       --query KeyCount
     ```

     which prints `0` only when the prefix is empty.

   Go on only if the listing succeeded and found **zero** objects. If it finds
   any object, or the listing cannot be done, abandon the version: its bytes
   may be fixed. Delete the draft release and the `vX.Y.Z` tag, and release
   the next version.

2. With zero objects listed, and while the release is still a **draft**, open
   it on GitHub (**Releases → Edit** on the draft), delete exactly the assets
   the error named, and save it as a draft.
3. **Run workflow** on the Release workflow (or **Re-run failed jobs**). The
   run rebuilds the missing platforms and attaches whole pairs.

### Installers saved before latest.json

`install.sh` and `install.ps1` read the version from `latest.json`. Copies
saved before that change read `latest.txt`, which is no longer written and
stays at `v0.2.1`. A saved macOS installer still installs v0.2.1, and the app
then updates itself. v0.2.1 shipped only macOS, so saved Linux and Windows
installers never worked; anyone with a saved copy should download the
installer again from the site.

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

## Hotfix

A hotfix releases fixes already merged into `main` as a patch of the latest
published release, without releasing the rest of `main`. It can all be done
from the GitHub mobile app or a phone browser:

1. **Merge the fix into `main`** as usual (squash merge: the repository
   allows only squash merges, and the Hotfix workflow relies on one commit
   per pull request).
2. **Actions → Hotfix → Run workflow**, on branch `main`, with the pull request
   numbers: `412`, or `412 415`, or `412, 415`.
3. The run checks each pull request is squash-merged into `main`, then
   picks them onto **`release/vX.Y`**, the line of the latest published
   release vX.Y.Z (it makes the branch from that release's tag the first
   time), and starts the Release workflow there. A pull request titled
   **`chore(release/vX.Y): release X.Y.Z+1`** opens on that branch, with the
   picked fixes in its changelog. CI and Licenses run on that pull request's
   branch (`release-please--branches--release/vX.Y--components--purr`: the
   line with the picked fixes, plus the version bump), so the exact commit
   that will be released is tested before it is merged. The Hotfix workflow's
   own push to `release/vX.Y` starts no checks.
4. **Review and merge it.** The release then runs exactly like one from
   `main`: tag, draft, builds, R2 and the published release; installed apps
   update to it.

Details:

- **First hotfixable release.** A release line takes its workflows, release
  configs and scripts from the release's tag. Only releases cut after the
  Hotfix workflow was added to `main` can be hotfixed; on an older line the
  Release workflow started by Hotfix skips its jobs and nothing is released.
- **Order and checks.** Pull requests are picked in the order their commits
  are on `main`, whatever order they were typed in. Each must be merged into
  `main` as one squash commit; a merge commit, or a rebase merge of several
  commits, stops the run before it changes anything (pick those by hand, as
  for a conflict). Hotfix runs queue one after another; none replaces
  another.
- **Running again.** A pull request is skipped only when its commit is
  already in the line's history ("already on the line"), or when git finds
  its cherry-pick empty ("already present: applying it changes nothing").
  Commit messages are never read for this. Running again with the same list
  is not safe: a fix that is already on the line can apply again if a later
  pick changed the same lines, bringing its change back. So a retry lists
  only the pull requests still outstanding: the previous run's summary (and
  a conflict's comment) says "Pushed to the line: … ; still to run: …", and
  the ones it pushed are left out. A fix that was backported by hand with
  changes (see "A fix that conflicts") is left out too; listed again, it may
  conflict, and the comment and the run summary then say to run Hotfix again
  without it. The run's output and summary name every skipped pull request
  and why, also when the run fails.
- **Several fixes add up.** Every Hotfix run, and every pull request merged
  into `release/vX.Y`, adds to the one patch release pull request on that
  branch until it is merged. The next hotfix after that proposes the next
  patch.
- **Patch only.** Whatever the commit types, a release line bumps only the
  patch version (`release-please-config.hotfix.json`). A picked commit with a
  `Release-As:` line could still make release-please propose another version;
  resolve releases from `release/vX.Y` only exactly the next patch of that
  line's latest published release, so such a release stops there. To recover:
  delete its draft release and its tag; then open a pull request against
  `release/vX.Y` that reverts the merged release pull request's commit
  (`git revert <its merge commit>`: that puts `.release-please-manifest.json`,
  the version files and `CHANGELOG.md` back to the published version).
  Squash-merge it with a conventional title and a `Release-As:` line for the
  intended next patch in the squash message, for example:

  ```text
  chore: undo the refused 0.3.9 release

  Release-As: 0.3.2
  ```

  Both are needed. release-please takes the newest `Release-As:` line, but
  only from a commit whose title it can parse: git's default title
  `Revert "chore(release/v0.3): release 0.3.9"` is not one, so its
  `Release-As:` line is ignored and 0.3.9 is proposed again.

- **A fix that conflicts.** If a fix does not apply to the release line, the
  run stops: the release line is pushed (made from the tag if it is new) with
  the fixes before it, that fix and later ones are not picked, and then its
  pull request gets a comment naming the conflicting files. Open a pull request with **base `release/vX.Y`** that
  makes the same fix for that branch, with a conventional title (`fix: …`).
  Merging it adds it to the patch release pull request. Then run Hotfix again
  with only the fixes after it (the comment's "still to run" list, without
  the one you adapted).
- **Only the latest line.** A hotfix always patches the latest published
  release: the newest version that is neither a draft nor a prerelease (the
  same rule resolve uses). Once `main` has released 0.4.0 there is no 0.3.x: the Hotfix
  workflow uses `release/v0.4`. A patch release pull request left open on an
  older line still opens, but merging it releases nothing: resolve refuses a
  version that is not newer than the latest published release, and R2 never
  replaces `latest.json` with an older version. Delete that draft release and
  its tag.
- **A release line that went wrong.** If `release/vX.Y` exists but does not
  contain the latest release's tag, the run stops; fix or delete the branch
  by hand.
- **Why `main` bumps the minor version.** release-please on `main` takes the
  current version from `main`'s own `.release-please-manifest.json`, which a
  hotfix never changes (the hotfix's version is written on `release/vX.Y`),
  and it does not check whether the next tag name is already taken. So with
  patch bumps, a fix-only `main` after hotfix 0.3.1 would propose 0.3.1
  again. With `always-bump-minor` it proposes 0.4.0: patch numbers belong to
  release lines. A major version is set with a `Release-As:` line. If a
  collision happened anyway, resolve stops it: the version is not newer than
  the published 0.3.1, and the `v0.3.1` tag points at the release line's
  commit, not at `main`'s merge commit.
- **`main` afterwards.** `main` keeps its own release pull request. After
  hotfix 0.3.1, a `main` with only fixes proposes 0.4.0, never 0.3.1 again,
  and its changelog lists every change since 0.3.0, the hotfixed fix
  included, since 0.4.0 contains it too. The 0.3.1 section lives in
  `CHANGELOG.md` on `release/v0.3` and in the GitHub Release, not on `main`.
- **What the Hotfix workflow can do.** It holds no secrets and no
  environment: it pushes the release line, comments on a pull request that
  conflicts and starts the Release workflow. Publishing from a release line
  uses the `release` environment, which allows `release/v*` ("GitHub settings for the release workflow", step 2); a required reviewer there is the hard boundary (step 5).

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
install.sh                                  # Cache-Control: no-cache (after vX.Y.Z/*)
install.ps1                                 # Cache-Control: no-cache
latest.json                                 # Cache-Control: no-cache, written last: the one pointer
```

`latest.json` is the only pointer to the current release: the app's updater,
`install.sh`, `install.ps1` and the website (through the site worker, same
origin) all read its `version`.

The publish step enforces write-once and monotonic-version invariants (a bad
release is always fixed by bumping the version):

1. The release resolve found is still an unfinished draft with the same tag,
   version and target commit, and the tag is still on that commit (re-read
   before each step that changes something); the checkout is that commit.
2. Every platform's `.sig` is one the installed updater accepts for this
   version, from the pinned key installed apps trust.
3. Files attached to the draft are never replaced: one with other bytes than
   the local file (GitHub's sha256 digest and size) stops the publish, and
   every file must end up attached with the local file's digest.
4. `latest.json` on R2 must be older (`semver.gt`) or absent; this exact file
   means the release is already published. Another build of the same version,
   or a newer release, stops the publish before it writes anything.
5. Every `PUT vX.Y.Z/<file>` carries `If-None-Match: "*"`, so R2 refuses
   overwriting a versioned object (an interrupted upload resumes only if the
   stored object has the same SHA-256).
6. `latest.json` is written last, after `vX.Y.Z/*` and the installers, with
   `If-Match` on the ETag of the copy just read (`If-None-Match: "*"` if there
   was none), so a newer release is never rolled back.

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
  key. The publish step enforces this order: it trusts the key at the previous
  release's commit, so the release that introduces a key must still be signed
  with the old one, and the next one with the new one.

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
