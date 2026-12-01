// The PR dashboard's background-refresh gate (design §3.5): 60s, but ONLY
// while the landing is visible AND the window is focused AND the shared
// GitHub budget has headroom — "the finder has priority" (§3.5's own
// wording) means the dashboard is the one that backs off, never the other
// way around.
//
// The design's own number, "remaining < 500 points", is read directly now:
// `RemoteSearchState.remaining` (api-types) rides on every browse response —
// the shared GitHub budget's last-known GraphQL headroom, added specifically so
// this gate would not have to approximate it. (An earlier version of this
// module gated on `status` alone — "budget"/"rate-limited" being the
// server's own refusal verdict — because that field did not exist yet; kept
// as an ADDITIONAL check below since `remaining` is null before the
// process's first search ever reports one, and `status` still covers
// offline/error, which are not a budget signal at all.)
//
// Both checks are one render behind (see `PrBrowser.tsx`'s
// `lastRemoteStatus`/`lastRemaining`): the outcome of THIS fetch can't gate
// the interval THAT SAME fetch was scheduled under.

import { useEffect, useState } from "react";
import { DEGRADED_REMOTE_STATUSES, type BrowseSource } from "@purr/api-types";

/** True while the document is visible AND the window holds focus — the
 * "someone is actually looking at this" signal a background poll should
 * gate on, so switching tabs/apps doesn't keep spending budget for no one. */
export const useVisibleAndFocused = (): boolean => {
  const [active, setActive] = useState(
    () => document.visibilityState === "visible" && document.hasFocus(),
  );
  useEffect(() => {
    const update = (): void =>
      setActive(document.visibilityState === "visible" && document.hasFocus());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return active;
};

const REFRESH_INTERVAL_MS = 60_000;

/** The design's own literal floor (§3.5): "when the finder needs headroom,
 * the dashboard's background refresh pauses" at this many GraphQL points. */
export const BUDGET_FLOOR = 500;

/**
 * The smallest `retryAfterMs` among a merged answer's "loading" sources (1000 after a grace
 * miss, 5000 while a context's first load, possibly a keychain prompt, has not settled), or
 * undefined when none is loading. The server names when each late source will have landed.
 */
export const loadingRetryMs = (
  sources: readonly BrowseSource[] | undefined,
): number | undefined => {
  let soonest: number | undefined;
  for (const source of sources ?? []) {
    if (source.status !== "loading" || source.retryAfterMs === undefined) continue;
    soonest = soonest === undefined ? source.retryAfterMs : Math.min(soonest, source.retryAfterMs);
  }
  return soonest;
};

/**
 * `false` (no auto-refresh) unless the tab is visible+focused, the last
 * fetch didn't itself land in one of `DEGRADED_REMOTE_STATUSES`, AND the
 * shared budget's last-known `remaining` is not below the floor (a null — no
 * search has reported one yet — never blocks the interval on its own).
 */
export const browseRefetchInterval = (
  activeAndFocused: boolean,
  lastRemoteStatus: string | undefined,
  lastRemaining: number | null | undefined,
  lastSources?: readonly BrowseSource[],
): number | false => {
  if (!activeAndFocused) return false;
  if (lastRemoteStatus !== undefined && DEGRADED_REMOTE_STATUSES.has(lastRemoteStatus)) {
    return false;
  }
  // A merged answer still waiting on a source asks again when the server says it will have
  // landed. The other sources' first pages are cached for 60 s, so the
  // poll adds at most one search per identity per minute (today's rate) and the budget floor
  // below does not hold it back.
  const retry = loadingRetryMs(lastSources);
  if (retry !== undefined) return retry;
  if (lastRemaining !== null && lastRemaining !== undefined && lastRemaining < BUDGET_FLOOR) {
    return false;
  }
  return REFRESH_INTERVAL_MS;
};
