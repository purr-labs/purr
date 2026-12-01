import { type Mutation, type QueryClient } from "@tanstack/react-query";
import type { PrRefPayload } from "@purr/api-types";
import { getClientEpoch } from "./clientEpoch.ts";
import type { BaseQueryDef } from "./defineTypes.ts";
import { keyPr, prKey } from "./keys.ts";

/** Fence a mutation when its tab or account goes away, without retaining its query. */
export function observeMutationQuery<T>(
  client: QueryClient,
  ref: PrRefPayload,
  def: BaseQueryDef<T, any, any, any>,
  onClose: () => void,
  onRemoved?: () => void,
) {
  let closed = false;
  let trackedMutation: Mutation<any, any, any, any> | undefined;
  const key = prKey(ref);
  // The PR's own reset epoch: a global account change does not close a
  // mutation of a PR another identity serves.
  const epoch = getClientEpoch(key);
  const original =
    client.getQueryCache().find({ queryKey: def.queryKey, exact: true }) ??
    (def.meta?.account === "github"
      ? client
          .getQueryCache()
          .findAll({ queryKey: def.queryKey.slice(0, -1) })
          .find((q) => q.queryKey.length === def.queryKey.length && q.state.data !== undefined)
      : undefined);
  let removed = !original;
  const close = () => {
    if (closed) return;
    closed = true;
    onClose();
  };
  const offMutation = client.getMutationCache().subscribe((event) => {
    if (
      event.type === "added" &&
      !trackedMutation &&
      event.mutation.options.mutationKey &&
      keyPr(event.mutation.options.mutationKey) === key
    ) {
      trackedMutation = event.mutation;
    } else if (
      event.type === "removed" &&
      (event.mutation === trackedMutation ||
        (!trackedMutation &&
          event.mutation.options.mutationKey &&
          keyPr(event.mutation.options.mutationKey) === key))
    ) {
      close();
    }
  });
  const offQuery = original
    ? client.getQueryCache().subscribe((event) => {
        if (event.type === "removed" && event.query === original) {
          removed = true;
          onRemoved?.();
        }
      })
    : undefined;
  return {
    get closed() {
      if (!closed && getClientEpoch(key) !== epoch) close();
      return closed;
    },
    canPublish: () => {
      if (!closed && getClientEpoch(key) !== epoch) close();
      return !closed && !removed;
    },
    dispose() {
      offMutation();
      offQuery?.();
    },
  };
}
