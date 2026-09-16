# Purr Developer & AI Agent Guidelines

> **Performance is table stakes, not an afterthought.**
> In Purr, every feature and interaction must be designed from the start for instant, 60/120fps responsiveness on diffs containing hundreds of files and tens of thousands of lines.

---

## 1. What is Purr?

Purr is a lightning-fast GitHub pull request review tool designed for **commit-by-commit review** with blob-keyed reviewed state that survives across commits when a file is untouched.

- **Stack:**
  - **Backend:** Node.js >= 22.18 running TypeScript directly via Node type stripping (`src/server.ts`, `bin/purr.ts`). No transpilation step.
  - **Frontend:** React 19 + Vite (`web/src/`). Fast, standalone Single Page Application served by the local backend.
  - **State & Queries:** Zustand (`web/src/store.ts`) for UI state, TanStack React Query (`web/src/queries.ts`) for server queries.
  - **Desktop:** Deno desktop application (`desktop/main.ts`).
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

Before committing or creating a PR, run the required project checks:

```bash
# 1. Full test suite (both web and server tests)
pnpm test

# 2. Type checking (Node, Web, and Desktop)
pnpm run typecheck

# 3. Linter (type-aware oxlint)
pnpm run lint

# 4. Formatter check
pnpm run fmt:check
```

- To automatically format: `pnpm run fmt`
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
