import type { SearchResponse, SearchResult, SearchResultKind } from "@purr/api-types";
import { escapeHtml, escapeHtmlWithSwatches, languageFor } from "@purr/highlight";

import { markRanges } from "./markRanges.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";

/** A code result's identity: the same line found again, by a refetch or another search, keeps it. */
export const codeResultId = (r: SearchResult): string =>
  [r.kind, r.side ?? "", r.path, r.line].join("\0");

export const isLeftResult = (result: SearchResult): boolean =>
  result.kind === "del" || result.side === "LEFT";

/** Where a result's own side of the searched diff holds its file. */
export const resultSource = (
  result: SearchResult,
  revs: SearchResponse["revs"],
): { rev: string; path: string } =>
  isLeftResult(result)
    ? { rev: revs.left, path: result.oldPath ?? result.path }
    : { rev: revs.right, path: result.path };

/** How a result reads: a whole-tree match on a line the diff adds reads as added. */
export const resultRowKind = (result: SearchResult): SearchResultKind =>
  result.kind === "repo" && result.added ? "add" : result.kind;

/**
 * One line's sanitized HTML: `lines`, the server's syntax highlighting, when loaded, else
 * escaped plain text.
 */
export const codeLineHtml = (
  lines: readonly string[] | null,
  line: number,
  text: string,
  path?: string | null,
): string => {
  const serverLine = line >= 1 ? lines?.[line - 1] : undefined;
  if (serverLine !== undefined) return sanitizeHtml(serverLine);
  return sanitizeHtml(
    path && languageFor(path) !== null ? escapeHtml(text) : escapeHtmlWithSwatches(text),
  );
};

/** A result's line as `codeLineHtml` gives it, its match marked, more strongly when `current`. */
export const resultLineHtml = (
  lines: readonly string[] | null,
  result: Pick<SearchResult, "line" | "text" | "matchStart" | "matchEnd">,
  path?: string | null,
  current = false,
): string => {
  const html = codeLineHtml(lines, result.line, result.text, path);
  const { matchStart, matchEnd } = result;
  if (matchStart === undefined || matchEnd === undefined || matchStart < 0) return html;
  // Marked last: the sanitizer drops purr's own mark classes.
  return markRanges(
    html,
    [{ start: matchStart, end: matchEnd }],
    current ? "find-match find-current" : "find-match",
  );
};
