import { runPrWriteMutation } from "./mutationLifetime.ts";
import { useEffect, useMemo } from "react";
import {
  useMutationState,
  useQueryClient,
  type QueryClient,
  type Mutation,
} from "@tanstack/react-query";
import type { PrLocated, ReviewPayload, WriteReceipt } from "@purr/api-types";
import {
  DiscardedResponseError,
  captureWriteBinding,
  revisionOfPr,
  type WriteBinding,
} from "../api.ts";
import {
  applyPendingReviewEdits,
  changedOutbox,
  isReviewEditConfirmed,
  reviewResponsePatch,
  type PendingReviewEdit,
  type ReviewEdit,
} from "../lib/reviewEdits.ts";
import { reviewKey, reviewPrefix, prKey } from "./keys.ts";
import { reviewQuery } from "./review.ts";

/**
 * A review write its own operation outcome confirmed committed, read with no review: its receipt
 * when known. Whether a write succeeded is its outcome's to say; the review shown is a separate
 * read, never made up from a cached one.
 */
export interface ReviewWriteAck {
  readonly reviewless: true;
  readonly receipt: WriteReceipt | undefined;
}

/** What a review write answers: the review its answer carried, or only its receipt. */
export type ReviewWriteResult = ReviewPayload | ReviewWriteAck;

/** The review a write's answer carried; null when it was acknowledged with none. */
export const reviewOfWrite = (result: ReviewWriteResult): ReviewPayload | null =>
  "reviewless" in result ? null : result;

/** Whether a write answered without the review it wrote, which shows its edit until read. */
const withoutReview = (result: ReviewWriteResult | undefined): boolean =>
  result !== undefined && ("reviewless" in result || result.writeUnconfirmed === true);

interface ReviewVariables {
  edit?: ReviewEdit;
  responseEdit?: ReviewEdit;
  temporary?: ReviewEdit;
  account: string | null;
  closed: boolean;
  dispose: () => void;
}

const writeKey = (ref: PrLocated) => [...reviewKey(ref), "write"] as const;

const selectMutation = (mutation: Mutation) => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to review mutations
  variables: mutation.state.variables as ReviewVariables | undefined,
  status: mutation.state.status,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- review writes return review payloads
  result: mutation.state.data as ReviewWriteResult | undefined,
});

function pendingEdits(
  states: ReturnType<typeof selectMutation>[],
  account: string | null,
): PendingReviewEdit[] {
  const accepted: PendingReviewEdit[] = [];
  const optimistic: PendingReviewEdit[] = [];
  for (const state of states) {
    const variables = state.variables;
    if (!variables || variables.closed || variables.account !== account) continue;
    const ack = state.result?.receipt?.ack;
    const outbox = changedOutbox(state.result?.receipt);
    if (state.status === "success" && withoutReview(state.result) && variables.temporary)
      accepted.push({ edit: variables.temporary, ack, outbox });
    if (state.status === "success" && variables.responseEdit)
      accepted.push({ edit: variables.responseEdit, ack, outbox });
    if (variables.edit && state.status === "pending") optimistic.push({ edit: variables.edit });
    if (variables.edit && state.status === "success")
      optimistic.push({ edit: variables.edit, ack, outbox });
  }
  accepted.sort((a, b) =>
    a.ack && b.ack && a.ack.epoch === b.ack.epoch ? a.ack.revision - b.ack.revision : 0,
  );
  return [...accepted, ...optimistic];
}

export function projectReview(
  client: QueryClient,
  ref: PrLocated,
  data: ReviewPayload,
): ReviewPayload {
  const states = client
    .getMutationCache()
    .findAll({ mutationKey: writeKey(ref), exact: true })
    .map(selectMutation);
  return applyPendingReviewEdits(data, pendingEdits(states, revisionOfPr(prKey(ref))));
}

