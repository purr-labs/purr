// The PR dashboard's sorts (design §3.3): the fetch's own sort FIELD
// (`updated`/`created` — a qualifier, so a > 100-row set truncates
// sensibly) plus two purely-local sorts the fetch never varies for
// (`court`, `checks`). Direction (asc/desc) flips ANY of the four locally,
// without a refetch — this module is that flip plus the two local
// comparators; `updated`/`created`'s own base order comes from the server
// and is only re-imposed here when a REFINEMENT has re-ordered nothing (it
// never does — `Array.prototype.filter` preserves order — so re-sorting
// after a refinement is redundant but harmless).

import type { BrowsePrRow } from "@purr/api-types";

import { deriveCourtForRow } from "./browseCourt.ts";
import type { CourtVerdict } from "./court.ts";
// `SortDirection` ("asc" | "desc") is generic enough to share with the file
// pane's own sort toggle — one spelling of "which way", not two.
import type { SortDirection } from "./files.ts";

export type SortField = "updated" | "created" | "court" | "checks";

export const isSortField = (value: string): value is SortField =>
  value === "updated" || value === "created" || value === "court" || value === "checks";

/**
 * Yours → author → reviewers → nobody — the design's own court ordering,
 * expressed over `deriveCourt`'s real `{side, yours}` pair rather than a
 * single 4-way enum: "yours" outranks everything regardless of which side
 * it is (a court that's yours as author and a court that's yours as
 * reviewer are both "your move right now"), and the remaining three follow
 * `side` directly.
 */
const SIDE_RANK: Record<CourtVerdict["side"], number> = { author: 1, reviewers: 2, nobody: 3 };
const courtRank = (verdict: CourtVerdict): number => (verdict.yours ? 0 : SIDE_RANK[verdict.side]);

/** Failing first: a red PR is the one that needs eyes. Unknown (no commit
 * selected yet) sorts after every known state, never before. */
const CHECKS_RANK: Record<string, number> = {
  FAILURE: 0,
  ERROR: 0,
  PENDING: 1,
  EXPECTED: 1,
  SUCCESS: 2,
};
const checksRank = (checks: BrowsePrRow["checks"]): number =>
  checks === null ? 3 : (CHECKS_RANK[checks] ?? 3);

type Comparator = (a: BrowsePrRow, b: BrowsePrRow) => number;

const byUpdated: Comparator = (a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
const byCreated: Comparator = (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt);
const byChecks: Comparator = (a, b) => checksRank(a.checks) - checksRank(b.checks);

/** A lookup, not a `switch`, so every `SortField` is provably covered — no
 * branch can fall through to an implicit `undefined` comparator. */
const COMPARATORS: Record<SortField, (viewer: string | null) => Comparator> = {
  updated: () => byUpdated,
  created: () => byCreated,
  checks: () => byChecks,
  court: (viewer) => (a, b) => {
    const diff = courtRank(deriveCourtForRow(a, viewer)) - courtRank(deriveCourtForRow(b, viewer));
    return diff !== 0 ? diff : byUpdated(a, b);
  },
};

/**
 * Sorts a copy of `rows` (never mutates the input — React state holds the
 * fetched array). `direction: "desc"` is the ascending comparator reversed,
 * so "newest/most-broken first" and "oldest/healthiest first" are the same
 * comparator both ways, never two independently-written orderings that could
 * drift apart.
 */
export const sortRows = (
  rows: readonly BrowsePrRow[],
  field: SortField,
  direction: SortDirection,
  viewer: string | null,
): BrowsePrRow[] => {
  const sorted = rows.toSorted(COMPARATORS[field](viewer));
  return direction === "desc" ? sorted.toReversed() : sorted;
};
