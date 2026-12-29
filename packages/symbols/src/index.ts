/**
 * Symbol outline correspondence and hunk label derivation, shared by server and
 * client.
 */

import type {
  BlobOutline,
  ChangedSymbol,
  ChangedSymbolStatus,
  CodeMove,
  DiffLine,
  LineRun,
  MoveLocation,
  OutlineSymbol,
  Side,
  SymbolPath,
  SymbolPathSegment,
} from "@purr/api-types";

export type OutlineInput = BlobOutline | readonly OutlineSymbol[] | null | undefined;

export interface MatchedSymbolPair {
  oldSymbol: OutlineSymbol;
  newSymbol: OutlineSymbol;
  oldPath: SymbolPath;
  newPath: SymbolPath;
}

export interface UnmatchedSymbol {
  symbol: OutlineSymbol;
  path: SymbolPath;
}

export interface SymbolCorrespondence {
  /** Maps a LEFT OutlineSymbol to its corresponding RIGHT OutlineSymbol. */
  oldToNew: Map<OutlineSymbol, OutlineSymbol>;
  /** Maps a RIGHT OutlineSymbol to its corresponding LEFT OutlineSymbol. */
  newToOld: Map<OutlineSymbol, OutlineSymbol>;
  /** Matched (oldSymbol, newSymbol) pairs in pre-order traversal. */
  matched: MatchedSymbolPair[];
  /** LEFT symbols with no corresponding RIGHT symbol, in pre-order traversal. */
  removed: UnmatchedSymbol[];
  /** RIGHT symbols with no corresponding LEFT symbol, in pre-order traversal. */
  added: UnmatchedSymbol[];
}

/**
 * Formats a `SymbolPathSegment` name for display in hunk headers and menus,
 * wrapping unquoted `test` titles in double quotes (§1.4).
 */
export const formatHunkSymbolName = (seg: Pick<SymbolPathSegment, "kind" | "name">): string =>
  seg.kind === "test" && !seg.name.startsWith('"') ? `"${seg.name}"` : seg.name;

const SYMBOL_KIND_LABELS: Record<SymbolPathSegment["kind"], string> = {
  function: "function",
  method: "method",
  class: "class",
  interface: "interface",
  type: "type",
  enum: "enum",
  enumMember: "enum member",
  constant: "constant",
  field: "field",
  property: "property",
  namespace: "namespace",
  module: "module",
  test: "test",
  heading: "heading",
  key: "key",
  section: "section",
  selector: "selector",
  target: "target",
  stage: "stage",
  element: "element",
};

const SYMBOL_KIND_LABEL_MAP: ReadonlyMap<string, string> = new Map(
  Object.entries(SYMBOL_KIND_LABELS),
);

/**
 * Formats a `SymbolKind` as a human-readable word for display in menus
 * (e.g. `"enumMember"` -> `"enum member"`, falling back to the raw kind).
 */
export const formatSymbolKind = (kind: SymbolPathSegment["kind"] | (string & {})): string =>
  SYMBOL_KIND_LABEL_MAP.get(kind) ?? kind;

const EMPTY_SYMBOLS: readonly OutlineSymbol[] = [];

const symbolsOf = (outline: OutlineInput): readonly OutlineSymbol[] => {
  if (!outline) return EMPTY_SYMBOLS;
  if ("symbols" in outline) return outline.symbols;
  return outline;
};

const toSegment = (sym: OutlineSymbol, side: Side): SymbolPathSegment => ({
  kind: sym.kind,
  name: sym.name,
  side,
  startLine: sym.startLine,
});

const siblingKey = (sym: OutlineSymbol): string => `${sym.kind}\0${sym.name}`;

const correspondenceCache = new WeakMap<
  readonly OutlineSymbol[],
  WeakMap<readonly OutlineSymbol[], SymbolCorrespondence>
>();

/**
 * Matches symbols between `oldOutline` and `newOutline` by equal `kind + name`
 * paths and equal ordinal among identically named siblings (§1.4).
 *
 * A LEFT and RIGHT symbol that correspond are shown once, as RIGHT. Renamed
 * symbols read as removed + added. Memoised per `(oldSymbols, newSymbols)` pair.
 */
export const correspond = (
  oldOutline: OutlineInput,
  newOutline: OutlineInput,
): SymbolCorrespondence => {
  const oldRoot = symbolsOf(oldOutline);
  const newRoot = symbolsOf(newOutline);

  let byNew = correspondenceCache.get(oldRoot);
  const cached = byNew?.get(newRoot);
  if (cached) return cached;

  const oldToNew = new Map<OutlineSymbol, OutlineSymbol>();
  const newToOld = new Map<OutlineSymbol, OutlineSymbol>();
  const matched: MatchedSymbolPair[] = [];
  const removed: UnmatchedSymbol[] = [];
  const added: UnmatchedSymbol[] = [];

  const recordUnmatchedSubtree = (
    sym: OutlineSymbol,
    side: Side,
    parentPath: SymbolPath,
    targetList: UnmatchedSymbol[],
  ): void => {
    const path: SymbolPath = [...parentPath, toSegment(sym, side)];
    targetList.push({ symbol: sym, path });
    for (const child of sym.children) {
      recordUnmatchedSubtree(child, side, path, targetList);
    }
  };

  const walkPair = (
    oldList: readonly OutlineSymbol[],
    newList: readonly OutlineSymbol[],
    oldParentPath: SymbolPath,
    newParentPath: SymbolPath,
  ): void => {
    const newBuckets = new Map<string, OutlineSymbol[]>();
    for (const sym of newList) {
      const k = siblingKey(sym);
      let list = newBuckets.get(k);
      if (!list) {
        list = [];
        newBuckets.set(k, list);
      }
      list.push(sym);
    }

    const oldOrdinals = new Map<string, number>();
    const matchedNewLocal = new Set<OutlineSymbol>();

    for (const oldSym of oldList) {
      const k = siblingKey(oldSym);
      const ord = oldOrdinals.get(k) ?? 0;
      oldOrdinals.set(k, ord + 1);
      const partner = newBuckets.get(k)?.[ord];
      if (partner) {
        matchedNewLocal.add(partner);
        const oldPath: SymbolPath = [...oldParentPath, toSegment(oldSym, "LEFT")];
        const newPath: SymbolPath = [...newParentPath, toSegment(partner, "RIGHT")];
        oldToNew.set(oldSym, partner);
        newToOld.set(partner, oldSym);
        matched.push({ oldSymbol: oldSym, newSymbol: partner, oldPath, newPath });
        walkPair(oldSym.children, partner.children, oldPath, newPath);
      } else {
        recordUnmatchedSubtree(oldSym, "LEFT", oldParentPath, removed);
      }
    }

    for (const newSym of newList) {
      if (!matchedNewLocal.has(newSym)) {
        recordUnmatchedSubtree(newSym, "RIGHT", newParentPath, added);
      }
    }
  };

  walkPair(oldRoot, newRoot, [], []);

  const result: SymbolCorrespondence = {
    oldToNew,
    newToOld,
    matched,
    removed,
    added,
  };

  if (!byNew) {
    byNew = new WeakMap();
    correspondenceCache.set(oldRoot, byNew);
  }
  byNew.set(newRoot, result);
  return result;
};

