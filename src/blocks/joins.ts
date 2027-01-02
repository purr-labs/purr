// How far an opener written over several lines can be shown as one. A space instead of the line
// break has to mean the same, and only the tree says where it does.
import type { CodeBlock } from "@purr/api-types";

import type { BlockGrammar } from "./grammars.ts";
import type { BlockSyntaxNode } from "./syntax.ts";

/** More code than a pinned line shows. */
const MAX_JOINED = 1_000;
/** With the comments in it. Blocks in one another can all have the same code in their openers. */
const MAX_NODES = 5_000;

/** A node around a token, with those around it. */
interface Around {
  node: BlockSyntaxNode;
  outer: Around | null;
  depth: number;
  /** It or one around it is a literal. */
  inLiteral: boolean;
  /** It or one around it has its line to itself. */
  isApart: boolean;
}

interface Token {
  node: BlockSyntaxNode;
  around: Around | null;
  start: number;
  /** Without the line breaks at its end, which some tokens have. */
  end: number;
  row: number;
  endRow: number;
  isApart: boolean;
}

/** From the first character of an opener to just after its last token. */
type Extent = Pick<CodeBlock, "start" | "openerEnd">;

/** The opener of `node` from where `first` starts to where `last` ends. */
export type OpenerAt = (
  node: BlockSyntaxNode,
  first: BlockSyntaxNode,
  last: BlockSyntaxNode,
) => Extent & Pick<CodeBlock, "joinTo">;

export const positionOf = (point: {
  row: number;
  column: number;
}): { line: number; column: number } => ({
  line: point.row + 1,
  column: point.column,
});

/** The innermost node that both tokens are in, and the child of it that each of them is or is in. */
const commonOf = (
  a: Token,
  b: Token,
): { common: Around | null; before: BlockSyntaxNode; after: BlockSyntaxNode } => {
  let { node: before, around: left } = a;
  let { node: after, around: right } = b;
  while (left !== right) {
    const depth = left?.depth ?? 0;
    const other = right?.depth ?? 0;
    if (left && depth >= other) {
      before = left.node;
      left = left.outer;
    }
    if (right && other >= depth) {
      after = right.node;
      right = right.outer;
    }
  }
  return { common: left, before, after };
};

/** The children of a node from one place to another, without reading those around them. */
const childrenBetween = (node: BlockSyntaxNode, from: number, to: number): BlockSyntaxNode[] => {
  const children: BlockSyntaxNode[] = [];
  const cursor = node.walk();
  try {
    if (!cursor.gotoFirstChildForIndex(from)) return children;
    do children.push(cursor.currentNode);
    while (cursor.gotoNextSibling() && cursor.startIndex < to);
  } finally {
    cursor.delete();
  }
  return children;
};

