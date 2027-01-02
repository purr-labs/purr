import type { BlockKind, BlockMark, CodeBlock } from "@purr/api-types";
import { conflictsIn } from "./conflicts.ts";
import type { BlockGrammar } from "./grammars.ts";
import { openersOf, positionOf, type OpenerAt } from "./joins.ts";
import { isDamaged, parseDamage, type ParseDamage } from "./parseErrors.ts";
import { partsAt, splitBy, type Part } from "./parts.ts";
import { firstPast } from "./search.ts";
import type { BlockQueryMatch, BlockSyntaxNode } from "./syntax.ts";
import { isCode, lastPart, lastRow, lastToken, type IsPart, type LastTokens } from "./tokens.ts";

/** Bumped whenever the blocks of some file can differ. Guarded by `test/blocksVersion.test.ts`. */
export const BLOCKS_VERSION = "v4";

/** SHA-256 of the files under `src/blocks/`, less this declaration. */
export const BLOCKS_SOURCE_HASH =
  "780afda921c58752d3735637e1f4a7bd1a78fb1d871935e2310ec820bb87f684";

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

/** What says when or how often the code in it runs, which has to hold whatever `#if` leaves out. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: kinds of blocks
const CONDITIONAL: ReadonlySet<BlockKind> = new Set<BlockKind>([
  "if",
  "else",
  "loop",
  "try",
  "catch",
  "finally",
  "switch",
  "case",
  "block",
  "scope",
]);

interface Candidate {
  kind: BlockKind;
  node: BlockSyntaxNode;
  body: BlockSyntaxNode | undefined;
  open: BlockSyntaxNode | undefined;
  close: BlockSyntaxNode | undefined;
  /** What the opener ends with, where a query says so. The block then has to have a closer. */
  head: BlockSyntaxNode | undefined;
  /** What the block ends with, where `body` goes on after it. */
  until: BlockSyntaxNode | undefined;
  name: BlockSyntaxNode | undefined;
  /** Found only to win over another pattern, whose block would be wrong. */
  isSilent: boolean;
  pattern: number;
}

/** A line that opens or closes a block without a node around the two: `#if`, `#endif`. */
interface Directive {
  kind: BlockKind;
  node: BlockSyntaxNode;
  head: BlockSyntaxNode | undefined;
  isEnd: boolean;
  /** It says nothing about the code in it, as an include guard. */
  isSilent: boolean;
  pattern: number;
}

/** Where the line of a directive ends, and for one that closes a chain where that starts. */
interface DirectiveLine {
  end: number;
  from?: number;
}

/** A heading without a node around what is below it, or with one that holds too much. */
interface Heading {
  kind: BlockKind;
  node: BlockSyntaxNode;
  /** What ends its opener, where that isn't the last code of `node`. */
  head: BlockSyntaxNode | undefined;
  /** It ends with the next heading of this rank or a lower number. */
  rank: number;
}

/** Where an opener ends, and the two tokens or tags around the block, if it has both. */
interface Edges {
  openerEnd: BlockSyntaxNode;
  pair: { open: BlockSyntaxNode; close: BlockSyntaxNode } | null;
}

interface Found {
  block: CodeBlock;
  from: number;
  to: number;
  /** Where its opening token is, if it is marked. */
  opensAt: number | undefined;
  /** An error from `from` to `to` or next to them could make it wrong. */
  damaged: boolean;
  /** By its body, for an `else` to find the branches before it. */
  key: string;
}

/**
 * Patterns with the same body are about one block, but for a function whose body is an expression
 * that is a block itself, as in `() => [`: two blocks, and only the function opens before the body.
 */
const keyOf = (
  node: BlockSyntaxNode,
  { body, open, close }: Pick<Candidate, "body" | "open" | "close">,
): string => {
  if (!body) return `${node.id}`;
  return open && !close && open.endIndex <= body.startIndex ? `${body.id}:` : `${body.id}`;
};

