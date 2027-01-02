import type { CodeBlock } from "@purr/api-types";
import { firstPast } from "./search.ts";

/**
 * Lines from one on, up to the next of these, that are not in every text a file stands for: a side of
 * a merge conflict, or a branch of `#if`. Those that are in every one are all part 0.
 */
export interface Part {
  from: number;
  part: number;
}

/** Tells which part a line is in. */
export const partsAt =
  (parts: readonly Part[]): ((line: number) => number) =>
  (line) =>
    parts[firstPast(parts.length, (index) => parts[index]!.from > line) - 1]?.part ?? 0;

/**
 * Tells whether a block starts and ends in different parts, or has only one end in one: with the
 * other side or branch, it can start or end elsewhere.
 */
export const splitBy = (
  parts: readonly Part[],
): ((block: Pick<CodeBlock, "start" | "openerEnd" | "close">) => boolean) => {
  const partAt = partsAt(parts);
  return ({ start, openerEnd, close }) => {
    const part = partAt(close);
    return partAt(start.line) !== part || partAt(openerEnd.line) !== part;
  };
};
