import { useEffect } from "react";
import {
  checkAnnotationsUpdatedEventSchema,
  moveIndexUpdatedEventSchema,
  lastReviewChangedEventSchema,
  reviewChangedEventSchema,
  reviewPublishedEventSchema,
  reviewRecordsUpdatedEventSchema,
  scopeBaselineChangedEventSchema,
  type MergeOperationView,
  whitespaceModeChangedEventSchema,
  type MoveIndexUpdatedEvent,
  type PrRefPayload,
  type RangeViewPayload,
  type SessionPayload,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import type { QueryClient } from "@tanstack/react-query";
import { recheckReviewRecords, reviewRecordsUpdated, scopeViewMoved } from "../actions.ts";
import { queryClient } from "../queryClient.ts";
import {
  checkAnnotationsPrefix,
  dependencyChangesPrefix,
  mergeBoxKey,
  mergeOperationsKey,
  invalidateMarks,
  commitChecksKey,
  fetchSession,
  movedSinceReviewKey,
  movesKey,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { adoptMode, bumpModeGen } from "./whitespaceMode.ts";
import { installOwnerListener, seeEpoch } from "./reviewOwners.ts";
import { need, needAll } from "./reviewReads.ts";
import { installViewReaction } from "./viewReaction.ts";
import { settleMergeOperation } from "./mergeOperations.ts";
import { parsePrRefKey } from "./prRef.ts";
import { parseScope } from "./scope.ts";
import { prTabKey, useUi } from "../store.ts";
import { resendPresence, startPresence, windowId } from "./presence.ts";

const sessionFetch =
  (ref: PrRefPayload, client: QueryClient, views: boolean) => (): Promise<SessionPayload> =>
    fetchSession(ref, client, { views });

const refetchSession = (
  currentQueryClient: QueryClient,
  ref: PrRefPayload,
  { views = true }: { views?: boolean } = {},
): void => {
  if (currentQueryClient === queryClient) {
    if (views) needAll(ref, "fresh");
    else need(ref, { kind: "session" }, "fresh");
  } else {
    void currentQueryClient
      .cancelQueries({ queryKey: sessionKey(ref), exact: true }, { revert: false, silent: true })
      .then(() =>
        currentQueryClient.fetchQuery({
          queryKey: sessionKey(ref),
          queryFn: sessionFetch(ref, currentQueryClient, views),
          staleTime: 0,
        }),
      )
      .catch(() => {});
  }
};

const refetchView = (currentQueryClient: QueryClient, ref: PrRefPayload, scope: string): void => {
  if (currentQueryClient === queryClient) {
    need(ref, { kind: "range", scope }, "fresh");
  } else {
    void currentQueryClient
      .cancelQueries({ queryKey: rangeViewKey(ref, scope), exact: true })
      .then(() => currentQueryClient.fetchQuery({ ...rangeViewQuery(ref, scope), staleTime: 0 }))
      .catch(() => {});
  }
};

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
let recordsCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
/** Every PR a review-records event arrived for within the window. */
const pendingRecordsPrs = new Map<string, PrRefPayload>();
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
  if (recordsCoalesceTimer !== null) {
    clearTimeout(recordsCoalesceTimer);
    recordsCoalesceTimer = null;
  }
  pendingRecordsPrs.clear();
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
  const scopeMatches = isCurrentScopeMatch(payload, pr, scope, session);
  const isHeadScope =
    payload.owner === pr.owner &&
    payload.repo === pr.repo &&
    payload.number === pr.number &&
    sameScope(payload.scope, "head");

  if (!scopeMatches && !isHeadScope) {
    return false;
  }

  const targetKey = scopeMatches ? movesKey(pr, scope) : null;

  pendingInvalidation = () => {
    if (targetKey) {
      void currentQueryClient.invalidateQueries({
        queryKey: targetKey,
      });
    }
    if (
      isHeadScope &&
      currentQueryClient.getQueryCache().find({ queryKey: movedSinceReviewKey(pr) })
    ) {
      void currentQueryClient.invalidateQueries({
        queryKey: movedSinceReviewKey(pr),
      });
    }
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
      if (currentQueryClient.getQueryCache().find({ queryKey: commitChecksKey(pending) })) {
        void currentQueryClient.invalidateQueries({ queryKey: commitChecksKey(pending) });
      }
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
/**
 * Handles `last-review-changed`: purr published a review GitHub records (a
 * review, a single comment, a reply), and the viewer's last review moved
 * with it. The session alone is asked again, when its anchor isn't the
 * event's already; its views are untouched.
 */
export const handleLastReviewChanged = (
  data: string,
  currentQueryClient: QueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = lastReviewChangedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number, anchor } = parsed.data;
  const ref: PrRefPayload = { owner, repo, number };
  // A PR this client never asked for has nothing to update.
  const state = currentQueryClient.getQueryState<SessionPayload>(sessionKey(ref));
  if (state === undefined) return true;
  const reread = rereadFor(state.data, { kind: "last-review", anchor });
  if (reread) refetchSession(currentQueryClient, ref);
  return true;
};

/**
 * Handles `review-changed`: the server updated or marked stale a PR's review data.
 * If the client currently has a tab open for that PR, invalidates its review query
 * so it refetches while keeping existing data on screen.
 */
export const handleReviewChanged = (
  data: string,
  currentQueryClient: QueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = reviewChangedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number } = parsed.data;
  const { tabs, pr } = useUi.getState();
  const hasOpenTab =
    tabs.some((t) => t.owner === owner && t.repo === repo && t.number === number) ||
    (pr !== null && pr.owner === owner && pr.repo === repo && pr.number === number);
  if (!hasOpenTab) return true;
  const ref: PrRefPayload = { owner, repo, number };
  void currentQueryClient.invalidateQueries({ queryKey: reviewKey(ref) });
  return true;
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
      // Search may have read this scope with no range view of its own (a
      // revision chosen only in the search sheet), so it is refreshed for
      // every baseline move of the PR.
      void currentQueryClient.invalidateQueries({ queryKey: ["search", prKey(ref)] });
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
      for (const each of new Set([...stale, ...inFlight].map((v) => v.scope))) {
        if (currentQueryClient === queryClient) {
          need(ref, { kind: "range", scope: each }, "fresh");
        } else {
          refetchView(currentQueryClient, ref, each);
        }
      }
      const lastReviewMoved =
        reviewed !== null &&
        session?.lastReview?.reviewedOid === reviewed &&
        (stale.length > 0 || matching.length === 0);
      // The views this event names are asked above; the session is asked for
      // its own summary of the review.
      if (lastReviewMoved) {
        if (currentQueryClient === queryClient) {
          need(ref, { kind: "session" }, "fresh");
        } else {
          refetchSession(currentQueryClient, ref);
        }
      }
      if (reviewed !== null) {
        void currentQueryClient.invalidateQueries({ queryKey: checkAnnotationsPrefix(ref) });
        void currentQueryClient.invalidateQueries({ queryKey: dependencyChangesPrefix(ref) });
      }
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
 * Why a cached session may be out of date: a `last-review-changed` event
 * with the server's new anchor, a stream reconnect (any event sent while it
 * was down is gone), or a server restart (its views' resolutions are gone).
 */
type StaleReason =
  | { kind: "last-review"; anchor: string | null }
  | { kind: "reconnect" | "restart" };

/**
 * The one decision of whether a cached session (`undefined` while its first
 * load is in flight) is asked again, and whether its views are too:
 *
 * - First load in flight: its answer may predate the change, so the session
 *   is asked again on an event or a reconnect (a restart follows a
 *   reconnect, which already did).
 * - A last-review event: the session alone, unless its anchor is the
 *   event's already.
 * - A reconnect: a provisional session with its views (it may have missed
 *   a `scope-baseline-changed`), a settled one alone (it may have missed a
 *   `last-review-changed`).
 * - A restart: a settled session's views too (the reconnect asked the
 *   provisional ones').
 *
 * A view that actually moved comes back with a new resolution token and the
 * view-moved reaction refreshes it in place; one that didn't changes
 * nothing. A fetch that fails keeps what was there.
 */
const rereadFor = (
  session: SessionPayload | undefined,
  reason: StaleReason,
): { views: boolean } | null => {
  if (session === undefined) return reason.kind === "restart" ? null : { views: false };
  if (reason.kind === "last-review") {
    return (session.lastReview?.anchor ?? null) === reason.anchor ? null : { views: false };
  }
  if (sinceProvisional(session)) return reason.kind === "reconnect" ? { views: true } : null;
  return { views: reason.kind === "restart" };
};

/** Asks every cached PR session again that `reason` makes out of date (`rereadFor`). */
export const rereadCachedSessions = (
  currentQueryClient: QueryClient,
  reason: StaleReason,
): void => {
  const onScreen = useUi.getState().pr;
  const onScreenKey = onScreen ? sessionKey(onScreen)[1] : null;
  const queries = currentQueryClient.getQueryCache().findAll({ queryKey: ["session"] });
  const sorted = queries.toSorted((a, b) => {
    if (a.queryKey[1] === onScreenKey) return -1;
    if (b.queryKey[1] === onScreenKey) return 1;
    return 0;
  });

  for (const query of sorted) {
    const [, key] = query.queryKey;
    const ref = typeof key === "string" ? parsePrRefKey(key) : null;
    if (!ref) continue;
    const reread = rereadFor(
      currentQueryClient.getQueryData<SessionPayload>(query.queryKey),
      reason,
    );
    if (reread) {
      if (currentQueryClient === queryClient) {
        if (reread.views) {
          needAll(ref, "fresh");
        } else {
          need(ref, { kind: "session" }, "fresh");
        }
      } else {
        refetchSession(currentQueryClient, ref, reread);
        if (reread.views) {
          for (const q of currentQueryClient
            .getQueryCache()
            .findAll({ queryKey: ["range", prKey(ref)] })) {
            if (typeof q.queryKey[2] === "string")
              refetchView(currentQueryClient, ref, q.queryKey[2]);
          }
        }
      }
    }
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
  if (restarted) rereadCachedSessions(currentQueryClient, { kind: "restart" });
};

/**
 * Handles a `review-records-updated` event: the server rewrote that PR's
 * review records on its own (a carry-over across a rebase, rebase
 * carry-over spec §4.6). Validates it, then has the PR re-read its session
 * and marks — whichever PR it is: a background tab would otherwise come
 * back showing coverage from before the rewrite. Bursts coalesce per PR
 * within the window.
 */
export const handleReviewRecordsUpdated = (data: string): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = reviewRecordsUpdatedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number } = parsed.data;
  const ref: PrRefPayload = { owner, repo, number };
  pendingRecordsPrs.set(`${owner}/${repo}#${String(number)}`, ref);

  if (recordsCoalesceTimer !== null) clearTimeout(recordsCoalesceTimer);
  recordsCoalesceTimer = setTimeout(() => {
    recordsCoalesceTimer = null;
    const refs = [...pendingRecordsPrs.values()];
    pendingRecordsPrs.clear();
    for (const pending of refs) void reviewRecordsUpdated(pending);
  }, COALESCE_WINDOW_MS);
  return true;
};

/**
 * Handles a `whitespace-mode` event: the server's whitespace mode changed.
 * Adopts the server's mode and invalidates session/views/marks queries.
 */
export const handleWhitespaceModeChanged = (
  data: string,
  currentQueryClient = queryClient,
): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = whitespaceModeChangedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  bumpModeGen();
  adoptMode(parsed.data.mode);
  for (const query of currentQueryClient.getQueryCache().findAll({ queryKey: ["session"] })) {
    const [, key] = query.queryKey;
    const ref = typeof key === "string" ? parsePrRefKey(key) : null;
    if (!ref) continue;
    refetchSession(currentQueryClient, ref, { views: true });
    invalidateMarks(ref);
  }
  return true;
};

