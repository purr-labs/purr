import {
  launchKey,
  identityPrefix,
  isArea,
  keyPr,
  repoMovesPrefix,
  repoSymbolsPrefix,
  statusKey,
  symbolsPrefix,
  usageKey,
} from "../queries/keys.ts";
import { invalidateArtifactLists } from "../queries/artifacts.ts";
import { useEffect } from "react";
import {
  checkAnnotationsUpdatedEventSchema,
  formattingUpdatedEventSchema,
  moveIndexUpdatedEventSchema,
  lastReviewChangedEventSchema,
  reviewChangedEventSchema,
  statusChangedEventSchema,
  reviewPublishedEventSchema,
  reviewRecordsUpdatedEventSchema,
  scopeBaselineChangedEventSchema,
  type MergeOperationView,
  whitespaceModeChangedEventSchema,
  snapshotChangedEventSchema,
  prActingEventSchema,
  aiChangedEventSchema,
  type LaunchPayload,
  type MoveIndexUpdatedEvent,
  type PrLocated,
  type RangeViewPayload,
  type SessionPayload,
  type WhitespaceMode,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import { recheckReviewRecords, reviewRecordsUpdated, scopeViewMoved } from "../actions.ts";
import {
  checkAnnotationsPrefix,
  commitChecksPrefix,
  dependencyChangesPrefix,
  invalidateMarks,
  mergeBoxKey,
  mergeOperationsKey,
  movedSinceReviewQuery,
  movesQuery,
  openRangeScopes,
  prKey,
  rangeViewQuery,
  reviewKey,
  searchPrefix,
} from "../queries.ts";
import { sessionQuery } from "../queries/session.ts";
import {
  hasActingAnswer,
  rereadUnansweredGuesses,
  staleActingOnceRead,
} from "../queries/acting.ts";
import { rereadAiConversations, rereadAiPlaces, rereadWalkthroughs } from "../queries/ai.ts";
import { processAnnounced, severalAccounts } from "./hostRevisions.ts";
import { rereadHostAfterChange, rereadHosts } from "../queries/hosts.ts";
import { launchIsOf, rereadLaunch } from "../queries/launch.ts";
import { adoptMode, bumpModeGen } from "./whitespaceMode.ts";

import { installOwnerListener, seeEpoch } from "./reviewOwners.ts";
import { need, needAll } from "./reviewDemand.ts";
import { queryClient } from "../queryClient.ts";
import { onSnapshotChanged } from "../queries/snapshot.ts";
import { installViewReaction } from "./viewReaction.ts";
import { settleMergeOperation } from "./mergeOperations.ts";
import { parseScope, type SessionWithRanges } from "./scope.ts";
import { commitTabScope } from "./readScope.tsx";
import { useUi } from "../store.ts";
import { resendPresence, startPresence, windowId } from "./presence.ts";
import { isPrRepo, isScopeHost, readScopeKey, type ReadScope } from "./prRef.ts";

import type { PrTab } from "./prRef.ts";
const cachedSessionPrs = (): PrLocated[] =>
  queryClient
    .getQueryCache()
    .findAll({ predicate: (query) => isArea(query.queryKey, "session") })
    .flatMap((query) => {
      const locator = keyPr(query.queryKey);
      return locator === null ? [] : [{ locator }];
    });

const isSamePr = (a: PrLocated, b: PrLocated): boolean => a.locator === b.locator;

const getSessionData = (ref: PrLocated): SessionPayload | undefined =>
  queryClient.getQueryData(sessionQuery(ref).queryKey);

const refetchSession = (ref: PrLocated, { views = true }: { views?: boolean } = {}): void => {
  if (views) needAll(ref, "fresh");
  else need(ref, { kind: "session" }, "fresh");
};

/**
 * Validates whether an incoming move-index-updated event matches the
 * scope currently being viewed in the UI.
 * Matches on the scope string using @purr/scope sameScope rather than
 * comparing resolved revisions, which can disagree across boundary.
 */
export const isCurrentScopeMatch = (
  payload: MoveIndexUpdatedEvent,
  pr: PrLocated | null,
  scope: string,
  session: SessionPayload | undefined,
): boolean => {
  if (!pr || !session) return false;
  if (payload.locator !== pr.locator) return false;
  return sameScope(payload.scope, scope);
};

/**
 * Coalescing window for rapid checkpoint bursts (milliseconds).
 * 50ms is ~3 frames at 60Hz — long enough to absorb rapid checkpoint bursts emitted
 * within milliseconds on a fast detection pass, and short enough (<100ms perceptual threshold)
 * that a lone update applies promptly with zero perceivable delay.
 */
export const COALESCE_WINDOW_MS = 50;

interface CoalescingState {
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  pendingMoveActions: Map<string, () => void>;
  annotationsCoalesceTimer: ReturnType<typeof setTimeout> | null;
  pendingAnnotationPrs: Map<string, PrLocated>;
  recordsCoalesceTimer: ReturnType<typeof setTimeout> | null;
  pendingRecordsPrs: Map<string, PrLocated>;
  sinceCoalesceTimers: Map<string, ReturnType<typeof setTimeout>>;
}

const coalescing: CoalescingState = {
  coalesceTimer: null,
  pendingMoveActions: new Map(),
  annotationsCoalesceTimer: null,
  pendingAnnotationPrs: new Map(),
  recordsCoalesceTimer: null,
  pendingRecordsPrs: new Map(),
  sinceCoalesceTimers: new Map(),
};

const getCoalescingState = (): CoalescingState => coalescing;

export const resetEventsCoalescingForTests = (): void => {
  const s = coalescing;
  if (s.coalesceTimer !== null) {
    clearTimeout(s.coalesceTimer);
    s.coalesceTimer = null;
  }
  s.pendingMoveActions.clear();
  if (s.annotationsCoalesceTimer !== null) {
    clearTimeout(s.annotationsCoalesceTimer);
    s.annotationsCoalesceTimer = null;
  }
  s.pendingAnnotationPrs.clear();
  if (s.recordsCoalesceTimer !== null) {
    clearTimeout(s.recordsCoalesceTimer);
    s.recordsCoalesceTimer = null;
  }
  s.pendingRecordsPrs.clear();
  for (const timer of s.sinceCoalesceTimers.values()) clearTimeout(timer);
  s.sinceCoalesceTimers.clear();
};

/**
 * An event's payload, or `null` when the data is not JSON or not the shape
 * `schema` describes: an SSE payload is untrusted input.
 */
const parseEvent = <T>(schema: { parse: (input: unknown) => T }, data: string): T | null => {
  try {
    return schema.parse(JSON.parse(data));
  } catch {
    return null;
  }
};

/** Whether an event about a repo is about the one `commit` is shown in, on its server. */
const isCommitRepo = (
  event: { host?: string; repoPath: string },
  commit: { scope?: ReadScope; repoPath: string },
): boolean => isPrRepo(event, commit.repoPath) && isScopeHost(commitTabScope(commit), event.host);

/**
 * Handles incoming `move-index-updated` event.
 * Validates payload against the shared zod schema, verifies scope match via sameScope,
 * coalesces rapid bursts and invalidates the moves query so it refetches.
 */
const scheduleMoveCoalesceFlush = (s: CoalescingState): void => {
  if (s.coalesceTimer !== null) clearTimeout(s.coalesceTimer);
  s.coalesceTimer = setTimeout(() => {
    s.coalesceTimer = null;
    const actions = Array.from(s.pendingMoveActions.values());
    s.pendingMoveActions.clear();
    for (const run of actions) run();
  }, COALESCE_WINDOW_MS);
};

export const handleMoveIndexUpdated = (data: string): boolean => {
  const payload = parseEvent(moveIndexUpdatedEventSchema, data);
  if (!payload) return false;

  const { activeCommit, pr, scope } = useUi.getState();
  if (payload.locator === null && activeCommit) {
    const commitMatches =
      isCommitRepo(payload, activeCommit) &&
      (payload.head === activeCommit.oid ||
        payload.head.startsWith(activeCommit.oid) ||
        activeCommit.oid.startsWith(payload.head));
    if (!commitMatches) return false;
    const { repoPath, oid } = activeCommit;
    const commitScope = commitTabScope(activeCommit);
    const s = getCoalescingState();
    s.pendingMoveActions.set(`repo:${readScopeKey(commitScope)}:${repoPath}@${oid}`, () => {
      void queryClient.invalidateQueries({ queryKey: repoMovesPrefix(commitScope, repoPath, oid) });
      if (
        queryClient
          .getQueryCache()
          .find({ queryKey: repoSymbolsPrefix(commitScope, repoPath, oid), exact: false }) !==
        undefined
      ) {
        void queryClient.invalidateQueries({
          queryKey: repoSymbolsPrefix(commitScope, repoPath, oid),
        });
      }
    });
    scheduleMoveCoalesceFlush(s);
    return true;
  }
  if (!pr) return false;

  const session = getSessionData(pr);
  const scopeMatches = isCurrentScopeMatch(payload, pr, scope, session);
  const isHeadScope = payload.locator === pr.locator && sameScope(payload.scope, "head");

  if (!scopeMatches && !isHeadScope) {
    return false;
  }

  const snapshotId = session?.snapshotId ?? "unbound";
  const eventWs: WhitespaceMode = payload.mode ?? "shown";
  const prId = pr.locator;
  const s = getCoalescingState();

  if (scopeMatches) {
    const targetPr = pr;
    const targetScope = scope;
    s.pendingMoveActions.set(`pr:${prId}:${snapshotId}:${targetScope}:${eventWs}`, () => {
      void queryClient.invalidateQueries({
        queryKey: movesQuery(targetPr, snapshotId, targetScope, eventWs).queryKey,
        exact: true,
      });
      if (
        queryClient
          .getQueryCache()
          .find({ queryKey: symbolsPrefix(targetPr, snapshotId, targetScope), exact: false }) !==
        undefined
      ) {
        void queryClient.invalidateQueries({
          queryKey: symbolsPrefix(targetPr, snapshotId, targetScope),
        });
      }
      // A walkthrough tells where the change went, moved code with it.
      void rereadWalkthroughs(queryClient, targetPr);
    });
  }

  if (isHeadScope) {
    const targetPr = pr;
    s.pendingMoveActions.set(`since:${prId}:${snapshotId}`, () => {
      if (
        queryClient.getQueryData(movedSinceReviewQuery(targetPr, snapshotId).queryKey) !== undefined
      ) {
        void queryClient.invalidateQueries({
          queryKey: movedSinceReviewQuery(targetPr, snapshotId).queryKey,
          exact: true,
        });
      }
    });
  }

  scheduleMoveCoalesceFlush(s);
  return true;
};

/**
 * Handles incoming `formatting-updated` event by invalidating the current
 * scope's symbols queries so formatting-only hunk notes refresh once the
 * background worker job lands.
 */
export const handleFormattingUpdated = (data: string): boolean => {
  const payload = parseEvent(formattingUpdatedEventSchema, data);
  if (!payload) return false;

  const { activeCommit, pr, scope } = useUi.getState();
  if (payload.locator === null && activeCommit) {
    if (!isCommitRepo(payload, activeCommit)) return false;
    const scopeOid = payload.scope.startsWith("commit:") ? payload.scope.slice(7) : payload.scope;
    if (
      scopeOid !== activeCommit.oid &&
      !scopeOid.startsWith(activeCommit.oid) &&
      !activeCommit.oid.startsWith(scopeOid)
    ) {
      return false;
    }
    const queryKey = repoSymbolsPrefix(
      commitTabScope(activeCommit),
      activeCommit.repoPath,
      activeCommit.oid,
      payload.path,
    );
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
    return true;
  }
  if (!pr || payload.locator !== pr.locator) return false;
  if (!sameScope(payload.scope, scope)) {
    return false;
  }

  const session = getSessionData(pr);
  const snapshotId = session?.snapshotId ?? "unbound";
  const queryKey = symbolsPrefix(pr, snapshotId, scope, payload.path);
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
  return true;
};

/**
 * Handles a `check-annotations-updated` event: validates it, then invalidates
 * that PR's annotations — whichever PR it is, not just the one on screen. The
 * queries never go stale on their own (the server owns freshness), so a tab in
 * the background would otherwise come back showing annotations from before its
 * checks finished. Bursts coalesce per PR within the window.
 */
export const handleCheckAnnotationsUpdated = (data: string): boolean => {
  const event = parseEvent(checkAnnotationsUpdatedEventSchema, data);
  if (!event) return false;
  const { locator } = event;
  const ref: PrLocated = { locator };
  const s = getCoalescingState();
  s.pendingAnnotationPrs.set(locator, ref);

  if (s.annotationsCoalesceTimer !== null) clearTimeout(s.annotationsCoalesceTimer);
  s.annotationsCoalesceTimer = setTimeout(() => {
    s.annotationsCoalesceTimer = null;
    const refs = [...s.pendingAnnotationPrs.values()];
    s.pendingAnnotationPrs.clear();
    for (const pending of refs) {
      void queryClient.invalidateQueries({ queryKey: checkAnnotationsPrefix(pending) });
      if (
        queryClient
          .getQueryCache()
          .find({ queryKey: commitChecksPrefix(pending), exact: false }) !== undefined
      ) {
        void queryClient.invalidateQueries({ queryKey: commitChecksPrefix(pending) });
      }
    }
  }, COALESCE_WINDOW_MS);
  return true;
};

/** The coalescing map's key for one (PR, since scope) pair. */
const sinceCoalesceKey = (ref: PrLocated, scope: string): string => `${prKey(ref)}\u0000${scope}`;

/** Every view query of `ref`, with its data (undefined while its first fetch is in flight). */
const viewQueriesOf = (
  ref: PrLocated,
  targetScope?: string,
): { scope: string; view: RangeViewPayload | undefined }[] => {
  const session = getSessionData(ref);
  if (!session) return [];
  const scopes = new Set<string>();
  if (targetScope) scopes.add(targetScope);
  for (const rev of session.sinceRevs ?? []) scopes.add(`since:${rev}`);
  for (const c of session.commits ?? []) scopes.add(c.oid);
  for (const scope of openRangeScopes(ref)) scopes.add(scope);
  const sessionRanges = (session as SessionWithRanges).ranges;
  if (sessionRanges) {
    for (const scope of Object.keys(sessionRanges)) scopes.add(scope);
  }
  const snapshotId = session.snapshotId ?? "unbound";
  const ws = session.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  const result: { scope: string; view: RangeViewPayload | undefined }[] = [];
  for (const scope of scopes) {
    const def = rangeViewQuery(ref, snapshotId, scope, ws);
    const state = queryClient.getQueryState(def.queryKey);
    const view = queryClient.getQueryData(def.queryKey) ?? sessionRanges?.[scope];
    if (view !== undefined) {
      result.push({ scope, view });
    } else if (state !== undefined && state.fetchStatus === "fetching") {
      result.push({ scope, view: undefined });
    }
  }
  return result;
};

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
export const handleLastReviewChanged = (data: string): boolean => {
  const event = parseEvent(lastReviewChangedEventSchema, data);
  if (!event) return false;
  const { locator, anchor } = event;
  const ref: PrLocated = { locator };
  // A PR this client never asked for has nothing to update.
  const state = queryClient.getQueryState(sessionQuery(ref).queryKey);
  if (state === undefined) return true;
  const session = getSessionData(ref);
  const reread = rereadFor(session, { kind: "last-review", anchor });
  if (reread) refetchSession(ref, reread);
  return true;
};

/** Whether `ref` is the active PR or one of the open tabs. */
const hasOpenTab = (ref: PrLocated): boolean => {
  const key = ref.locator;
  const { tabs, pr } = useUi.getState();
  return tabs.some((t) => t.locator === key) || (pr !== null && pr.locator === key);
};

/**
 * Handles `review-changed`: the server updated or marked stale a PR's review data.
 * If the client currently has a tab open for that PR, invalidates its review query
 * so it refetches while keeping existing data on screen.
 */
export const handleReviewChanged = (data: string): boolean => {
  const event = parseEvent(reviewChangedEventSchema, data);
  if (!event) return false;
  const { locator } = event;
  const ref: PrLocated = { locator };
  if (!hasOpenTab(ref)) return true;
  void queryClient.invalidateQueries({ queryKey: reviewKey(ref) });
  return true;
};

/** Whether the landing data this window holds offers the change `locator` names. */
const offersChange = (locator: string): boolean =>
  queryClient
    .getQueryData<LaunchPayload>(launchKey)
    ?.localChanges.some((offer) => offer.ref.locator === locator) === true;

/**
 * Handles `status-changed`: a poll saw the PR move upstream, or a local change was replaced by
 * another. Marks an open tab's status query stale so the drift dot and toast follow at once
 * instead of at the next status poll, and reads the landing data again when it offers the change,
 * so an offer names what the server offers now.
 */
export const handleStatusChanged = (data: string): boolean => {
  const event = parseEvent(statusChangedEventSchema, data);
  if (!event) return false;
  const { locator } = event;
  const ref: PrLocated = { locator };
  if (offersChange(locator)) void rereadLaunch();
  if (!hasOpenTab(ref)) return true;
  void queryClient.invalidateQueries({ queryKey: statusKey(ref) });
  // A moved PR may have new artifact versions: both lists read again (never a version's content).
  void invalidateArtifactLists(ref);
  return true;
};

/**
 * Reads the tab strip's titles again when one of `refs` is open with no acting answer yet: that tab
 * shows only what they say of it. A read in flight may have been answered before the change, and
 * TanStack joins a first one rather than asking again, so it is cancelled.
 */
const rereadTitlesIfUnanswered = (refs: readonly PrLocated[]): void => {
  if (!refs.some((ref) => hasOpenTab(ref) && !hasActingAnswer(ref))) return;
  const titles = { queryKey: identityPrefix() };
  void queryClient.cancelQueries(titles);
  void queryClient.invalidateQueries(titles);
};

/**
 * Does what a `pr-acting` of each of the open `refs` would have: the page asks for the titles and
 * for the acting answer of the tab in view before its event stream is open, and what the server
 * told in between went to nobody.
 */
const recoverPrActing = (refs: readonly PrLocated[]): void => {
  rereadTitlesIfUnanswered(refs);
  for (const ref of refs) void staleActingOnceRead(ref);
};

/**
 * Handles `pr-acting`: the identity a PR's tab acts as changed on the server
 * (a switch from another window, a re-route, a migration, an identity's
 * needs-authorising orgs, or its background reads moving to another identity).
 * Re-reads that PR's acting answer when this window has one; its views follow
 * the answer. An open tab with no answer yet (restored, never opened) shows
 * only its tab strip entry, so the tab strip identities are read again, as
 * the server now reads that PR. An open Settings re-reads the servers' accounts
 * too: a reach change publishes only `pr-acting`, and Settings lists each
 * identity's needs-authorising orgs.
 */
export const handlePrActing = (data: string): boolean => {
  const event = parseEvent(prActingEventSchema, data);
  if (!event) return false;
  const ref: PrLocated = { locator: event.locator };
  void staleActingOnceRead(ref);
  rereadTitlesIfUnanswered([ref]);
  if (useUi.getState().activeModal === "settings") {
    rereadHosts();
    void queryClient.invalidateQueries({ queryKey: usageKey() });
  }
  return true;
};

/** Handles `ai-changed`: a change's conversations with AI are read again where they are shown. */
export const handleAiChanged = (data: string): boolean => {
  const event = parseEvent(aiChangedEventSchema, data);
  if (!event) return false;
  void rereadAiConversations(event.locator);
  return true;
};

/**
 * Handles `auth-changed`: what one server says of its accounts (identities, the "you" set with its
 * team memberships, any account's revision) changed, so it is read again, and no other.
 */
export const handleAuthChanged = (data: string): void => {
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }
  if (typeof event !== "object" || event === null || !("host" in event)) return;
  if (typeof event.host !== "string") return;
  // A read that can't be made now is made by the next poll.
  rereadHostAfterChange(event.host).catch(() => {});
};

