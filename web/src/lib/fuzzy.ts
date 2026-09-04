// Pure fuzzy ranking for the PR selector. The server gathers candidates
// (recents + yours + the scoped search); this scorer ranks the union
// client-side against number, title, branch, and repo, so queries like
// "purr theme", "faux-org/demo 42", or "1358" all land the right PR on top.
//
// The scope chip changes WHICH fields carry information, which is the whole
// reason it makes the scoring make sense (feedback #19):
//
//   repo    the repo is already decided, so repo fields score NOTHING and a
//           slash is a literal branch character (`feat/foo`)
//   owner   the owner is decided; the repo NAME still discriminates
//   global  every field, plus the dual scoped/plain slash parse

import type { FinderScope } from "@purr/api-types";

import { inScope } from "./finderScope.ts";

export interface FuzzyPr {
  owner: string;
  repo: string;
  number: number;
  title?: string;
  branch?: string;
}

/** True when every character of `needle` appears in `hay` in order. Shared with
 * the file-path matcher (lib/files.ts), which uses it for loose leaf-segment matching. */
export const isSubsequence = (needle: string, hay: string): boolean => {
  let at = 0;
  for (const char of needle) {
    at = hay.indexOf(char, at);
    if (at === -1) return false;
    at++;
  }
  return true;
};

/**
 * How well `token` matches one lowercase field, in [0, 1]:
 * exact > prefix > word-prefix > substring > subsequence. Subsequence needs
 * three characters — shorter tokens scatter-match almost anything.
 */
const matchQuality = (token: string, field: string | undefined): number => {
  if (!field) return 0;
  if (field === token) return 1;
  if (field.startsWith(token)) return 0.8;
  const index = field.indexOf(token);
  if (index > 0 && !/[a-z0-9]/.test(field.charAt(index - 1))) return 0.7;
  if (index > 0) return 0.5;
  return token.length >= 3 && isSubsequence(token, field) ? 0.25 : 0;
};

/**
 * Field weights: an exact PR number dominates everything; repo beats title
 * beats branch, so "faux-org/demo 42" and "purr theme" (repo + title) outrank
 * title-only or branch-only hits.
 */
const WEIGHTS = { repoFull: 30, repoName: 25, title: 20, branch: 18, owner: 15 } as const;
const NUMBER_EXACT = 100;
const NUMBER_PREFIX = 40;

interface Candidate {
  numberStr: string;
  repoFull: string;
  repoName: string;
  owner: string;
  title: string | undefined;
  branch: string | undefined;
}

const toCandidate = (pr: FuzzyPr): Candidate => ({
  numberStr: String(pr.number),
  repoFull: `${pr.owner}/${pr.repo}`.toLowerCase(),
  repoName: pr.repo.toLowerCase(),
  owner: pr.owner.toLowerCase(),
  title: pr.title?.toLowerCase(),
  branch: pr.branch?.toLowerCase(),
});

const numberScore = (token: string, pr: Candidate): number => {
  const digits = token.startsWith("#") ? token.slice(1) : token;
  if (!/^\d+$/.test(digits)) return 0;
  if (digits === pr.numberStr) return NUMBER_EXACT;
  return pr.numberStr.startsWith(digits) ? NUMBER_PREFIX : 0;
};

/** A token's best score against the repo-identifying fields only. */
const repoScore = (token: string, pr: Candidate): number =>
  Math.max(
    WEIGHTS.repoFull * matchQuality(token, pr.repoFull),
    WEIGHTS.repoName * matchQuality(token, pr.repoName),
    WEIGHTS.owner * matchQuality(token, pr.owner),
  );

/** A token's best score against the non-repo fields: number, title, branch. */
const contentScore = (token: string, pr: Candidate): number =>
  Math.max(
    numberScore(token, pr),
    WEIGHTS.title * matchQuality(token, pr.title),
    WEIGHTS.branch * matchQuality(token, pr.branch),
  );

/**
 * A token's best score, given which fields the scope has left informative.
 * Under a `repo` chip the repo fields are constant across every candidate, so
 * scoring them would only add the same number to everyone — noise that dilutes
 * the fields that actually distinguish PRs.
 */
const tokenScore = (token: string, pr: Candidate, scope: FinderScope["kind"]): number => {
  if (scope === "repo") return contentScore(token, pr);
  if (scope === "owner") {
    return Math.max(contentScore(token, pr), WEIGHTS.repoName * matchQuality(token, pr.repoName));
  }
  return Math.max(numberScore(token, pr), repoScore(token, pr), contentScore(token, pr));
};

/** The plain parse's whole-query score against a prepared candidate. */
const plainScore = (
  query: string,
  candidate: Candidate,
  scope: FinderScope["kind"] = "global",
): number => {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 1;
  let total = 0;
  for (const token of tokens) {
    const score = tokenScore(token, candidate, scope);
    if (score === 0) return 0;
    total += score;
  }
  return total;
};