const addLineToRanges = (ranges: Array<[number, number]>, line: number): boolean => {
  const last = ranges[ranges.length - 1];
  if (!last) {
    ranges.push([line, line]);
    return true;
  }
  if (line === last[1] + 1 || line === last[1]) {
    last[1] = line;
    return true;
  }
  if (line > last[1] + 1) {
    ranges.push([line, line]);
    return true;
  }
  ranges.push([line, line]);
  return false;
};

const normalizeRanges = (
  ranges: Array<[number, number]>,
  monotonic: boolean,
): Array<[number, number]> => {
  if (monotonic || ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const cur = ranges[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur[0] <= prev[1] + 1) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
};

/**
 * Checks in $O(\log R)$ whether `[sym.startLine, sym.endLine]` is wholly
 * covered by one of the merged contiguous intervals in `ranges`.
 */
const isWholeRangeChanged = (sym: OutlineSymbol, ranges: readonly [number, number][]): boolean => {
  if (sym.endLine < sym.startLine || ranges.length === 0) return false;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (r[1] < sym.startLine) {
      lo = mid + 1;
    } else if (r[0] > sym.startLine) {
      hi = mid - 1;
    } else {
      return sym.endLine <= r[1];
    }
  }
  return false;
};

const SINGLE_LINE_MEMBER_KINDS: ReadonlySet<OutlineSymbol["kind"]> = new Set<OutlineSymbol["kind"]>(
  ["field", "enumMember", "constant", "key"],
);

const findContainingAndNext = (
  list: readonly OutlineSymbol[],
  line: number,
): {
  found: OutlineSymbol | undefined;
  sharedLine: boolean;
  gapStart: number;
  gapEnd: number;
} => {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.endLine < line) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const candidate = list[lo];
  if (candidate && candidate.startLine <= line && line <= candidate.endLine) {
    const next = list[lo + 1];
    const prev = lo > 0 ? list[lo - 1] : undefined;
    const sharedLine =
      (next !== undefined && next.startLine <= line && line <= next.endLine) ||
      (prev !== undefined && prev.startLine <= line && line <= prev.endLine);
    return {
      found: candidate,
      sharedLine,
      gapStart: candidate.startLine,
      gapEnd: candidate.endLine,
    };
  }
  const prevEnd = lo > 0 ? list[lo - 1]!.endLine + 1 : 1;
  const nextStart = candidate ? candidate.startLine - 1 : Number.POSITIVE_INFINITY;
  return { found: undefined, sharedLine: false, gapStart: prevEnd, gapEnd: nextStart };
};

/**
 * Finds the enclosing symbol chain for `line` in `symbols` (outermost first),
 * stopping at the first unmatched symbol whose entire line range is changed in
 * this hunk, or at the parent when `line` is shared by multiple sibling symbols
 * at the same depth or belongs to a single-line member sitting on its parent's
 * header line, and returns `[spanStart, spanEnd]` over which every line shares
 * this exact chain.
 */
const enclosingChainAtLine = (
  symbols: readonly OutlineSymbol[],
  line: number,
  changedRanges: readonly [number, number][],
  matchedSet: { has(sym: OutlineSymbol): boolean },
): { chain: OutlineSymbol[]; spanStart: number; spanEnd: number } => {
  const chain: OutlineSymbol[] = [];
  let current = symbols;
  let spanStart = 1;
  let spanEnd = Number.POSITIVE_INFINITY;

  while (current.length > 0) {
    const { found, sharedLine, gapStart, gapEnd } = findContainingAndNext(current, line);
    if (!found) {
      if (gapStart > spanStart) spanStart = gapStart;
      if (gapEnd < spanEnd) spanEnd = gapEnd;
      break;
    }
    const parent = chain[chain.length - 1];
    if (
      sharedLine ||
      (parent !== undefined &&
        found.startLine === found.endLine &&
        SINGLE_LINE_MEMBER_KINDS.has(found.kind) &&
        line <= parent.headerEndLine)
    ) {
      spanStart = line;
      spanEnd = line;
      break;
    }
    chain.push(found);
    if (found.startLine > spanStart) spanStart = found.startLine;
    if (found.endLine < spanEnd) spanEnd = found.endLine;
    if (!matchedSet.has(found) && isWholeRangeChanged(found, changedRanges)) {
      break;
    }
    current = found.children;
  }

  return { chain, spanStart, spanEnd };
};

const sameSegment = (a: SymbolPathSegment, b: SymbolPathSegment): boolean =>
  a.side === b.side && a.startLine === b.startLine && a.kind === b.kind && a.name === b.name;

const isStrictPrefix = (prefix: SymbolPath, full: SymbolPath): boolean => {
  if (prefix.length >= full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (!sameSegment(prefix[i]!, full[i]!)) return false;
  }
  return true;
};

const segmentKey = (seg: SymbolPathSegment): string =>
  `${seg.side}:${seg.startLine}:${seg.kind}:${seg.name}`;

const pathKey = (path: SymbolPath): string => path.map(segmentKey).join("\0");

export type HunkRowInput = Pick<DiffLine, "type" | "oldNumber" | "newNumber">;

