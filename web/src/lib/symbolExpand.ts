import type {
  BlobOutline,
  DiffFile,
  DiffHunk,
  DiffLine,
  OutlineSymbol,
  SymbolPath,
  SymbolPathSegment,
} from "@purr/api-types";
import {
  findOutlineSymbol,
  formatHunkSymbolName,
  hunkLabelSegments,
  symbolSegmentId,
  type OutlineInput,
  type SymbolCorrespondence,
} from "@purr/symbols";

import type { BlobLinesRequest, BlobLinesState } from "../queries.ts";
import { MAX_CONTEXT_LINES, spliceContext, type FilledRegion } from "./threadPlacement.ts";

/**
 * Formats a symbol's display name for prose notes ("context expanded to run()",
 * "Show all of run() · N more lines", "Collapse run()", "context expanded to ReviewScheduler").
 * Shares the test-title quoting rule with `formatHunkSymbolName` (F7).
 */
export const formatExpandedSymbolName = (seg: Pick<SymbolPathSegment, "kind" | "name">): string => {
  if (seg.kind === "function" || seg.kind === "method" || seg.kind === "property") {
    return seg.name.endsWith("()") ? seg.name : `${seg.name}()`;
  }
  return formatHunkSymbolName(seg);
};

/**
 * Formats the hovercard action label for a symbol segment (F4):
 * - When expanded: `"Collapse run()"`
 * - When unexpanded with `moreLines > 0`: `"Show all of run() · N more lines"`
 * - When unexpanded with `moreLines === 0`: `"Show all of run()"`
 */
export const formatSymbolHoverAction = (
  sym: Pick<OutlineSymbol, "kind" | "name">,
  isExpanded: boolean,
  moreLines: number,
): string => {
  const name = formatExpandedSymbolName(sym);
  if (isExpanded) return `Collapse ${name}`;
  if (moreLines <= 0) return `Show all of ${name}`;
  return `Show all of ${name} · ${moreLines} more ${moreLines === 1 ? "line" : "lines"}`;
};

/**
 * Whether `kind` is a container symbol kind whose unchanged member symbols
 * fold when the container is expanded (§3, F7).
 */
export const isContainerSymbolKind = (kind: OutlineSymbol["kind"]): boolean =>
  kind === "class" ||
  kind === "namespace" ||
  kind === "module" ||
  kind === "interface" ||
  kind === "enum" ||
  kind === "test";

export interface SymbolFoldInfo {
  readonly symbolId: string;
  readonly symbolName: string;
  readonly startLine: number;
  readonly headerEndLine: number;
  readonly endLine: number;
  readonly hiddenCount: number;
  readonly folded?: boolean;
}

export const EMPTY_SYMBOL_FOLDS: ReadonlyMap<number, SymbolFoldInfo> = new Map();

/**
 * Computes the set of RIGHT (new-side) line numbers already present in `hunks`.
 */
export const presentRightLineSet = (hunks: readonly DiffHunk[]): Set<number> => {
  const present = new Set<number>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.newNumber !== null) present.add(line.newNumber);
    }
  }
  return present;
};

/**
 * Counts how many lines of `sym`'s RIGHT range (`startLine..endLine`) are not
 * present in `basePresentRightLines` ("Show all of run() · N more lines").
 */
export const countMissingSymbolLines = (
  sym: Pick<OutlineSymbol, "startLine" | "endLine">,
  basePresentRightLines: ReadonlySet<number>,
): number => {
  let missing = 0;
  for (let line = sym.startLine; line <= sym.endLine; line++) {
    if (!basePresentRightLines.has(line)) missing++;
  }
  return missing;
};

/**
 * Sorted, contiguous intervals [startLine, endLine] of present RIGHT line numbers in `hunks`.
 */
export const buildPresentRightIntervals = (
  hunks: readonly DiffHunk[],
): readonly (readonly [number, number])[] => {
  if (hunks.length === 0) return [];
  const raw: Array<[number, number]> = [];
  let isSorted = true;
  let prev = -1;

  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const n = line.newNumber;
      if (n === null) continue;
      if (n < prev) isSorted = false;
      prev = n;
      const last = raw[raw.length - 1];
      if (last && n === last[1] + 1) {
        last[1] = n;
      } else if (last && n >= last[0] && n <= last[1]) {
        continue;
      } else {
        raw.push([n, n]);
      }
    }
  }

  if (raw.length <= 1 || isSorted) return raw;

  const sorted = raw.toSorted((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const top = merged[merged.length - 1]!;
    if (cur[0] <= top[1] + 1) {
      top[1] = Math.max(top[1], cur[1]);
    } else {
      merged.push(cur);
    }
  }
  return merged;
};

export const isRangeFullyPresentInIntervals = (
  intervals: readonly (readonly [number, number])[],
  startLine: number,
  endLine: number,
): boolean => {
  if (endLine < startLine || intervals.length === 0) return false;
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = intervals[mid]!;
    if (end < startLine) {
      lo = mid + 1;
    } else if (start > startLine) {
      hi = mid - 1;
    } else {
      return endLine <= end;
    }
  }
  return false;
};

