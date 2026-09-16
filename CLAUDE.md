# Claude Code Instructions

Please refer to the authoritative agent instructions in **`AGENTS.md`**.

## Key Mandates

- **Performance First:** Table stakes, not an afterthought. Never commit React state during continuous gestures (dragging, scrolling). Zero forced reflows (`getBoundingClientRect()` in loops).
- **Scroll Preservation:** Maintain 0px visual drift across context changes, view switches, wrap toggles, and pane resizing. Follow the 7 core invariants in `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`.
- **Mutation-Verify Bug Fixes:** Ensure every regression test genuinely fails when the fix is locally reverted.

## Quality Gates

```bash
pnpm test          # Runs server and web test suites
pnpm run typecheck # TypeScript checks (node, web, desktop)
pnpm run lint      # oxlint (type-aware)
pnpm run fmt:check # oxfmt check
```
