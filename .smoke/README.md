# .smoke — purr smoke & screenshot regression test harness

Zero-dependency visual regression and behavior driver for purr.

## Files

- `fakeGitHubFetch.ts`: In-process fake GitHub fetch answering GraphQL and REST calls for testing without external network access.
- `run.sh`: Boots the purr server with a throwaway git repository and isolated state directory.
- `shots.mjs`: Driver for headless Chrome over raw Chrome DevTools Protocol (CDP), capturing PNG screenshots, behavior logs, and running ImageMagick `compare`.
- `scenarios.mjs`: Declarative scenarios specifying steps (nav, key, type, click, hover, park, tabTo, focus, wait, settle, shot, assertOpen, assertClosed, assertActive, record, eval, fakeState). `fakeState` merges an object into the fake GitHub's per-run state (`.smoke/run/state.json`, read on every request), so a scenario can change what GitHub answers mid-run.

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