const EMPTY_SYMBOL_SET: ReadonlySet<OutlineSymbol> = new Set();

const hunkLabelCache = new WeakMap<
  readonly OutlineSymbol[],
  WeakMap<readonly OutlineSymbol[], WeakMap<readonly HunkRowInput[], SymbolPath[]>>
>();

/**
 * Computes the innermost symbols containing a hunk's changed rows (added rows
 * against RIGHT, removed rows against LEFT), outermost first (§1.4).
 *
 * When a LEFT symbol corresponds to a RIGHT symbol (`correspond`), it is
 * emitted as RIGHT. Container paths that are strict prefixes of another path in
 * the same hunk (e.g. a blank line inside a class between two modified methods)
 * are subsumed by their member paths. Rows outside any symbol add nothing.
 * Memoised per `(oldSymbols, newSymbols, rows)` tuple.
 */
export const hunkLabel = (
  oldOutline: OutlineInput,
  newOutline: OutlineInput,
  rows: readonly HunkRowInput[],
): SymbolPath[] => {
  const oldSyms = symbolsOf(oldOutline);
  const newSyms = symbolsOf(newOutline);
  if (oldSyms.length === 0 && newSyms.length === 0) return [];
  if (rows.length === 0) return [];

  let byNew = hunkLabelCache.get(oldSyms);
  let byRows = byNew?.get(newSyms);
  const cached = byRows?.get(rows);
  if (cached) return cached;

  const remember = (result: SymbolPath[]): SymbolPath[] => {
    if (!byNew) {
      byNew = new WeakMap();
      hunkLabelCache.set(oldSyms, byNew);
    }
    if (!byRows) {
      byRows = new WeakMap();
      byNew.set(newSyms, byRows);
    }
    byRows.set(rows, result);
    return result;
  };

  const rawRemovedRanges: Array<[number, number]> = [];
  const rawAddedRanges: Array<[number, number]> = [];
  let removedMonotonic = true;
  let addedMonotonic = true;

  for (const row of rows) {
    if (row.type === "del" && row.oldNumber !== null) {
      if (!addLineToRanges(rawRemovedRanges, row.oldNumber)) removedMonotonic = false;
    } else if (row.type === "add" && row.newNumber !== null) {
      if (!addLineToRanges(rawAddedRanges, row.newNumber)) addedMonotonic = false;
    }
  }
  if (rawRemovedRanges.length === 0 && rawAddedRanges.length === 0) return remember([]);

  const removedRanges = normalizeRanges(rawRemovedRanges, removedMonotonic);
  const addedRanges = normalizeRanges(rawAddedRanges, addedMonotonic);

  const corr = oldSyms.length > 0 && newSyms.length > 0 ? correspond(oldSyms, newSyms) : null;
  const matchedOld = corr ? corr.oldToNew : EMPTY_SYMBOL_SET;
  const matchedNew = corr ? corr.newToOld : EMPTY_SYMBOL_SET;

  const seenKeys = new Set<string>();
  const rawPaths: SymbolPath[] = [];
  const rawKeys: string[] = [];

  let delSpanStart = 0;
  let delSpanEnd = -1;
  let addSpanStart = 0;
  let addSpanEnd = -1;

  for (const row of rows) {
    if (row.type === "del" && row.oldNumber !== null) {
      const line = row.oldNumber;
      if (line >= delSpanStart && line <= delSpanEnd) continue;
      const { chain, spanStart, spanEnd } = enclosingChainAtLine(
        oldSyms,
        line,
        removedRanges,
        matchedOld,
      );
      delSpanStart = spanStart;
      delSpanEnd = spanEnd;
      if (chain.length === 0) continue;
      const path: SymbolPath = chain.map((oldSym) => {
        const partner = corr?.oldToNew.get(oldSym);
        return partner ? toSegment(partner, "RIGHT") : toSegment(oldSym, "LEFT");
      });
      const k = pathKey(path);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        rawPaths.push(path);
        rawKeys.push(k);
      }
    } else if (row.type === "add" && row.newNumber !== null) {
      const line = row.newNumber;
      if (line >= addSpanStart && line <= addSpanEnd) continue;
      const { chain, spanStart, spanEnd } = enclosingChainAtLine(
        newSyms,
        line,
        addedRanges,
        matchedNew,
      );
      addSpanStart = spanStart;
      addSpanEnd = spanEnd;
      if (chain.length === 0) continue;
      const path: SymbolPath = chain.map((newSym) => toSegment(newSym, "RIGHT"));
      const k = pathKey(path);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        rawPaths.push(path);
        rawKeys.push(k);
      }
    }
  }

  if (rawPaths.length <= 1) return remember(rawPaths);

  const strictPrefixKeys = new Set<string>();
  for (const path of rawPaths) {
    if (path.length <= 1) continue;
    let prefix = segmentKey(path[0]!);
    strictPrefixKeys.add(prefix);
    for (let i = 1; i < path.length - 1; i++) {
      prefix = `${prefix}\0${segmentKey(path[i]!)}`;
      strictPrefixKeys.add(prefix);
    }
  }

  if (strictPrefixKeys.size === 0) return remember(rawPaths);
  return remember(rawPaths.filter((_, idx) => !strictPrefixKeys.has(rawKeys[idx]!)));
};

export const MAX_HUNK_LABEL_LEAVES = 3;

export interface HunkLabelRenderSegments {
  /** Shared ancestor segments (`ReviewScheduler › …`), outermost first. */
  ancestors: SymbolPathSegment[];
  /** Leaf symbol segments merged into the final segment (capped at `MAX_HUNK_LABEL_LEAVES`). */
  leaves: SymbolPathSegment[];
  /** Number of additional leaves beyond `MAX_HUNK_LABEL_LEAVES` (`+k more`). */
  hiddenCount: number;
}

