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
import {
  BROWSE_BUDGET_FLOOR,
  DEGRADED_REMOTE_STATUSES,
  type BrowseSource,
  type ListHost,
} from "@purr/api-types";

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
export const BUDGET_FLOOR = BROWSE_BUDGET_FLOOR;

const isInactiveSource = (source: BrowseSource): boolean =>
  source.status === "unselected" ||
  source.status === "not-live" ||
  source.status === "signed-out" ||
  source.status === "skipped";

const canSourceRefresh = (source: BrowseSource): boolean => {
  if (isInactiveSource(source) || DEGRADED_REMOTE_STATUSES.has(source.status)) return false;
  if (
    source.remaining !== null &&
    source.remaining !== undefined &&
    source.remaining < BUDGET_FLOOR
  ) {
    return false;
  }
  return true;
};

/**
 * Whether an answer is degraded only because its sources are held under the budget floor
 * (`budget`): the server pauses background reads there but serves a deliberate one, so a
 * deliberate refresh still makes sense. A rate limit, offline or error source is not a pause.
 */
export const isBudgetPauseOnly = (
  remoteStatus: string,
  sources: readonly BrowseSource[] | undefined,
): boolean =>
  remoteStatus === "budget" &&
  (sources ?? []).every(
    (source) => source.status === "budget" || !DEGRADED_REMOTE_STATUSES.has(source.status),
  );

/** The shortest of the waits that are known; undefined when none is. */
export const soonest = (waits: readonly (number | undefined)[]): number | undefined => {
  const known = waits.filter((wait) => wait !== undefined);
  return known.length === 0 ? undefined : Math.min(...known);
};

/**
 * The smallest `retryAfterMs` among a merged answer's "loading" sources (1000 after a grace
 * miss, 5000 while a context's first load, possibly a keychain prompt, has not settled), or
 * undefined when none is loading. The server names when each late source will have landed.
 */
export const loadingRetryMs = (sources: readonly BrowseSource[] | undefined): number | undefined =>
  soonest(
    (sources ?? []).map(({ status, retryAfterMs }) =>
      status === "loading" ? retryAfterMs : undefined,
    ),
  );

/** When to ask again for the servers of several that gave nothing: they load, or failed. */
export const hostsRetryMs = (hosts: readonly ListHost[] | undefined): number | undefined =>
  soonest((hosts ?? []).map(({ retryAfterMs }) => retryAfterMs));

/**
 * The wait `retryMs` reads from a query's answer, while that is its last word: after a read that
 * failed the answer still held is an older one, and its wait is over. Undefined for none.
 */
export const answeredRetryMs = <D>(
  { state }: { state: { status: string; data: D | undefined } },
  retryMs: (answer: D) => number | undefined,
): number | undefined =>
  state.status === "success" && state.data !== undefined ? retryMs(state.data) : undefined;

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
  lastHosts?: readonly ListHost[],
): number | false => {
  if (!activeAndFocused) return false;
  // A server that gave nothing says when to ask it again, whatever became of the others' reads;
  // theirs are answered from the server's own cache for 60 s, as below.
  const absent = hostsRetryMs(lastHosts);
  if (absent !== undefined) return Math.min(absent, loadingRetryMs(lastSources) ?? absent);
  if (lastRemoteStatus !== undefined && DEGRADED_REMOTE_STATUSES.has(lastRemoteStatus)) {
    return false;
  }
  // A merged answer still waiting on a source asks again when the server says it will have
  // landed. The other sources' first pages are cached for 60 s, so the
  // poll adds at most one search per identity per minute (today's rate) and the budget floor
  // below does not hold it back.
  const retry = loadingRetryMs(lastSources);
  if (retry !== undefined) return retry;
  // Multi-identity per-source gate: keep refreshing as long as at least one active source
  // can still refresh (not terminal and not under the 500-point budget floor). Paused or
  // degraded sources are skipped on the server and keep serving their lastGood rows.
  if (lastSources !== undefined && lastSources.length > 0) {
    return lastSources.some(canSourceRefresh) ? REFRESH_INTERVAL_MS : false;
  }
  if (lastRemaining !== null && lastRemaining !== undefined && lastRemaining < BUDGET_FLOOR) {
    return false;
  }
  return REFRESH_INTERVAL_MS;
};
