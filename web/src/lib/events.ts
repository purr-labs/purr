import { useEffect } from "react";
import {
  checkAnnotationsUpdatedEventSchema,
  moveIndexUpdatedEventSchema,
  sinceBaselineChangedEventSchema,
  type MoveIndexUpdatedEvent,
  type PrRefPayload,
  type RangeViewPayload,
  type SessionPayload,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import type { QueryClient } from "@tanstack/react-query";
import { fetchRangeView, supersedeRangeFetches } from "../actions.ts";
import { queryClient } from "../queryClient.ts";
import { checkAnnotationsPrefix, movesKey, prKey, sessionKey } from "../queries.ts";
import { parsePrRefKey } from "./prRef.ts";
import { parseScope, type SessionWithRanges } from "./scope.ts";
import { useUi } from "../store.ts";

/**
 * Validates whether an incoming move-index-updated event matches the
 * scope currently being viewed in the UI.
 * Matches on the scope string using @purr/scope sameScope rather than
 * comparing resolved revisions, which can disagree across boundary.
 */
export const isCurrentScopeMatch = (
  payload: MoveIndexUpdatedEvent,
  pr: { owner: string; repo: string; number: number } | null,
  scope: string,
  session: SessionPayload | undefined,
): boolean => {
  if (!pr || !session) return false;
  if (payload.owner !== pr.owner || payload.repo !== pr.repo || payload.number !== pr.number) {
    return false;
  }
  return sameScope(payload.scope, scope);
};

/**
 * Coalescing window for rapid checkpoint bursts (milliseconds).
 * 50ms is ~3 frames at 60Hz — long enough to absorb rapid checkpoint bursts emitted
 * within milliseconds on a fast detection pass, and short enough (<100ms perceptual threshold)
 * that a lone update applies promptly with zero perceivable delay.
 */
export const COALESCE_WINDOW_MS = 50;

let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingInvalidation: (() => void) | null = null;
let annotationsCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
/** Every PR an annotations event arrived for within the window — one burst can span tabs. */
const pendingAnnotationPrs = new Map<string, PrRefPayload>();
/**
 * One coalescing timer per (PR, since scope) — unlike the annotations burst
 * above (one shared timer, since every PR's annotations refetch the same
 * way), a since-baseline refresh drops a SPECIFIC scope's cached range, so a
 * burst for `since:a` on one PR must never clear or delay a burst for
 * `since:b` on another, or on the same PR.
 */
const sinceCoalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const resetEventsCoalescingForTests = (): void => {
  if (coalesceTimer !== null) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  pendingInvalidation = null;
  if (annotationsCoalesceTimer !== null) {
    clearTimeout(annotationsCoalesceTimer);
    annotationsCoalesceTimer = null;
  }
  pendingAnnotationPrs.clear();
  for (const timer of sinceCoalesceTimers.values()) clearTimeout(timer);
  sinceCoalesceTimers.clear();
};

/**
 * Handles incoming `move-index-updated` event.
 * Validates payload against the shared zod schema, verifies scope match via sameScope,
 * coalesces rapid bursts and invalidates the moves query so it refetches.
 */
export const handleMoveIndexUpdated = (data: string, currentQueryClient = queryClient): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }

  const parsed = moveIndexUpdatedEventSchema.safeParse(raw);
  if (!parsed.success) {
    return false;
  }
  const payload = parsed.data;

  const { pr, scope } = useUi.getState();
  if (!pr) return false;

  const session = currentQueryClient.getQueryData<SessionPayload>(sessionKey(pr));
  if (!isCurrentScopeMatch(payload, pr, scope, session)) {
    return false;
  }

  const targetKey = movesKey(pr, scope);

  pendingInvalidation = () => {
    void currentQueryClient.invalidateQueries({
      queryKey: targetKey,
    });
  };

  if (coalesceTimer !== null) {
    clearTimeout(coalesceTimer);
  }

  coalesceTimer = setTimeout(() => {
    coalesceTimer = null;
    const inv = pendingInvalidation;
    pendingInvalidation = null;
    inv?.();
  }, COALESCE_WINDOW_MS);

  return true;
};

