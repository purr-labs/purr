import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { NotesPayload, PrRefPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { notesDisabledKey, notesKey, prKey } from "./keys.ts";
import { captureAccountFence } from "./clientEpoch.ts";
import { observeMutationQuery } from "./mutationLifetime.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import {
  evaluateMutationSnapshot,
  getNormalizedPin,
  markElsewhere,
  snapshotApi,
} from "./snapshot.ts";
import { DiscardedResponseError } from "../api.ts";

export const notesQuery = (
  ref: PrRefPayload,
  snapshotId: string,
): QueryDef<NotesPayload, DefaultError, ReturnType<typeof notesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    recoverOnReconnect: true,
    route: "GET notes",
    snapshotId,
    queryKey: notesKey(ref, snapshotId),
    queryFn: ({ signal }): Promise<NotesPayload> =>
      snapshotApi<NotesPayload>(ref, `${prApiPath(ref)}/notes`, snapshotId, { signal }),
  });

export const useNotes = (options?: { snapshotId?: string }): UseQueryResult<NotesPayload> => {
  const pr = useRoutedPr();
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr);
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  const query = useMemo(
    () =>
      pr && snapshotId !== undefined
        ? notesQuery(pr, snapshotId)
        : {
            queryKey: notesDisabledKey(),
            queryFn: (): Promise<NotesPayload> => Promise.reject(new Error("no PR open")),
          },
    [pr?.owner, pr?.repo, pr?.number, snapshotId],
  );
  const isEnabled = pr !== null && snapshotId !== undefined;
  const queryOptions = useMemo(
    () => ({
      ...query,
      enabled: isEnabled,
    }),
    [query, isEnabled],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery<NotesPayload>(queryOptions as any);
};

/** Serialize writes to a notes snapshot, then reconcile it with the server. */
export function mutateNotesQuery(
  client: QueryClient,
  ref: PrRefPayload,
  pin: string,
  fn: (suffix: string) => Promise<NotesPayload>,
): Promise<NotesPayload | null> {
  const def = notesQuery(ref, pin);
  // The PR's own revision and reset epoch: a PR served by another identity
  // keeps its notes write across a global account change.
  const current = captureAccountFence(prKey(ref));
  const mutationKey = [...def.queryKey, "write"];
  let closed = false;
  const lifetime = observeMutationQuery(client, ref, def, () => {
    closed = true;
  });
  const mutation = client.getMutationCache().build(client, {
    mutationKey,
    scope: { id: JSON.stringify(mutationKey) },
    onMutate: async () => {
      await client.cancelQueries({ queryKey: def.queryKey, exact: true });
    },
    mutationFn: async () => {
      if (closed || !current() || getNormalizedPin(ref) !== pin) {
        throw new DiscardedResponseError(
          "Notes write no longer matches the current account or snapshot",
        );
      }
      const suffix = pin !== "unbound" ? `?snapshot=${encodeURIComponent(pin)}` : "";
      const notes = await fn(suffix);
      if (closed || !current()) return null;
      const decision = evaluateMutationSnapshot(ref, pin, notes.snapshotId);
      if (decision.kind === "server-conflict") markElsewhere(ref, decision.requestedPin);
      return decision.kind === "accepted" ? notes : null;
    },
    onSuccess: (notes) => {
      if (!closed && lifetime.canPublish() && notes && current() && getNormalizedPin(ref) === pin) {
        client.setQueryData(def.queryKey, notes);
      }
    },
    onSettled: () => {
      if (
        !closed &&
        current() &&
        getNormalizedPin(ref) === pin &&
        client.isMutating({ mutationKey }) === 1
      ) {
        void client.invalidateQueries({ queryKey: def.queryKey, exact: true });
      }
    },
  });
  if (closed) {
    lifetime.dispose();
    client.getMutationCache().remove(mutation);
    return Promise.resolve(null);
  }
  return mutation.execute(undefined).finally(() => lifetime.dispose());
}