const deriveAncestorsAndLeaves = (
  paths: readonly SymbolPath[],
): { ancestors: SymbolPathSegment[]; allLeaves: SymbolPathSegment[] } => {
  if (paths.length === 0) return { ancestors: [], allLeaves: [] };
  const first = paths[0]!;
  if (paths.length === 1) {
    if (first.length === 0) return { ancestors: [], allLeaves: [] };
    return {
      ancestors: first.slice(0, -1),
      allLeaves: [first[first.length - 1]!],
    };
  }

  const maxPrefix = Math.min(...paths.map((p) => Math.max(0, p.length - 1)));
  let commonLen = 0;
  while (commonLen < maxPrefix) {
    const candidate = first[commonLen]!;
    if (paths.every((p) => sameSegment(p[commonLen]!, candidate))) {
      commonLen++;
    } else {
      break;
    }
  }

  const ancestors = first.slice(0, commonLen);
  const allLeaves: SymbolPathSegment[] = [];
  const seenLeaf = new Set<string>();
  for (const p of paths) {
    const tail = p.slice(commonLen);
    if (tail.length === 0) continue;
    const rawLeaf = tail[tail.length - 1]!;
    const hasTestInTail = tail.some((seg) => seg.kind === "test");
    const leaf: SymbolPathSegment =
      tail.length === 1
        ? rawLeaf
        : {
            ...rawLeaf,
            name: hasTestInTail
              ? tail.map((seg) => (seg.kind === "test" ? `"${seg.name}"` : seg.name)).join(" › ")
              : tail.map((seg) => seg.name).join("."),
          };
    const k = `${leaf.side}:${leaf.startLine}:${leaf.kind}:${leaf.name}`;
    if (!seenLeaf.has(k)) {
      seenLeaf.add(k);
      allLeaves.push(leaf);
    }
  }
  return { ancestors, allLeaves };
};

/**
 * Folds the `SymbolPath[]` returned by `hunkLabel` into shared outer ancestor
 * segments and a merged final segment of leaves (`ReviewScheduler › pump, nextRunnable`),
 * qualifying non-sibling leaves by their diverging container (`A.m1, B.m2`)
 * and capping visible leaves at `MAX_HUNK_LABEL_LEAVES`.
 */
export const hunkLabelSegments = (paths: readonly SymbolPath[]): HunkLabelRenderSegments => {
  const { ancestors, allLeaves } = deriveAncestorsAndLeaves(paths);
  return {
    ancestors,
    leaves: allLeaves.slice(0, MAX_HUNK_LABEL_LEAVES),
    hiddenCount: Math.max(0, allLeaves.length - MAX_HUNK_LABEL_LEAVES),
  };
};

export interface ChangedSymbolsOptions {
  /** Current move index for the scope, if ready. */
  moves?: readonly CodeMove[] | null;
  /** Old-side repo-relative path of the file (for matching `CodeMove.source.path`). */
  oldPath?: string | null;
  /** New-side repo-relative path of the file (for matching `CodeMove.target.path`). */
  newPath?: string | null;
  /** Change blocks in this file classified as formatting-only (§2, §6). */
  formattingOnlyRuns?: readonly LineRun[] | null;
}

const isRangeCoveredByRuns = (
  start: number,
  end: number,
  runs: readonly LineRun[],
  side: "old" | "new",
): boolean => {
  let cursor = start;
  while (cursor <= end) {
    let advanced = false;
    for (const run of runs) {
      const rStart = side === "old" ? run.oldStart : run.newStart;
      const rEnd = side === "old" ? run.oldEnd : run.newEnd;
      if (rEnd >= rStart && rStart <= cursor && cursor <= rEnd) {
        cursor = rEnd + 1;
        advanced = true;
        break;
      }
    }
    if (!advanced) return false;
  }
  return true;
};