/**
 * Handles a `check-annotations-updated` event: validates it, then invalidates
 * that PR's annotations — whichever PR it is, not just the one on screen. The
 * queries never go stale on their own (the server owns freshness), so a tab in
 * the background would otherwise come back showing annotations from before its
 * checks finished. Bursts coalesce per PR within the window.
 */
export const handleCheckAnnotationsUpdated = (
  data: string,
  currentQueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = checkAnnotationsUpdatedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number } = parsed.data;
  const ref: PrRefPayload = { owner, repo, number };
  pendingAnnotationPrs.set(`${owner}/${repo}#${String(number)}`, ref);

  if (annotationsCoalesceTimer !== null) clearTimeout(annotationsCoalesceTimer);
  annotationsCoalesceTimer = setTimeout(() => {
    annotationsCoalesceTimer = null;
    const refs = [...pendingAnnotationPrs.values()];
    pendingAnnotationPrs.clear();
    for (const pending of refs) {
      void currentQueryClient.invalidateQueries({ queryKey: checkAnnotationsPrefix(pending) });
    }
  }, COALESCE_WINDOW_MS);
  return true;
};

/** The coalescing map's key for one (PR, since scope) pair. */
const sinceCoalesceKey = (ref: PrRefPayload, scope: string): string =>
  `${prKey(ref)}\u0000${scope}`;

/**
 * Whether a scope string names the since scope of reviewed commit `reviewed`:
 * the canonical `since:<R>`, or an abbreviated deep link `since:<prefix of R>`
 * that the server resolved to R (it only accepts a UNIQUE prefix among its
 * candidates, and R is one, so an accepted prefix of R can only mean R).
 */
export const namesSinceOf =
  (reviewed: string) =>
  (scope: string): boolean => {
    if (scope === `since:${reviewed}`) return true;
    const parsed = parseScope(scope);
    return parsed?.kind === "since" && reviewed.startsWith(parsed.oid);
  };

/** Whether a scope string is any since scope — every one of them, for a reconcile. */
const isSinceScope = (scope: string): boolean => parseScope(scope)?.kind === "since";

/** Every cached range view of `ref`'s session whose scope `matches`. */
const cachedRangesMatching = (
  currentQueryClient: QueryClient,
  ref: PrRefPayload,
  matches: (scope: string) => boolean,
): { scope: string; view: RangeViewPayload }[] => {
  const session = currentQueryClient.getQueryData<SessionWithRanges>(sessionKey(ref));
  return Object.entries(session?.ranges ?? {})
    .filter(([scope]) => matches(scope))
    .map(([scope, view]) => ({ scope, view }));
};

/**
 * Drops everything a PR derived from the since baselines `matches` selects —
 * the scope's cached range view and any in-flight fetch of it, its diffs,
 * bulk diffs, marks, moves and composer anchors, and the session's own since
 * entry — so all of it is asked again, like a refresh does (design
 * 2026-09-24 §5, §9).
 *
 * In-flight requests are fenced out, not just re-asked: a range fetch is
 * discarded when it lands (`supersedeRangeFetches`), and every matching query
 * is CANCELLED before it is RESET (not merely invalidated) — invalidation
 * alone keeps the cached data around, so a since view left showing the OLD
 * baseline while its refetch is in flight (or fails outright, e.g. offline)
 * would otherwise sit there indefinitely, beside a rail that already
 * describes the new one. `resetQueries` puts each matching query back to its
 * initial (no-data) state and lets an observed one refetch; an unobserved one
 * simply has nothing until it's asked for again. Cancelling first, as
 * before, still stops a response requested against the old baseline from
 * landing afterwards.
 *
 * Scoped by the PR's `prKey(ref)` string (every PR-scoped key embeds it) and
 * the scope strings `matches` accepts, plus the PR's session query itself
 * (`sessionKey(ref)`), since the since entry lives in the session payload and
 * carries no scope component of its own. A query for a DIFFERENT scope of the
 * same PR (e.g. `head`), or for a different PR, is left alone.
 */
