// What text typed or pasted into the PR finder (or the dashboard's filter) is,
// decided before anything happens with it: a PR purr opens, a link to open in
// the browser, input held back, or search text. Only search text is ever sent
// to GitHub's search, so a pasted link the parser refuses never travels as a
// query. The URL rules are the shared ones (`urlInput`, `parsePrRef`), never a
// second copy.

import { isBareNumber, parsePrRef, urlInput, type PrRef } from "@purr/github-refs";

export type FinderInput =
  /**
   * A PR reference purr opens itself: a PR URL on a server's origin (`fromUrl`), or typed
   * `owner/repo#N`, `#N` or `N`. `text` is the reference spelled out in full (`owner/repo#N`,
   * a bare number already given its repo): what the server is asked to open (`openPrFromText`)
   * and what the row shows. The client never builds the PR's locator from it. With several
   * servers the reference doesn't say which one a URL is on, so `text` is the URL itself and
   * `label` what the row shows. A `bare` number is on whatever repository the scope chip says:
   * the server is told that chip too (`TypedUnder`).
   */
  | { kind: "pr"; text: string; fromUrl: boolean; label?: string; bare?: true }
  /**
   * A well-formed http(s) link that is not a PR on any origin (another host, or a page that
   * is not a PR): offered as Open in browser.
   */
  | { kind: "external"; url: string }
  /**
   * A URL purr cannot act on: malformed, carrying credentials, not a web scheme (`mailto:`,
   * `javascript:`), or a URL on no known origin while a server's is unknown. Neither searched nor opened.
   */
  | { kind: "held" }
  /** Ordinary text (search qualifiers and `owner:branch` included): the search query. */
  | { kind: "search" };

const SEARCH: FinderInput = { kind: "search" };

const prInput = (ref: PrRef, fromUrl: boolean) => ({
  kind: "pr" as const,
  text: `${ref.owner}/${ref.repo}#${ref.number}`,
  fromUrl,
});
const HELD: FinderInput = { kind: "held" };

/**
 * Classifies finder text. `origins` are the servers' web origins, one each (unknown:
 * `undefined`); `repo` is the repository a bare `#N` or `N` resolves against (`bareNumberRepo`).
 * Qualified refs classify as `pr` even before an origin is known.
 */
export const classifyFinderInput = (
  text: string,
  { origins, repo }: { origins: readonly (string | undefined)[]; repo: string | null | undefined },
): FinderInput => {
  const trimmed = text.trim();
  const link = urlInput(trimmed);
  if (link.kind === "text") {
    const ref = parsePrRef(trimmed, { currentRepo: repo });
    if (!ref) return SEARCH;
    return isBareNumber(trimmed) ? { ...prInput(ref, false), bare: true } : prInput(ref, false);
  }
  // A URL: never search text.
  if (link.kind === "unusable") return HELD;
  for (const origin of origins) {
    const ref = origin === undefined ? null : parsePrRef(trimmed, { origin });
    if (!ref) continue;
    const input = prInput(ref, true);
    return origins.length === 1 ? input : { ...input, text: trimmed, label: input.text };
  }
  // It may be a PR on a server whose origin isn't known yet.
  if (origins.length === 0 || origins.includes(undefined)) return HELD;
  return { kind: "external", url: link.url.href };
};

/**
 * Whether the text may still go to GitHub's search: anything typed that is not a URL (a
 * typed PR reference too, as before). A URL never does: the classification exists to keep
 * pasted links out of search queries, not to change ordinary typing.
 */
export const searchable = (input: FinderInput): boolean =>
  input.kind === "search" || (input.kind === "pr" && !input.fromUrl);

/**
 * Whether the input is a URL the surface acts on itself (an origin PR link, another host's
 * link, held input), ahead of whatever it would do with typed text.
 */
export const isUrlInput = (input: FinderInput): boolean =>
  input.kind === "external" || input.kind === "held" || (input.kind === "pr" && input.fromUrl);
