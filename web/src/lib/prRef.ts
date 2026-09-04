// Client-side PR-reference parsing — the same forms `parsePrRef` in
// src/sessions.ts accepts (`owner/repo#N`, a GitHub PR URL, a bare `#N`/`N`),
// so the selector can render a pasted ref as an immediate "Open …" row with
// no search round-trip. A bare number can't resolve its repo here (only the
// server knows gh's resolved base repo), so it parses to a `bare` result the
// caller routes through POST /api/pr/open instead.

import type { PrRefPayload } from "@purr/api-types";

/** Mirrors `isValidRepoSegment` in src/sessions.ts. */
const isValidRepoSegment = (segment: string): boolean =>
  /^[\w.-]+$/.test(segment) && segment !== "." && segment !== ".." && !segment.startsWith("-");

const REF_PATTERNS: RegExp[] = [
  /^([\w.-]+)\/([\w.-]+)#(\d+)$/, // owner/repo#N
  /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/, // PR URL
];

export type ParsedPrText = { kind: "ref"; ref: PrRefPayload } | { kind: "bare"; number: number };

/**
 * Parses free text as a PR reference, or null when it isn't one. `ref` is
 * fully qualified and canonical (lowercased, like the server's `makePrRef`);
 * `bare` is a number-only form the server must scope to a repo.
 */
export const parsePrText = (input: string): ParsedPrText | null => {
  const text = input.trim();
  if (/^#?\d+$/.test(text)) return { kind: "bare", number: Number(text.replace("#", "")) };
  for (const pattern of REF_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1] && match[2] && match[3]) {
      if (!isValidRepoSegment(match[1]) || !isValidRepoSegment(match[2])) return null;
      return {
        kind: "ref",
        ref: {
          owner: match[1].toLowerCase(),
          repo: match[2].toLowerCase(),
          number: Number(match[3]),
        },
      };
    }
  }
  return null;
};
