import { useCallback, useMemo } from "react";
import type {
  BrowsePrRow,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { effectiveReviewDecision } from "./browseCourt.ts";

import { isFailingCheck, isRunningCheck } from "./checks.ts";
import { sessionRowState } from "./sessionRow.ts";
import { usePrRevisions } from "../queries/acting.ts";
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
        if (data) record[tabs[i]!.locator] = data;
      }
      return record;
    },
    [tabs],
  );

  // Keyed by each tab's own revision, re-keyed when one changes.
  const revisions = usePrRevisions(tabs);
  const queries = useMemo(
    () =>
      tabs.map((tab) => ({
        ...checksQuery(tab),
        enabled: false,
      })),
    [tabs, revisions],
  );

  const data = useQueries({ queries, combine }, client);
  const updates = useChecksMutationUpdates();
  return useMemo(() => {
    const result: Record<string, PrChecksPayload> = {};
    for (const tab of tabs) {
      const key = tab.locator;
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
        if (data) record[tabs[i]!.locator] = data;
      }
      return record;
    },
    [tabs],
  );

  // Keyed by each tab's own revision, re-keyed when one changes.
  const revisions = usePrRevisions(tabs);
  const queries = useMemo(
    () =>
      tabs.map((tab) => ({
        ...sessionQuery(tab),
        enabled: false,
      })),
    [tabs, revisions],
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
  failureDetail?: string;
}

export interface GroupStatusCounts {
  ready: number;
  approved: number;
  changesRequested: number;
  merged: number;
  checksFailed: number;
  checksRunning: number;
  readyItems: GroupStatusItem[];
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
  let ready = 0;
  let approved = 0;
  let changesRequested = 0;
  let merged = 0;
  let checksFailed = 0;
  let checksRunning = 0;
  const readyItems: GroupStatusItem[] = [];
  const failingItems: GroupStatusItem[] = [];
  const approvedItems: GroupStatusItem[] = [];
  const mergedItems: GroupStatusItem[] = [];

  for (const tab of tabs) {
    const key = tab.locator;
    const identity = identities[key];
    const act = activity?.[key];
    const branch = identity?.headRefName;
    const repo = `${tab.repoPath}#${tab.number}`;

    let isMerged = identity?.state === "MERGED" || act?.prState === "MERGED";
    let isClosed = identity?.state === "CLOSED" || act?.prState === "CLOSED";
    let reviewDecision: "approved" | "changes_requested" | undefined;
    const failingChecks: string[] = [];

    const tabChecks = checks?.[key];
    const session = sessions?.[key];
    if (tabChecks?.prState === "MERGED") {
      isMerged = true;
    } else if (tabChecks?.prState === "CLOSED") {
      isClosed = true;
    }

    const rowState = sessionRowState(identity, act, tabChecks);
    const isReady = rowState === "ready";
    const hasConflict = rowState === "conflicts";

    const review = tabChecks?.review ?? session?.pr?.review;
    if (review) {
      if (review.decision === "approved" || review.githubDecision === "APPROVED") {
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

    const isFailing =
      failingChecks.length > 0 || reviewDecision === "changes_requested" || hasConflict;

    if (isMerged) {
      merged++;
      mergedItems.push({ tab, repo, branch, title: identity?.title, failingChecks: [] });
    } else if (!isClosed) {
      if (isReady) {
        ready++;
        readyItems.push({
          tab,
          repo,
          branch,
          title: identity?.title,
          failingChecks: [],
          ...(reviewDecision ? { reviewDecision } : {}),
        });
      } else if (isFailing) {
        failingItems.push({
          tab,
          repo,
          branch,
          title: identity?.title,
          failingChecks,
          reviewDecision,
          ...(hasConflict ? { failureDetail: "Merge conflicts" } : {}),
        });
      } else if (reviewDecision === "approved") {
        approved++;
        approvedItems.push({
          tab,
          repo,
          branch,
          title: identity?.title,
          failingChecks: [],
          reviewDecision,
        });
      }
    }
  }

  return {
    ready,
    approved,
    changesRequested,
    merged,
    checksFailed,
    checksRunning,
    readyItems,
    failingItems,
    approvedItems,
    mergedItems,
  };
};

export const computeBrowseGroupStatusCounts = (rows: readonly BrowsePrRow[]): GroupStatusCounts => {
  let ready = 0;
  let approved = 0;
  let changesRequested = 0;
  let merged = 0;
  let checksFailed = 0;
  let checksRunning = 0;
  const readyItems: GroupStatusItem[] = [];
  const failingItems: GroupStatusItem[] = [];
  const approvedItems: GroupStatusItem[] = [];
  const mergedItems: GroupStatusItem[] = [];

  for (const pr of rows) {
    const tab: PrRefPayload = {
      locator: pr.locator,
      repoPath: pr.repoPath,
      repoName: pr.repoName,
      number: pr.number,
    };
    const repo = `${pr.repoPath}#${pr.number}`;
    const branch = pr.headRefName || undefined;
    const rev = effectiveReviewDecision(pr);
    const reviewDecision: "approved" | "changes_requested" | undefined =
      rev === "APPROVED"
        ? "approved"
        : rev === "CHANGES_REQUESTED"
          ? "changes_requested"
          : undefined;

    if (reviewDecision === "changes_requested") changesRequested++;
    if (pr.checks === "FAILURE" || pr.checks === "ERROR") checksFailed++;
    else if (pr.checks === "PENDING" || pr.checks === "EXPECTED") checksRunning++;

    if (pr.state === "MERGED") {
      merged++;
      mergedItems.push({ tab, repo, branch, title: pr.title, failingChecks: [] });
      continue;
    }
    if (pr.state !== "OPEN") continue;

    if (pr.readyToMerge === true) {
      ready++;
      readyItems.push({
        tab,
        repo,
        branch,
        title: pr.title,
        failingChecks: [],
        ...(reviewDecision ? { reviewDecision } : {}),
      });
      continue;
    }

    const hasConflict = pr.mergeable === "CONFLICTING";
    const checksFailing = pr.checks === "FAILURE" || pr.checks === "ERROR";
    if (hasConflict || reviewDecision === "changes_requested" || checksFailing) {
      failingItems.push({
        tab,
        repo,
        branch,
        title: pr.title,
        failingChecks: [],
        reviewDecision,
        failureDetail: hasConflict
          ? "Merge conflicts"
          : reviewDecision === "changes_requested"
            ? "Changes requested"
            : "Checks failing",
      });
      continue;
    }

    if (reviewDecision === "approved") {
      approved++;
      approvedItems.push({
        tab,
        repo,
        branch,
        title: pr.title,
        failingChecks: [],
        reviewDecision,
      });
    }
  }

  return {
    ready,
    approved,
    changesRequested,
    merged,
    checksFailed,
    checksRunning,
    readyItems,
    failingItems,
    approvedItems,
    mergedItems,
  };
};
