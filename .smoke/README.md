# .smoke — purr smoke & screenshot regression test harness

Zero-dependency visual regression and behavior driver for purr.

## Files

- `fakeGitHubFetch.ts`: In-process fake GitHub fetch answering GraphQL and REST calls for testing without external network access. Its PR search answers `repo:octo/smoke is:pr` queries and the default token's `@me` involvement queries (the Browse landing) with #42 plus a fixture's `extraPrs`; `perf:check`'s fixture asks only `repo:` queries.
- `run.sh`: Boots the purr server with a throwaway git repository and isolated state directory.
- `shots.mjs`: Driver for headless Chrome over raw Chrome DevTools Protocol (CDP), capturing PNG screenshots, behavior logs, and running ImageMagick `compare`.
- `imageRequests.mjs`: The content-image network test. Renders a review comment (an attachment, an external image, multi-candidate `<picture>`s, authored legacy proxy URLs), a changed Markdown file, a long Markdown file, a Markdown artifact and the review inbox's thread and reply preview, records every request the page makes over CDP, and fails on a legacy proxy request, a repository or profile route outside the pull request, an attachment loaded as written, an image that was neither minted, read through the PR's raw route with its incarnation, nor answered direct, or a held third-party image requested before its Load, more than once after it, or loading anywhere but its notice's place (the long file's is reached by scrolling its lazily mounted rows). Nothing leaves loopback. `--table` prints the observed requests per surface; `--remounts` counts the requests a remounted image makes. Run `bun run build:web` first. A fixture's `headFiles` (`{ path: text }`, read by `run.sh`) are added by the PR's head commit.
- `scenarios.mjs`: Declarative scenarios specifying steps (nav, key, type, click, hover, park, tabTo, focus, wait, settle, shot, assertOpen, assertClosed, assertActive, record, eval, fakeState, resetLog, assertLog). `fakeState` merges an object into the fake GitHub's per-run state (`.smoke/run/state.json`, read on every request), so a scenario can change what GitHub answers mid-run. Its `keychain: "refuse" | "allow"` instead creates or removes `.smoke/run/keychain-refused` (see below).

## Single-identity landing

`landing-single` opens Browse with one identity (the Open sessions band and the browse table, Waiting on you off, on, and off again). Capture it on a base and on a branch and compare: with one identity, lists and court add no pixel. Capture it twice on one build first; the two captures must match.

## Multi-identity fixtures

A fixture's `identities` become the stored identities gh holds tokens for (`signedIn: false`: none), `tabActing` the identity each restored tab remembers, and `restoredTabs` (PR numbers, default `[42]`) the restored tabs. A fixture's `appIdentity` (`{ userId, login }`, beside `identities`) is one more stored identity signed in through purr's app: `run.sh` stores it with `source: "app"` and writes `.smoke/run/app-identity.json`; `perf/serve.ts` then keeps its credential (`smoke_app_token_<login>`, an expiry far past any run) in an in-memory keychain, and the fake GitHub answers that token as the identity. While `.smoke/run/keychain-refused` exists (the fixture's `keychain: "refuse"`, or a `fakeState` step) the keychain refuses to read that credential, as a locked or denied system keychain does. Without `appIdentity` no keychain is passed and the server is built exactly as before, so `perf:check` is unaffected.

## Two-identity Browse landing

A fixture's `browse` (`{ [login]: number[] }`, PR numbers) makes the fake answer every `@me` search per viewer with that login's PRs (newest `updatedAt` first, from `extraPrs`; none for a login it does not name). Without `browse` the answer is the default one (#42 plus `extraPrs`), and a query without `@me` (`perf:check` asks only `repo:` queries) never reads it. Per login: `browseDelayMs: { login: ms }` delays the answer, `browseRefuse: { login: "rate-limited" | "budget" }` refuses (`budget` answers ok but reports so little budget left that purr's own reserve refuses the next search). `browsePageSize` caps a page (the rest follow by cursor). `pullRefs` (PR numbers) puts `refs/pull/N/head` on the remote so a row can be opened. `browseIdentities` (user ids) is the persisted Browse identity filter; `tabGroups` the session's custom tab groups.

The fake appends every per-viewer search as `search:<login>[ after=<cursor>]` and every routing read as `routing:<login>:<number>` to `.smoke/run/requests.log`. A scenario empties it with `["resetLog", "requests.log"]` and checks it with `["assertLog", "requests.log", [lines], { prefix?, unordered? }]`. The list is cached for a minute on the server, so a second search of one list needs a wait past that.

`identity-proof-*` are the browser proofs (no screenshots): `-routing` (a complete one-tag row opens with no routing read; two-tag, incomplete one-tag and Load-more rows are routed by involvement), `-refused` (hubot refused: octocat refreshes, hubot's last good rows stay), `-load` (Load reads one keychain credential, no reload; hubot-only sends one search, as hubot). `landing-identit*` and `sessions-menu-identities` are the design sheet.

## Offline, local changes and routed images

A fixture (or a `fakeState` step) with `offline: true` fails every GitHub request as fetch fails with no network; `dropMutations: true` fails each GraphQL mutation once handed over, so purr cannot tell whether GitHub got it (a replayed comment then may not have been posted). A fixture's `local` (`{ name, viewer, display: { owner, repo } }`) registers the test double's local change beside #42 (`perf/serve.ts` reads `.smoke/run/local.json`); its tab opens at `#pr=testlocal:local:<name>%231`. A scenario's `routes` (`{ urlPrefix: "hang" | "fail" | { svg } }`) answers those requests in Chrome: still loading, failed, or that SVG. `matchColorScheme: true` sets the system colour scheme to the theme's mode, which `<picture>` sources follow. `["assertOpen", selector, ms]` waits up to `ms`.

## Usage

```bash
# 1. Build the client bundle first:
bun run build:web

# 2. Capture baseline screenshots:
bun .smoke/shots.mjs capture --out .smoke-shots/before [--only <pattern>] [--matrix core|full]

# 3. Capture after changes:
bun .smoke/shots.mjs capture --out .smoke-shots/after [--only <pattern>] [--matrix core|full]

# 4. Compare before and after:
bun .smoke/shots.mjs compare .smoke-shots/before .smoke-shots/after [--out .smoke-shots/diff]

# Automated A/B comparison against a git ref (e.g. HEAD~1 or main):
bun .smoke/shots.mjs ab --base main
```

## Determinism & Acceptance Bar

- **Pixels:** Zero-pixel diff (`compare -metric AE -fuzz 0%` returns `0`). Pinned fonts, frozen `Date.now()`, fixed 1440x900 viewport, motion kill sheet, blocked external network assets.
- **Behavior:** Deep equality comparison on normalized `behavior.json` (surfaces list, activeElement, focusVisible, computed styles).
- **Selector Rule:** Scenarios may ONLY use `role`, `aria-*`, `data-*`, `id`, or tag name handles. Class selectors (`.class`) are rejected by the driver.