/**
 * Handles `review-published`: a review change was published to the PR's ledger.
 * The event carries the PR's stamp { epoch, revision }.
 * - Same epoch: raises needAll(pr, stamp.revision).
 * - Higher epoch: raises needAll(pr, "fresh") (and seeEpoch notifies owner change).
 * - Lower epoch: ignored.
 */
export const handleReviewPublished = (data: string): boolean => {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return false;
  }
  const parsed = reviewPublishedEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const { owner, repo, number, stamp } = parsed.data;
  const pr: PrRefPayload = { owner, repo, number };
  const status = seeEpoch(pr, stamp.epoch);
  if (status === "same") {
    needAll(pr, stamp.revision);
  } else if (status === "higher") {
    needAll(pr, "fresh");
  }
  return true;
};

/**
 * Rechecks each open tab's review records after a reconnect: `onScreen`
 * first, then the others one at a time, raising needs via `recheckReviewRecords`.
 */
const recheckTabs = async (
  onScreen: PrRefPayload | null,
  tabs: readonly PrRefPayload[],
): Promise<void> => {
  const rest = onScreen ? tabs.filter((tab) => prTabKey(tab) !== prTabKey(onScreen)) : tabs;
  for (const tab of onScreen ? [onScreen, ...rest] : rest) await recheckReviewRecords(tab);
};

