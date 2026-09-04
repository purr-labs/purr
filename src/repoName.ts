// The one rule for whether an `owner`/`repo` name is safe to handle, in a leaf
// module so BOTH ends of the gh boundary can apply it. `src/sessions.ts` owns
// PR-ref parsing and `src/github.ts` maps gh's own search results, but sessions
// imports github, so the rule cannot live in either without a cycle.

/**
 * A safe owner/repo path segment. Beyond the charset, `.`/`..` must never
 * reach the cache-path join (traversal out of the cache root) and a leading
 * `-` must never reach gh/git argv (it would parse as a flag).
 */
export const isValidRepoSegment = (segment: string): boolean =>
  /^[\w.-]+$/.test(segment) && segment !== "." && segment !== ".." && !segment.startsWith("-");

/**
 * Splits a `owner/name` pair into canonical (lowercase) halves, or null when it
 * isn't one — too many segments, or a segment purr must refuse. GitHub names
 * are case-insensitive, so lowercasing here is what makes every ref key,
 * cache path and dedupe comparison agree.
 */
export const splitRepoName = (nameWithOwner: string): { owner: string; repo: string } | null => {
  const [owner, repo, ...rest] = nameWithOwner.split("/");
  if (!owner || !repo || rest.length) return null;
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
};
