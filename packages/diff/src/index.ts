/**
 * Unified-diff hunks, shared by server and client: the ONE place a `@@`
 * header is read and a hunk's lines are numbered. The server parses `git
 * diff` output with it (src/git.ts parseDiff, and the -U0 hunk ranges its
 * line maps are built from); the client parses GitHub's `diffHunk` snippets
 * (the inbox excerpt); the server checks a commit-anchored comment against
 * GitHub's returned snippet with it (src/commitAnchor.ts).
 */

import type { DiffLine } from "@purr/api-types";

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** A `@@ -a[,b] +c[,d] @@ section` header; omitted counts are 1, as git means them. */
export interface HunkHeader {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** The text after the closing `@@` (git's function context), trimmed. */
  section: string;
}

export const parseHunkHeader = (line: string): HunkHeader | null => {
  const match = HUNK_HEADER.exec(line);
  if (!match?.[1] || !match[3]) return null;
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    section: (match[5] ?? "").trim(),
  };
};

/** Where the next line of a hunk sits, on each side; advanced by `hunkLine`. */
export interface HunkCursor {
  oldLine: number;
  newLine: number;
}

export const hunkCursor = (header: HunkHeader): HunkCursor => ({
  oldLine: header.oldStart,
  newLine: header.newStart,
});

/**
 * One line of a hunk body, numbered from `cursor` (which it advances): `+`
 * added, `-` deleted, ` ` context, `\` a "No newline" marker (numbered on
 * neither side). Anything else is null — unless `trimmedContext`, for
 * GitHub's `diffHunk` snippets, which sometimes carry a context line with its
 * leading space trimmed away (an empty line): there, anything else is
 * context.
 */
export const hunkLine = (
  text: string,
  cursor: HunkCursor,
  { trimmedContext = false }: { trimmedContext?: boolean } = {},
): DiffLine | null => {
  const kind = text[0];
  if (kind === "+") {
    return { type: "add", oldNumber: null, newNumber: cursor.newLine++, text: text.slice(1) };
  }
  if (kind === "-") {
    return { type: "del", oldNumber: cursor.oldLine++, newNumber: null, text: text.slice(1) };
  }
  if (kind === "\\") return { type: "meta", oldNumber: null, newNumber: null, text: text.slice(2) };
  if (kind !== " " && !trimmedContext) return null;
  return {
    type: "context",
    oldNumber: cursor.oldLine++,
    newNumber: cursor.newLine++,
    text: kind === " " ? text.slice(1) : text,
  };
};

/**
 * Parses one hunk as GitHub's `diffHunk` field carries it (a `@@` header,
 * then prefixed lines, cut off at the commented line) into numbered
 * `DiffLine`s — the shape `parseDiff` produces. Empty for text with no hunk
 * header.
 */
export const parseDiffHunk = (text: string): DiffLine[] => {
  const [first, ...rest] = text.split("\n");
  const header = first === undefined ? null : parseHunkHeader(first);
  if (!header) return [];
  const cursor = hunkCursor(header);
  const lines: DiffLine[] = [];
  for (const row of rest) {
    const line = hunkLine(row, cursor, { trimmedContext: true });
    if (line) lines.push(line);
  }
  return lines;
};

export { matchSequences, type Match, type MatchLimits } from "./match.ts";
