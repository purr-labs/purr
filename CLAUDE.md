# Claude Code Instructions

Please refer to the authoritative agent instructions in **`AGENTS.md`**.

## Key Mandates

- **Performance First:** Table stakes, not an afterthought. Never commit React state during continuous gestures (dragging, scrolling). Zero forced reflows (`getBoundingClientRect()` in loops).
- **Performance Gate:** `bun run perf:check` must pass; budgets in `perf/budgets.json` only ever tighten.
- **Scroll Preservation:** Maintain 0px visual drift across context changes, view switches, wrap toggles, and pane resizing. Follow the 7 core invariants in `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`.
- **Mutation-Verify Bug Fixes:** Ensure every regression test genuinely fails when the fix is locally reverted.
- **Token Destinations:** The `gh auth token` token goes only to a host, scheme and path fixed in code, checked by exact parsed-URL comparison, never to a URL taken from data, and never across a redirect. See `AGENTS.md` §6.
- **One Source of Truth:** Never duplicate logic between server and client. Decisions (selection, identity, freshness, validation) live only on the server; logic both sides truly need lives in a `packages/*` shared package. See `AGENTS.md` §5.

## Quality Gates

```bash
bun run test       # Server suite on Bun, then web (not bare `bun test`)
bun run typecheck  # TypeScript checks (server, web, desktop)
bun run lint       # oxlint (type-aware)
bun run fmt:check  # oxfmt check
bun run perf:check # Diff-rendering performance budgets (headless Chrome)
bun run test:perf  # Server CPU budgets (test/*.perf.ts)
```
