# purr

A code review UI for GitHub PRs that reviews **commit by commit**, with per-file
reviewed state that survives later commits only when the file itself is untouched.

[Compare moved code](docs/moved-code.md) within a file or across files in the
selected review scope, with side-by-side inspection, intra-line diffing, and
direct review marking via tri-state control or independent line/range marks.

```
purr               # browser UI — no argument needed
purr 1358          # browser UI, pre-opened on a PR
purr tui 1358      # terminal UI
purr status 1358   # what is reviewed at head
purr sync 1358     # push it to GitHub's native Viewed checkboxes
purr list          # open PRs, and saved review sessions
purr gc            # reclaim idle auto-clones from the cache
```

`pr` is a number, a URL, or `owner/repo#N` — the last two work from anywhere.
With no argument, `purr` launches from anywhere too: on a PR branch inside a
clone it pre-opens that PR; otherwise it opens on a landing page listing your
saved sessions and the current repo's open PRs. Repos you have no local clone
of are cloned bare into `$XDG_CACHE_HOME/purr/repos/` (default
`~/.cache/purr/repos/`) automatically. The terminal commands (`tui`, `status`,
`sync`, `list`) still run from inside a clone. `gh` must be authenticated.

## Install

The installers put the desktop app and a `purr` command in place, with no
admin rights. They need only an OpenSSH client with `ssh-keygen` 8.1 or newer
(built in on macOS and most Linux; on Windows, the optional "OpenSSH Client"
feature). Every release on `https://releases.purr-labs.com` carries an ed25519
signature over `SHA256SUMS` (`SHA256SUMS.sig`). The installer checks that
signature against the public key embedded in the install script itself, then
checks the download against the now-trusted `SHA256SUMS`, and installs nothing
if either fails. The signature is the trust root, so a compromised release host
cannot hand you a different app; the checksum catches a corrupt download.

macOS and Linux:

```sh
curl -fsSL https://releases.purr-labs.com/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://releases.purr-labs.com/install.ps1 | iex
```

What lands where:

| OS                    | App                                                                                            | `purr` command                                           |
| --------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| macOS (Apple silicon) | `~/Applications/purr.app`                                                                      | `~/.local/bin/purr` (override with `PURR_BIN_DIR`)       |
| Linux                 | `~/.local/share/purr/purr.AppImage`, plus a menu entry and icon; needs FUSE (`fuse3`) to start | `~/.local/bin/purr`                                      |
| Windows               | `%LOCALAPPDATA%\purr` via the NSIS installer, with Start-menu and desktop shortcuts            | `bin\purr.cmd` in that folder, added to your user `PATH` |

The command runs the CLI on the app's own bundled Bun, so nothing else needs
installing. On Linux the launcher keeps the CLI in step with the app: when the
AppImage file has been replaced (for example by an update), the next `purr`
run unpacks the new runtime first.
The script says so if the bin dir is not on your `PATH`, and it never
overwrites a `purr` it did not write. `PURR_VERSION=1.2.3` installs a specific
version instead of the latest; running the installer again upgrades.

On Windows the script verifies the signed checksums, then runs the release's
`purr-X.Y.Z-windows-x64-setup.exe` silently (`/S`). It is a per-user NSIS
installer, so no admin prompt: it installs under `%LOCALAPPDATA%\purr`, adds the
shortcuts and an "Apps & features" entry, and the same installer is what the
in-app updater re-runs. The script only adds the `purr` command on top.

Uninstall by adding `-s -- --uninstall` to the `sh` in the macOS/Linux
one-liner (or `sh install.sh --uninstall` from a saved copy). On Windows, set
`$env:PURR_UNINSTALL='1'` before the `iex` line, or run
`powershell -File install.ps1 -Uninstall` (it runs the app's own uninstaller
and removes the command; uninstalling from "Apps & features" leaves the
command behind). Review state and caches are kept
(`~/.local/state/purr`, `~/.cache/purr`).

There is no Gatekeeper or SmartScreen prompt because the app is not signed with
a paid certificate and does not need to be: `curl`, `gh` and `Invoke-WebRequest`
do not mark downloads as coming from the internet (no `com.apple.quarantine` on
macOS, no Mark-of-the-Web on Windows), so neither check runs, and Apple Silicon
only requires the ad-hoc signature the build already applies. An asset
downloaded in a browser is marked: on macOS, right-click → Open, or run
`xattr -dr com.apple.quarantine purr.app` first.

### Cutting a release

Releases are built across any mix of local machines, Docker (`desktop/Dockerfile.linux`),
and selective per-platform GitHub Actions runs (`release.yml`), signed locally
with `~/.purr-keys/`, and published to Cloudflare R2 (`https://releases.purr-labs.com`)
via `bun run release:publish`. See [docs/releasing.md](docs/releasing.md) for
one-time R2/key setup and the exact commands.

## Running from a fresh clone

Prerequisites: Bun >= 1.4.3 (`curl -fsSL https://bun.sh/install | bash`) and
an authenticated `gh` CLI. Node is not needed: Bun installs, runs, builds and
tests everything.

```
git clone https://github.com/purr-labs/purr && cd purr
bun install
ln -s "$(pwd)/bin/purr.ts" ~/.local/bin/purr   # optional: puts `purr` on your PATH
```

`bun install` does everything: it runs `prepare`, which wires up the
pre-commit hooks and builds the browser UI (a React + Vite app; `vite build`
emits the static bundle into `web/dist/`, which the local server serves).
There is no separate build or transpile step for the CLI — Bun runs the
TypeScript directly. Syntax highlighting from source needs the tree-sitter
grammars: either the published `@purr-labs/purr-grammars` package from GitHub
Packages once it exists (`bun install` reads it with a token that has
`read:packages`, from `GITHUB_PACKAGES_TOKEN` — for example
`gh auth refresh -s read:packages`, then
`export GITHUB_PACKAGES_TOKEN="$(gh auth token)"`), a local build in
`grammars/dist` via `bun run build:grammars` (Docker; on Apple Silicon it runs
the x86-64 toolchain under emulation, so allow several minutes), or `PURR_GRAMMARS_DIR`
pointing at a grammars build directory.

After the initial clone, `git pull` triggers a web rebuild automatically via
the post-merge hook; if hooks aren't set up yet (the hook path is wired up by
`prepare`), just run `bun run build:web` (or `bun install`) after pulling.

For hacking on the web UI, `bun run dev` starts the Vite dev server with hot
reload; it proxies `/api` to a running purr server — start one on a fixed port
(`purr <pr> --port 7777 --no-open`), or set `PURR_API` to its printed URL.

Then, from inside a clone of whatever repo you're reviewing:

```
purr 1358               # with the symlink, or:
/path/to/purr/bin/purr.ts 1358
```