export function useReviewProjection(
  ref: PrLocated,
  data: ReviewPayload,
  enabled?: boolean,
): ReviewPayload;
export function useReviewProjection(
  ref: PrLocated,
  data: ReviewPayload | undefined,
  enabled?: boolean,
): ReviewPayload | undefined;
export function useReviewProjection(
  ref: PrLocated,
  data: ReviewPayload | undefined,
  enabled = true,
): ReviewPayload | undefined {
  const client = useQueryClient();
  const account = revisionOfPr(prKey(ref));
  const filters = useMemo(
    () => ({ mutationKey: writeKey(ref), exact: true as const }),
    [ref.locator, account],
  );
  const states = useMutationState({
    filters,
    select: selectMutation,
  });
  const pending = useMemo(() => pendingEdits(states, account), [states, account]);
  useEffect(() => {
    if (!enabled) return;
    const authoritative = client.getQueryData<ReviewPayload>(reviewKey(ref));
    if (!authoritative) return;
    for (const mutation of client.getMutationCache().findAll(filters)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the key identifies review writes
      const variables = mutation.state.variables as ReviewVariables | undefined;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- review writes return review payloads
      const result = mutation.state.data as ReviewWriteResult | undefined;
      const edit =
        variables?.responseEdit ??
        variables?.edit ??
        (withoutReview(result) ? variables?.temporary : undefined);
      if (
        mutation.state.status === "success" &&
        edit &&
        isReviewEditConfirmed(authoritative, {
          edit,
          ack: result?.receipt?.ack,
          outbox: changedOutbox(result?.receipt),
        })
      ) {
        variables?.dispose();
        client.getMutationCache().remove(mutation);
      }
    }
  }, [client, data, enabled, ref.locator, states]);
  return useMemo(
    () => data && (enabled ? applyPendingReviewEdits(data, pending) : data),
    [data, enabled, pending],
  );
}

export function runReviewMutation(
  client: QueryClient,
  ref: PrLocated,
  edit: ReviewEdit | undefined,
  fn: (binding: WriteBinding) => Promise<ReviewWriteResult>,
  scopeId?: string,
  temporary?: ReviewEdit,
  binding: WriteBinding = captureWriteBinding(prKey(ref)),
): Promise<ReviewWriteResult> {
  const account = binding.revision;
  const before = client.getQueryData<ReviewPayload>(reviewKey(ref));
  const variables: ReviewVariables = { edit, temporary, account, closed: false, dispose: () => {} };
  const matchesBinding = (): boolean => !variables.closed && binding.current();
  return runPrWriteMutation(client, ref, reviewQuery(ref), variables, matchesBinding, {
    mutationKey: writeKey(ref),
    ...(scopeId ? { scope: { id: JSON.stringify([...writeKey(ref), scopeId]) } } : {}),
    mutationFn: async () => {
      // Sent under its gesture's binding, which the server holds it to.
      if (variables.closed) throw new DiscardedResponseError("Review write was closed");
      const result = await fn(binding);
      // Answered, the write ran under the binding it was sent as: it succeeded. A review it
      // carried is that binding's, so it is dropped once the tab is bound otherwise, and read
      // again under the current binding (`unbound`).
      if (!matchesBinding()) {
        const ack: ReviewWriteAck = { reviewless: true, receipt: result.receipt };
        return ack;
      }
      const review = reviewOfWrite(result);
      if (before && review && review.receipt?.queued !== true && !review.writeUnconfirmed)
        variables.responseEdit = { kind: "response", patch: reviewResponsePatch(before, review) };
      return result;
    },
    publishes: (result) => !("reviewless" in result) && result.receipt?.queued === true,
    unbound: () => void client.invalidateQueries({ queryKey: reviewPrefix(ref) }),
    // Committed with no review and no stamp in its receipt, no read can tell it includes the
    // edit: the review read again shows it, nothing projects it.
    keep: (result) =>
      (edit !== undefined ||
        variables.responseEdit !== undefined ||
        (withoutReview(result) && temporary !== undefined)) &&
      matchesBinding() &&
      !("reviewless" in result && result.receipt?.ack === undefined),
    failed: (error) => {
      if (error instanceof DiscardedResponseError) {
        // A mutation answer under an ended binding incarnation is never projected
        // into the cache; re-read the review under the current binding instead.
        void client.invalidateQueries({ queryKey: reviewPrefix(ref) });
      }
    },
  });
}