export const countMissingLinesInIntervals = (
  intervals: readonly (readonly [number, number])[],
  startLine: number,
  endLine: number,
): number => {
  if (endLine < startLine || intervals.length === 0) {
    return Math.max(0, endLine - startLine + 1);
  }
  const total = endLine - startLine + 1;
  let present = 0;
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (intervals[mid]![1] < startLine) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  for (let i = lo; i < intervals.length; i++) {
    const [start, end] = intervals[i]!;
    if (start > endLine) break;
    const oStart = Math.max(start, startLine);
    const oEnd = Math.min(end, endLine);
    if (oStart <= oEnd) {
      present += oEnd - oStart + 1;
    }
  }
  return Math.max(0, total - present);
};

export interface SymbolCoverageIndex {
  readonly intervals: readonly (readonly [number, number])[];
  readonly isRangeFullyPresent: (startLine: number, endLine: number) => boolean;
  readonly countMissingLines: (sym: Pick<OutlineSymbol, "startLine" | "endLine">) => number;
  readonly hasFoldableMembers: (containerId: string) => boolean;
  readonly canExpand: (sym: OutlineSymbol) => boolean;
}

const collectOutlineContainers = (symbols: readonly OutlineSymbol[]): OutlineSymbol[] => {
  const containers: OutlineSymbol[] = [];
  const walk = (list: readonly OutlineSymbol[]) => {
    for (const s of list) {
      if (isContainerSymbolKind(s.kind) && s.children.length > 0) {
        containers.push(s);
      }
      if (s.children.length > 0) {
        walk(s.children);
      }
    }
  };
  walk(symbols);
  return containers;
};

const intervalsWeakCache = new WeakMap<
  readonly DiffHunk[],
  readonly (readonly [number, number])[]
>();

const getPresentRightIntervals = (
  hunks: readonly DiffHunk[],
): readonly (readonly [number, number])[] => {
  let intervals = intervalsWeakCache.get(hunks);
  if (!intervals) {
    intervals = buildPresentRightIntervals(hunks);
    intervalsWeakCache.set(hunks, intervals);
  }
  return intervals;
};

export const buildSymbolCoverageIndex = ({
  hunks,
  newOutline,
  correspondence,
  pinnedLineKeys,
}: {
  hunks: readonly DiffHunk[];
  newOutline?: BlobOutline | null;
  correspondence?: SymbolCorrespondence | null;
  pinnedLineKeys?: ReadonlySet<string>;
}): SymbolCoverageIndex => {
  let intervals: readonly (readonly [number, number])[] | null = null;
  const ensureIntervals = (): readonly (readonly [number, number])[] => {
    if (intervals === null) {
      intervals = getPresentRightIntervals(hunks);
    }
    return intervals;
  };

  let foldableContainerIds: ReadonlySet<string> | null = null;
  const ensureFoldableContainerIds = (): ReadonlySet<string> => {
    if (foldableContainerIds === null) {
      const containers = newOutline ? collectOutlineContainers(newOutline.symbols) : [];
      foldableContainerIds =
        containers.length > 0
          ? computeContainerFolds(
              hunks,
              containers,
              EMPTY_SYMBOL_IDS_SET,
              correspondence,
              pinnedLineKeys,
            ).foldableContainerIds
          : EMPTY_SYMBOL_IDS_SET;
    }
    return foldableContainerIds;
  };

  const isRangeFullyPresent = (startLine: number, endLine: number): boolean =>
    isRangeFullyPresentInIntervals(ensureIntervals(), startLine, endLine);

  const countMissingLines = (sym: Pick<OutlineSymbol, "startLine" | "endLine">): number =>
    countMissingLinesInIntervals(ensureIntervals(), sym.startLine, sym.endLine);

  const hasFoldableMembers = (containerId: string): boolean =>
    ensureFoldableContainerIds().has(containerId);

  const canExpand = (sym: OutlineSymbol): boolean => {
    if (!isRangeFullyPresent(sym.startLine, sym.endLine)) {
      return true;
    }
    if (isContainerSymbolKind(sym.kind) && sym.children.length > 0) {
      return ensureFoldableContainerIds().has(sym.id);
    }
    return false;
  };

  return {
    get intervals() {
      return ensureIntervals();
    },
    isRangeFullyPresent,
    countMissingLines,
    hasFoldableMembers,
    canExpand,
  };
};

const coverageIndexWeakCache = new WeakMap<readonly DiffHunk[], Map<string, SymbolCoverageIndex>>();
const pinKeyWeakCache = new WeakMap<ReadonlySet<string>, string>();

const getPinKey = (pinnedLineKeys: ReadonlySet<string> | undefined): string => {
  if (!pinnedLineKeys || pinnedLineKeys.size === 0) return "";
  let key = pinKeyWeakCache.get(pinnedLineKeys);
  if (key === undefined) {
    key = [...pinnedLineKeys].toSorted().join(",");
    pinKeyWeakCache.set(pinnedLineKeys, key);
  }
  return key;
};

