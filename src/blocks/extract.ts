import type { Node, QueryMatch } from "web-tree-sitter";

import type { BlockKind, BlockMark, CodeBlock } from "@purr/api-types";
import type { GrammarId } from "../highlight/policy.ts";

/** Bumped whenever the blocks of some file can differ. Guarded by `test/blocksVersion.test.ts`. */
export const BLOCKS_VERSION = "v1";

/** SHA-256 of the files under `src/blocks/`, less this declaration. */
export const BLOCKS_SOURCE_HASH =
  "fc760c8b982ed84873be249eb50b391bcd5290f0076ecc07109c5fcc1f7caca5";

/** A file past either limit has no blocks at all, rather than some of them. */
export const MAX_BLOCKS = 20_000;
export const MAX_BLOCK_DEPTH = 200;

interface Candidate {
  kind: BlockKind;
  node: Node;
  body: Node | undefined;
  named: boolean;
  openTag: Node | undefined;
  closeTag: Node | undefined;
  pattern: number;
}

interface Found {
  block: CodeBlock;
  from: number;
  to: number;
  /** By its body, for an `else` to find the branch it follows. */
  key: string;
}

const isLiteral = (kind: BlockKind): boolean => kind === "object" || kind === "array";

/** A literal and the function returning it share a body, and are two blocks. */
const bodyKey = (body: Node, literal: boolean): string => `${body.id}${literal ? "l" : ""}`;

const positionOf = (point: { row: number; column: number }): { line: number; column: number } => ({
  line: point.row + 1,
  column: point.column,
});

/** The last child that is not a comment: one after a `}` can be parsed as part of its block. */
const lastPart = (node: Node): Node | null => {
  let last = node.lastChild;
  while (last?.isExtra) last = last.previousSibling;
  return last;
};

/** The node's last token: a node can run on over the line break after it. */
const lastToken = (node: Node): Node => {
  let last = node;
  for (let next = lastPart(last); next; next = lastPart(last)) last = next;
  return last;
};

const startOf = (node: Node): Node => {
  if (node.childCount === 0) return node;
  return node.children.find((c) => c && c.type !== "decorator" && !c.isExtra) ?? node;
};

const CLOSERS: Record<string, string> = { "{": "}", "[": "]" };

/**
 * The brackets around `body`. They must start it, or it must be the block itself (a `switch` whose
 * braces follow its value): `a[0]` as a body is not bracketed.
 */
const bracketsOf = (body: Node, node: Node): { open: Node; close: Node } | null => {
  const close = lastPart(body);
  if (!close) return null;
  const open = body.children.find((c) => c && CLOSERS[c.type] === close.type);
  if (!open) return null;
  if (body.id !== node.id && open.startIndex !== body.startIndex) return null;
  return { open, close };
};

const isEmpty = (body: Node, open: Node, close: Node): boolean =>
  !body.namedChildren.some(
    (c) => c && c.startIndex >= open.endIndex && c.endIndex <= close.startIndex,
  );

const tokenBefore = (body: Node): Node | null => {
  let previous = body.previousSibling;
  while (previous?.isExtra) previous = previous.previousSibling;
  return previous && (previous.type === ":" || previous.type === "=>") ? previous : null;
};

/** `<name`, or the whole tag when nothing but `>` follows the name. */
const tagMark = (tag: Node): BlockMark => {
  const name = tag.childForFieldName("name");
  const end = name && name.endIndex + 1 < tag.endIndex ? name.endIndex : tag.endIndex;
  return { ...positionOf(tag.startPosition), length: end - tag.startIndex };
};

