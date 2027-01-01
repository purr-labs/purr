import type { Exemption } from "./exemptions.ts";
import type { BlockGrammar } from "./grammars.ts";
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

/** Words that open or close a block can be named nodes, which a missing name is too. */
const isPaired = (type: string, { closers }: BlockGrammar): boolean =>
  Object.hasOwn(closers, type) || Object.values(closers).includes(type);

/**
 * Whether what is inside an ERROR can put the rest of the file out of step: a bracket or a word that
 * opens a block without its pair, or a tag, may open or close one somewhere else.
 */
const upsetsFile = (error: BlockSyntaxNode, grammar: BlockGrammar): boolean => {
  const { closers, tags } = grammar;
  const closing = Object.values(closers);
  const expected: string[] = [];
  /** How deep in a part without an error this is: its pairs are whole, and its words in place. */
  let sound = 0;
  const cursor = error.walk();
  try {
    for (;;) {
      const type = cursor.nodeType;
      if (tags.includes(type)) return true;
      if (cursor.nodeIsMissing && (!cursor.nodeIsNamed || isPaired(type, grammar))) return true;
      const wasSound = sound > 0 || !cursor.currentNode.hasError;
      if (cursor.gotoFirstChild()) {
        if (wasSound) sound++;
        continue;
      }
      if (sound === 0) {
        if (Object.hasOwn(closers, type)) expected.push(closers[type]!);
        else if (closing.includes(type) && expected.pop() !== type) return true;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return expected.length > 0;
        if (sound > 0) sound--;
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
export const parseDamage = (root: BlockSyntaxNode, grammar: BlockGrammar): ParseDamage => {
  const ranges: DamageRange[] = [];
  const isExempt: Exemption = (error, parent, index) =>
    grammar.exemptions.some((exempt) => exempt(error, parent, index));
  if (root.isError) {
    return upsetsFile(root, grammar) ? REJECTED : { rejected: false, ranges: [rangeOf(root, 0)] };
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
      // First: code that is right can have a bracket on its own in an error.
      if (isExempt(child, node, index)) continue;
      const after = before ? codeEnd(before) : next.after;
      if (child.isMissing) {
        if (!child.isNamed || isPaired(child.type, grammar)) return REJECTED;
        ranges.push(rangeOf(child, after));
      } else if (child.isError) {
        if (upsetsFile(child, grammar)) return REJECTED;
        ranges.push(rangeOf(child, after));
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
