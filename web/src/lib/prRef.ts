// Client-side PR-reference helpers. Parsing itself lives in
// `@purr/github-refs` and is shared with the server rather than mirrored here
// — this file used to carry a second copy of `parsePrRef` and of the
// owner/repo validity rule, which is exactly the drift hazard the package
// exists to remove.
//
// What remains is web-specific: the key helpers below own the spelling a PR is
// tabbed and persisted under. What finder text is (a PR, a link, search text)
// is `classifyFinderInput` in `finderInput.ts`, beside this file.

import type { PrRefPayload } from "@purr/api-types";
import { canonicalPrRef } from "@purr/github-refs";

/** A PR's page path on its host, for `useWebUrl`'s builder: `/<owner>/<repo>/pull/<n>`. */
export const prPagePath = ({ owner, repo, number }: PrRefPayload): string =>
  `/${owner}/${repo}/pull/${number}`;

/**
 * The stable key one PR is tabbed, stashed and PERSISTED under —
 * `owner/repo#number`, lowercase like every parsed ref. Lives here rather than
 * in the store so `uiState.ts` (which the store imports) can mint the same key
 * without a cycle; `store.ts` re-exports it as `prTabKey`. Must stay in step
 * with `prKey` in src/uiState.ts, which is the server's spelling of it.
 */
export const prRefKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`;

/**
 * `prRefKey` with owner and repo lowercased (GitHub names compare without case): what an open
 * tab and a ref from the server are matched by, and what presence names a tab by, whatever
 * spelling the tab holds.
 */
export const canonicalRefKey = (ref: PrRefPayload): string => prRefKey(ref).toLowerCase();

/** Inverse of `prRefKey`: turns a persisted bucket key back into a ref. */
export const parsePrRefKey = (key: string): PrRefPayload | null => {
  const match = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(key);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return canonicalPrRef({ owner: match[1], repo: match[2], number: Number(match[3]) });
};
