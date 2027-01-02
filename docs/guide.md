# Using purr

The full reference for purr's review UI, the `purr` command, and where purr
keeps its data. For installing and a quick tour, start with the [README](../README.md).

## The `purr` command

The installer puts a `purr` command beside the app: `~/.local/bin/purr` on
macOS and Linux (`PURR_BIN_DIR` overrides it; if that folder is not on your
`PATH`, the installer prints the line to add), and `bin\purr.cmd` in the
app's folder on Windows, added to your user `PATH`. The installer never
overwrites a `purr` it did not write. Uninstalling from "Apps & features" on
Windows leaves the command behind; the install script's uninstall removes
both.

```
purr [pr]          # the review UI in your browser
purr status [pr]   # what is reviewed at head
purr sync [pr]     # push it to GitHub's native Viewed checkboxes
purr list          # open PRs, and saved review sessions
purr gc            # reclaim idle auto-clones from the cache
purr --help        # every command and option
```

`pr` is a number, a URL, or `owner/repo#N`. For the browser UI (`purr [pr]`),
`owner/repo#N` or a PR URL on the server purr is using (github.com, or your
Enterprise server) works from anywhere; a bare number needs a clone of the
repo. A URL for any other server is refused. With no argument,
`purr` launches from anywhere too: on a PR branch inside a clone it pre-opens
that PR; otherwise it reopens your saved tabs, or the landing page with your
saved sessions and the current repo's open PRs. Repos you have no local clone
of are cloned bare into `$XDG_CACHE_HOME/purr/repos/` (default
`~/.cache/purr/repos/`) automatically. A clone that could end up inside or
around another server's clone there goes to `_clones/`, next to `repos/`.
`status` and `sync` run from a clone of the PR's repository; so does `list`,
unless `GH_REPO` names the repo.

The command runs the CLI on the app's own bundled Bun; Git must be installed.
On Linux the launcher keeps the CLI in step with the app: when the AppImage
file has been replaced (for example by an update), the next `purr` run
unpacks the new runtime first. To turn the usage report off before it ever
runs, install with `--no-telemetry` (macOS and Linux: `sh -s -- --no-telemetry`)
or, on Windows, `-NoTelemetry` / `$env:PURR_NO_TELEMETRY='1'`. Used from the terminal
alone, purr sends no usage report until you run `purr telemetry on`;
`purr telemetry off` stops it.

## GitHub Enterprise Server

purr talks to github.com unless you name another server. Start purr from a
terminal with `GH_HOST` set to your server's hostname:

```sh
GH_HOST=github.example.com purr acme/widget#123      # macOS and Linux
$env:GH_HOST='github.example.com'; purr acme/widget#123   # Windows PowerShell
```

Then sign in with a personal access token or an existing `gh` login for that
server; browser sign-in is available for github.com only.

A PR URL on your server works too, and selects the server by itself:
`purr https://github.example.com/acme/widget/pull/123`. A port is part of the
server's address (`github.example.com:8443` is its own server), except the
standard one: `GH_HOST=github.example.com:443` and `github.example.com` are the
same server.

Every link purr makes (to PRs, issues, people, apps, commits and files) goes
to your server. Clicking a link in a comment opens it inside purr when it is
a PR or a changed file on your server; any other link, including one to
another server, opens in your browser. Pasting into the PR finder works the
same way: a PR on your server opens inside purr, and any other web link is
offered as "Open in browser" rather than searched for. This is true on
github.com too: `www.github.com` and plain-`http` github.com links are other
servers and open in the browser.

## Network access

purr runs locally and connects to:

- your GitHub server, to read and write the pull requests you open;
- `releases.purr-labs.com`, to check for and download updates;
- for dependency insights, with the names and versions of the packages a PR
  changes: `registry.npmjs.org`, `api.npmjs.org`, `api.deps.dev` and
  `api.osv.dev` for npm packages; `endoflife.date` and the image's registry
  (Docker Hub, `ghcr.io`, `quay.io`, `mcr.microsoft.com`, `public.ecr.aws`,
  `gcr.io`, `registry.k8s.io`, plus the sign-in and download hosts those
  registries point to) for container images;