export const dropSinceViews = (
  currentQueryClient: QueryClient,
  ref: PrRefPayload,
  matches: (scope: string) => boolean,
): void => {
  supersedeRangeFetches(ref, matches);
  const session = currentQueryClient.getQueryData<SessionWithRanges>(sessionKey(ref));
  const stale = Object.keys(session?.ranges ?? {}).filter(matches);
  if (session?.ranges && stale.length > 0) {
    const ranges = Object.fromEntries(
      Object.entries(session.ranges).filter(([scope]) => !stale.includes(scope)),
    );
    currentQueryClient.setQueryData(sessionKey(ref), { ...session, ranges });
  }
  const target = prKey(ref);
  const filter = {
    predicate: (query: { queryKey: readonly unknown[] }): boolean =>
      query.queryKey.includes(target) &&
      query.queryKey.some((part) => typeof part === "string" && matches(part)),
  };
  void currentQueryClient.cancelQueries(filter);
  void currentQueryClient.invalidateQueries({ queryKey: sessionKey(ref), exact: true });
  void currentQueryClient.resetQueries(filter);
};

/**
 * Handles `since-baseline-changed` (design 2026-09-24 §5): a since scope's
 * baseline moved under the same head, so everything derived from the old one
 * is dropped and asked again (`dropSinceViews`) — for the event's
 * `since:<R>` and every abbreviated spelling of it (`namesSinceOf`).
 *
 * A duplicate (or already-applied) event is a no-op: when every cached range
 * view the scope matches already carries the event's `from`, there is
 * nothing stale to drop — a spurious drop would flash a diff that never
 * actually changed.
 */
export const handleSinceBaselineChanged = (
  data: string,
  currentQueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = sinceBaselineChangedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number, scope, from } = parsed.data;
  const reviewed = parseScope(scope)?.kind === "since" ? scope.slice("since:".length) : null;
  const ref: PrRefPayload = { owner, repo, number };
  const key = sinceCoalesceKey(ref, scope);
  const existing = sinceCoalesceTimers.get(key);
  if (existing !== undefined) clearTimeout(existing);
  sinceCoalesceTimers.set(
    key,
    setTimeout(() => {
      sinceCoalesceTimers.delete(key);
      const matches =
        reviewed === null ? (other: string) => other === scope : namesSinceOf(reviewed);
      const stale = cachedRangesMatching(currentQueryClient, ref, matches);
      if (stale.length > 0 && stale.every(({ view }) => view.from === from)) return;
      dropSinceViews(currentQueryClient, ref, matches);
    }, COALESCE_WINDOW_MS),
  );
  return true;
};

/**
 * Whether a cached session's since baselines may still change without a
 * refresh: built on a clone whose history was incomplete, or with a since
 * entry that fell back for that reason. Only those can be re-resolved by the
 * server (design 2026-09-24 §5), so only those can have missed an event.
 */
const sinceProvisional = (session: SessionWithRanges): boolean =>
  session.clone.history === "shallow" || session.lastReview?.baselineReason === "shallow";

/**
 * After a reconnect: every cached PR session whose since baselines were
 * provisional may have missed a `since-baseline-changed` while the stream was
 * down. Rather than dropping every one of that PR's since views blindly (which
 * flashes a diff that never actually changed), each cached since range view is
 * re-fetched with the same request `ensureRangeView` would make
 * (`fetchRangeView`, actions.ts) and compared against the cached `from`: only
 * a scope whose baseline actually moved is dropped and asked again. A fetch
 * that fails (still offline, say) leaves that one scope untouched — the next
 * reconnect or refresh tries again.
 */
