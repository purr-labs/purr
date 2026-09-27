import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { CodeMove, Side } from "@purr/api-types";
import { ArrowRightLeft, Check } from "lucide-react";
import { jumpToMoveLocation } from "../actions.ts";
import * as actions from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { useFocusTrap } from "../lib/focusTrap.ts";
import {
  buildContextLineRequests,
  buildLeadingContextRows,
  buildTrailingContextRows,
  clampLineMarkRange,
  deriveContextStatus,
  extractLinesFromState,
  findFirstVisibleRowAnchor,
  restoreScrollAnchor,
  splitContextRequests,
} from "../lib/moveContext.ts";
import {
  cleanupGutterDrag,
  consumeGutterClickSuppression,
  gutterGestureProps,
} from "../lib/gutterDrag.ts";
import { inSelection } from "../lib/lineSelection.ts";
import { alignMoveLines, getMoveGroup, isGroupMove } from "../lib/movedCode.ts";
import { splitLineForMove } from "../lib/movePartial.ts";
import { deriveMoveCoverage, markBothSidesReviewed } from "../lib/moveReview.ts";
import { renderPairHtml } from "../lib/pairHighlight.ts";
import { useBlobLines, useMarks, useMoveComparison, useMoves, useSession } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { Spinner } from "./Spinner.tsx";
import styles from "./MoveComparison.module.css";

const PARTIAL_LINE_MARK_REASON = "Only part of this line moved — review it in the file diff.";

const stopNonGutterMouseEnter = (e: React.MouseEvent): void => {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (!target?.closest("td.num")) {
    e.stopPropagation();
  }
};

interface MoveComparisonGutterCellProps {
  path: string;
  side: Side;
  line: number | null;
  tone: string;
  hasMovedNumLeft?: boolean;
  isCovered: boolean;
  isPartial: boolean;
  isDraggable: boolean;
  onToggleLine: (shiftKey: boolean) => void;
  gutterProps?: ReturnType<typeof gutterGestureProps>;
}

const MoveComparisonGutterCell = ({
  path,
  side,
  line,
  tone,
  hasMovedNumLeft,
  isCovered,
  isPartial,
  isDraggable,
  onToggleLine,
  gutterProps,
}: MoveComparisonGutterCellProps): ReactNode => {
  const selected = useUi(
    (state) => isDraggable && line !== null && inSelection(state.lineSelection, path, side, line),
  );

  return (
    <td
      className={`num ${tone} ${line === null ? "empty" : ""} ${hasMovedNumLeft ? styles.movedNumLeft : ""} ${selected ? `${styles.rangeSelected} range-selected` : ""}`}
      data-side={side}
      data-reviewed={isCovered ? "true" : undefined}
      data-line-key={line !== null ? `${side}:${line}` : undefined}
      {...gutterProps}
    >
      {line !== null && (
        <>
          <span className="line-actions">
            <button
              type="button"
              disabled={isPartial}
              className={`comment-button mark-button${isCovered ? " covered reviewed" : ""}`}
              aria-label={
                isPartial
                  ? PARTIAL_LINE_MARK_REASON
                  : isCovered
                    ? "Unmark line reviewed"
                    : "Mark line reviewed"
              }
              title={
                isPartial
                  ? PARTIAL_LINE_MARK_REASON
                  : isCovered
                    ? "Unmark line reviewed"
                    : "Mark line reviewed"
              }
              onClick={(e) => {
                if (isPartial || consumeGutterClickSuppression()) return;
                e.stopPropagation();
                onToggleLine(e.shiftKey);
              }}
              onPointerDown={(e) => {
                e.stopPropagation();
                gutterProps?.onPointerDown(e);
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                gutterProps?.onMouseDown(e);
              }}
            >
              <Check size={11} strokeWidth={2.6} aria-hidden="true" />
            </button>
          </span>
          {line}
        </>
      )}
    </td>
  );
};

export interface MoveComparisonProps {
  move: CodeMove;
  expectedBase: string;
  expectedHead: string;
  onClose: () => void;
  opener?: HTMLElement | null;
}

/**
 * An accessible side-by-side modal dialog comparing the source and destination
 * of a detected code move with real line numbers, line alignment, intra-line marks,
 * surrounding context expansion, and independent or atomic review marks.
 * Portaled to document.body to ensure valid DOM outside diff tables and virtualized rows.
 */