/** The block a candidate makes, or null when it has no body or fits on one line. */
const blockOf = (
  key: string,
  candidate: Candidate,
  literalBodies: ReadonlySet<number>,
): Found | null => {
  const { kind, node, body, openTag, closeTag } = candidate;
  const start = startOf(node);
  let openerEnd: Node["endPosition"];
  let last: Node;
  let marks: [BlockMark, BlockMark] | undefined;

  if (openTag && closeTag) {
    if (openTag.childForFieldName("name")?.text !== closeTag.childForFieldName("name")?.text) {
      return null;
    }
    openerEnd = openTag.endPosition;
    last = closeTag;
    marks = [tagMark(openTag), tagMark(closeTag)];
  } else {
    if (!body) return null;
    let brackets = !isLiteral(kind) && literalBodies.has(body.id) ? null : bracketsOf(body, node);
    // A `case` whose braces are only part of it opens at its `:`.
    if (kind === "case" && body.endIndex !== node.endIndex) brackets = null;
    if (brackets) {
      const { open, close } = brackets;
      if (isEmpty(body, open, close)) return null;
      openerEnd = open.endPosition;
      last = close;
      marks = [
        { ...positionOf(open.startPosition), length: 1 },
        { ...positionOf(close.startPosition), length: 1 },
      ];
    } else {
      const token = tokenBefore(body);
      if (!token) return null;
      openerEnd = token.endPosition;
      // A `case` body is only the first of its statements.
      last = lastToken(kind === "case" ? node : body);
    }
  }

  const close = last.endPosition.row + 1;
  if (close <= start.startPosition.row + 1) return null;
  const block: CodeBlock = {
    kind,
    start: positionOf(start.startPosition),
    openerEnd: positionOf(openerEnd),
    close,
    parent: null,
  };
  if (candidate.named && (kind === "function" || kind === "method")) block.named = true;
  if (marks) block.marks = marks;
  return { block, from: start.startIndex, to: last.endIndex, key };
};

/**
 * The blocks a block query matched, outermost first, or null past a limit. The query's captures are
 * `@block.<kind>`, `@body`, `@name`, `@else.of` (a branch an `else` follows), `@open.tag` and
 * `@close.tag`.
 */
export const extractBlocks = (
  matches: QueryMatch[],
  _root: Node,
  _grammar: GrammarId,
): CodeBlock[] | null => {
  const candidates = new Map<string, Candidate>();
  const literalBodies = new Set<number>();
  /** For each `else`, by its body: the body of the last branch before it. */
  const follows = new Map<string, Node>();

  for (const match of matches) {
    let kind: BlockKind | undefined;
    const captures: Record<string, Node> = {};
    for (const { name, node } of match.captures) {
      if (name.startsWith("block.")) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the queries name only block kinds
        kind = name.slice("block.".length) as BlockKind;
        captures.block = node;
      } else {
        captures[name] = node;
      }
    }
    const node = captures.block;
    if (!kind || !node) continue;
    let body: Node | null | undefined = captures.body;
    while (body?.isExtra) body = body.nextSibling;
    const literal = isLiteral(kind);
    if (literal && body) literalBodies.add(body.id);
    const key = body ? bodyKey(body, literal) : `tag${node.id}`;

    const branch = captures["else.of"];
    const known = follows.get(key);
    if (branch && (!known || branch.startIndex > known.startIndex)) follows.set(key, branch);

    const other = candidates.get(key);
    if (
      !other ||
      node.startIndex < other.node.startIndex ||
      (node.startIndex === other.node.startIndex && match.patternIndex > other.pattern)
    ) {
      candidates.set(key, {
        kind,
        node,
        body: body ?? undefined,
        named: captures.name !== undefined,
        openTag: captures["open.tag"],
        closeTag: captures["close.tag"],
        pattern: match.patternIndex,
      });
    }
  }

  const found: Found[] = [];
  for (const [key, candidate] of candidates) {
    const block = blockOf(key, candidate, literalBodies);
    if (block) found.push(block);
  }
  if (found.length > MAX_BLOCKS) return null;
  found.sort((a, b) => a.from - b.from || b.to - a.to);

  const indexByKey = new Map(found.map(({ key }, index) => [key, index]));
  const open: { index: number; to: number; depth: number }[] = [];
  for (const [index, { block, to, key }] of found.entries()) {
    while (open.length > 0 && open.at(-1)!.to < to) open.pop();
    const parent = open.at(-1);
    const depth = parent ? parent.depth + 1 : 1;
    if (depth > MAX_BLOCK_DEPTH) return null;
    block.parent = parent?.index ?? null;
    open.push({ index, to, depth });

    const branch = follows.get(key);
    const elseOf = branch && indexByKey.get(bodyKey(branch, false));
    if (elseOf !== undefined) block.elseOf = elseOf;
  }
  return found.map(({ block }) => block);
};
