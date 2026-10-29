# Purr Developer & AI Agent Guidelines

> **Performance is table stakes, not an afterthought.**
> In Purr, every feature and interaction must be designed from the start for instant, 60/120fps responsiveness on diffs containing hundreds of files and tens of thousands of lines.

---

## 1. What is Purr?

Purr is a lightning-fast GitHub pull request review tool designed for **commit-by-commit review** with blob-keyed reviewed state that survives across commits when a file is untouched.

- **Stack:**
  - **Backend:** Bun >= 1.4.3 running TypeScript directly (`src/server.ts`, `bin/purr.ts`). No transpilation step. Bun is also the package manager, script runner and test runner; nothing in the dev loop, the gates or the hooks needs Node.
  - **Frontend:** React 19 + Vite (`web/src/`). Fast, standalone Single Page Application served by the local backend.
  - **State & Queries:** Zustand (`web/src/store.ts`) for UI state, TanStack React Query (`web/src/queries.ts`) for server queries.
  - **Desktop:** Tauri v2 shell (`desktop/`, Rust) running the server as a Bun sidecar (`src/desktopMain.ts`), bundled by `scripts/build-desktop-sidecar.ts`.
  - **Git Cache:** Local bare clones cached in `$XDG_CACHE_HOME/purr/repos/` (`~/.cache/purr/repos/`).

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

---

## 3. Scroll Preservation & Viewport Invariants

Scroll position and line focus must hold steady at **0px visual drift** across context expansions (3 $\rightarrow$ 12 $\rightarrow$ Full), view switches (Split $\leftrightarrow$ Unified), wrap toggles, whitespace toggles, and sidebar/pane resizing.

See the authoritative spec for complete architectural details:
`docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`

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
the web suite (Vitest, under Bun). Use it while working too. Note that
`bun test` on its own is Bun's bare runner: it skips the suite's preload
(`test/helpers/noRealGh.ts`), so always go through `bun run test`.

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

# 5. Performance gate (headless Chrome; also runs on pre-push)
bun run perf:check

# 6. Server CPU budgets (test/*.perf.ts; also runs on pre-push)
bun run test:perf
```

- To automatically format: `bun run fmt`
- The performance budgets live in perf/budgets.json. A change that exceeds one fails the gate; fix the regression, never raise the budget to pass. `bun perf/perf.mjs check --base main` also compares against main. A check stops each scenario once its median against the budgets is decided (3 of 5 runs on one side), and records a pass per working-tree content (in the clone's git dir), so the pre-push run after a passing check returns at once; `--fresh` measures again. Runs on one machine take turns (a lock in the temp dir), since two side by side push each other past the frame budgets.
- If line numbers in `web/src/styleDiscipline.test.ts` shift due to legitimate DOM query changes, resync the allowlist using:
  ```bash
  python3 /tmp/resync_queries.py
  ```

### 4.3 Live Browser Verification

When touching diff layout or scroll reconciliation, verify in a real browser (or headless Chrome DevTools) using a massive PR (like #153):

- Click a line in Folder View $\rightarrow$ cycle context (3 $\rightarrow$ 12 $\rightarrow$ Full) $\rightarrow$ verify 0px drift.
- Fast scroll up and down $\rightarrow$ verify zero reversals, jitter, or pull-backs.
- Drag Split View divider $\rightarrow$ verify 60fps movement and double-click 50/50 reset.
- Press `w` (hide whitespace) and toggle wrap $\rightarrow$ verify 0px drift on visible lines.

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

The token from `gh auth token` (`ghTokenAsync` in `src/github.ts`) grants access to every repository the user can reach. Several security fixes have closed the same hole: the token attached to a request whose destination came from somewhere we do not control. Treat every new use of the token as security-sensitive.

### 6.1 Rules

- **Prefer `gh` itself.** Calls through the `gh` transport let `gh` pick the host and attach credentials. Read the token directly only when `gh` cannot make the request.
- **Fixed destination, checked before sending.** The token goes only to a destination fixed in code: `https`, an exact host (`githubHost()` or the API host derived from it) and, where it matters, port and path prefix. Compare parsed `URL` parts exactly. Never use substring, suffix or wildcard matches (`*.github.com`, `endsWith("github.com")`, `includes(...)`).
- **Untrusted URLs never carry the token.** A URL from PR content, comments, markdown, attachments, a manifest, a config file, an environment override, the client's request, or a response body is untrusted. Fetch it without the token, or refuse it. Unsigned data does not become trusted because it was downloaded from a trusted host.
- **Redirects:** use `redirect: "manual"`. Re-check each hop, and send the token only on the first hop to the fixed destination (see `walkAssetRedirects` in `src/server.ts`). Never let `fetch` follow redirects automatically with an `Authorization` header set.
- **Overrides are not trust.** Test or debug overrides of a token-bearing endpoint must not exist in release builds, or must be limited to loopback.
- **The token never leaves the server.** It does not go to the web client, logs, errors, URLs or query strings, or into subprocess arguments.

### 6.2 Red Flags

- `Authorization` or `token` set in a `fetch` whose URL is a variable that is not checked in the same function.
- A host allowlist with a wildcard, suffix or substring match.
- `redirect: "follow"` (the default) on a request that carries the token.
- A new caller of `ghTokenAsync`. Explain in the PR where its URL comes from.

### 6.3 Past Incidents

- The asset proxy attached the token to any `*.github.com` URL the page asked for, which made it an authenticated GitHub API reader for any script running in purr's page. It also followed redirects without re-checking them.
- The desktop updater (`desktop/src/update.rs`) sent `Authorization` to whatever download URL the unsigned `latest.json` manifest named. A swapped manifest could have collected every user's token.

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
