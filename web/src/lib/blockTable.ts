// A file's blocks, looked up by line: which one the scope line draws, and which ones pin. The
// answers only change at a block's own lines, so they are worked out once for each such stretch and
// a lookup, made while scrolling and pointing, is a binary search.
import type { BlockKind, CodeBlock } from "@purr/api-types";

export interface BlockTable {
  readonly blocks: readonly CodeBlock[];
  /**
   * The block the scope line shows for `line`, or null: the innermost one opened there, else the
   * outermost one whose closing bracket is there, else the innermost around it. An opener's lines
   * open its block, except those of a block inside it.
   */
  scopeAt(line: number): number | null;
  /** The pinnable blocks containing `line`, outermost first, one for each opening line. */
  pinPathAt(line: number): readonly number[];
}

/** The rest are named well enough by their headers, or would fill the pinned rows with noise. */
export const PINNABLE_KINDS: ReadonlySet<BlockKind> = new Set<BlockKind>([
  "function",
  "method",
  "callback",
  "if",
  "else",
  "loop",
  "try",
  "catch",
  "finally",
  "switch",
  "case",
  "block",
  "entry",
]);

/** A block and the ones pinned around it. */
interface Path {
  index: number;
  opens: number;
  outer: Path | null;
  /** The whole path's blocks, outermost first, once asked for. */
  indexes: readonly number[] | null;
}

const NO_BLOCKS: readonly number[] = [];

/** One array for each path, as scrolling asks for the same few over and over. */
const indexesOf = (path: Path | null): readonly number[] =>
  path ? (path.indexes ??= [...indexesOf(path.outer), path.index]) : NO_BLOCKS;

/** For each block, the path to pin from inside it. */
const pathsOf = (blocks: readonly CodeBlock[]): (Path | null)[] => {
  const paths: (Path | null)[] = [];
  for (const [index, { kind, start, parent }] of blocks.entries()) {
    const outer = parent === null ? null : paths[parent]!;
    const pins = PINNABLE_KINDS.has(kind) && outer?.opens !== start.line;
    paths.push(pins ? { index, opens: start.line, outer, indexes: null } : outer);
  }
  return paths;
};

/** The last of `stack` that has not ended before `line`. Lines must be asked for in order. */
const latest = (
  stack: number[],
  line: number,
  endOf: (index: number) => number,
): number | undefined => {
  while (stack.length > 0 && endOf(stack.at(-1)!) < line) stack.pop();
  return stack.at(-1);
};

const build = (blocks: readonly CodeBlock[]): BlockTable => {
  const paths = pathsOf(blocks);
  const closing = new Map<number, number>();
  const edges = new Set<number>();
  for (const [index, { start, openerEnd, close, marks }] of blocks.entries()) {
    // Without a closing bracket, a block's last line is ordinary code.
    const closer = marks?.[1].line;
    if (closer !== undefined) {
      // Parents come first, so this keeps the outermost.
      if (!closing.has(closer)) closing.set(closer, index);
      edges.add(closer).add(closer + 1);
    }
    edges
      .add(start.line)
      .add(openerEnd.line + 1)
      .add(close + 1);
  }
  const lines = [...edges].toSorted((a, b) => a - b);

  // Blocks come in the order they start, so the latest one on a stack is the innermost, or, where
  // one closes and the next opens on the same line, the one opening.
  const openers: number[] = [];
  const around: number[] = [];
  const pinned: number[] = [];
  const openerEndOf = (index: number) => blocks[index]!.openerEnd.line;
  const closeOf = (index: number) => blocks[index]!.close;
  const scopes: (number | null)[] = [];
  const pins: (Path | null)[] = [];
  /** How far down the blocks inside each block reach, of those started so far. */
  const reach: number[] = [];
  let next = 0;
  for (const line of lines) {
    for (; next < blocks.length && blocks[next]!.start.line <= line; next++) {
      openers.push(next);
      around.push(next);
      const { parent, close } = blocks[next]!;
      if (parent !== null) reach[parent] = Math.max(reach[parent] ?? 0, close);
      if (PINNABLE_KINDS.has(blocks[next]!.kind)) pinned.push(next);
    }
    const opener = latest(openers, line, openerEndOf);
    // A block inside this opener, on a line it doesn't open itself, has the line.
    const opened = opener !== undefined && (reach[opener] ?? 0) < line ? opener : undefined;
    scopes.push(opened ?? closing.get(line) ?? latest(around, line, closeOf) ?? null);
    const pin = latest(pinned, line, closeOf);
    pins.push(pin === undefined ? null : paths[pin]!);
  }

  /** The stretch `line` is in, or -1 before the first. */
  const stretchOf = (line: number): number => {
    let low = 0;
    let high = lines.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lines[middle]! <= line) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  };

  return {
    blocks,
    scopeAt: (line) => scopes[stretchOf(line)] ?? null,
    pinPathAt: (line) => indexesOf(pins[stretchOf(line)] ?? null),
  };
};

const tables = new WeakMap<readonly CodeBlock[], BlockTable>();

/** The blocks' table if `blockTable` has built it: building one takes too long for a pointer event. */
export const builtBlockTable = (blocks: readonly CodeBlock[]): BlockTable | null =>
  tables.get(blocks) ?? null;

export const blockTable = (blocks: readonly CodeBlock[]): BlockTable => {
  let table = tables.get(blocks);
  if (!table) {
    table = build(blocks);
    tables.set(blocks, table);
  }
  return table;
};
