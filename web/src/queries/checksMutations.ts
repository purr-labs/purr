import { observeMutationQuery } from "./mutationLifetime.ts";
import { useEffect, useMemo } from "react";
import {
  useMutationState,
  useQueryClient,
  type Mutation,
  type QueryClient,
} from "@tanstack/react-query";
import type { PrChecksPayload, PrLocated } from "@purr/api-types";
import {
  DiscardedResponseError,
  captureWriteBinding,
  revisionOfPr,
  type WriteBinding,
} from "../api.ts";
import { includesAcknowledgement, isNewerStamp } from "../lib/stamp.ts";
import { withPatchedReviewers } from "../lib/reviewBuckets.ts";
import { checksKey, prKey } from "./keys.ts";
import { checksQuery } from "./checks.ts";

export type ChecksEdit = { kind: "reviewer" | "assignee"; login: string; active: boolean };
interface Variables {
  edit?: ChecksEdit;
  responsePatch?: Partial<PrChecksPayload>;
  account: string | null;
  closed: boolean;
  dispose: () => void;
}
const key = (ref: PrLocated) => [...checksKey(ref), "write"] as const;
const select = (mutation: Mutation) => ({
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to checks mutations
  variables: mutation.state.variables as Variables | undefined,
  status: mutation.state.status,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checks mutations return checks payloads
  result: mutation.state.data as PrChecksPayload | undefined,
});
const changed = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);
const confirmed = (data: PrChecksPayload, result?: PrChecksPayload): boolean => {
  const ack = result?.ackStamp ?? result?.stamp;
  return includesAcknowledgement(data.stamp, ack);
};
function project(
  data: PrChecksPayload,
  states: ReturnType<typeof select>[],
  account: string | null,
): PrChecksPayload {
  let value = data;
  const relevant = states.filter((state) => {
    const v = state.variables;
    return (
      v &&
      !v.closed &&
      v.account === account &&
      (state.status === "pending" || (state.status === "success" && !confirmed(data, state.result)))
    );
  });
  const accepted = relevant.filter((state) => state.status === "success");
  accepted.sort((a, b) => {
    const x = a.result?.ackStamp ?? a.result?.stamp;
    const y = b.result?.ackStamp ?? b.result?.stamp;
    return x && y && x.epoch === y.epoch ? x.revision - y.revision : 0;
  });
  for (const state of accepted) {
    if (state.variables?.responsePatch) value = { ...value, ...state.variables.responsePatch };
  }
  for (const state of relevant) {
    const edit = state.variables?.edit;
    if (!edit) continue;
    const { kind, login, active } = edit;
    if (kind === "assignee") {
      const list = value.assignees ?? [];
      const present = list.some((item) => item.login === login);
      if (present !== active)
        value = {
          ...value,
          assignees: active ? [...list, { login }] : list.filter((item) => item.login !== login),
        };
    } else {
      const list = value.review.reviewers;
      const present = list.some((item) => item.login === login);
      if (present !== active) {
        const reviewers = active
          ? [
              ...list,
              {
                login,
                state: "REQUESTED" as const,
                reviewedCommitOid: null,
                stale: false,
                submittedAt: null,
              },
            ]
          : list.filter((item) => item.login !== login);
        value = { ...value, review: withPatchedReviewers(value.review, reviewers) };
      }
    }
  }
  return value;
}
export function useChecksMutationUpdates() {
  return useMutationState({
    filters: { predicate: (mutation) => mutation.options.meta?.checksWrite === true },
    select: (mutation) => mutation.state,
  });
}

function fallback(
  states: ReturnType<typeof select>[],
  account: string | null,
): PrChecksPayload | undefined {
  let answer: PrChecksPayload | undefined;
  for (const state of states) {
    const v = state.variables;
    if (state.status !== "success" || !state.result || !v || v.closed || v.account !== account)
      continue;
    const current = answer?.stamp;
    const next = state.result.stamp;
    if (
      !answer ||
      !current ||
      !next ||
      current.epoch !== next.epoch ||
      next.revision >= current.revision
    )
      answer = state.result;
  }
  return answer;
}

const hasErrored = (client: QueryClient, ref: PrLocated): boolean => {
  const state = client.getQueryState(checksKey(ref));
  return state?.status === "error" || (state?.errorUpdateCount ?? 0) > 0;
};

export function projectChecks(
  client: QueryClient,
  ref: PrLocated,
  data: PrChecksPayload,
): PrChecksPayload;
export function projectChecks(
  client: QueryClient,
  ref: PrLocated,
  data: PrChecksPayload | undefined,
): PrChecksPayload | undefined;
export function projectChecks(
  client: QueryClient,
  ref: PrLocated,
  data: PrChecksPayload | undefined,
): PrChecksPayload | undefined {
  const states = client
    .getMutationCache()
    .findAll({ mutationKey: key(ref), exact: true })
    .map(select);
  const account = revisionOfPr(prKey(ref));
  const base = data ?? (hasErrored(client, ref) ? undefined : fallback(states, account));
  return base && project(base, states, account);
}