/** The node, or its first token with text if it starts with a missing one. */
const pastMissing = (node: BlockSyntaxNode): BlockSyntaxNode => {
  let first = node;
  while (first.firstChild) first = first.firstChild;
  if (!first.isMissing) return node;
  let found = node;
  for (let next: BlockSyntaxNode | undefined = node; next; next = next.children.find(isCode)) {
    found = next;
  }
  return found;
};

/**
 * Where the node starts after its annotations, which can share a node with words like `public`, and
 * after what the grammar data says is apart from it. Not at a missing token, which the parser puts
 * at the end of the code before it.
 */
const startOf = (node: BlockSyntaxNode, grammar: BlockGrammar): BlockSyntaxNode => {
  const { annotations, isApart } = grammar;
  // An error is an extra to the grammar. One that is exempt can be `void`, after a macro.
  const parts = node.children.filter((part) => part.isError || isCode(part));
  for (const [index, part] of parts.entries()) {
    if (annotations.includes(part.type)) continue;
    const next = parts[index + 1];
    if (next && isApart?.(part, next)) continue;
    if (!part.children.some((c) => annotations.includes(c.type))) return pastMissing(part);
    const inner = startOf(part, grammar);
    if (inner.id !== part.id) return inner;
  }
  return node;
};

const CLOSERS: Record<string, string> = { "{": "}", "[": "]" };

/** The brackets `body` starts and ends with: `a[0]` is not bracketed. */
const bracketsOf = (body: BlockSyntaxNode): Edges["pair"] => {
  const open = body.firstChild;
  const close = lastPart(body);
  return open && close && CLOSERS[open.type] === close.type ? { open, close } : null;
};

/** Whether the text from one place to another is nothing but space. */
type IsBlank = (from: number, to: number) => boolean;

/** By the file's text, read once. What is between two tokens need not be a node, or in one. */
const blanksOf = ({ text, startIndex }: BlockSyntaxNode): IsBlank => {
  return (from, to) => text.slice(from - startIndex, to - startIndex).trim() === "";
};

/** The code before `body`, past any comments. Most often both are in `node`. */
const partBefore = (body: BlockSyntaxNode, node: BlockSyntaxNode): BlockSyntaxNode | null => {
  // Read once, as in `lastPart`, and from `node` if they can be: asked for its parent, a node
  // searches the tree for itself, past all that is before it.
  let siblings = node.children;
  let index = siblings.findIndex((c) => c.id === body.id) - 1;
  if (index < 0) {
    siblings = body.parent?.children ?? [];
    index = siblings.findIndex((c) => c.id === body.id) - 1;
  }
  while (index >= 0 && !isCode(siblings[index]!)) index--;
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

/** The tag's name: the grammars agree only on its being the first of what has a name of its own. */
const nameOfTag = (tag: BlockSyntaxNode): BlockSyntaxNode | undefined =>
  tag.namedChildren.find((c) => !c.isExtra);

/** Null when the candidate is not a block: an `if` without braces. */
const edgesOf = (
  { node, body, open, close, head }: Candidate,
  candidates: ReadonlyMap<string, Candidate>,
): Edges | null => {
  if (head) return open && close ? { openerEnd: head, pair: { open, close } } : null;
  if (open && close && close.startIndex >= open.startIndex && close.endIndex <= open.endIndex) {
    // The tag is all there is of the element, and its name the opener.
    const name = nameOfTag(open);
    return name ? { openerEnd: name, pair: { open, close } } : null;
  }
  const opensBefore = body !== undefined && open !== undefined && open.endIndex <= body.startIndex;
  // The brackets of a body that is a block itself are that one's.
  const isShared = opensBefore && candidates.has(`${body.id}`);
  const pair = open && close ? { open, close } : body && !isShared ? bracketsOf(body) : null;
  if (pair && !close) return { openerEnd: pair.open, pair };
  if (!open || (!body && !pair)) return null;
  // `if` opens a block that `end` closes, and its condition is part of the opener too.
  return { openerEnd: (opensBefore ? partBefore(body, node) : null) ?? open, pair };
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
  candidates: ReadonlyMap<string, Candidate>,
): Map<string, string> => {
  const before = new Map<string, string>();
  for (const statement of statements) {
    // Where the first branch has no node of its own, the statement is its body. A statement can also be
    // the body of the one around it, an `if` without braces.
    const isFirst = candidates.get(`${statement.id}`)?.node.id === statement.id;
    let branch = isFirst ? `${statement.id}` : undefined;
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
      } else if (!isFirst && child.isNamed && !child.isExtra && !catches.has(child.id)) {
        branch = candidates.has(`${child.id}:`) ? `${child.id}:` : `${child.id}`;
      }
    }
  }
  return before;
};