const lowerBound = (sorted: readonly number[], target: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const rangesWithin = (
  sortedLines: readonly number[],
  startLine: number,
  endLine: number,
): { ranges: Array<[number, number]>; count: number } => {
  if (endLine < startLine || sortedLines.length === 0) {
    return { ranges: [], count: 0 };
  }
  const startIdx = lowerBound(sortedLines, startLine);
  const ranges: Array<[number, number]> = [];
  let count = 0;
  for (let i = startIdx; i < sortedLines.length; i++) {
    const line = sortedLines[i]!;
    if (line > endLine) break;
    count++;
    const last = ranges[ranges.length - 1];
    if (last && last[1] + 1 === line) {
      last[1] = line;
    } else {
      ranges.push([line, line]);
    }
  }
  return { ranges, count };
};

type WalkEntry =
  | {
      kind: "matched";
      oldSymbol: OutlineSymbol;
      newSymbol: OutlineSymbol;
      path: SymbolPath;
    }
  | {
      kind: "removed";
      oldSymbol: OutlineSymbol;
      path: SymbolPath;
    }
  | {
      kind: "added";
      newSymbol: OutlineSymbol;
      path: SymbolPath;
    };

/**
 * Walks `(oldSyms, newSyms)` in pre-order document traversal, merging matched
 * pairs with unmatched LEFT (removed) and RIGHT (added) subtrees in source order.
 */
const walkOutlineCorrespondence = (
  oldSyms: readonly OutlineSymbol[],
  newSyms: readonly OutlineSymbol[],
  corr: SymbolCorrespondence,
  visit: (entry: WalkEntry) => void,
): void => {
  const visitRemovedSubtree = (oldSym: OutlineSymbol, parentPath: SymbolPath): void => {
    const path: SymbolPath = [...parentPath, toSegment(oldSym, "LEFT")];
    visit({ kind: "removed", oldSymbol: oldSym, path });
    for (const child of oldSym.children) {
      visitRemovedSubtree(child, path);
    }
  };

  const visitAddedSubtree = (newSym: OutlineSymbol, parentPath: SymbolPath): void => {
    const path: SymbolPath = [...parentPath, toSegment(newSym, "RIGHT")];
    visit({ kind: "added", newSymbol: newSym, path });
    for (const child of newSym.children) {
      visitAddedSubtree(child, path);
    }
  };

  const walkLevel = (
    oldList: readonly OutlineSymbol[],
    newList: readonly OutlineSymbol[],
    parentPath: SymbolPath,
  ): void => {
    let oldIdx = 0;
    const visitedOld = new Set<OutlineSymbol>();

    for (const newSym of newList) {
      const oldPartner = corr.newToOld.get(newSym);
      if (oldPartner) {
        while (oldIdx < oldList.length && oldList[oldIdx] !== oldPartner) {
          const cand = oldList[oldIdx++]!;
          if (!corr.oldToNew.has(cand) && !visitedOld.has(cand)) {
            visitedOld.add(cand);
            visitRemovedSubtree(cand, parentPath);
          }
        }
        if (oldIdx < oldList.length && oldList[oldIdx] === oldPartner) {
          visitedOld.add(oldPartner);
          oldIdx++;
        }
        const path: SymbolPath = [...parentPath, toSegment(newSym, "RIGHT")];
        visit({ kind: "matched", oldSymbol: oldPartner, newSymbol: newSym, path });
        walkLevel(oldPartner.children, newSym.children, path);
      } else {
        while (
          oldIdx < oldList.length &&
          !corr.oldToNew.has(oldList[oldIdx]!) &&
          oldList[oldIdx]!.startLine <= newSym.startLine
        ) {
          const cand = oldList[oldIdx++]!;
          if (!visitedOld.has(cand)) {
            visitedOld.add(cand);
            visitRemovedSubtree(cand, parentPath);
          }
        }
        visitAddedSubtree(newSym, parentPath);
      }
    }

    while (oldIdx < oldList.length) {
      const cand = oldList[oldIdx++]!;
      if (!corr.oldToNew.has(cand) && !visitedOld.has(cand)) {
        visitedOld.add(cand);
        visitRemovedSubtree(cand, parentPath);
      }
    }
  };

  walkLevel(oldSyms, newSyms, []);
};

const coversWholeLineRange = (loc: MoveLocation, firstLine: number, lastLine: number): boolean => {
  const effectiveStart = loc.startLine + (loc.startColumn !== undefined ? 1 : 0);
  const effectiveEnd = loc.endLine - (loc.endColumn !== undefined ? 1 : 0);
  return effectiveStart <= firstLine && lastLine <= effectiveEnd;
};

/**
 * Computes `ChangedSymbol[]` for a file from its old and new outlines, diff
 * rows, and optional move index.
 *
 * Sets status `added | removed | modified`, plus `movedAway | movedHere` when
 * one `CodeMove` from the current move index covers every changed line of the
 * symbol.
 */
export const changedSymbols = (
  oldOutline: OutlineInput,
  newOutline: OutlineInput,
  rows: readonly HunkRowInput[],
  options?: ChangedSymbolsOptions,
): ChangedSymbol[] => {
  const oldSyms = symbolsOf(oldOutline);
  const newSyms = symbolsOf(newOutline);
  if (oldSyms.length === 0 && newSyms.length === 0) return [];
  if (rows.length === 0) return [];

  const bothPathsExist =
    options?.oldPath !== undefined &&
    options.oldPath !== null &&
    options?.newPath !== undefined &&
    options.newPath !== null;
  const oldExists = bothPathsExist || rows.some((r) => r.oldNumber !== null);
  const newExists = bothPathsExist || rows.some((r) => r.newNumber !== null);
  if ((oldOutline == null && oldExists) || (newOutline == null && newExists)) {
    return [];
  }

  const delSet = new Set<number>();
  const addSet = new Set<number>();
  for (const row of rows) {
    if (row.type === "del" && row.oldNumber !== null) {
      delSet.add(row.oldNumber);
    } else if (row.type === "add" && row.newNumber !== null) {
      addSet.add(row.newNumber);
    }
  }
  if (delSet.size === 0 && addSet.size === 0) return [];

  const delLines = Array.from(delSet).toSorted((a, b) => a - b);
  const addLines = Array.from(addSet).toSorted((a, b) => a - b);
  const moves = options?.moves ?? undefined;
  const oldPath = options?.oldPath ?? undefined;
  const newPath = options?.newPath ?? undefined;
  const formattingOnlyRuns = options?.formattingOnlyRuns ?? undefined;

  const corr = correspond(oldSyms, newSyms);
  const out: ChangedSymbol[] = [];

  walkOutlineCorrespondence(oldSyms, newSyms, corr, (entry) => {
    const oldRange =
      entry.kind === "matched" || entry.kind === "removed"
        ? rangesWithin(delLines, entry.oldSymbol.startLine, entry.oldSymbol.endLine)
        : { ranges: [], count: 0 };
    const newRange =
      entry.kind === "matched" || entry.kind === "added"
        ? rangesWithin(addLines, entry.newSymbol.startLine, entry.newSymbol.endLine)
        : { ranges: [], count: 0 };

    const deletions = oldRange.count;
    const additions = newRange.count;
    if (additions === 0 && deletions === 0) return;

    const changedOld = oldRange.ranges;
    const changedNew = newRange.ranges;

    let status: ChangedSymbolStatus =
      entry.kind === "matched" ? "modified" : entry.kind === "added" ? "added" : "removed";
    let movedTo: { path: string; line: number } | undefined;
    let movedFrom: { path: string; line: number } | undefined;

    if (
      status === "modified" &&
      formattingOnlyRuns &&
      formattingOnlyRuns.length > 0 &&
      changedOld.every(([s, e]) => isRangeCoveredByRuns(s, e, formattingOnlyRuns, "old")) &&
      changedNew.every(([s, e]) => isRangeCoveredByRuns(s, e, formattingOnlyRuns, "new"))
    ) {
      status = "formattingOnly";
    } else if (
      status === "removed" &&
      changedOld.length > 0 &&
      changedNew.length === 0 &&
      moves &&
      moves.length > 0
    ) {
      const firstOld = changedOld[0]![0];
      const lastOld = changedOld[changedOld.length - 1]![1];
      const coveringMove = moves.find(
        (m) =>
          (oldPath === undefined || m.source.path === oldPath) &&
          coversWholeLineRange(m.source, firstOld, lastOld),
      );
      if (coveringMove) {
        status = "movedAway";
        const targetLine = Math.min(
          coveringMove.target.endLine,
          coveringMove.target.startLine + (firstOld - coveringMove.source.startLine),
        );
        movedTo = { path: coveringMove.target.path, line: targetLine };
      }
    } else if (
      status === "added" &&
      changedNew.length > 0 &&
      changedOld.length === 0 &&
      moves &&
      moves.length > 0
    ) {
      const firstNew = changedNew[0]![0];
      const lastNew = changedNew[changedNew.length - 1]![1];
      const coveringMove = moves.find(
        (m) =>
          (newPath === undefined || m.target.path === newPath) &&
          coversWholeLineRange(m.target, firstNew, lastNew),
      );
      if (coveringMove) {
        status = "movedHere";
        const sourceLine = Math.min(
          coveringMove.source.endLine,
          coveringMove.source.startLine + (firstNew - coveringMove.target.startLine),
        );
        movedFrom = { path: coveringMove.source.path, line: sourceLine };
      }
    }

    out.push({
      path: entry.path,
      status,
      ...(movedTo ? { movedTo } : {}),
      ...(movedFrom ? { movedFrom } : {}),
      additions,
      deletions,
      changedOld,
      changedNew,
    });
  });

  return out;
};

/**
 * Counts changed leaf symbols in `changed` (excluding container entries that
 * have a changed descendant in `changed`, which are listed for nesting).
 */
export const changedLeafCount = (changed: readonly Pick<ChangedSymbol, "path">[]): number =>
  changed.filter(
    (item, idx) =>
      !changed.some((other, otherIdx) => idx !== otherIdx && isStrictPrefix(item.path, other.path)),
  ).length;

/**
 * Returns the `SymbolPath`s of symbols in `(oldOutline, newOutline)` that are
 * not in `changed`, in pre-order correspondence traversal (§2).
 */
export const unchangedSymbols = (
  oldOutline: OutlineInput,
  newOutline: OutlineInput,
  changed: readonly Pick<ChangedSymbol, "path">[],
): SymbolPath[] => {
  const oldSyms = symbolsOf(oldOutline);
  const newSyms = symbolsOf(newOutline);
  if (oldSyms.length === 0 && newSyms.length === 0) return [];

  const changedKeys = new Set(changed.map((c) => pathKey(c.path)));
  const corr = correspond(oldSyms, newSyms);
  const unchanged: SymbolPath[] = [];

  walkOutlineCorrespondence(oldSyms, newSyms, corr, (entry) => {
    if (!changedKeys.has(pathKey(entry.path))) {
      unchanged.push(entry.path);
    }
  });

  return unchanged;
};

/**
 * Returns the first changed line (`{ side, line }`) of a `ChangedSymbol`, or
 * null if the symbol has no changed line ranges (§2).
 *
 * For a matched symbol with both `changedOld` and `changedNew`, compares offsets
 * from each side's `startLine` via `correspond(oldOutline, newOutline)`.
 */
export const firstChangedLine = (
  symbol: Pick<ChangedSymbol, "changedOld" | "changedNew"> & Partial<Pick<ChangedSymbol, "path">>,
  oldOutline?: OutlineInput,
  newOutline?: OutlineInput,
): { side: Side; line: number } | null => {
  const hasOld = symbol.changedOld.length > 0;
  const hasNew = symbol.changedNew.length > 0;
  if (!hasOld && !hasNew) return null;
  if (!hasNew) return { side: "LEFT", line: symbol.changedOld[0]![0] };
  if (!hasOld) return { side: "RIGHT", line: symbol.changedNew[0]![0] };

  const firstDel = symbol.changedOld[0]![0];
  const firstAdd = symbol.changedNew[0]![0];
  if (symbol.path && symbol.path.length > 0 && oldOutline && newOutline) {
    const corr = correspond(oldOutline, newOutline);
    const key = pathKey(symbol.path);
    const pair = corr.matched.find((m) => pathKey(m.newPath) === key);
    if (pair) {
      return firstDel - pair.oldSymbol.startLine < firstAdd - pair.newSymbol.startLine
        ? { side: "LEFT", line: firstDel }
        : { side: "RIGHT", line: firstAdd };
    }
  }
  return { side: "RIGHT", line: firstAdd };
};

/** Returns the stable `OutlineSymbol.id` key for a `SymbolPathSegment`. */
export const symbolSegmentId = (
  seg: Pick<SymbolPathSegment, "startLine" | "kind" | "name">,
): string => `${seg.startLine}:${seg.kind}:${seg.name}`;

interface OutlineLookupIndex {
  byId: Map<string, OutlineSymbol>;
  byLineAndKind: Map<string, OutlineSymbol[]>;
}

const outlineIndexCache = new WeakMap<readonly OutlineSymbol[], OutlineLookupIndex>();

const getOutlineIndex = (symbols: readonly OutlineSymbol[]): OutlineLookupIndex => {
  const cached = outlineIndexCache.get(symbols);
  if (cached) return cached;
  const byId = new Map<string, OutlineSymbol>();
  const byLineAndKind = new Map<string, OutlineSymbol[]>();
  const stack: OutlineSymbol[] = [...symbols];
  while (stack.length > 0) {
    const sym = stack.pop()!;
    byId.set(sym.id, sym);
    const lk = `${sym.startLine}:${sym.kind}`;
    let list = byLineAndKind.get(lk);
    if (!list) {
      list = [];
      byLineAndKind.set(lk, list);
    }
    list.push(sym);
    for (let i = sym.children.length - 1; i >= 0; i--) {
      stack.push(sym.children[i]!);
    }
  }
  const index = { byId, byLineAndKind };
  outlineIndexCache.set(symbols, index);
  return index;
};

/**
 * Finds an `OutlineSymbol` in `outline` by its `id` (`${startLine}:${kind}:${name}`)
 * or by a matching `{ startLine, kind, name }` segment (including container-qualified
 * leaf names such as `"A.m1"`). Memoised per outline symbol array.
 */
export const findOutlineSymbol = (
  outline: OutlineInput,
  target: string | Pick<SymbolPathSegment, "startLine" | "kind" | "name">,
): OutlineSymbol | null => {
  const root = symbolsOf(outline);
  if (root.length === 0) return null;
  const index = getOutlineIndex(root);
  const id = typeof target === "string" ? target : symbolSegmentId(target);
  const exact = index.byId.get(id);
  if (exact) return exact;

  // Handle container-qualified leaf segment names (`A.m1` -> `m1` at startLine/kind)
  const firstColon = id.indexOf(":");
  const secondColon = firstColon !== -1 ? id.indexOf(":", firstColon + 1) : -1;
  if (secondColon === -1) return null;
  const lk = id.slice(0, secondColon);
  const name = id.slice(secondColon + 1);
  const candidates = index.byLineAndKind.get(lk);
  if (!candidates || candidates.length === 0) return null;
  return (
    candidates.find((c) => c.name === name || name.endsWith(`.${c.name}`)) ?? candidates[0] ?? null
  );
};

/**
 * Returns the overflow leaf segments beyond `MAX_HUNK_LABEL_LEAVES` for a hunk's
 * `SymbolPath[]` (the symbols behind `+k more`).
 */
export const hunkHiddenLeaves = (paths: readonly SymbolPath[]): SymbolPathSegment[] => {
  if (paths.length <= MAX_HUNK_LABEL_LEAVES) return [];
  return deriveAncestorsAndLeaves(paths).allLeaves.slice(MAX_HUNK_LABEL_LEAVES);
};

export interface IdentifierSpan {
  name: string;
  /** 0-based UTF-16 start index (inclusive). */
  start: number;
  /** 0-based UTF-16 end index (exclusive). */
  end: number;
}

const IDENTIFIER_CHAR_RE = /[\p{L}\p{N}_$]/u;
const DIGIT_START_RE = /^[0-9]/;

const codePointBefore = (text: string, index: number): { cp: string; step: number } | null => {
  if (index <= 0 || index > text.length) return null;
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return { cp: text.slice(index - 2, index), step: 2 };
    }
  }
  return { cp: text[index - 1]!, step: 1 };
};