export const getSymbolCoverageIndex = ({
  hunks,
  newOutline,
  correspondence,
  pinnedLineKeys,
}: {
  hunks: readonly DiffHunk[];
  newOutline?: BlobOutline | null;
  correspondence?: SymbolCorrespondence | null;
  pinnedLineKeys?: ReadonlySet<string>;
}): SymbolCoverageIndex => {
  let subMap = coverageIndexWeakCache.get(hunks);
  if (!subMap) {
    subMap = new Map();
    coverageIndexWeakCache.set(hunks, subMap);
  }

  const pinKey = getPinKey(pinnedLineKeys);
  const subKey = `${newOutline?.blob ?? ""}\0${pinKey}\0${correspondence ? "corr" : ""}`;
  let index = subMap.get(subKey);
  if (!index) {
    index = buildSymbolCoverageIndex({
      hunks,
      newOutline,
      correspondence,
      pinnedLineKeys,
    });
    subMap.set(subKey, index);
  }
  return index;
};

const EMPTY_SYMBOL_IDS_SET: ReadonlySet<string> = new Set();

/**
 * Whether `sym` holds at least one changed (`add` or `del`) row in `baseHunks`,
 * checked strictly against each side's actual symbol range (RIGHT rows against
 * `sym`, LEFT rows against `correspondence.newToOld.get(sym)` — B2).
 */
export const symbolHoldsChangedRow = (
  sym: OutlineSymbol,
  baseHunks: readonly DiffHunk[],
  correspondence?: SymbolCorrespondence | null,
): boolean => {
  const oldSym = correspondence?.newToOld.get(sym);
  for (const hunk of baseHunks) {
    for (const row of hunk.lines) {
      if (row.type === "add" && row.newNumber !== null) {
        if (row.newNumber >= sym.startLine && row.newNumber <= sym.endLine) {
          return true;
        }
      } else if (row.type === "del" && oldSym && row.oldNumber !== null) {
        if (row.oldNumber >= oldSym.startLine && row.oldNumber <= oldSym.endLine) {
          return true;
        }
      }
    }
  }
  return false;
};

/**
 * Resolves the effective expanded symbols for a file at render time (B2):
 * - Drops stored state when `newOutline.blob` differs from `symbolView.blob`.
 * - Keeps only stored symbol IDs whose symbol holds a changed row in `baseHunks`.
 */
export const resolveEffectiveExpandedSymbols = ({
  symbolView,
  newOutline,
  baseHunks,
  correspondence,
}: {
  symbolView:
    | {
        readonly blob?: string | null;
        readonly expanded: readonly string[];
        readonly unfolded: readonly string[];
      }
    | undefined;
  newOutline: BlobOutline | null;
  baseHunks: readonly DiffHunk[];
  correspondence?: SymbolCorrespondence | null;
}): OutlineSymbol[] => {
  if (!symbolView || !newOutline || symbolView.expanded.length === 0 || baseHunks.length === 0) {
    return [];
  }
  if (symbolView.blob && newOutline.blob && symbolView.blob !== newOutline.blob) {
    return [];
  }
  const result: OutlineSymbol[] = [];
  for (const id of symbolView.expanded) {
    const sym = findOutlineSymbol(newOutline, id);
    if (sym && symbolHoldsChangedRow(sym, baseHunks, correspondence)) {
      result.push(sym);
    }
  }
  return result;
};

/**
 * Builds bounded `BlobLinesRequest` ranges (`<= maxSpan` lines per request) for
 * each expanded symbol in `expandedSymbols` that has at least one RIGHT line
 * missing from `basePresentRightLines`. Requests are kept per-symbol (not merged
 * across symbols) so an already-cached symbol request stays loaded while another
 * symbol's request is in flight (B3).
 */
export const symbolContextRequestsFor = (
  sym: OutlineSymbol,
  basePresentRightLines: ReadonlySet<number>,
  rev: string,
  path: string,
  maxSpan = MAX_CONTEXT_LINES,
): BlobLinesRequest[] => {
  if (sym.endLine < sym.startLine || !rev || !path) return [];
  if (countMissingSymbolLines(sym, basePresentRightLines) === 0) return [];
  const requests: BlobLinesRequest[] = [];
  let from = Math.max(1, sym.startLine);
  while (from <= sym.endLine) {
    const to = Math.min(sym.endLine, from + maxSpan - 1);
    requests.push({ rev, path, from, to });
    from = to + 1;
  }
  return requests;
};