export function useChecksProjection(ref: PrLocated, data: PrChecksPayload): PrChecksPayload;
export function useChecksProjection(
  ref: PrLocated,
  data: PrChecksPayload | undefined,
): PrChecksPayload | undefined;
export function useChecksProjection(
  ref: PrLocated,
  data: PrChecksPayload | undefined,
): PrChecksPayload | undefined {
  const client = useQueryClient();
  const states = useMutationState({ filters: { mutationKey: key(ref), exact: true }, select });
  const account = revisionOfPr(prKey(ref));
  useEffect(() => {
    const authoritative = client.getQueryData<PrChecksPayload>(checksKey(ref));
    if (!authoritative) return;
    for (const mutation of client
      .getMutationCache()
      .findAll({ mutationKey: key(ref), exact: true })) {
      const state = select(mutation);
      if (state.status === "success" && confirmed(authoritative, state.result)) {
        state.variables?.dispose();
        client.getMutationCache().remove(mutation);
      }
    }
  }, [client, data, ref.locator, states]);
  return useMemo(() => {
    const base = data ?? (hasErrored(client, ref) ? undefined : fallback(states, account));
    return base && project(base, states, account);
  }, [client, data, ref.locator, states, account]);
}
export function runChecksMutation(
  client: QueryClient,
  ref: PrLocated,
  edit: ChecksEdit | undefined,
  fn: (binding: WriteBinding) => Promise<PrChecksPayload>,
  scopeId?: string,
): Promise<PrChecksPayload> {
  const binding = captureWriteBinding(prKey(ref));
  const account = binding.revision;
  const before = client.getQueryData<PrChecksPayload>(checksKey(ref));
  const variables: Variables = { edit, account, closed: false, dispose: () => {} };
  const current = () => !variables.closed && account === revisionOfPr(prKey(ref));
  let close = () => {
    variables.closed = true;
  };
  const lifetime = observeMutationQuery(client, ref, checksQuery(ref), () => close());
  const mutation = client.getMutationCache().build(client, {
    mutationKey: key(ref),
    meta: { checksWrite: true },
    gcTime: Infinity,
    ...(scopeId ? { scope: { id: JSON.stringify([...key(ref), scopeId]) } } : {}),
    onMutate: async () => {
      await client.cancelQueries({ queryKey: checksKey(ref), exact: true });
    },
    mutationFn: async () => {
      // Sent under its gesture's binding, which the server holds it to.
      if (variables.closed) throw new DiscardedResponseError("Checks write was closed");
      const result = await fn(binding);
      if (!current())
        throw new DiscardedResponseError("Checks response no longer matches its account");
      if (before) {
        variables.responsePatch = {
          ...(changed(before.checks, result.checks) && { checks: result.checks }),
          ...(before.headOid !== result.headOid && { headOid: result.headOid }),
          ...(changed(before.review, result.review) && { review: result.review }),
          ...(changed(before.lifecycle, result.lifecycle) && { lifecycle: result.lifecycle }),
          ...(before.prState !== result.prState && { prState: result.prState }),
          ...(before.isDraft !== result.isDraft && { isDraft: result.isDraft }),
          ...(changed(before.assignees, result.assignees) && { assignees: result.assignees }),
          ...(before.mergeStateStatus !== result.mergeStateStatus && {
            mergeStateStatus: result.mergeStateStatus,
          }),
          ...(before.mergeable !== result.mergeable && { mergeable: result.mergeable }),
        };
      }
      return result;
    },
    onSettled: () => {
      if (!current()) return;
      const last = client.isMutating({ mutationKey: key(ref), exact: true }) === 1;
      void client
        .invalidateQueries({ queryKey: checksKey(ref), exact: true, refetchType: "none" })
        .then(async () => {
          if (last && current() && lifetime.canPublish()) {
            try {
              await client.fetchQuery(checksQuery(ref));
            } catch {
              /* later polls can reconcile */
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
      if (!current()) remove();
      return result;
    })
    .catch((error: unknown) => {
      remove();
      throw error;
    });
}

export async function adoptRefreshChecks(
  client: QueryClient,
  ref: PrLocated,
  checks: PrChecksPayload,
): Promise<void> {
  const stamp = checks.stamp;
  if (!stamp) return;
  const account = revisionOfPr(prKey(ref));
  const canAdopt = (current: PrChecksPayload | undefined) =>
    current === undefined || (current.stamp !== undefined && isNewerStamp(stamp, current.stamp));
  if (!canAdopt(client.getQueryData<PrChecksPayload>(checksKey(ref)))) return;
  const lifetime = observeMutationQuery(client, ref, checksQuery(ref), () => {});
  try {
    await client.cancelQueries({ queryKey: checksKey(ref), exact: true });
    if (lifetime.closed || !lifetime.canPublish() || account !== revisionOfPr(prKey(ref))) return;
    client.setQueryData<PrChecksPayload>(checksKey(ref), (current) =>
      canAdopt(current) ? checks : current,
    );
  } finally {
    lifetime.dispose();
  }
}