export const MoveComparison = ({
  move,
  expectedBase,
  expectedHead,
  onClose,
  opener,
}: MoveComparisonProps): ReactNode => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(opener ?? null);
  const markBothCheckboxRef = useRef<HTMLInputElement | null>(null);
  const leftAnchorRef = useRef<number | null>(null);
  const rightAnchorRef = useRef<number | null>(null);
  const contextGenerationRef = useRef<number>(0);
  const pendingScrollAnchorRef = useRef<{
    generation: number;
    key: string;
    offsetTop: number;
  } | null>(null);

  const [contextLines, setContextLines] = useState<number>(0);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const scope = useUi((s) => s.scope ?? "head");
  const { data: session } = useSession();
  const { data: marks } = useMarks(scope);

  // Reset context expansion and pending anchor whenever the move, scope, or revisions change
  useEffect(() => {
    pendingScrollAnchorRef.current = null;
    setContextLines(0);
  }, [move.id, expectedBase, expectedHead, scope]);

  // Direct user scroll gestures immediately cancel in-flight correction per AGENTS.md Invariant 2
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    const cancelCorrection = (): void => {
      pendingScrollAnchorRef.current = null;
    };
    el.addEventListener("wheel", cancelCorrection, { passive: true });
    el.addEventListener("touchstart", cancelCorrection, { passive: true });
    el.addEventListener("pointerdown", cancelCorrection, { passive: true });
    return () => {
      el.removeEventListener("wheel", cancelCorrection);
      el.removeEventListener("touchstart", cancelCorrection);
      el.removeEventListener("pointerdown", cancelCorrection);
    };
  }, []);

  const movesQuery = useMoves();
  const allMoves = movesQuery.data?.moves;
  const isGroup = isGroupMove(move);

  const coverage = useMemo(
    () => deriveMoveCoverage(move, session, marks, scope, allMoves),
    [move, session, marks, scope, allMoves],
  );

  useLayoutEffect(() => {
    if (markBothCheckboxRef.current) {
      markBothCheckboxRef.current.indeterminate = coverage.state === "partial";
    }
  }, [coverage.state]);

  // Record activeElement on mount if opener wasn't provided, and restore focus on close with preventScroll: true
  useEffect(() => {
    if (!openerRef.current && document.activeElement instanceof HTMLElement) {
      openerRef.current = document.activeElement;
    }
    const closeBtn = dialogRef.current?.querySelector<HTMLElement>("button[aria-label='Close']");
    closeBtn?.focus({ preventScroll: true });

    return () => {
      cleanupGutterDrag();
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus({ preventScroll: true });
      }
    };
  }, []);

  const handleClose = (): void => {
    cleanupGutterDrag();
    if (openerRef.current && document.contains(openerRef.current)) {
      openerRef.current.focus({ preventScroll: true });
    }
    onClose();
  };

  // Escape key dismiss stack
  useEffect(() => {
    return pushDismissible(handleClose);
  }, [handleClose]);

  // Focus trap inside the dialog
  useFocusTrap(dialogRef, true);

  const query = useMoveComparison(move.id, expectedBase, expectedHead);

  const language = useMemo(
    () => languageFor(move.target.path || move.source.path),
    [move.target.path, move.source.path],
  );

  const lineRequests = useMemo(
    () => buildContextLineRequests(move, expectedBase, expectedHead, contextLines),
    [move, expectedBase, expectedHead, contextLines],
  );

  const linesFor = useBlobLines(lineRequests);

  const contextStatus = useMemo(
    () => deriveContextStatus(lineRequests, linesFor),
    [lineRequests, linesFor],
  );

  const endpoints = useMemo(
    () => splitContextRequests(move, expectedBase, expectedHead, lineRequests),
    [move, expectedBase, expectedHead, lineRequests],
  );

  const leadingRows = useMemo(() => {
    if (contextLines === 0) return [];
    const srcLines = endpoints.sourceLeading
      ? extractLinesFromState(linesFor(endpoints.sourceLeading))
      : [];
    const tgtLines = endpoints.targetLeading
      ? extractLinesFromState(linesFor(endpoints.targetLeading))
      : [];
    return buildLeadingContextRows(srcLines, tgtLines);
  }, [contextLines, endpoints.sourceLeading, endpoints.targetLeading, linesFor]);

  const trailingRows = useMemo(() => {
    if (contextLines === 0) return [];
    const srcLines = endpoints.sourceTrailing
      ? extractLinesFromState(linesFor(endpoints.sourceTrailing))
      : [];
    const tgtLines = endpoints.targetTrailing
      ? extractLinesFromState(linesFor(endpoints.targetTrailing))
      : [];
    return buildTrailingContextRows(srcLines, tgtLines);
  }, [contextLines, endpoints.sourceTrailing, endpoints.targetTrailing, linesFor]);

  const movedRows = useMemo(() => {
    if (!query.data) return [];
    const pairs = alignMoveLines(
      query.data.sourceLines,
      query.data.targetLines,
      move.source.startLine,
      move.target.startLine,
    );
    return pairs.map((pair) => ({
      ...pair,
      isContext: false as const,
    }));
  }, [query.data, move.source.startLine, move.target.startLine]);

  const allRows = useMemo(() => {
    return [...leadingRows, ...movedRows, ...trailingRows];
  }, [leadingRows, movedRows, trailingRows]);

  const isLeadingSettled =
    (!endpoints.sourceLeading || linesFor(endpoints.sourceLeading).status !== "loading") &&
    (!endpoints.targetLeading || linesFor(endpoints.targetLeading).status !== "loading");

  const handleSetContext = (newContextLines: number): void => {
    const nextGen = ++contextGenerationRef.current;
    if (bodyRef.current && bodyRef.current.scrollTop > 0) {
      const anchor = findFirstVisibleRowAnchor(bodyRef.current);
      if (anchor) {
        pendingScrollAnchorRef.current = {
          generation: nextGen,
          key: anchor.key,
          offsetTop: anchor.offsetTop,
        };
      } else {
        pendingScrollAnchorRef.current = null;
      }
    } else {
      pendingScrollAnchorRef.current = null;
    }
    setContextLines(newContextLines);
  };

  useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current;
    if (!anchor || !bodyRef.current) return;

    if (anchor.generation !== contextGenerationRef.current) {
      pendingScrollAnchorRef.current = null;
      return;
    }

    if (!isLeadingSettled) return;

    // The comparison's own scroller, not the diff pane.
    const body = bodyRef.current;
    restoreScrollAnchor(body, anchor, (delta) => {
      body.scrollTop += delta;
    });
    pendingScrollAnchorRef.current = null;
  }, [allRows, isLeadingSettled]);

  const handleToggleBoth = async (): Promise<void> => {
    if (coverage.totalLines === 0 || !expectedBase || !expectedHead) return;
    setMutationError(null);
    try {
      await markBothSidesReviewed({
        move,
        session,
        marks,
        scope,
        expectedBase,
        expectedHead,
        allMoves,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMutationError(`Mark failed: ${msg}`);
    }
  };

  const handleToggleLine = async (
    side: Side,
    line: number,
    shiftKey: boolean,
    isCovered: boolean,
  ): Promise<void> => {
    const loc = side === "LEFT" ? move.source : move.target;
    const isStartPartial = loc.startColumn !== undefined && line === loc.startLine;
    const isEndPartial = loc.endColumn !== undefined && line === loc.endLine;
    if (isStartPartial || isEndPartial) return;

    const minLine = side === "LEFT" ? move.source.startLine : move.target.startLine;
    const maxLine = side === "LEFT" ? move.source.endLine : move.target.endLine;
    if (line < minLine || line > maxLine) return;

    setMutationError(null);
    try {
      const anchor = side === "LEFT" ? leftAnchorRef.current : rightAnchorRef.current;
      const path = side === "LEFT" ? coverage.source.canonicalPath : coverage.target.canonicalPath;
      if (!shiftKey || anchor === null) {
        if (side === "LEFT") leftAnchorRef.current = line;
        else rightAnchorRef.current = line;
      }
      const { start, end } = clampLineMarkRange(side, move, line, shiftKey ? anchor : null);
      const on = !isCovered;
      await actions.batchSetMarks([{ path, side, start, end, on }], {
        expectedBase,
        expectedHead,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMutationError(`Mark failed: ${msg}`);
    }
  };

  const minSourceLine = move.source.startLine + (move.source.startColumn !== undefined ? 1 : 0);
  const maxSourceLine = move.source.endLine - (move.source.endColumn !== undefined ? 1 : 0);

  const minTargetLine = move.target.startLine + (move.target.startColumn !== undefined ? 1 : 0);
  const maxTargetLine = move.target.endLine - (move.target.endColumn !== undefined ? 1 : 0);

  const canDragSourceLine = useCallback(
    (l: number): boolean => l >= minSourceLine && l <= maxSourceLine,
    [minSourceLine, maxSourceLine],
  );

  const canDragTargetLine = useCallback(
    (l: number): boolean => l >= minTargetLine && l <= maxTargetLine,
    [minTargetLine, maxTargetLine],
  );

  const handleGutterDragCommit = useCallback(
    async (result: { path: string; side: Side; start: number; end: number; intent: boolean }) => {
      setMutationError(null);
      const { path, side, start: rawStart, end: rawEnd, intent } = result;
      const minLine = side === "LEFT" ? minSourceLine : minTargetLine;
      const maxLine = side === "LEFT" ? maxSourceLine : maxTargetLine;
      if (maxLine < minLine) return;

      const { start, end } = clampLineMarkRange(side, move, rawStart, rawEnd);
      if (end < start) return;

      try {
        await actions.batchSetMarks([{ path, side, start, end, on: intent }], {
          expectedBase,
          expectedHead,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMutationError(`Mark failed: ${msg}`);
      }
    },
    [move, minSourceLine, maxSourceLine, minTargetLine, maxTargetLine, expectedBase, expectedHead],
  );

  const dialogContent = (
    <div
      className="move-comparison-backdrop"
      onClick={handleClose}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseOver={(e) => e.stopPropagation()}
      onMouseEnter={stopNonGutterMouseEnter}
    >
      <div
        ref={dialogRef}
        className="move-comparison-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onMouseOver={(e) => e.stopPropagation()}
        onMouseEnter={stopNonGutterMouseEnter}
      >
        <header className="move-comparison-header">
          <div className="move-comparison-title-row">
            <div className="move-comparison-title-group">
              <h3 id={titleId} className="move-comparison-title">
                Code Move Comparison
              </h3>
              <span className={`move-badge move-badge-${move.kind}`}>
                {move.kind === "exact" ? "Moved unchanged" : "Moved with changes"}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div className={styles.contextControls}>
                <span className={styles.contextSeg} role="group" aria-label="Surrounding context">
                  <button
                    type="button"
                    className={contextLines === 0 ? styles.on : ""}
                    aria-pressed={contextLines === 0}
                    onClick={() => handleSetContext(0)}
                  >
                    Move only
                  </button>
                  <button
                    type="button"
                    className={contextLines === 3 ? styles.on : ""}
                    aria-pressed={contextLines === 3}
                    onClick={() => handleSetContext(3)}
                  >
                    3 lines
                  </button>
                  <button
                    type="button"
                    className={contextLines === 12 ? styles.on : ""}
                    aria-pressed={contextLines === 12}
                    onClick={() => handleSetContext(12)}
                  >
                    12 lines
                  </button>
                </span>
                <span className={styles.contextSeg} role="group" aria-label="Adjust context">
                  <button
                    type="button"
                    disabled={contextLines === 0}
                    onClick={() =>
                      handleSetContext(
                        contextLines <= 3
                          ? 0
                          : contextLines <= 12
                            ? 3
                            : contextLines <= 24
                              ? 12
                              : contextLines - 12,
                      )
                    }
                    aria-label="Less context"
                    title="Less context"
                  >
                    -
                  </button>
                  <button
                    type="button"
                    disabled={contextLines >= 100}
                    onClick={() =>
                      handleSetContext(
                        contextLines === 0
                          ? 3
                          : contextLines === 3
                            ? 12
                            : Math.min(100, contextLines + 12),
                      )
                    }
                    aria-label="More context"
                    title="More context"
                  >
                    +
                  </button>
                </span>
                {contextLines > 12 && (
                  <span className={styles.contextBadge}>{contextLines} lines</span>
                )}
                {contextStatus.isLoading && (
                  <span className={styles.contextLoading} role="status">
                    <Spinner />
                  </span>
                )}
              </div>
              {(() => {
                const isRevisionsUnavailable = !expectedBase || !expectedHead;
                const isMarkBothDisabled = coverage.totalLines === 0 || isRevisionsUnavailable;
                const markBothReason = isRevisionsUnavailable
                  ? "Review marks are not ready yet"
                  : coverage.totalLines === 0
                    ? "Only partial lines moved — review them in the file diff"
                    : undefined;
                const group = getMoveGroup(move);
                const groupLabel =
                  group?.groupRole === "target"
                    ? "Mark consolidation reviewed"
                    : "Mark all copies reviewed";
                return (
                  <label
                    className={`${styles.markBoth} ${isMarkBothDisabled ? styles.markBothDisabled : ""}`}
                    title={markBothReason}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <input
                      ref={markBothCheckboxRef}
                      type="checkbox"
                      disabled={isMarkBothDisabled}
                      checked={coverage.state === "checked"}
                      onChange={(e) => {
                        e.stopPropagation();
                        if (isMarkBothDisabled) return;
                        void handleToggleBoth();
                      }}
                      aria-label={
                        markBothReason ?? (isGroup ? groupLabel : "Mark both sides reviewed")
                      }
                    />
                    <span>{isGroup ? groupLabel : "Mark both sides reviewed"}</span>
                  </label>
                );
              })()}
              <button
                type="button"
                className="move-comparison-close-btn"
                aria-label="Close"
                onClick={handleClose}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
              >
                ×
              </button>
            </div>
          </div>
          {mutationError && (
            <div className={styles.errorBanner} role="alert">
              <span>{mutationError}</span>
              <button
                type="button"
                className="move-comparison-close-btn"
                aria-label="Dismiss error"
                onClick={() => setMutationError(null)}
              >
                ×
              </button>
            </div>
          )}
          {contextStatus.hasError && (
            <div className={styles.contextErrorBanner} role="alert">
              <span>Failed to load surrounding context.</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void queryClient.resetQueries({
                    queryKey: ["lines"],
                    predicate: (q) => q.state.status === "error",
                  });
                }}
              >
                Retry
              </button>
            </div>
          )}
          <div className="move-comparison-subhead">
            <div className="move-comparison-endpoint">
              <span className="endpoint-label">Source:</span>
              <span className="endpoint-path" title={move.source.path}>
                {move.source.path}
              </span>
              <span className="endpoint-range">
                L{move.source.startLine}–L{move.source.endLine}
              </span>
              <button
                type="button"
                className="btn btn-sm move-jump-btn"
                onClick={() => {
                  openerRef.current = null;
                  jumpToMoveLocation(move.source, "LEFT");
                  onClose();
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
              >
                Go to source
              </button>
            </div>
            <div className="move-comparison-endpoint">
              <span className="endpoint-label">Destination:</span>
              <span className="endpoint-path" title={move.target.path}>
                {move.target.path}
              </span>
              <span className="endpoint-range">
                L{move.target.startLine}–L{move.target.endLine}
              </span>
              <button
                type="button"
                className="btn btn-sm move-jump-btn"
                onClick={() => {
                  openerRef.current = null;
                  jumpToMoveLocation(move.target, "RIGHT");
                  onClose();
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
              >
                Go to destination
              </button>
            </div>
          </div>
        </header>

        <div ref={bodyRef} className="move-comparison-body">
          {query.isPending && (
            <div className="move-comparison-status" role="status">
              <Spinner /> Loading comparison…
            </div>
          )}
          {query.isError && (
            <div className="move-comparison-status error" role="alert">
              Comparison is stale (revisions changed) or unavailable. Please refresh or close.
            </div>
          )}
          {query.data && (
            <div className="move-comparison-table-wrap">
              <table className="diff-table split move-comparison-table">
                <colgroup>
                  <col style={{ width: 48 }} />
                  <col />
                  <col style={{ width: 48 }} />
                  <col />
                </colgroup>
                <thead>
                  <tr>
                    <th colSpan={2} className="move-table-head source">
                      {move.source.path} (L{move.source.startLine}–L{move.source.endLine})
                    </th>
                    <th colSpan={2} className="move-table-head target">
                      {move.target.path} (L{move.target.startLine}–L{move.target.endLine})
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {leadingRows.map((pair, index) => {
                    const leftHtml =
                      pair.sourceText !== null ? highlight(pair.sourceText, language) : null;
                    const rightHtml =
                      pair.targetText !== null ? highlight(pair.targetText, language) : null;

                    return (
                      <tr
                        key={`ctx-lead-${index}`}
                        className="move-compare-row context"
                        data-left-key={
                          pair.sourceLineNumber !== null
                            ? `LEFT:${pair.sourceLineNumber}`
                            : undefined
                        }
                        data-right-key={
                          pair.targetLineNumber !== null
                            ? `RIGHT:${pair.targetLineNumber}`
                            : undefined
                        }
                      >
                        <td
                          className={`num ${pair.sourceLineNumber === null ? "empty" : ""}`}
                          data-side="LEFT"
                          data-line-key={
                            pair.sourceLineNumber !== null
                              ? `LEFT:${pair.sourceLineNumber}`
                              : undefined
                          }
                        >
                          {pair.sourceLineNumber !== null && pair.sourceLineNumber}
                        </td>
                        <td
                          className={`code ${pair.sourceText === null ? "empty" : ""}`}
                          data-side="LEFT"
                        >
                          {leftHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: leftHtml }} />
                            </div>
                          )}
                        </td>
                        <td
                          className={`num ${pair.targetLineNumber === null ? "empty" : ""}`}
                          data-side="RIGHT"
                          data-line-key={
                            pair.targetLineNumber !== null
                              ? `RIGHT:${pair.targetLineNumber}`
                              : undefined
                          }
                        >
                          {pair.targetLineNumber !== null && pair.targetLineNumber}
                        </td>
                        <td
                          className={`code ${pair.targetText === null ? "empty" : ""}`}
                          data-side="RIGHT"
                        >
                          {rightHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: rightHtml }} />
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {movedRows.length > 0 && (
                    <tr
                      key="move-boundary-start"
                      className={`${styles.boundaryRow} move-boundary-row move-boundary-start`}
                      data-boundary="start"
                    >
                      <td colSpan={4} className={styles.boundaryStartCell}>
                        <div className={styles.boundaryContent}>
                          <ArrowRightLeft size={12} strokeWidth={2.2} aria-hidden="true" />
                          <span className={styles.boundaryLabel}>Moved block</span>
                          <span className={styles.boundaryDetail}>
                            ({move.kind === "exact" ? "unchanged" : "with changes"})
                          </span>
                        </div>
                      </td>
                    </tr>
                  )}
                  {movedRows.map((pair) => {
                    const srcSplit =
                      pair.sourceText !== null && pair.sourceLineNumber !== null
                        ? splitLineForMove(pair.sourceText, pair.sourceLineNumber, move.source)
                        : null;
                    const tgtSplit =
                      pair.targetText !== null && pair.targetLineNumber !== null
                        ? splitLineForMove(pair.targetText, pair.targetLineNumber, move.target)
                        : null;

                    const movedSrc = srcSplit ? srcSplit.moved : pair.sourceText;
                    const movedTgt = tgtSplit ? tgtSplit.moved : pair.targetText;

                    let movedLeftHtml: string | null = null;
                    let movedRightHtml: string | null = null;

                    if (pair.status === "unchanged") {
                      movedLeftHtml = movedSrc !== null ? highlight(movedSrc, language) : null;
                      movedRightHtml = movedTgt !== null ? highlight(movedTgt, language) : null;
                    } else if (pair.status === "edited") {
                      if (movedSrc !== null && movedTgt !== null) {
                        const rendered = renderPairHtml(
                          movedSrc,
                          movedTgt,
                          highlight(movedSrc, language),
                          highlight(movedTgt, language),
                        );
                        movedLeftHtml = rendered.oldHtml;
                        movedRightHtml = rendered.newHtml;
                      } else {
                        movedLeftHtml = movedSrc !== null ? highlight(movedSrc, language) : null;
                        movedRightHtml = movedTgt !== null ? highlight(movedTgt, language) : null;
                      }
                    } else if (pair.status === "added") {
                      movedLeftHtml = null;
                      movedRightHtml = movedTgt !== null ? highlight(movedTgt, language) : null;
                    } else if (pair.status === "deleted") {
                      movedLeftHtml = movedSrc !== null ? highlight(movedSrc, language) : null;
                      movedRightHtml = null;
                    }

                    const srcPrefixHtml =
                      srcSplit?.isPartial && srcSplit.prefix.length > 0
                        ? highlight(srcSplit.prefix, language)
                        : null;
                    const srcSuffixHtml =
                      srcSplit?.isPartial && srcSplit.suffix.length > 0
                        ? highlight(srcSplit.suffix, language)
                        : null;

                    const tgtPrefixHtml =
                      tgtSplit?.isPartial && tgtSplit.prefix.length > 0
                        ? highlight(tgtSplit.prefix, language)
                        : null;
                    const tgtSuffixHtml =
                      tgtSplit?.isPartial && tgtSplit.suffix.length > 0
                        ? highlight(tgtSplit.suffix, language)
                        : null;

                    const leftTone =
                      pair.status === "deleted" ? "del" : pair.status === "edited" ? "del" : "";
                    const rightTone =
                      pair.status === "added" ? "add" : pair.status === "edited" ? "add" : "";

                    const isSourceCovered =
                      pair.sourceLineNumber !== null &&
                      coverage.source.coveredLines.has(pair.sourceLineNumber);
                    const isTargetCovered =
                      pair.targetLineNumber !== null &&
                      coverage.target.coveredLines.has(pair.targetLineNumber);

                    const isSourcePartial = srcSplit?.isPartial ?? false;
                    const isTargetPartial = tgtSplit?.isPartial ?? false;

                    const hasMovedNumLeft = !srcSplit?.isStartPartial;
                    const hasMovedCodeRight = !tgtSplit?.isEndPartial;

                    const isSourceDraggable =
                      pair.sourceLineNumber !== null && canDragSourceLine(pair.sourceLineNumber);
                    const sourceGutterProps = isSourceDraggable
                      ? gutterGestureProps(
                          coverage.source.canonicalPath,
                          "LEFT",
                          pair.sourceLineNumber!,
                          {
                            source: "mark",
                            intent: !isSourceCovered,
                            onCommit: handleGutterDragCommit,
                            canDragLine: canDragSourceLine,
                            isolateSide: true,
                          },
                        )
                      : undefined;

                    const isTargetDraggable =
                      pair.targetLineNumber !== null && canDragTargetLine(pair.targetLineNumber);
                    const targetGutterProps = isTargetDraggable
                      ? gutterGestureProps(
                          coverage.target.canonicalPath,
                          "RIGHT",
                          pair.targetLineNumber!,
                          {
                            source: "mark",
                            intent: !isTargetCovered,
                            onCommit: handleGutterDragCommit,
                            canDragLine: canDragTargetLine,
                            isolateSide: true,
                          },
                        )
                      : undefined;

                    return (
                      <tr
                        key={`move-${pair.sourceLineNumber ?? "s"}-${pair.targetLineNumber ?? "t"}`}
                        className={`move-compare-row ${pair.status}`}
                        data-left-key={
                          pair.sourceLineNumber !== null
                            ? `LEFT:${pair.sourceLineNumber}`
                            : undefined
                        }
                        data-right-key={
                          pair.targetLineNumber !== null
                            ? `RIGHT:${pair.targetLineNumber}`
                            : undefined
                        }
                      >
                        <MoveComparisonGutterCell
                          path={coverage.source.canonicalPath}
                          side="LEFT"
                          line={pair.sourceLineNumber}
                          tone={leftTone}
                          hasMovedNumLeft={hasMovedNumLeft}
                          isCovered={isSourceCovered}
                          isPartial={isSourcePartial}
                          isDraggable={isSourceDraggable}
                          onToggleLine={(shiftKey) => {
                            if (pair.sourceLineNumber !== null) {
                              void handleToggleLine(
                                "LEFT",
                                pair.sourceLineNumber,
                                shiftKey,
                                isSourceCovered,
                              );
                            }
                          }}
                          gutterProps={sourceGutterProps}
                        />
                        <td
                          className={`code ${leftTone} ${pair.sourceText === null ? "empty" : ""}`}
                          data-side="LEFT"
                          data-reviewed={isSourceCovered ? "true" : undefined}
                        >
                          {!srcSplit?.isPartial ? (
                            movedLeftHtml !== null && (
                              <div className="code-body">
                                <span dangerouslySetInnerHTML={{ __html: movedLeftHtml }} />
                              </div>
                            )
                          ) : (
                            <div className="code-body">
                              {srcPrefixHtml && (
                                <span
                                  className={`${styles.survivingCode} move-surviving-code move-surviving-prefix`}
                                  data-surviving-text="prefix"
                                  dangerouslySetInnerHTML={{ __html: srcPrefixHtml }}
                                />
                              )}
                              {movedLeftHtml !== null && (
                                <span
                                  className={`${styles.movedSlice} move-slice${srcSplit.isStartPartial ? ` ${styles.sliceStart}` : ""}${srcSplit.isEndPartial ? ` ${styles.sliceEnd}` : ""}`}
                                  data-moved-slice=""
                                  dangerouslySetInnerHTML={{ __html: movedLeftHtml }}
                                />
                              )}
                              {srcSuffixHtml && (
                                <span
                                  className={`${styles.survivingCode} move-surviving-code move-surviving-suffix`}
                                  data-surviving-text="suffix"
                                  dangerouslySetInnerHTML={{ __html: srcSuffixHtml }}
                                />
                              )}
                            </div>
                          )}
                        </td>
                        <MoveComparisonGutterCell
                          path={coverage.target.canonicalPath}
                          side="RIGHT"
                          line={pair.targetLineNumber}
                          tone={rightTone}
                          isCovered={isTargetCovered}
                          isPartial={isTargetPartial}
                          isDraggable={isTargetDraggable}
                          onToggleLine={(shiftKey) => {
                            if (pair.targetLineNumber !== null) {
                              void handleToggleLine(
                                "RIGHT",
                                pair.targetLineNumber,
                                shiftKey,
                                isTargetCovered,
                              );
                            }
                          }}
                          gutterProps={targetGutterProps}
                        />
                        <td
                          className={`code ${rightTone} ${pair.targetText === null ? "empty" : ""} ${hasMovedCodeRight ? styles.movedCodeRight : ""}`}
                          data-side="RIGHT"
                          data-reviewed={isTargetCovered ? "true" : undefined}
                        >
                          {!tgtSplit?.isPartial ? (
                            movedRightHtml !== null && (
                              <div className="code-body">
                                <span dangerouslySetInnerHTML={{ __html: movedRightHtml }} />
                              </div>
                            )
                          ) : (
                            <div className="code-body">
                              {tgtPrefixHtml && (
                                <span
                                  className={`${styles.survivingCode} move-surviving-code move-surviving-prefix`}
                                  data-surviving-text="prefix"
                                  dangerouslySetInnerHTML={{ __html: tgtPrefixHtml }}
                                />
                              )}
                              {movedRightHtml !== null && (
                                <span
                                  className={`${styles.movedSlice} move-slice${tgtSplit.isStartPartial ? ` ${styles.sliceStart}` : ""}${tgtSplit.isEndPartial ? ` ${styles.sliceEnd}` : ""}`}
                                  data-moved-slice=""
                                  dangerouslySetInnerHTML={{ __html: movedRightHtml }}
                                />
                              )}
                              {tgtSuffixHtml && (
                                <span
                                  className={`${styles.survivingCode} move-surviving-code move-surviving-suffix`}
                                  data-surviving-text="suffix"
                                  dangerouslySetInnerHTML={{ __html: tgtSuffixHtml }}
                                />
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {movedRows.length > 0 && (
                    <tr
                      key="move-boundary-end"
                      className={`${styles.boundaryRow} move-boundary-row move-boundary-end`}
                      data-boundary="end"
                    >
                      <td colSpan={4} className={styles.boundaryEndCell}>
                        <div className={styles.boundaryContent}>
                          <span className={styles.boundaryLabel}>End of moved block</span>
                        </div>
                      </td>
                    </tr>
                  )}
                  {trailingRows.map((pair, index) => {
                    const leftHtml =
                      pair.sourceText !== null ? highlight(pair.sourceText, language) : null;
                    const rightHtml =
                      pair.targetText !== null ? highlight(pair.targetText, language) : null;

                    return (
                      <tr
                        key={`ctx-trail-${index}`}
                        className="move-compare-row context"
                        data-left-key={
                          pair.sourceLineNumber !== null
                            ? `LEFT:${pair.sourceLineNumber}`
                            : undefined
                        }
                        data-right-key={
                          pair.targetLineNumber !== null
                            ? `RIGHT:${pair.targetLineNumber}`
                            : undefined
                        }
                      >
                        <td
                          className={`num ${pair.sourceLineNumber === null ? "empty" : ""}`}
                          data-side="LEFT"
                          data-line-key={
                            pair.sourceLineNumber !== null
                              ? `LEFT:${pair.sourceLineNumber}`
                              : undefined
                          }
                        >
                          {pair.sourceLineNumber !== null && pair.sourceLineNumber}
                        </td>
                        <td
                          className={`code ${pair.sourceText === null ? "empty" : ""}`}
                          data-side="LEFT"
                        >
                          {leftHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: leftHtml }} />
                            </div>
                          )}
                        </td>
                        <td
                          className={`num ${pair.targetLineNumber === null ? "empty" : ""}`}
                          data-side="RIGHT"
                          data-line-key={
                            pair.targetLineNumber !== null
                              ? `RIGHT:${pair.targetLineNumber}`
                              : undefined
                          }
                        >
                          {pair.targetLineNumber !== null && pair.targetLineNumber}
                        </td>
                        <td
                          className={`code ${pair.targetText === null ? "empty" : ""}`}
                          data-side="RIGHT"
                        >
                          {rightHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: rightHtml }} />
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(dialogContent, document.body)
    : dialogContent;
};
