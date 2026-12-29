import type { Node } from "web-tree-sitter";

import type { GrammarId } from "../highlight/policy.ts";
import { EXEMPTIONS } from "./exemptions.ts";

interface DamageRange {
  start: number;
  end: number;
}

export interface ParseDamage {
  /** Nothing in the file can be trusted. */
  rejected: boolean;
  /** Where the errors are, in order and apart. A block that contains or touches one is not shown. */
  ranges: readonly DamageRange[];
}

const REJECTED: ParseDamage = { rejected: true, ranges: [] };

// oxlint-disable-next-line purr/no-adhoc-state -- constant: node types.
const CLOSERS: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["${", "}"],
  ["{|", "|}"],
]);
// oxlint-disable-next-line purr/no-adhoc-state -- constant: node types.
const CLOSING: ReadonlySet<string> = new Set(CLOSERS.values());

// oxlint-disable-next-line purr/no-adhoc-state -- constant: node types.
const TAGS: ReadonlySet<string> = new Set([
  "jsx_opening_element",
  "jsx_self_closing_element",
  "</",
]);

/**
 * Whether what is inside an ERROR can put the rest of the file out of step: a bracket without its
 * pair or a tag may open or close a block somewhere else.
 */
const upsetsFile = (error: Node): boolean => {
  const expected: string[] = [];
  const cursor = error.walk();
  try {
    for (;;) {
      const type = cursor.nodeType;
      if (TAGS.has(type) || (cursor.nodeIsMissing && !cursor.nodeIsNamed)) return true;
      if (cursor.gotoFirstChild()) continue;
      const closer = CLOSERS.get(type);
      if (closer !== undefined) expected.push(closer);
      else if (CLOSING.has(type) && expected.pop() !== type) return true;
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return expected.length > 0;
      }
    }
  } finally {
    cursor.delete();
  }
};

const rangeOf = (node: Node): DamageRange => ({ start: node.startIndex, end: node.endIndex });

/** Which parts of a file its parse errors make untrustworthy. */
export const parseDamage = (root: Node, grammar: GrammarId): ParseDamage => {
  const exemptions = EXEMPTIONS[grammar] ?? [];
  const ranges: DamageRange[] = [];
  if (root.isError) {
    return upsetsFile(root) ? REJECTED : { rejected: false, ranges: [rangeOf(root)] };
  }
  const pending: Node[] = root.hasError ? [root] : [];
  for (let node = pending.pop(); node; node = pending.pop()) {
    let located = false;
    for (const [index, child] of node.children.entries()) {
      if (!child.hasError) continue;
      located = true;
      if (child.isMissing) {
        if (!child.isNamed) return REJECTED;
        ranges.push(rangeOf(child));
      } else if (child.isError) {
        if (upsetsFile(child)) return REJECTED;
        if (!exemptions.some((exempt) => exempt(child, node, index))) {
          ranges.push(rangeOf(child));
        }
      } else {
        pending.push(child);
      }
    }
    // A missing line break is not in the tree: it can be anywhere in here.
    if (!located) ranges.push(rangeOf(node));
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  return { rejected: false, ranges };
};

/** Whether `start` to `end` contains or touches a range, by halving: both can be in thousands. */
export const isDamaged = ({ ranges }: ParseDamage, start: number, end: number): boolean => {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]!.end < start) low = middle + 1;
    else high = middle;
  }
  const first = ranges[low];
  return first !== undefined && first.start <= end;
};
