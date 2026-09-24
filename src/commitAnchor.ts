// Commit-anchored review comments: a comment on content that no longer
// exists at the PR head is posted at the earlier commit that still has it.
// GitHub numbers such a comment in the PR's diff AS OF that commit — the
// PR's current merge base ...commit, never the commit's own parent..commit
// diff (verified live) — so a line must lie inside one of that diff's hunks.
//
// Joining an EXISTING pending review at an earlier commit has only one API:
// the deprecated GraphQL `addPullRequestReviewComment`, which takes a diff
// `position` (not a line) and a single line only (verified live:
// `addPullRequestReviewThread` ignores any commit and always anchors at
// head). Both helpers here are pure: the position a line has in that diff,
// and the check that GitHub's returned `diffHunk` ends on the intended line —
// a position computed from a diff GitHub's own does not match would
// otherwise land the comment on the wrong line silently. Diff text itself is
// parsed elsewhere, once: `git.parseDiff` and @purr/diff.

import type { DiffFile, DiffLine, Side } from "@purr/api-types";
import { parseDiffHunk } from "@purr/diff";

/** Whether `row` IS line `line` of `side` (a deleted row has no RIGHT line, an added one no LEFT). */
const isLine = (row: DiffLine, side: Side, line: number): boolean =>
  side === "RIGHT"
    ? row.type !== "del" && row.newNumber === line
    : row.type !== "add" && row.oldNumber === line;

/**
 * Where line `line` of `side` sits in `files` (base...commit, parsed by
 * `git.parseDiff`) for the file named `path` after the diff: its GitHub
 * `position` — 1 is the line under the file's first `@@` header, and every
 * later line of the file counts, later `@@` headers and "No newline" markers
 * included — plus the row itself, which GitHub's `diffHunk` must end on.
 * Null when the file is not in the diff or the line is in none of its hunks.
 */
export const diffPosition = (
  files: readonly DiffFile[],
  path: string,
  side: Side,
  line: number,
): { position: number; row: DiffLine } | null => {
  const file = files.find((entry) => entry.path === path);
  if (!file) return null;
  let position = 0;
  for (const [index, hunk] of file.hunks.entries()) {
    if (index > 0) position++; // a later hunk's own `@@` header
    for (const row of hunk.lines) {
      position++;
      if (isLine(row, side, line)) return { position, row };
    }
  }
  return null;
};

/**
 * Whether GitHub's `diffHunk` for a new comment — its hunk, cut off at the
 * commented line — ends exactly on `row`, at line `line` of `side`. Checked
 * by the hunk's own numbering, not by text alone: identical text (`}`)
 * repeats, and a comment one `+}` off would otherwise pass.
 */
export const hunkEndsAt = (diffHunk: string, side: Side, line: number, row: DiffLine): boolean => {
  const last = parseDiffHunk(diffHunk.replace(/\n+$/, "")).at(-1);
  return (
    last !== undefined &&
    last.type === row.type &&
    last.text === row.text &&
    isLine(last, side, line)
  );
};
