import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { CodeMove, MovesResponse, Side } from "@purr/api-types";
import type { BlobLinesRequest, BlobLinesState } from "../queries.ts";
import { isGestureActive, onGestureIdle, setProgrammaticScroll } from "./gesture.ts";
import { COALESCE_WINDOW_MS } from "./events.ts";

export interface ContextLineEntry {
  line: number;
  text: string;
}

export interface MoveContextRow {
  sourceLineNumber: number | null;
  sourceText: string | null;
  targetLineNumber: number | null;
  targetText: string | null;
  status: "context";
  isContext: true;
}

/**
 * Builds the set of up to four blob-line requests (source/target leading/trailing)
 * needed to fetch context around a code move's endpoints.
 * Clamps to line 1 at BOF and avoids invalid requests.
 */
export const buildContextLineRequests = (
  move: CodeMove,
  expectedBase: string,
  expectedHead: string,
  contextLines: number,
): BlobLinesRequest[] => {
  if (contextLines <= 0 || !expectedBase || !expectedHead) return [];
  const requests: BlobLinesRequest[] = [];

  // Source leading context (above move.source.startLine)
  if (move.source.path && move.source.startLine > 1) {
    const from = Math.max(1, move.source.startLine - contextLines);
    const to = move.source.startLine - 1;
    if (from <= to) {
      requests.push({ rev: expectedBase, path: move.source.path, from, to });
    }
  }

  // Source trailing context (below move.source.endLine)
  if (move.source.path) {
    const from = move.source.endLine + 1;
    const to = move.source.endLine + contextLines;
    if (from <= to) {
      requests.push({ rev: expectedBase, path: move.source.path, from, to });
    }
  }

  // Target leading context (above move.target.startLine)
  if (move.target.path && move.target.startLine > 1) {
    const from = Math.max(1, move.target.startLine - contextLines);
    const to = move.target.startLine - 1;
    if (from <= to) {
      requests.push({ rev: expectedHead, path: move.target.path, from, to });
    }
  }

  // Target trailing context (below move.target.endLine)
  if (move.target.path) {
    const from = move.target.endLine + 1;
    const to = move.target.endLine + contextLines;
    if (from <= to) {
      requests.push({ rev: expectedHead, path: move.target.path, from, to });
    }
  }

  return requests;
};

export interface EndpointContextRequests {
  sourceLeading?: BlobLinesRequest;
  sourceTrailing?: BlobLinesRequest;
  targetLeading?: BlobLinesRequest;
  targetTrailing?: BlobLinesRequest;
}

/**
 * Matches context line requests to their exact endpoint roles (source/target leading/trailing)
 * using exact boundary conditions (to === startLine - 1 and from === endLine + 1).
 * This eliminates matching ambiguity when source and target share the same file and revision.
 */
export const splitContextRequests = (
  move: CodeMove,
  expectedBase: string,
  expectedHead: string,
  requests: readonly BlobLinesRequest[],
): EndpointContextRequests => {
  let sourceLeading: BlobLinesRequest | undefined;
  let sourceTrailing: BlobLinesRequest | undefined;
  let targetLeading: BlobLinesRequest | undefined;
  let targetTrailing: BlobLinesRequest | undefined;

  for (const r of requests) {
    if (
      r.rev === expectedBase &&
      r.path === move.source.path &&
      move.source.startLine > 1 &&
      r.to === move.source.startLine - 1
    ) {
      sourceLeading = r;
    } else if (
      r.rev === expectedBase &&
      r.path === move.source.path &&
      r.from === move.source.endLine + 1
    ) {
      sourceTrailing = r;
    }

    if (
      r.rev === expectedHead &&
      r.path === move.target.path &&
      move.target.startLine > 1 &&
      r.to === move.target.startLine - 1
    ) {
      targetLeading = r;
    } else if (
      r.rev === expectedHead &&
      r.path === move.target.path &&
      r.from === move.target.endLine + 1
    ) {
      targetTrailing = r;
    }
  }

  return { sourceLeading, sourceTrailing, targetLeading, targetTrailing };
};