/** Finds what a block's opener is, in a file whose text is read once. */
export const openersOf = (root: BlockSyntaxNode, grammar: BlockGrammar): OpenerAt => {
  const { text: file, startIndex: offset } = root;
  const textOf = (from: number, to: number): string => file.slice(from - offset, to - offset);
  const isComment = (node: BlockSyntaxNode): boolean =>
    node.isExtra && !node.isError && !grammar.heredocs.includes(node.type);

  /**
   * Whether the line break between two tokens can be a space. `gap` is the text between them, less
   * the comments.
   */
  const isSafe = (a: Token, b: Token, gap: string, start: number): boolean => {
    if (a.isApart || b.isApart) return false;
    const { common, before, after } = commonOf(a, b);
    if (common?.inLiteral) return false;
    // Some grammars have code that is in no token.
    const code = gap.replaceAll(/\\\r?\n/g, "").trim();
    if (code.includes("\n")) return false;
    // All that is between them is a comment, which a space is more than.
    if (gap === "") return false;
    if (!before.isNamed) return true;
    // One that ends in `;` can also be a word, as in `echo \;`.
    const isEnded = !a.node.isNamed && a.node.type.endsWith(";");
    if (!b.node.isNamed && grammar.afterEnd.includes(b.node.type)) return isEnded;
    if (!after.isNamed) return true;
    // A backslash makes two lines one word.
    if (/^(?:\\\r?\n)+$/.test(gap)) return false;
    // What the opener starts with is no statement before it, but a label of it.
    const isStatement =
      before.startIndex > start && common !== null && grammar.lists.includes(common.node.type);
    return !isStatement || isEnded;
  };

  /** The last row that can be joined to those before it, or null when all of them can. */
  const lastRowOf = (node: BlockSyntaxNode, from: BlockSyntaxNode, to: BlockSyntaxNode) => {
    const { startIndex: start, startPosition } = from;
    const end = to.endIndex;
    // An `else` can be a token of its own, beside its condition. Nodes search for their parents.
    let whole: BlockSyntaxNode | null = node;
    while (whole && (whole.startIndex > start || whole.endIndex < end)) whole = whole.parent;
    if (!whole) return startPosition.row;
    let last: Token | null = null;
    let gap = "";
    let gapStart = start;
    /** Something on this row has to be the last on its line. */
    let apartOn = -1;
    let joined = 0;
    let nodes = 0;

    /** Null when everything in `current` can be joined. */
    const visit = (current: BlockSyntaxNode, outer: Around | null): number | null => {
      const { startIndex, type } = current;
      if (current.endIndex <= start) return null;
      const row = last?.endRow ?? startPosition.row;
      if (++nodes > MAX_NODES || joined > MAX_JOINED) return row;
      if (isComment(current)) {
        gap += textOf(gapStart, startIndex);
        gapStart = startIndex + textOf(startIndex, current.endIndex).trimEnd().length;
        return null;
      }
      // The opener can be a directive itself, whose lines are joined as any others.
      // An error counts for nothing: blocks are kept only with those that are right code.
      const isApart =
        (outer?.isApart ?? false) || (startIndex > start && grammar.ownLines.includes(type));
      // Around the block itself can be all of a long list.
      const children =
        current === whole && whole !== node
          ? childrenBetween(current, start, end)
          : current.children;
      const isFlowing =
        grammar.flowing.includes(type) && !children.some((c) => grammar.ownLines.includes(c.type));
      if (children.length > 0 && !isFlowing) {
        const around: Around = {
          node: current,
          outer,
          depth: (outer?.depth ?? 0) + 1,
          inLiteral: (outer?.inLiteral ?? false) || grammar.literals.includes(type),
          isApart,
        };
        for (const child of children) {
          if (child.startIndex >= end) break;
          const found = visit(child, around);
          if (found !== null) return found;
        }
        return null;
      }
      const code = textOf(startIndex, Math.min(current.endIndex, end)).trimEnd();
      if (code === "") {
        // In a literal, space counts.
        return outer?.inLiteral && current.endPosition.row > current.startPosition.row ? row : null;
      }
      const token: Token = {
        node: current,
        around: outer,
        start: startIndex,
        end: startIndex + code.length,
        row: current.startPosition.row,
        endRow: current.startPosition.row + code.split("\n").length - 1,
        isApart,
      };
      gap += textOf(gapStart, startIndex);
      if (last ? token.row > last.endRow : gap.includes("\n")) {
        if (!last || apartOn === last.endRow || !isSafe(last, token, gap, start)) return row;
      }
      if (isApart) apartOn = token.endRow;
      if (token.endRow > token.row && !isFlowing) return token.row;
      // No language writes `//` as two: they start a comment that was read as code.
      if (code === "/" && last && gap === "" && textOf(last.start, last.end) === "/")
        apartOn = token.row;
      last = token;
      joined += code.length;
      gap = "";
      gapStart = token.end;
      return null;
    };
    return visit(whole, null);
  };

  return (node, first, last) => {
    const extent = {
      start: positionOf(first.startPosition),
      openerEnd: positionOf(last.endPosition),
    };
    if (extent.start.line === extent.openerEnd.line) return extent;
    const row = lastRowOf(node, first, last);
    return row === null || row + 1 >= extent.openerEnd.line
      ? extent
      : { ...extent, joinTo: row + 1 };
  };
};
