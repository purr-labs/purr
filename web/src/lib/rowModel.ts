// A signature of a file's code-row model (DiffPane's `RowModelHold` holds the
// reader's place when it changes): each hunk's starts and row count, and each
// row's kind, number and text length (each side's, where they differ); a folded hunk has no rows
// but is one itself. Two independent 32-bit FNV-1a hashes
// folded byte by byte over those integers, with plain integer math — no
// per-row strings or arrays, so a 50k-line file costs no allocation beyond
// the one short result.

import type { DiffHunk, DiffLine } from "@purr/api-types";

const FNV_PRIME = 0x01000193;
const FNV_OFFSET = 0x811c9dc5;
// The second hash starts from another basis and folds each byte rotated, so
// the two collide independently.
const SECOND_OFFSET = 0x050c5d1f;

const KINDS: Record<DiffLine["type"], number> = { context: 1, add: 2, del: 3, meta: 4 };

export const rowModelSignature = (hunks: readonly DiffHunk[]): string => {
  let first = FNV_OFFSET;
  let second = SECOND_OFFSET;
  const fold = (value: number): void => {
    for (let shift = 0; shift < 32; shift += 8) {
      const byte = (value >>> shift) & 0xff;
      first = Math.imul(first ^ byte, FNV_PRIME);
      second = Math.imul(second ^ ((byte * 167 + 13) & 0xff), FNV_PRIME);
    }
  };
  fold(hunks.length);
  for (const hunk of hunks) {
    fold(hunk.oldStart);
    fold(hunk.newStart);
    fold(hunk.lines.length);
    fold(hunk.elsewhere?.lines ?? 0);
    for (const line of hunk.lines) {
      fold(KINDS[line.type] ?? 0);
      fold(line.newNumber ?? -1);
      fold(line.oldNumber ?? -1);
      fold(line.text.length);
      // A re-indented context row's old side wraps at its own length.
      fold(line.oldText === undefined ? -1 : line.oldText.length);
    }
  }
  return `${first >>> 0}.${second >>> 0}`;
};
