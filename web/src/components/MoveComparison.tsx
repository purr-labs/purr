import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { isArea } from "../queries/keys.ts";
import type {
  CodeMove,
  DiffFile,
  DiffHunk,
  DiffLine,
  MarkChange,
  MovedSinceReview,
  Side,
} from "@purr/api-types";
import { ArrowRightLeft, Check, X } from "lucide-react";
import { FoldIcon, UnfoldIcon } from "./icons.tsx";
import { jumpToMoveLocation } from "../actions.ts";
import * as actions from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { useDismissible } from "../lib/dismissStack.ts";
import { useFocusTrap } from "../lib/focusTrap.ts";
import { sliceHtml } from "../lib/markRanges.ts";
import { lineHtml, useBlobHighlight } from "../lib/useBlobHighlight.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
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
import { getMoveGroup, isGroupMove, layoutMoveLines } from "../lib/movedCode.ts";
import { splitLineForMove } from "../lib/movePartial.ts";
import { deriveMoveCoverage, markBothSidesReviewed } from "../lib/moveReview.ts";
import { toggleOn } from "../lib/reviewProgress.ts";
import { parseScope } from "../lib/scope.ts";
import { markedLineHtml } from "../lib/pairHighlight.ts";
import {
  cachedDiff,
  diffQuery,
  invalidateMovedSinceReview,
  SNIPPET_CONTEXT,
  useBlobLines,
  useMarks,
  useMoveComparison,
  useMovedSinceReview,
  useMovedSinceReviewComparison,
  useMoves,
  useSession,
} from "../queries.ts";
import { useUi } from "../store.ts";
import { Spinner } from "./Spinner.tsx";
import { formatSymbolMoveBadge } from "./MoveMarkers.tsx";
import styles from "./MoveComparison.module.css";

const PARTIAL_LINE_MARK_REASON = "Only part of this line moved — review it in the file diff.";

