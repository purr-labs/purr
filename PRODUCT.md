# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

The UI is one React app served by purr's local Bun server. It ships three ways: in a browser (`purr`), inside a Tauri v2 desktop shell using the system webview (macOS Apple silicon, Linux x64, Windows x64), and beside a terminal UI (`purr tui`). The desktop shell wraps the same web UI. It is not a separate native design language, but it carries a native-feel commitment (see Brand Commitments).

## Users

Two audiences carry equal weight:

- **Reviewers.** Engineers who review GitHub PRs, often large and multi-commit. They walk a PR commit by commit, mark files, lines or hunks as reviewed, leave comments in a GitHub pending review and submit it. They need to trust that "reviewed" still means what it meant after later pushes.
- **Authors.** Engineers responding to review feedback. They work through the Review inbox (unresolved threads as a queue), reply, resolve, check CI and reviewer status, and merge from the Conversation pane.

Both work against real GitHub repositories, authenticated through `gh` or purr's own sign-in, from the browser, the desktop app or the terminal.

## Product Purpose

purr is a code review UI for GitHub PRs built around **commit-by-commit review** with **blob-keyed reviewed state**. A file counts as reviewed when you approved the exact blob it has at PR head. A later commit that rewrites the file makes it unreviewed again, untouched files stay reviewed, and renames carry no cost. `purr sync` pushes the verdict onto GitHub's native Viewed checkboxes.

Success: a reviewer can get through a large PR without re-reading work they already did, and nothing gets marked reviewed when it shouldn't be. An author can clear feedback and merge without going to github.com. All of it at instant, 60/120fps speed on diffs with hundreds of files and tens of thousands of lines.

## Positioning

Two claims carry equal weight:

1. **The mechanism:** reviewed state keyed by blob, with a commit dimension. GitHub's `markFileAsViewed` can't express this, because it has no commit dimension and only clears on a new push. "Since my review" replays the reviewer's reviewed version onto the current base, so rebases and base merges don't show up as changes.
2. **The promise:** speed at huge-diff scale. Performance is table stakes, enforced by perf budgets that only ever tighten (`perf/budgets.json`, `bun run perf:check`).

## Operating Context

- Four-pane desktop-client layout: commit rail (plus `All changes` and `Since my review`), file list, diff, and an optional Conversation column beside the diff with the merge box at its foot.
- Review inbox (`i`), Conversation (`d`), merge (`m`), thread stepping (`n`/`p`), ⌘↵ to submit, Escape to cancel.
- Comments go into a GitHub-native pending review that is visible on github.com too. Images upload as GitHub user-attachments.
- Blame and history come from local git (bare clones cached under `~/.cache/purr/repos/`), so they answer instantly and work offline.
- Repos without a local clone are auto-cloned. With no argument, purr opens on a landing page with saved sessions and a PR finder.

## Capabilities and Constraints

- Unified and split diff with syntax highlighting (tree-sitter), intraline emphasis, and expandable context. Split view has a draggable divider and a per-side Wrap toggle.
- Per-file, per-directory (tri-state), and sub-file (line, hunk and range) review marks. Marks are durable, blob-keyed intervals that roll up into file progress.
- Moved-code comparison modal with intra-line diffing and review marking (`docs/moved-code.md`).
- Inline GitHub threads with replies, resolve, reactions, suggestions rendered as mini diffs, `@mention` autocomplete, and a Write/Preview editor with GitHub's toolbar.
- PR header status row: state chip, CI rollup, review pill, whose-court chip, assignees. The only PR mutations are reviewer and assignee changes, re-requests, and merge.
- Merge is the one irreversible, public action. It is gated: two steps with Confirm placed away from the first button, pinned to the head commit, stricter than GitHub's admin bypass, never offline, and fully disabled by `--no-merge` / `PURR_NO_MERGE`. Auto-merge and GitHub stack merges are supported. Merge queues and "Update branch" are detected but out of scope.
- Every state-changing action is single-flight, and the button says what it is doing. Resolve and unresolve are optimistic with rollback.
- Engineering constraints that shape UI: never commit React state during continuous gestures; no forced reflows; 0px scroll drift across view, scope, wrap and resize changes (7 invariants in `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`); decisions live on the server only.
- Daily usage report of five fields (`installId`, `version`, `os`, `arch`, `identities`), described fully in `PRIVACY.md`. Settings → Privacy shows what is sent, and `purr telemetry` shows what would be sent for recorded accounts.

## Brand Commitments

- Name: **purr**, written lowercase.
- **Faithful to GitHub:** comments, markdown, suggestions and merge-box copy behave and read exactly as on github.com. No invented semantics where GitHub already defines one.
- **Keyboard-first:** every core action is reachable from the keyboard.
- **Native desktop feel:** the desktop app should feel like a native macOS tool, not a website in a window. On macOS the native title bar is overlaid (`TitleBarStyle::Overlay`) with traffic lights centered synchronously in purr's 52px (`NSWindowToolbarStyleUnified`) drag-region toolbar (`acceptFirstMouse: true`, inactive-window dimming); native window appearance syncs with purr's theme across platforms. Known shell limits: no window vibrancy under the current Tauri/webview setup. Native-UI redesign context is in issues #133–#136.

## Evidence on Hand

- README feature list and the reviewed-state rule (`README.md`), `PRIVACY.md`, `docs/moved-code.md`.
- Design mock-ups and specs under `docs/superpowers/` (mockups, specs, spikes).
- No customers, testimonials, benchmarks for public claims, or pricing exist. The product is not in production and has no users yet. Do not fabricate any of these.

## Product Principles

1. **Reviewed means reviewed.** The UI must never suggest something is reviewed when its blob is not. Correct state outranks convenience.
2. **Speed is a feature, not a phase.** Any design that costs frame time on huge diffs is wrong, however good it looks.
3. **GitHub is the source of semantics.** purr adds a commit dimension and speed. It does not reinvent what a comment, review or merge means.
4. **Irreversible actions get real gates.** Everything else stays fast and optimistic.
5. **One home per control.** Every control lives in one place. Removing existing functionality needs explicit owner approval.

## Accessibility & Inclusion

- Color-vision support is a requirement. Diff and status colors must stay distinguishable under the existing color-vision preference (`data-color-vision`, `web/src/colorVision.ts`), and meaning is never carried by red/green alone. WCAG AA contrast is the baseline.
- Full keyboard operability, including resize handles (arrow keys) and every composer.
- Light and dark themes, applied before first paint with no flash.
