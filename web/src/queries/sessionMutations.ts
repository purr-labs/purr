import { useEffect, useMemo } from "react";
import {
  useMutationState,
  useQueryClient,
  type Mutation,
  type QueryClient,
} from "@tanstack/react-query";
import type { PrLocated, SessionPayload, LedgerStamp } from "@purr/api-types";
import {
  DiscardedResponseError,
  captureWriteBinding,
  revisionOfPr,
  type WriteBinding,
} from "../api.ts";
import { includesLedgerRevision } from "../lib/stamp.ts";
import { invalidateReviewViews } from "../lib/reviewDemand.ts";
import { sessionKey, prKey } from "./keys.ts";
import { previousGithubData } from "./account.ts";
import { sessionQuery } from "./session.ts";
import { holdDuring, releaseHeld } from "./snapshot.ts";
import { observeMutationQuery } from "./mutationLifetime.ts";

interface DescriptionResult {
  body: string;
  stamp?: LedgerStamp;
}
interface Variables {
  body?: string;
  account: string | null;
  closed: boolean;
  dispose: () => void;
}
const key = (ref: PrLocated) => [...sessionKey(ref), "description-write"] as const;
const select = (mutation: Mutation) => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to description mutations
  variables: mutation.state.variables as Variables | undefined,
  status: mutation.state.status,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- description writes return body and stamp
  result: mutation.state.data as DescriptionResult | undefined,
});
function project<T extends SessionPayload>(
  data: T,
  states: ReturnType<typeof select>[],
  account: string | null,
): T {
  let value = data;
  for (const state of states) {
    const variables = state.variables;
    if (!variables || variables.closed || variables.account !== account) continue;
    const body =
      state.status === "pending"
        ? variables.body
        : state.status === "success" && !includesLedgerRevision(data.stamp, state.result?.stamp)
          ? state.result?.body
          : undefined;
    if (body !== undefined) value = { ...value, pr: { ...value.pr, body } };
  }
  return value;
}
export function projectSession<T extends SessionPayload>(
  client: QueryClient,
  ref: PrLocated,
  data: T,
): T {
  const states = client
    .getMutationCache()
    .findAll({ mutationKey: key(ref), exact: true })
    .map(select);
  return project(data, states, revisionOfPr(prKey(ref)));
}
export function useSessionProjection<T extends SessionPayload>(
  ref: PrLocated,
  data: T,
  enabled?: boolean,
): T;
export function useSessionProjection<T extends SessionPayload>(
  ref: PrLocated,
  data: T | undefined,
  enabled?: boolean,
): T | undefined;
export function useSessionProjection<T extends SessionPayload>(
  ref: PrLocated,
  data: T | undefined,
  enabled = true,
): T | undefined {
  const client = useQueryClient();
  const account = revisionOfPr(prKey(ref));
  const filters = useMemo(
    () => ({ mutationKey: key(ref), exact: true as const }),
    [ref.locator, account],
  );
  const states = useMutationState({ filters, select });
  useEffect(() => {
    if (!enabled) return;
    const authoritative = client.getQueryData<SessionPayload>(sessionKey(ref));
    if (!authoritative) return;
    for (const mutation of client.getMutationCache().findAll(filters)) {
      const state = select(mutation);
      if (
        state.status === "success" &&
        includesLedgerRevision(authoritative.stamp, state.result?.stamp)
      ) {
        state.variables?.dispose();
        client.getMutationCache().remove(mutation);
      }
    }
  }, [client, data, enabled, filters, ref.locator, states]);
  return useMemo(
    () => data && (enabled ? project(data, states, account) : data),
    [data, enabled, states, account],
  );
}
/**
 * Runs a description read (`body` undefined) or write (`body`, what it writes) under `binding`,
 * the binding its gesture started under. A write answered after the PR was bound otherwise
 * succeeds or fails by its own answer: its outcome is the gesture's, and only the content it
 * carried, the old binding's, is dropped and read again. A read so answered is discarded.
 */
