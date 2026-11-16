# Claude Code Instructions

Please refer to the authoritative agent instructions in **`AGENTS.md`**.

## Key Mandates

- **Performance First:** Table stakes, not an afterthought. Never commit React state during continuous gestures (dragging, scrolling). Zero forced reflows (`getBoundingClientRect()` in loops).
- **Performance Gate:** `bun run perf:check` must pass; budgets in `perf/budgets.json` only ever tighten.
- **Scroll Preservation:** Maintain 0px visual drift across context changes, view switches, wrap toggles, and pane resizing. Follow the 7 core invariants in `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`.
- **Mutation-Verify Bug Fixes:** Ensure every regression test genuinely fails when the fix is locally reverted.
- **Token Destinations:** The `gh auth token` token goes only to a host, scheme and path fixed in code, checked by exact parsed-URL comparison, never to a URL taken from data, and never across a redirect. See `AGENTS.md` §6.
- **Idiomatic, Standard Code:** Use React, TanStack Query and the other libraries the way their docs show; no parallel schedulers, caches or stores beside the library's own. A custom mechanism needs a written reason. Common dependencies are welcome, added only after the project owner agrees. See `AGENTS.md` §7.
- **One Source of Truth:** Never duplicate logic between server and client. Decisions (selection, identity, freshness, validation) live only on the server; logic both sides truly need lives in a `packages/*` shared package. See `AGENTS.md` §5.
- **UI & Styling (`@/ui` + Panda CSS):** Build UI from sealed `@/ui` primitives (`web/src/ui/index.ts`) and colocated Panda CSS (`styled-system/css` + `panda.config.ts`); `*.module.css`, `!important`, `cx(base, override)` utility overrides, cross-file local `cva`/`sva` imports, and `.class` DOM queries are prohibited. Follow `AGENTS.md` §2.8 and `DESIGN.md`.

## Quality Gates

```bash
bun run test       # Server suite on Bun, then web (not bare `bun test`)
bun run typecheck  # TypeScript checks (server, web, desktop)
bun run lint       # oxlint (type-aware)
bun run fmt:check  # oxfmt check
bun run perf:check # Diff-rendering performance budgets (headless Chrome)
bun run test:perf  # Server CPU budgets (test/*.perf.ts)
```
