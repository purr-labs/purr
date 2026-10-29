import { useCallback, useMemo } from "react";
import type {
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { prRefKey } from "./prRef.ts";
import { isFailingCheck, isRunningCheck } from "./checks.ts";
import { sessionQuery } from "../queries/session.ts";
import { checksQuery } from "../queries/checks.ts";
import { projectChecks, useChecksMutationUpdates } from "../queries/checksMutations.ts";

export const useGroupStatusChecks = (
  tabs: readonly PrRefPayload[],
): Record<string, PrChecksPayload> => {
  const client = useQueryClient();
  const combine = useCallback(
    (results: readonly { data?: PrChecksPayload }[]) => {
      const record: Record<string, PrChecksPayload> = {};
      for (let i = 0; i < tabs.length; i++) {
        const data = results[i]?.data;
        if (data) record[prRefKey(tabs[i]!)] = data;
      }
      return record;
    },
    [tabs],
  );

  const queries = useMemo(
    () =>
      tabs.map((tab) => ({
        ...checksQuery(tab),
        enabled: false,
      })),
    [tabs],
  );

  const data = useQueries({ queries, combine }, client);
  const updates = useChecksMutationUpdates();
  return useMemo(() => {
    const result: Record<string, PrChecksPayload> = {};
    for (const tab of tabs) {
      const key = prRefKey(tab);
      const value = projectChecks(client, tab, data[key]);
      if (value) result[key] = value;
    }
    return result;
  }, [client, data, tabs, updates]);
};

export const useGroupStatusSessions = (
  tabs: readonly PrRefPayload[],
): Record<string, SessionPayload> => {
  const client = useQueryClient();
  const combine = useCallback(
    (results: readonly { data?: SessionPayload }[]) => {
      const record: Record<string, SessionPayload> = {};
      for (let i = 0; i < tabs.length; i++) {
        const data = results[i]?.data;
        if (data) record[prRefKey(tabs[i]!)] = data;
      }
      return record;
    },
    [tabs],
  );

  const queries = useMemo(
    () =>
      tabs.map((tab) => ({
        ...sessionQuery(tab),
        enabled: false,
      })),
    [tabs],
  );

  return useQueries({ queries, combine }, client);
};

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
  checks?: Readonly<Record<string, PrChecksPayload>> | null,
  sessions?: Readonly<Record<string, SessionPayload>> | null,
  activity?: Readonly<Record<string, PrActivityPayload>> | null,
): GroupStatusCounts => {
  let approved = 0;
  let changesRequested = 0;
  let merged = 0;
  let checksFailed = 0;
  let checksRunning = 0;
  const failingItems: GroupStatusItem[] = [];
  const approvedItems: GroupStatusItem[] = [];
  const mergedItems: GroupStatusItem[] = [];

  for (const tab of tabs) {
    const key = prRefKey(tab);
    const identity = identities[key];
    const act = activity?.[key];
    const branch = identity?.headRefName;
    const repo = `${tab.owner}/${tab.repo}#${tab.number}`;

    let isMerged = identity?.state === "MERGED" || act?.prState === "MERGED";
    let reviewDecision: "approved" | "changes_requested" | undefined;
    const failingChecks: string[] = [];

    const tabChecks = checks?.[key];
    const session = sessions?.[key];
    if (tabChecks?.prState === "MERGED") {
      isMerged = true;
    }

    const review = tabChecks?.review ?? session?.pr?.review;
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

    const rollup = tabChecks?.checks ?? session?.pr?.checks;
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