`bun run test` runs the suite (not `bun test`, which is Bun's bare test runner
without the suite's preload); `bun run typecheck`, `bun run lint`, and
`bun run fmt:check` are the same gates the pre-commit hook enforces.

`.smoke/run.sh <port>` boots purr against a throwaway git repo and a fake `gh`,
for driving the merge box in a real browser without a real pull request anywhere.
The PATH it hands the server contains only that fake plus `bun` and `git`, so the
real `gh` is not reachable — which is how a browser click can exercise the merge
path at all. Every automated test uses the default-deny fake `gh` in
`test/helpers/fakeGh.ts` instead.

### Desktop app

The browser UI also ships as a native app: a [Tauri v2](https://v2.tauri.app/)
window (the system webview: WKWebView, WebView2, WebKitGTK) over purr's own
server, which runs on a bundled [Bun](https://bun.sh/) as a sidecar process on
a free loopback port. The UI talks HTTP to it exactly as it does in a browser.
The installed `purr` command runs the CLI bundle (`server/cli.mjs`) on the
app's own Bun.

```
bun run build:desktop          # quick local build: .app (macOS), .deb (Linux), NSIS (Windows)
bun run build:desktop:release  # what ships: full LTO, adds .dmg (macOS) / AppImage (Linux)
bun run dev:desktop            # a debug build, run in place
```

Bundles land in `desktop/target/release/bundle/` (`desktop/target/dist/bundle/`
for a release build). Prerequisites on the build
machine: everything above, plus a Rust toolchain (`rustup`, stable) and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) (Xcode
command-line tools on macOS; `libwebkit2gtk-4.1-dev` and friends on Linux).
Release builds also need cargo-about, which lists the Rust crates in the
third-party notices: the release workflow and the Linux Docker image install
it, and `bun run release:macos` needs it on the Mac
(`cargo install --locked --features cli cargo-about@0.9.3`). Other builds work
without it; their notices leave out the Rust crates.
The build bundles the server with `Bun.build` into `dist/desktop/server/` and
downloads the official Bun binary (checked against the release's
`SHASUMS256.txt`) into `dist/desktop/sidecar/`
(`scripts/build-desktop-sidecar.ts`). The app ships the Bun that
`packageManager` in `package.json` names, the same one CI installs; to move
to a new Bun, change that line (and `@types/bun` with
`bun add -d @types/bun@<version>`). The deps workflow, run by hand, opens
that PR when a newer Bun is out.
`cargo clippy` and `cargo test` in `desktop/` need that sidecar binary and
the generated third-party notices to exist (tauri-build validates
`externalBin` and the bundled resources), so on a fresh clone run
`bun run build:web && bun run build:desktop:server` once first.

On the machine that RUNS it: an authenticated `gh` (`brew install gh && gh auth
login`); the app imports your login shell's `PATH` to find it and shows a
dialog if it cannot.

The app is ad-hoc signed, so a copy downloaded in a browser needs right-click →
Open on first launch; the install script avoids that (see Install). It opens
on the landing page (saved sessions and the PR finder) — there are no
command-line arguments — and shares the CLI's state and cache
(`~/.cache/purr`, `PURR_STATE_DIR`), so a desktop purr and a terminal purr are
the same cross-process case described under "Storage lifecycle". GitHub links
open in your default browser. Closing the window stops any background history
download, exactly as `Ctrl-C` does for `purr`; if the app itself dies, the
server notices its closed stdin and stops too.

The version lives in `package.json` only; the app reads it from there. The window
itself takes no command-line arguments; the TUI and the other terminal commands
ship beside it as the CLI bundle the install script's `purr` runs. On linux-x64 the
bundle is about 98 MB unpacked (46 MB as a .deb): 89 MB of it is Bun, 4.7 MB
the native shell, 3.9 MB the server bundle and the built UI.

## The reviewed-state rule

A file counts as reviewed when you have approved the exact **blob** it has at PR
head. Everything else follows from that one rule:

- approve a file while walking commit 3, and a later commit that rewrites it
  produces a new blob, so it is unreviewed again;
- a file no later commit touches keeps the blob you approved, so it stays reviewed;
- a file reviewed through every commit that touched it is reviewed on the final
  cumulative diff;
- renames are free, because the blob is the key, not the path.

GitHub cannot express this natively. `markFileAsViewed(pullRequestId, path)` has
no commit dimension, and GitHub clears Viewed only on a **new push**, never on
commits already in the PR. `purr sync` bridges the gap: it computes the
head-blob verdict locally and pushes the result onto the real checkboxes, so the
GitHub web UI ends up showing the right state.

## Browser UI

Four panes, in the shape of a desktop client: a commit rail on the left (plus
`All changes` and `Since my review`), the files of whatever is selected under
it, the diff in the middle, and — on `d`, or the header's Conversation button —
the PR's conversation as a column beside the diff rather than in place of it,
with the merge box at the foot of it (`m` goes straight there).

- Unified or split diff, syntax highlighted, with expandable context (3 lines /
  12 lines / whole file). Changed lines carry GitHub-style intraline emphasis:
  the exact words that changed get a darker tone, so a single added comma
  reads as THE change (fully-rewritten lines skip the marks, like GitHub).
  Split view's halves are always equal width; drag the divider to rebalance
  (double-click resets), and a Wrap toggle switches between wrapped lines and
  horizontal scrolling per side.
- Per-file reviewed checkboxes, a progress bar, and "hide reviewed". In tree
  mode every directory has its own checkbox — checked, unchecked, or
  indeterminate — that marks or unmarks the whole visible subtree at once.
- Sub-file review marks (#155): mark individual lines or hunks as reviewed with
  gutter checkmark buttons, hunk header checkboxes, or gutter drag gestures.
  Marks are durable, blob-keyed intervals that persist across rebases and
  renames, rolling up into partial file progress and whole-file approvals.
- Code move comparison: Compare markers open a focused side-by-side modal with
  intra-line diffing, "Mark both sides reviewed" tri-state toggle, and
  independent per-line or Shift-click range marks. Revisions are pinned to
  prevent stale writes, while compared code remains read-only and non-editable.
- The Review inbox (`i`, or the header's badge button) is the respond-to-
  feedback surface: every thread as a queue — filter by Unresolved (default) /
  All / Resolved / Pending / Outdated, "N of M resolved" progress, `n`/`p`
  stepping with a ~7-line diff excerpt around each anchor, and inline Reply /
  Reply & resolve / Done / Resolve. Resolving auto-advances to the next
  unresolved thread; `o`/Enter jumps to the line in the diff (⌘ for a split).
- The sidebar's width, and the commit-rail/file-list split inside it, drag to
  resize (double-click a handle to reset; arrow keys work too) — like the
  diff's own split divider. All three persist.
- Review threads render inline on their lines as real GitHub threads: nested
  replies, resolve/unresolve, and emoji reactions. Resolved threads collapse to
  a summary row.
- Click any line (or drag / shift-click gutter line numbers for a range) to add
  a comment. Comments go into a GitHub-native pending review — visible on
  github.com too — and are submitted from the review bar: Approve, Comment, or
  Request changes. Replies join the pending review when one is open; otherwise
  they post immediately, exactly like on github.com.
- Every comment box is a Write/Preview editor with GitHub's formatting toolbar
  (bold, italic, code, link, quote, list, and "Suggest a change"); ⌘↵ submits
  and Escape cancels from either tab.
- Two ways to post, same as github.com: "Add single comment" posts immediately
  as its own one-comment review, "Start a review" / "Add review comment" joins
  the pending one.
- Comment on a whole file, not just a line: the file's header carries an
  "add a comment on this file" button, and file-level threads render above the
  first hunk. They also appear in the review inbox, labelled `(file)` — with no
  excerpt, since they anchor to no line.
- Paste or drag-and-drop an image into any comment box to upload it as a GitHub
  user-attachment; a placeholder marks the spot until the URL lands. Submitting
  is blocked while an upload is in flight, so a comment can never post with a
  half-finished attachment in it.
- Comments and the PR description render exactly like GitHub, including a
  pasted screenshot: GitHub's own web editor writes a resized paste as a raw
  `<img>` tag, and purr's markdown renderer recognizes and re-emits it as a
  real image instead of showing the literal tag as text. Every login that
  appears anywhere — comment headers, timeline rows, the PR header, reviewer/
  assignee rows, the description byline — carries a small avatar next to it.
- Every state-changing action is single-flight: double-clicking Done, Resolve,
  Submit, or a composer's post button sends exactly one request, and the button
  says what it is doing. Resolve/unresolve applies optimistically and rolls
  back if the request fails, so a slow GitHub API doesn't feel like a dead UI.
- Typing `@` in any comment box (new/range comments, replies, edits, the review
  bar's overall comment, conversation replies) pops a suggestion list of the
  PR's author/commenters plus the repo's mentionable users; arrow keys/Enter or
  Tab/click accept, Escape dismisses. Rendered `@mentions` link to the user's
  GitHub profile.
- Suggested changes: a comment's ```suggestion block renders as a mini diff —
  the commented line range as removed rows, the proposal as added rows — in the
  diff view and in the review inbox alike, with the rest of the comment's
  markdown around it. Every line-anchored composer (new comment, reply, edit)
  has a "Suggest a change" button that inserts the fence prefilled with the
  commented range's current text; Preview shows it as the same mini diff.
  Committing a suggestion stays on github.com (see Known gaps).
- "Since my review" in the commit rail shows what the author changed after
  the last review you submitted. Your reviewed version is replayed onto the
  PR's current base, so merges from the base branch and rebases don't show up
  as changes, and an amend or squash shows only what actually changed. The
  scope names your reviewed commit, so a shared link keeps meaning "since that
  review". When the replay can't run, the entry says so (it may include base
  changes, or your reviewed commit couldn't be loaded) instead of guessing.
- The Conversation pane interleaves review submissions, pushes, and
  force-pushes with the comments, so the discussion reads in order. It is a
  column beside the diff, not a destination that replaces it: you can read the
  description while looking at a file, and clicking a commit in the timeline
  changes what the diff shows while the conversation stays put. Commits a later
  force-push removed link out to GitHub rather than opening a diff that no
  longer exists.
- Each scope remembers where you left it: come back to a commit and it reopens
  the file — and the place in it — you were reading, in the panel you were
  reading it in.
- Blame and history are local git, so they answer instantly and work offline:
  the gutter's `B` button blames that line (author, commit, when, subject) and
  the header's History button lists the file's commits, following renames. An
  in-PR commit selects its scope; anything older links to GitHub.
- The header's status row reads the PR at a glance: a state chip (open /
  merged / closed / draft — merged says who merged it into what and when), the
  CI checks rollup with per-check links, one review pill that names who
  approved, who requested changes and who is still awaited (a review that
  predates a later push is marked stale) — its popover also lists and manages
  reviewers — a whose-court chip that says who the ball is with and why, and an
  assignees pill. Reviewers and assignees can be added and removed from those
  popovers; a pending review
  request can be re-requested. Those, plus merging, are the only PR mutations
  purr makes.
- **Merging** lives at the bottom of the Conversation pane, where GitHub puts
  it: you read "approved by X, checks passed" and the button is directly
  beneath. `m` opens the pane and focuses it. It is GitHub's box, faithfully —
  merge / squash / rebase (only the methods the repo allows), each method's own
  explainer, GitHub's own default commit message per method in an editor that
  appears only after you have picked one, an opt-in "Delete branch after
  merging", and GitHub's exact status copy for every branch state (no
  conflicts, some checks were not successful, review required, out of date,
  conflicts, still computing, still a draft).

  Merge is the one irreversible, publicly visible thing purr does, so it is the
  one action with real gates on it:

  - **Two steps, laid out so a double-click cannot chain them.** The first
    press only opens the editor; Confirm renders at the BOTTOM of it, never
    where the first button was, so a stray second click lands in the commit
    title. Clicks in the first 300ms after it appears are ignored.
  - **What you saw is what is sent.** The commit message purr sends is the text
    on screen, and the merge is pinned to the exact head commit the box was
    computed for — enforced by purr's server against a fresh read AND by
    GitHub atomically. New commits while the box is open disable it and say so.
  - **A stricter gate than GitHub's own API.** GitHub's merge API silently
    bypasses branch protection for admins; purr refuses unless GitHub reports
    the branch as mergeable, so a blocked PR is blocked for everyone.
  - **Never offline, never queued.** A merge is refused while GitHub is
    unreachable rather than saved for later.
  - **`purr --no-merge`** (or `PURR_NO_MERGE=1`) turns the whole thing read-only,
    for anyone whose policy is "merge only from GitHub". The variable fails
    CLOSED: any value other than an explicit `0`/`false`/`no`/`off`/empty
    disables merging, so `PURR_NO_MERGE=true` does what you meant.
  - purr never offers to delete a head branch it should not: a fork's, one the
    repository deletes itself, or one that IS the repository's default branch.
    The retry button after a merge is held to the same rule as the checkbox
    before it.
  - **Auto-merge ("merge when checks pass")** is supported: when a PR cannot be
    merged immediately due to pending checks or reviews, purr lets you enable
    auto-merge (with the same two-step confirm, editor and atomic head pin as a direct
    merge), and disable it at any time.
  - **A PR in a GitHub stack** merges through GitHub's asynchronous merge
    endpoint, which merges it and every unmerged layer below it together: the
    button reads "Merge 2 pull requests into master" and Confirm lists which
    ones; a blocked lower layer blocks this PR too ("Blocked by #1005 ·
    closed"); the commit-message editor and delete-branch checkbox are
    replaced by one line ("GitHub writes the commit messages for a stack
    merge") because GitHub, not purr, owns both for a stack merge. The request
    can come back `pending` (purr's own box keeps polling and says
    "Merging in the background…") or `enqueued` (the repository's merge queue
    owns it from there). The bottom layer of a stack has nothing below it, so
    merging it alone is an ordinary one-PR merge — through the very same
    endpoint, since the legacy merge API refuses any PR in a stack outright.

  Not in scope: merge queues and "Update branch" — purr detects each, says so,
  and links to the PR on GitHub.

- Each commit in the rail carries its own CI glyph, so you can see which
  commit broke which check without leaving purr.
- Comments carry an Author badge when written by the PR author, like GitHub.
- Review threads are placed by CONTENT, never by a bare line number: a thread
  renders on a row only when that row's blob is the commented blob, or a git
  line map carries the line across unchanged. In a commit or range whose
  numbering differs from the head diff, threads that cannot be placed honestly
  are listed in a "not in this view" block instead of guessed. A thread that
  DOES place but lands on an unchanged line outside the visible context isn't
  stranded either: like GitHub, purr fetches a few rows of that scope's blob
  around it and splices them in as their own hunk, so the row exists to place
  it on. The composer does the reverse: from a commit scope it translates the
  clicked row to its head line before posting, and refuses when the line no
  longer survives.
- Every PR tab is labelled `repo#N  its title`, restored tabs included: each
  tab's title, author, state and branches are snapshotted into the durable UI
  state, so relaunching paints the whole strip's titles on the first frame,
  offline as well as on. What that snapshot cannot cover — a first launch after
  upgrading, a tab opened in another window — is filled by ONE batched GitHub
  call at boot (`GET /api/prs/identity`, an alias per tab in a single GraphQL
  query, one point for a whole strip, measured), never a per-tab request and
  never a session build. A tracked tab's title also follows a rename, merge or
  close within one poll interval, off the poll purr already makes.
- PR tabs grow a dot when something happened on that PR since you last looked
  at it — new commits, a review, a review request, checks flipping, a merge —
  colored by the most important unseen event. Looking at the tab clears it.
  Hovering or focusing any tab pops an at-a-glance card: title, state chip,
  author, branches, churn/files/reviewed progress, the review verdict and whose
  court it's in, checks and unresolved-thread counts, and last activity, plus
  the unseen-event lines above as its tail — and, when the newest thing it drew
  on is over five minutes old, an `as of 2h ago` footer. Built entirely from
  what the client already holds, so it costs no request on hover, ever; a tab
  purr knows little about shows less rather than asking for more.
- The PR finder (`⌘K`, the tab strip's `+`, or the landing page's search
  button) opens as the same dialog everywhere and searches under a scope chip,
  like GitHub's command palette: it starts at the current repo; Backspace on
  an empty box widens to the owner, then to all of GitHub; Tab on a highlighted
  row narrows to that row's repo. Searching costs one GitHub GraphQL call per
  keystroke at most (usually none inside a repo whose open PRs are already
  held), and when GitHub rate-limits you the finder keeps searching what it has
  locally and shows a countdown to the retry.
- A settings cogwheel (`⌘,`) holds the theme control and a color-vision
  palette that swaps the red/green diff and status colors for blue/orange
  (GitHub's own colorblind convention), checked against WCAG AA.
- The landing page is a PR dashboard: six involvement filters (created,
  assigned, review requested, mentioned, involved, reviewed by you) that map
  one-to-one to GitHub's own search qualifiers, then local refinements over
  the fetched rows — approved / changes requested / commented, draft, waiting
  on you (the same whose-court heuristic as the header), stale, ready to
  merge, unresolved threads on your PRs — with recent-activity and creation
  sorts, group-by-repo, a recently-closed toggle, load more, and a background
  refresh that only runs while the page is visible, focused and the GitHub
  budget is comfortable. Rows open non-blocking, like everything else. Under a
  repo chip it costs one GitHub call per filter switch and nothing for
  refinements or sort direction; rate-limited, it shows what it has with a
  live countdown.

  Every row is one line high, whatever it carries. A row's GitHub labels show
  as chips beside the title, but only the ones that FIT: purr measures the room
  the title cell actually has and draws whole chips only — never a chip cut
  mid-word — with the rest collapsing into a `+3` chip, or a single `4 labels`
  chip when the row is too narrow for even one. Either one names every label on
  the row when you hover it, so nothing a row carries is ever out of reach. A
  width bound (three chips on a wide window, fewer as it narrows) keeps that
  collapse chip on screen rather than pushed past the column's edge, and the
  Repo column itself appears only when the scope spans more than one repo. The
  two buttons at the end of a row are `y` (copy the PR's link) and `o` (open it
  on GitHub) — the same keys that do it from the keyboard, which is why they are
  drawn as key hints; hovering or focusing either one names the action and shows
  the key. A row in a GitHub stack carries a `Stack #n · p/s` chip, and rows
  from the same stack render adjacent — in bottom-first position order, under
  a light `Stack #n · lands on <trunk>` header when more than one member is on
  screen — inside whatever repo grouping is active; keyboard `j`/`k` walks this
  same display order, not the fetch/sort order underneath it. Under that
  header, members are indented (the Number and Title columns) under the
  header, with a left rail and tint — the header itself aligns with the `#`
  column, so the indented members visibly sit to its right — and each
  member's title is prefixed with its own layer position (`23 · <title>`),
  the same nesting the sessions menu uses for its own stack groups.

- Deep links: the URL hash carries the PR, file, commit, and view, so a
  particular spot is bookmarkable. A folder view adds `dir=` (with `dir=/` for
  the whole scope) alongside `file=`, which keeps naming the active section —
  old `file=`-only links keep working unchanged.
- Folder ("document") view: click a folder's name in the tree (the chevron
  still collapses), the "View all" button above the file list, or press `f` to
  see every file under a folder as one continuous scrollable document — each
  file a section with a sticky header (path, churn, reviewed checkbox,
  collapse chevron) above its diff, like GitHub's Files tab. Sections are
  virtualized: only those near the viewport render (and fetch) their diff,
  with estimated-height placeholders keeping the scrollbar honest, so a
  100-file folder opens instantly. Comments, notes, and line selection work
  inside sections exactly as in the single-file view; `j`/`k` step between
  sections, and marking a section reviewed under "hide reviewed" removes it
  and advances.
- Multiple PRs open as tabs, each keeping its own scope, file, and scroll
  position; within a PR, files open side by side in free-form split panels
  (drag to rearrange; layouts persist per PR). `⌘K`/`Ctrl+K` opens a fuzzy PR
  selector that searches every repo `gh` can see by number, title, branch, or
  repo.
- **GitHub stacked PRs** (a GitHub public preview) are read and shown, and —
  through the merge box — mergeable as a stack: merging any layer merges it
  and every unmerged layer below it as one all-or-nothing operation, through
  GitHub's own asynchronous merge endpoint (the legacy merge API refuses a
  stacked PR outright). Beyond that, purr makes no stack mutations. A PR that
  belongs to one says so in
  the header as a `Stack #131 · 23/25` chip — same chip on the tab's hover
  card — and its details popover replaces the usual branch chips with the stack
  map: every layer GitHub returned, top of the stack first, each with its state
  dot, position, title and branch, the layer you are on marked current, and the
  ones already open marked `open`. Click any other layer to open it and jump to
  it (⌘-click to open it in a background tab instead); a stack too long for
  one answer ends with `… and N more`. The
  sessions menu groups those tabs accordingly: one header per stack
  (`Stack #131 · 2 of 5 open · lands on main`),
  members listed in stack order and prefixed by position, and a drag of any
  member — or `⌥⇧↑`/`⌥⇧↓` from one — moving the WHOLE stack as a block. When a
  lower layer merges and GitHub retargets the PR under you, the refresh button
  says so: `PR retargeted upstream — click to refresh`, told apart from new
  commits, and the conversation's activity feed carries the base move as its
  own event.
- Tabs reorder. Drag one along the strip — a line shows where it will land, and
  a drag that reaches either edge of a strip too long to fit scrolls it — or
  move the focused tab with `⌥⇧←`/`⌥⇧→`. A short click still activates the tab
  it lands on, Escape mid-drag abandons the move, and the order is remembered
  across relaunches like the tab list itself.
- The file list toggles between a flat list and a collapsible tree. The
  Settings modal (⌘,) holds the three-way light/dark/system theme control and
  picks a light and a dark theme family from 13 palettes, independently of
  each other and of that toggle; color-blind mode applies to all of them. The
  file filter matches path shards, not just names: `s c a`, `s/c/a`, and
  `s/comm/ac` all find `src/common/Actions.tsx` (shards match segments in
  order; a single shard is a loose subsequence over the whole path).
- Commit rows show the subject; commits with a body get a GitHub-style `…`
  button that expands the full message inline (and the subject's tooltip
  carries it too). Each file, folder, and commit also carries its own
  lines-changed widget with the same rich hand-written/generated hover as the
  header.
- Add a note to any line, with a name and optional body (`l`); the Notes panel
  jumps back to it from any commit, file, or tab. Notes are blob-keyed like
  reviewed state, so they survive rebases until the file itself changes.
- Marking a file reviewed pushes GitHub's native Viewed checkbox automatically
  whenever the head-level verdict changes — no manual sync step in the UI.
  Rapid marks debounce into one batch, and each batch is dispatched only after
  verifying the PR's head hasn't moved upstream since the session was built —
  a stale session never marks content on GitHub you didn't actually see. A
  stale-skipped batch toasts once, and the next refresh reconciles GitHub
  against the new head.
- Offline mode: purr's server is local, so losing GitHub doesn't stop the
  review — diffs, reviewed state, and notes are local anyway. A cloud-off
  "Offline" chip appears in the header when `gh` can't reach GitHub, review
  threads keep showing the last fetched data, and new comments/replies/
  conversation comments are saved into a per-PR outbox (persisted in the
  state dir, so it survives restarts) and render with a "pending sync" chip;
  they're editable and deletable while queued. On reconnect the outbox
  replays in order through the normal GitHub mutations and a snackbar reports
  "Synced N pending comments" (a comment GitHub rejects keeps a "sync failed"
  chip and can be edited or deleted). Actions that can't work offline —
  submit, discard, resolve, reactions, refresh — say "You're offline" instead
  of erroring.
- Every in-flight fetch says so: a spinner on the button doing the work (with
  its label kept, so the button's width never changes), a shared loading line
  wherever a whole panel is still loading (the single-file diff, a fetched
  range/since file list, the finder's remote tier streaming in, a cold-clone
  session build), and skeleton rows on first paint for the dashboard and
  inbox — nothing is left to guess whether it's still working or just empty.
- The refresh button grows a dot when the PR changed upstream (new commits vs
  other activity, told apart in the tooltip); hovering the +/− churn numbers
  breaks them down into hand-written vs generated changes (lockfiles,
  `linguist-generated`, minified bundles), itemized per generated file.
- Shift-click a second commit in the rail to view a contiguous range of
  commits as one combined diff, like GitHub's commits tab: the rail highlights
  the whole span, the file list shows everything those commits introduced
  (blobs — and so reviewed state and notes — resolve at the range's end
  commit, mirroring single-commit scopes), the scope chip labels it
  `N commits: a1b2c3d..e4f5a6b` with the range's own churn breakdown, and the
  hash carries `commit=from..to` so range views deep-link. `[`/`]` collapse a
  range to its first/last commit; a plain click returns to one commit.
- Search (`s`) in three modes: the PR's changed lines, changed lines plus
  nearby context (the adjacency is a number you set inline), or the whole
  repo at the PR head (`git grep`). Plain text by default, `/regex/` for
  patterns (repo mode runs git's POSIX ERE; common escapes like `\d` are
  translated). Results group by file with the match highlighted; Enter or a
  click jumps to the line — widening the diff context when the target is an
  unchanged line — and results outside the diff say so instead of dead-ending.
- Files sort by path (default) or by diff size, in both flat and tree modes;
  the active sort shows a ↑/↓ arrow and clicking it again flips the
  direction. Flat view groups each directory into a single section whatever
  the sort, and keyboard order follows whichever is shown. Every hover hint
  in the app is a styled tooltip (no browser titles): hover-intent delayed,
  Escape closes one layer at a time. Comments carry GitHub-style
  relative timestamps (exact time on hover, permalink once published), a
  Copy link action, and an explained `Outdated` chip; hovering any author or
  @mention shows a GitHub-style profile hovercard. The churn tooltips gained
  a "By file type" section — files and changed lines per suffix. The review
  drawer lists every pending comment (click to jump) so submitting shows
  exactly what's about to go out. Anywhere a file is shown — file rows,
  notes, folder-view section headers — ⌘/ctrl-click or middle-click opens
  it in a split panel.
- Large diffs stay fast, GitHub-style: files past ~400 changed lines — and
  every generated file, whatever its size — start collapsed behind a
  "Load diff" bar (nothing is fetched or rendered until you ask; jumping to a
  line inside one loads it automatically, and `j`/`k` never skip it). Loaded
  diffs past ~5000 lines drop syntax highlighting and intraline marks (with a
  note) and render their rows in windowed chunks, so even a 20k-line lockfile
  opens instantly and scrolls smoothly. Thresholds live in
  `web/src/lib/largeDiff.ts`.

Keys: `j`/`k` files (or folder-view sections), `[`/`]` commits, `r` reviewed,
`a` mark all in scope, `v` split/unified, `f` single file/folder view, `s`
search, `w` whitespace, `x` context, `c` comment, `l` note line, `/` filter,
`d` conversation pane, `m` merge box, `i` review inbox, `⌘K` PR selector,
`⌥⇧←`/`⌥⇧→` move the focused PR tab, `⌘,` settings, `⌘↵` review bar, `?` help.
Single-key bindings ignore ⌘/Ctrl/⌥ chords (⌘C copies; AltGr-typed characters
still work).

## Terminal UI

`purr tui` gives the same commit rail and file list full screen, and hands the
diff to whichever external viewer you prefer:

```
purr tui --viewer delta      # also: difftastic, diff-so-fancy, bat, builtin
```

Only installed viewers are offered; `V` cycles them at runtime. difftastic runs
through `GIT_EXTERNAL_DIFF` so you get its structural diff rather than a patch.

Keys: `j`/`k` move, `tab` switch pane, `enter` open the diff, `r` reviewed,
`a` mark all, `V` viewer, `s` sync, `q` quit.

## State

Review progress lives in `$XDG_STATE_HOME/purr/`, defaulting to
`~/.local/state/purr/` — one JSON file per PR. `PURR_STATE_DIR` overrides that
outright. `purr list` prints the resolved path.

XDG applies on macOS too, rather than `~/Library/Application Support`: that is
where `gh` keeps its own state, and purr shells out to `gh`. The XDG spec calls
this bucket the "current state of the application that can be reused on a
restart", which is exactly what review progress is — so `state`, not `data`.

### Durable UI state

The browser UI's own view state lives in `ui/ui-state.json` under that same
directory: the open PR tabs, which was active, and each one's identity snapshot
(title, author, state, branches, and the PR's `stack` when it is in one — what
makes a restored tab readable, and correctly grouped, before anything is
fetched), and per PR the scope, the file,
the folder view, and the split layout — plus the app-wide display prefs (theme,
colour-vision palette, unified/split, wrap, whitespace, tree/flat, file sort,
sidebar and rail sizes, search mode and context). Close purr, reopen it, and you
are back where you were. (It sits in its own subdirectory because the top level of
the state dir is a namespace keyed `owner__repo__N.json`, and anything else there
gets reverse-parsed into a phantom PR by the recents list.)

The three buckets are scoped differently, on purpose:

| Bucket    | Scope                         | Holds                                                            |
| --------- | ----------------------------- | ---------------------------------------------------------------- |
| `global`  | shared by every instance      | display prefs — last writer wins                                 |
| `session` | one per purr instance (`cwd`) | the open-tab strip, the active tab, each tab's identity snapshot |
| `prs`     | one per PR                    | scope, file, folder view, split layout                           |

The identity snapshots (`tabIdentities`) sit beside `tabs` in the session bucket
rather than in each PR's own bucket for one reason: a snapshot is re-confirmed
every time purr learns anything about that PR, and a per-PR home would mean N
read-modify-write requests on every launch of an N-tab strip. Here they coalesce
into the one PUT the tab list already makes, and they are pruned to the open tabs
on every write, so the map cannot outgrow the strip.

Running several instances at once is what the random-port design is for (one per
repo or worktree), so the tab strip must not be shared — each would otherwise
overwrite the other's on every tab change. Merging the strips would be worse
still: each window would sprout tabs the user never opened there. Display prefs
genuinely are app-wide, so those stay shared — change the theme in one window and
the other picks it up on its next launch.

**The convention.** Any UI state that should survive a relaunch is declared in
`web/src/lib/uiState.ts`'s schema and written through it (`persistGlobal` /
`persistSession` / `persistPr`); localStorage is only for the pre-paint theme and
colour-vision mirrors. A write whose value already matches what is stored is
dropped before it becomes a request.

That is a rule rather than a preference because the obvious implementation is
broken: purr binds a **random port** by default, and localStorage is keyed by
origin — so a relaunch lands on a new origin and cannot see anything the last
session stored. The store is therefore server-side: `GET /api/ui-state` once at
boot (awaited before the store initialises, so the app never paints defaults and
then snaps), and debounced `PUT /api/ui-state/global` /
`PUT /api/ui-state/pr/:owner/:repo/:number` shallow patches, flushed on
`pagehide`. The theme is the one exception, mirrored to localStorage as well,
because `index.html`'s inline snippet has to paint `data-theme` before any fetch
could resolve — the server value stays the truth and re-mirrors itself at boot.

Adding a persisted key means declaring it in that schema and reading it where
the state is initialised. Nothing on the server changes: it treats top-level keys
as opaque, size-capped JSON. On the first boot with an empty store, any values
still in localStorage are imported once.

A debounce window's changes are coalesced into one PUT, so the server validates
PER KEY: the keys that pass are stored and the rest come back in a `rejected` map
(status 200 — the request was processed), which the client reports once per
(bucket, reason). One value over its size cap therefore costs only itself, never
the unrelated keys that happened to travel with it.

Deliberately NOT persisted, because restoring them would be noise rather than
continuity: the file-pane filter text, collapsed directories, expanded
large-diff files, open overlays (help, drawer, inbox, blame, notes, search), the
inbox cursor, in-progress composers and line selections.

### Extra mentionable bots

The @-mention popup always offers a small built-in list of well-known GitHub
Apps (`@copilot`, `@claude`, `@dependabot`, `@github-actions`, `@codecov`) —
see `src/wellKnownBots.ts`. GitHub's own repo-wide `mentionableUsers` lookup
never returns them (it resolves `User` nodes only, never a `Bot`), and purr's
own PR-participant scan only sees a bot that has _already_ commented or
reviewed on that specific PR — neither helps the first "@claude, please…" on
a PR Claude hasn't touched yet.

`claude`, `dependabot`, `codecov`, and `copilot-pull-request-reviewer` are
also real, distinct human/org GitHub accounts today — if one of THOSE
comments on a PR, purr tells them apart using the actual GraphQL actor type
of that specific comment/review, never the login string alone, so a
same-named human is never shown with a bot badge or linked to the app's page
instead of their own.

To offer more apps than the built-in list, add one login per line to
`mentionable-bots.txt` in the state dir (`purr list` prints the resolved
path — same directory as review progress, above), one login per line, up to
64 entries; blank lines and `#`-comment lines are ignored, and a line that
isn't a valid GitHub login is skipped (logged, not fatal). This file only
ever _adds_ to the built-in list; it can't remove or override an entry, so a
typo can't make Copilot or Claude un-mentionable.

Being on this list doesn't mean the app is actually installed on the repo
you're reviewing — purr has no way to check that. A well-known bot that
hasn't yet participated on the current PR gets a `bot?` badge (hover for
why) instead of a plain `bot` one; the moment it actually comments or
reviews, its badge drops the `?` for the rest of that session.

### Storage lifecycle

Two very different classes of data live on disk, and purr treats them
oppositely.

**Kept forever, no matter what:** everything under `$XDG_STATE_HOME/purr/` —
review state, the offline outbox, durable UI state. None of it is ever
auto-deleted; there is no code path that even enumerates that directory for
deletion. A 1,000-PR history over several years is a few MB — cheaper than one
bare clone.

**Reclaimed automatically:** the bare auto-clone cache under
`$XDG_CACHE_HOME/purr/repos/`. It is the only thing that grows without bound
(one clone per distinct repo you've reviewed without a local checkout), it is
XDG _cache_ by construction, and it rebuilds transparently — reopening a PR
whose clone was evicted just re-clones and re-fetches; your review state is
untouched (it's keyed by blob sha, not by which clone holds the blob).

A clone is evicted when it's been idle more than **30 days** (default), or
when the whole cache exceeds **2 GB** (default, least-recently-used first) —
whichever fires first. Both rules yield to two absolute floors: nothing used
in the last **24 hours** is ever evicted, and a clone with a live or opening
session never is **by the server's own sweeps**, no matter how idle it looks.
"Used" is `git fetch`'s own `FETCH_HEAD` timestamp, or a review interaction
recorded against that clone — whichever is more recent; no network call is
needed to decide.

That protection is per-process. `purr gc` run from another terminal — or a
second purr server — has no visibility into any OTHER process's open
sessions (there is no shared lock, only each process's own in-memory set), so
`purr gc --all` in particular can evict a clone a tab in a DIFFERENT,
currently-running server is actively using — it bypasses the idle/cap/grace
checks precisely so it can reach anything, and "anything" includes that. If
that happens, the next request against that tab that needs the clone (a diff,
a line lookup, …) answers `503` with `code: "repo_missing"` instead of a
silent, wrong "no changes here" — and invalidates that PR's session, so the
request right after it rebuilds from scratch and re-clones transparently,
exactly like opening that PR for the first time. Nothing is lost: review
state is keyed by blob sha, not by which clone holds the blob.

The sweep runs three ways, never on a periodic timer:

- **At server start**, deferred 30 seconds past `listen` so it never competes
  with the first paint or the first PR open.
- **After any new clone completes**, checking only the size cap (that's the
  only rule a new clone landing can newly cross).
- **On demand**: `purr gc [--dry-run] [--idle-days N] [--max-size 5G] [--all]`,
  and Settings → Storage → **Clean up now**, which always shows the dry-run
  plan before applying it.

Two environment variables and `purr list` cover the rest: `PURR_CACHE_DIR`
overrides the cache root outright (parallel to `PURR_STATE_DIR`); `PURR_GC=0`
disables the at-start deferred sweep (the on-demand paths still work).
`purr list` prints the cache dir, repo count, and total size on its own line.

#### Large repos

Opening a PR does not clone the repository. purr creates an empty bare repo and
runs one `git fetch --depth=<commits + 1> origin pull/N/head` — the PR's own
commits, their parents, and nothing else. Measured against `cli/cli#14320`:
**14.9 MB in 1.6 s**, where the full bare clone it replaces is **81 MB in
5.8 s**. Everything the review shows is exact off that: the diff, the per-commit
views, the file list, churn, thread placement, diff search.

The base to diff against comes from GitHub, because a depth-limited clone cannot
compute a merge base locally however much it fetches — specifically from the
REST compare endpoint's `merge_base_commit`, which is bit-identical to what a
full clone's `git merge-base` computes. Deliberately **not** `gh pr view --json
baseRefOid`: that is the base BRANCH'S TIP as of GitHub's last mergeability
recompute, and on a PR whose base has moved on it is not even an ancestor of
head — on `cli/cli#14320` using it reported 166 changed files for a 158-file PR.
purr validates GitHub's answer locally where the clone's graph can decide, and
falls back to the first commit's parent (logging why) where it cannot.

Only a clone purr CREATED is ever depth-limited. If you review from your own
`--depth`-limited checkout, purr fetches into it plainly and never deepens it:
`--depth=k` into an already-shallow repo shortens it to k rather than extending
it, so a `--depth=50` checkout would otherwise come back the size of the PR.

The two things that DO need more history are **blame** and **file history**, so
the rest of the repo downloads in the background once the session has been
served. While it runs, both are still answered — annotated, not refused:

- a blame line attributed to the clone's shallow boundary renders `≤ 3d5911c`,
  meaning "this commit or an older one that isn't downloaded yet";
- a file history that ends at the boundary says "Older history not downloaded
  yet";
- the header shows a progress chip and the Blame panel a progress line, both of
  which disappear — and both panels repaint exact data, off the completed clone,
  with no refresh — the moment the download finishes. purr's own blame/history
  caches are keyed by how much history the clone had when they were filled, so
  "the clone is complete now" is never answered from a shallow one — including
  when it was completed by another purr, or by your own
  `git fetch --unshallow`;
- a download purr starts because you opened the Blame panel (`When needed`), or
  one started in another window, shows up in the chip without being asked for.

`Settings → Storage → Full history` chooses when that download happens, and
`--history <mode>` / `PURR_HISTORY` override it for one run:

| mode                         | what it does                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `eager` / Up front           | purr's pre-shallow behaviour: a full `gh repo clone --bare` before the first paint. The kill switch.       |
| `after-open` / After opening | **Default.** Open off the PR's commits; download the rest right after the session is served.               |
| `on-demand` / When needed    | Download the first time blame or file history is asked for.                                                |
| `never` / Never              | Only when asked — the header chip, the Blame panel's button, or the per-repo **Download now** in Settings. |

A download purr starts on its own also stops on its own if it turns out to be
big: the last part of it is one fetch of all the remaining history, so above
`PURR_HISTORY_AUTO_MAX` (500 MB by default, `0` to never finish automatically)
purr stops and offers it with the size named instead — `Download full history
(~1.2 GB)` — rather than pulling gigabytes nobody asked for. `eager` is exempt,
since choosing it IS asking. Any running download has a **Stop** next to its
progress, in the header, the Blame panel and Settings; stopping keeps every part
already downloaded, so asking again resumes rather than restarts (and purr
remembers that it stopped for size, so the next open does not re-discover it).

Opening a second PR of the same repo, or refreshing one, while a download runs
**waits for the current step and then goes ahead** — however long that step
takes. Steps grow to tens of seconds on purpose, and a step ending is what lets
the foreground fetch in, so there is no clock on that wait at all. The one
exception is the closing `--unshallow`: that is a single fetch of everything left,
with no next step to wait for, so a request that arrives during it is told
(`This repo's history download is finishing and is using the clone right now`)
rather than left spinning for minutes — and purr runs it by itself the moment
that fetch is done, whether it was an open or a Refresh.

The download is a sequence of `git fetch --deepen` steps, so each step's pack is
committed as it lands: a killed server, a lost connection, or a refresh that
needs the clone costs at most one step, and the next open resumes from wherever
the clone got to — the clone's own `shallow` file is the only bookkeeping. After
eight steps (or as soon as a step stops removing shallow boundaries) it finishes
with a single `--unshallow`, because stepping stops paying on a repo with many
branches: measured against `rails/rails` (603 branches), twelve steps had
received 735 MB for a repository whose whole history is 282 MB.

Settings → Storage lists every cached repo with its size and history state, and
a **Download now** / **Retry** button on any that is shallow or failed. purr
never runs a download in a clone it did not create: if you review from your own
`--depth`-limited checkout, blame is annotated exactly the same way and left
alone — and a cache slot that is a symlink to, or a `git worktree` of, one of your
repositories is refused outright by every route that would fetch into it.

One bound worth knowing about: GitHub caps a PR's commit list at 250, so the
opening fetch cannot always compute a depth that covers a very long PR. purr
widens it in up to eight `--deepen=250` rounds — 2000 commits — and then stops
widening rather than turning the open into a whole-history download. A PR longer
than that opens with its oldest commits' per-commit views unavailable until the
background download reaches them; the diff, the file list and the head view are
unaffected.

## Layout

| Path                                      | What                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/state.ts`                            | blob-keyed store, see [State](#state)                                                                   |
| `src/uiState.ts`                          | durable UI-state store + its routes, see [Durable UI state](#durable-ui-state)                          |
| `src/git.ts`                              | git plumbing and the unified-diff parser                                                                |
| `src/github.ts`                           | `gh` wrappers: PR data, viewed state, reviews, replies                                                  |
| `src/review.ts`                           | the shared model both UIs drive                                                                         |
| `src/sessions.ts`                         | per-PR session manager and the bare auto-clone cache                                                    |
| `src/deepen.ts`                           | the background history download, see [Large repos](#large-repos)                                        |
| `src/fetchQueue.ts`                       | one mutex per clone, so a session fetch and a deepen step never collide                                 |
| `src/server.ts`                           | local HTTP API + static files                                                                           |
| `src/viewedSync.ts`                       | implicit GitHub Viewed pushes (per-path ordering, retry)                                                |
| `src/connectivity.ts`                     | GitHub-reachability tracking (network vs API gh failures)                                               |
| `src/outbox.ts`                           | offline comment outbox: persistence, payload merge, replay                                              |
| `src/poller.ts`                           | upstream-change poller behind the refresh indicator                                                     |
| `src/generated.ts`                        | generated-file detection for the churn breakdown                                                        |
| `src/checks.ts`                           | CI-checks rollup for the header and the commit rail                                                     |
| `src/reviewState.ts`                      | derived review state (who approved / requested changes / is awaited), lifecycle                         |
| `src/search.ts`, `src/browse.ts`          | the PR finder's scope-aware searcher and the dashboard's data source (one GraphQL call each)            |
| `src/prIdentity.ts`                       | the tab strip's boot batch behind `GET /api/prs/identity` — one budgeted call for every open tab        |
| `src/ghBudget.ts`                         | the shared rate-budget meter both of those spend against                                                |
| `src/attachments.ts`                      | comment image uploads (decoded-size cap, name sanitizing)                                               |
| `src/mentions.ts`                         | @-mention candidate merge/cache behind `GET .../mentionable`                                            |
| `src/wellKnownBots.ts`                    | the always-offered `@copilot`/`@claude`/… list, see [Extra mentionable bots](#extra-mentionable-bots)   |
| `src/storage.ts`                          | cache inventory, eviction plan/apply, `purr gc`'s report, see [Storage lifecycle](#storage-lifecycle)   |
| `src/mergeBox.ts`                         | the pure merge-gate derivation, shared by the read route and the write route's fresh recheck            |
| `src/mergeErrors.ts`                      | maps GitHub's merge refusal messages to purr's error codes                                              |
| `src/tui.ts`, `src/viewers.ts`            | terminal UI and diff-viewer plugins                                                                     |
| `web/`                                    | the browser UI (React + Vite; `bun install` or `bun run build:web` builds it into `web/dist/`)          |
| `web/src/lib/mergeBox.ts`                 | the merge box's client view-model (states no opinion the server's own gate hasn't already stated)       |
| `web/src/lib/mergeCopy.ts`                | GitHub's merge-box strings, transcribed, as pure functions of the server's copy keys                    |
| `web/src/lib/tabCard.ts`                  | the tab-hover card's pure model, cache-only — no fetch on hover                                         |
| `web/src/lib/tabIdentity.ts`              | a tab's identity snapshot: the adapters per source, and the newest-wins field merge                     |
| `web/src/lib/tabReorder.ts`               | tab drag-to-reorder geometry: drop target, drag threshold, edge autoscroll, and the scrolled-rect shift |
| `web/src/lib/tabGroups.ts`                | the tab strip's stack grouping — a pure VIEW over `tabs[]`, never a second copy of its order            |
| `web/src/lib/stackLayers.ts`              | pure helpers over a `PrStack`: a layer's ref/seeded identity, which layers are worth opening, the chip  |
| `web/src/lib/useCachedQuery.ts`           | reads react-query's cache WITHOUT observing it — the only safe cache-only read (see its header)         |
| `web/src/lib/threadPlacement.ts`          | thread-to-row placement by content, and the context-expansion splice                                    |
| `web/src/components/MergeBox.tsx`         | the Conversation pane's sticky merge-box footer                                                         |
| `web/src/components/PrTabs.tsx`           | the repo-level tab strip: roving tablist, activity dots, hover cards, and drag/keyboard reordering      |
| `web/src/components/TabCard.tsx`          | the PR tab's at-a-glance hover card                                                                     |
| `web/src/components/StackMap.tsx`         | the PR details popover's stack map: every layer, click to open                                          |
| `web/src/components/ScopeMenu.tsx`        | the shared repo/owner/global scope-chip menu (finder and dashboard)                                     |
| `web/src/components/PersonPicker.tsx`     | the reviewer/assignee popover's add-candidate picker                                                    |
| `web/src/components/SettingsStorage.tsx`  | Settings → Storage section                                                                              |
| `web/src/components/HistoryIndicator.tsx` | the header's clone-history chip, and the one hook every view of a download's progress shares            |
| `web/src/components/Spinner.tsx`          | shared `Spinner`/`LoadingLine`/`ButtonProgress` loading primitives                                      |
| `web/src/components/Avatar.tsx`           | the shared avatar-by-login component                                                                    |
| `packages/api-types`                      | shared wire types between `src/server.ts` and `web/src/` (types only, `import type` only)               |
| `web/src/lib/browseColumns.ts`            | the dashboard table's one column list, the label chip width bounds, and the whole-chips-only fit        |
| `web/src/lib/useMediaQuery.ts`            | a CSS breakpoint read from JS, for the two decisions that must change MARKUP and not just styling       |

`bun run test` runs the suite, including an end-to-end check of the reviewed-state
rule against a throwaway git repo.

## Known gaps

- Commits come from the GitHub API, so a force-push mid-review changes them under
  you; approved blobs still carry over correctly.
- Suggested changes render and can be authored, but purr cannot COMMIT one:
  GitHub has no public API for applying a suggestion, so each block links the
  comment on github.com, where the button lives. Nor will purr prefill a
  suggestion for a selection spanning two hunks — a suggestion replaces every
  line of its range, including the ones off screen, so it says why instead.
- The checks chip summarizes the rollup and its hover lists each check with a
  link out, but logs and annotations stay on GitHub.
- purr is review-only by design apart from a short list of sanctioned
  mutations: merging (including auto-merge when checks pass), reviewer and assignee
  changes, and re-requesting a review. It will not relabel, toggle draft, mark a draft
  ready, edit the PR title or description, hide comments, or push to the head branch
  ("Update branch").
- Merge-adjacent gaps, all detected and linked out rather than guessed: a base
  branch with a **merge queue** replaces the merge button with a banner (the
  direct merge API refuses there); **"Update branch"** on an out-of-date branch
  is designed but not built, since it pushes to the author's branch rather than
  changing PR state.
- purr shows how many checks are failing or pending but not WHICH of them are
  required — that needs a per-check API call GitHub only exposes one context at
  a time — so a blocked PR gets GitHub's generic wording plus the counts. An
  approval count required by a repository _ruleset_ (rather than a branch
  protection rule) is likewise not readable, so the box says "at least one
  approving review" rather than inventing a number.
- Team review requests are shown neither in the review pill nor as candidates
  to add: GitHub gives teams no login, and purr keys reviewers by login.
- Blame answers up to 2000 lines at a time and file history up to 200 commits
  (with a link to the full history on GitHub).
- On a clone whose history is still downloading (see [Large repos](#large-repos)),
  blame and file history are approximate at the boundary and say so — a `≤ sha`
  row means "this commit or an older one". Everything else in the review is
  exact. The same annotation appears, permanently, if you review from your own
  shallow checkout: purr never deepens a clone it did not create.
- The base purr diffs against on a depth-limited clone is GitHub's own merge
  base (the REST compare endpoint's `merge_base_commit`), as of GitHub's last
  recomputation, rather than a locally proved one — the clone does not hold
  enough of the graph to prove it. purr checks it against the graph it DOES
  have and falls back to the first commit's parent when that check is decisive
  and says no. Full clones keep using the local `git merge-base`.
- The download's percentage is an estimate (commits fetched against the default
  branch's commit count, or the current step's object count), clamped at 99 —
  the clone reporting `full` is the only signal that it finished — and there is
  no percentage at all for the final fetch, which has no steps left to measure
  against. Stepped fetches also leave one pack per step until git's own
  `gc --auto` repacks, so a just-completed clone can be larger than a single
  `git clone` of the same repo.
- Offline mode assumes the PR was already opened: building a session needs
  `gh pr view` and a git fetch, so opening a NEW PR (or restarting the server
  and reopening one) waits for GitHub to be reachable again. The comment
  outbox itself survives restarts and replays once anything reaches GitHub.

## Usage data

purr reports the usernames of the github.com accounts you use with it, and for
GitHub Enterprise accounts only which company they belong to, once a day (and
when you add an account or switch servers), along with a random install ID,
purr's version, and your OS, so we can understand who uses purr; purr is free
to use, including at work. It never sends repository names, diffs, file paths,
branch names, or anything about the code you review.

In the app a dialog asks you on first run, and nothing is sent or stored
until you answer. In the terminal purr prints the notice once and sends
nothing until you run `purr telemetry on`. To stop it: `purr telemetry off`,
Settings → Privacy, `PURR_TELEMETRY=0`, `DO_NOT_TRACK=1`, or
`--no-telemetry` at install time. See [PRIVACY.md](PRIVACY.md) for
the full detail, including how to have your data erased.

## License

purr is **source-available, not open source**. The code in this repository is
published so it can be read, audited, and contributed to, under the PolyForm
Strict License plus a contribution permission ([LICENSE.md](./LICENSE.md)).
Official distributions (the desktop app and the `purr` command it installs)
are licensed under the [EULA](./EULA.md), which permits use for any purpose,
including at work, at no charge in the current version. Contributors agree to
the [CLA](./CLA.md) in each pull request; see [CONTRIBUTING.md](./CONTRIBUTING.md).
Third-party components are listed in `THIRD_PARTY_NOTICES.md`, which ships
with the app; `bun run build:web && bun run build:desktop:server` generates it
from a clone.
