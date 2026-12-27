import { prApiPath } from "@purr/api-types";
import { createContext, useContext, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrLocated, ReviewPayload } from "@purr/api-types";
import { apiContent, incarnationOf, type ContentIncarnation } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { reviewDisabledKey, reviewKey } from "./keys.ts";
import { useRoutedPr } from "./session.ts";
import { useActivePrRevision } from "./acting.ts";
import { useReviewProjection } from "./reviewMutations.ts";

import type { PrTab } from "../lib/prRef.ts";
export const ReviewContext = createContext<ReviewPayload | undefined>(undefined);
const emptyRef: PrTab = {
  locator: "none",
  repoPath: "",
  repoName: "",
  repoOwner: "",
  number: 0,
};
const emptyReview: ReviewPayload = { pending: null, threads: [], conversation: [], timeline: [] };

/* oxlint-disable typescript/no-unsafe-type-assertion */
const reviewSuccessQuery = (review: ReviewPayload): UseQueryResult<ReviewPayload> =>
  ({
    data: review,
    status: "success",
    fetchStatus: "idle",
    isSuccess: true,
    isPending: false,
    isLoading: false,
    isError: false,
    error: null,
    refetch: () => Promise.resolve({ data: review } as unknown as UseQueryResult<ReviewPayload>),
  }) as unknown as UseQueryResult<ReviewPayload>;
/* oxlint-enable typescript/no-unsafe-type-assertion */

/**
 * The PR's native review data: pending review, threads, conversation. A
 * failure surfaces as the query's error state — components must show it
 * rather than pretend the PR has no threads (an empty payload would hide a
 * real pending review, and submitting against it could split the review).
 * Big payloads stay in React Query's in-memory cache only; nothing here is
 * persisted client-side.
 */
// This answer uses opaque process stamps for mutation retirement.
export const reviewQuery = (
  ref: PrLocated,
  revision?: string | null,
): QueryDef<ReviewPayload & ContentIncarnation, DefaultError, ReturnType<typeof reviewKey>> =>
  defineQuery({
    class: "on-demand",
    account: "viewer",
    recoverOnReconnect: true,
    route: "GET review",
    queryKey: reviewKey(ref, revision),
    queryFn: ({ signal }) => apiContent<ReviewPayload>(`${prApiPath(ref)}/review`, { signal }),
  });

const selectIncarnation = (review: ReviewPayload): string | null | undefined =>
  incarnationOf(review);

/**
 * The binding incarnation the routed PR's review (its comments) was read under; undefined
 * until it is known. A review given through `ReviewContext` carries its own.
 */
export const useReviewIncarnation = (): string | null | undefined => {
  const reviewFromContext = useContext(ReviewContext);
  const pr = useRoutedPr();
  const account = useActivePrRevision(pr);
  const queryOptions = useMemo(
    () =>
      pr && account !== undefined && reviewFromContext === undefined
        ? { ...reviewQuery(pr, account), enabled: false, select: selectIncarnation }
        : DISABLED_REVIEW_QUERY_OPTIONS,
    [pr?.locator, account, reviewFromContext],
  );
  const { data } = useQuery(queryOptions);
  return reviewFromContext === undefined ? data : incarnationOf(reviewFromContext);
};

const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];
export const DISABLED_REVIEW_QUERY_OPTIONS = {
  queryKey: reviewDisabledKey(),
  queryFn: (): Promise<ReviewPayload> => Promise.reject(new Error("no PR open")),
  enabled: false,
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

/* oxlint-disable @tanstack/query/no-rest-destructuring */
/** `readOnMount: false` reads the review only when none is held: for a view that must not ask GitHub again. */
export const useReview = ({
  readOnMount = true,
}: { readOnMount?: boolean } = {}): UseQueryResult<ReviewPayload> => {
  const reviewFromContext = useContext(ReviewContext);
  const pr = useRoutedPr();
  const account = useActivePrRevision(pr);
  const isEnabled = pr !== null && reviewFromContext === undefined;
  const queryOptions = useMemo(
    () =>
      isEnabled && pr
        ? {
            ...reviewQuery(pr, account),
            enabled: account !== undefined,
            ...(readOnMount ? {} : { refetchOnMount: false }),
          }
        : DISABLED_REVIEW_QUERY_OPTIONS,
    [isEnabled, pr?.locator, account, readOnMount],
  );
  const queryResult = useQuery(queryOptions);
  const displayed = useReviewProjection(
    pr ?? emptyRef,
    queryResult.data ?? emptyReview,
    reviewFromContext === undefined,
  );
  const contextResult = useMemo(
    () => (reviewFromContext !== undefined ? reviewSuccessQuery(reviewFromContext) : undefined),
    [reviewFromContext],
  );
  if (contextResult) return contextResult;
  if (queryResult.data !== undefined) return { ...queryResult, data: displayed };
  return queryResult;
};