const stopNonGutterMouseEnter = (e: React.MouseEvent): void => {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (!target?.closest("td")?.classList.contains("num")) {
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

export type ComparisonSource =
  | { kind: "move"; move: CodeMove; expectedBase: string; expectedHead: string }
  | { kind: "sinceReview"; witness: MovedSinceReview };

export interface MoveComparisonProps {
  source?: ComparisonSource;
  move?: CodeMove;
  expectedBase?: string;
  expectedHead?: string;
  witness?: MovedSinceReview;
  onClose: () => void;
  opener?: HTMLElement | null;
}

/**
 * An accessible side-by-side modal dialog comparing the source and destination
 * of a detected code move with real line numbers, line alignment, intra-line marks,
 * surrounding context expansion, and independent or atomic review marks.
 * Portaled to document.body to ensure valid DOM outside diff tables and virtualized rows.
 */
export const MoveComparison = (props: MoveComparisonProps): ReactNode => {
  const client = useQueryClient();
  const { onClose, opener } = props;
  const isSinceReview = Boolean(props.witness || props.source?.kind === "sinceReview");
  const witnessData =
    props.witness ?? (props.source?.kind === "sinceReview" ? props.source.witness : undefined);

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

  const [contextLines, setContextLines] = useState<number>(isSinceReview ? 3 : 0);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const scope = useUi((s) => s.scope ?? "head");
  const pr = useUi((s) => s.pr);
  const { data: session } = useSession();
  const { data: marks } = useMarks(scope);

  const standardQuery = useMoveComparison(
    !isSinceReview
      ? (props.move?.id ?? (props.source?.kind === "move" ? props.source.move.id : null))
      : null,
    !isSinceReview
      ? (props.expectedBase ??
          (props.source?.kind === "move" ? props.source.expectedBase : undefined))
      : undefined,
    !isSinceReview
      ? (props.expectedHead ??
          (props.source?.kind === "move" ? props.source.expectedHead : undefined))
      : undefined,
  );
  const sinceReviewQuery = useMovedSinceReviewComparison(
    isSinceReview ? (witnessData?.id ?? null) : null,
  );
  const query = isSinceReview ? sinceReviewQuery : standardQuery;

  // A 404 from the compare endpoint closes the dialog and refetches
  useEffect(() => {
    if (isSinceReview && query.isError) {
      const err = query.error;
      const is404 =
        typeof err === "object" && err !== null && "status" in err && err.status === 404;
      if (is404) {
        if (pr) invalidateMovedSinceReview(pr, session?.snapshotId);
        onClose();
      }
    }
  }, [isSinceReview, query.isError, query.error, pr, onClose]);

  const fallbackMove: CodeMove = useMemo(
    () => ({
      id: "",
      kind: "exact",
      source: { path: "", startLine: 0, endLine: 0 },
      target: { path: "", startLine: 0, endLine: 0 },
    }),
    [],
  );

  const effectiveMove: CodeMove = useMemo(() => {
    if (isSinceReview && witnessData) {
      return (
        sinceReviewQuery.data?.move ?? {
          id: witnessData.id,
          kind: "exact" as const,
          source: witnessData.source,
          target: witnessData.target,
        }
      );
    }
    return props.move ?? (props.source?.kind === "move" ? props.source.move : fallbackMove);
  }, [
    isSinceReview,
    witnessData,
    sinceReviewQuery.data?.move,
    props.move,
    props.source,
    fallbackMove,
  ]);

  const effectiveBase: string =
    isSinceReview && witnessData
      ? witnessData.reviewedAt
      : (props.expectedBase ?? (props.source?.kind === "move" ? props.source.expectedBase : ""));

  const effectiveHead: string =
    isSinceReview && witnessData
      ? witnessData.comparison.head
      : (props.expectedHead ?? (props.source?.kind === "move" ? props.source.expectedHead : ""));

  const isSameFile = effectiveMove.source.path === effectiveMove.target.path;

  const totalWitnessLines = witnessData
    ? witnessData.source.endLine - witnessData.source.startLine + 1
    : 0;
  const reviewedWitnessCount = witnessData
    ? witnessData.reviewed.reduce((sum, [start, end]) => sum + (end - start + 1), 0)
    : 0;
  const isFullyReviewed = witnessData ? reviewedWitnessCount >= totalWitnessLines : false;
  const shortR = witnessData
    ? (session?.commits.find((c) => c.oid === witnessData.reviewedAt)?.short ??
      witnessData.reviewedAt.slice(0, 7))
    : "";
  const [isBodyExpanded, setIsBodyExpanded] = useState<boolean>(false);

  useEffect(() => {
    setIsBodyExpanded(false);
  }, [witnessData?.id]);

  const isLinePreviouslyReviewed = useCallback(
    (line: number | null): boolean => {
      if (!isSinceReview || !witnessData || line === null) return true;
      return witnessData.reviewed.some(([start, end]) => line >= start && line <= end);
    },
    [isSinceReview, witnessData],
  );

  // Reset context expansion and pending anchor whenever the move, scope, or revisions change
  useEffect(() => {
    pendingScrollAnchorRef.current = null;
    setContextLines(isSinceReview ? 3 : 0);
  }, [effectiveMove.id, effectiveBase, effectiveHead, scope, isSinceReview]);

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
  const isGroup = isGroupMove(effectiveMove);

  const coverage = useMemo(
    () => deriveMoveCoverage(effectiveMove, session, marks, scope, allMoves),
    [effectiveMove, session, marks, scope, allMoves],
  );

  const targetCoveredLines = useMemo(() => {
    if (!isSinceReview || !witnessData) return coverage.target.coveredLines;
    const fileCov = marks?.coverage?.[witnessData.target.path];
    return fileCov ? new Set(fileCov.newLines) : new Set<number>();
  }, [isSinceReview, witnessData, marks, coverage.target.coveredLines]);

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

  useDismissible(true, handleClose);
  useFocusTrap(dialogRef, true);

  const sourceRev = effectiveBase || query.data?.base || "";
  const targetRev = effectiveHead || query.data?.head || "";
  const sourceSide = useMemo(
    () =>
      sourceRev && effectiveMove.source.path
        ? { blob: "", rev: sourceRev, path: effectiveMove.source.path }
        : null,
    [sourceRev, effectiveMove.source.path],
  );
  const targetSide = useMemo(
    () =>
      targetRev && effectiveMove.target.path
        ? { blob: "", rev: targetRev, path: effectiveMove.target.path }
        : null,
    [targetRev, effectiveMove.target.path],
  );
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((s) => s.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const isCommitSurface = commitTarget !== null;
  const highlightRepo = useMemo(
    () => (commitTarget ? { owner: commitTarget.owner, repo: commitTarget.repo } : undefined),
    [commitTarget?.owner, commitTarget?.repo],
  );
  const sourceHighlight = useBlobHighlight(sourceSide, highlightRepo);
  const targetHighlight = useBlobHighlight(targetSide, highlightRepo);

  const lineRequests = useMemo(
    () => buildContextLineRequests(effectiveMove, effectiveBase, effectiveHead, contextLines),
    [effectiveMove, effectiveBase, effectiveHead, contextLines],
  );

  const linesFor = useBlobLines(lineRequests);

  const contextStatus = useMemo(
    () => deriveContextStatus(lineRequests, linesFor),
    [lineRequests, linesFor],
  );

  const endpoints = useMemo(
    () => splitContextRequests(effectiveMove, effectiveBase, effectiveHead, lineRequests),
    [effectiveMove, effectiveBase, effectiveHead, lineRequests],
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

  const hideWhitespace = useUi((state) => state.hideWhitespace);

  const movedRows = useMemo(() => {
    if (!query.data) return [];
    const pairs = layoutMoveLines(
      query.data.sourceLines,
      query.data.targetLines,
      effectiveMove.source.startLine,
      effectiveMove.target.startLine,
      {
        whitespace: hideWhitespace ? "none" : "all",
        sourceLocation: effectiveMove.source,
        targetLocation: effectiveMove.target,
      },
    );
    return pairs.map((pair) => ({
      ...pair,
      isContext: false as const,
    }));
  }, [query.data, effectiveMove.source, effectiveMove.target, hideWhitespace]);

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
    if (coverage.totalLines === 0 || !effectiveBase || !effectiveHead) return;
    setMutationError(null);
    try {
      await markBothSidesReviewed({
        move: effectiveMove,
        session,
        marks,
        scope,
        expectedBase: effectiveBase,
        expectedHead: effectiveHead,
        allMoves,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMutationError(`Mark failed: ${msg}`);
    }
  };

  const handleToggleLine = async (side: Side, line: number, shiftKey: boolean): Promise<void> => {
    const loc = side === "LEFT" ? effectiveMove.source : effectiveMove.target;
    const isStartPartial = loc.startColumn !== undefined && line === loc.startLine;
    const isEndPartial = loc.endColumn !== undefined && line === loc.endLine;
    if (isStartPartial || isEndPartial) return;

    const minLine =
      side === "LEFT" ? effectiveMove.source.startLine : effectiveMove.target.startLine;
    const maxLine = side === "LEFT" ? effectiveMove.source.endLine : effectiveMove.target.endLine;
    if (line < minLine || line > maxLine) return;

    setMutationError(null);
    try {
      const anchor = side === "LEFT" ? leftAnchorRef.current : rightAnchorRef.current;
      const path = side === "LEFT" ? coverage.source.canonicalPath : coverage.target.canonicalPath;
      if (!shiftKey || anchor === null) {
        if (side === "LEFT") leftAnchorRef.current = line;
        else rightAnchorRef.current = line;
      }
      const { start, end } = clampLineMarkRange(
        side,
        effectiveMove,
        line,
        shiftKey ? anchor : null,
      );
      // The toggle rule every review toggle uses (lib/reviewProgress.ts),
      // over the lines the click or shift-click range covers.
      const covered = (side === "LEFT" ? coverage.source : coverage.target).coveredLines;
      let coveredInRange = 0;
      for (let l = start; l <= end; l++) if (covered.has(l)) coveredInRange++;
      const on = toggleOn(coveredInRange, end - start + 1);
      await actions.batchSetMarks([{ path, side, start, end, on }], {
        expectedBase: effectiveBase,
        expectedHead: effectiveHead,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMutationError(`Mark failed: ${msg}`);
    }
  };

  const minSourceLine =
    effectiveMove.source.startLine + (effectiveMove.source.startColumn !== undefined ? 1 : 0);
  const maxSourceLine =
    effectiveMove.source.endLine - (effectiveMove.source.endColumn !== undefined ? 1 : 0);

  const minTargetLine =
    effectiveMove.target.startLine + (effectiveMove.target.startColumn !== undefined ? 1 : 0);
  const maxTargetLine =
    effectiveMove.target.endLine - (effectiveMove.target.endColumn !== undefined ? 1 : 0);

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

      const { start, end } = clampLineMarkRange(side, effectiveMove, rawStart, rawEnd);
      if (end < start) return;

      try {
        await actions.batchSetMarks([{ path, side, start, end, on: intent }], {
          expectedBase: effectiveBase,
          expectedHead: effectiveHead,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMutationError(`Mark failed: ${msg}`);
      }
    },
    [
      effectiveMove,
      minSourceLine,
      maxSourceLine,
      minTargetLine,
      maxTargetLine,
      effectiveBase,
      effectiveHead,
    ],
  );

  const changedSinceEntries = session?.summary.changedSinceReview ?? [];
  const matchingGroup = useMemo(() => {
    if (!witnessData) return undefined;
    for (const entry of changedSinceEntries) {
      for (const grp of entry.groups) {
        const parsed = parseScope(grp.since);
        const groupR = parsed?.kind === "since" ? parsed.oid : grp.since;
        if (groupR === witnessData.reviewedAt && grp.path === witnessData.source.path) {
          const intersects = grp.rows.some(
            (r) =>
              r.side === "LEFT" &&
              !(r.end < witnessData.source.startLine || r.start > witnessData.source.endLine),
          );
          if (intersects) return grp;
        }
      }
    }
    return undefined;
  }, [witnessData, changedSinceEntries]);

  const movedSinceQuery = useMovedSinceReview(pr, { enabled: isSinceReview });
  const analysisComplete = !movedSinceQuery.data?.incomplete && !movedSinceQuery.data?.pending;

  const handleMarkOldPlaceReviewed = async () => {
    if (!matchingGroup || !pr) return;
    try {
      const snapshotId = session?.snapshotId ?? "unbound";
      const def = diffQuery(
        pr,
        snapshotId,
        matchingGroup.since,
        matchingGroup.viewPath ?? matchingGroup.path,
        SNIPPET_CONTEXT,
        false,
      );
      const cached = cachedDiff(def);
      const diffData = cached?.response;
      const file = diffData?.files.find(
        (f: DiffFile) => f.path === matchingGroup.viewPath || f.oldPath === matchingGroup.viewPath,
      );
      const hunk = file?.hunks.find((h: DiffHunk) =>
        h.lines.some((l: DiffLine) =>
          matchingGroup.viewRows.some(
            (r) =>
              (r.side === "LEFT" &&
                l.type === "del" &&
                l.oldNumber !== null &&
                l.oldNumber >= r.start &&
                l.oldNumber <= r.end) ||
              (r.side === "RIGHT" &&
                l.type === "add" &&
                l.newNumber !== null &&
                l.newNumber >= r.start &&
                l.newNumber <= r.end),
          ),
        ),
      );
      const path = file?.path ?? file?.oldPath ?? matchingGroup.viewPath ?? matchingGroup.path;
      if (hunk) {
        await actions.markChangedSinceReviewed(matchingGroup.since, path, hunk, diffData);
      } else {
        const lines: DiffLine[] = matchingGroup.viewRows.flatMap((r) =>
          Array.from({ length: r.end - r.start + 1 }, (_, i) => ({
            type: r.side === "LEFT" ? "del" : "add",
            oldNumber: r.side === "LEFT" ? r.start + i : null,
            newNumber: r.side === "RIGHT" ? r.start + i : null,
            text: "",
          })),
        );
        const minOld = Math.min(
          ...matchingGroup.viewRows.filter((r) => r.side === "LEFT").map((r) => r.start),
          1,
        );
        const minNew = Math.min(
          ...matchingGroup.viewRows.filter((r) => r.side === "RIGHT").map((r) => r.start),
          1,
        );
        const fallbackHunk: DiffHunk = {
          header: "@@",
          oldStart: minOld,
          newStart: minNew,
          lines,
        };
        await actions.markChangedSinceReviewed(matchingGroup.since, path, fallbackHunk, diffData);
      }
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : String(err));
    }
  };

  const oldPlaceStatusNode = useMemo(() => {
    if (!matchingGroup && analysisComplete) {
      return <span>Removal reviewed</span>;
    }
    if (matchingGroup && matchingGroup.viewPath === null) {
      return (
        <>
          <span>Review the removal in Since my review</span>
          <button
            type="button"
            className="btn btn-sm move-jump-btn"
            onClick={() => {
              handleClose();
              actions.openChangedSince(matchingGroup, matchingGroup.path);
            }}
          >
            Open
          </button>
        </>
      );
    }
    if (matchingGroup) {
      return (
        <>
          <span>Removal not yet reviewed</span>
          <button
            type="button"
            className="btn btn-sm move-jump-btn"
            onClick={() => void handleMarkOldPlaceReviewed()}
          >
            Mark reviewed
          </button>
        </>
      );
    }
    return null;
  }, [matchingGroup, analysisComplete, handleClose]);

  const isChangedEmpty = !witnessData || witnessData.changed.length === 0;
  const isTargetFullyCovered = useMemo(() => {
    if (!witnessData || isChangedEmpty) return false;
    return witnessData.changed.every(([start, end]) => {
      for (let l = start; l <= end; l++) {
        if (!targetCoveredLines.has(l)) return false;
      }
      return true;
    });
  }, [witnessData, isChangedEmpty, targetCoveredLines]);

  const isMarkNewPlaceDisabled = isChangedEmpty || isTargetFullyCovered;
  const handleMarkNewPlaceReviewed = async () => {
    if (!witnessData || isChangedEmpty || !pr) return;
    setMutationError(null);
    const changes: MarkChange[] = witnessData.changed.map(([start, end]) => ({
      path: witnessData.target.path,
      side: "RIGHT",
      start,
      end,
      on: true,
    }));
    try {
      const res = await actions.batchSetMarks(changes, {
        scope: "head",
        expectedBase: witnessData.allChanges.base,
        expectedHead: witnessData.allChanges.head,
      });
      if (res?.transactionId) {
        actions.offerUndo(pr, "Marked reviewed", res.transactionId);
      }
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : String(err));
    }
  };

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
              {isSameFile && (
                <span className={styles.titlePath} title={effectiveMove.source.path}>
                  {effectiveMove.source.path}
                </span>
              )}
              <span
                className={`move-badge move-badge-${effectiveMove.symbol ? "edited" : effectiveMove.kind}`}
              >
                {effectiveMove.symbol
                  ? formatSymbolMoveBadge(effectiveMove.symbol.changes)
                  : effectiveMove.kind === "exact"
                    ? "Moved unchanged"
                    : "Moved with changes"}
              </span>
              {isSinceReview && (
                <span
                  className={`move-badge ${isFullyReviewed ? "move-badge-exact" : "move-badge-edited"}`}
                >
                  {isFullyReviewed
                    ? `Reviewed at ${shortR}`
                    : `Partly reviewed · ${reviewedWitnessCount} of ${totalWitnessLines}`}
                </span>
              )}
            </div>
            <div className={styles.headerActions}>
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
              {!isCommitSurface &&
                (!isSinceReview ? (
                  (() => {
                    const isRevisionsUnavailable = !effectiveBase || !effectiveHead;
                    const isMarkBothDisabled = coverage.totalLines === 0 || isRevisionsUnavailable;
                    const markBothReason = isRevisionsUnavailable
                      ? "Review marks are not ready yet"
                      : coverage.totalLines === 0
                        ? "Only partial lines moved — review them in the file diff"
                        : undefined;
                    const group = getMoveGroup(effectiveMove);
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
                  })()
                ) : (
                  <label
                    className={`${styles.markBoth} ${isMarkNewPlaceDisabled ? styles.markBothDisabled : ""}`}
                    title={isChangedEmpty ? "Nothing to review here in All changes" : undefined}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      disabled={isMarkNewPlaceDisabled}
                      checked={isTargetFullyCovered}
                      onChange={(e) => {
                        e.stopPropagation();
                        if (isMarkNewPlaceDisabled) return;
                        void handleMarkNewPlaceReviewed();
                      }}
                      aria-label={
                        isChangedEmpty
                          ? "Nothing to review here in All changes"
                          : "Mark new place reviewed"
                      }
                    />
                    <span>Mark new place reviewed</span>
                  </label>
                ))}
              <button
                type="button"
                className="move-comparison-close-btn"
                aria-label="Close"
                onClick={handleClose}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
              >
                <X size={14} aria-hidden="true" />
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
                <X size={14} aria-hidden="true" />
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
                  void client.resetQueries({
                    predicate: (candidate) =>
                      isArea(candidate.queryKey, "lines") && candidate.state.status === "error",
                  });
                }}
              >
                Retry
              </button>
            </div>
          )}
          <div className="move-comparison-subhead">
            <div className={styles.endpointColumn}>
              <div className="move-comparison-endpoint">
                <span className="endpoint-label">Source:</span>
                {!isSameFile && (
                  <span className="endpoint-path" title={effectiveMove.source.path}>
                    {effectiveMove.source.path}
                  </span>
                )}
                <span className="endpoint-range">
                  L{effectiveMove.source.startLine}–L{effectiveMove.source.endLine}
                </span>
                <button
                  type="button"
                  className="btn btn-sm move-jump-btn"
                  onClick={() => {
                    openerRef.current = null;
                    if (isSinceReview && witnessData) {
                      void actions.openSinceSource(witnessData);
                    } else {
                      jumpToMoveLocation(effectiveMove.source, "LEFT");
                    }
                    onClose();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onMouseEnter={(e) => e.stopPropagation()}
                >
                  Go to source
                </button>
              </div>
              {isSinceReview && oldPlaceStatusNode && (
                <div className={styles.oldPlaceStatusRow}>{oldPlaceStatusNode}</div>
              )}
            </div>
            <div className="move-comparison-endpoint">
              <span className="endpoint-label">Destination:</span>
              {!isSameFile && (
                <span className="endpoint-path" title={effectiveMove.target.path}>
                  {effectiveMove.target.path}
                </span>
              )}
              <span className="endpoint-range">
                L{effectiveMove.target.startLine}–L{effectiveMove.target.endLine}
              </span>
              <button
                type="button"
                className="btn btn-sm move-jump-btn"
                onClick={() => {
                  openerRef.current = null;
                  jumpToMoveLocation(effectiveMove.target, "RIGHT");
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
          {query.isError && (!isSnapshotChangedError(query.error) || !query.data) && (
            <div className="move-comparison-status error" role="alert">
              {isSnapshotChangedError(query.error)
                ? SNAPSHOT_CHANGED_NOTICE
                : "Comparison is stale (revisions changed) or unavailable. Please refresh or close."}
            </div>
          )}
          {(!query.isError || isSnapshotChangedError(query.error)) && query.data && (
            <div className="move-comparison-table-wrap">
              <table className="diff-table split move-comparison-table">
                <colgroup>
                  <col className={styles.numCol} />
                  <col />
                  <col className={styles.numCol} />
                  <col />
                </colgroup>
                <thead>
                  <tr>
                    <th colSpan={2} className="move-table-head source">
                      {isSameFile ? "Source" : effectiveMove.source.path} (L
                      {effectiveMove.source.startLine}–L{effectiveMove.source.endLine})
                    </th>
                    <th colSpan={2} className="move-table-head target">
                      {isSameFile ? "Destination" : effectiveMove.target.path} (L
                      {effectiveMove.target.startLine}–L{effectiveMove.target.endLine})
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {leadingRows.map((pair, index) => {
                    const leftHtml =
                      pair.sourceText !== null
                        ? lineHtml(
                            sourceHighlight,
                            pair.sourceLineNumber,
                            pair.sourceText,
                            effectiveMove.source.path,
                          )
                        : null;
                    const rightHtml =
                      pair.targetText !== null
                        ? lineHtml(
                            targetHighlight,
                            pair.targetLineNumber,
                            pair.targetText,
                            effectiveMove.target.path,
                          )
                        : null;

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
                            ({effectiveMove.kind === "exact" ? "unchanged" : "with changes"})
                          </span>
                        </div>
                      </td>
                    </tr>
                  )}
                  {(() => {
                    const renderRow = (pair: (typeof movedRows)[number]) => {
                      const srcSplit =
                        pair.sourceText !== null && pair.sourceLineNumber !== null
                          ? splitLineForMove(
                              pair.sourceText,
                              pair.sourceLineNumber,
                              effectiveMove.source,
                            )
                          : null;
                      const tgtSplit =
                        pair.targetText !== null && pair.targetLineNumber !== null
                          ? splitLineForMove(
                              pair.targetText,
                              pair.targetLineNumber,
                              effectiveMove.target,
                            )
                          : null;

                      const srcFullHtml =
                        pair.sourceText !== null
                          ? lineHtml(
                              sourceHighlight,
                              pair.sourceLineNumber,
                              pair.sourceText,
                              effectiveMove.source.path,
                            )
                          : null;
                      const tgtFullHtml =
                        pair.targetText !== null
                          ? lineHtml(
                              targetHighlight,
                              pair.targetLineNumber,
                              pair.targetText,
                              effectiveMove.target.path,
                            )
                          : null;

                      const movedSrcHtml =
                        srcFullHtml !== null
                          ? srcSplit?.isPartial
                            ? sliceHtml(
                                srcFullHtml,
                                srcSplit.prefix.length,
                                srcSplit.prefix.length + srcSplit.moved.length,
                              )
                            : srcFullHtml
                          : null;
                      const movedTgtHtml =
                        tgtFullHtml !== null
                          ? tgtSplit?.isPartial
                            ? sliceHtml(
                                tgtFullHtml,
                                tgtSplit.prefix.length,
                                tgtSplit.prefix.length + tgtSplit.moved.length,
                              )
                            : tgtFullHtml
                          : null;

                      let movedLeftHtml: string | null = null;
                      let movedRightHtml: string | null = null;

                      if (pair.status === "unchanged") {
                        movedLeftHtml = movedSrcHtml;
                        movedRightHtml = movedTgtHtml;
                      } else if (pair.status === "edited") {
                        movedLeftHtml =
                          movedSrcHtml !== null
                            ? markedLineHtml(movedSrcHtml, pair.sourceMarks)
                            : null;
                        movedRightHtml =
                          movedTgtHtml !== null
                            ? markedLineHtml(movedTgtHtml, pair.targetMarks)
                            : null;
                      } else if (pair.status === "added") {
                        movedLeftHtml = null;
                        movedRightHtml =
                          movedTgtHtml !== null
                            ? markedLineHtml(movedTgtHtml, pair.targetMarks)
                            : null;
                      } else if (pair.status === "deleted") {
                        movedLeftHtml =
                          movedSrcHtml !== null
                            ? markedLineHtml(movedSrcHtml, pair.sourceMarks)
                            : null;
                        movedRightHtml = null;
                      }

                      const srcPrefixHtml =
                        srcSplit?.isPartial && srcSplit.prefix.length > 0 && srcFullHtml !== null
                          ? sliceHtml(srcFullHtml, 0, srcSplit.prefix.length)
                          : null;
                      const srcSuffixHtml =
                        srcSplit?.isPartial &&
                        srcSplit.suffix.length > 0 &&
                        srcFullHtml !== null &&
                        pair.sourceText !== null
                          ? sliceHtml(
                              srcFullHtml,
                              srcSplit.prefix.length + srcSplit.moved.length,
                              pair.sourceText.length,
                            )
                          : null;

                      const tgtPrefixHtml =
                        tgtSplit?.isPartial && tgtSplit.prefix.length > 0 && tgtFullHtml !== null
                          ? sliceHtml(tgtFullHtml, 0, tgtSplit.prefix.length)
                          : null;
                      const tgtSuffixHtml =
                        tgtSplit?.isPartial &&
                        tgtSplit.suffix.length > 0 &&
                        tgtFullHtml !== null &&
                        pair.targetText !== null
                          ? sliceHtml(
                              tgtFullHtml,
                              tgtSplit.prefix.length + tgtSplit.moved.length,
                              pair.targetText.length,
                            )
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
                        (isSinceReview
                          ? targetCoveredLines.has(pair.targetLineNumber)
                          : coverage.target.coveredLines.has(pair.targetLineNumber));

                      const isSourcePartial = srcSplit?.isPartial ?? false;
                      const isTargetPartial = tgtSplit?.isPartial ?? false;

                      const hasMovedNumLeft = !srcSplit?.isStartPartial;
                      const hasMovedCodeRight = !tgtSplit?.isEndPartial;

                      const isLineReviewed = isLinePreviouslyReviewed(pair.sourceLineNumber);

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
                          className={`move-compare-row ${pair.status}${isSinceReview && !isFullyReviewed && !isLineReviewed ? " not-previously-reviewed" : ""}`}
                          data-not-previously-reviewed={
                            isSinceReview && !isFullyReviewed && !isLineReviewed
                              ? "true"
                              : undefined
                          }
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
                                void handleToggleLine("LEFT", pair.sourceLineNumber, shiftKey);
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
                                  {isSinceReview && !isFullyReviewed && !isLineReviewed && (
                                    <span
                                      className={`move-review-chip move-review-chip-partial ${styles.notReviewedChip}`}
                                      title="Not previously reviewed"
                                    >
                                      Not previously reviewed
                                    </span>
                                  )}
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
                                {isSinceReview && !isFullyReviewed && !isLineReviewed && (
                                  <span
                                    className={`move-review-chip move-review-chip-partial ${styles.notReviewedChip}`}
                                    title="Not previously reviewed"
                                  >
                                    Not previously reviewed
                                  </span>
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
                                void handleToggleLine("RIGHT", pair.targetLineNumber, shiftKey);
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
                    };

                    if (isSinceReview && isFullyReviewed && movedRows.length > 2) {
                      const hiddenCount = movedRows.length - 2;
                      const label =
                        hiddenCount === 1
                          ? "Show 1 line you reviewed"
                          : `Show ${hiddenCount} lines you reviewed`;
                      if (!isBodyExpanded) {
                        return (
                          <>
                            {renderRow(movedRows[0]!)}
                            <tr
                              key="move-collapsed-unchanged"
                              className={`move-compare-row collapse-row ${styles.collapsedRow}`}
                            >
                              <td colSpan={4} className={styles.collapsedCell}>
                                <button
                                  type="button"
                                  className={`btn btn-sm btn-ghost ${styles.collapsedBtn}`}
                                  onClick={() => setIsBodyExpanded(true)}
                                  aria-expanded={false}
                                >
                                  <UnfoldIcon />
                                  {label}
                                </button>
                              </td>
                            </tr>
                            {renderRow(movedRows[movedRows.length - 1]!)}
                          </>
                        );
                      }
                      return (
                        <>
                          {renderRow(movedRows[0]!)}
                          <tr
                            key="move-collapsed-unchanged"
                            className={`move-compare-row collapse-row ${styles.collapsedRow}`}
                          >
                            <td colSpan={4} className={styles.collapsedCell}>
                              <button
                                type="button"
                                className={`btn btn-sm btn-ghost ${styles.collapsedBtn}`}
                                onClick={() => setIsBodyExpanded(false)}
                                aria-expanded={true}
                              >
                                <FoldIcon />
                                Hide lines you reviewed
                              </button>
                            </td>
                          </tr>
                          {movedRows.slice(1).map(renderRow)}
                        </>
                      );
                    }

                    return movedRows.map(renderRow);
                  })()}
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
                      pair.sourceText !== null
                        ? lineHtml(
                            sourceHighlight,
                            pair.sourceLineNumber,
                            pair.sourceText,
                            effectiveMove.source.path,
                          )
                        : null;
                    const rightHtml =
                      pair.targetText !== null
                        ? lineHtml(
                            targetHighlight,
                            pair.targetLineNumber,
                            pair.targetText,
                            effectiveMove.target.path,
                          )
                        : null;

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
