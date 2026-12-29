# Developing purr

Building, running and releasing purr from source. Before opening a pull
request, read [CONTRIBUTING.md](../CONTRIBUTING.md).

## Running from a fresh clone

Prerequisites: Git, Bun >= 1.4.3 (`curl -fsSL https://bun.sh/install | bash`),
and Docker (used once to build the offline reproducible WASM syntax grammars
via `bun run build:grammars`, unless pointing `PURR_GRAMMARS_DIR` at an
existing build). An authenticated `gh` CLI is optional; without it, sign in
inside purr. Node is not needed: Bun installs, runs, builds and tests
everything.

```
git clone https://github.com/purr-labs/purr && cd purr
bun install
bun run build:grammars
bun run start
ln -s "$(pwd)/bin/purr.ts" ~/.local/bin/purr   # optional: puts `purr` on your PATH
```

`bun install` runs `prepare`, which wires up the pre-commit hooks and builds the
browser UI (a React + Vite app; `vite build` emits the static bundle into
`web/dist/`, which the local server serves). There is no separate build or
transpile step for the CLI — Bun runs the TypeScript directly.
`bun run build:grammars` compiles the pinned tree-sitter grammars into
`grammars/dist` inside an offline Docker container (on Apple Silicon it runs the
x86-64 toolchain under emulation, so allow several minutes). Tests, symbol
outlines/peek/moves, syntax highlighting, and desktop builds all use
`grammars/dist` (or `PURR_GRAMMARS_DIR` pointing at an existing grammars build
directory).

After the initial clone, `git pull` triggers a web rebuild automatically via
the post-merge hook; if hooks aren't set up yet (the hook path is wired up by
`prepare`), just run `bun run build:web` (or `bun install`) after pulling.

For hacking on the web UI, `bun run dev` starts the Vite dev server with hot
reload; it proxies `/api` to a running purr server — start one on a fixed port
(`purr <pr> --port 7777 --no-open`), or set `PURR_API` to its address, such as
`http://127.0.0.1:7777` (without the `#purr-page=…` after it, which is a secret).
The AI features answer only a page purr opened: add that `#purr-page=…` to the
dev server's own address once, and again after the purr server restarts.

Mermaid diagrams render in a sandboxed frame the purr server serves from the web
build (`web/dist/mermaid-frame/runtime.js`), so the dev server needs it built
once, and again after a Mermaid upgrade: `bun run build:web:frame` (`build:web`
includes it). Without it, diagrams say the renderer is unavailable.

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

## Desktop app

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
`bun add -d @types/bun@<version>`). The "Update dependencies" workflow, run
by hand, opens that PR when a newer Bun is out.
`cargo clippy` and `cargo test` in `desktop/` need that sidecar binary and
the generated third-party notices to exist (tauri-build validates
`externalBin` and the bundled resources), so on a fresh clone run
`bun run build:web && bun run build:desktop:server` once first.

On the machine that RUNS it: Git on `PATH`. To reuse a GitHub CLI login,
make `gh` available there too; otherwise sign in inside the app.

