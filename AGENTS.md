# Purr Developer & AI Agent Guidelines

> **Performance is table stakes, not an afterthought.**
> In Purr, every feature and interaction must be designed from the start for instant, 60/120fps responsiveness on diffs containing hundreds of files and tens of thousands of lines.

---

## 1. What is Purr?

Purr is a lightning-fast GitHub pull request review tool designed for **commit-by-commit review** with blob-keyed reviewed state that survives across commits when a file is untouched.

- **Stack:**
  - **Backend:** Bun >= 1.4.3 running TypeScript directly (`src/server.ts`, `bin/purr.ts`). No transpilation step. Bun is also the package manager, script runner and test runner; nothing in the dev loop, the gates or the hooks needs Node.
  - **Server Layers:** Two. The top layer (`src/server.ts`, `src/installRoutes.ts`) holds what the install has once: the HTTP server, the routes that span hosts, the local changes, storage. Below it, one engine per host (`createEngine`, `src/engine.ts`) holds that host's client, account, sessions, poller and outbox. `src/launch.ts` makes the engines' options.
    - **An engine never reads another**, and knows of nothing above it. The top layer asks an engine only through `Engine` (`HostAnswers` for the install's routes) and gives it a request by the host the change names: never by order, by default or by which one is active. A route only one host serves names it (`/api/hosts/<host>/…`), and a list covers them all (`/api/lists/…`). An install route that needs a host and is given none (`POST /api/pr/open` with PR text that is no URL) asks the only engine; with several it answers 400. A path no longer served is in `src/retiredRoutes.ts` and answers 409 `client-outdated`.
    - **Where new code belongs:** what one host answers goes in the engine or below it; what joins several hosts' answers, or needs no host, goes in the top layer, where one host's failure costs the others nothing (`askEach`). `test/engineBoundary.test.ts` checks the imports.
  - **Frontend:** React 19 + Vite (`web/src/`), styled with zero-runtime Panda CSS 2.5 (`panda.config.ts`, `@pandacss/vite`) and sealed `@/ui` primitives (`web/src/ui/index.ts`). Fast, standalone Single Page Application served by the local backend.
  - **State & Queries:** Zustand (`web/src/store.ts`) for UI state, TanStack React Query (`web/src/queries.ts`) for server queries.
  - **Desktop:** Tauri v2 shell (`desktop/`, Rust) running the server as a Bun sidecar (`src/desktopMain.ts`), bundled by `scripts/build-desktop-sidecar.ts`.
  - **Git Cache:** Local bare clones cached in `$XDG_CACHE_HOME/purr/repos/` (`~/.cache/purr/repos/`), or in `_clones/` beside it where one clone could end up inside another (`src/cloneLayout.ts`).

---

## 2. The Performance-First Architecture

Purr routinely handles PRs with 200+ files and 30,000+ lines (e.g. PR #153). Code that is "fast enough" on a 50-line diff will freeze the browser on a real-world PR.

### 2.1 Never Commit React State During Continuous Gestures

- **The Rule:** Dragging (sidebar resizing, pane resizing, split view dividers) and scrolling must **never** invoke `setState` on `pointermove` or per frame.
- **The Pattern:**
  - Update DOM elements imperatively or set CSS custom variables (e.g., `--sidebar-width`, `--left-panel-width`) on `requestAnimationFrame`.
  - Commit final values to React state **only once** on `pointerup`.
  - Reference: `web/src/lib/usePaneResize.ts`, `DiffPane.tsx` (`SplitResizeHandle`, `paintSplitRatio`).

### 2.2 Zero Forced Synchronous Layout Reads (No Layout Thrashing)

- **The Rule:** Never call layout-triggering properties (`getBoundingClientRect()`, `offsetWidth`, `scrollHeight`, `offsetHeight`) inside `pointermove` event handlers, hot loops, or unmemoized render passes.
- **The Pattern:**
  - Measure parent bounding rects **once** on `pointerdown` at gesture start.
  - For observing size changes, use coalesced `ResizeObserver` callbacks rather than manual polling or `MutationObserver` trees.

### 2.3 Sub-Linear Algorithms for Large Documents

- **The Rule:** When searching for rows, lines, or anchors in large tables (3,000–30,000 rows), never perform $O(N)$ linear scans with DOM queries.
- **The Pattern:**
  - Use **binary search** ($O(\log N)$) across table rows to identify visible viewport boundaries (see `captureContextAnchors` in `web/src/lib/panels.ts`, which reduced ~3,000 layout reads to ~40).

### 2.4 Multi-Tier Virtualization

- **Windowed Chunks (`WINDOWED_RENDER_LINES = 800`):** Diffs over 800 lines render in `RowChunk` blocks mounted via `IntersectionObserver` with 2,000px overscan (`web/src/lib/largeDiff.ts`).
- **Plain Rendering (`PLAIN_RENDER_LINES = 5000`):** Small and medium diffs render plain tables for maximal native browser scroll speed.
- **Exact Geometry in Virtualizers:** Virtualizer row estimations must match actual CSS line-heights exactly (`ROW_HEIGHT = 20px` in `sectionVirtualizer.ts`). Systematic estimation discrepancies cause compound scroll drift across thousands of rows.

### 2.5 Tree Isolation & CSS Containment

- Use CSS `contain: layout paint` on independent diff sections (`.file-section`) so DOM operations inside one section do not trigger global relayout across the entire document.
- Memoize heavy row blocks (`FileDiffBody`, `SplitRows`, `UnifiedRows`, `SectionHeader`).
- Cache file list lookups with `WeakMap` or precomputed index maps (`web/src/lib/files.ts`) to avoid $O(\text{sections} \times \text{files})$ scans on every render pass.

### 2.6 Cache Discipline: Derived Data and Account Scope

Derived data kept across requests goes through `createCache` (`src/cache.ts`). Viewer-relative data uses `{ on: "generation" }`: the account resets it, and it never stores an answer from an older account generation. PR and repo content, which does not depend on who is looking, uses `{ on: "shared" }`: it survives account changes, and `get` never stores a loaded answer whose load crossed a generation change. `put` stores unconditionally, so a caller puts only data that settled in the current generation. A shared cache whose loader fetches through another identity's account passes that account to `get` (`{ account }`); the publication gate uses it. Controllers holding viewer state register with `registerAccountScoped`.

### 2.7 Client Cache Discipline: Canonical Query Definitions

Every web query is defined once with `defineQuery()` in `web/src/queries/` (its class, account and policy); views read through those definitions and writes are `useMutation`. Code outside React uses the app's `queryClient` and its standard methods (reads, `invalidateQueries`, `resetQueries`, `removeQueries`, `cancelQueries`); components use `useQueryClient()`. Ad-hoc query option literals outside `web/src/queries/**`, `useCachedQuery` and `setOptions` are prohibited and enforced by lint (`purr/query-definitions`, `no-restricted-imports`, `no-restricted-properties`, `@tanstack/query/*`). Prefer the library's own features over custom cache code (§7).

### 2.8 UI & Styling Discipline: `@/ui` Primitives and Panda CSS

- **Check `@/ui` first (`web/src/ui/index.ts`, visual matrix at `/#__ui-gallery`):** Import layout patterns (`Stack`, `HStack`, `VStack`, `Box`, `Flex`, `Grid`, `Wrap`, …) and sealed primitives (`Button`, `IconButton`, `Badge`, `Chip`, `Pill`, `Segmented`, `Toggle`, `TextInput`, `ListRow`, `EmptyState`, `Notice`, `Menu*`, `Popover*`, `Sheet*`, `Surface`, `Text`, `Kbd`, `Tooltip`, `PictureButton`, `PictureText`) from `@/ui`. Never hand-roll ad-hoc buttons, pills, segmented switches, or modals when a `@/ui` primitive fits; extend `@/ui` variants when needed, and follow `DESIGN.md`.
- **Colocated Panda styles, zero `*.module.css`:** Style component-specific chrome with `css`, `cva`, and `sva` from `"styled-system/css"` using tokens from `panda.config.ts` (backed by `web/src/styles/tokens.css` & `families.css`; run `bun run codegen` after editing `panda.config.ts`). If a scale value is genuinely reused, register a token in `panda.config.ts` rather than adding `@pandacss/prefer-token` suppressions or `calc()` workarounds.
- **Variants, never `cx(base, override)` or cross-file `cva`:** All Panda `css()`/`cva()` utilities share `@layer utilities` specificity `(0,1,0)`, so `cx(baseClass, overrideClass)` does **not** let the caller override the base—whichever rule sorts later in CSS wins. Express visual variations as `cva`/`sva` variants inside the owning module. Keep `cva`/`sva` module-local (`Scratch.test.tsx` & `styleDiscipline.test.ts`); shared multi-file recipes belong in `panda.config.ts` (`defineRecipe`) or share a plain `SystemStyleObject` base.
- **Virtualized diff canvas boundary & semantic DOM queries:** Keep high-volume diff row/cell styles (`<tr>`/`<td>` across 30k-line diffs) in `web/src/styles/diff-canvas.css`, GFM prose in `prose.css`, and syntax roles in `syntax.css` (`@layer reset, base, tokens, recipes, utilities;` in `panda.css`). Never query DOM elements by CSS class in JS or tests—use `role`, `aria-*`, or `data-*` attributes.
- **Rebasing older WIP branches:** Delete any `*.module.css` files and legacy global classes (`.btn*`, `.chip*`, `.empty`, …), compose `@/ui` primitives + module-local `css`/`cva`/`sva`, and update `.class` test/DOM selectors to `role` / `aria-*` / `data-*`.

### 2.9 Feature Discovery & Shortcut Discipline

- **One shortcut & command registry (`SHORTCUTS` + `commandPalette.ts`):** Every keyboard shortcut lives in `SHORTCUTS` (`web/src/lib/shortcuts.ts`, enforced by `purr/shortcut-discipline`) and **must** be classified in `COMMAND_HANDLERS` or `NON_PALETTE_SHORTCUTS` (`web/src/lib/commandPalette.ts`, enforced at load/test time by `verifyCommandRegistry()`), while non-shortcut workspace actions live in `STANDALONE_COMMANDS` (`web/src/lib/commandPalette.ts`); together they populate the `⌘K >` / `⇧⌘P` Command Palette. Share action functions (e.g. `runLineComment`, `runLineNote`, `runFindOpen`, `toggleHideReviewed`) and `buildShortcutGateSnapshot` (`web/src/store.ts`) across keyboard dispatch, UI controls, and the Command Palette rather than duplicating logic (§5).
- **Context Keybar (`KEYBAR_ENTRIES`):** Primary per-surface hints in the bottom `Keybar` derive from `KEYBAR_ENTRIES` (`web/src/lib/shortcuts.ts`), capped at `<= 6` items per context by `verifyKeybarEntries()`.
- **Discovery & persistence (`discovery.ts`):** User-facing workflow concepts and release highlights live in `GUIDE_CARDS`, `DISCOVERY_HINTS`, and `RELEASES` (`web/src/lib/discovery.ts`), governed by `showDiscoveryHints` / `showKeybar` in `SettingsModal`, persisted solely via `GlobalUiState` (`web/src/lib/uiState.ts` — direct `localStorage` is banned by `purr/shortcut-discipline`), and integration-tested against real actions in `Help.test.tsx`.

---

## 3. Scroll Preservation & Viewport Invariants

Scroll position and line focus must hold steady at **0px visual drift** across context expansions (3 $\rightarrow$ 12 $\rightarrow$ Full), view switches (Split $\leftrightarrow$ Unified), wrap toggles, whitespace toggles, and sidebar/pane resizing.

### 3.1 The 7 Core Invariants

1. **Intent-Gated Corrections:** Programmatic scroll corrections (`alignTargetInView`) must **only** run inside an explicit session (`correctionRef`) opened by an intent (context cycle, whitespace toggle, view switch, pane resize). Normal scrolling mounts/unmounts virtualized sections; height changes alone must **never** initiate a scroll correction.
2. **User Gestures Always Win:** Direct user scroll gestures (`wheel`, `touchstart`, `pointerdown`) immediately cancel any in-flight correction session.
3. **Section-Scoped Line Focus Lookups:** Line keys (`"LEFT:line"`, `"RIGHT:line"`) repeat in every file in Folder View. Any query for a focused line **must** be scoped to `[data-section-path="..."]`. Never fall back to unscoped container queries.
4. **Anchors Predate Geometry Changes:** Anchors must be captured _before_ layout commits. Clicking a gutter number sets `focusLine` without scrolling; `DiffPane` must refresh its anchor immediately on focus change so subsequent context/layout cycles hold the clicked line.
5. **Self-Sufficient Imperative Writes:** Never assume React will re-render after an imperative style write if the state value didn't change (e.g. clicking or double-clicking a split divider). Always restore canonical DOM styles synchronously.
6. **Fully-Visible-First Anchor Precedence:** When capturing visible anchors at the top of the viewport, fully visible rows must precede straddling rows from preceding files.
7. **Complete Display Preference Pipeline:** `context`, `view`, `wrap`, and `hideWhitespace` must all participate in `contentKey`, pre-commit anchor capture, and scroll-restore bypass guards.

---

## 4. Verification, Testing & Quality Gates

### 4.1 Mutation-Verify Every Bug Fix

When fixing a bug:

1. Write the regression test first (or alongside the fix).
2. **Mutate/revert the fix locally** and run the test. Ensure the test **fails** with the expected error.
3. Re-apply the fix and verify the test passes.
   _If a test passes both before and after a change, it is vacuous._

### 4.2 Standard Quality Gates

`bun run test` runs the server suite on Bun (`bun test`, in parallel), then
the web suite (Vitest, under Bun). Use it while working too. A fresh clone needs
`bun run build:grammars` once (or `PURR_GRAMMARS_DIR` set to an existing
grammars build) before running `bun run test`. Note that `bun test` on its own
is Bun's bare runner: it skips the suite's preload
(`test/helpers/noRealGitHub.ts`), so always go through `bun run test`.

Targeted and mode runs:

- `bun run test -- <files...>` runs only those server test files (and skips the web suite).
- `bun run test -- --server` runs only the server suite; `--server --shard=i/n` runs one of n Bun shards (CI splits the server suite this way).
- `bun run test -- --web` runs only the web suite; `--web --shard=i/n` runs one of n Vitest shards (CI splits the web suite this way).
- `bun run test:live` runs live tests under `test/live/` with `test/helpers/liveGitHub.ts`.

Before committing or creating a PR, run the required project checks:

```bash
# 1. Full test suite (server, then web)
bun run test

# 2. Type checking (server, Web, and Desktop)
bun run typecheck

# 3. Linter (type-aware oxlint)
bun run lint

# 4. Formatter check
bun run fmt:check
```

Performance is measured in CI, not locally (below).

- To automatically format: `bun run fmt`
- GitHub Actions are referenced by major version only (`actions/checkout@v7`; the lockfile's own verify action, which has no major tag, is the one exact tag) and locked to commits in `.github/workflows/actions.lock`, which satisfies the repository's "require full-length commit SHA" policy. After changing any `uses:`, run `gh actions-lock --no-narrow` (the `github/gh-actions-lock` extension; without `--no-narrow` it rewrites `@v7` to `@v7.x.y`) and commit the lockfile; never edit it by hand. CI's `actions lockfile` job (part of the required `ci` check) runs `--verify` on every pull request. Same-repo actions use `$/…`, not `./…`, so the lockfile covers what they call. See `docs/development.md`.
- **Performance gate:** the `perf` status on a pull request comes from the Perf workflow (`.github/workflows/perf.yml`), which measures the budgets in `perf/budgets.json` and `test/*.perf.ts` on parallel runners. A change that exceeds one fails; fix the regression, never raise the budget to pass.
  - Add the `perf` label when a pull request is ready to be measured. In a stack, label only the top, once the whole stack is open: it is measured against `main`, and its pass covers the layers below for as long as it is open above them. With the label on, every push measures again.
  - `perf` is pending until a measurement decides, and a failure stays until a newer one, or one of a layer above, passes; both block the merge. A pull request passes at once if its whole diff against `main` changes nothing measured (`isMeasured` in `scripts/perfGate.ts`). A layer whose own diff shows a measured file among its first 100 is measured without asking that, even if it only undoes the layer below.
  - Click the `perf` status for the results: it opens the Perf run that decided, whose page (when signed in) and `perf verdict` log have a table of every browser metric, or the pull request it waits for.
  - To merge only the lower part of a stack, measure its highest layer by hand: `gh workflow run perf.yml --ref <branch>`. A branch from before the gate must be rebased on `main` first, since the workflow runs from the branch.
  - `scripts/perfGate.ts` works all statuses out again on every event and about once an hour. That usually takes a minute, and longer if GitHub is slow or fails. Do not merge lower layers right after closing the top of their stack: their pass may not have been taken back yet. `gh workflow run perf-gate.yml` updates them by hand.
  - Runners differ in speed, so a _timing_ (milliseconds, and counts of long frames) over its budget is measured again beside the commit the branch left `main` at, on the same runner, ten runs a side. It fails if it is over the budget again, more than 5% slower than the base, and worse in at least 85% of the pairs (`isRegression` in `perf/perf.mjs`). So a slowdown can pass when it is under 5%, or when the timing varies so much that the two sides overlap: one of about 20% did in calibration. Every other metric (drift, counts, memory) must hold its budget outright. Of the server's tests only the highlight pool's time is compared this way.
  - `bun run perf:check` and `bun run test:perf` are for debugging a failure: `bun perf/perf.mjs run --only <scenario>`, `--heap <scenario>`, `check --base main`. Runs on one machine take turns (a lock in the temp dir), since two side by side push each other past the frame budgets.
  - A new scenario goes in a shard of `perf/shards.mjs`.

### 4.3 Live Browser Verification

When touching diff layout or scroll reconciliation, verify in a real browser (or headless Chrome DevTools) using a massive PR (like #153):

- Click a line in Folder View $\rightarrow$ cycle context (3 $\rightarrow$ 12 $\rightarrow$ Full) $\rightarrow$ verify 0px drift.
- Fast scroll up and down $\rightarrow$ verify zero reversals, jitter, or pull-backs.
- Drag Split View divider $\rightarrow$ verify 60fps movement and double-click 50/50 reset.
- Toggle hide whitespace and wrap $\rightarrow$ verify 0px drift on visible lines.

---

## 5. One Source of Truth: No Duplicated Logic

Logic that decides something exists in **exactly one place**. Duplicated logic is not a style problem: two copies of a decision drift apart, and the drift is a correctness bug that neither copy's tests can see, because each side is tested against its own understanding. This is the most common source of cross-cutting defects in Purr.

### 5.1 Where Logic Lives

- **Server only:** anything that needs GitHub, git, session or poller state, or that decides _which data is correct_ — selection rules, freshness and cache fingerprints, identity, validation of what GitHub returned. The server sends the client **answers**, not raw material from which to re-derive them.
- **Client only:** presentation — layout, placement against rendered rows, labels, interaction state.
- **Shared package (`packages/*`):** only logic both sides genuinely need at runtime — the wire contract and its schemas (`@purr/api-types`), a parser the client needs to avoid a round trip made purely for CPU (`@purr/scope`). Import it from both sides; **never** copy it into `src/` and `web/src/`.

When the client only needs to **compare** things the server identifies, the server emits an **opaque key** and the client compares with `===`. It never reconstructs the key from parts.

### 5.2 Red Flags

Any of these means a decision has two homes. Move it to one before continuing:

- The same helper, constant, or algorithm defined in both `src/` and `web/src/`.
- The client recomputing a fingerprint, key, rollup choice, or selection that the server also computes.
- A comment such as "must match the server", "keep in sync with", or "same rule as …".
- Fixing the same bug in two places. A bug fixed twice is a design defect, not two bugs.

### 5.3 Why This Is a Hard Rule

Each of these shipped because two sides computed the same thing separately:

- Scope revisions resolved independently on server and client (`<oid>^` vs a resolved oid), which rejected marks and dropped live move updates for commit scopes. Fixed by one resolver on the server and one parser in `@purr/scope`.
- CI annotations fingerprinted separately on server and client against a rollup that, after a push, belonged to a different head. The same bug had to be fixed on both sides.
- Checks matched by bare name on the client while the server kept suites apart, so one workflow's pass hid another workflow's failure.

The exception is **syntax, not identity**: a symbolic revision such as `<oid>^` passed straight to local git as an argument is fine; the same string compared or transmitted as an identity is not (see `@purr/scope`).

---

## 6. The GitHub Token Goes Only Where We Chose to Send It

One server-owned module (`account`, in `src/account/account.ts`) is the only place that holds credentials, host profiles, and user identity. Every authenticated operation takes an immutable lease from `account.lease()`. Treat every use of the token as security-sensitive.

### 6.1 Rules

- **Every authenticated operation takes a lease.** The transport (`fetchGitHubTransport`), the change-scoped asset redemption route (`GET /api/pr/<locator>/asset/<token>`), and git operations take a lease snapshot (`Lease`), never a raw or mutable token.
- **The token is read only through `lease.authorize(url)`.** Code outside `lease.authorize` never reads or formats the token. `lease.authorize(url)` returns the token only when the parsed URL has no userinfo and its protocol, host, and port match one of the lease's host profile entries exactly (authorization is host-level; endpoint and path confinement is enforced by the transport's `validatePathAndBuildUrl`).
- **The host profile is the only place token-bearing URLs are defined.** A token is sent only to its own host's profile (`rest`, `graphql`, `uploads`, `web`). Compare parsed `URL` components exactly; never use substring, suffix, or wildcard matches (`*.github.com`, `endsWith("github.com")`, `includes(...)`).
- **Fixed no-token destinations.** The only fixed destinations purr deliberately calls without a token are the keyless endpoints `github.com/login/device/code` and `github.com/login/oauth/access_token`.
- **Git credential handling.** A git child process receives the token only via `PURR_GIT_TOKEN` in that child process's environment for Purr's inline credential helper, after its effective remote URL has passed `lease.authorize`. Every other git authentication input is explicitly reset (`credential.https://<host>.helper=`, `http.extraHeader`, URL-scoped `http.<url>.extraHeader`, userinfo in URLs refused). The token is never passed in `argv` or written to global or repository git configuration.
- **Untrusted URLs never carry the token.** URLs from PR content, markdown, comments, attachments, config files, manifests, environment overrides, client requests, or responses are untrusted. Fetch them without credentials or refuse them. Unsigned data does not become trusted because it was downloaded from a trusted host.
- **Redirects:** Use `redirect: "manual"`. Re-check each hop; send the token only on the first hop to the fixed destination (see `walkAssetRedirects` in `src/engine.ts`). Never allow `fetch` to follow redirects automatically with credentials.
- **Overrides are not trust.** Test or debug overrides of a token-bearing endpoint must not exist in release builds, or must be limited to loopback.
- **Generations and currency:** Before dispatching an HTTP request, the transport verifies the lease is current (`isCurrent(lease)`). A stale lease never dispatches and rejects with `AccountChangedError`. A lease names its account (`accountKey`); it is current only for the account that issued it. No response, 401 status, or rate-limit header from an older generation ever writes to a cache, updates the budget, or invalidates the current account. Writes are never retried across generations. Web mutations must carry the opaque `X-Purr-Account` revision, which the server enforces. Every PR request names the tab's identity (`X-Purr-Identity`); the server refuses a request that names another identity than the PR's binding.
- **No credentials in the desktop updater:** `desktop/src/update.rs` fetches `latest.json` and signed update archives from `https://releases.purr-labs.com` without any GitHub or R2 credentials, confining download URLs to that host and verifying minisign signatures against `desktop/tauri.conf.json`.
- **The token never leaves the server.** The token is never transmitted to the browser, logs, error messages, query strings, URLs, or into subprocess arguments.

### 6.2 Red Flags

- Setting an `Authorization` header outside the transport or the change-scoped asset route.
- Reading or resolving a token outside `account`.
- A host allowlist with a wildcard, suffix, or substring match.
- `redirect: "follow"` (the default) on a request carrying credentials.
- Retrying an operation across an account change or lease generation mismatch.
- Passing a token in subprocess arguments or URL query parameters.

### 6.3 Past Incidents

- The asset proxy attached the token to any `*.github.com` URL requested by the page, which made it an authenticated GitHub API reader for scripts running in Purr's page. It also followed redirects without re-checking destination hosts. The global proxy is retired (`/api/asset-proxy` answers 410); images are minted per change (`…/asset-urls`) and redeemed under it.
- The desktop updater (`desktop/src/update.rs`) sent an `Authorization` header to whatever download URL the unsigned `latest.json` manifest specified. A compromised manifest could have exfiltrated credentials.

---

## 7. Idiomatic, Standard Code

Purr is an ordinary React + TanStack Query web app on a Bun/TypeScript server. It does not need its own frameworks. Code should look familiar to anyone who knows these tools: use each library the way its documentation shows, and reach for a custom mechanism only when the standard one has been tried and shown not to fit.

### 7.1 Rules

- **The library's own feature first.** Before writing infrastructure, find the standard feature that does the job and use it as documented. For server state on the client that means TanStack Query: `queryOptions` factories, query keys that carry what the data depends on (PR, snapshot, account), `staleTime`/`gcTime`, `retry`/`retryDelay`, `refetchInterval`, `invalidateQueries`/`resetQueries`/`removeQueries`, and `useMutation` with `onMutate`/`cancelQueries`/rollback for optimistic writes.
- **No parallel machinery.** Do not build a second scheduler, cache, store or event layer beside the one the library already has. Two mechanisms owning the same decision drift apart (see §5).
- **A custom mechanism needs a written reason.** When the standard feature truly does not fit, say in the PR which feature was tried, what it could not do, and why the custom code is the smallest fix. Keep it small and in one place.
- **Common dependencies are welcome, with the owner's agreement.** A well-known, maintained library that does what is needed is better than hand-written code. Propose it with its purpose, size and maintenance status, and add it only after the project owner agrees.
- **Fix the cause, not the edge case.** When a review finds an edge case, first ask whether the standard approach would not have had it. Prefer moving to the standard approach over adding a guard.

### 7.2 Red Flags

- A new module that wraps, patches or monkey-patches a library's internals (`QueryCache.notify`, `client.clear`, …).
- Hand-rolled retry/backoff, timers or polling where the library offers `retry`, `retryDelay` or `refetchInterval`.
- Reading or writing the query cache directly in components instead of through queries and mutations.
- A reviewer or newcomer needing a design document to follow ordinary data loading.

---

## 8. Desktop Builds & Releasing

Full setup and release instructions live in `docs/releasing.md` (and the `release` skill in `.claude/skills/release/SKILL.md`).

- **Unsigned local dev/prod builds:**
  - `bun run dev:desktop` — debug Tauri shell + local sidecar (`desktop/`).
  - `bun run build:desktop` — quick native bundle on the current OS (no updater signing key needed).
  - `TAURI_CONFIG='{"bundle":{"externalBin":null,"resources":null}}' cargo test --manifest-path desktop/Cargo.toml` — runs the Rust desktop unit tests without building the sidecar first.
- **Releases are cut by merging the release-please pull request** (`.github/workflows/release-please.yml`): it bumps `package.json`, `desktop/Cargo.toml` and `desktop/Cargo.lock` and writes `CHANGELOG.md` from conventional commit titles; merging it tags `vX.Y.Z` and creates a draft release, and the workflow builds (`release.yml`), publishes to R2 and publishes the draft. Never bump the version by hand.
- **One publisher:** only the "Release app" workflow publishes, on `main` or on a release line `release/vX.Y` (hotfixes made by the "Backport hotfix" workflow, `scripts/hotfix.ts`; `scripts/releaseWorkflow.ts` refuses to run anywhere else); a failed release is finished by **Re-run failed jobs** or **Run workflow**. It publishes only the unfinished draft whose merged release pull request, merge commit and `vX.Y.Z` tag agree (`scripts/releaseGitHub.ts`), carries that release's id and re-reads it before every change, never replaces or deletes an attached file (half an archive/`.sig` pair stops it; the owner removes the named assets by hand), verifies updater signatures as the installed app does against the key pinned at the previous release's commit, and writes `latest.json` (the one pointer; installers and the site read it) last as a compare-and-swap. The production updater key lives only in the `release` environment; manual `release.yml` runs sign with a throwaway key.
- **Local test builds (`scripts/release.ts`, staging into `dist/release/`):**
  - `package.json` and `desktop/Cargo.toml` `version` stay identical (enforced by `test/constantsParity.test.ts` and `scripts/package-desktop-release.ts`).
  - `bun run release:macos`, `bun run release:linux-docker` (or `bun scripts/release.ts build-linux` on Ubuntu 22.04), and `gh workflow run release.yml -f windows=true` then `bun run release:pull-ci`.

## 9. Graft's Generated Files

When the `graft` CLI is installed, it writes its own wiring at session start: the section between the `graft:start` and `graft:end` markers below, `.claude/helpers/graft-*.cjs`, `.claude/skills/graft/` and its entries in `.claude/settings.json`. These files are committed byte for byte as graft writes them and are excluded from `oxfmt`, so with the committed graft version the session-start refresh changes nothing.

- Never hand-edit or reformat them; graft overwrites the changes in the next session.
- If they show up as modified and the session-start message says `graft refreshed this repo's agent wiring (written by A, now B)` with B newer than A, a newer graft wrote them: commit them in a commit of their own, `chore(agents): refresh graft wiring`, not mixed into other changes.
- If B is older than A, the local graft is out of date: restore the files (`git restore`) and tell the user to upgrade graft. Don't commit an older graft's output.

<!-- prettier-ignore-start -->
<!-- graft:start -->
## Graft — repo context graph

This repo is indexed in `graft/`: small linked markdown nodes that explain each
system and carry exact file:line spans, kept in sync with the code through git.

For ANY task here — understanding how something works, finding where code lives,
or scoping a change — get context from the graph before grepping or opening
source files. Re-ask freely (it's cheap) and reuse literal identifiers you
already have (symbol, error string, file name) as the query. New to this repo?
Run `graft map` first — a token-budgeted orientation (dir clusters, hubs,
hotspots), no LLM, no key.

- Run `graft ask "<your question>" --source` → ranked nodes with the relevant
  code spans inlined (each hit's ≤8-line crux by default; `--full` for whole
  definitions when the crux isn't enough). Match the tool to the task shape:
  for understanding or editing, the top node IS the answer — cite its
  `covers:` file:line spans and edit straight from `--source`. For
  exhaustive tasks ("every occurrence / every caller of this pattern"), ranked
  results are top-N, not complete — run `graft grep "<literal>"` instead
  (exhaustive over indexed files, grouped by enclosing symbol), falling back
  to raw `grep -rn` only for unindexed files.
- `graft skeleton <file>` → every definition's signature + span, ~10× cheaper
  than reading the file; use it to skim an API surface.
- `graft callers <symbol>` gives precomputed, exact edges — who calls this.
  Add `--direction out` for what it calls, or `--depth N` to walk
  transitively for the full blast radius. For structural questions, skip
  ranking and use this directly.
- Or browse: `graft/INDEX.md` lists every node; follow the links.
- Monorepos and folders of multiple repos rank fairly across sub-projects —
  hits carry `[scope/]` labels naming which one they're from. Narrow with
  `graft ask "<task>" --in <scope>/` once you know where you're working.

If a returned span is truncated ("+N more lines"), open the file at that exact
range before finalizing. Only open source files when a node genuinely lacks a
needed detail, and then at the exact file:line the node points to — never
re-read whole files.

After big code changes, refresh the graph with `graft build` (deterministic,
no API key, $0).
<!-- graft:end -->
<!-- prettier-ignore-end -->
