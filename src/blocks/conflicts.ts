import type { Part } from "./parts.ts";
import type { BlockSyntaxNode } from "./syntax.ts";

/**
 * The markers that can come after each, in a file that git left a conflict in. A side can hold a line
 * like the `=======` after it, and which of the two is the marker can't be told, so both are.
 */
const NEXT: Readonly<Record<string, string>> = { "<": "<|=", "|": "<=", "=": "<|=>", ">": "<" };
const MARKER = /^(?:<{7} |\|{7}(?: |\r?$)|={7}\r?$|>{7}(?: |\r?$))/;

/**
 * The sides of the merge conflicts in a file. Some grammars read the markers as operators or text,
 * without an error, so this goes by the lines of the file.
 */
export const conflictsIn = ({ text, startPosition }: BlockSyntaxNode): Part[] => {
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
