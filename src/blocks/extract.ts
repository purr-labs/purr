import type { BlockKind, BlockMark, CodeBlock } from "@purr/api-types";
import type { GrammarId } from "../highlight/policy.ts";
import { isDamaged, parseDamage, type ParseDamage } from "./parseErrors.ts";
import type { BlockQueryMatch, BlockSyntaxNode } from "./syntax.ts";

/** Bumped whenever the blocks of some file can differ. Guarded by `test/blocksVersion.test.ts`. */
export const BLOCKS_VERSION = "v2";

/** SHA-256 of the files under `src/blocks/`, less this declaration. */
export const BLOCKS_SOURCE_HASH =
  "6062b4f73628f82edbf01bfc172344787edd77d3d82a542613eb89a607edcb69";

/**
 * A file past either limit has no blocks at all, rather than some of them. Each opener in an
 * `elsePast` counts as a block.
 */
export const MAX_BLOCKS = 20_000;
export const MAX_BLOCK_DEPTH = 200;
/**
 * Matching a query takes time with the square of how deep the tree goes, so a deeper one is not
 * searched. A block is rarely more than a few nodes deep, which leaves room for MAX_BLOCK_DEPTH.
 */
export const MAX_SYNTAX_DEPTH = 1_000;
/**
 * Matching also costs about the depths of all the nodes added up, so a wide tree under a deep one
 * is as slow as any. The largest sum here is 2.4 million (web/src/actions.test.ts, 418 KB;
 * DiffPane.tsx, 456 KB, has 1.3 million); this is ten times that.
 */
export const MAX_SYNTAX_DEPTH_SUM = 25_000_000;

interface Candidate {
  kind: BlockKind;
  node: BlockSyntaxNode;
  body: BlockSyntaxNode | undefined;
  named: boolean;
  openTag: BlockSyntaxNode | undefined;
  closeTag: BlockSyntaxNode | undefined;
  selfTag: BlockSyntaxNode | undefined;
  pattern: number;
}

interface Found {
  block: CodeBlock;
  from: number;
  to: number;
  /** By its body, for an `else` to find the branches before it. */
  key: string;
}

const isLiteral = (kind: BlockKind): boolean => kind === "object" || kind === "array";

/** A literal and the function returning it share a body, and are two blocks. */
const bodyKey = (body: BlockSyntaxNode, literal: boolean): string =>
  `${body.id}${literal ? "l" : ""}`;

const positionOf = (point: { row: number; column: number }): { line: number; column: number } => ({
  line: point.row + 1,
  column: point.column,
});

/** The last child that is not a comment: one after a `}` can be parsed as part of its block. */
const lastPart = (node: BlockSyntaxNode): BlockSyntaxNode | null => {
  let last = node.lastChild;
  while (last?.isExtra) last = last.previousSibling;
  return last;
};

/** The node's last token: a node can run on over the line break after it. */
const lastToken = (node: BlockSyntaxNode): BlockSyntaxNode => {
  let last = node;
  for (let next = lastPart(last); next; next = lastPart(last)) last = next;
  return last;
};

const startOf = (node: BlockSyntaxNode): BlockSyntaxNode => {
  if (node.childCount === 0) return node;
  return node.children.find((c) => c && c.type !== "decorator" && !c.isExtra) ?? node;
};

const CLOSERS: Record<string, string> = { "{": "}", "[": "]" };

/**
 * The brackets around `body`. They must start it, or it must be the block itself (a `switch` whose
 * braces follow its value): `a[0]` as a body is not bracketed.
 */
const bracketsOf = (
  body: BlockSyntaxNode,
  node: BlockSyntaxNode,
): { open: BlockSyntaxNode; close: BlockSyntaxNode } | null => {
  const close = lastPart(body);
  if (!close) return null;
  const open = body.children.find((c) => c && CLOSERS[c.type] === close.type);
  if (!open) return null;
  if (body.id !== node.id && open.startIndex !== body.startIndex) return null;
  return { open, close };
};

const isEmpty = (body: BlockSyntaxNode, open: BlockSyntaxNode, close: BlockSyntaxNode): boolean =>
  !body.namedChildren.some(
    (c) => c && c.startIndex >= open.endIndex && c.endIndex <= close.startIndex,
  );

/** What is before `body`, past any comments. */
const partBefore = (body: BlockSyntaxNode): BlockSyntaxNode | null => {
  // The siblings are read once: each step of `previousSibling` searches for the node again.
  const siblings = body.parent?.children ?? [];
  let index = siblings.findIndex((c) => c?.id === body.id) - 1;
  while (siblings[index]?.isExtra) index--;
  return siblings[index] ?? null;
};