/**
 * The whole-query score: every whitespace-separated token must match some
 * field (AND), each contributing its best field score. 0 means no match; a
 * blank query matches everything equally at 1.
 */
export const scorePr = (
  query: string,
  pr: FuzzyPr,
  scope: FinderScope["kind"] = "global",
): number => plainScore(query, toCandidate(pr), scope);

/**
 * The scoped parse: the text before the query's FIRST slash fuzzy-matches the
 * repo (owner and/or name), and everything after it — whitespace-tokenized —
 * matches title, branch, or number, so `purr/whitespa tog` finds "Whitespace
 * toggle" in faux-org/demo. An empty rest (`purr/`) scopes to the repo alone.
 * 0 when the query has no slash, no repo fragment, or either half misses.
 */
export const scorePrScoped = (query: string, pr: FuzzyPr): number => {
  const trimmed = query.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return 0;
  const candidate = toCandidate(pr);
  const repo = repoScore(trimmed.slice(0, slash), candidate);
  if (repo === 0) return 0;
  let total = repo;
  for (const token of trimmed
    .slice(slash + 1)
    .split(/\s+/)
    .filter(Boolean)) {
    const score = contentScore(token, candidate);
    if (score === 0) return 0;
    total += score;
  }
  return total;
};

/**
 * A slash query parses BOTH ways and the results merge: scoped (repo before
 * the slash, content after) and plain (the slash is literal text — a branch
 * like `feat/foo`). One score per PR, so the merge cannot duplicate a PR.
 * The bonus outranks any achievable plain score, so WITHIN a tier a scoped
 * hit beats every plain-only hit — the hard tiers in `rankPrs` still
 * dominate: a plain-only open tab sits above a scoped remote hit.
 */
const SCOPED_BONUS = 100000;

/** The default: no chip, every field informative. */
const GLOBAL_SCOPE: FinderScope = { kind: "global" };

const dualScore = (query: string, pr: FuzzyPr): number => {
  const plain = scorePr(query, pr);
  const scoped = scorePrScoped(query, pr);
  return scoped > 0 ? SCOPED_BONUS + scoped + plain : plain;
};

/**
 * Drops a repo fragment the chip has already made redundant.
 *
 * Before the chip existed, `purr/whitespace` meant "repo purr, text
 * whitespace", and that is what the help screen taught. Under a repo chip the
 * repo half carries no information — so without this the muscle-memory query
 * scores ZERO against every candidate and a returning user gets an empty list
 * for a query that used to work. When the fragment names the chip's own repo it
 * is simply dropped and the remainder is the query; when it names something
 * else it is left alone (so `feat/foo` still matches a branch literally, and a
 * genuinely different repo still gets the "Search in owner/name" row).
 */
export const withoutRedundantRepo = (query: string, scope: FinderScope): string => {
  if (scope.kind !== "repo") return query;
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const full = `${scope.owner}/${scope.repo}`;
  // The full pair, exactly as the global scope would have parsed it.
  if (lower === full) return "";
  if (lower.startsWith(`${full} `)) return trimmed.slice(full.length + 1);
  // A fragment before the first slash: it must name THIS repo (by name or by
  // owner) for the rest to be the query.
  const slash = lower.indexOf("/");
  if (slash <= 0) return query;
  const head = lower.slice(0, slash);
  const names = scope.repo.startsWith(head) || scope.owner.startsWith(head);
  return names ? trimmed.slice(slash + 1) : query;
};

/**
 * Candidates matching `query`, best first; ties keep the input order (the
 * server puts recents first, so equal scores favor them). A blank query
 * returns the input as-is (minus tier ordering, below).
 *
 * `tierOf` imposes HARD tiers (lower first): a candidate in a better tier
 * sorts above every candidate in a worse one no matter the match quality —
 * the selector uses this for open tabs → recents → yours → remote hits, so a
 * remote result can never outrank what the user was just working on. Match
 * quality (then input order) sorts within a tier.
 *
 * `scope` is a HARD FILTER applied before any scoring: out-of-scope candidates
 * are gone, not demoted. Under a repo chip that also switches the scorer to
 * number/title/branch only and makes a slash literal, so `feat/foo` matches a
 * branch instead of being read as a repo fragment.
 */
export const rankPrs = <T extends FuzzyPr>(
  query: string,
  prs: T[],
  tierOf: (pr: T) => number = () => 0,
  { scope = GLOBAL_SCOPE }: { scope?: FinderScope } = {},
): T[] => {
  const effective = withoutRedundantRepo(query, scope);
  const blank = !effective.trim();
  const scoreOf = (pr: T): number =>
    scope.kind === "global" ? dualScore(effective, pr) : scorePr(effective, pr, scope.kind);
  const scored = prs
    .filter((pr) => inScope(scope, pr))
    .map((pr) => ({ pr, tier: tierOf(pr), score: blank ? 1 : scoreOf(pr) }))
    .filter(({ score }) => score > 0);
  return scored.toSorted((a, b) => a.tier - b.tier || b.score - a.score).map(({ pr }) => pr);
};