export interface VisibleRowAnchor {
  key: string;
  offsetTop: number;
  sectionPath?: string | null;
}

const cssEscape = (s: string): string =>
  typeof CSS !== "undefined" && CSS?.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");

/**
 * Identifies the first visible row in the scroll container using binary search (O(log N))
 * to prevent layout thrashing on large diff tables per AGENTS.md §2.3.
 */
export const findFirstVisibleRowAnchor = (container: HTMLElement): VisibleRowAnchor | null => {
  const rows = container.querySelectorAll<HTMLElement>(
    "tr[data-left-key]:not([data-boundary]), tr[data-right-key]:not([data-boundary])",
  );
  const count = rows.length;
  if (count === 0) return null;

  const containerRect = container.getBoundingClientRect();
  let low = 0;
  let high = count - 1;
  let firstVisible = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const row = rows[mid]!;
    const rect = row.getBoundingClientRect();
    if (rect.bottom > containerRect.top) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  if (firstVisible === -1) return null;

  const candidate = rows[firstVisible]!;
  const rect = candidate.getBoundingClientRect();
  if (rect.top >= containerRect.bottom) return null;

  const key = candidate.getAttribute("data-left-key") ?? candidate.getAttribute("data-right-key");
  if (!key) return null;

  const section = candidate.closest<HTMLElement>("[data-section-path]");
  const sectionPath = section?.getAttribute("data-section-path") ?? null;

  return {
    key,
    offsetTop: rect.top - containerRect.top,
    sectionPath,
  };
};

/**
 * Restores scroll position after diff rows are inserted or context expanded,
 * preserving the anchor row at its original offset relative to the viewport top.
 * Returns the delta applied to container.scrollTop.
 */
export const restoreScrollAnchor = (
  container: HTMLElement,
  anchor: VisibleRowAnchor | null,
): number => {
  if (!anchor) return 0;
  const selector = anchor.sectionPath
    ? `[data-section-path="${cssEscape(anchor.sectionPath)}"] tr[data-left-key="${anchor.key}"], [data-section-path="${cssEscape(anchor.sectionPath)}"] tr[data-right-key="${anchor.key}"]`
    : `tr[data-left-key="${anchor.key}"], tr[data-right-key="${anchor.key}"]`;

  const row = container.querySelector<HTMLElement>(selector);
  if (!row) return 0;

  const containerRect = container.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const currentOffset = rowRect.top - containerRect.top;
  const delta = currentOffset - anchor.offsetTop;
  if (Math.abs(delta) > 0.5) {
    setProgrammaticScroll(true);
    container.scrollTop += delta;
    setProgrammaticScroll(false);
    return delta;
  }
  return 0;
};

const getScrollContainer = (
  containerRef?: RefObject<HTMLElement | null>,
  targetRef?: RefObject<HTMLElement | null>,
): HTMLElement | null => {
  if (containerRef?.current) return containerRef.current;
  let el = targetRef?.current ?? null;
  while (el) {
    if (el.classList.contains("diff")) return el;
    el = el.parentElement;
  }
  const elements = document.getElementsByClassName("diff");
  const first = elements[0];
  return first instanceof HTMLElement ? first : null;
};

/**
 * Monotonic request sequence per review scope.
 * Records which request produced the currently displayed data, ignores any
 * response older than it, and replaces wholesale with any response newer.
 */
const scopeRequestSeqs = new Map<string, number>();
const responseSeqs = new WeakMap<object, number>();

export const scopeKeyOf = (base = "", head = ""): string => `${base}..${head}`;

/**
 * Generates the next monotonic sequence number for a review scope.
 */
