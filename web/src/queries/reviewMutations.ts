import { observeMutationQuery } from "./mutationLifetime.ts";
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
    const queued = state.result?.receipt?.queued === true;
    if (state.status === "success" && withoutReview(state.result) && variables.temporary)
      accepted.push({ edit: variables.temporary, ack, queued });
    if (state.status === "success" && variables.responseEdit)
      accepted.push({ edit: variables.responseEdit, ack, queued });
    if (variables.edit && state.status === "pending") optimistic.push({ edit: variables.edit });
    if (variables.edit && state.status === "success")
      optimistic.push({ edit: variables.edit, ack, queued });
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
          queued: result?.receipt?.queued === true,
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
  const matchesBinding = (): boolean => !variables.closed && binding.current();
  const before = client.getQueryData<ReviewPayload>(reviewKey(ref));
  const variables: ReviewVariables = { edit, temporary, account, closed: false, dispose: () => {} };
  let close = () => {
    variables.closed = true;
  };
  const lifetime = observeMutationQuery(client, ref, reviewQuery(ref), () => close());
  const mutation = client.getMutationCache().build(client, {
    mutationKey: writeKey(ref),
    ...(scopeId ? { scope: { id: JSON.stringify([...writeKey(ref), scopeId]) } } : {}),
    gcTime: Infinity,
    onMutate: async () => {
      await client.cancelQueries({ queryKey: reviewKey(ref), exact: true });
    },
    mutationFn: async () => {
      // Sent under its gesture's binding, which the server holds it to.
      if (variables.closed) throw new DiscardedResponseError("Review write was closed");
      const result = await fn(binding);
      // Answered, the write ran under the binding it was sent as: it succeeded. A review it
      // carried is that binding's, so it is dropped once the tab is bound otherwise, and read
      // again under the current binding (`onSettled`).
      if (!matchesBinding()) {
        const ack: ReviewWriteAck = { reviewless: true, receipt: result.receipt };
        return ack;
      }
      const review = reviewOfWrite(result);
      if (before && review && review.receipt?.queued !== true && !review.writeUnconfirmed)
        variables.responseEdit = { kind: "response", patch: reviewResponsePatch(before, review) };
      return result;
    },
    onSuccess: async (result) => {
      if ("reviewless" in result || result.receipt?.queued !== true) return;
      await client.cancelQueries({ queryKey: reviewKey(ref), exact: true });
      if (matchesBinding() && lifetime.canPublish()) {
        client.setQueryData(reviewKey(ref), result);
      }
    },
    onSettled: () => {
      if (!matchesBinding()) {
        void client.invalidateQueries({ queryKey: reviewPrefix(ref) });
        return;
      }
      const last = client.isMutating({ mutationKey: writeKey(ref), exact: true }) === 1;
      void client
        .invalidateQueries({ queryKey: reviewKey(ref), exact: true, refetchType: "none" })
        .then(async () => {
          if (last && matchesBinding() && lifetime.canPublish()) {
            try {
              await client.fetchQuery(reviewQuery(ref));
            } catch {
              // A later read can still reconcile the acknowledged edits.
            }
          }
        });
    },
  });
  const remove = () => {
    variables.closed = true;
    client.getMutationCache().remove(mutation);
    variables.dispose();
  };
  close = remove;
  const offCache = client.getMutationCache().subscribe((event) => {
    if (event.type === "removed" && event.mutation === mutation) {
      variables.closed = true;
      variables.dispose();
    }
  });
  variables.dispose = () => {
    lifetime.dispose();
    offCache();
  };
  if (lifetime.closed) {
    remove();
    return Promise.reject(new DiscardedResponseError("Write was closed during setup"));
  }
  return mutation
    .execute(variables)
    .then((result) => {
      if (
        (!edit && !variables.responseEdit && !(withoutReview(result) && temporary)) ||
        !matchesBinding() ||
        // Acknowledged with no stamp, no read can tell it includes the edit: the review read
        // again shows it, nothing projects it.
        ("acknowledged" in result && result.acknowledged === undefined)
      )
        remove();
      return result;
    })
    .catch((error: unknown) => {
      remove();
      if (error instanceof DiscardedResponseError) {
        // A mutation answer under an ended binding incarnation is never projected
        // into the cache; re-read the review under the current binding instead.
        void client.invalidateQueries({ queryKey: reviewPrefix(ref) });
      }
      throw error;
    });
}
