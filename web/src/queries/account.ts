import { useSyncExternalStore } from "react";
import { SESSION_VIEWER_FIELDS } from "@purr/api-types";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  getAccountRevision,
  getPreviousAccountRevision,
  previousRevisionOfPr,
  subscribeAccountRevision,
} from "../api.ts";
import { accountOfKey, accountSegment, prOfKey, revisionOfKey } from "./keys.ts";

/** Account identity for query-key construction in a mounted view. */
export const useAccountRevision = (): string | null =>
  useSyncExternalStore(subscribeAccountRevision, getAccountRevision, getAccountRevision);

const stripViewerFields = <T>(key: QueryKey, value: T | undefined): T | undefined => {
  if (key[0] !== "pr" || typeof value !== "object" || value === null) return value;
  // A checks answer's offer is the earlier viewer's permission (`PrChecksPayload.stateActions`):
  // the new account is offered nothing until its own answer arrives.
  if (key[2] === "checks" && "stateActions" in value) return { ...value, stateActions: [] };
  if (key[2] !== "session") return value;
  const clone: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  for (const field of SESSION_VIEWER_FIELDS) {
    if (field in clone) {
      clone[field] = field === "refreshedChecks" ? undefined : null;
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- preserves SessionPayload shape with viewer fields nulled
  return clone as T;
};

/**
 * Select an earlier account's GitHub answer only while the current one is
 * pending. A PR-scoped key compares with its PR's revision and the PR's
 * previous one (a tab switched away from the default-served identity still
 * finds its old answers), any other key with the global ones.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers specify the expected query payload type
export const previousGithubData = <T = unknown>(
  client: QueryClient,
  key: QueryKey,
  allowError = false,
): T | undefined => {
  const current = client.getQueryState(key);
  if (!allowError && (current?.status === "error" || (current?.errorUpdateCount ?? 0) > 0))
    return undefined;
  const base = key.slice(0, -1);
  const account = revisionOfKey(key);
  const pr = prOfKey(key);
  const previousRevision = pr !== null ? previousRevisionOfPr(pr) : getPreviousAccountRevision();
  const previous = client.getQueryData<T>([...base, accountSegment(previousRevision)]);
  if (previous !== undefined) return stripViewerFields(key, previous);
  const candidates = client
    .getQueryCache()
    .findAll({ queryKey: base })
    .filter((query) => {
      const queryAccount = accountOfKey(query.queryKey);
      return (
        query.queryKey.length === key.length &&
        queryAccount !== undefined &&
        queryAccount !== account &&
        query.state.data !== undefined
      );
    });
  const latest = candidates.toSorted((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- identical key prefix identifies the same query payload
  return stripViewerFields(key, latest?.state.data as T | undefined);
};
