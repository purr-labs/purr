import { useEffect } from "react";
import {
  moveIndexUpdatedEventSchema,
  type MoveIndexUpdatedEvent,
  type SessionPayload,
} from "@purr/api-types";
import { sameScope } from "@purr/scope";
import { queryClient } from "../queryClient.ts";
import { movesKey, sessionKey } from "../queries.ts";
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

export const resetEventsCoalescingForTests = (): void => {
  if (coalesceTimer !== null) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  pendingInvalidation = null;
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
 * Refetches moves for the currently viewed scope when the stream opens or reconnects.
 */
export const handleEventsOpen = (currentQueryClient = queryClient): void => {
  resetEventsCoalescingForTests();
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

    const onOpen = (): void => {
      handleEventsOpen();
    };

    es.addEventListener("move-index-updated", onMessage);
    es.addEventListener("open", onOpen);

    return () => {
      resetEventsCoalescingForTests();
      es.removeEventListener("move-index-updated", onMessage);
      es.removeEventListener("open", onOpen);
      es.close();
    };
  }, [url]);
};