export const symbolContextRequests = (
  expandedSymbols: readonly OutlineSymbol[],
  basePresentRightLines: ReadonlySet<number>,
  rev: string,
  path: string,
  maxSpan = MAX_CONTEXT_LINES,
): BlobLinesRequest[] => {
  if (expandedSymbols.length === 0 || !rev || !path) return [];
  const seen = new Set<string>();
  const requests: BlobLinesRequest[] = [];
  for (const sym of expandedSymbols) {
    for (const req of symbolContextRequestsFor(sym, basePresentRightLines, rev, path, maxSpan)) {
      const key = `${req.from}:${req.to}`;
      if (!seen.has(key)) {
        seen.add(key);
        requests.push(req);
      }
    }
  }
  return requests;
};

/**
 * Determines which symbols in `expandedSymbols` have had their `/lines`
 * requests fail (`status === "failed"`, B4).
 */
export const failedExpandedSymbols = (
  expandedSymbols: readonly OutlineSymbol[],
  basePresentRightLines: ReadonlySet<number>,
  rev: string,
  path: string,
  linesFor: (request: BlobLinesRequest) => BlobLinesState,
  maxSpan = MAX_CONTEXT_LINES,
): OutlineSymbol[] => {
  if (expandedSymbols.length === 0 || !rev || !path) return [];
  return expandedSymbols.filter((sym) => {
    const reqs = symbolContextRequestsFor(sym, basePresentRightLines, rev, path, maxSpan);
    return reqs.some((req) => linesFor(req).status === "failed");
  });
};

/**
 * Computes which unchanged member symbols inside expanded container symbols
 * should fold (`headerEndLine + 1 .. endLine` hidden, `headerEndLine` carrying
 * `{ ⋯ }  N unchanged lines`), respecting `unfoldedIds`, never hiding changed
 * lines (§3), and never folding a member containing a pinned row (placed
 * thread, note, open composer/note form, or CI annotation — B1).
 */
export const computeContainerFolds = (
  hunks: readonly DiffHunk[],
  expandedSymbols: readonly OutlineSymbol[],
  unfoldedIds: ReadonlySet<string>,
  correspondence?: SymbolCorrespondence | null,
  pinnedLineKeys?: ReadonlySet<string>,
  unfoldLineKeys?: ReadonlySet<string>,
): {
  foldsByRightLine: ReadonlyMap<number, SymbolFoldInfo>;
  hiddenRightLines: ReadonlySet<number>;
  foldableContainerIds: ReadonlySet<string>;
} => {
  const containers = expandedSymbols.filter(
    (sym) => isContainerSymbolKind(sym.kind) && sym.children.length > 0,
  );
  if (containers.length === 0 || hunks.length === 0) {
    return {
      foldsByRightLine: EMPTY_SYMBOL_FOLDS,
      hiddenRightLines: new Set(),
      foldableContainerIds: EMPTY_SYMBOL_IDS_SET,
    };
  }

  const contextRightLines = new Set<number>();
  const addedRightLines = new Set<number>();
  const removedOldLines = new Set<number>();
  const pinnedRightLines = new Set<number>();
  const pinnedOldLines = new Set<number>();
  const unfoldRightLines = new Set<number>();
  const unfoldOldLines = new Set<number>();
  const delRightIntervals: Array<[number, number]> = [];

  if (pinnedLineKeys) {
    for (const key of pinnedLineKeys) {
      const colon = key.indexOf(":");
      if (colon === -1) continue;
      const side = key.slice(0, colon);
      const line = Number(key.slice(colon + 1));
      if (!Number.isFinite(line)) continue;
      if (side === "RIGHT") pinnedRightLines.add(line);
      else if (side === "LEFT") pinnedOldLines.add(line);
    }
  }

  if (unfoldLineKeys) {
    for (const key of unfoldLineKeys) {
      const colon = key.indexOf(":");
      if (colon === -1) continue;
      const side = key.slice(0, colon);
      const line = Number(key.slice(colon + 1));
      if (!Number.isFinite(line)) continue;
      if (side === "RIGHT") unfoldRightLines.add(line);
      else if (side === "LEFT") unfoldOldLines.add(line);
    }
  }

  for (const hunk of hunks) {
    let lastNew: number | null = null;
    for (let i = 0; i < hunk.lines.length; i++) {
      const row = hunk.lines[i]!;
      if (row.type === "context" && row.newNumber !== null) {
        contextRightLines.add(row.newNumber);
        lastNew = row.newNumber;
        if (row.oldNumber !== null && pinnedOldLines.has(row.oldNumber)) {
          pinnedRightLines.add(row.newNumber);
        }
        if (row.oldNumber !== null && unfoldOldLines.has(row.oldNumber)) {
          unfoldRightLines.add(row.newNumber);
        }
      } else if (row.type === "add" && row.newNumber !== null) {
        addedRightLines.add(row.newNumber);
        lastNew = row.newNumber;
      } else if (row.type === "del") {
        if (row.oldNumber !== null) removedOldLines.add(row.oldNumber);
        let nextNew: number | null = null;
        for (let j = i + 1; j < hunk.lines.length; j++) {
          if (hunk.lines[j]!.newNumber !== null) {
            nextNew = hunk.lines[j]!.newNumber;
            break;
          }
        }
        const lo = lastNew ?? nextNew;
        const hi = nextNew ?? lastNew;
        if (lo !== null && hi !== null) {
          delRightIntervals.push([Math.min(lo, hi), Math.max(lo, hi)]);
        }
      }
    }
  }

  const isMemberUnchangedAndPresent = (member: OutlineSymbol): boolean => {
    if (member.endLine <= member.headerEndLine || member.headerEndLine < member.startLine) {
      return false;
    }
    for (let line = member.startLine; line <= member.endLine; line++) {
      if (!contextRightLines.has(line) || addedRightLines.has(line) || pinnedRightLines.has(line)) {
        return false;
      }
    }
    for (const [lo, hi] of delRightIntervals) {
      if (lo >= member.startLine && hi <= member.endLine) {
        return false;
      }
    }
    if (correspondence) {
      const oldSym = correspondence.newToOld.get(member);
      if (oldSym) {
        for (let oldLine = oldSym.startLine; oldLine <= oldSym.endLine; oldLine++) {
          if (removedOldLines.has(oldLine) || pinnedOldLines.has(oldLine)) return false;
        }
      }
    }
    return true;
  };

  const foldsByRightLine = new Map<number, SymbolFoldInfo>();
  const hiddenRightLines = new Set<number>();
  const foldableContainerIds = new Set<string>();

  const hasBodyUnfoldTarget = (member: OutlineSymbol): boolean => {
    if (unfoldRightLines.size === 0) return false;
    for (let line = member.headerEndLine + 1; line <= member.endLine; line++) {
      if (unfoldRightLines.has(line)) return true;
    }
    return false;
  };

  const walkMembers = (
    members: readonly OutlineSymbol[],
    ancestorContainerIds: readonly string[],
  ): void => {
    for (const member of members) {
      if (isMemberUnchangedAndPresent(member)) {
        const isFolded = !unfoldedIds.has(member.id) && !hasBodyUnfoldTarget(member);
        foldsByRightLine.set(member.headerEndLine, {
          symbolId: member.id,
          symbolName: member.name,
          startLine: member.startLine,
          headerEndLine: member.headerEndLine,
          endLine: member.endLine,
          hiddenCount: member.endLine - member.headerEndLine,
          folded: isFolded,
        });
        for (const id of ancestorContainerIds) {
          foldableContainerIds.add(id);
        }
        if (isFolded) {
          for (let line = member.headerEndLine + 1; line <= member.endLine; line++) {
            hiddenRightLines.add(line);
          }
          continue;
        }
      }
      if (isContainerSymbolKind(member.kind) && member.children.length > 0) {
        walkMembers(member.children, [...ancestorContainerIds, member.id]);
      }
    }
  };

  for (const container of containers) {
    walkMembers(container.children, [container.id]);
  }

  return { foldsByRightLine, hiddenRightLines, foldableContainerIds };
};