/** A `merge-operation` event's payload: the server's own derived op (§3.6). */
const parseMergeOperation = (data: string): MergeOperationView =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own event payload
  JSON.parse(data) as MergeOperationView;
export const handleEventsOpen = (currentQueryClient = queryClient, reconnect = true): void => {
  resetEventsCoalescingForTests();
  // Events sent while the stream was down are gone; annotations are
  // event-driven, so re-ask all of them rather than keep what may be stale.
  // Not on the stream's FIRST open: nothing was missed, and the queries are
  // loading anyway — re-asking would fetch every one of them twice.
  if (reconnect) {
    void currentQueryClient.invalidateQueries({ queryKey: ["check-annotations"] });
    void currentQueryClient.invalidateQueries({ queryKey: ["dependency-changes"] });
  }
  const { pr, scope, tabs } = useUi.getState();
  // Any review-changed event missed while offline is recovered on reconnect for all open tabs.
  if (reconnect) {
    for (const tab of tabs) {
      void currentQueryClient.invalidateQueries({ queryKey: reviewKey(tab) });
    }
    if (pr && !tabs.some((t) => prTabKey(t) === prTabKey(pr))) {
      void currentQueryClient.invalidateQueries({ queryKey: reviewKey(pr) });
    }
  }
  if (currentQueryClient !== queryClient) {
    if (reconnect) rereadCachedSessions(currentQueryClient, { kind: "reconnect" });
    return;
  }
  if (reconnect) void recheckTabs(pr, tabs);
  if (!pr) return;
  // A merge operation may have settled while the stream was down: its event is
  // gone, so the box re-reads the persisted operations (async-merge spec §3.6).
  if (reconnect) {
    void currentQueryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    void currentQueryClient.invalidateQueries({ queryKey: mergeOperationsKey(pr) });
  }
  const session = currentQueryClient.getQueryData<SessionPayload>(sessionKey(pr));
  if (!session) return;
  void currentQueryClient.invalidateQueries({
    queryKey: movesKey(pr, scope),
  });
  if (currentQueryClient.getQueryCache().find({ queryKey: movedSinceReviewKey(pr) })) {
    void currentQueryClient.invalidateQueries({
      queryKey: movedSinceReviewKey(pr),
    });
  }
};