const codePointAt = (text: string, index: number): { cp: string; step: number } | null => {
  if (index < 0 || index >= text.length) return null;
  const high = text.charCodeAt(index);
  if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) {
      return { cp: text.slice(index, index + 2), step: 2 };
    }
  }
  return { cp: text[index]!, step: 1 };
};

const isPrivateHashAt = (lineText: string, hashIndex: number): boolean => {
  if (hashIndex < 0 || hashIndex >= lineText.length || lineText[hashIndex] !== "#") {
    return false;
  }
  if (hashIndex > 0) {
    if (lineText[hashIndex - 1] === "#") return false;
    const before = codePointBefore(lineText, hashIndex);
    if (before && IDENTIFIER_CHAR_RE.test(before.cp)) return false;
  }
  const after = codePointAt(lineText, hashIndex + 1);
  if (!after || !IDENTIFIER_CHAR_RE.test(after.cp) || DIGIT_START_RE.test(after.cp)) {
    return false;
  }
  return true;
};

const isLeadingAtAt = (lineText: string, atIndex: number): { prefixLen: number } | null => {
  if (atIndex < 0 || atIndex >= lineText.length || lineText[atIndex] !== "@") {
    return null;
  }
  let firstAt = atIndex;
  if (firstAt > 0 && lineText[firstAt - 1] === "@") {
    firstAt -= 1;
  }
  if (firstAt > 0) {
    if (lineText[firstAt - 1] === "@") return null;
    const before = codePointBefore(lineText, firstAt);
    if (before && IDENTIFIER_CHAR_RE.test(before.cp)) return null;
  }
  const prefixLen = lineText[firstAt + 1] === "@" ? 2 : 1;
  const after = codePointAt(lineText, firstAt + prefixLen);
  if (!after || !IDENTIFIER_CHAR_RE.test(after.cp) || DIGIT_START_RE.test(after.cp)) {
    return null;
  }
  return { prefixLen: firstAt + prefixLen - atIndex };
};