const isSymbolFullyPresent = (sym: OutlineSymbol, presentRight: ReadonlySet<number>): boolean => {
  if (sym.endLine < sym.startLine) return false;
  for (let line = sym.startLine; line <= sym.endLine; line++) {
    if (!presentRight.has(line)) return false;
  }
  return true;
};

/**
 * Filters `symbols` (in expansion order) so any earlier symbol overlapped by a
 * later symbol in the list is subsumed by the later one.
 */
export const activeExpandedSymbols = (symbols: readonly OutlineSymbol[]): OutlineSymbol[] =>
  symbols.filter(
    (sym, idx) =>
      !symbols
        .slice(idx + 1)
        .some((later) => later.startLine <= sym.endLine && later.endLine >= sym.startLine),
  );

/**
 * Splices `filled` symbol-context regions into `file` through `spliceContext`,
 * gates active symbol expansions per symbol (only symbols whose full RIGHT
 * range is present in the spliced hunks count as spliced — B3 & B4), and folds
 * unchanged member symbols of spliced containers (§3, B1).
 */
export const applySymbolExpansion = <F extends Pick<DiffFile, "hunks">>(
  file: F,
  filled: readonly FilledRegion[],
  expandedSymbols: readonly OutlineSymbol[],
  unfoldedIds: ReadonlySet<string>,
  correspondence?: SymbolCorrespondence | null,
  pinnedLineKeys?: ReadonlySet<string>,
  unfoldLineKeys?: ReadonlySet<string>,
): {
  file: F;
  foldsByRightLine: ReadonlyMap<number, SymbolFoldInfo>;
  splicedSymbols: readonly OutlineSymbol[];
} => {
  if (expandedSymbols.length === 0 || !file.hunks || file.hunks.length === 0) {
    return { file, foldsByRightLine: EMPTY_SYMBOL_FOLDS, splicedSymbols: [] };
  }

  // Remember which RIGHT lines belonged to comment-expanded hunks before symbol
  // splicing, so `hunk.expanded` stays reserved for comment expansion while
  // symbol-expanded hunks show "context expanded to <symbol>".
  const commentExpandedRightLines = new Set<number>();
  for (const hunk of file.hunks) {
    if (!hunk.expanded) continue;
    for (const line of hunk.lines) {
      if (line.newNumber !== null) commentExpandedRightLines.add(line.newNumber);
    }
  }

  const rawSpliced = filled.length > 0 ? spliceContext(file, filled) : file;
  const normalizedHunks =
    rawSpliced === file
      ? file.hunks
      : rawSpliced.hunks.map((hunk) => {
          const hasCommentExpand = hunk.lines.some(
            (line) => line.newNumber !== null && commentExpandedRightLines.has(line.newNumber),
          );
          if (Boolean(hunk.expanded) === hasCommentExpand) return hunk;
          const copy: DiffHunk = { ...hunk };
          if (hasCommentExpand) copy.expanded = true;
          else delete copy.expanded;
          return copy;
        });

  const splicedPresentRight = presentRightLineSet(normalizedHunks);
  const fullyPresent = expandedSymbols.filter((sym) =>
    isSymbolFullyPresent(sym, splicedPresentRight),
  );

  // When a newly expanded symbol (later in `expandedSymbols`) has finished
  // splicing and overlaps an earlier-expanded symbol (e.g. `ReviewScheduler`
  // subsumes `run`), keep the later one as the active spliced symbol (B3).
  const splicedSymbols = activeExpandedSymbols(fullyPresent);

  const { foldsByRightLine, hiddenRightLines } = computeContainerFolds(
    normalizedHunks,
    splicedSymbols,
    unfoldedIds,
    correspondence,
    pinnedLineKeys,
    unfoldLineKeys,
  );

  if (hiddenRightLines.size === 0) {
    if (normalizedHunks === file.hunks) {
      return { file, foldsByRightLine, splicedSymbols };
    }
    return {
      file: { ...rawSpliced, hunks: normalizedHunks },
      foldsByRightLine,
      splicedSymbols,
    };
  }

  const foldedHunks = normalizedHunks.map((hunk) => {
    const hasHidden = hunk.lines.some(
      (line) =>
        line.type === "context" && line.newNumber !== null && hiddenRightLines.has(line.newNumber),
    );
    if (!hasHidden) return hunk;
    return {
      ...hunk,
      lines: hunk.lines.filter(
        (line) =>
          !(
            line.type === "context" &&
            line.newNumber !== null &&
            hiddenRightLines.has(line.newNumber)
          ),
      ),
    };
  });

  return {
    file: { ...rawSpliced, hunks: foldedHunks },
    foldsByRightLine,
    splicedSymbols,
  };
};