/**
 * Gives each of `heads` to the nearest directive before it, which then is no longer silent. Together
 * in one pattern, every directive of a long list would wait for the same one.
 */
const addHeads = (directives: Directive[], heads: BlockSyntaxNode[]): void => {
  heads.sort((a, b) => a.startIndex - b.startIndex);
  let next = 0;
  for (const head of heads) {
    while (next < directives.length && directives[next]!.node.startIndex < head.startIndex) next++;
    const directive = directives[next - 1];
    if (directive) Object.assign(directive, { head, isSilent: false });
  }
};

const lineEnd = ({ node, head }: Directive): number => (head ?? node).endIndex;

/** By where each directive starts. */
type DirectiveLines = Map<number, DirectiveLine>;

const linesOf = (directives: readonly Directive[]): DirectiveLines =>
  new Map(directives.map((directive) => [directive.node.startIndex, { end: lineEnd(directive) }]));

/**
 * What counts as the code of a body from `start` that has no closer, of what `isPart` holds for: of
 * the directives at its end, those of a chain that is all in the body. The others are around the body, or what follows it.
 */
const partsFrom = (start: number, lines: DirectiveLines, isPart: IsPart): IsPart => {
  const isAround = (node: BlockSyntaxNode): boolean => {
    const line = lines.get(node.startIndex);
    if (!line || (line.from !== undefined && line.from >= start)) return false;
    return (
      node.endIndex <= line.end || node.children.every((child) => !isCode(child) || isAround(child))
    );
  };
  return (node) => isPart(node) && !isAround(node);
};

/**
 * Adds a block for each pair of directives, which are in their order, and the branch before each
 * `else` among them to `before`. They nest like brackets in code that is right. With one left over,
 * any of the others could be paired wrongly, so then there are none.
 */
const addDirectives = (
  directives: readonly Directive[],
  candidates: Map<string, Candidate>,
  before: Map<string, string>,
  lines: DirectiveLines,
): void => {
  const pairs: [opening: Directive, closing: Directive][] = [];
  const open: Directive[] = [];
  for (const directive of directives) {
    const isElse = directive.kind === "else";
    if (isElse || directive.isEnd) {
      const opening = open.pop();
      const opened = opening?.kind === "else" ? "if" : opening?.kind;
      if (!opening || opened !== (isElse ? "if" : directive.kind)) return;
      pairs.push([opening, directive]);
    }
    if (!directive.isEnd) open.push(directive);
  }
  if (open.length > 0 || pairs.length === 0) return;
  /** Where the chain of each `else` starts, by where the `else` does. */
  const chains = new Map<number, number>();
  pairs.sort(([a], [b]) => a.node.startIndex - b.node.startIndex);
  for (const [opening, { kind: next, node: close }] of pairs) {
    const { kind, node, head } = opening;
    const from = chains.get(node.startIndex) ?? node.startIndex;
    if (next === "else") chains.set(close.startIndex, from);
    else lines.get(close.startIndex)!.from = from;
    if (opening.isSilent) continue;
    candidates.set(`${node.id}`, {
      kind,
      node,
      body: undefined,
      open: node,
      close,
      head: head ?? node,
      until: undefined,
      name: undefined,
      isSilent: false,
      pattern: 0,
    });
    if (next === "else") before.set(`${close.id}`, `${node.id}`);
  }
};