export const isTooDeep = (root: BlockSyntaxNode): boolean => {
  const cursor = root.walk();
  try {
    let depth = 0;
    let sum = 0;
    for (;;) {
      if (cursor.gotoFirstChild()) {
        if (++depth > MAX_SYNTAX_DEPTH) return true;
      } else {
        while (!cursor.gotoNextSibling()) {
          if (!cursor.gotoParent()) return false;
          depth--;
        }
      }
      sum += depth;
      if (sum > MAX_SYNTAX_DEPTH_SUM) return true;
    }
  } finally {
    cursor.delete();
  }
};

/** A `case` body can be a wrapper around the braces that are all of it. */
const unwrapBraces = (body: BlockSyntaxNode): BlockSyntaxNode => {
  if (body.childCount === 0) return body;
  const parts = body.children.filter((c) => c && !c.isExtra);
  return parts.length === 1 && parts[0]!.firstChild?.type === "{" ? parts[0]! : body;
};

/**
 * The branch before each `else` among its statement's children. One walk over each statement, so a
 * long chain costs no more than its length. A `catch` is not a branch an `else` is the alternative
 * to.
 */
const branchesBefore = (
  statements: Iterable<BlockSyntaxNode>,
  elses: ReadonlyMap<number, string>,
  catches: ReadonlySet<number>,
): Map<string, string> => {
  const before = new Map<string, string>();
  for (const statement of statements) {
    let branch: string | undefined;
    for (const child of statement.children) {
      if (!child) continue;
      if (child.isError || child.isMissing) {
        // What could not be read may have been a branch.
        branch = undefined;
        continue;
      }
      const key = elses.get(child.id);
      if (key !== undefined) {
        if (branch !== undefined) before.set(key, branch);
        branch = key;
      } else if (child.isNamed && !child.isExtra && !catches.has(child.id)) {
        branch = bodyKey(child, false);
      }
    }
  }
  return before;
};

/** Where a branch that is not a block opens, or null when an error could make that wrong. */
const openerOf = (
  { node, body }: Candidate,
  damage: ParseDamage,
): Pick<CodeBlock, "start" | "openerEnd"> | null => {
  if (!body) return null;
  const brackets = bracketsOf(body, node);
  const last = brackets?.open ?? partBefore(body);
  if (!last) return null;
  const start = startOf(node);
  const from = start.startIndex - start.startPosition.column;
  const to = Math.max(node.endIndex, lastToken(body).endIndex);
  if (isDamaged(damage, from, to, !brackets)) return null;
  return { start: positionOf(start.startPosition), openerEnd: positionOf(last.endPosition) };
};

/**
 * Sets what the `else` with `key` follows: the nearest branch that is a block, and the openers of
 * those skipped on the way. Each branch is skipped for one block at most. It is cut when the
 * branch before one of them, or what is between the two, can't be trusted.
 */
const setFollowed = (
  block: CodeBlock,
  key: string,
  before: ReadonlyMap<string, string>,
  indexByKey: ReadonlyMap<string, number>,
  candidates: ReadonlyMap<string, Candidate>,
  damage: ParseDamage,
): void => {
  const past: NonNullable<CodeBlock["elsePast"]> = [];
  let at = key;
  while (candidates.get(at)?.kind === "else") {
    const branch = before.get(at);
    const index = branch === undefined ? undefined : indexByKey.get(branch);
    if (index !== undefined) {
      block.elseOf = index;
      break;
    }
    const candidate = branch === undefined ? undefined : candidates.get(branch);
    const opener = candidate && openerOf(candidate, damage);
    if (branch === undefined || !opener) {
      block.elseCut = true;
      break;
    }
    past.push(opener);
    at = branch;
  }
  if (past.length > 0) block.elsePast = past.toReversed();
};

/**
 * `<name`, or the whole tag when nothing but `>` follows the name. Only the `<` or `</` when that
 * would run over a line break.
 */
const tagMark = (tag: BlockSyntaxNode): BlockMark => {
  const name = tag.childForFieldName("name");
  let end = name && name.endIndex + 1 < tag.endIndex ? name : tag;
  if (end.endPosition.row !== tag.startPosition.row) end = tag.firstChild ?? tag;
  return { ...positionOf(tag.startPosition), length: end.endIndex - tag.startIndex };
};

