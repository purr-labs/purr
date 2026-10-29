// Client-side PR-reference helpers. Parsing itself lives in
// `@purr/github-refs` and is shared with the server rather than mirrored here
// — this file used to carry a second copy of `parsePrRef` and of the
// owner/repo validity rule, which is exactly the drift hazard the package
// exists to remove.
//
// What remains is web-specific: `parsePrText` exists so the selector can
// render a pasted ref as an immediate "Open owner/repo#N" row with no search
// round-trip (`currentRepo` is gh's resolved base repo from the boot payload;
// a bare `#N` scopes to it, and with none there is no row to render — exactly
// when the server itself would refuse the open), and the key helpers below own
// the spelling a PR is tabbed and persisted under.

import type { PrRefPayload } from "@purr/api-types";
import { isValidRepoSegment, parsePrRef } from "@purr/github-refs";

const makeRef = (owner: string, repo: string, number: number): PrRefPayload | null =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number }
    : null;

/**
 * Parses free text as a fully-qualified PR ref, or null when it isn't one
 * (including a bare number with no `currentRepo` to scope it to).
 */
export const parsePrText = (input: string, currentRepo?: string | null): PrRefPayload | null =>
  parsePrRef(input, currentRepo);

/**
 * The stable key one PR is tabbed, stashed and PERSISTED under —
 * `owner/repo#number`, lowercase like every parsed ref. Lives here rather than
 * in the store so `uiState.ts` (which the store imports) can mint the same key
 * without a cycle; `store.ts` re-exports it as `prTabKey`. Must stay in step
 * with `prKey` in src/uiState.ts, which is the server's spelling of it.
 */
export const prRefKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`;

/** Inverse of `prRefKey`: turns a persisted bucket key back into a ref. */
export const parsePrRefKey = (key: string): PrRefPayload | null => {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(key);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return makeRef(match[1], match[2], Number(match[3]));
};

export const prPath = ({ owner, repo, number }: PrRefPayload): string =>
  `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;