export function runDescriptionMutation<T extends DescriptionResult>(
  client: QueryClient,
  ref: PrLocated,
  body: string | undefined,
  fn: () => Promise<T>,
  binding: WriteBinding = captureWriteBinding(prKey(ref)),
): Promise<T> {
  const account = binding.revision;
  const variables: Variables = { body, account, closed: false, dispose: () => {} };
  const current = () => !variables.closed && binding.current();
  let close = () => {
    variables.closed = true;
  };
  const lifetime = observeMutationQuery(client, ref, sessionQuery(ref), () => close());
  const mutation = client.getMutationCache().build<T, Error, Variables, unknown>(client, {
    mutationKey: key(ref),
    scope: { id: JSON.stringify(key(ref)) },
    gcTime: Infinity,
    onMutate: async () => {
      await client.cancelQueries({ queryKey: sessionKey(ref), exact: true });
    },
    mutationFn: async () => {
      // A write is sent under its gesture's binding, which the server holds it to.
      if (variables.closed) throw new DiscardedResponseError("Description write was closed");
      const result = await fn();
      if (!current() && body === undefined)
        throw new DiscardedResponseError("Description response no longer matches its account");
      return result;
    },
    onSettled: () => {
      if (!current()) {
        void client.invalidateQueries({ queryKey: sessionKey(ref), exact: true });
        return;
      }
      const last = client.isMutating({ mutationKey: key(ref), exact: true }) === 1;
      void client
        .invalidateQueries({ queryKey: sessionKey(ref), exact: true, refetchType: "none" })
        .then(async () => {
          if (last && current() && lifetime.canPublish()) {
            try {
              await client.fetchQuery(sessionQuery(ref));
            } catch {
              /* a later read can reconcile */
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
      // Answered under a binding the PR no longer acts as: nothing projects the old binding's
      // content.
      if (!current()) remove();
      return result;
    },
    (error: unknown) => {
      remove();
      throw error;
    },
  );
}

export function runSessionRefresh(
  client: QueryClient,
  ref: PrLocated,
  fn: () => Promise<SessionPayload>,
): Promise<SessionPayload | undefined> {
  const account = revisionOfPr(prKey(ref));
  const def = sessionQuery(ref);
  const original =
    client.getQueryData<SessionPayload>(sessionKey(ref)) ??
    previousGithubData<SessionPayload>(client, sessionKey(ref));
  const attempt = def.meta.captureAttempt?.();
  const token = {};
  let closed = false;
  let adopted = false;
  let stored: SessionPayload | undefined;
  let released = false;
  const release = (pin?: string) => {
    if (released) return;
    released = true;
    releaseHeld(ref, token, pin);
  };
  const current = () => !closed && account === revisionOfPr(prKey(ref));

  const lifetime = observeMutationQuery(
    client,
    ref,
    def,
    () => {
      closed = true;
      release();
    },
    release,
  );
  if (!closed) holdDuring(ref, token);
  const mutation = client.getMutationCache().build(client, {
    mutationKey: [...sessionKey(ref), "refresh"],
    scope: { id: JSON.stringify([...sessionKey(ref), "refresh"]) },
    onMutate: async () => {
      await client.cancelQueries({ queryKey: sessionKey(ref), exact: true });
    },
    mutationFn: async () => {
      if (!current()) throw new DiscardedResponseError("Refresh no longer matches its account");
      const result = await fn();
      if (!current())
        throw new DiscardedResponseError("Refresh response no longer matches its account");
      return result;
    },
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: sessionKey(ref), exact: true });
      if (!current() || !lifetime.canPublish()) return;
      const previous =
        client.getQueryData<SessionPayload>(sessionKey(ref)) ??
        previousGithubData<SessionPayload>(client, sessionKey(ref));
      if (
        previous?.snapshotId !== original?.snapshotId &&
        previous?.snapshotId !== result.snapshotId
      )
        return;
      stored = client.setQueryData<SessionPayload>(sessionKey(ref), result);
      if (!current() || client.getQueryData(sessionKey(ref)) !== stored) return;
      def.meta.onAdopt?.({ prev: previous, next: result, attempt: attempt! });
      if (
        previous?.snapshotId === result.snapshotId &&
        previous?.mode === result.mode &&
        previous?.head === result.head
      )
        invalidateReviewViews(ref);
      if (!current() || client.getQueryData(sessionKey(ref)) !== stored) return;
      adopted = true;
      release(result.snapshotId);
    },
    onSettled: () => {
      if (!current()) return;
      void client.invalidateQueries({
        queryKey: sessionKey(ref),
        exact: true,
        refetchType: "none",
      });
      if (current() && adopted && client.getQueryData(sessionKey(ref)) === stored) {
        client.setQueryData(sessionKey(ref), stored);
      }
    },
  });
  if (closed) {
    release();
    lifetime.dispose();
    client.getMutationCache().remove(mutation);
    return Promise.reject(new DiscardedResponseError("Refresh was closed during setup"));
  }
  return mutation
    .execute(undefined)
    .then((result) => (adopted ? result : undefined))
    .finally(() => {
      release();
      lifetime.dispose();
    });
}