/**
 * Returns the symbols from `candidateSymbols` that overlap `hunk`'s RIGHT lines.
 */
export const hunkExpandedSymbols = (
  hunk: Pick<DiffHunk, "lines">,
  candidateSymbols: readonly OutlineSymbol[],
): OutlineSymbol[] => {
  if (candidateSymbols.length === 0) return [];
  return candidateSymbols.filter((sym) =>
    hunk.lines.some(
      (line) =>
        line.newNumber !== null && line.newNumber >= sym.startLine && line.newNumber <= sym.endLine,
    ),
  );
};

const isUnfoldedInside = (unfoldedId: string, container: OutlineSymbol | null): boolean => {
  if (!container) return false;
  const colon = unfoldedId.indexOf(":");
  const startLine = colon > 0 ? Number(unfoldedId.slice(0, colon)) : NaN;
  return (
    Number.isFinite(startLine) && startLine >= container.startLine && startLine <= container.endLine
  );
};

/**
 * Pure state transition when toggling expansion of `targetSymbolId`:
 * - Resets stale state if `outline.blob` differs from `current.blob` (B2).
 * - Bases toggle-off vs toggle-on on the DISPLAYED expansion (`displayedSymbolIds`,
 *   or `activeExpandedSymbols` over `base.expanded`), so clicking a retained
 *   child ID (`run`) while its enclosing container (`ReviewScheduler`) is
 *   displayed shrinks directly to `run` on the first click rather than merely
 *   removing the retained child ID.
 * - When expanding an outer container around an already-expanded child, keeps
 *   the child before `targetSymbolId` in `expanded` so its cached lines stay
 *   spliced until the container's lines settle (B3).
 */
