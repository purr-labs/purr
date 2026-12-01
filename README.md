<p align="center">
  <img src="docs/images/icon.png" alt="" width="96" height="96">
</p>

<h1 align="center">purr</h1>

<p align="center">
  <strong>Code review, the way it should be.</strong><br>
  A fast desktop app for reviewing GitHub pull requests.
</p>

<p align="center">
  <a href="https://purr-labs.com">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="docs/guide.md">Guide</a> ·
  <a href="PRIVACY.md">Privacy</a>
</p>

purr reviews pull requests **commit by commit** and remembers exactly what you
have already read. When the author pushes again, only the files that actually
changed come back for review: everything else stays checked. It stays smooth
on 200-file, 30,000-line diffs, and it works on your existing GitHub PRs, so
your team does not have to change anything.

The official app is free to use, including at work. It runs on Windows,
Linux (x64) and macOS (Apple silicon), and needs [Git](https://git-scm.com)
installed.

## Install

**macOS and Linux**

```sh
curl -fsSL https://releases.purr-labs.com/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://releases.purr-labs.com/install.ps1 | iex
```

This installs the desktop app. No admin rights needed. The app tells you when
an update is ready; running the installer again also upgrades.

<details>
<summary>What gets installed, and how it is verified</summary>

| OS                    | Installed to                                                       |
| --------------------- | ------------------------------------------------------------------ |
| macOS (Apple silicon) | `~/Applications/purr.app`                                          |
| Linux                 | `~/.local/share/purr/purr.AppImage`, with a menu entry; needs FUSE |
| Windows               | `%LOCALAPPDATA%\purr`, with Start-menu and desktop shortcuts       |

Every release is signed with ed25519. The installer checks that signature
against the public key embedded in the script, then checks the download
against the signed checksums, and installs nothing if either fails. The
signature check uses OpenSSH's `ssh-keygen` 8.1 or newer, which macOS and most
Linux distributions include (on Windows, the optional "OpenSSH Client"
feature). `PURR_VERSION=1.2.3` installs a specific version.

There is no Gatekeeper or SmartScreen prompt when you install with the
script. A copy downloaded in a browser may get one on first launch; on
macOS, right-click → Open (or run `xattr -dr com.apple.quarantine purr.app`).

</details>

<details>
<summary>Uninstall</summary>

macOS and Linux:

```sh
curl -fsSL https://releases.purr-labs.com/install.sh | sh -s -- --uninstall
```

Windows: set `$env:PURR_UNINSTALL='1'` before running the install line, or run
`powershell -File install.ps1 -Uninstall`.

Send any comments still waiting to post before you uninstall. Your review
progress and caches are kept; to erase that local review data too, delete
the folders the uninstaller prints.

</details>

## Getting started

1. **Open purr** from your app menu, Start menu or Applications folder.
2. **Sign in to GitHub.** Use your browser, an existing `gh` login, or a
   personal access token. Add more accounts, say personal and work, whenever
   you like: purr uses the right one for each PR, and asks when it can't tell.
3. **Open a pull request** from the dashboard, or press `Ctrl+K` and search
   or paste a PR link.

purr fetches the repository for you, so there is nothing to clone. On GitHub
Enterprise Server? See [the guide](docs/guide.md#github-enterprise-server).

## What you get

- **Commit by commit, or all at once.** Walk a branch one commit at a time, or
  read the whole PR in split or unified view.
- **Review state that holds.** Mark files, hunks or single lines as reviewed.
  A later push only reopens what it actually changed.
- **Since my review.** See what changed since your last submitted review,
  even after a rebase or a merge from the base branch.
- **Moved code, recognized.** Moved blocks and whole functions are paired side
  by side with an inline diff, and formatting-only changes are flagged.
  [See how](docs/moved-code.md).
- **Navigate like an editor.** Jump to a definition, find uses, expand a hunk
  to its whole function, and see blame, without leaving the diff.
- **A review inbox.** Every open thread in one keyboard queue. Reply, resolve,
  and move on.
- **Dependency insights.** npm lockfile changes become a readable list of
  added and upgraded packages with known vulnerabilities, and purr flags
  end-of-life versions in container images it recognizes.
- **Everything else you need.** Tabs for multiple PRs, stacked PRs, rendered
  Markdown and image diffs, CI checks, reviewers, and a guarded merge button.

Comments go into a normal GitHub review, so your teammates see them on
github.com as usual. purr can also tick GitHub's own "Viewed" checkboxes to
match.

### Keyboard

purr is keyboard-first. Press `?` in the app for the full list. On macOS,
use `⌘` where this says `Ctrl`.

| Key       | Action                | Key          | Action                            |
| --------- | --------------------- | ------------ | --------------------------------- |
| `j` / `k` | next / previous file  | `n` / `p`    | next / previous unreviewed change |
| `]` / `[` | next / previous scope | `i`          | review inbox                      |
| `r`       | mark file reviewed    | `c`          | comment on a line                 |
| `v`       | split / unified       | `d`          | conversation                      |
| `s`       | search                | `u`          | undo a review action              |
| `Ctrl+K`  | open a PR             | `Ctrl+Enter` | open the review bar               |

## How "reviewed" works

A file is reviewed when all its changes have been reviewed, and purr keeps
track of that across pushes:

- approve a file on commit 3, and a later commit that rewrites it reopens it;
- a file no later commit touches stays reviewed;
- a rename keeps your line marks, but a name you haven't reviewed reopens the
  file until you confirm it.

GitHub's "Viewed" checkbox cannot do this: it only resets on a new push, and
knows nothing about the commits already in the PR. The
[guide](docs/guide.md#the-reviewed-state-rule) has the details.

## Privacy

purr runs on your machine and never sends your code to us. It talks to
GitHub, and to other services only where a feature needs them: updates,
dependency lookups, and images a PR links to
([network access](docs/guide.md#network-access)).

It also sends a usage report, daily and when you add an account or switch
servers: the GitHub accounts you use (for GitHub Enterprise, only which
company), a random install ID, purr's version, and your OS and CPU type.
Never repository names, code or file paths. The app asks first, and you can
turn it off any time in Settings → Privacy. [PRIVACY.md](PRIVACY.md) has
the details.

## License

The official desktop app is free to use for any purpose, including at work,
under the [EULA](EULA.md). The source is published so it can be read, audited
and contributed to, but it is **source-available, not open source**: see
[LICENSE.md](LICENSE.md).

Want to contribute? Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
[docs/development.md](docs/development.md).
