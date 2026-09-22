import type {
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import type { QueryClient } from "@tanstack/react-query";
import { prRefKey } from "./prRef.ts";
import { isFailingCheck, isRunningCheck } from "./checks.ts";
import { checksKey, sessionKey } from "../queries.ts";
import { queryClient as defaultQueryClient } from "../queryClient.ts";

export interface GroupStatusItem {
  tab: PrRefPayload;
  repo: string;
  branch?: string;
  title?: string;
  failingChecks: string[];
  reviewDecision?: "approved" | "changes_requested";
}

export interface GroupStatusCounts {
  approved: number;
  changesRequested: number;
  merged: number;
  checksFailed: number;
  checksRunning: number;
  failingItems: GroupStatusItem[];
  approvedItems: GroupStatusItem[];
  mergedItems: GroupStatusItem[];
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
  let checksFailed = 0;
  let checksRunning = 0;
  const failingItems: GroupStatusItem[] = [];
  const approvedItems: GroupStatusItem[] = [];
  const mergedItems: GroupStatusItem[] = [];
  const client = queryClient ?? defaultQueryClient;

  for (const tab of tabs) {
    const key = prRefKey(tab);
    const identity = identities[key];
    const act = activity?.[key];
    const branch = identity?.headRefName;
    const repo = `${tab.owner}/${tab.repo}#${tab.number}`;

    let isMerged = identity?.state === "MERGED" || act?.prState === "MERGED";
    let reviewDecision: "approved" | "changes_requested" | undefined;
    const failingChecks: string[] = [];

    if (client) {
      const checks = client.getQueryData<PrChecksPayload>(checksKey(tab));
      const session = client.getQueryData<SessionPayload>(sessionKey(tab));
      if (checks?.prState === "MERGED") {
        isMerged = true;
      }

      const review = checks?.review ?? session?.pr?.review;
      if (review) {
        if (review.decision === "approved" || review.githubDecision === "APPROVED") {
          approved++;
          reviewDecision = "approved";
        } else if (
          review.decision === "changes_requested" ||
          review.githubDecision === "CHANGES_REQUESTED"
        ) {
          changesRequested++;
          reviewDecision = "changes_requested";
        }
      }

      const rollup = checks?.checks ?? session?.pr?.checks;
      if (rollup?.checks) {
        for (const check of rollup.checks) {
          if (isFailingCheck(check)) {
            failingChecks.push(check.name);
          } else if (isRunningCheck(check)) {
            checksRunning++;
          }
        }
        if (failingChecks.length > 0) {
          checksFailed++;
        }
      }
    }

    if (isMerged) {
      merged++;
      mergedItems.push({ tab, repo, branch, title: identity?.title, failingChecks: [] });
    }
    if (reviewDecision === "approved") {
      approvedItems.push({
        tab,
        repo,
        branch,
        title: identity?.title,
        failingChecks: [],
        reviewDecision,
      });
    }
    if (failingChecks.length > 0 || reviewDecision === "changes_requested") {
      failingItems.push({
        tab,
        repo,
        branch,
        title: identity?.title,
        failingChecks,
        reviewDecision,
      });
    }
  }

  return {
    approved,
    changesRequested,
    merged,
    checksFailed,
    checksRunning,
    failingItems,
    approvedItems,
    mergedItems,
  };
};