/** Handles `hosts-changed`: more is known of the servers, or of what purr was started on. */
export const handleHostsChanged = (): void => {
  void rereadLaunch();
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
export const handleScopeBaselineChanged = (data: string): boolean => {
  const event = parseEvent(scopeBaselineChangedEventSchema, data);
  if (!event) return false;
  const { locator, scope, resolution } = event;
  const ref: PrLocated = { locator };
  const key = sinceCoalesceKey(ref, scope);
  const s = getCoalescingState();
  const existing = s.sinceCoalesceTimers.get(key);
  if (existing !== undefined) clearTimeout(existing);
  s.sinceCoalesceTimers.set(
    key,
    setTimeout(() => {
      s.sinceCoalesceTimers.delete(key);
      // Search may have read this scope with no range view of its own (a
      // revision chosen only in the search panel), so it is refreshed for
      // every baseline move of the PR.
      void queryClient.invalidateQueries({ queryKey: searchPrefix(ref) });
      // So may AI, for a question about a range that is not loaded.
      void rereadAiPlaces(ref);
      const target = parseScope(scope);
      const session = getSessionData(ref);
      if (target?.kind === "commit") {
        const view = session?.commits?.find((c) => c.oid === target.oid);
        if (view?.resolution !== resolution) refetchSession(ref);
        return;
      }
      const reviewed = target?.kind === "since" ? target.oid : null;
      const views = viewQueriesOf(ref, scope);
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
        need(ref, { kind: "range", scope: each }, "fresh");
      }
      const lastReviewMoved =
        reviewed !== null &&
        session?.lastReview?.reviewedOid === reviewed &&
        (stale.length > 0 || matching.length === 0);
      // The views this event names are asked above; the session is asked for
      // its own summary of the review.
      if (lastReviewMoved) {
        need(ref, { kind: "session" }, "fresh");
      }
      if (reviewed !== null) {
        void queryClient.invalidateQueries({ queryKey: checkAnnotationsPrefix(ref) });
        void queryClient.invalidateQueries({ queryKey: dependencyChangesPrefix(ref) });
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
export const rereadCachedSessions = (reason: StaleReason): void => {
  const onScreen = useUi.getState().pr;
  const onScreenKey = onScreen ? prKey(onScreen) : null;
  const prs = cachedSessionPrs();
  const sorted = prs.toSorted((a, b) => {
    const aKey = prKey(a);
    const bKey = prKey(b);
    if (aKey === onScreenKey) return -1;
    if (bKey === onScreenKey) return 1;
    return 0;
  });

  for (const ref of sorted) {
    const reread = rereadFor(getSessionData(ref), reason);
    if (reread) {
      if (reread.views) {
        needAll(ref, "fresh");
        void rereadAiPlaces(ref);
      } else {
        need(ref, { kind: "session" }, "fresh");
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
 * provisional ones already are, on every reconnect. The launch, and the
 * accounts with it, are read again unless they are this process's.
 */
export const handleEventsHello = (data: string): void => {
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
  processAnnounced(bootId);
  if (!launchIsOf(bootId)) void rereadLaunch();
  if (!restarted) return;
  rereadCachedSessions({ kind: "restart" });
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
  const event = parseEvent(reviewRecordsUpdatedEventSchema, data);
  if (!event) return false;
  const { locator } = event;
  const ref: PrLocated = { locator };
  const s = getCoalescingState();
  s.pendingRecordsPrs.set(locator, ref);

  if (s.recordsCoalesceTimer !== null) clearTimeout(s.recordsCoalesceTimer);
  s.recordsCoalesceTimer = setTimeout(() => {
    s.recordsCoalesceTimer = null;
    const refs = [...s.pendingRecordsPrs.values()];
    s.pendingRecordsPrs.clear();
    for (const pending of refs) {
      void reviewRecordsUpdated(pending);
    }
  }, COALESCE_WINDOW_MS);
  return true;
};

/**
 * Handles a `whitespace-mode` event: the server's whitespace mode changed.
 * Adopts the server's mode and invalidates session/views/marks queries.
 */
export const handleWhitespaceModeChanged = (data: string): boolean => {
  const event = parseEvent(whitespaceModeChangedEventSchema, data);
  if (!event) return false;
  bumpModeGen();
  adoptMode(event.mode);
  for (const ref of cachedSessionPrs()) {
    refetchSession(ref, { views: true });
    invalidateMarks(ref);
    if (
      queryClient.getQueryCache().find({ queryKey: symbolsPrefix(ref), exact: false }) !== undefined
    ) {
      void queryClient.invalidateQueries({
        queryKey: symbolsPrefix(ref),
      });
    }
  }
  return true;
};

/**
 * Handles `review-published`: a review change was published to the PR's ledger.
 * The event carries the PR's stamp { epoch, revision }.
 * A current or newer epoch raises the stamped revision; older epochs are ignored.
 */
export const handleReviewPublished = (data: string): boolean => {
  const event = parseEvent(reviewPublishedEventSchema, data);
  if (!event) return false;
  const { locator, stamp } = event;
  const pr: PrLocated = { locator };
  const status = seeEpoch(pr, stamp.epoch, stamp.revision);
  if (status !== "lower") {
    needAll(pr, stamp.revision, stamp.epoch);
  }
  return true;
};

/**
 * Rechecks each open tab's review records after a reconnect: `onScreen`
 * first, then the others one at a time, raising needs via `recheckReviewRecords`.
 */
const recheckTabs = async (onScreen: PrTab | null, tabs: readonly PrTab[]): Promise<void> => {
  const rest = onScreen ? tabs.filter((tab) => tab.locator !== onScreen.locator) : tabs;
  for (const tab of onScreen ? [onScreen, ...rest] : rest) {
    await recheckReviewRecords(tab);
  }
};

/**
 * Handles a `snapshot-changed` SSE message, marking elsewhere on snapshot mismatch.
 */
export const handleSnapshotChanged = (rawData: string): boolean => {
  const event = parseEvent(snapshotChangedEventSchema, rawData);
  if (!event) return false;
  onSnapshotChanged(event);
  return true;
};

/** A `merge-operation` event's payload: the server's own derived op (§3.6). */
const parseMergeOperation = (data: string): MergeOperationView =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own event payload
  JSON.parse(data) as MergeOperationView;
export const handleEventsOpen = (reconnect = true): void => {
  resetEventsCoalescingForTests();
  // A restarted server lost its bindings: re-learn tabs with an unanswered
  // notice (guess or re-route) sooner (an optimisation; their reads name no
  // identity anyway, and a write on an unrouted PR routes first).
  if (reconnect) void rereadUnansweredGuesses();
  // What was told of the servers and the launch while no stream was open is gone, also what was
  // told between the page's first answer and the stream's first opening.
  const launchRead = rereadLaunch();
  // Events sent while the stream was down are gone; annotations are
  // event-driven, so re-ask all of them rather than keep what may be stale.
  // Not on the stream's FIRST open: these two miss nothing then, and are
  // loading anyway — re-asking would fetch every one of them twice.
  if (reconnect) {
    void queryClient.invalidateQueries({
      predicate: (query) => isArea(query.queryKey, "annotations"),
    });
    void queryClient.invalidateQueries({
      predicate: (query) => isArea(query.queryKey, "dependency-changes"),
    });
    void rereadAiConversations();
  }
  const { activeCommit, hideWhitespace, pr, scope, tabs } = useUi.getState();
  if (activeCommit) {
    void queryClient.invalidateQueries({
      queryKey: repoMovesPrefix(
        commitTabScope(activeCommit),
        activeCommit.repoPath,
        activeCommit.oid,
      ),
    });
  }
  const cachedPrs = cachedSessionPrs();
  const openPrs = pr ? [pr, ...tabs.filter((t) => t.locator !== pr.locator)] : tabs;
  const applicablePrs = openPrs.filter((tab) => cachedPrs.some((cached) => isSamePr(cached, tab)));

  if (reconnect) {
    for (const tab of openPrs) {
      void queryClient.invalidateQueries({ queryKey: reviewKey(tab) });
    }
    for (const ref of applicablePrs) {
      void queryClient.invalidateQueries({ queryKey: mergeBoxKey(ref) });
      void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
    }
    const onScreen = pr && applicablePrs.some((p) => isSamePr(p, pr)) ? pr : null;
    void recheckTabs(onScreen, applicablePrs);
  } else {
    // With one account none of them can have moved, and nothing is asked. How many there are is
    // known once the launch is read again: a server may have been loading when the page last asked.
    void launchRead.then(() => {
      if (severalAccounts()) recoverPrActing(openPrs);
    });
  }

  if (pr && applicablePrs.some((p) => isSamePr(p, pr))) {
    const session = getSessionData(pr);
    if (!session) return;
    const snapshotId = session.snapshotId ?? "unbound";
    const ws: WhitespaceMode = hideWhitespace ? "hidden" : "shown";
    void queryClient.invalidateQueries({
      queryKey: movesQuery(pr, snapshotId, scope, ws).queryKey,
      exact: true,
    });
    void rereadWalkthroughs(queryClient, pr);
    if (queryClient.getQueryData(movedSinceReviewQuery(pr, snapshotId).queryKey) !== undefined) {
      void queryClient.invalidateQueries({
        queryKey: movedSinceReviewQuery(pr, snapshotId).queryKey,
        exact: true,
      });
    }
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
    const stopReaction = installViewReaction(scopeViewMoved);
    const stopOwner = installOwnerListener();

    const onSnapshotChangedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleSnapshotChanged(e.data);
      }
    };

    const onMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleMoveIndexUpdated(e.data);
      }
    };

    const onFormattingUpdatedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleFormattingUpdated(e.data);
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

    const onStatusChangedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleStatusChanged(e.data);
    };

    const onPrActingMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handlePrActing(e.data);
    };

    const onAiChangedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleAiChanged(e.data);
    };

    const onAuthChangedMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") handleAuthChanged(e.data);
    };

    const onHostsChangedMessage = (): void => handleHostsChanged();

    const onSinceMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleScopeBaselineChanged(e.data);
      }
    };

    const onWhitespaceModeMessage = (e: Event): void => {
      if ("data" in e && typeof e.data === "string") {
        handleWhitespaceModeChanged(e.data);
      }
    };

    let opened = false;
    const onOpen = (): void => {
      // A restarted server holds no leases: tell it again what this window shows.
      if (opened) resendPresence();
      handleEventsOpen(opened);
      opened = true;
    };

    const onMergeOperation = (event: MessageEvent<string>): void => {
      settleMergeOperation(parseMergeOperation(event.data));
    };

    es.addEventListener("merge-operation", onMergeOperation);
    es.addEventListener("snapshot-changed", onSnapshotChangedMessage);
    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("formatting-updated", onFormattingUpdatedMessage);
    es.addEventListener("check-annotations-updated", onAnnotationsMessage);
    es.addEventListener("review-records-updated", onRecordsMessage);
    es.addEventListener("review-published", onReviewPublished);
    es.addEventListener("scope-baseline-changed", onSinceMessage);
    es.addEventListener("last-review-changed", onLastReviewMessage);
    es.addEventListener("whitespace-mode", onWhitespaceModeMessage);
    es.addEventListener("review-changed", onReviewChangedMessage);
    es.addEventListener("status-changed", onStatusChangedMessage);
    es.addEventListener("pr-acting", onPrActingMessage);
    es.addEventListener("ai-changed", onAiChangedMessage);
    es.addEventListener("auth-changed", onAuthChangedMessage);
    es.addEventListener("hosts-changed", onHostsChangedMessage);
    es.addEventListener("hello", onHello);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("merge-operation", onMergeOperation);
      es.removeEventListener("snapshot-changed", onSnapshotChangedMessage);
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("formatting-updated", onFormattingUpdatedMessage);
      es.removeEventListener("check-annotations-updated", onAnnotationsMessage);
      es.removeEventListener("review-records-updated", onRecordsMessage);
      es.removeEventListener("review-published", onReviewPublished);
      es.removeEventListener("scope-baseline-changed", onSinceMessage);
      es.removeEventListener("last-review-changed", onLastReviewMessage);
      es.removeEventListener("whitespace-mode", onWhitespaceModeMessage);
      es.removeEventListener("review-changed", onReviewChangedMessage);
      es.removeEventListener("status-changed", onStatusChangedMessage);
      es.removeEventListener("pr-acting", onPrActingMessage);
      es.removeEventListener("ai-changed", onAiChangedMessage);
      es.removeEventListener("auth-changed", onAuthChangedMessage);
      es.removeEventListener("hosts-changed", onHostsChangedMessage);
      es.removeEventListener("hello", onHello);
      es.removeEventListener("open", onOpen);
      es.close();
      stopPresence();
      stopReaction();
      stopOwner();
    };
  }, [url]);
};