- any host a PR's Markdown links an image from, when you view it rendered;
- for avatars, your GitHub server: purr looks avatars up there, and loads
  each image from the HTTPS URL GitHub supplies or by following that
  server's avatar redirect (for github.com, `avatars.githubusercontent.com`);
- if you save an API key in Settings → AI: `api.anthropic.com` or
  `api.openai.com`, when you ask a question. An agent you choose there connects
  to its own service, and the Claude Code and Codex presets fetch their
  adapters from the npm registry with `npx`;
- `usage.purr-labs.com`, for the usage report described in
  [PRIVACY.md](../PRIVACY.md).

## The reviewed-state rule

A file is reviewed when all its changes have been reviewed. purr keys what
you reviewed by **blob** (the file's exact content), so:

- approve a file while walking commit 3, and a later commit that rewrites it
  produces a new blob, so it is unreviewed again;
- a file no later commit touches keeps the blob you approved, so it stays reviewed;
- a file reviewed through every commit that touched it is reviewed on the final
  cumulative diff, except for the few lines that diff may pair differently from
  the commits' own diffs: a line no commit showed as changed stays unreviewed
  until you review it there;
- a rename carries line marks over by content, but a name you haven't
  reviewed reopens the file until you confirm it, because position is part of
  what you review (renaming back to a name you reviewed needs no new
  confirmation).

GitHub cannot express this natively. `markFileAsViewed(pullRequestId, path)` has
no commit dimension, and GitHub clears Viewed only on a **new push**, never on
commits already in the PR. `purr sync` bridges the gap: it computes the
head-blob verdict locally and pushes the result onto the real checkboxes, so the
GitHub web UI ends up showing the right state.

## The review UI

Four panes, in the shape of a desktop client: a commit rail on the left (plus
`All changes` and `Since my review`), the files of whatever is selected under
it, the diff in the middle, and — on `d`, or the header's Conversation button —
the PR's conversation as a column beside the diff rather than in place of it,
with the merge box at the foot of it.

- Unified or split diff, syntax highlighted, with expandable context (3 lines /
  12 lines / whole file). Changed lines carry GitHub-style intraline emphasis:
  the exact words that changed get a darker tone, so a single added comma
  reads as THE change (fully-rewritten lines skip the marks, like GitHub).
  Split view's halves are always equal width; drag the divider to rebalance
  (double-click resets), and a Wrap toggle switches between wrapped lines and
  horizontal scrolling per side.
- See which block you're in. Both parts work in every highlighted language. In
  data and markup a block is a key with what is under it, a CSS rule, an
  element or a section; Markdown has them in its Raw view. Code inside another
  language, such as a script in HTML, isn't covered. Neither part shows around
  code that doesn't parse, and a bracket or tag without its pair turns them off
  for the whole file, so a file that purr can't read fully shows some blocks or
  none (SCSS and SQL dialects most often).
  - As you scroll, the lines that open the blocks you're in (functions,
    callbacks, `if`s, loops, `try`s, `switch`es) stay under the hunk's header. A
    hunk that starts inside blocks shows them above its first line. There is
    room for five, or two in a short pane; `⋯` marks where some were left out,
    and an `else` also says which conditions it follows. Click one to go to its
    line, which is added to the diff if it was hidden; Back (`g`) returns to the
    line you were reading. The first time you open a file or folder, the hunks
    already on screen can show none; they do when you come back to it. "Pin
    opening lines" in Settings turns this off.
  - Point at a line of code and a thin line runs down its block, from the
    opening line to the closing one, with both brackets (or JSX tags) marked
    where the block has them. In split view it is on the side you point at, and
    it runs to the edge of the hunk when an end of the block is hidden. Off the
    diff, it goes back to the focused line. "Show the current block" in Settings
    turns this off.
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
- Find text in the conversation with the find button at the top of its pane, or
  "Find in conversation" in the Command Palette. It searches the description,
  the comments and the timeline as you see them, collapsed parts included, and
  `/like this/` is a regex. `Enter` and `⇧Enter` go to the next and previous
  match, and `Esc` closes the bar. `⌘F` still finds in the code. To search the
  whole discussion, review threads included, use Discussion in the search panel.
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
  beneath. It is GitHub's box, faithfully —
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
  call at boot (`POST /api/lists/identity`, an alias per tab in a single
  GraphQL query, one point for a whole strip, measured), never a per-tab request
  and never a session build. A tracked tab's title also follows a rename, merge or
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
  two buttons at the end of a row copy the PR's link (`y` does it from the
  keyboard) and open it on GitHub; hovering or focusing either one names the
  action. A row in a GitHub stack carries a `Stack #n · p/s` chip, and rows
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
  move the focused session with `⌥⇧↑`/`⌥⇧↓` in the sessions menu (`⌥⇧←`/`⌥⇧→`
  take it out of a group or into the one above). A short click still activates the tab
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
  reviewed state, so they survive rebases until the file itself changes. One
  written while the file changes is saved on the version you opened it on, and
  stays in Notes.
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
- Search (`s`) the code in three modes: the PR's changed lines, changed lines plus
  nearby context (the adjacency is a number you set inline), or the whole repo
  at the PR head. Plain text in any case by default; three buttons in the input
  match case, match whole words only, and read the text as a JavaScript regex.
  They are remembered. With the regex button off, `/regex/` is still a
  case-sensitive regex and `/regex/i` a case-insensitive one. A search takes at
  most 200 characters; a longer one says so and searches nothing. **Files…** shows
  two fields, for the files to include and to exclude. The first search in a
  tab includes the file or folder you are viewing; **All files** clears that.
  Both take comma-separated patterns, matched case-sensitively: `*.ts` or
  `dist` matches a name in any folder, `src/` everything under a folder,
  `./src` only the one at the root, and `*`, `**`, `?`, `[…]` and `{a,b}` work.
  A backslash makes the next character plain. So is a leading `!`: to leave
  files out, use Exclude. A renamed file counts under both its names. Search
  opens in a panel docked below the diff, with a height you can drag; `s` again
  goes back to its input and Escape closes it. Results group by file on the
  left. `↑`/`↓` or a click selects one and shows it on the right with the lines
  around it, a very long line only in part, while the diff stays where it is; a
  narrow panel shows the list alone. Enter or a double-click goes to the line, widening the diff context
  when it is an unchanged one, and a result outside the diff opens as the whole
  file. `⌘↵` or a ⌘-click opens it in a split. The panel stays open afterwards.