/** The block a candidate makes, or null when it has no body or fits on one line. */
const blockOf = (
  key: string,
  candidate: Candidate,
  literalBodies: ReadonlySet<number>,
): Found | null => {
  const { kind, node, body, openTag, closeTag, selfTag } = candidate;
  const start = startOf(node);
  // Most candidates fit on one line: leave them before looking any further.
  // (A `case` runs past its body, and an `else` can be just the keyword before it.)
  const extent = kind === "case" || !body ? node : body;
  if (extent.endPosition.row <= start.startPosition.row) return null;
  let openerEnd: BlockSyntaxNode["endPosition"];
  let last: BlockSyntaxNode;
  let marks: [BlockMark, BlockMark] | undefined;

  if (openTag && closeTag) {
    if (openTag.childForFieldName("name")?.text !== closeTag.childForFieldName("name")?.text) {
      return null;
    }
    openerEnd = openTag.endPosition;
    last = closeTag;
    marks = [tagMark(openTag), tagMark(closeTag)];
  } else if (selfTag) {
    const name = selfTag.childForFieldName("name");
    const slash = lastPart(selfTag);
    if (!name || !slash) return null;
    openerEnd = name.endPosition;
    last = slash;
    marks = [
      tagMark(selfTag),
      { ...positionOf(slash.startPosition), length: slash.endIndex - slash.startIndex },
    ];
  } else {
    if (!body) return null;
    let brackets = !isLiteral(kind) && literalBodies.has(body.id) ? null : bracketsOf(body, node);
    // A `case` whose braces are only part of it opens at its `:`.
    if (kind === "case" && brackets && brackets.close.endIndex !== lastToken(node).endIndex) {
      brackets = null;
    }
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
      const token = partBefore(body);
      if (token?.type !== ":" && token?.type !== "=>") return null;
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
 * The blocks a block query matched, outermost first, or null past a limit or when a parse error puts
 * the whole file in doubt. A block an error could make wrong is left out, and what it held moves to
 * the nearest block left around it. The query's captures are `@block.<kind>`, `@body`, `@name`,
 * `@else.in` (the statement an `else` is part of), `@open.tag`, `@close.tag` and `@self.tag`.
 */
export const extractBlocks = (
  matches: BlockQueryMatch[],
  root: BlockSyntaxNode,
  grammar: GrammarId,
): CodeBlock[] | null => {
  const damage = parseDamage(root, grammar);
  if (damage.rejected) return null;

  const candidates = new Map<string, Candidate>();
  const literalBodies = new Set<number>();
  const statements = new Map<number, BlockSyntaxNode>();
  /** The key of each `else` clause, by the clause's node. */
  const elses = new Map<number, string>();
  const catches = new Set<number>();

  for (const match of matches) {
    let kind: BlockKind | undefined;
    const captures: Record<string, BlockSyntaxNode> = {};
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
    let body: BlockSyntaxNode | null | undefined = captures.body;
    while (body?.isExtra) body = body.nextSibling;
    if (kind === "case" && body) body = unwrapBraces(body);
    const literal = isLiteral(kind);
    if (literal && body) literalBodies.add(body.id);
    const key = body ? bodyKey(body, literal) : `tag${node.id}`;

    const statement = captures["else.in"];
    if (statement) {
      statements.set(statement.id, statement);
      elses.set(node.id, key);
    }
    if (kind === "catch") catches.add(node.id);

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
        selfTag: captures["self.tag"],
        pattern: match.patternIndex,
      });
    }
  }

  const found: Found[] = [];
  for (const [key, candidate] of candidates) {
    const block = blockOf(key, candidate, literalBodies);
    if (!block) continue;
    // An error before the block on its first line may be part of how it opens.
    const from = Math.min(candidate.node.startIndex, block.from - block.block.start.column);
    const to = Math.max(candidate.node.endIndex, block.to);
    // The braces of a `case` don't end it: more statements can follow them.
    const open = block.block.marks === undefined || candidate.kind === "case";
    if (!isDamaged(damage, from, to, open)) found.push(block);
  }
  let count = found.length;
  if (count > MAX_BLOCKS) return null;
  found.sort((a, b) => a.from - b.from || b.to - a.to);

  const indexByKey = new Map(found.map(({ key }, index) => [key, index]));
  const before = branchesBefore(statements.values(), elses, catches);
  const open: { index: number; to: number; depth: number }[] = [];
  for (const [index, { block, to, key }] of found.entries()) {
    while (open.length > 0 && open.at(-1)!.to < to) open.pop();
    const parent = open.at(-1);
    const depth = parent ? parent.depth + 1 : 1;
    if (depth > MAX_BLOCK_DEPTH) return null;
    block.parent = parent?.index ?? null;
    open.push({ index, to, depth });

    setFollowed(block, key, before, indexByKey, candidates, damage);
    count += block.elsePast?.length ?? 0;
    if (count > MAX_BLOCKS) return null;
  }
  return found.map(({ block }) => block);
};
