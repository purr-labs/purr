import type { GrammarId } from "../highlight/policy.ts";
import { EXEMPTIONS } from "./exemptions.ts";
import type { BlockSyntaxNode } from "./syntax.ts";

interface DamageRange {
  /** Where the code before the error ends, with only space and comments between them. */
  after: number;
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
const upsetsFile = (error: BlockSyntaxNode): boolean => {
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

const rangeOf = (node: BlockSyntaxNode, after: number): DamageRange => ({
  after,
  start: node.startIndex,
  end: node.endIndex,
});

/** Where the node's last token ends: a node can run on over the line break after it. */
const codeEnd = (node: BlockSyntaxNode): number => {
  let last = node;
  for (
    let next: BlockSyntaxNode | undefined = node;
    next;
    next = last.children.findLast((c) => !c.isExtra)
  ) {
    last = next;
  }
  return last.endIndex;
};

/** Which parts of a file its parse errors make untrustworthy. */
export const parseDamage = (root: BlockSyntaxNode, grammar: GrammarId): ParseDamage => {
  const exemptions = EXEMPTIONS[grammar] ?? [];
  const ranges: DamageRange[] = [];
  if (root.isError) {
    return upsetsFile(root) ? REJECTED : { rejected: false, ranges: [rangeOf(root, 0)] };
  }
  const pending = root.hasError ? [{ node: root, after: 0 }] : [];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node } = next;
    let located = false;
    let previous: BlockSyntaxNode | undefined;
    for (const [index, child] of node.children.entries()) {
      const before = previous;
      if (!child.isExtra) previous = child;
      if (!child.hasError) continue;
      located = true;
      const after = before ? codeEnd(before) : next.after;
      if (child.isMissing) {
        if (!child.isNamed) return REJECTED;
        ranges.push(rangeOf(child, after));
      } else if (child.isError) {
        if (upsetsFile(child)) return REJECTED;
        if (!exemptions.some((exempt) => exempt(child, node, index))) {
          ranges.push(rangeOf(child, after));
        }
      } else {
        pending.push({ node: child, after });
      }
    }
    // A missing line break is not in the tree: it can be anywhere in here.
    if (!located) ranges.push(rangeOf(node, next.after));
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  return { rejected: false, ranges };
};

/**
 * Whether `start` to `end` contains or touches a range, by halving: both can be in thousands. With
 * no closing token to show that it ends there (`open`), code can also have been cut off by the
 * error that comes next.
 */
export const isDamaged = (
  { ranges }: ParseDamage,
  start: number,
  end: number,
  open: boolean,
): boolean => {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]!.end < start) low = middle + 1;
    else high = middle;
  }
  const first = ranges[low];
  return first !== undefined && (open ? first.after : first.start) <= end;
};
