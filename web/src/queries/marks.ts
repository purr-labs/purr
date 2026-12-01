import { prApiPath } from "@purr/api-types";
import { useQuery, type DefaultError, type NotifyOnChangeProps } from "@tanstack/react-query";
import { useContext, useMemo, useRef } from "react";
import type { MarksPayload, PrRefPayload, SessionPayload, WhitespaceMode } from "@purr/api-types";
import type { PendingReview } from "../lib/pendingReview.ts";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { SupersededAnswer, adopts } from "../lib/adoption.ts";
import { adoptMode, modeGen } from "../lib/whitespaceMode.ts";
import { queryClient } from "../queryClient.ts";
import { snapshotApi } from "./snapshot.ts";
import { useUi } from "../store.ts";
import {
  composeMarks,
  lineWritesIn,
  marksScopeOf,
  NO_PENDING,
  pendingFor,
  usePendingReview,
} from "../lib/pendingReview.ts";
import {
  reviewGeneration,
  reviewReadInterval,
  tagReviewAnswer,
  shareReviewAnswer,
} from "../lib/reviewDemand.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { marksDisabledKey, marksKey, marksPrefix, prKey } from "./keys.ts";
import {
  extractSessionContext,
  sessionQuery,
  SessionContext,
  useRoutedPr,
  useSnapshotId,
} from "./session.ts";

/* oxlint-disable @tanstack/query/exhaustive-deps -- marksKey normalizes scope */
export const marksQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
): QueryDef<MarksPayload, DefaultError, ReturnType<typeof marksKey>> => {
  const normalizedScope = marksScopeOf(scope);
  return defineQuery({
    class: "resolution",
    account: "local",
    route: "GET marks",
    snapshotId,
    queryKey: marksKey(ref, snapshotId, normalizedScope, ws),
    // This answer carries an ordered owner-ledger stamp.
    refetchInterval: (query) => reviewReadInterval(ref, query),
    structuralSharing: shareReviewAnswer,
    refetchOnMount: (query) => query.state.isInvalidated,
    retry: (failures: number, error: unknown) =>
      (isOwnerChanged(error) ||
        error instanceof SupersededAnswer ||
        error instanceof DiscardedResponseError) &&
      failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    queryFn: async (): Promise<MarksPayload> => {
      const generation = reviewGeneration(ref);
      const modeAtStart = modeGen();
      const fresh = await snapshotApi<MarksPayload>(
        ref,
        `${prApiPath(ref)}/marks${normalizedScope !== "head" ? `?scope=${encodeURIComponent(normalizedScope)}` : ""}`,
        snapshotId,
      );
      adoptMode(fresh.mode, modeAtStart);
      const cached = queryClient.getQueryData<MarksPayload>(
        marksKey(ref, snapshotId, normalizedScope, ws),
      );
      if (adopts(ref, cached, fresh)) return tagReviewAnswer(fresh, generation);
      if (cached !== undefined) return cached;
      throw new SupersededAnswer();
    },
  });
};

export const marksQueryOptions = marksQuery;

/** `scope`'s pending line writes, the same array while they are the same entries. */
export const useLineWritesIn = (
  ref: PrRefPayload | null,
  scope: string,
): readonly PendingReview[] => {
  const pending = usePendingReview(ref);
  const last = useRef<readonly PendingReview[]>(NO_PENDING);
  const writes = lineWritesIn(pending, scope);
  const same =
    writes.length === last.current.length &&
    writes.every((entry, index) => entry === last.current[index]);
  if (!same) last.current = writes.length === 0 ? NO_PENDING : writes;
  return last.current;
};

const MARKS_NOTIFY_PROPS: NotifyOnChangeProps = ["data"];
const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];

export const useMarks = (
  scope: string,
  options?: { enabled?: boolean; session?: SessionPayload },
): { data: MarksPayload | undefined } => {
  const pr = useRoutedPr();
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = options?.session ?? (isMatch ? ctxSession : undefined);
  const isSnapshotEnabled = session === undefined;
  const snapshotOptions = useMemo(() => ({ enabled: isSnapshotEnabled }), [isSnapshotEnabled]);
  const snapshotFromHook = useSnapshotId(session ? null : pr, snapshotOptions);
  const snapshotId = session ? (session.snapshotId ?? "unbound") : snapshotFromHook;
  const normalizedScope = useMemo(() => marksScopeOf(scope), [scope]);
  const hideWhitespace = useUi((s) => s.hideWhitespace);
  const mode: WhitespaceMode = hideWhitespace ? "hidden" : (session?.mode ?? "shown");

  const query = useMemo(
    () =>
      pr && snapshotId !== undefined
        ? marksQuery(pr, snapshotId, normalizedScope, mode)
        : {
            queryKey: marksDisabledKey(normalizedScope),
            queryFn: (): Promise<MarksPayload> => Promise.reject(new Error("no PR open")),
          },
    [pr?.owner, pr?.repo, pr?.number, snapshotId, normalizedScope, mode],
  );
  const isQueryEnabled = pr !== null && snapshotId !== undefined && (options?.enabled ?? true);
  const queryOptions = useMemo(
    () => ({
      ...query,
      enabled: isQueryEnabled,
      subscribed: isQueryEnabled,
      notifyOnChangeProps: isQueryEnabled ? MARKS_NOTIFY_PROPS : NO_NOTIFY_PROPS,
    }),
    [query, isQueryEnabled],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const { data: stored } = useQuery<MarksPayload>(queryOptions as any);
  const writes = useLineWritesIn(pr, normalizedScope);
  const data = useMemo(
    () => composeMarks(stored, normalizedScope, writes),
    [stored, normalizedScope, writes],
  );
  return { data };
};

export const composedMarks = (ref: PrRefPayload, scope: string): MarksPayload | undefined => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  return composeMarks(
    queryClient.getQueryData(marksQuery(ref, snapshotId, scope, ws).queryKey),
    scope,
    pendingFor(ref),
  );
};

export const invalidateMarks = (ref: PrRefPayload): void => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const sid = session?.snapshotId;
  void queryClient.invalidateQueries({ queryKey: marksPrefix(ref, sid) });
};
