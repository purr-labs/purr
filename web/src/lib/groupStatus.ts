import type {
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import type { QueryClient } from "@tanstack/react-query";
import { prRefKey } from "./prRef.ts";
import { checksKey, sessionKey } from "../queries.ts";
import { queryClient as defaultQueryClient } from "../queryClient.ts";

export interface GroupStatusCounts {
  approved: number;
  changesRequested: number;
  merged: number;
}

export const computeGroupStatusCounts = (
  tabs: readonly PrRefPayload[],
  identities: Readonly<Record<string, PrIdentity>>,
  queryClient: QueryClient | null = defaultQueryClient,
  activity?: Record<string, PrActivityPayload> | null,
): GroupStatusCounts => {
  let approved = 0;
  let changesRequested = 0;
  let merged = 0;
  const client = queryClient ?? defaultQueryClient;

  for (const tab of tabs) {
    const key = prRefKey(tab);
    const identity = identities[key];
    const act = activity?.[key];

    if (identity?.state === "MERGED" || act?.prState === "MERGED") {
      merged++;
    }

    if (client) {
      const checks = client.getQueryData<PrChecksPayload>(checksKey(tab));
      const session = client.getQueryData<SessionPayload>(sessionKey(tab));
      const review = checks?.review ?? session?.pr?.review;
      if (review) {
        if (review.decision === "approved" || review.githubDecision === "APPROVED") {
          approved++;
        } else if (
          review.decision === "changes_requested" ||
          review.githubDecision === "CHANGES_REQUESTED"
        ) {
          changesRequested++;
        }
      }
    }
  }

  return { approved, changesRequested, merged };
};
