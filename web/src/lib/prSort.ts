// The PR dashboard's sorts (design §3.3): the fetch's own sort FIELD
// (`updated`/`created` — a qualifier, so a > 100-row set truncates
// sensibly) plus two purely-local sorts the fetch never varies for
// (`court`, `checks`). Direction (asc/desc) flips ANY of the four locally,
// without a refetch.
//
// `court`/`checks` are handled DIFFERENTLY from `updated`/`created` on
// purpose (F3 of the adversarial review): `updated`/`created` have a
// genuine chronological "ascending" with no inherent "better" end, so
// `desc` is honestly just "the ascending comparator, reversed" — newest
// first. `court`/`checks` are RANKINGS with a real best/worst end (yours
// beats nobody's; failing needs eyes more than green does), and the
// design's own default is `desc` showing the most-urgent row first. A
// naive "compute one ascending order, reverse the whole ARRAY for desc"
// (the old approach) bakes "best" into ascending, so reversing it for the
// default `desc` inverts it — nobody's court above yours, green above
// failing. `courtComparator`/`checksComparator` below compute the FINAL
// order directly from `direction` instead, so "most urgent first" holds
// under the default `desc` regardless of which of the two you're on.
// `sortRows` treats their output as already-final and does NOT reverse it
// again.

import type { BrowsePrRow } from "@purr/api-types";

import { deriveCourtForRow } from "./browseCourt.ts";
import type { CourtVerdict } from "./court.ts";
import { diffTotal } from "./diffSize.ts";
// `SortDirection` ("asc" | "desc") is generic enough to share with the file
// pane's own sort toggle — one spelling of "which way", not two.
import type { SortDirection } from "./files.ts";
import { youOn, type YouByHost } from "./you.ts";

export type SortField = "updated" | "created" | "court" | "checks" | "size";

export const isSortField = (value: string): value is SortField =>
  value === "updated" ||
  value === "created" ||
  value === "court" ||
  value === "checks" ||
  value === "size";

type Comparator = (a: BrowsePrRow, b: BrowsePrRow) => number;

/** Every comparator's LAST resort: a plain PR-number tie-break, so a real
 * tie (e.g. identical `updatedAt`) sorts deterministically rather than
 * depending on `toSorted`'s stability plus whatever order the rows arrived
 * in — the old code got this "for free" only for `updated`/`created`, and
 * even there `sortRows`' blanket `.toReversed()` for `desc` reversed tied
 * groups' relative order right along with everything else (F3): reversing
 * an array with a genuine tie in it scrambles the tie, it doesn't just flip
 * the whole thing consistently. Folding `byNumber` into the ASCENDING
 * comparator up front means there ARE no true ties left by the time
 * `.toReversed()` runs, so that reversal is well-defined instead of
 * "scrambled based on fetch order".
 */
const byNumber: Comparator = (a, b) => a.number - b.number;

const byUpdated: Comparator = (a, b) =>
  Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || byNumber(a, b);
const byCreated: Comparator = (a, b) =>
  Date.parse(a.createdAt) - Date.parse(b.createdAt) || byNumber(a, b);

/** `byUpdated`, but flipped along with the OUTER direction — used as
 * `court`'s own tie-break so "most-recent-first stays most-recent-first"
 * under `desc` for ties too, not just for the primary court rank. */
const byUpdatedDirectional =
  (direction: SortDirection): Comparator =>
  (a, b) => {
    const diff = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
    const oriented = direction === "desc" ? -diff : diff;
    return oriented !== 0 ? oriented : byNumber(a, b);
  };

/**
 * Yours → author → reviewers → nobody — the design's own MOST-URGENT-FIRST
 * court ordering, expressed over `deriveCourt`'s real `{side, yours}` pair
 * rather than a single 4-way enum: "yours" outranks everything regardless
 * of which side it is (a court that's yours as author and a court that's
 * yours as reviewer are both "your move right now"), and the remaining
 * three follow `side`. Rank 3 is the MOST urgent (yours) here — see
 * `courtComparator`'s doc for why higher-is-more-urgent, not the reverse.
 */
const SIDE_RANK: Record<CourtVerdict["side"], number> = { nobody: 0, reviewers: 1, author: 2 };
const courtRank = (verdict: CourtVerdict): number => (verdict.yours ? 3 : SIDE_RANK[verdict.side]);

