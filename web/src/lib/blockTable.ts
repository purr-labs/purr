// A file's blocks, looked up by line: which one the scope line draws, and which ones pin. The
// answers only change at a block's own lines, so they are worked out once for each such stretch and
// a lookup, made while scrolling and pointing, is a binary search.
import type { BlockKind, CodeBlock } from "@purr/api-types";

export interface BlockTable {
  readonly blocks: readonly CodeBlock[];
  /**
   * The block the scope line shows for `line`, or null: the innermost one opened there, else the
   * outermost one closed there, else the innermost around it.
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
]);

/** A block and the ones pinned around it. */
interface Path {
  index: number;
  opens: number;
  outer: Path | null;
}

/** For each block, the path to pin from inside it. */
const pathsOf = (blocks: readonly CodeBlock[]): (Path | null)[] => {
  const paths: (Path | null)[] = [];
  for (const [index, { kind, start, parent }] of blocks.entries()) {
    const outer = parent === null ? null : paths[parent]!;
    const pins = PINNABLE_KINDS.has(kind) && outer?.opens !== start.line;
    paths.push(pins ? { index, opens: start.line, outer } : outer);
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
  for (const [index, { start, openerEnd, close }] of blocks.entries()) {
    // Parents come first, so this keeps the outermost.
    if (!closing.has(close)) closing.set(close, index);
    edges
      .add(start.line)
      .add(openerEnd.line + 1)
      .add(close)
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
  let next = 0;
  for (const line of lines) {
    for (; next < blocks.length && blocks[next]!.start.line <= line; next++) {
      openers.push(next);
      around.push(next);
      if (PINNABLE_KINDS.has(blocks[next]!.kind)) pinned.push(next);
    }
    scopes.push(
      latest(openers, line, openerEndOf) ??
        closing.get(line) ??
        latest(around, line, closeOf) ??
        null,
    );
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
    pinPathAt: (line) => {
      const path: number[] = [];
      for (let at = pins[stretchOf(line)] ?? null; at; at = at.outer) path.push(at.index);
      return path.toReversed();
    },
  };
};

const tables = new WeakMap<readonly CodeBlock[], BlockTable>();

export const blockTable = (blocks: readonly CodeBlock[]): BlockTable => {
  let table = tables.get(blocks);
  if (!table) {
    table = build(blocks);
    tables.set(blocks, table);
  }
  return table;
};
