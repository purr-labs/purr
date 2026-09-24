import { useEffect } from "react";
import {
  checkAnnotationsUpdatedEventSchema,
  moveIndexUpdatedEventSchema,
  type MoveIndexUpdatedEvent,
  type PrRefPayload,
  type SessionPayload,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import { queryClient } from "../queryClient.ts";
import { checkAnnotationsPrefix, movesKey, sessionKey } from "../queries.ts";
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

    let opened = false;
    const onOpen = (): void => {
      handleEventsOpen(queryClient, opened);
      opened = true;
    };

    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("check-annotations-updated", onAnnotationsMessage);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("check-annotations-updated", onAnnotationsMessage);
      es.removeEventListener("open", onOpen);
      es.close();
    };
  }, [url]);
};