/**
 * The branches of `#if`, also where they are not in pairs: after one that ends nothing, what the code
 * is in is not known, and is a part of its own.
 */
const branchesIn = (directives: readonly Directive[]): Part[] => {
  const parts: Part[] = [];
  const open: number[] = [];
  let outside = 0;
  for (const { kind, isEnd, node } of directives) {
    if (kind !== "if" && kind !== "else") continue;
    const from = node.startPosition.row + 1;
    const ends = isEnd || kind === "else";
    if (ends && open.pop() === undefined) outside = from;
    if (!isEnd) open.push(from);
    parts.push({ from, part: open.at(-1) ?? outside });
  }
  return parts;
};

/**
 * The word that says what a block without a name of its own is: the `class` of `enum class A`. It is
 * the last one before what it holds that is right in the block.
 */
const wordOf = ({ node }: Candidate, openerEnd: BlockSyntaxNode): BlockSyntaxNode | undefined =>
  node.children.findLast(
    (child) => !child.isNamed && child.endIndex <= openerEnd.startIndex && /^\w+$/.test(child.type),
  );

/** The first code of `node` below a row, after its annotations there. */
const codeBelow = (
  node: BlockSyntaxNode,
  row: number,
  grammar: BlockGrammar,
): BlockSyntaxNode | null => {
  for (let current: BlockSyntaxNode | undefined = node; current;) {
    if (current.startPosition.row > row) return startOf(current, grammar);
    current = current.children.find(
      (part) =>
        part.endPosition.row > row &&
        (part.isError || isCode(part)) &&
        !grammar.annotations.includes(part.type),
    );
  }
  return null;
};

/**
 * Where a block starts that opens in another branch of `#if` than the one with its bracket, or null
 * if that can't be told: what is in the other branch may not be in the code at all. It starts after
 * the last directive, if all that says what it is comes after that too.
 */
type StartIn = (
  candidate: Candidate,
  start: BlockSyntaxNode,
  openerEnd: BlockSyntaxNode,
) => BlockSyntaxNode | null;

const startsIn = (directives: readonly Directive[], grammar: BlockGrammar): StartIn => {
  const partAt = partsAt(branchesIn(directives));
  const branches = directives.filter(({ kind }) => kind === "if" || kind === "else");
  return (candidate, start, openerEnd) => {
    // These aren't shown then, wherever they start.
    if (branches.length === 0 || CONDITIONAL.has(candidate.kind)) return start;
    const line = lastToken(openerEnd).endPosition.row + 1;
    if (partAt(start.startPosition.row + 1) === partAt(line)) return start;
    const index = firstPast(
      branches.length,
      (at) => branches[at]!.node.startIndex >= openerEnd.endIndex,
    );
    const last = branches[index - 1];
    const { row } = (last?.head ?? last?.node ?? start).endPosition;
    const said = candidate.name ?? wordOf(candidate, openerEnd);
    return said && said.startPosition.row > row ? codeBelow(candidate.node, row, grammar) : null;
  };
};

/** Whether the block with a key is not the same in every text with any of it. */
type IsSplit = (
  key: string,
  block: Pick<CodeBlock, "kind" | "start" | "openerEnd" | "close">,
) => boolean;

const splitsIn = (root: BlockSyntaxNode, directives: readonly Directive[]): IsSplit => {
  const isInConflict = splitBy(conflictsIn(root));
  const isInBranches = splitBy(branchesIn(directives));
  // Their own blocks are the branches.
  const own = new Set(directives.map(({ node }) => `${node.id}`));
  return (key, block) => {
    if (isInConflict(block)) return true;
    // `extern "C" {` and its `}` are each in an `#if` of their own, around a whole file.
    if (own.has(key) || block.kind === "namespace") return false;
    // Where any other kind starts has been looked at already (`startsIn`).
    const { openerEnd } = block;
    return isInBranches(CONDITIONAL.has(block.kind) ? block : { ...block, start: openerEnd });
  };
};

