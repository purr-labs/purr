import type { BlockSyntaxNode } from "./syntax.ts";

/** Comments are not part of the code, and neither is a line break or a node with nothing in it. */
export const isCode = (node: BlockSyntaxNode): boolean =>
  !node.isExtra && node.endIndex > node.startIndex && node.type.trim() !== "";

export type IsPart = (node: BlockSyntaxNode) => boolean;

/** The last child that is code: a comment after a `}` can be parsed as part of its block. */
export const lastPart = (
  node: BlockSyntaxNode,
  isPart: IsPart = isCode,
): BlockSyntaxNode | null => {
  const last = node.lastChild;
  if (!last || isPart(last)) return last;
  // The children are read once: `previousSibling` searches them from the start at each step.
  return node.children.findLast(isPart) ?? null;
};

/** Whether the node has text of its own after its last child, which some grammars leave there. */
const endsInText = (node: BlockSyntaxNode): boolean => {
  const after = node.endIndex - (node.lastChild?.endIndex ?? node.endIndex);
  return after > 0 && node.text.slice(-after).trim() !== "";
};

/** The last token by `IsPart` of each node on the way to one, by the node's id. */
export type LastTokens = Map<number, BlockSyntaxNode>;

/**
 * The node's last token: a node can run on over the line break after it. Blocks in one another that
 * have no closers end at the same one: with `known`, the way to it is walked once.
 */
export const lastToken = (
  node: BlockSyntaxNode,
  isPart?: IsPart,
  known?: LastTokens,
): BlockSyntaxNode => {
  const passed: number[] = [];
  let last = node;
  for (;;) {
    const token = known?.get(last.id);
    const next = token ?? lastPart(last, isPart);
    if (!next || (!token && endsInText(last))) break;
    passed.push(last.id);
    last = next;
    if (token) break;
  }
  if (known) for (const id of passed) known.set(id, last);
  return last;
};

/** The row the token's text ends on, without the line breaks after it. */
export const lastRow = (token: BlockSyntaxNode): number =>
  token.endPosition.row === token.startPosition.row
    ? token.endPosition.row
    : token.startPosition.row + token.text.trimEnd().split("\n").length - 1;
