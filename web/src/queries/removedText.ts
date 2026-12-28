import { prApiPath } from "@purr/api-types";
import { useCallback, useMemo } from "react";
import {
  useQueries,
  useQueryClient,
  type DefaultError,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrLocated, RemovalItem, RemovedTextPayload } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { removedTextKey, removedTextPrefix } from "./keys.ts";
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

/** The texts any snapshot of `pr` has loaded, by `stateKey`. */
const loadedTexts = (client: QueryClient, pr: PrLocated): Map<string, RemovedTextPayload> => {
  const texts = new Map<string, RemovedTextPayload>();
  const queries = client.getQueriesData<RemovedTextPayload>({ queryKey: removedTextPrefix(pr) });
  for (const [key, text] of queries) {
    const [id, version] = key.slice(removedTextPrefix(pr).length + 1);
    if (text && typeof id === "string" && typeof version === "string") {
      texts.set(stateKey({ id, version }), text);
    }
  }
  return texts;
};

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
  const queries = useMemo(() => {
    if (pr === null || snapshotId === undefined) return [];
    let loaded: Map<string, RemovedTextPayload> | undefined;
    return items.map((item) => ({
      ...removedTextQuery(pr, snapshotId, item),
      // An item's version says what it holds, so the text from before a push stands in.
      placeholderData: () => (loaded ??= loadedTexts(client, pr)).get(stateKey(item)),
    }));
  }, [items, pr?.locator, snapshotId, client]);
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