const isRubySuffixAt = (lineText: string, suffixIndex: number): boolean => {
  if (suffixIndex <= 0 || suffixIndex >= lineText.length) return false;
  const ch = lineText[suffixIndex];
  if (ch !== "?" && ch !== "!") return false;
  const before = codePointBefore(lineText, suffixIndex);
  if (!before || !IDENTIFIER_CHAR_RE.test(before.cp) || DIGIT_START_RE.test(before.cp)) {
    return false;
  }
  const next = lineText[suffixIndex + 1];
  if (next === "." || next === ":" || next === "=" || next === "?" || next === "!") {
    return false;
  }
  const after = codePointAt(lineText, suffixIndex + 1);
  if (after && IDENTIFIER_CHAR_RE.test(after.cp)) {
    return false;
  }
  return true;
};

/** Where the identifier characters from `from` on stop: `from` itself when it is none. */
const identifierCharsEnd = (lineText: string, from: number): number => {
  let end = from;
  while (end < lineText.length) {
    const next = codePointAt(lineText, end);
    if (!next || !IDENTIFIER_CHAR_RE.test(next.cp)) break;
    end += next.step;
  }
  return end;
};

/**
 * Identifies the identifier token covering `column` (0-based UTF-16 code unit
 * index) in `lineText` for client-side UI hit-testing (§3.9): supports JS/TS
 * `#name` private property identifiers, `$` identifiers, `@ivar` / `@@cvar`
 * prefixes, and Ruby `?` / `!` method suffixes.
 * Returns `null` when `column` is out of bounds, sits on non-identifier text,
 * or lands on a numeric literal (starts with an ASCII digit).
 */
export const identifierAt = (lineText: string, column: number): IdentifierSpan | null => {
  if (!Number.isInteger(column) || column < 0 || column >= lineText.length) return null;
  let pos = column;
  if (lineText[pos] === "#" && isPrivateHashAt(lineText, pos)) {
    pos += 1;
  } else if (lineText[pos] === "@") {
    const atPrefix = isLeadingAtAt(lineText, pos);
    if (atPrefix) {
      pos += atPrefix.prefixLen;
    }
  } else if ((lineText[pos] === "?" || lineText[pos] === "!") && isRubySuffixAt(lineText, pos)) {
    pos -= 1;
  }
  const unit = lineText.charCodeAt(pos);
  if (unit >= 0xdc00 && unit <= 0xdfff && pos > 0) {
    const prev = lineText.charCodeAt(pos - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) pos -= 1;
  }
  const at = codePointAt(lineText, pos);
  if (!at || !IDENTIFIER_CHAR_RE.test(at.cp)) return null;

  let start = pos;
  while (start > 0) {
    const prev = codePointBefore(lineText, start);
    if (!prev || !IDENTIFIER_CHAR_RE.test(prev.cp)) break;
    start -= prev.step;
  }

  let end = identifierCharsEnd(lineText, pos);
  const rawName = lineText.slice(start, end);
  if (rawName.length === 0 || DIGIT_START_RE.test(rawName)) return null;
  if (start > 0 && isPrivateHashAt(lineText, start - 1)) {
    start -= 1;
  } else if (start > 0 && lineText[start - 1] === "@" && isLeadingAtAt(lineText, start - 1)) {
    start -= 1;
    if (start > 0 && lineText[start - 1] === "@" && isLeadingAtAt(lineText, start - 1)) {
      start -= 1;
    }
  }
  if (end < lineText.length && isRubySuffixAt(lineText, end)) {
    end += 1;
  }
  const name = lineText.slice(start, end);
  return { name, start, end };
};