The app is ad-hoc signed, so a copy downloaded in a browser needs right-click →
Open on first launch; the install script avoids that (see [Install](../README.md#install)). It opens
on the landing page (saved sessions and the PR finder) — there are no
command-line arguments — and shares the CLI's state and cache
(`~/.cache/purr`, `PURR_STATE_DIR`), so a desktop purr and a terminal purr are
the same cross-process case described under [Storage lifecycle](guide.md#storage-lifecycle). GitHub links
open in your default browser. Closing the window stops any background history
download, exactly as `Ctrl-C` does for `purr`; if the app itself dies, the
server notices its closed stdin and stops too.

The version lives in `package.json` only; the app reads it from there. The window
itself takes no command-line arguments; the terminal commands
ship beside it as the CLI bundle the install script's `purr` runs. On linux-x64 the
bundle is about 98 MB unpacked (46 MB as a .deb): 89 MB of it is Bun, 4.7 MB
the native shell, 3.9 MB the server bundle and the built UI.

## GitHub Actions

Workflows name each action by its major version only (`actions/checkout@v7`)
and `.github/workflows/actions.lock` locks every one of them, including the
actions those actions call, to a commit. GitHub runs the locked commit and
rejects a run whose action isn't in the lockfile; the lockfile also satisfies
the repository's "require actions to be pinned to a full-length commit SHA"
setting (see GitHub's
[workflow dependency lockfiles](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)).
The lockfile is generated, never edited by hand:

```bash
gh extension install github/gh-actions-lock   # once
gh actions-lock --no-narrow           # after adding or changing a `uses:`; commit actions.lock
gh actions-lock --relock --no-narrow  # move every action to the latest release of its major
gh actions-lock --verify              # check the lockfile matches, without writing
```

CI's `actions lockfile` job runs the same `--verify` on every pull request
(GitHub's `github/gh-actions-lock@verify/vX.Y.Z` action, the one action named
by exact tag because it has no major tag), and the required `ci` check waits
for it. The runner only checks the workflow it's running, and the release,
hotfix, site and dependency workflows never run on a pull request.

Always pass `--no-narrow`: without it the tool rewrites a new `@v7` to the
newest full tag (`@v7.0.1`). A major ref stays on its locked commit until
the lockfile is relocked, so newer minor and patch releases arrive only with
`--relock`.

Same-repo actions are called as `$/.github/actions/…` rather than
`./.github/actions/…`: the `$/` form runs the action from the workflow's own
commit, and the lockfile covers the actions it calls.

Dependabot (`.github/dependabot.yml`) opens one pull request a month when an
action has a new major version (`@v7` to `@v8`), a week after its release,
and regenerates the matching lockfile entries. If its checks fail with
"lockfile missing pin" (an action bumped only inside `.github/actions/setup`),
run `gh actions-lock --no-narrow` on its branch and push.

## Cutting a release

A release is cut by merging the release pull request that release-please keeps
open on `main`: GitHub Actions then tags `vX.Y.Z`, creates a draft release,
builds every platform (`release.yml`), publishes to Cloudflare R2
(`https://releases.purr-labs.com`) and publishes the draft. The local
`release:*` build scripts remain for test builds. See
[docs/releasing.md](releasing.md) for the one-time setup, reruns and finishing
a draft by hand.

## Layout

| Path                                      | What                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/state.ts`                            | blob-keyed store, see [State](guide.md#state)                                                                 |
| `src/uiState.ts`                          | durable UI-state store + its routes, see [Durable UI state](guide.md#durable-ui-state)                        |
| `src/git.ts`                              | git plumbing and the unified-diff parser                                                                      |
| `src/github.ts`                           | `gh` wrappers: PR data, viewed state, reviews, replies                                                        |
| `src/review.ts`                           | the shared model both UIs drive                                                                               |
| `src/sessions.ts`                         | per-PR session manager and the bare auto-clone cache                                                          |
| `src/deepen.ts`                           | the background history download, see [Large repos](guide.md#large-repos)                                      |
| `src/fetchQueue.ts`                       | one mutex per clone, so a session fetch and a deepen step never collide                                       |
| `src/server.ts`                           | local HTTP API + static files                                                                                 |
| `src/engine.ts`                           | everything held for one host: accounts, sessions, poller, merges, its routes                                  |
| `src/viewedSync.ts`                       | implicit GitHub Viewed pushes (per-path ordering, retry)                                                      |
| `src/connectivity.ts`                     | GitHub-reachability tracking (network vs API gh failures)                                                     |
| `src/outbox.ts`                           | offline comment outbox: persistence, payload merge, replay                                                    |
| `src/poller.ts`                           | upstream-change poller behind the refresh indicator                                                           |
| `src/generated.ts`                        | generated-file detection for the churn breakdown                                                              |
| `src/checks.ts`                           | CI-checks rollup for the header and the commit rail                                                           |
| `src/reviewState.ts`                      | derived review state (who approved / requested changes / is awaited), lifecycle                               |
| `src/scopes.ts`                           | the finder's scopes, each naming its server: spelling, reading, labels, and what a list request may ask for   |
| `src/search.ts`, `src/browse.ts`          | the PR finder's scope-aware searcher and the dashboard's data source (one GraphQL call each)                  |
| `src/prIdentity.ts`                       | the tab strip's boot batch behind `POST /api/lists/identity` — one budgeted call for every open tab           |
| `src/ghBudget.ts`                         | the shared rate-budget meter both of those spend against                                                      |
| `src/attachments.ts`                      | comment image uploads (decoded-size cap, name sanitizing)                                                     |
| `src/mentions.ts`                         | @-mention candidate merge/cache behind `GET .../mentionable`                                                  |
| `src/wellKnownBots.ts`                    | the always-offered `@copilot`/`@claude`/… list, see [Extra mentionable bots](guide.md#extra-mentionable-bots) |
| `src/storage.ts`                          | cache inventory, eviction plan/apply, `purr gc`'s report, see [Storage lifecycle](guide.md#storage-lifecycle) |
| `src/ai/`                                 | who answers questions about code, and the conversations, see [AI features](#ai-features)                      |
| `src/mergeBox.ts`                         | the pure merge-gate derivation, shared by the read route and the write route's fresh recheck                  |
| `src/mergeErrors.ts`                      | maps GitHub's merge refusal messages to purr's error codes                                                    |
| `web/`                                    | the browser UI (React + Vite; `bun install` or `bun run build:web` builds it into `web/dist/`)                |
| `web/src/lib/mergeBox.ts`                 | the merge box's client view-model (states no opinion the server's own gate hasn't already stated)             |
| `web/src/lib/mergeCopy.ts`                | GitHub's merge-box strings, transcribed, as pure functions of the server's copy keys                          |
| `web/src/lib/tabCard.ts`                  | the tab-hover card's pure model, cache-only — no fetch on hover                                               |
| `web/src/lib/tabIdentity.ts`              | a tab's identity snapshot: the adapters per source, and the newest-wins field merge                           |
| `web/src/lib/tabReorder.ts`               | tab drag-to-reorder geometry: drop target, drag threshold, edge autoscroll, and the scrolled-rect shift       |
| `web/src/lib/tabGroups.ts`                | the tab strip's stack grouping — a pure VIEW over `tabs[]`, never a second copy of its order                  |
| `web/src/lib/stackLayers.ts`              | pure helpers over a `PrStack`: a layer's ref/seeded identity, which layers are worth opening, the chip        |
| `web/src/lib/useCachedQuery.ts`           | reads react-query's cache WITHOUT observing it — the only safe cache-only read (see its header)               |
| `web/src/lib/threadPlacement.ts`          | thread-to-row placement by content, and the context-expansion splice                                          |
| `web/src/components/MergeBox.tsx`         | the Conversation pane's sticky merge-box footer                                                               |
| `web/src/components/PrTabs.tsx`           | the repo-level tab strip: roving tablist, activity dots, hover cards, and drag/keyboard reordering            |
| `web/src/components/TabCard.tsx`          | the PR tab's at-a-glance hover card                                                                           |
| `web/src/components/StackMap.tsx`         | the PR details popover's stack map: every layer, click to open                                                |
| `web/src/components/ScopeMenu.tsx`        | the shared repo/owner/global scope-chip menu (finder and dashboard)                                           |
| `web/src/components/PersonPicker.tsx`     | the reviewer/assignee popover's add-candidate picker                                                          |
| `web/src/components/SettingsStorage.tsx`  | Settings → Storage section                                                                                    |
| `web/src/components/HistoryIndicator.tsx` | the header's clone-history chip, and the one hook every view of a download's progress shares                  |
| `web/src/components/Spinner.tsx`          | shared `Spinner`/`LoadingLine`/`ButtonProgress` loading primitives                                            |
| `web/src/components/Avatar.tsx`           | the shared avatar-by-login component                                                                          |
| `packages/api-types`                      | shared wire types between `src/server.ts` and `web/src/` (types only, `import type` only)                     |
| `web/src/lib/browseColumns.ts`            | the dashboard table's one column list, the label chip width bounds, and the whole-chips-only fit              |
| `web/src/lib/useMediaQuery.ts`            | a CSS breakpoint read from JS, for the two decisions that must change MARKUP and not just styling             |

### AI features

A feature is one definition in `src/ai/features/` (what it is asked about, the
instructions, the tools and result types it has, its limits, which questions it
answers in short and how a reader gets more, what it asks when a limit stopped it), listed in `src/launch.ts`, and its own UI. The rest knows no feature: `providers/` and
`agents/` run one turn, `tools/` reads the repository at the conversation's
revisions, and `conversations.ts` owns turns, limits, Stop and what followers
get. A result that has to fit those saved before it is checked in the step that
saves it (`ToolAnswer.settle`), since a model can call its tools side by side. `saved.ts` keeps conversations on disk, and `openChanges.ts` tells which
pull requests are open here, which decides when the saved ones go.
`about.ts` is what people said of a change, and the stack it is in, read through
the server each time a model asks (`tools/about.ts`); `overview.ts` is what
`defineFeature` puts before the first prompt of every feature. A tool keeps
nothing between the parts of a long answer: each is read again, and refused when
the text has changed. A part is no longer than what the model is shown of one
answer (`AiProvider.answerBytes`): agents hide the rest of a longer one. Any text somebody wrote goes into a prompt or an answer
through `material.ts`, which says whose it is and lets it neither end its block
nor open one. `answerer.ts` is who answers: a provider with its model and effort,
one value in settings, in what starts a conversation and on every turn.

In the web app `queries/ai.ts` starts, follows, replies and stops, and
`components/ai/AiConversation.tsx` shows a conversation as text, whatever the
feature. It leaves out structured results (`defineResult`): a feature that has
them draws them itself from the same transcript (`useAiTurn`).
`features/ask.ts` and `AskPanel.tsx` are the first pair.

`features/walkthrough.ts` puts a change in an order to review it in. The model
names numbered pieces of the diff (`src/walkthrough/pieces.ts`); what is saved
are lines, and purr decides who has them (`claims.ts`, `layout.ts`): a line is
in the first stop that claims it, and what none has is shown as unplaced.

`src/changeConversations.ts` serves the AI routes of a change, whichever provider
has it, and `src/ai/installRoutes.ts` those that are about none.
`src/changeAbout.ts` reads for them what `about.ts` tells of a change.

Every AI route needs the page's secret (`X-Purr-Page`,
`web/src/lib/pageSecret.ts`). A preset in `agents/presets.ts` counts as limited
to purr's tools only once that was tried against the real agent, and its
`answerBytes` is what it was seen to show its model whole; try them all again
before a release.

`bun run test` runs the suite, including an end-to-end check of the reviewed-state
rule against a throwaway git repo.
