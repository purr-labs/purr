import { parseScope } from "@purr/scope";

// Commit-range scope resolution: GitHub's "Files changed for a span of
// commits" view diffs `from^..to` where from/to are two commits of the PR,
// inclusive, in PR commit order. The server validates every range against
// the PR's own commit list — a range is only ever expressible as two
// endpoints of that ordered list, so contiguity is guaranteed by
// construction; unknown oids are the only way to name a bogus range.

/** A validated, normalized commit range: both oids are PR commits, `from` no later than `to`. */
export interface CommitRange {
  from: string;
  to: string;
  /**
   * Set only by the `since:<oid>` scope: diff `from..to` instead of the range
   * form's `from^..to`. A rail range means "everything these commits
   * introduced", so it includes `from`'s own diff; "since my last review"
   * means the opposite — `from` is the commit already reviewed, so its own
   * changes must stay OUT. Encoding that as an exclusive endpoint keeps one
   * downstream path (`git.rawDiff`, `review.rangeView`) for both scopes.
   */
  exclusiveFrom?: boolean;
  /** Set by since scopes resolved through a baseline: the reviewed commit R (`from` is then T). */
  reviewed?: string;
}

/** Parses `from..to` (two full 40-hex oids) using the shared @purr/scope parser. */
export const parseRangeScope = (value: string): CommitRange | null => {
  const parsed = parseScope(value);
  if (parsed?.kind === "range") {
    return { from: parsed.from, to: parsed.to };
  }
  return null;
};

/**
 * Resolves `from`/`to` against the PR's ordered commit list: both must name
 * PR commits (null otherwise), and a reversed pair is normalized rather than
 * rejected — the two endpoints denote the same span either way.
 */
/**
 * The wire spelling of the "changes since my last review" scope. A single
 * anchor oid, NOT a `from..to` pair, on purpose: the far end is always the
 * PR's current head, so the scope keeps meaning "since my review" as new
 * commits land (a baked-in range would freeze at the head it was built
 * against, and a shared deep link would silently go stale).
 */
/**
 * Full oids are what purr itself ever writes here, but an abbreviation is
 * accepted (and resolved by unique prefix, like git's own) so a shortened,
 * hand-edited deep link works instead of erroring — the client's regex accepts
 * the same range of lengths, so the two ends agree on what is even parseable.
 */
const SINCE_SCOPE = /^since:([0-9a-f]{4,40})$/;

/** Parses `since:<oid>` — null for every other scope spelling. */
export const parseSinceScope = (value: string): string | null =>
  SINCE_SCOPE.exec(value)?.[1] ?? null;

/** The scope string for a since-anchor oid. */
export const sinceScope = (oid: string): string => `since:${oid}`;

/**
 * Resolves a since-anchor into the range to diff: `anchor..head`, exclusive of
 * the anchor itself (it is already reviewed).
 *
 * The anchor must name — exactly, or by unique abbreviation — a commit of this
 * PR, the PR's `base` (the "your review predates a rebase, so all of it is
 * new to you" fallback `lastReviewPayloadFor` produces), or any submitted
 * review's commit (`extra`, design 2026-09-24 §7) — a since link may name a
 * review that itself named a commit no longer on the PR (e.g. after a
 * rebase). Anything else is rejected (null) rather than diffed against an
 * arbitrary rev, and an ambiguous abbreviation is rejected too rather than
 * silently picking one.
 */
export const resolveSince = (
  commits: readonly { oid: string }[],
  head: string,
  anchor: string,
  base?: string,
  extra: readonly string[] = [],
): CommitRange | null => {
  const candidates = [
    ...new Set([
      ...commits.map((commit) => commit.oid),
      ...(base === undefined ? [] : [base]),
      ...extra,
    ]),
  ];
  const exact = candidates.find((oid) => oid === anchor);
  const matches =
    exact === undefined ? candidates.filter((oid) => oid.startsWith(anchor)) : [exact];
  const from = matches.length === 1 ? matches[0] : undefined;
  return from === undefined ? null : { from, to: head, exclusiveFrom: true };
};

export const resolveRange = (
  commits: readonly { oid: string }[],
  from: string,
  to: string,
): CommitRange | null => {
  const fromIndex = commits.findIndex((commit) => commit.oid === from);
  const toIndex = commits.findIndex((commit) => commit.oid === to);
  if (fromIndex === -1 || toIndex === -1) return null;
  return fromIndex <= toIndex ? { from, to } : { from: to, to: from };
};