/** Every token `identifierAt` finds in `lineText`, in order, reading the line once. */
export const identifiersIn = function* (lineText: string): Generator<IdentifierSpan> {
  let column = 0;
  while (column < lineText.length) {
    const ident = identifierAt(lineText, column);
    if (ident) yield ident;
    // A number is passed whole: asked at each digit, it would be read as many times.
    column = Math.max(ident?.end ?? identifierCharsEnd(lineText, column), column + 1);
  }
};

/** Escapes `text` for inclusion inside a `/regex/` literal. */
export const escapeRegexLiteral = (text: string): string =>
  text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

const ASCII_WORD_CHAR_RE = /^[A-Za-z0-9_]$/;
const LOOKBEHIND_ASCII_IDENT = "(?<![\\w$])";
const LOOKAHEAD_ASCII_IDENT = "(?![\\w$])";
const LOOKBEHIND_UNICODE_IDENT = "(?<![\\w$\\u0080-\\uffff])";
const LOOKAHEAD_UNICODE_IDENT = "(?![\\w$\\u0080-\\uffff])";

/**
 * Whole-word regex query (`/\bname\b/`) for "Find uses" (§4).
 * Uses `\b` on edges that are ASCII word characters (`[A-Za-z0-9_]`), compact
 * `(?<![\w$])` / `(?![\w$])` lookarounds on `$` edges, and `\u0080-\uffff`
 * lookarounds on non-ASCII edges (since `@purr/search-query` compiles regexes
 * without the `u` flag and `\b` only recognizes ASCII `\w`).
 */
export const findUsesQuery = (name: string): string => {
  if (name.length === 0) return "//";
  const first = name[0]!;
  const last = name[name.length - 1]!;
  const left = ASCII_WORD_CHAR_RE.test(first)
    ? "\\b"
    : first.charCodeAt(0) < 0x80
      ? LOOKBEHIND_ASCII_IDENT
      : LOOKBEHIND_UNICODE_IDENT;
  const right = ASCII_WORD_CHAR_RE.test(last)
    ? "\\b"
    : last.charCodeAt(0) < 0x80
      ? LOOKAHEAD_ASCII_IDENT
      : LOOKAHEAD_UNICODE_IDENT;
  return `/${left}${escapeRegexLiteral(name)}${right}/`;
};

export interface DiffHunkInput {
  oldStart: number;
  newStart: number;
  lines: readonly HunkRowInput[];
}

/**
 * Extracts every change block (contiguous run of `del` and `add` rows) across
 * `hunks` as a 1-based inclusive `LineRun` (`end = start - 1` on a 0-length side).
 */
export const extractChangeBlocks = (hunks: readonly DiffHunkInput[]): LineRun[] => {
  const runs: LineRun[] = [];
  for (const hunk of hunks) {
    let lastOld = Math.max(0, hunk.oldStart - 1);
    let lastNew = Math.max(0, hunk.newStart - 1);
    let oldStart: number | null = null;
    let oldEnd: number | null = null;
    let newStart: number | null = null;
    let newEnd: number | null = null;
    let inBlock = false;

    const flush = (): void => {
      if (!inBlock) return;
      const os = oldStart ?? lastOld + 1;
      const oe = oldEnd ?? lastOld;
      const ns = newStart ?? lastNew + 1;
      const ne = newEnd ?? lastNew;
      runs.push({ oldStart: os, oldEnd: oe, newStart: ns, newEnd: ne });
      oldStart = null;
      oldEnd = null;
      newStart = null;
      newEnd = null;
      inBlock = false;
    };

    for (const row of hunk.lines) {
      if (row.type === "del") {
        inBlock = true;
        if (row.oldNumber !== null) {
          if (oldStart === null) oldStart = row.oldNumber;
          oldEnd = row.oldNumber;
          lastOld = row.oldNumber;
        }
      } else if (row.type === "add") {
        inBlock = true;
        if (row.newNumber !== null) {
          if (newStart === null) newStart = row.newNumber;
          newEnd = row.newNumber;
          lastNew = row.newNumber;
        }
      } else {
        flush();
        if (row.oldNumber !== null) lastOld = row.oldNumber;
        if (row.newNumber !== null) lastNew = row.newNumber;
      }
    }
    flush();
  }
  return runs;
};

/**
 * Returns `true` when `rows` has at least one changed row (`del` or `add`) and
 * every changed row falls inside `formattingOnlyRuns` (§6).
 */
export const isFormattingOnlyHunk = (
  rows: readonly HunkRowInput[],
  formattingOnlyRuns: readonly LineRun[],
): boolean => {
  if (formattingOnlyRuns.length === 0 || rows.length === 0) return false;
  let changedCount = 0;
  for (const row of rows) {
    if (row.type === "del") {
      if (row.oldNumber === null) return false;
      changedCount++;
      const line = row.oldNumber;
      if (!formattingOnlyRuns.some((r) => r.oldStart <= line && line <= r.oldEnd)) {
        return false;
      }
    } else if (row.type === "add") {
      if (row.newNumber === null) return false;
      changedCount++;
      const line = row.newNumber;
      if (!formattingOnlyRuns.some((r) => r.newStart <= line && line <= r.newEnd)) {
        return false;
      }
    }
  }
  return changedCount > 0;
};
