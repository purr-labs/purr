import { useEffect } from "react";
import {
  checkAnnotationsUpdatedEventSchema,
  moveIndexUpdatedEventSchema,
  scopeBaselineChangedEventSchema,
  type MoveIndexUpdatedEvent,
  type PrRefPayload,
  type RangeViewPayload,
  type SessionPayload,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import type { QueryClient } from "@tanstack/react-query";
import { scopeViewMoved } from "../actions.ts";
import { queryClient } from "../queryClient.ts";
import {
  checkAnnotationsPrefix,
  fetchSession,
  movesKey,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  sessionKey,
} from "../queries.ts";
import { installViewReaction } from "./viewReaction.ts";
import { parsePrRefKey } from "./prRef.ts";
import { parseScope } from "./scope.ts";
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

/** Every view query of `ref`, with its data (undefined while its first fetch is in flight). */
const viewQueriesOf = (
  currentQueryClient: QueryClient,
  ref: PrRefPayload,
): { scope: string; view: RangeViewPayload | undefined }[] =>
  currentQueryClient
    .getQueryCache()
    .findAll({ queryKey: ["range", prKey(ref)] })
    .flatMap((query) => {
      const scope = query.queryKey[2];
      return typeof scope === "string"
        ? [{ scope, view: currentQueryClient.getQueryData<RangeViewPayload>(query.queryKey) }]
        : [];
    });

/**
 * Asks for a view again: its fetch in flight is cancelled (it would answer
 * for the old resolution) and a new one runs, the old data staying on screen
 * until the answer lands. The view-moved reaction does the rest.
 */
const refetchView = (currentQueryClient: QueryClient, ref: PrRefPayload, scope: string): void => {
  void currentQueryClient
    .cancelQueries({ queryKey: rangeViewKey(ref, scope), exact: true })
    .then(() => currentQueryClient.fetchQuery({ ...rangeViewQuery(ref, scope), staleTime: 0 }))
    .catch(() => {});
};

/** The session's query function, asking for its views again or not. */
const sessionFetch =
  (ref: PrRefPayload, views: boolean) =>
  ({ client }: { client: QueryClient }): Promise<SessionPayload> =>
    fetchSession(ref, client, { views });

/** Asks for the session again (its since entry and merge-commit rows live there), and with it its views unless `views` is false. */
const refetchSession = (
  currentQueryClient: QueryClient,
  ref: PrRefPayload,
  { views = true }: { views?: boolean } = {},
): void => {
  void currentQueryClient
    .cancelQueries({ queryKey: sessionKey(ref), exact: true })
    .then(() =>
      currentQueryClient.fetchQuery({
        queryKey: sessionKey(ref),
        queryFn: sessionFetch(ref, views),
        staleTime: 0,
      }),
    )
    .catch(() => {});
};

/**
 * Handles `scope-baseline-changed` (design 2026-09-29 §1): a scope's
 * resolution moved under the same head. The event carries the server's new
 * resolution token; a cached view (or merge-commit view) that already has it
 * makes the event a no-op, so a duplicate never flashes anything. Otherwise
 * the matching views are asked again: the exact scope, every since view the
 * server resolved to the same reviewed commit (an abbreviated link), and
 * every since view still in flight (it has no `reviewed` to match on yet).
 * The session is asked again too when its own rows moved (a merge commit, or
 * the viewer's last review). The view-moved reaction refreshes diffs and
 * decorations once the new data lands.
 */
export const handleScopeBaselineChanged = (
  data: string,
  currentQueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = scopeBaselineChangedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number, scope, resolution } = parsed.data;
  const ref: PrRefPayload = { owner, repo, number };
  const key = sinceCoalesceKey(ref, scope);
  const existing = sinceCoalesceTimers.get(key);
  if (existing !== undefined) clearTimeout(existing);
  sinceCoalesceTimers.set(
    key,
    setTimeout(() => {
      sinceCoalesceTimers.delete(key);
      const target = parseScope(scope);
      const session = currentQueryClient.getQueryData<SessionPayload>(sessionKey(ref));
      if (target?.kind === "commit") {
        const view = session?.commits?.find((c) => c.oid === target.oid);
        if (view?.resolution !== resolution) refetchSession(currentQueryClient, ref);
        return;
      }
      const reviewed = target?.kind === "since" ? target.oid : null;
      const views = viewQueriesOf(currentQueryClient, ref);
      const matching = views.filter(
        ({ scope: other, view }) =>
          other === scope || (reviewed !== null && view?.reviewed === reviewed),
      );
      const stale = matching.filter(({ view }) => view?.resolution !== resolution);
      const inFlight =
        reviewed === null
          ? []
          : views.filter(
              ({ scope: other, view }) => view === undefined && other.startsWith("since:"),
            );
      for (const each of new Set([...stale, ...inFlight].map((v) => v.scope)))
        refetchView(currentQueryClient, ref, each);
      const lastReviewMoved =
        reviewed !== null &&
        session?.lastReview?.reviewedOid === reviewed &&
        (stale.length > 0 || matching.length === 0);
      // The views this event names are asked above; the session is asked for
      // its own summary of the review.
      if (lastReviewMoved) refetchSession(currentQueryClient, ref, { views: false });
    }, COALESCE_WINDOW_MS),
  );
  return true;
};