/**
 * Where a branch that is not a block opens, or null when an error or another text of the file could
 * make that wrong, or a query calls it silent: what it is may not be known.
 */
const openerOf = (
  key: string,
  candidate: Candidate,
  candidates: ReadonlyMap<string, Candidate>,
  damage: ParseDamage,
  grammar: BlockGrammar,
  isSplit: IsSplit,
  openerAt: OpenerAt,
): ReturnType<OpenerAt> | null => {
  const { kind, node, isSilent } = candidate;
  if (isSilent) return null;
  const body = candidate.body ?? (candidate.head && candidate.close);
  if (!body) return null;
  const edges = edgesOf(candidate, candidates);
  const last = edges?.openerEnd ?? partBefore(body, node);
  if (!last) return null;
  const start = startOf(node, grammar);
  const from = start.startIndex - start.startPosition.column;
  const end = lastToken(body);
  const to = Math.max(node.endIndex, end.endIndex);
  if (isDamaged(damage, from, to, !edges?.pair)) return null;
  const opener = openerAt(node, start, lastToken(last));
  return isSplit(key, { kind, ...opener, close: lastRow(end) + 1 }) ? null : opener;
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
  grammar: BlockGrammar,
  isSplit: IsSplit,
  openerAt: OpenerAt,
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
    const opener =
      branch !== undefined && candidate
        ? openerOf(branch, candidate, candidates, damage, grammar, isSplit, openerAt)
        : null;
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
 * A whole token, or as much as is on its first line. Of a tag it is `<name`, the whole tag when
 * nothing but `>` follows the name, and only the `<` or `</` when that would run over a line break.
 */
const markOf = (node: BlockSyntaxNode): BlockMark => {
  const name = nameOfTag(node);
  let end = name && name.endIndex + 1 < node.endIndex ? name : node;
  if (end.endPosition.row !== node.startPosition.row) end = node.firstChild ?? node;
  const length =
    end.endPosition.row === node.startPosition.row
      ? end.endIndex - node.startIndex
      : node.text.split("\n", 1)[0]!.trimEnd().length;
  return { ...positionOf(node.startPosition), length };
};

/** The block a candidate makes, or null when it has no body or fits on one line. */
const blockOf = (
  key: string,
  candidate: Candidate,
  candidates: ReadonlyMap<string, Candidate>,
  damage: ParseDamage,
  grammar: BlockGrammar,
  lines: DirectiveLines,
  tokens: LastTokens,
  isBlank: IsBlank,
  openerAt: OpenerAt,
  startIn: StartIn,
): Found | null => {
  const { kind, node, body, name, isSilent } = candidate;
  if (isSilent) return null;
  const first = startOf(node, grammar);
  // Most candidates fit on one line: leave them before looking any further.
  const extent = candidate.close ?? candidate.until ?? body;
  if (!extent || extent.endPosition.row <= first.startPosition.row) return null;
  const edges = edgesOf(candidate, candidates);
  if (!edges) return null;
  const { openerEnd, pair } = edges;
  const start = startIn(candidate, first, openerEnd);
  if (!start) return null;
  // A directive has no body, and its condition is not in the block. An element has neither.
  const opened = pair && (body ? pair.open : candidate.head);
  if (opened && isBlank(opened.endIndex, pair.close.startIndex)) return null;

  const isPart = (part: BlockSyntaxNode): boolean =>
    isCode(part) || grammar.heredocs.includes(part.type);
  const last = pair
    ? lastToken(pair.close)
    : lines.size > 0
      ? lastToken(extent, partsFrom(extent.startIndex, lines, isPart))
      : lastToken(extent, isPart, tokens);
  const close = lastRow(last) + 1;
  if (close <= start.startPosition.row + 1) return null;
  const block: CodeBlock = {
    kind,
    ...openerAt(node, start, lastToken(openerEnd)),
    close,
    parent: null,
  };
  if (name && (kind === "function" || kind === "method")) block.named = true;
  if (pair) block.marks = [markOf(pair.open), markOf(pair.close)];
  // An error before the block on its first line may be part of how it opens.
  const from = Math.min(node.startIndex, first.startIndex - first.startPosition.column);
  const to = Math.max(node.endIndex, last.endIndex);
  return {
    block,
    from: start.startIndex,
    to: last.endIndex,
    opensAt: pair?.open.startIndex,
    damaged: isDamaged(damage, from, to, !pair || grammar.inDoubtBeforeError.includes(kind)),
    key,
  };
};

/**
 * The blocks of headings: each runs to the next one of its rank or above it, less the comments and
 * the space before that one. What is in one of `apart` has headings of its own, which end none
 * outside it, and run no further than its end.
 */
const sectionsOf = (
  headings: readonly Heading[],
  apart: readonly BlockSyntaxNode[],
  comments: readonly BlockSyntaxNode[],
  root: BlockSyntaxNode,
  damage: ParseDamage,
  grammar: BlockGrammar,
  openerAt: OpenerAt,
): Found[] => {
  const { text, startIndex: offset } = root;
  const startByEnd = new Map(comments.map((c) => [c.endIndex, c.startIndex]));
  /** Where the code before each place ends: sections in one another can end at the same one. */
  const ends = new Map<number, number>();
  const codeEndBefore = (limit: number): number => {
    let end = ends.get(limit);
    if (end !== undefined) return end;
    end = limit;
    for (let at: number | undefined = limit; at !== undefined;) {
      end = at;
      at = startByEnd.get(end);
      if (at === undefined && end > offset && /\s/.test(text[end - offset - 1]!)) at = end - 1;
    }
    ends.set(limit, end);
    return end;
  };
  const lineStarts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1))
    lineStarts.push(at + 1);
  /** The line of the last character before `end`. */
  const lineBefore = (end: number): number =>
    root.startPosition.row +
    firstPast(lineStarts.length, (index) => lineStarts[index]! >= end - offset);

  const found: Found[] = [];
  const close = (heading: Heading, limit: number): void => {
    const { kind, node, head } = heading;
    const start = startOf(node, grammar);
    const to = codeEndBefore(limit);
    const block: CodeBlock = {
      kind,
      ...openerAt(node, start, lastToken(head ?? node)),
      close: lineBefore(to),
      parent: null,
    };
    if (block.close <= block.openerEnd.line) return;
    const from = start.startIndex - start.startPosition.column;
    found.push({
      block,
      from: start.startIndex,
      to,
      opensAt: undefined,
      damaged: isDamaged(damage, from, to, true),
      key: `${node.id}`,
    });
  };

  interface Frame {
    end: number;
    open: Heading[];
  }
  const frames: Frame[] = [{ end: root.endIndex, open: [] }];
  const leave = (at: number): void => {
    while (frames.length > 1 && frames.at(-1)!.end <= at) {
      const { end, open } = frames.pop()!;
      for (const heading of open) close(heading, end);
    }
  };
  const places = [...headings, ...apart.map((node) => ({ node, rank: null }))];
  for (const place of places.toSorted((a, b) => a.node.startIndex - b.node.startIndex)) {
    const { startIndex, endIndex } = place.node;
    leave(startIndex);
    if (place.rank === null) {
      frames.push({ end: endIndex, open: [] });
      continue;
    }
    const { open } = frames.at(-1)!;
    while (open.length > 0 && open.at(-1)!.rank >= place.rank) close(open.pop()!, startIndex);
    open.push(place);
  }
  leave(Infinity);
  for (const heading of frames[0]!.open) close(heading, root.endIndex);
  return found;
};

