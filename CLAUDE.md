# Claude Code Instructions

Please refer to the authoritative agent instructions in **`AGENTS.md`**.

## Key Mandates

- **Performance First:** Table stakes, not an afterthought. Never commit React state during continuous gestures (dragging, scrolling). Zero forced reflows (`getBoundingClientRect()` in loops).
- **Performance Gate:** `pnpm run perf:check` must pass; budgets in `perf/budgets.json` only ever tighten.
- **Scroll Preservation:** Maintain 0px visual drift across context changes, view switches, wrap toggles, and pane resizing. Follow the 7 core invariants in `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`.
- **Mutation-Verify Bug Fixes:** Ensure every regression test genuinely fails when the fix is locally reverted.
- **One Source of Truth:** Never duplicate logic between server and client. Decisions (selection, identity, freshness, validation) live only on the server; logic both sides truly need lives in a `packages/*` shared package. See `AGENTS.md` §5.

## Quality Gates

```bash
pnpm test          # Server suite on Bun (+ *.node.test.ts on Node), then web
pnpm run test:node # Whole server suite on Node (the CLI's runtime), before a release
pnpm run typecheck # TypeScript checks (node, web, desktop)
pnpm run lint      # oxlint (type-aware)
pnpm run fmt:check # oxfmt check
pnpm run perf:check # Diff-rendering performance budgets (headless Chrome)
pnpm run test:perf  # Server CPU budgets (test/*.perf.ts)
```