- The search panel's fourth mode, **Discussion**, searches what people wrote on
  the PR: its description, comments, reviews and review threads, its artifacts,
  and your own private notes and unsent drafts, a note you are still typing
  included. It matches the text as written,
  Markdown included, a line at a time. Each result says who wrote it and when,
  and is marked when it is resolved, outdated, pending, queued, a draft or
  private. Notes and drafts are searched in your browser and sent nowhere. The
  line above the results says what is not covered yet; **Load** there reads
  artifacts purr doesn't hold. Selecting a result shows its text on the right.
  Enter or a double-click goes to where it lives: a comment opens in the
  Conversation with its find bar on the match, a thread or a note at its line, a
  draft in its editor, and an artifact on exactly the version that matched. `⌘↵`
  or a ⌘-click opens a thread or a note in a split. A commit's own tab doesn't
  offer this mode.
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

Keys: `j`/`k` files (or folder-view sections), `[`/`]` scopes (All changes,
Since my review, then each commit), `r` reviewed, `n`/`p` unreviewed changes,
`u` undo, `v` split/unified, `f` single file/folder view, `s` search, `x`
context, `c` comment, `l` note line, `/` filter, `d` conversation pane, `i`
review inbox, `⌘K` PR selector,
`⌥⇧↑`/`⌥⇧↓` move the focused session, `⌘,` settings, `⌘↵` review bar, `?` help.
Single-key bindings ignore ⌘/Ctrl/⌥ chords (⌘C copies; AltGr-typed characters
still work).

## Asking AI about code

purr can answer questions about the pull request while you review it:

- **From the comment box.** Select lines as you would to comment on them, type
  your question and choose **Ask AI** instead of commenting. With nothing typed,
  the lines are explained. ⌘↵ always comments.
