// Pure fuzzy ranking for the PR selector and dashboard text filter. The server
// gathers candidates (recents + yours + scope prefetch + text search); this
// scorer ranks the union client-side against number, title, branch, author, and
// repo, so queries like "demo theme", "faux-org/demo 42", or "1358" all land
// the right PR on top.
//
// Candidates are ranked in three quality bands rather than hard source tiers:
//
//   band 0  every token matches strongly (number, exact, prefix, word-prefix,
//           or substring on some field) — sorted by score desc, then tier
//           (tab < recent < yours < scope < search), then searchRank, then
//           input order
//   band 1  a GitHub text-search hit (`searchRank !== undefined`) not in band 0
//           (e.g. matched in the PR body) — never dropped, kept in GitHub's
//           own relevance order (`searchRank` ascending) regardless of `source`
//   band 2  every token matches, at least one only as a subsequence — sorted
//           by score desc, then tier, then searchRank, then input order
//
// The scope chip changes WHICH fields carry information, which is the whole
// reason it makes the scoring make sense (feedback #19):
//
//   repo    the repo is already decided, so repo fields score NOTHING and a
//           slash is a literal branch character (`feat/foo`)
//   owner   the owner is decided; the repo NAME still discriminates
//   all     every field, plus the dual scoped/plain slash parse

import { ALL_SCOPE, type PrRefPayload, type ScopePayload } from "@purr/api-types";

import { inScope } from "./finderScope.ts";