/**
 * Opens a single EventSource stream on GET /api/events per session.
 * Subscribes to move-index-updated events and invalidates the moves query on match.
 * Reconnects automatically and refetches on connect/reconnect.
 */
export const usePurrEvents = (url = `/api/events?window=${windowId}`): void => {
  useEffect(() => {
    if (typeof EventSource === "undefined") return undefined;

    const es = new EventSource(url);
    const stopPresence = startPresence();
    const stopReaction = installViewReaction(queryClient, scopeViewMoved);
    const stopOwner = installOwnerListener();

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

    const onRecordsMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleReviewRecordsUpdated(e.data);
      }
    };

    const onReviewPublished = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleReviewPublished(e.data);
      }
    };

    const onHello = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleEventsHello(e.data);
    };

    const onLastReviewMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleLastReviewChanged(e.data);
    };

    const onReviewChangedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleReviewChanged(e.data);
    };

    const onSinceMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleScopeBaselineChanged(e.data);
      }
    };

    const onWhitespaceModeMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleWhitespaceModeChanged(e.data, queryClient);
      }
    };

    let opened = false;
    const onOpen = (): void => {
      // A restarted server holds no leases: tell it again what this window shows.
      if (opened) resendPresence();
      handleEventsOpen(queryClient, opened);
      opened = true;
    };

    const onMergeOperation = (event: MessageEvent<string>): void => {
      settleMergeOperation(parseMergeOperation(event.data));
    };

    es.addEventListener("merge-operation", onMergeOperation);
    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("check-annotations-updated", onAnnotationsMessage);
    es.addEventListener("review-records-updated", onRecordsMessage);
    es.addEventListener("review-published", onReviewPublished);
    es.addEventListener("scope-baseline-changed", onSinceMessage);
    es.addEventListener("last-review-changed", onLastReviewMessage);
    es.addEventListener("whitespace-mode", onWhitespaceModeMessage);
    es.addEventListener("review-changed", onReviewChangedMessage);
    es.addEventListener("hello", onHello);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("merge-operation", onMergeOperation);
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("check-annotations-updated", onAnnotationsMessage);
      es.removeEventListener("review-records-updated", onRecordsMessage);
      es.removeEventListener("review-published", onReviewPublished);
      es.removeEventListener("scope-baseline-changed", onSinceMessage);
      es.removeEventListener("last-review-changed", onLastReviewMessage);
      es.removeEventListener("whitespace-mode", onWhitespaceModeMessage);
      es.removeEventListener("review-changed", onReviewChangedMessage);
      es.removeEventListener("hello", onHello);
      es.removeEventListener("open", onOpen);
      es.close();
      stopPresence();
      stopReaction();
      stopOwner();
    };
  }, [url]);
};
