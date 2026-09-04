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
}

/** The wire spelling of a range scope (`commit=` hash param, `?commit=` diff param). */
const RANGE_SCOPE = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/;

/** Parses `from..to` (two full 40-hex oids) — null for anything else, single oids included. */
export const parseRangeScope = (value: string): CommitRange | null => {
  const match = RANGE_SCOPE.exec(value);
  if (!match?.[1] || !match[2]) return null;
  return { from: match[1], to: match[2] };
};

/**
 * Resolves `from`/`to` against the PR's ordered commit list: both must name
 * PR commits (null otherwise), and a reversed pair is normalized rather than
 * rejected — the two endpoints denote the same span either way.
 */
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
