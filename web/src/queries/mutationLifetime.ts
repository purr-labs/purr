import {
  type Mutation,
  type MutationOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type { PrLocated } from "@purr/api-types";
import { DiscardedResponseError } from "../api.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import type { BaseQueryDef } from "./defineTypes.ts";
import { keyPr, prKey } from "./keys.ts";

/** Fence a mutation when its tab or account goes away, without retaining its query. */
export function observeMutationQuery<T>(
  client: QueryClient,
  ref: PrLocated,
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

/** What a PR write's mutation carries: whether it was closed, and how its observers are let go. */
export interface PrWriteVariables {
  closed: boolean;
  dispose: () => void;
}

/**
 * Runs one PR write (`mutationFn`) as a mutation over `def`'s query, its reads cancelled first.
 * `current` says whether its answer still belongs to the PR as it is bound now: settled while
 * current, the query is marked stale and, after the last such write, read again; settled
 * otherwise, `unbound` runs. The mutation, which projects the write while it stands, is removed
 * when it fails (after `failed`), when `keep` refuses its answer (by default once it is no longer
 * current), or when its tab or account goes away. An answer `publishes` names is the query's
 * data, set while current.
 */
export function runPrWriteMutation<T, V extends PrWriteVariables>(
  client: QueryClient,
  ref: PrLocated,
  def: BaseQueryDef<any, any, any, any>,
  variables: V,
  current: () => boolean,
  {
    publishes,
    unbound,
    keep = current,
    failed,
    ...options
  }: Pick<MutationOptions<T, Error, V>, "scope" | "meta"> & {
    mutationKey: QueryKey;
    mutationFn: () => Promise<T>;
    publishes?: (result: T) => boolean;
    unbound?: () => void;
    keep?: (result: T) => boolean;
    failed?: (error: unknown) => void;
  },
): Promise<T> {
  let close = () => {
    variables.closed = true;
  };
  const lifetime = observeMutationQuery(client, ref, def, () => close());
  const mutation = client.getMutationCache().build<T, Error, V, unknown>(client, {
    ...options,
    gcTime: Infinity,
    onMutate: async () => {
      await client.cancelQueries({ queryKey: def.queryKey, exact: true });
    },
    onSuccess: async (result) => {
      if (!publishes?.(result)) return;
      await client.cancelQueries({ queryKey: def.queryKey, exact: true });
      if (current() && lifetime.canPublish()) client.setQueryData(def.queryKey, result);
    },
    onSettled: () => {
      if (!current()) {
        unbound?.();
        return;
      }
      const last = client.isMutating({ mutationKey: options.mutationKey, exact: true }) === 1;
      void client
        .invalidateQueries({ queryKey: def.queryKey, exact: true, refetchType: "none" })
        .then(async () => {
          if (last && current() && lifetime.canPublish()) {
            try {
              await client.fetchQuery(def);
            } catch {
              // A later read can still reconcile.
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
  return mutation.execute(variables).then(
    (result) => {
      if (!keep(result)) remove();
      return result;
    },
    (error: unknown) => {
      remove();
      failed?.(error);
      throw error;
    },
  );
}
