import type { CodeBlock } from "@purr/api-types";
import type { BlockSyntaxNode } from "./syntax.ts";

/**
 * The markers that can come after each, in a file that git left a conflict in. A side can hold a line
 * like the `=======` after it, and which of the two is the marker can't be told, so both are.
 */
const NEXT: Readonly<Record<string, string>> = { "<": "<|=", "|": "<=", "=": "<|=>", ">": "<" };
const MARKER = /^(?:<{7} |\|{7}(?: |\r?$)|={7}\r?$|>{7}(?: |\r?$))/;

/** Lines from one on, up to the next of these. Those outside any conflict are all part 0. */
interface Part {
  from: number;
  part: number;
}

const partsOf = ({ text, startPosition }: BlockSyntaxNode): Part[] => {
  const parts: Part[] = [];
  if (!text.includes("<<<<<<< ")) return parts;
  /** The conflict that hasn't ended yet, which may be none. */
  let conflict: Part[] = [];
  let last = ">";
  for (const [index, code] of text.split("\n").entries()) {
    const marker = MARKER.exec(code)?.[0][0];
    // In no conflict, a `=======` is a line of something else.
    if (marker === undefined || !NEXT[last]!.includes(marker)) continue;
    last = marker;
    const line = startPosition.row + index + 1;
    if (marker === "<") conflict = [];
    if (marker === ">") parts.push(...conflict, { from: line + 1, part: 0 });
    else conflict.push({ from: line, part: line });
  }
  return parts;
};

/**
 * Tells whether a block starts and ends in different sides of a merge conflict, or has only one end
 * in it: with the other side, it can start or end elsewhere. Some grammars read the markers as
 * operators or text, without an error, so this goes by the lines of the file.
 */
export const conflictsIn = (root: BlockSyntaxNode): ((block: CodeBlock) => boolean) => {
  const parts = partsOf(root);
  const partAt = (line: number): number => {
    let low = 0;
    let high = parts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (parts[middle]!.from <= line) low = middle + 1;
      else high = middle;
    }
    return parts[low - 1]?.part ?? 0;
  };
  return ({ start, openerEnd, close }) => {
    const part = partAt(close);
    return partAt(start.line) !== part || partAt(openerEnd.line) !== part;
  };
};