export const nextMovesRequestSeq = (base = "", head = ""): number => {
  const key = scopeKeyOf(base, head);
  const next = (scopeRequestSeqs.get(key) ?? 0) + 1;
  scopeRequestSeqs.set(key, next);
  return next;
};

/**
 * Returns the sequence number associated with a MovesResponse, or 0 if untagged.
 */
export const getMovesResponseSeq = (response: MovesResponse | undefined): number => {
  if (!response) return 0;
  if ("seq" in response && typeof response.seq === "number") {
    return response.seq;
  }
  return responseSeqs.get(response) ?? 0;
};

/**
 * Tags a MovesResponse with a monotonic sequence number.
 * If seq is not provided, assigns the next sequence for the response's scope.
 */
export const tagMovesResponse = <T extends MovesResponse>(
  response: T,
  seq?: number,
): T & { seq?: number } => {
  const assigned = seq ?? nextMovesRequestSeq(response.base, response.head);
  const res = response as T & { seq?: number };
  res.seq = assigned;
  responseSeqs.set(res, assigned);
  return res;
};

/**
 * Resets sequence counters (for test isolation).
 */
export const resetMovesSequenceForTests = (): void => {
  scopeRequestSeqs.clear();
};

export interface UseProgressiveMovesOptions {
  currentMoves: MovesResponse | undefined;
  containerRef?: RefObject<HTMLElement | null>;
  targetRef?: RefObject<HTMLElement | null>;
  path?: string;
}

/**
 * Manages progressive application of late move detection results.
 * - Defers applying results during continuous user gestures (drag, scroll).
 * - Anchors visible diff rows before inserting new markers and restores scrollTop
 *   in a layout effect to produce measured 0px visual drift.
 * - Enforces monotonic sequence ordering: replaces wholesale with newer responses,
 *   ignoring older/stale responses that resolve out-of-order.
 * - Bypasses anchoring when diff is not mounted or file is not visible.
 */