export const nextSymbolViewState = (
  current: {
    readonly blob?: string | null;
    readonly expanded: readonly string[];
    readonly unfolded: readonly string[];
  },
  targetSymbolId: string,
  outline?: BlobOutline | null,
  displayedSymbolIds?: ReadonlySet<string>,
): {
  readonly blob?: string | null;
  readonly expanded: readonly string[];
  readonly unfolded: readonly string[];
} => {
  const nextBlob = outline?.blob ?? current.blob ?? null;
  const base =
    current.blob && outline?.blob && current.blob !== outline.blob
      ? { expanded: [] as readonly string[], unfolded: [] as readonly string[] }
      : current;

  const targetSym = outline ? findOutlineSymbol(outline, targetSymbolId) : null;

  const isDisplayed = (() => {
    if (displayedSymbolIds !== undefined && displayedSymbolIds.size > 0) {
      return displayedSymbolIds.has(targetSymbolId);
    }
    if (!base.expanded.includes(targetSymbolId)) return false;
    if (!outline || !targetSym) return true;
    const resolved = base.expanded.flatMap((id) => {
      const s = findOutlineSymbol(outline, id);
      return s ? [s] : [];
    });
    return activeExpandedSymbols(resolved).some((s) => s.id === targetSymbolId);
  })();

  if (isDisplayed) {
    return {
      ...(nextBlob ? { blob: nextBlob } : {}),
      expanded: base.expanded.filter((id) => {
        if (id === targetSymbolId) return false;
        if (!targetSym || !outline) return true;
        const sym = findOutlineSymbol(outline, id);
        if (!sym) return false;
        // Collapsing a displayed symbol also drops any overlapping child/parent
        // in `expanded` (e.g. a retained child fallback or a pending parent).
        const overlaps = sym.startLine <= targetSym.endLine && sym.endLine >= targetSym.startLine;
        return !overlaps;
      }),
      unfolded: targetSym
        ? base.unfolded.filter((id) => !isUnfoldedInside(id, targetSym))
        : base.unfolded,
    };
  }

  // `targetSymbolId` is NOT the displayed expansion: switch/expand to `targetSymbolId`.
  // Drop any existing entry that equals `targetSymbolId` or is an outer container
  // enclosing `targetSym` (so `ReviewScheduler -> run` shrinks to `run`), while
  // keeping any inner child when expanding outward (`run -> ReviewScheduler`, B3).
  const droppedContainers: OutlineSymbol[] = [];
  const keptExpanded = base.expanded.filter((existingId) => {
    if (existingId === targetSymbolId) return false;
    if (!targetSym || !outline) return true;
    const existingSym = findOutlineSymbol(outline, existingId);
    if (!existingSym) return false;
    const existingContainsTarget =
      existingSym.startLine <= targetSym.startLine && existingSym.endLine >= targetSym.endLine;
    if (existingContainsTarget) {
      droppedContainers.push(existingSym);
      return false;
    }
    return true;
  });

  const keptUnfolded =
    droppedContainers.length > 0
      ? base.unfolded.filter(
          (id) => !droppedContainers.some((container) => isUnfoldedInside(id, container)),
        )
      : base.unfolded;

  return {
    ...(nextBlob ? { blob: nextBlob } : {}),
    expanded: [...keptExpanded, targetSymbolId],
    unfolded: keptUnfolded,
  };
};

/**
 * Pure state transition when toggling fold/unfold of `targetSymbolId` inside an
 * expanded container (§3):
 * - Resets stale state if `outline.blob` differs from `current.blob` (B2).
 * - Toggles `targetSymbolId` in `unfolded`.
 */
export const nextSymbolFoldState = (
  current: {
    readonly blob?: string | null;
    readonly expanded: readonly string[];
    readonly unfolded: readonly string[];
  },
  targetSymbolId: string,
  outline?: BlobOutline | null,
): {
  readonly blob?: string | null;
  readonly expanded: readonly string[];
  readonly unfolded: readonly string[];
} => {
  const nextBlob = outline?.blob ?? current.blob ?? null;
  const base =
    current.blob && outline?.blob && current.blob !== outline.blob
      ? { expanded: [] as readonly string[], unfolded: [] as readonly string[] }
      : current;
  const unfolded = base.unfolded.includes(targetSymbolId)
    ? base.unfolded.filter((id) => id !== targetSymbolId)
    : [...base.unfolded, targetSymbolId];
  return {
    ...(nextBlob ? { blob: nextBlob } : {}),
    expanded: base.expanded,
    unfolded,
  };
};

/**
 * Selects the symbol ID to toggle when pressing `X` on the focused hunk (§3, F4):
 * - Uses the precomputed/memoised `labelPaths` for `hunk` (never calling
 *   `hunkLabel` directly).
 * - When `focusLine` falls inside one of the hunk's RIGHT leaf symbols, acts on
 *   that leaf (expanding it if unexpanded, collapsing it if expanded — F4).
 * - Otherwise, if `hunk` already has an expanded symbol in `expandedSymbols`,
 *   returns that symbol's ID to collapse it; else picks the first RIGHT leaf
 *   (or innermost RIGHT ancestor).
 */