/**
 * Court, direction-aware (F3): "yours" first under the default `desc`,
 * author before reviewers before nobody among the rest; the mirror image
 * under `asc`. `courtRank` is highest for the most urgent verdict, so
 * `desc` (most-urgent-first) is `rankB - rankA` directly — no array-level
 * reversal, so unlike the old code, direction can never invert the
 * design's own priority. Ties fall through to `byUpdatedDirectional`
 * (flipped the same way as the primary rank, so "most-recent-first" stays
 * consistent for ties too), which itself falls through to `byNumber` —
 * deterministic in both directions.
 */
const courtComparator =
  (direction: SortDirection, you: YouByHost): Comparator =>
  (a, b) => {
    const rankA = courtRank(deriveCourtForRow(a, youOn(you, a)));
    const rankB = courtRank(deriveCourtForRow(b, youOn(you, b)));
    const diff = direction === "desc" ? rankB - rankA : rankA - rankB;
    return diff !== 0 ? diff : byUpdatedDirectional(direction)(a, b);
  };

/** Higher is MORE urgent (needs eyes) — see `checksComparator`'s doc for why
 * `null` (no commit selected yet) is handled outside this table entirely
 * rather than folded into a reversible rank. */
const CHECKS_RANK: Record<string, number> = {
  SUCCESS: 0,
  PENDING: 1,
  EXPECTED: 1,
  FAILURE: 2,
  ERROR: 2,
};

/**
 * Checks, direction-aware (F3): failing-first under the default `desc`
 * (the design's own "a red PR is the one that needs eyes" priority),
 * success-first under `asc` — and UNKNOWN (no commit selected yet) sorts
 * after every KNOWN state in BOTH directions, never at the top just
 * because the direction flipped. Computing the final order here, rather
 * than composing an ascending comparator and reversing the whole ARRAY for
 * `desc` (the old approach), is what makes that "unknown never jumps to
 * the top" invariant enforceable at all — an array-level reversal has no
 * way to pin one value to one end regardless of direction.
 */
const checksComparator =
  (direction: SortDirection): Comparator =>
  (a, b) => {
    const rankA = a.checks === null ? null : (CHECKS_RANK[a.checks] ?? null);
    const rankB = b.checks === null ? null : (CHECKS_RANK[b.checks] ?? null);
    if (rankA === null && rankB === null) return byNumber(a, b);
    if (rankA === null) return 1; // unknown always after a known state
    if (rankB === null) return -1;
    const diff = direction === "desc" ? rankB - rankA : rankA - rankB;
    return diff !== 0 ? diff : byNumber(a, b);
  };

/**
 * Diff size (`additions + deletions`), direction-aware: largest-first under
 * `desc`, smallest-first under `asc`. Rows without size data sort after every
 * row with known size in BOTH directions, matching `checksComparator`'s
 * unknown-always-last invariant. Ties break by `changedFiles` in the same
 * direction, then by PR number.
 */
const sizeComparator =
  (direction: SortDirection): Comparator =>
  (a, b) => {
    const totalA = diffTotal(a);
    const totalB = diffTotal(b);
    if (totalA === null && totalB === null) return byNumber(a, b);
    if (totalA === null) return 1;
    if (totalB === null) return -1;
    const diff = direction === "desc" ? totalB - totalA : totalA - totalB;
    if (diff !== 0) return diff;
    const filesA = a.changedFiles;
    const filesB = b.changedFiles;
    if (filesA === undefined && filesB === undefined) return byNumber(a, b);
    if (filesA === undefined) return 1;
    if (filesB === undefined) return -1;
    const filesDiff = direction === "desc" ? filesB - filesA : filesA - filesB;
    return filesDiff !== 0 ? filesDiff : byNumber(a, b);
  };

/**
 * Sorts a copy of `rows` (never mutates the input — React state holds the
 * fetched array). `updated`/`created` keep the simple "ascending comparator,
 * reversed for desc" shape (their ascending order has no urgency baked in,
 * so reversing it is honest); `court`/`checks`/`size` compute the
 * direction-aware final order directly (see their comparators' docs, F3) and
 * are NOT reversed again here.
 */
export const sortRows = (
  rows: readonly BrowsePrRow[],
  field: SortField,
  direction: SortDirection,
  /** The logins that count as you on each server: the court sort ranks your court first. */
  you: YouByHost,
): BrowsePrRow[] => {
  if (field === "court") return rows.toSorted(courtComparator(direction, you));
  if (field === "checks") return rows.toSorted(checksComparator(direction));
  if (field === "size") return rows.toSorted(sizeComparator(direction));
  const sorted = rows.toSorted(field === "created" ? byCreated : byUpdated);
  return direction === "desc" ? sorted.toReversed() : sorted;
};