export const useProgressiveMoves = ({
  currentMoves,
  containerRef,
  targetRef,
  path,
}: UseProgressiveMovesOptions): MovesResponse | undefined => {
  const [appliedMoves, setAppliedMoves] = useState<MovesResponse | undefined>(currentMoves);
  const pendingMovesRef = useRef<MovesResponse | undefined>(null);
  const pendingAnchorRef = useRef<VisibleRowAnchor | null>(null);
  const appliedRef = useRef<MovesResponse | undefined>(appliedMoves);
  appliedRef.current = appliedMoves;
  const coalesceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const displayedSeqRef = useRef<number>(getMovesResponseSeq(currentMoves));
  const currentScopeRef = useRef<string>(scopeKeyOf(currentMoves?.base, currentMoves?.head));

  const applyMoves = useCallback(
    (nextMoves: MovesResponse | undefined) => {
      const container = getScrollContainer(containerRef, targetRef);

      if (!container) {
        setAppliedMoves(nextMoves);
        return;
      }

      const containerRect = container.getBoundingClientRect();
      if (containerRect.height === 0 || container.scrollTop === 0) {
        setAppliedMoves(nextMoves);
        return;
      }

      // If targetRef is provided and measurable, check whether this file section intersects the viewport
      if (targetRef?.current) {
        const targetRect = targetRef.current.getBoundingClientRect();
        if (targetRect.height > 0) {
          const isVisible =
            targetRect.bottom > containerRect.top && targetRect.top < containerRect.bottom;
          if (!isVisible) {
            setAppliedMoves(nextMoves);
            return;
          }
        }
      }

      // Measure anchor before committing new markers
      const anchor = findFirstVisibleRowAnchor(container);
      pendingAnchorRef.current = anchor;
      setAppliedMoves(nextMoves);
    },
    [containerRef, targetRef],
  );

  useEffect(() => {
    if (currentMoves === appliedRef.current) return undefined;

    if (
      appliedRef.current &&
      currentMoves &&
      currentMoves.base === appliedRef.current.base &&
      currentMoves.head === appliedRef.current.head &&
      currentMoves.complete === appliedRef.current.complete &&
      currentMoves.limited === appliedRef.current.limited &&
      currentMoves.moves === appliedRef.current.moves
    ) {
      return undefined;
    }

    const nextScopeKey = scopeKeyOf(currentMoves?.base, currentMoves?.head);
    const isScopeChange = nextScopeKey !== currentScopeRef.current;

    if (isScopeChange) {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      currentScopeRef.current = nextScopeKey;
      displayedSeqRef.current = getMovesResponseSeq(currentMoves);
      pendingMovesRef.current = null;
      pendingAnchorRef.current = null;
      setAppliedMoves(currentMoves);
      return undefined;
    }

    const incomingSeq = getMovesResponseSeq(currentMoves);
    if (incomingSeq > 0 && displayedSeqRef.current > 0 && incomingSeq < displayedSeqRef.current) {
      return undefined;
    }

    if (incomingSeq > displayedSeqRef.current) {
      displayedSeqRef.current = incomingSeq;
    }

    // Never commit React state during a continuous gesture
    if (isGestureActive()) {
      pendingMovesRef.current = currentMoves;
      return undefined;
    }

    // If diff is not mounted or file is not visible, none of this applies — take new data immediately
    const container = getScrollContainer(containerRef, targetRef);
    const containerRect = container?.getBoundingClientRect();
    const isDiffMounted = Boolean(container && (containerRect?.height ?? 0) > 0);

    let isVisible = isDiffMounted;
    if (isDiffMounted && targetRef?.current) {
      const targetRect = targetRef.current.getBoundingClientRect();
      if (targetRect.height > 0 && containerRect) {
        isVisible = targetRect.bottom > containerRect.top && targetRect.top < containerRect.bottom;
      }
    }

    if (!isDiffMounted || !isVisible) {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      pendingMovesRef.current = null;
      pendingAnchorRef.current = null;
      setAppliedMoves(currentMoves);
      return undefined;
    }

    // Coalesce bursts: batch rapid successive checkpoints within COALESCE_WINDOW_MS into ONE application
    if (coalesceTimerRef.current !== null) {
      clearTimeout(coalesceTimerRef.current);
    }

    pendingMovesRef.current = currentMoves;
    coalesceTimerRef.current = setTimeout(() => {
      coalesceTimerRef.current = null;
      if (pendingMovesRef.current !== null && !isGestureActive()) {
        const next = pendingMovesRef.current;
        pendingMovesRef.current = null;
        applyMoves(next);
      }
    }, COALESCE_WINDOW_MS);

    return () => {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
    };
  }, [currentMoves, applyMoves]);

  useEffect(() => {
    return onGestureIdle(() => {
      if (coalesceTimerRef.current !== null) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      if (pendingMovesRef.current !== null) {
        const next = pendingMovesRef.current;
        pendingMovesRef.current = null;
        applyMoves(next);
      }
    });
  }, [applyMoves]);

  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;

    const container = getScrollContainer(containerRef, targetRef);

    if (!container) {
      pendingAnchorRef.current = null;
      return;
    }

    if (path && anchor.sectionPath && anchor.sectionPath !== path) {
      pendingAnchorRef.current = null;
      return;
    }

    restoreScrollAnchor(container, anchor);
    pendingAnchorRef.current = null;
  }, [appliedMoves, containerRef, targetRef, path]);

  return appliedMoves;
};

/**
 * Extracts line entries from a BlobLinesState payload with 1-based line numbering.
 */
export const extractLinesFromState = (state: BlobLinesState | undefined): ContextLineEntry[] => {
  if (!state || state.status !== "loaded" || !state.payload) return [];
  const { from, to, lines } = state.payload;
  if (!lines || lines.length === 0 || to < from) return [];
  return lines.map((text, idx) => ({
    line: from + idx,
    text,
  }));
};