- **From a hunk.** **Explain** above a hunk explains it.
- **From the Inspector's Ask AI tab.** Type a question about the pull request as
  a whole, or bring lines to it: **Add to question** in the comment box puts the
  lines in it, up to 20 places in any of its files.

The command palette has "Explain selected lines with AI" too.

An explanation is short: why the lines are there, what they do, and what to check
if the model found a problem. **More detail** under it asks for the rest, such as
who calls the code and which cases it misses.

The answer appears in the Ask AI tab. The model reads the rest of the repository
as it needs to, at the versions under review, and what the pull request changes
in other files. It is also told what people said: the description, the author's
comments and the comments on the lines you ask about come with your question, and
it can read every other comment and review, the commit messages and the pull
request's artifacts, such as a spec. When the pull request is in a stack, it
knows the others by title and can read what they say and change. What is very
long comes to it in parts, and what purr could not read it is told is missing.
Comments you have not sent yet stay with you. Places it names in the code become
links into the diff or the file, where purr finds them. You can ask follow-up questions, add lines to them
in the same way, and stop an answer at any time.

To keep a runaway answer from costing you, purr stops one after 100 steps (a file
read or a search each count as one), 5 minutes or 300,000 tokens. **Keep going**
has it go on from there without those limits, for as long as a purr window has
the pull request open.

The tab lists the questions you asked in the pull request, with a mark on those
whose answer you have not seen. An answer goes on while you look at something
else, and up to four can be written at the same time.

It is off until you set it up in Settings → AI, with one of:

- **An agent you have installed:** Claude Code, Codex, GitHub Copilot,
  OpenCode, Antigravity, Cursor, or any other that speaks the
  [Agent Client Protocol](https://agentclientprotocol.com) and can use MCP
  servers over HTTP, which is how purr gives it its tools. It uses the login
  it already has. You can change the command that starts it. purr runs that
  command without a shell, with only basic environment variables and those the
  agent signs in with. A custom agent gets the basic ones only.
- **An API key** from Anthropic or OpenAI. They bill you for each question, and
  for a Test. Anthropic's default here, Claude Opus 5.6, needs Anthropic to keep
  requests for 30 days. If your organization has zero data retention, choose
  another model, unless Anthropic agreed to this one with you.

Each has its **Model** and **Effort** in Settings → AI. An agent uses its own
settings until you choose there, and purr's choice does not change them. An agent
that does not tell purr which models it has gets no such choice: set the model in
the command that starts it.

A conversation goes on with the one it started with. Choosing another, or
turning AI off, is about the conversations you start after it.

**What an agent can do.** What a pull request says is read by the model, and a
hostile one could try to give it orders. With purr's own commands, Claude Code,
Codex, Copilot and OpenCode get only purr's tools, which read that repository and
what people said about the pull request, and the others in its stack, and nothing
else. Antigravity, Cursor, custom agents and any command you edit
cannot be limited that way: they may be able to read your files and run
commands. purr shows you such a command and asks before it uses it.

**What is sent, and to whom,** is in [PRIVACY.md](../PRIVACY.md).

**Only pages purr opened can ask.** Other programs on your computer can reach
purr's address, so AI works only on a page opened by the app, by `purr` itself,
or from the link it prints in the terminal. A page opened at the bare address
does everything else.

Questions and answers are saved on your computer, in `ai/conversations/` under
the folder described in [State](#state), so they are there after a restart. purr
deletes them about a week after the pull request was last open in one of its
tabs, and it keeps the latest 100 of each pull request and 100 MB in all. You can
delete one, or all of a pull request, in the Ask AI tab, and every saved one in
Settings → AI. That last one leaves those of a pull request that is open in
another running purr, and says so.
Closing the pull request in every window stops an answer that is still being
written.

After a push, a conversation about the earlier version says so. It still answers
questions about it, for as long as git keeps that version in purr's copy of the
repository. **Ask again about the current code** asks the same in a new
conversation, about the same lines where they are now.

## State

Review progress lives in `$XDG_STATE_HOME/purr/`, defaulting to
`~/.local/state/purr/` — one JSON file per PR. `PURR_STATE_DIR` overrides that
outright. `purr list` prints the resolved path.

XDG applies on macOS too, rather than `~/Library/Application Support`: that is
where `gh` keeps its own state, and purr shells out to `gh`. The XDG spec calls
this bucket the "current state of the application that can be reused on a
restart", which is exactly what review progress is — so `state`, not `data`.

### Saved sign-ins

Sign-ins made in purr (browser sign-in or a pasted token; `gh` sign-ins stay
in `gh`) are saved encrypted in one file, `credential-vault.json` in
`$XDG_STATE_HOME/purr/` (`PURR_STATE_DIR` does not move it). The key that
opens it is a single entry in the system keychain (macOS Keychain, Windows
Credential Manager, or the Linux secret service), service `purr`, named
`vault-key/…`. purr reads that key once per launch, so switching between
saved identities never asks the keychain again; on macOS, expect at most one
password prompt per launch, and none after "Always Allow" until purr updates.

- **Upgrading from an earlier purr:** quit every running purr, desktop and
  CLI, before the first launch of this version. That launch moves each saved
  sign-in from its old per-identity keychain entry into the vault, then
  deletes the old entry (on macOS this can ask for your password once per
  saved identity). If an earlier purr keeps running meanwhile, an identity it
  refreshes afterwards may ask you to sign in again.
- **Windows:** the old per-identity entries stay in Credential Manager on
  purpose (a moved value is never deleted there); purr no longer reads them.
  Signing an identity out in purr deletes its old entry;
  you can also remove the `purr` entries named `github.com:…` by hand.
- **The keychain key was deleted:** purr says the keychain didn't let it open
  your saved sign-in and offers Try again; nothing is lost while the key may come back (a
  locked keychain looks the same). If the key is gone for good, quit purr,
  delete `credential-vault.json`, and sign in again; the next sign-in creates a
  new key.
- **No secret service** (for example Linux without a D-Bus session): purr
  keeps a host's sign-ins in a plain `credentials.json` (mode `0600`) in that
  host's state directory instead, as before. A host keeps the storage it
  started with.

### AI settings

Settings → AI are saved in `ai/ai.json` in the state directory (mode `0600`).
API keys are not in it. They are kept as sign-ins are: in a file beside it that
is encrypted with a key from the system keychain, or, where there is no
keychain, in a plain one (mode `0600`). purr never shows a saved key again.

### Durable UI state

The browser UI's own view state lives in `ui/ui-state.json` under that same
directory: the open PR tabs, which was active, and each one's identity snapshot
(title, author, state, branches, and the PR's `stack` when it is in one — what
makes a restored tab readable, and correctly grouped, before anything is
fetched), and per PR the scope, the file,
the folder view, and the split layout — plus the app-wide display prefs (theme,
colour-vision palette, unified/split, wrap, whitespace, pinned opening lines, the
current block's line, tree/flat, file sort, sidebar and rail sizes, search mode and
context). Close purr, reopen it, and you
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
colour-vision mirrors, and for the secret that says purr opened the page. A write
whose value already matches what is stored is dropped before it becomes a
request.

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

Different classes of data live on disk, and purr treats them differently.

**Kept forever, no matter what:** everything under `$XDG_STATE_HOME/purr/` but
the questions you asked AI — review state, the offline outbox, durable UI state.
None of it is ever auto-deleted; there is no code path that even enumerates that
directory for deletion. A 1,000-PR history over several years is a few MB — cheaper than one
bare clone.

**Deleted after about a week:** questions asked of AI and their answers, in
`ai/conversations/` there. The week begins when their pull request is closed in
purr's last window, and opening it again ends it; see
[Asking AI about code](#asking-ai-about-code).

**Reclaimed automatically:** the bare auto-clone cache under
`$XDG_CACHE_HOME/purr/repos/` and `_clones/`. It is the only thing that grows
without bound (one clone per distinct repo you've reviewed without a local
checkout), it is XDG _cache_ by construction, and it rebuilds transparently —
reopening a PR whose clone was evicted just re-clones and re-fetches; your
review state is untouched (it's keyed by blob sha, not by which clone holds
the blob).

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