export interface FuzzyPr {
  repoPath: string;
  repoName: string;
  repoOwner: string;
  number: number;
  title?: string;
  branch?: string;
  author?: string;
  searchRank?: number;
  scopes?: PrRefPayload["scopes"];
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

type QualityFn = (token: string, field: string | undefined) => number;

/**
 * Strong match quality on one lowercase field, in [0, 1]:
 * exact > prefix > word-prefix > substring. Excludes subsequence-only matches.
 */
const strongQuality: QualityFn = (token: string, field: string | undefined): number => {
  if (!field) return 0;
  if (field === token) return 1;
  if (field.startsWith(token)) return 0.8;
  const index = field.indexOf(token);
  if (index > 0 && !/[a-z0-9]/.test(field.charAt(index - 1))) return 0.7;
  if (index > 0) return 0.5;
  return 0;
};

/**
 * How well `token` matches one lowercase field, in [0, 1]:
 * exact > prefix > word-prefix > substring > subsequence. Subsequence needs
 * three characters — shorter tokens scatter-match almost anything.
 */
const matchQuality: QualityFn = (token: string, field: string | undefined): number => {
  if (!field) return 0;
  const strong = strongQuality(token, field);
  if (strong > 0) return strong;
  return token.length >= 3 && isSubsequence(token, field) ? 0.25 : 0;
};

/**
 * Field weights: an exact PR number dominates everything; repo beats title
 * beats branch beats author, so "faux-org/demo 42" and "demo theme" (repo +
 * title) outrank title-only, branch-only, or author-only hits.
 */
const WEIGHTS = {
  repoFull: 30,
  repoName: 25,
  title: 20,
  branch: 18,
  author: 16,
  owner: 15,
} as const;
const NUMBER_EXACT = 100;
const NUMBER_PREFIX = 40;

interface Candidate {
  numberStr: string;
  repoFull: string;
  repoName: string;
  owner: string;
  title: string | undefined;
  branch: string | undefined;
  author: string | undefined;
}

const toCandidate = (pr: FuzzyPr): Candidate => ({
  numberStr: String(pr.number),
  repoFull: pr.repoPath.toLowerCase(),
  // What the user types for a repo or an owner, as the server named them: never split out of the path.
  repoName: pr.repoName.toLowerCase(),
  owner: pr.repoOwner.toLowerCase(),
  title: pr.title?.toLowerCase(),
  branch: pr.branch?.toLowerCase(),
  author: pr.author?.toLowerCase(),
});

const numberScore = (token: string, pr: Candidate): number => {
  const digits = token.startsWith("#") ? token.slice(1) : token;
  if (!/^\d+$/.test(digits)) return 0;
  if (digits === pr.numberStr) return NUMBER_EXACT;
  return pr.numberStr.startsWith(digits) ? NUMBER_PREFIX : 0;
};

/** A token's best score against the repo-identifying fields only. */
const repoScore = (token: string, pr: Candidate, quality: QualityFn = matchQuality): number =>
  Math.max(
    WEIGHTS.repoFull * quality(token, pr.repoFull),
    WEIGHTS.repoName * quality(token, pr.repoName),
    WEIGHTS.owner * quality(token, pr.owner),
  );

/** A token's best score against the non-repo fields: number, title, branch, author. */
const contentScore = (token: string, pr: Candidate, quality: QualityFn = matchQuality): number =>
  Math.max(
    numberScore(token, pr),
    WEIGHTS.title * quality(token, pr.title),
    WEIGHTS.branch * quality(token, pr.branch),
    WEIGHTS.author * quality(token, pr.author),
  );

/**
 * A token's best score, given which fields the scope has left informative.
 * Under a `repo` chip the repo fields are constant across every candidate, so
 * scoring them would only add the same number to everyone — noise that dilutes
 * the fields that actually distinguish PRs.
 */
const tokenScore = (
  token: string,
  pr: Candidate,
  scope: ScopePayload["kind"],
  quality: QualityFn = matchQuality,
): number => {
  if (scope === "repo") return contentScore(token, pr, quality);
  if (scope === "owner") {
    return Math.max(
      contentScore(token, pr, quality),
      WEIGHTS.repoName * quality(token, pr.repoName),
    );
  }
  return Math.max(
    numberScore(token, pr),
    repoScore(token, pr, quality),
    contentScore(token, pr, quality),
  );
};

/** The plain parse's whole-query score against a prepared candidate. */
const plainScore = (
  query: string,
  candidate: Candidate,
  scope: ScopePayload["kind"] = "all",
  quality: QualityFn = matchQuality,
): number => {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 1;
  let total = 0;
  for (const token of tokens) {
    const score = tokenScore(token, candidate, scope, quality);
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
export const scorePr = (query: string, pr: FuzzyPr, scope: ScopePayload["kind"] = "all"): number =>
  plainScore(query, toCandidate(pr), scope);

/**
 * The scoped parse: the text before the query's FIRST slash fuzzy-matches the
 * repo (owner and/or name), and everything after it — whitespace-tokenized —
 * matches title, branch, author, or number, so `purr/whitespa tog` finds
 * "Whitespace toggle" in faux-org/demo. An empty rest (`demo/`) scopes to the
 * repo alone. 0 when the query has no slash, no repo fragment, or either half
 * misses.
 */
const scopedScoreWith = (query: string, candidate: Candidate, quality: QualityFn): number => {
  const trimmed = query.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return 0;
  const repo = repoScore(trimmed.slice(0, slash), candidate, quality);
  if (repo === 0) return 0;
  let total = repo;
  for (const token of trimmed
    .slice(slash + 1)
    .split(/\s+/)
    .filter(Boolean)) {
    const score = contentScore(token, candidate, quality);
    if (score === 0) return 0;
    total += score;
  }
  return total;
};

export const scorePrScoped = (query: string, pr: FuzzyPr): number =>
  scopedScoreWith(query, toCandidate(pr), matchQuality);

/**
 * A slash query parses BOTH ways and the results merge: scoped (repo before
 * the slash, content after) and plain (the slash is literal text — a branch
 * like `feat/foo`). One score per PR, so the merge cannot duplicate a PR.
 * The bonus outranks any achievable plain score, so within band 0 (or band 2)
 * a scoped hit beats every plain-only hit.
 */
const SCOPED_BONUS = 100000;

const dualScore = (query: string, candidate: Candidate): number => {
  const plain = plainScore(query, candidate, "all", matchQuality);
  const scoped = scopedScoreWith(query, candidate, matchQuality);
  return scoped > 0 ? SCOPED_BONUS + scoped + plain : plain;
};

const isStrongMatch = (query: string, candidate: Candidate, scope: ScopePayload["kind"]): boolean =>
  scope === "all"
    ? plainScore(query, candidate, "all", strongQuality) > 0 ||
      scopedScoreWith(query, candidate, strongQuality) > 0
    : plainScore(query, candidate, scope, strongQuality) > 0;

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
 *
 * The chip's repo is named as any PR in it names its own; with none there is
 * nothing to rank either.
 */
const withoutRedundantRepo = (
  query: string,
  { repoOwner, repoName }: Pick<FuzzyPr, "repoOwner" | "repoName">,
): string => {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const owner = repoOwner.toLowerCase();
  const repo = repoName.toLowerCase();
  const full = `${owner}/${repo}`;
  // The full pair, exactly as it is parsed under no chip.
  if (lower === full) return "";
  if (lower.startsWith(`${full} `)) return trimmed.slice(full.length + 1);
  // A fragment before the first slash: it must name THIS repo (by name or by
  // owner) for the rest to be the query.
  const slash = lower.indexOf("/");
  if (slash <= 0) return query;
  const head = lower.slice(0, slash);
  const names = repo.startsWith(head) || owner.startsWith(head);
  return names ? trimmed.slice(slash + 1) : query;
};

const rankTieBreak = (aRank: number | undefined, bRank: number | undefined): number => {
  if (aRank === bRank) return 0;
  if (aRank === undefined) return 1;
  if (bRank === undefined) return -1;
  return aRank - bRank;
};

/**
 * Ranks candidates matching `query` across three quality bands:
 *
 * - **Band 0 (all tokens strong):** Every token matches via number, exact,
 *   prefix, word-prefix, or substring on some field. Sorted by score descending,
 *   then `tierOf` ascending (tab < recent < yours < scope < search), then
 *   `searchRank` ascending, then input order.
 * - **Band 1 (GitHub search hit):** A candidate with a defined `searchRank` not
 *   in band 0 (e.g. matched in the PR body on GitHub, even if also present in
 *   prefetch/recents/tabs). Never dropped; ordered by `searchRank` ascending
 *   (GitHub's own order).
 * - **Band 2 (fuzzy subsequence):** Every token matches, with at least one
 *   matching only as a subsequence. Sorted by score descending, then `tierOf`
 *   ascending, then `searchRank` ascending, then input order.
 *
 * Candidates with no match and no `searchRank` are dropped. A blank query keeps
 * every in-scope candidate ordered by `tierOf` then input order.
 *
 * `scope` is a HARD FILTER applied before any scoring: out-of-scope candidates
 * are gone, not demoted. Under a repo chip that also switches the scorer to
 * number/title/branch/author only and makes a slash literal, so `feat/foo`
 * matches a branch instead of being read as a repo fragment.
 */
export const rankPrs = <T extends FuzzyPr>(
  query: string,
  prs: T[],
  tierOf: (pr: T) => number = () => 0,
  { scope = ALL_SCOPE }: { scope?: ScopePayload } = {},
): T[] => {
  const inScopePrs = prs.filter((pr) => inScope(scope, pr));
  const [inRepo] = scope.kind === "repo" ? inScopePrs : [];
  const effective = inRepo === undefined ? query : withoutRedundantRepo(query, inRepo);
  if (!effective.trim()) {
    return inScopePrs
      .map((pr, index) => ({ pr, tier: tierOf(pr), index }))
      .toSorted((a, b) => a.tier - b.tier || a.index - b.index)
      .map(({ pr }) => pr);
  }
  const classified: { pr: T; band: 0 | 1 | 2; score: number; tier: number; index: number }[] = [];
  for (let index = 0; index < inScopePrs.length; index++) {
    const pr = inScopePrs[index]!;
    const candidate = toCandidate(pr);
    const score =
      scope.kind === "all"
        ? dualScore(effective, candidate)
        : plainScore(effective, candidate, scope.kind, matchQuality);
    if (score > 0 && isStrongMatch(effective, candidate, scope.kind)) {
      classified.push({ pr, band: 0, score, tier: tierOf(pr), index });
    } else if (pr.searchRank !== undefined) {
      classified.push({ pr, band: 1, score: 0, tier: tierOf(pr), index });
    } else if (score > 0) {
      classified.push({ pr, band: 2, score, tier: tierOf(pr), index });
    }
  }
  return classified
    .toSorted((a, b) => {
      if (a.band !== b.band) return a.band - b.band;
      if (a.band === 1) {
        return rankTieBreak(a.pr.searchRank, b.pr.searchRank) || a.index - b.index;
      }
      return (
        b.score - a.score ||
        a.tier - b.tier ||
        rankTieBreak(a.pr.searchRank, b.pr.searchRank) ||
        a.index - b.index
      );
    })
    .map(({ pr }) => pr);
};
