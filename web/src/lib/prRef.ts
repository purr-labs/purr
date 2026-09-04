// Client-side PR-reference parsing — the same forms (and the same
// bare-number scoping rule) as `parsePrRef` in src/sessions.ts, so the
// selector can render a pasted ref as an immediate "Open owner/repo#N" row
// with no search round-trip. `currentRepo` is gh's resolved base repo from
// the boot payload: a bare `#N` scopes to it, and with none there is no row
// to render — exactly when the server itself would refuse the open.

import type { PrRefPayload } from "@purr/api-types";

/** Mirrors `isValidRepoSegment` in src/sessions.ts. */
const isValidRepoSegment = (segment: string): boolean =>
  /^[\w.-]+$/.test(segment) && segment !== "." && segment !== ".." && !segment.startsWith("-");

const REF_PATTERNS: RegExp[] = [
  /^([\w.-]+)\/([\w.-]+)#(\d+)$/, // owner/repo#N
  /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/, // PR URL
];

const makeRef = (owner: string, repo: string, number: number): PrRefPayload | null =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number }
    : null;

/**
 * Parses free text as a fully-qualified PR ref, or null when it isn't one
 * (including a bare number with no `currentRepo` to scope it to).
 */
export const parsePrText = (input: string, currentRepo?: string | null): PrRefPayload | null => {
  const text = input.trim();
  if (/^#?\d+$/.test(text)) {
    if (!currentRepo) return null;
    const [owner, repo] = currentRepo.split("/");
    if (!owner || !repo) return null;
    return makeRef(owner, repo, Number(text.replace("#", "")));
  }
  for (const pattern of REF_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1] && match[2] && match[3]) {
      return makeRef(match[1], match[2], Number(match[3]));
    }
  }
  return null;
};
