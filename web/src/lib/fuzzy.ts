// Pure fuzzy ranking for the PR selector. The server gathers candidates
// (recents + gh search, which does its own text match); this scorer ranks the
// union client-side against number, title, branch, and repo, so queries like
// "purr theme", "faux-org/demo 42", or "1358" all land the right PR on top.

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

const tokenScore = (token: string, pr: Candidate): number => {
  let best = 0;
  const digits = token.startsWith("#") ? token.slice(1) : token;
  if (/^\d+$/.test(digits)) {
    if (digits === pr.numberStr) best = NUMBER_EXACT;
    else if (pr.numberStr.startsWith(digits)) best = NUMBER_PREFIX;
  }
  return Math.max(
    best,
    WEIGHTS.repoFull * matchQuality(token, pr.repoFull),
    WEIGHTS.repoName * matchQuality(token, pr.repoName),
    WEIGHTS.owner * matchQuality(token, pr.owner),
    WEIGHTS.title * matchQuality(token, pr.title),
    WEIGHTS.branch * matchQuality(token, pr.branch),
  );
};

/**
 * The whole-query score: every whitespace-separated token must match some
 * field (AND), each contributing its best field score. 0 means no match; a
 * blank query matches everything equally at 1.
 */
export const scorePr = (query: string, pr: FuzzyPr): number => {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 1;
  const candidate = toCandidate(pr);
  let total = 0;
  for (const token of tokens) {
    const score = tokenScore(token, candidate);
    if (score === 0) return 0;
    total += score;
  }
  return total;
};

/**
 * Candidates matching `query`, best first; ties keep the input order (the
 * server puts recents first, so equal scores favor them). A blank query
 * returns the input as-is.
 */
export const rankPrs = <T extends FuzzyPr>(query: string, prs: T[]): T[] => {
  if (!query.trim()) return [...prs];
  const scored = prs
    .map((pr) => ({ pr, score: scorePr(query, pr) }))
    .filter(({ score }) => score > 0);
  return scored.toSorted((a, b) => b.score - a.score).map(({ pr }) => pr);
};
