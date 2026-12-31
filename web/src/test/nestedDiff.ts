// A diff whose hunks start inside blocks, with the block engine's own answer for its two sides
// (test/blocksExtract.test.ts pins it).
import type { CodeBlock, DiffFile, DiffHunk, DiffLine, Side } from "@purr/api-types";

import nested from "../../../test/fixtures/nestedBlocks.json";
import { decodeHtmlText } from "../lib/markRanges.ts";

export interface NestedSide {
  lines: string[];
  blocks: CodeBlock[];
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON has no literal types
export const NESTED = nested as unknown as Record<Side, NestedSide>;

const textOf = (side: Side, line: number): string =>
  decodeHtmlText(NESTED[side].lines[line - 1] ?? "");

/** The hunk of lines `from` to `to`. A line that differs is a deleted one, then an added one. */
export const nestedHunk = (from: number, to: number): DiffHunk => {
  const lines: DiffLine[] = [];
  for (let at = from; at <= to; at++) {
    const left = textOf("LEFT", at);
    const right = textOf("RIGHT", at);
    if (left === right) {
      lines.push({ type: "context", oldNumber: at, newNumber: at, text: right });
    } else {
      lines.push({ type: "del", oldNumber: at, newNumber: null, text: left });
      lines.push({ type: "add", oldNumber: null, newNumber: at, text: right });
    }
  }
  const range = `${from},${to - from + 1}`;
  return { header: `@@ -${range} +${range} @@`, oldStart: from, newStart: from, lines };
};

/** Its hunks with two lines of context: they start 2, 5 (4 on the old side) and 7 (6) blocks deep. */
export const nestedHunks = (): DiffHunk[] => [
  nestedHunk(5, 9),
  nestedHunk(12, 16),
  nestedHunk(19, 23),
];

export const nestedFile = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  oldPath: path,
  path,
  displayPath: path,
  oldBlob: "old-blob",
  newBlob: "new-blob",
  status: "modified",
  binary: false,
  additions: 3,
  deletions: 3,
  hunks: nestedHunks(),
  ...over,
});
