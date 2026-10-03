import { parseContext } from "@purr/scope";

const short = (oid: string): string => oid.slice(0, 7);

/**
 * A reviewer-facing name for a view context key (presentation only; keys are
 * built on the server). A pair is a commit when its `before` is the commit's
 * first parent — the parent the server diffs a commit view against, so a
 * merge's own context reads as its commit even though its first parent is
 * not the list's previous commit. Only a payload without parents falls back
 * to adjacency (the previous PR commit, or the base for the first). Any
 * other pair is a range. A pair whose `after` is not a PR commit (a record
 * carried across a rewrite keeps the context it was made in, rebase
 * carry-over spec §4.3) is a range no longer in this PR.
 */
export const contextLabel = (
  key: string,
  commits: readonly { oid: string; parents?: readonly string[] }[],
  base: string,
): string => {
  const c = parseContext(key);
  if (!c) return "an earlier view";
  if (c.kind === "all") return "All changes";
  if (c.kind === "since") return `changes since review at ${short(c.oid)}`;
  const range = `range ${short(c.before)}..${short(c.after)}`;
  const i = commits.findIndex((x) => x.oid === c.after);
  if (i < 0) return `${range} (no longer in this PR)`;
  const parent = commits[i]!.parents?.[0] ?? (i === 0 ? base : commits[i - 1]!.oid);
  return parent === c.before ? `commit ${short(c.after)}` : range;
};

/**
 * A reviewed line's hover text naming every view whose marks cover it
 * ("Reviewed in All changes and in commit abc1234"), or undefined when its
 * owners are unknown (an optimistic payload) — never a guess.
 */
export const provenanceTitle = (
  owners: readonly string[] | undefined,
  commits: readonly { oid: string }[],
  base: string,
): string | undefined => {
  if (!owners || owners.length === 0) return undefined;
  const labels = [...new Set(owners.map((key) => contextLabel(key, commits, base)))];
  return `Reviewed in ${labels.join(" and in ")}`;
};