/** Code around a word that opens or closes a block, which the grammar took for a name or a command. */
interface Misread {
  name: "misread.open" | "misread.close";
  node: BlockSyntaxNode;
}

/**
 * Whether every misread opening word has its closing one beside it. Then only their own block is
 * lost. One without the other took, or left, the word of a block around it.
 */
const arePaired = (misread: readonly Misread[]): boolean => {
  const open = new Map<number | undefined, number>();
  for (const { name, node } of misread.toSorted((a, b) => a.node.startIndex - b.node.startIndex)) {
    const beside = node.parent?.id;
    const count = (open.get(beside) ?? 0) + (name === "misread.open" ? 1 : -1);
    if (count < 0) return false;
    open.set(beside, count);
  }
  return [...open.values()].every((count) => count === 0);
};

/**
 * The blocks a block query matched, outermost first, or null past a limit or when a parse error or a
 * misread word puts the whole file in doubt. A block an error could make wrong is left out, and what
 * it held moves to the nearest block left around it. The captures are in docs/language-support.md.
 */
export const extractBlocks = (
  matches: BlockQueryMatch[],
  root: BlockSyntaxNode,
  grammar: BlockGrammar,
): CodeBlock[] | null => {
  const damage = parseDamage(root, grammar);
  if (damage.rejected || grammar.isMisread?.(root)) return null;

  const candidates = new Map<string, Candidate>();
  const statements = new Map<number, BlockSyntaxNode>();
  /** The key of each `else` clause, by the clause's node. */
  const elses = new Map<number, string>();
  const catches = new Set<number>();
  /** Of each statement whose branches are inside one another: the first one, and the last one's end. */
  const chains: [first: BlockSyntaxNode, end: BlockSyntaxNode][] = [];
  /** By the directive's node: several patterns can find one. */
  const directivesById = new Map<number, Directive>();
  const directiveHeads: BlockSyntaxNode[] = [];
  const misread: Misread[] = [];
  /** The keys of the blocks that are misread unless a pattern finds what closes them. */
  const toClose = new Set<string>();
  const headings: Heading[] = [];
  const apart: BlockSyntaxNode[] = [];
  const comments: BlockSyntaxNode[] = [];
  const texts: BlockSyntaxNode[] = [];

  for (const match of matches) {
    let kind: BlockKind | undefined;
    let isSilent = false;
    let directive: Directive | undefined;
    let heading: Heading | undefined;
    const captures: Record<string, BlockSyntaxNode> = {};
    for (const { name, node } of match.captures) {
      if (name === "misread") return null;
      if (name === "text") texts.push(node);
      if (name === "misread.open" || name === "misread.close") misread.push({ name, node });
      if (name.startsWith("block.")) {
        const [, type, role] = name.split(".");
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the queries name only block kinds
        kind = type as BlockKind;
        isSilent = role === "silent";
        captures.block = node;
      } else if (name === "section.apart") {
        apart.push(node);
      } else if (name === "section.comment") {
        comments.push(node);
      } else if (name.startsWith("section.")) {
        const [, type, rank] = name.split(".");
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
        heading = { kind: type as BlockKind, node, head: undefined, rank: Number(rank) };
      } else if (name === "directive.head") {
        directiveHeads.push(node);
      } else if (name.startsWith("directive.")) {
        const [, type, role] = name.split(".");
        directive = {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
          kind: type as BlockKind,
          node,
          head: undefined,
          isEnd: role === "end",
          isSilent: role === "silent",
          pattern: match.patternIndex,
        };
      } else {
        captures[name] = node;
      }
    }
    const { block: node, body, open, close } = captures;
    const { "else.first": first, "else.end": end } = captures;
    if (first && end) chains.push([first, end]);
    // A query for `#endif` finds missing ones too.
    if (directive && !directive.node.isMissing) {
      const other = directivesById.get(directive.node.id);
      if (!other || directive.pattern > other.pattern) {
        directivesById.set(directive.node.id, { ...directive, head: captures.head });
      }
    }
    if (heading) headings.push({ ...heading, head: captures.head });
    if (!kind || !node) continue;
    const key = keyOf(node, { body, open, close });

    if (captures["misread.unclosed"]) toClose.add(key);

    const statement = captures["else.in"];
    if (statement) {
      statements.set(statement.id, statement);
      const isAligned = node.startPosition.column === statement.startPosition.column;
      if (isAligned || !grammar.alignsElse) elses.set(node.id, key);
    }
    if (kind === "catch") catches.add(node.id);

    const other = candidates.get(key);
    if (
      !other ||
      node.startIndex < other.node.startIndex ||
      (node.startIndex === other.node.startIndex && match.patternIndex > other.pattern)
    ) {
      const { head: last, name } = captures;
      // A pattern that looks past comments itself tries every one of them, for each of them. What
      // separates the head from them (`if a; # why`) is no part of it.
      const head = last?.isExtra
        ? node.children.findLast((c) => c.isNamed && !c.isExtra && c.endIndex <= last.startIndex)
        : last;
      const pattern = match.patternIndex;
      const until = other?.until;
      const found = { kind, node, body, open, close, head, until, name, isSilent, pattern };
      candidates.set(key, found);
    }
    const candidate = candidates.get(key)!;
    const { until } = captures;
    if (until && until.endIndex > (candidate.until?.endIndex ?? 0)) candidate.until = until;
  }

  if (!arePaired(misread)) return null;
  for (const key of toClose) if (!candidates.get(key)?.close) return null;

  for (const [first, end] of chains) {
    let last = first;
    for (let next = lastPart(last); next; next = lastPart(last)) {
      // A branch with nothing in it is no block, but others can follow it.
      if (next.type !== first.type && !elses.has(next.id)) break;
      last = next;
    }
    const candidate = candidates.get(elses.get(last.id) ?? "");
    if (candidate) candidate.close ??= end;
  }
  const before = branchesBefore(statements.values(), elses, catches, candidates);
  const directives = [...directivesById.values()].toSorted(
    (a, b) => a.node.startIndex - b.node.startIndex,
  );
  addHeads(directives, directiveHeads);
  const lines = linesOf(directives);
  addDirectives(directives, candidates, before, lines);

  const isBlank = blanksOf(root);
  const openerAt = openersOf(root, grammar);
  const all: Found[] = [];
  const tokens: LastTokens = new Map();
  const startIn = startsIn(directives, grammar);
  for (const [key, candidate] of candidates) {
    const block = blockOf(
      key,
      candidate,
      candidates,
      damage,
      grammar,
      lines,
      tokens,
      isBlank,
      openerAt,
      startIn,
    );
    if (block) all.push(block);
  }
  if (headings.length > 0) {
    all.push(...sectionsOf(headings, apart, comments, root, damage, grammar, openerAt));
  }
  all.sort((a, b) => a.from - b.from || b.to - a.to);
  // Two blocks can't open at one bracket: of a `case` and the braces that are all of it, the first.
  const opened = new Set<number>();
  const isSplit = splitsIn(root, directives);
  texts.sort((a, b) => b.startIndex - a.startIndex);
  /** Where the last of `texts` that starts before the block ends. */
  let textEnd = 0;
  const found = all.filter(({ block, key, from, opensAt, damaged }) => {
    while (texts.length > 0 && texts.at(-1)!.startIndex < from)
      textEnd = Math.max(textEnd, texts.pop()!.endIndex);
    if (from < textEnd) return false;
    const isSecond = opensAt !== undefined && opened.has(opensAt);
    if (opensAt !== undefined) opened.add(opensAt);
    return !isSecond && !damaged && !isSplit(key, block);
  });
  let count = found.length;
  if (count > MAX_BLOCKS) return null;

  const indexByKey = new Map(found.map(({ key }, index) => [key, index]));
  const open: { index: number; to: number; depth: number }[] = [];
  for (const [index, { block, to, key }] of found.entries()) {
    while (open.length > 0 && open.at(-1)!.to < to) open.pop();
    const parent = open.at(-1);
    const depth = parent ? parent.depth + 1 : 1;
    if (depth > MAX_BLOCK_DEPTH) return null;
    block.parent = parent?.index ?? null;
    open.push({ index, to, depth });

    setFollowed(block, key, before, indexByKey, candidates, damage, grammar, isSplit, openerAt);
    count += block.elsePast?.length ?? 0;
    if (count > MAX_BLOCKS) return null;
  }
  return found.map(({ block }) => block);
};