export const reconcileSinceViews = (currentQueryClient: QueryClient): void => {
  for (const query of currentQueryClient.getQueryCache().findAll({ queryKey: ["session"] })) {
    const [, key] = query.queryKey;
    const ref = typeof key === "string" ? parsePrRefKey(key) : null;
    const session = currentQueryClient.getQueryData<SessionWithRanges>(query.queryKey);
    if (!ref || !session || !sinceProvisional(session)) continue;
    for (const { scope } of cachedRangesMatching(currentQueryClient, ref, isSinceScope)) {
      const fetch = fetchRangeView(ref, scope);
      if (fetch === null) continue;
      fetch
        .then((fresh) => {
          // Re-reads the CURRENT cache here, at resolution time — not the
          // snapshot `cachedRangesMatching` took above, before this fetch
          // even started. A `since-baseline-changed` event can land and be
          // fully applied (drop, then a fresh re-fetch elsewhere adopts the
          // new view) while this fetch is still in flight; comparing against
          // that stale snapshot would then see a "difference" that is really
          // just this fetch catching up to what already happened, and wrongly
          // drop the view a moment after it was correctly re-adopted. Nothing
          // to compare against — the scope was dropped and hasn't been
          // re-adopted yet — is also a no-op: there's no CURRENT view to have
          // gone stale.
          const current = cachedRangesMatching(
            currentQueryClient,
            ref,
            (other) => other === scope,
          )[0]?.view;
          if (current === undefined || current.from === fresh.from) return;
          dropSinceViews(currentQueryClient, ref, (other) => other === scope);
        })
        .catch(() => {
          // Left untouched; the next reconnect or refresh tries again.
        });
    }
  }
};

/**
 * Refetches moves for the currently viewed scope when the stream opens or reconnects.
 */
export const handleEventsOpen = (currentQueryClient = queryClient, reconnect = true): void => {
  resetEventsCoalescingForTests();
  // Events sent while the stream was down are gone; annotations are
  // event-driven, so re-ask all of them rather than keep what may be stale.
  // Not on the stream's FIRST open: nothing was missed, and the queries are
  // loading anyway — re-asking would fetch every one of them twice.
  if (reconnect) void currentQueryClient.invalidateQueries({ queryKey: ["check-annotations"] });
  // Same for since baselines: a history completion announced while the
  // stream was down would otherwise leave a stale since view indefinitely.
  if (reconnect) reconcileSinceViews(currentQueryClient);
  const { pr, scope } = useUi.getState();
  if (!pr) return;
  const session = currentQueryClient.getQueryData<SessionPayload>(sessionKey(pr));
  if (!session) return;
  void currentQueryClient.invalidateQueries({
    queryKey: movesKey(pr, scope),
  });
};

/**
 * Opens a single EventSource stream on GET /api/events per session.
 * Subscribes to move-index-updated events and invalidates the moves query on match.
 * Reconnects automatically and refetches on connect/reconnect.
 */
export const usePurrEvents = (url = "/api/events"): void => {
  useEffect(() => {
    if (typeof EventSource === "undefined") return undefined;

    const es = new EventSource(url);

    const onMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleMoveIndexUpdated(e.data);
      }
    };

    const onAnnotationsMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleCheckAnnotationsUpdated(e.data);
      }
    };

    const onSinceMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleSinceBaselineChanged(e.data);
      }
    };

    let opened = false;
    const onOpen = (): void => {
      handleEventsOpen(queryClient, opened);
      opened = true;
    };

    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("check-annotations-updated", onAnnotationsMessage);
    es.addEventListener("since-baseline-changed", onSinceMessage);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("check-annotations-updated", onAnnotationsMessage);
      es.removeEventListener("since-baseline-changed", onSinceMessage);
      es.removeEventListener("open", onOpen);
      es.close();
    };
  }, [url]);
};