export const pickFocusedHunkSymbolId = ({
  hunk,
  labelPaths,
  newOutline,
  expandedSymbols,
  focusLine,
  baseHunks,
  correspondence,
  pinnedLineKeys,
  coverageIndex,
}: {
  hunk: Pick<DiffHunk, "lines">;
  labelPaths: readonly SymbolPath[];
  newOutline: OutlineInput;
  expandedSymbols: readonly OutlineSymbol[];
  focusLine: string | null;
  baseHunks?: readonly DiffHunk[];
  correspondence?: SymbolCorrespondence | null;
  pinnedLineKeys?: ReadonlySet<string>;
  coverageIndex?: SymbolCoverageIndex;
}): string | null => {
  const expandedIdSet = new Set(expandedSymbols.map((s) => s.id));
  const effectiveHunks: readonly DiffHunk[] =
    baseHunks && baseHunks.length > 0
      ? baseHunks
      : [
          {
            header: "header" in hunk && typeof hunk.header === "string" ? hunk.header : "",
            oldStart: "oldStart" in hunk && typeof hunk.oldStart === "number" ? hunk.oldStart : 1,
            newStart: "newStart" in hunk && typeof hunk.newStart === "number" ? hunk.newStart : 1,
            lines: hunk.lines,
          },
        ];

  const outline = newOutline && "symbols" in newOutline ? newOutline : null;
  const index =
    coverageIndex ??
    getSymbolCoverageIndex({
      hunks: effectiveHunks,
      newOutline: outline,
      correspondence,
      pinnedLineKeys,
    });

  const canExpand = (sym: OutlineSymbol): boolean => index.canExpand(sym);

  const rightLeaves: SymbolPathSegment[] = [];
  const seenLeaf = new Set<string>();
  for (const path of labelPaths) {
    const leaf = path[path.length - 1];
    if (!leaf || leaf.side !== "RIGHT") continue;
    const k = symbolSegmentId(leaf);
    if (!seenLeaf.has(k)) {
      seenLeaf.add(k);
      rightLeaves.push(leaf);
    }
  }

  const { ancestors } = hunkLabelSegments(labelPaths);
  const rightAncestors = ancestors.filter((seg) => seg.side === "RIGHT");

  const innermostExpandableAncestorId = (
    pathAncestors?: readonly SymbolPathSegment[],
  ): string | null => {
    if (pathAncestors) {
      for (let i = pathAncestors.length - 1; i >= 0; i--) {
        const anc = pathAncestors[i]!;
        if (anc.side !== "RIGHT") continue;
        const ancSym = findOutlineSymbol(newOutline, anc);
        if (ancSym && (expandedIdSet.has(ancSym.id) || canExpand(ancSym))) {
          return ancSym.id;
        }
      }
    }
    for (const anc of rightAncestors.toReversed()) {
      const ancSym = findOutlineSymbol(newOutline, anc);
      if (ancSym && (expandedIdSet.has(ancSym.id) || canExpand(ancSym))) {
        return ancSym.id;
      }
    }
    return null;
  };

  if (focusLine && rightLeaves.length > 0) {
    const [side, lineStr] = focusLine.split(":");
    const lineNum = Number(lineStr);
    if (Number.isFinite(lineNum)) {
      let targetRightLine: number | null = side === "RIGHT" ? lineNum : null;
      if (targetRightLine === null) {
        const idx = hunk.lines.findIndex((l: DiffLine) => l.oldNumber === lineNum);
        if (idx !== -1) {
          for (let d = 0; d < hunk.lines.length; d++) {
            const after = hunk.lines[idx + d]?.newNumber ?? null;
            if (after !== null) {
              targetRightLine = after;
              break;
            }
            const before = hunk.lines[idx - d]?.newNumber ?? null;
            if (before !== null) {
              targetRightLine = before;
              break;
            }
          }
        }
      }
      if (targetRightLine !== null) {
        const matchingPath = labelPaths.find((path) => {
          const leaf = path[path.length - 1];
          if (!leaf || leaf.side !== "RIGHT") return false;
          const sym = findOutlineSymbol(newOutline, leaf);
          return sym !== null && sym.startLine <= targetRightLine && targetRightLine <= sym.endLine;
        });
        if (matchingPath) {
          const matchingLeaf = matchingPath[matchingPath.length - 1]!;
          const sym = findOutlineSymbol(newOutline, matchingLeaf);
          if (sym) {
            if (expandedIdSet.has(sym.id) || canExpand(sym)) {
              return sym.id;
            }
            const ancId = innermostExpandableAncestorId(matchingPath.slice(0, -1));
            if (ancId) return ancId;
            const expandedInHunk = hunkExpandedSymbols(hunk, expandedSymbols);
            return expandedInHunk[0]?.id ?? null;
          }
        }
      }
    }
  }

  const alreadyExpanded = hunkExpandedSymbols(hunk, expandedSymbols);
  if (alreadyExpanded.length > 0) {
    return alreadyExpanded[0]!.id;
  }

  for (const leaf of rightLeaves) {
    const sym = findOutlineSymbol(newOutline, leaf);
    if (sym && (expandedIdSet.has(sym.id) || canExpand(sym))) {
      return sym.id;
    }
  }

  const sharedAncId = innermostExpandableAncestorId();
  if (sharedAncId) return sharedAncId;

  for (const path of labelPaths) {
    const pathAncId = innermostExpandableAncestorId(path.slice(0, -1));
    if (pathAncId) return pathAncId;
  }

  return null;
};
