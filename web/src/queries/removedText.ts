import { prApiPath } from "@purr/api-types";
import { useCallback, useMemo } from "react";
import {
  hashKey,
  useQueries,
  useQueryClient,
  type DefaultError,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrLocated, RemovalItem, RemovedTextPayload } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { removedTextKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

/** What a removed item said. An item keeps its id when lines join it, so its version is named too. */
export const removedTextQuery = (
  pr: PrLocated,
  snapshotId: string,
  { id, version }: Pick<RemovalItem, "id" | "version">,
): QueryDef<RemovedTextPayload, DefaultError, ReturnType<typeof removedTextKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    route: "GET removed-text",
    snapshotId,
    queryKey: removedTextKey(pr, snapshotId, id, version),
    staleTime: 5 * 60_000,
    queryFn: () =>
      snapshotApi<RemovedTextPayload>(
        pr,
        `${prApiPath(pr)}/removed-text?${new URLSearchParams({ item: id, version })}`,
        snapshotId,
      ),
  });

export type RemovedTextState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "loaded"; text: RemovedTextPayload };

const LOADING: RemovedTextState = { status: "loading" };
const NO_ITEMS: Record<string, RemovedTextState> = {};
const stateKey = ({ id, version }: Pick<RemovalItem, "id" | "version">): string =>
  `${id}\0${version}`;

/** Whether `key` is the text of `item`, as any snapshot of `pr` has it. */
const isTextOf = (
  pr: PrLocated,
  { id, version }: Pick<RemovalItem, "id" | "version">,
  key: QueryKey,
): boolean => hashKey(key) === hashKey(removedTextKey(pr, String(key[3]), id, version));

/** What each of `items` said, and a way to read the ones that failed again. */
export const useRemovedTexts = (
  items: readonly RemovalItem[],
): {
  stateOf: (item: RemovalItem) => RemovedTextState;
  retry: (item: RemovalItem) => void;
} => {
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const client = useQueryClient();
  const queries = useMemo(
    () =>
      pr === null || snapshotId === undefined
        ? []
        : items.map((item) => ({
            ...removedTextQuery(pr, snapshotId, item),
            // An item's version says what it holds, so the text from before a push stands in.
            placeholderData: () =>
              client
                .getQueriesData<RemovedTextPayload>({
                  predicate: ({ queryKey }) => isTextOf(pr, item, queryKey),
                })
                .find(([, data]) => data !== undefined)?.[1],
          })),
    [items, pr?.locator, snapshotId, client],
  );
  const combine = useCallback(
    (results: UseQueryResult<RemovedTextPayload>[]) => {
      if (results.length === 0) return NO_ITEMS;
      const states: Record<string, RemovedTextState> = {};
      results.forEach(({ data, isError }, index) => {
        const item = items[index];
        if (!item) return;
        if (data) states[stateKey(item)] = { status: "loaded", text: data };
        else if (isError) states[stateKey(item)] = { status: "failed" };
      });
      return states;
    },
    [items],
  );
  const states = useQueries({ queries, combine });
  return useMemo(
    () => ({
      stateOf: (item) => states[stateKey(item)] ?? LOADING,
      retry: (item) => {
        if (pr === null || snapshotId === undefined) return;
        void client.refetchQueries({
          queryKey: removedTextQuery(pr, snapshotId, item).queryKey,
          exact: true,
        });
      },
    }),
    [states, client, pr?.locator, snapshotId],
  );
};