/**
 * Whether a cached session's since baselines may still change without a
 * refresh: built on a clone whose history was incomplete, or with a since
 * entry that fell back for that reason. Only those can be re-resolved by the
 * same server (design 2026-09-24 §5), so only those can have missed an event.
 */
const sinceProvisional = (session: SessionPayload): boolean =>
  session.clone.history === "shallow" || session.lastReview?.baselineReason === "shallow";

/**
 * After a reconnect: every cached PR session `which` selects (by default the
 * provisional ones, which may have missed a `scope-baseline-changed` while
 * the stream was down) is asked again, and with it every one of its views.
 * Nothing is dropped: a view that actually moved comes back with a new
 * resolution token and the view-moved reaction refreshes it in place; one
 * that didn't changes nothing. A fetch that fails (still offline, say) keeps
 * what was there — the next reconnect or refresh tries again.
 */
export const reconcileSinceViews = (
  currentQueryClient: QueryClient,
  which: (session: SessionPayload) => boolean = sinceProvisional,
): void => {
  for (const query of currentQueryClient.getQueryCache().findAll({ queryKey: ["session"] })) {
    const [, key] = query.queryKey;
    const ref = typeof key === "string" ? parsePrRefKey(key) : null;
    const session = currentQueryClient.getQueryData<SessionPayload>(query.queryKey);
    if (!ref || !session || !which(session)) continue;
    refetchSession(currentQueryClient, ref);
  }
};

/** The server process the stream last announced (`hello`), or null before the first. */
let lastBootId: string | null = null;

export const resetBootIdForTests = (): void => {
  lastBootId = null;
};

/**
 * Handles `hello`, sent as each stream opens with the server's boot id. A
 * changed id means the server restarted and lost the resolutions behind
 * every cached view (a line map or blame against a replayed left would be
 * refused), so the settled sessions' views are re-asked too; the
 * provisional ones already are, on every reconnect.
 */
export const handleEventsHello = (data: string, currentQueryClient = queryClient): void => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || !("bootId" in parsed)) return;
  const bootId = String(parsed.bootId);
  const restarted = lastBootId !== null && lastBootId !== bootId;
  lastBootId = bootId;
  if (restarted) reconcileSinceViews(currentQueryClient, (session) => !sinceProvisional(session));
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
    const stopReaction = installViewReaction(queryClient, scopeViewMoved);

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

    const onHello = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleEventsHello(e.data);
    };

    const onSinceMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleScopeBaselineChanged(e.data);
      }
    };

    let opened = false;
    const onOpen = (): void => {
      handleEventsOpen(queryClient, opened);
      opened = true;
    };

    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("check-annotations-updated", onAnnotationsMessage);
    es.addEventListener("scope-baseline-changed", onSinceMessage);
    es.addEventListener("hello", onHello);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("check-annotations-updated", onAnnotationsMessage);
      es.removeEventListener("scope-baseline-changed", onSinceMessage);
      es.removeEventListener("hello", onHello);
      es.removeEventListener("open", onOpen);
      es.close();
      stopReaction();
    };
  }, [url]);
};
