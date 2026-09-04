// Line-number mapping between two blobs, from the server's `-U0` hunk list
// (GET .../linemap — see `LineMapPayload`), plus a parser for GitHub's own
// `diffHunk` snippets. Both pure; both exist so a review thread is only ever
// drawn on a line whose content is the commented one.

import type { DiffLine, LineMapHunk } from "@purr/api-types";

/**
 * Where line `line` of the `from` blob sits in the `to` blob, or null when
 * that line was changed or removed (it lies inside a hunk's `from` range, so
 * nothing in `to` is that line). Lines outside every hunk are unchanged and
 * shift by the net growth of the hunks before them. Hunks are in file order,
 * as `git diff` emits them.
 *
 * A hunk with `fromCount: 0` is a pure insertion AFTER `fromStart`; lines up
 * to and including `fromStart` sit before it, unchanged.
 */
export const mapLine = (hunks: readonly LineMapHunk[], line: number): number | null => {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.fromCount === 0) {
      if (line <= hunk.fromStart) return line + delta;
    } else {
      if (line < hunk.fromStart) return line + delta;
      if (line < hunk.fromStart + hunk.fromCount) return null;
    }
    delta += hunk.toCount - hunk.fromCount;
  }
  return line + delta;
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parses one unified-diff hunk as GitHub's `diffHunk` field carries it (a
 * `@@` header followed by ` `/`+`/`-` prefixed lines, cut off at the
 * commented line) into numbered `DiffLine`s — the same shape the server's
 * `parseDiff` produces, so the inbox can render it with its excerpt table.
 * Empty for text with no hunk header.
 */
export const parseDiffHunk = (text: string): DiffLine[] => {
  const [header, ...rest] = text.split("\n");
  const match = header === undefined ? null : HUNK_HEADER.exec(header);
  if (!match?.[1] || !match[3]) return [];
  let oldLine = Number(match[1]);
  let newLine = Number(match[3]);
  const lines: DiffLine[] = [];
  for (const line of rest) {
    if (line.startsWith("+")) {
      lines.push({ type: "add", oldNumber: null, newNumber: newLine++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      lines.push({ type: "del", oldNumber: oldLine++, newNumber: null, text: line.slice(1) });
    } else if (line.startsWith("\\")) {
      lines.push({ type: "meta", oldNumber: null, newNumber: null, text: line.slice(2) });
    } else {
      // Context. GitHub's snippets sometimes carry a context line with its
      // leading space trimmed away (an empty line), so anything else is one.
      lines.push({
        type: "context",
        oldNumber: oldLine++,
        newNumber: newLine++,
        text: line.startsWith(" ") ? line.slice(1) : line,
      });
    }
  }
  return lines;
};