/**
 * Bottom-aligns leading context lines above the moved block.
 * Rows closest to the moved block are aligned adjacent to the moved block,
 * and empty spacer padding (due to file boundary differences) appears at the top.
 */
export const buildLeadingContextRows = (
  sourceLines: readonly ContextLineEntry[],
  targetLines: readonly ContextLineEntry[],
): MoveContextRow[] => {
  const sLen = sourceLines.length;
  const tLen = targetLines.length;
  const maxLen = Math.max(sLen, tLen);
  if (maxLen === 0) return [];

  const rows: MoveContextRow[] = [];
  for (let k = 0; k < maxLen; k++) {
    const offsetFromBottom = maxLen - 1 - k;
    const sIdx = sLen - 1 - offsetFromBottom;
    const tIdx = tLen - 1 - offsetFromBottom;

    const src = sIdx >= 0 ? sourceLines[sIdx]! : null;
    const tgt = tIdx >= 0 ? targetLines[tIdx]! : null;

    rows.push({
      sourceLineNumber: src?.line ?? null,
      sourceText: src?.text ?? null,
      targetLineNumber: tgt?.line ?? null,
      targetText: tgt?.text ?? null,
      status: "context",
      isContext: true,
    });
  }
  return rows;
};

/**
 * Top-aligns trailing context lines below the moved block.
 * Rows closest to the moved block are aligned adjacent to the moved block,
 * and empty spacer padding (due to EOF differences) appears at the bottom.
 */
export const buildTrailingContextRows = (
  sourceLines: readonly ContextLineEntry[],
  targetLines: readonly ContextLineEntry[],
): MoveContextRow[] => {
  const sLen = sourceLines.length;
  const tLen = targetLines.length;
  const maxLen = Math.max(sLen, tLen);
  if (maxLen === 0) return [];

  const rows: MoveContextRow[] = [];
  for (let k = 0; k < maxLen; k++) {
    const src = k < sLen ? sourceLines[k]! : null;
    const tgt = k < tLen ? targetLines[k]! : null;

    rows.push({
      sourceLineNumber: src?.line ?? null,
      sourceText: src?.text ?? null,
      targetLineNumber: tgt?.line ?? null,
      targetText: tgt?.text ?? null,
      status: "context",
      isContext: true,
    });
  }
  return rows;
};

/**
 * Constrains a line or shift-click range to the original move boundary.
 */
export const clampLineMarkRange = (
  side: Side,
  move: CodeMove,
  line: number,
  anchorLine: number | null,
): { start: number; end: number } => {
  const loc = side === "LEFT" ? move.source : move.target;
  const minLine = loc.startLine + (loc.startColumn !== undefined ? 1 : 0);
  const maxLine = loc.endLine - (loc.endColumn !== undefined ? 1 : 0);

  if (maxLine < minLine) {
    return { start: 0, end: -1 };
  }

  const clampedLine = Math.max(minLine, Math.min(maxLine, line));
  if (anchorLine === null) {
    return { start: clampedLine, end: clampedLine };
  }
  const clampedAnchor = Math.max(minLine, Math.min(maxLine, anchorLine));
  return {
    start: Math.min(clampedAnchor, clampedLine),
    end: Math.max(clampedAnchor, clampedLine),
  };
};

/**
 * Derives overall loading and error states for a set of context requests.
 */
export const deriveContextStatus = (
  requests: readonly BlobLinesRequest[],
  linesFor: (req: BlobLinesRequest) => BlobLinesState,
): { isLoading: boolean; hasError: boolean } => {
  if (requests.length === 0) return { isLoading: false, hasError: false };
  let isLoading = false;
  let hasError = false;
  for (const req of requests) {
    const st = linesFor(req);
    if (st.status === "loading") isLoading = true;
    else if (st.status === "failed") hasError = true;
  }
  return { isLoading, hasError };
};
