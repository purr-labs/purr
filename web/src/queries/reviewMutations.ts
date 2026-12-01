import { observeMutationQuery } from "./mutationLifetime.ts";
import { useEffect, useMemo } from "react";
import {
  useMutationState,
  useQueryClient,
  type QueryClient,
  type Mutation,
} from "@tanstack/react-query";
import type { PrRefPayload, ReviewPayload } from "@purr/api-types";
import { DiscardedResponseError, revisionOfPr } from "../api.ts";
import {
  applyPendingReviewEdits,
  isReviewEditConfirmed,
  reviewResponsePatch,
  type PendingReviewEdit,
  type ReviewEdit,
} from "../lib/reviewEdits.ts";
import { reviewKey, prKey } from "./keys.ts";
import { reviewQuery } from "./review.ts";

interface ReviewVariables {
  edit?: ReviewEdit;
  responseEdit?: ReviewEdit;
  temporary?: ReviewEdit;
  account: string | null;
  closed: boolean;
  dispose: () => void;
}

const writeKey = (ref: PrRefPayload) => [...reviewKey(ref), "write"] as const;

const selectMutation = (mutation: Mutation) => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to review mutations
  variables: mutation.state.variables as ReviewVariables | undefined,
  status: mutation.state.status,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- review writes return review payloads
  result: mutation.state.data as ReviewPayload | undefined,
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
    if (state.status === "success" && state.result?.writeUnconfirmed && variables.temporary)
      accepted.push({
        edit: variables.temporary,
        ack: state.result.ackStamp ?? state.result.stamp,
      });
    if (state.status === "success" && variables.responseEdit)
      accepted.push({
        edit: variables.responseEdit,
        ack: state.result?.ackStamp ?? state.result?.stamp,
      });
    if (variables.edit && state.status === "pending") optimistic.push({ edit: variables.edit });
    if (variables.edit && state.status === "success")
      optimistic.push({
        edit: variables.edit,
        ack: state.result?.ackStamp ?? state.result?.stamp,
      });
  }
  accepted.sort((a, b) =>
    a.ack && b.ack && a.ack.epoch === b.ack.epoch ? a.ack.revision - b.ack.revision : 0,
  );
  return [...accepted, ...optimistic];
}

export function projectReview(
  client: QueryClient,
  ref: PrRefPayload,
  data: ReviewPayload,
): ReviewPayload {
  const states = client
    .getMutationCache()
    .findAll({ mutationKey: writeKey(ref), exact: true })
    .map(selectMutation);
  return applyPendingReviewEdits(data, pendingEdits(states, revisionOfPr(prKey(ref))));
}

export function useReviewProjection(
  ref: PrRefPayload,
  data: ReviewPayload,
  enabled?: boolean,
): ReviewPayload;
export function useReviewProjection(
  ref: PrRefPayload,
  data: ReviewPayload | undefined,
  enabled?: boolean,
): ReviewPayload | undefined;
export function useReviewProjection(
  ref: PrRefPayload,
  data: ReviewPayload | undefined,
  enabled = true,
): ReviewPayload | undefined {
  const client = useQueryClient();
  const account = revisionOfPr(prKey(ref));
  const filters = useMemo(
    () => ({ mutationKey: writeKey(ref), exact: true as const }),
    [ref.owner, ref.repo, ref.number, account],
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
      const result = mutation.state.data as ReviewPayload | undefined;
      const edit =
        variables?.responseEdit ??
        variables?.edit ??
        (result?.writeUnconfirmed ? variables?.temporary : undefined);
      if (
        mutation.state.status === "success" &&
        edit &&
        isReviewEditConfirmed(authoritative, {
          edit,
          ack: result?.ackStamp ?? result?.stamp,
        })
      ) {
        variables?.dispose();
        client.getMutationCache().remove(mutation);
      }
    }
  }, [client, data, enabled, ref.owner, ref.repo, ref.number, states]);
  return useMemo(
    () => data && (enabled ? applyPendingReviewEdits(data, pending) : data),
    [data, enabled, pending],
  );
}

export function runReviewMutation(
  client: QueryClient,
  ref: PrRefPayload,
  edit: ReviewEdit | undefined,
  fn: () => Promise<ReviewPayload>,
  scopeId?: string,
  temporary?: ReviewEdit,
): Promise<ReviewPayload> {
  const account = revisionOfPr(prKey(ref));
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
      if (variables.closed || account !== revisionOfPr(prKey(ref))) {
        throw new DiscardedResponseError("Review write no longer matches its account");
      }
      const result = await fn();
      if (variables.closed || account !== revisionOfPr(prKey(ref))) {
        throw new DiscardedResponseError("Review response no longer matches its account");
      }
      if (before && !result.outboxWrite && !result.writeUnconfirmed)
        variables.responseEdit = { kind: "response", patch: reviewResponsePatch(before, result) };
      return result;
    },
    onSuccess: async (result) => {
      if (!result.outboxWrite) return;
      await client.cancelQueries({ queryKey: reviewKey(ref), exact: true });
      if (!variables.closed && account === revisionOfPr(prKey(ref)) && lifetime.canPublish()) {
        client.setQueryData(reviewKey(ref), result);
      }
    },
    onSettled: () => {
      if (variables.closed || account !== revisionOfPr(prKey(ref))) return;
      const last = client.isMutating({ mutationKey: writeKey(ref), exact: true }) === 1;
      void client
        .invalidateQueries({ queryKey: reviewKey(ref), exact: true, refetchType: "none" })
        .then(async () => {
          if (
            last &&
            !variables.closed &&
            account === revisionOfPr(prKey(ref)) &&
            lifetime.canPublish()
          ) {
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
        (!edit && !variables.responseEdit && !(result.writeUnconfirmed && temporary)) ||
        variables.closed ||
        account !== revisionOfPr(prKey(ref))
      )
        remove();
      return result;
    })
    .catch((error: unknown) => {
      remove();
      throw error;
    });
}
