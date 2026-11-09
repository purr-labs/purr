// The PR dashboard's REFINEMENTS (design §3.2) — every one of them a pure,
// LOCAL predicate over a row already in hand. Deliberately never a network
// call: the rows are already fetched (≤ 100), so a qualifier round-trip per
// toggle would cost a call and a spinner for nothing.
//
// The one exception the design calls out — "Unresolved" needing
// `unresolvedThreads`, which is itself opt-in server-side (see src/browse.ts)
// — is NOT handled here: whether to add `?unresolved=1` to the fetch is the
// component's job (it owns the fetch key), not this pure module's.

import type { BrowsePrRow } from "@purr/api-types";

import { deriveCourtForRow, effectiveReviewDecision } from "./browseCourt.ts";

export type RefinementId = "waitingOnYou" | "draft" | "stale" | "readyToMerge" | "unresolved";

/** Button order mirrors the design's layout line (§3.1). */
export const REFINEMENTS: readonly { id: RefinementId; label: string }[] = [
  { id: "waitingOnYou", label: "Waiting on you" },
  { id: "draft", label: "Draft" },
  { id: "stale", label: "Stale" },
  { id: "readyToMerge", label: "Ready to merge" },
  { id: "unresolved", label: "Unresolved" },
];

export type BrowseReview = "any" | "approved" | "changesRequested" | "reviewRequired" | "noReview";

export const BROWSE_REVIEWS: readonly { id: BrowseReview; label: string }[] = [
  { id: "any", label: "Any" },
  { id: "approved", label: "Approved" },
  { id: "changesRequested", label: "Changes requested" },
  { id: "reviewRequired", label: "Required" },
  { id: "noReview", label: "None" },
];

export const DEFAULT_REVIEW: BrowseReview = "any";

export const isBrowseReview = (value: unknown): value is BrowseReview =>
  value === "any" ||
  value === "approved" ||
  value === "changesRequested" ||
  value === "reviewRequired" ||
  value === "noReview";

export const matchesReview = (pr: BrowsePrRow, review: BrowseReview): boolean => {
  switch (review) {
    case "any":
      return true;
    case "approved":
      return effectiveReviewDecision(pr) === "APPROVED";
    case "changesRequested":
      return effectiveReviewDecision(pr) === "CHANGES_REQUESTED";
    case "reviewRequired":
      return pr.reviewDecision === "REVIEW_REQUIRED";
    case "noReview":
      return pr.reviewDecision === null && pr.latestReviews.length === 0;
    default:
      return false;
  }
};

/** 3/7/14 — the design's own choices for "stale"; 7 is the default. */
export const STALE_DAY_OPTIONS = [3, 7, 14] as const;
export type StaleDays = (typeof STALE_DAY_OPTIONS)[number];

export const isStaleDays = (value: number): value is StaleDays =>
  STALE_DAY_OPTIONS.some((option) => option === value);

export interface RefinementContext {
  /** Login, or null when `gh` is unauthed/unreachable — `waitingOnYou` (via
   * `deriveCourtForRow`) then never matches, rather than throwing. */
  viewer: string | null;
  now: number;
  staleDays: StaleDays;
}

// `reviewRequired`/`noReview` are the two refinements that legitimately DO
// read the raw `reviewDecision` field: `reviewRequired` means GitHub's own
// branch-protection verdict, which has no reviewer-derived equivalent (and
// happens to be the one raw-field case that reads correctly on an
// unprotected repo too — it simply never appears there); `noReview`
// degrades to "no actual reviews" via its OWN `latestReviews.length === 0`
// check regardless of whatever `reviewDecision` says.
const isReadyToMerge = (pr: BrowsePrRow): boolean =>
  effectiveReviewDecision(pr) === "APPROVED" &&
  pr.checks === "SUCCESS" &&
  !pr.isDraft &&
  pr.mergeable === "MERGEABLE";

const PREDICATES: Record<RefinementId, (pr: BrowsePrRow, ctx: RefinementContext) => boolean> = {
  waitingOnYou: (pr, ctx) => deriveCourtForRow(pr, ctx.viewer).yours,
  draft: (pr) => pr.isDraft,
  stale: (pr, ctx) => ctx.now - Date.parse(pr.updatedAt) > ctx.staleDays * 86_400_000,
  readyToMerge: isReadyToMerge,
  unresolved: (pr) => (pr.unresolvedThreads ?? 0) > 0,
};

/** All active refinements ANDed — an empty set matches everything. */
export const matchesRefinements = (
  pr: BrowsePrRow,
  active: ReadonlySet<RefinementId>,
  ctx: RefinementContext,
): boolean => {
  for (const id of active) {
    if (!PREDICATES[id](pr, ctx)) return false;
  }
  return true;
};

export const applyRefinements = (
  rows: readonly BrowsePrRow[],
  active: ReadonlySet<RefinementId>,
  ctx: RefinementContext,
): BrowsePrRow[] => rows.filter((row) => matchesRefinements(row, active, ctx));

/**
 * Group-by-repo (§3.3): partitions ALREADY-SORTED rows under repo headers, in
 * first-appearance order — a local toggle, and a no-op under a `repo` scope
 * (there is only ever one group, so the component skips rendering headers
 * there rather than calling this at all).
 */
export const groupByRepo = (rows: readonly BrowsePrRow[]): [string, BrowsePrRow[]][] => {
  const order: string[] = [];
  const groups = new Map<string, BrowsePrRow[]>();
  for (const row of rows) {
    const key = `${row.owner}/${row.repo}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(row);
    } else {
      groups.set(key, [row]);
      order.push(key);
    }
  }
  return order.map((key) => [key, groups.get(key)!]);
};
