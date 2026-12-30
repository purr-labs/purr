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
import {
  createBothSidesMarkChanges,
  deriveMoveCoverage,
  markBothSidesReviewed,
} from "../lib/moveReview.ts";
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
import { showMoveComparison, useUi } from "../store.ts";
import { css, cva, cx, sva } from "styled-system/css";
import { Button, IconButton, Spacer } from "@/ui";
import { Spinner } from "./Spinner.tsx";
import { formatSymbolMoveBadge } from "./MoveMarkers.tsx";
import { WalkStopContext } from "./WalkStop.tsx";
import { isOfShownStop } from "../shownStop.ts";

const PARTIAL_LINE_MARK_REASON = "Only part of this line moved — review it in the file diff.";

const backdropClass = css({
  position: "fixed",
  inset: "0",
  background: "backdrop",
  zIndex: "sheet",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "7",
});

const dialogClass = css({
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "lg",
  boxShadow: "pop",
  width: "[min(1100px, 95vw)]",
  maxHeight: "[85vh]",
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  fontFamily: "sans",
});

const headerClass = css({
  paddingBlock: "5",
  paddingInline: "6",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  background: "bg.sunken",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const titleRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "5",
});

const titleGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "5",
  flex: "[1 1 auto]",
  minWidth: "[0]",
});

const titleClass = css({
  flex: "none",
  whiteSpace: "nowrap",
  fontSize: "title",
  fontWeight: "semibold",
  color: "text",
});

const titlePathClass = css({
  minWidth: "[0]",
  fontFamily: "mono",
  fontWeight: "semibold",
  color: "text.muted",
  textOverflow: "ellipsis",
  overflow: "hidden",
  whiteSpace: "nowrap",
});

const moveBadgeRecipe = cva({
  base: {
    display: "inline-flex",
    flex: "none",
    whiteSpace: "nowrap",
    alignItems: "center",
    paddingBlock: "px",
    paddingInline: "3",
    borderRadius: "full",
    fontSize: "xs",
    textTransform: "uppercase",
    fontWeight: "semibold",
    letterSpacing: "[0.04em]",
    lineHeight: "[14px]",
    borderWidth: "1px",
    borderStyle: "solid",
  },
  variants: {
    kind: {
      exact: {
        background: "[color-mix(in srgb, {colors.green} 15%, transparent)]",
        color: "green",
        borderColor: "[color-mix(in srgb, {colors.green} 30%, transparent)]",
      },
      edited: {
        background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
        color: "yellow",
        borderColor: "[color-mix(in srgb, {colors.yellow} 30%, transparent)]",
      },
    },
  },
});

const headerActionsClass = css({
  display: "flex",
  flex: "none",
  alignItems: "center",
  gap: "3",
  whiteSpace: "nowrap",
});

const contextControlsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
});

const contextSegRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      background: "control.bg",
      borderRadius: "md",
      padding: "px",
      gap: "px",
      height: "[20px]",
      border: "none",
    },
    item: {
      background: "transparent",
      border: "none",
      fontFamily: "[inherit]",
      fontSize: "caption",
      paddingBlock: "0",
      paddingInline: "2",
      height: "[18px]",
      borderRadius: "sm",
      color: "text.quiet",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      userSelect: "none",
      "&:hover:not(:disabled)": {
        color: "text",
      },
      "&:disabled": {
        opacity: "[0.4]",
        cursor: "not-allowed",
      },
      "&[aria-pressed='true']": {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const contextSegClasses = contextSegRecipe();

const contextBadgeClass = css({
  fontSize: "caption",
  color: "text.muted",
  paddingBlock: "0",
  paddingInline: "1",
});

const contextLoadingClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  fontSize: "caption",
  color: "text.muted",
});

const markBothRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    fontSize: "body",
    fontWeight: "normal",
    color: "text",
    userSelect: "none",
    cursor: "pointer",
    paddingBlock: "1",
    paddingInline: "2",
    borderRadius: "sm",
    "&:hover": {
      background: "control.bg",
    },
    "& input[type='checkbox']": {
      cursor: "pointer",
      // oxlint-disable-next-line @pandacss/no-margin-properties -- reset UA checkbox margin
      margin: "0",
      width: "[12px]",
      height: "[12px]",
    },
  },
  variants: {
    disabled: {
      true: {
        opacity: "[0.5]",
        cursor: "not-allowed",
        "& input[type='checkbox']": {
          cursor: "not-allowed",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    disabled: false,
  },
});

const errorBannerClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- alert inset inside header
  marginTop: "2",
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInline: "6",
  background: "[color-mix(in srgb, {colors.red} 15%, {colors.bg.raised})]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "red",
  borderRadius: "sm",
  color: "text",
  fontSize: "caption",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
});

const subheadClass = css({
  display: "grid",
  gridTemplateColumns: "[1fr 1fr]",
  gap: "6",
  alignItems: "start",
  fontSize: "caption",
});

const endpointColumnClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  minWidth: "[0]",
});

const endpointRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  overflow: "hidden",
});

const endpointLabelClass = css({
  color: "text.muted",
  fontWeight: "medium",
  flexShrink: "[0]",
});

const endpointPathClass = css({
  fontFamily: "mono",
  fontWeight: "semibold",
  textOverflow: "ellipsis",
  overflow: "hidden",
  whiteSpace: "nowrap",
});

const endpointRangeClass = css({
  color: "text.muted",
  flexShrink: "[0]",
});

const oldPlaceStatusRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  color: "text.muted",
  fontSize: "caption",
});

const bodyClass = css({
  flex: "[1]",
  overflow: "auto",
  minHeight: "[200px]",
  maxHeight: "[calc(85vh - 120px)]",
});

const statusRecipe = cva({
  base: {
    // oxlint-disable-next-line @pandacss/prefer-token -- 40px status padding matches .move-comparison-status
    paddingBlock: "[40px]",
    paddingInline: "7",
    textAlign: "center",
    color: "text.muted",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "4",
  },
  variants: {
    error: {
      true: { color: "red" },
      false: {},
    },
  },
  defaultVariants: {
    error: false,
  },
});

const tableWrapClass = css({
  overflow: "auto",
  width: "full",
});

const comparisonTableClass = css({
  width: "full",
  borderCollapse: "separate",
  borderSpacing: "[0]",
  tableLayout: "fixed",
  fontFamily: "mono",
  fontSize: "code",
  lineHeight: "[20px]",
});

const numColClass = css({
  width: "[48px]",
});

const tableHeadClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  fontSize: "small",
  fontWeight: "semibold",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
  textAlign: "left",
});

const boundaryRowClass = css({
  userSelect: "none",
});

const boundaryCellRecipe = cva({
  base: {
    paddingBlock: "1",
    paddingInline: "3",
    background: "[color-mix(in srgb, {colors.accent} 9%, {colors.bg.raised})]",
    boxShadow: "[inset 2px 0 0 {colors.accent}, inset -2px 0 0 {colors.accent}]",
    color: "accent",
    fontSize: "caption",
    fontWeight: "semibold",
    lineHeight: "[20px]",
    letterSpacing: "[0.02em]",
    textAlign: "left",
  },
  variants: {
    edge: {
      start: {
        borderTopWidth: "2px",
        borderTopStyle: "solid",
        borderTopColor: "accent",
        borderBottomWidth: "1px",
        borderBottomStyle: "solid",
        borderBottomColor: "[color-mix(in srgb, {colors.accent} 30%, transparent)]",
      },
      end: {
        borderTopWidth: "1px",
        borderTopStyle: "solid",
        borderTopColor: "[color-mix(in srgb, {colors.accent} 30%, transparent)]",
        borderBottomWidth: "2px",
        borderBottomStyle: "solid",
        borderBottomColor: "accent",
      },
    },
  },
});

const boundaryContentClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  verticalAlign: "middle",
});

const boundaryLabelClass = css({
  fontWeight: "semibold",
  fontSize: "caption",
});

const boundaryDetailClass = css({
  fontWeight: "normal",
  opacity: "[0.75]",
  fontSize: "caption",
});

const movedNumLeftClass = css({
  boxShadow: "[inset 2px 0 0 {colors.accent}]",
});

const movedCodeRightClass = css({
  boxShadow: "[inset -2px 0 0 {colors.accent}]",
});

const rangeSelectedClass = css({
  "table.diff-table td.num&": {
    background: "[color-mix(in srgb, {colors.accent} 28%, {colors.bg.raised})]",
    color: "text",
    opacity: "[1]",
  },
});

const survivingCodeClass = css({
  opacity: "[0.55]",
  fontStyle: "italic",
  color: "text.muted",
});

const movedSliceRecipe = cva({
  base: {
    position: "relative",
    display: "inline",
    boxShadow: "[inset 0 0 0 1px {colors.accent}]",
    borderRadius: "sm",
    background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
  },
  variants: {
    startPartial: {
      true: {},
      false: {},
    },
    endPartial: {
      true: {},
      false: {},
    },
  },
  compoundVariants: [
    {
      startPartial: true,
      endPartial: false,
      css: {
        boxShadow: "[inset 2px 0 0 {colors.accent}, inset 0 0 0 1px {colors.accent}]",
      },
    },
    {
      startPartial: false,
      endPartial: true,
      css: {
        boxShadow: "[inset -2px 0 0 {colors.accent}, inset 0 0 0 1px {colors.accent}]",
      },
    },
    {
      startPartial: true,
      endPartial: true,
      css: {
        boxShadow:
          "[inset 2px 0 0 {colors.accent}, inset -2px 0 0 {colors.accent}, inset 0 0 0 1px {colors.accent}]",
      },
    },
  ],
  defaultVariants: {
    startPartial: false,
    endPartial: false,
  },
});

const notReviewedChipClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  paddingBlock: "px",
  paddingInline: "2",
  borderRadius: "sm",
  fontSize: "small",
  fontWeight: "medium",
  lineHeight: "[16px]",
  userSelect: "none",
  borderWidth: "1px",
  borderStyle: "solid",
  background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
  color: "yellow",
  borderColor: "[color-mix(in srgb, {colors.yellow} 30%, transparent)]",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- trailing space after code line text
  marginInlineStart: "2",
});

const collapsedRowClass = css({
  background: "bg.sunken",
});

const collapsedCellClass = css({
  textAlign: "center",
  paddingBlock: "2",
  paddingInline: "4",
  background: "bg.sunken",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "border.muted",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
});

const collapsedBtnClass = css({
  cursor: "pointer",
  width: "full",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  fontFamily: "sans",
  fontSize: "caption",
  color: "text.muted",
  background: "transparent",
  border: "none",
  paddingBlock: "1",
  paddingInline: "3",
  borderRadius: "sm",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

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
      className={cx(
        "num",
        tone,
        line === null && "empty",
        hasMovedNumLeft && movedNumLeftClass,
        selected && cx(rangeSelectedClass, "range-selected"),
      )}
      data-side={side}
      data-reviewed={isCovered ? "true" : undefined}
      data-moved-num-left={hasMovedNumLeft ? "true" : undefined}
      data-line-key={line !== null ? `${side}:${line}` : undefined}
      {...gutterProps}
    >
      {line !== null && (
        <>
          {(isPartial || isDraggable) && (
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
          )}
          {line}
        </>
      )}
    </td>
  );
};

/** Why a comparison opened from a stop does not mark what it shows. */
const NOT_OF_STOP = "Part of it is not in this stop. Open the file on its own to mark it";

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
  const change = pr?.locator;
  // A commit tab opened over the change shows its own diff: the comparison is of that commit.
  const commit = useUi((s) => s.activeCommit?.oid ?? null);
  // Shown while mounted: what follows what the user reads knows which comparison is open.
  useEffect(
    () => (change === undefined ? undefined : showMoveComparison({ change, commit })),
    [change, commit],
  );
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const openedHideWhitespaceRef = useRef(hideWhitespace);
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

  // A 404 from the compare endpoint closes the dialog (for since-review when the
  // witness was superseded, and for standard moves when another window flipped
  // whitespace mode and this move no longer exists in the active mode).
  useEffect(() => {
    if (!query.isError) return;
    const err = query.error;
    const is404 = typeof err === "object" && err !== null && "status" in err && err.status === 404;
    if (!is404) return;
    if (isSinceReview) {
      if (pr) invalidateMovedSinceReview(pr, session?.snapshotId);
      onClose();
    } else if (openedHideWhitespaceRef.current !== hideWhitespace) {
      onClose();
    }
  }, [isSinceReview, query.isError, query.error, pr, session?.snapshotId, hideWhitespace, onClose]);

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

  // Opened from a stop of a walkthrough, it marks what is the stop's: no control reaches further.
  const at = useContext(WalkStopContext);
  const comparedRevs = useMemo(
    () => ({ left: effectiveBase, right: effectiveHead }),
    [effectiveBase, effectiveHead],
  );
  const isMarkable = (side: Side): boolean => {
    const { path, range } =
      side === "LEFT"
        ? { path: coverage.source.canonicalPath, range: effectiveMove.source }
        : { path: coverage.target.canonicalPath, range: effectiveMove.target };
    // A line moved only in part has no control of its own.
    const start = range.startLine + (range.startColumn === undefined ? 0 : 1);
    const end = range.endLine - (range.endColumn === undefined ? 0 : 1);
    return isOfShownStop(at, [{ path, side, start, end, on: true }], comparedRevs);
  };
  const isSourceMarkable = isMarkable("LEFT");
  const isTargetMarkable = isMarkable("RIGHT");
  const isAllMarkable = isOfShownStop(
    at,
    createBothSidesMarkChanges(coverage, effectiveMove, true, allMoves),
    comparedRevs,
  );
  const markLines = useCallback(
    async (lines: MarkChange): Promise<void> => {
      if (!isOfShownStop(at, [lines], comparedRevs)) return;
      await actions.batchSetMarks([lines], {
        expectedBase: comparedRevs.left,
        expectedHead: comparedRevs.right,
        ...(at === null ? {} : { mode: at.ws }),
      });
    },
    [at, comparedRevs],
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
    () => (commitTarget ? { repoPath: commitTarget.repoPath } : undefined),
    [commitTarget?.repoPath],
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
        at,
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
      await markLines({ path, side, start, end, on });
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
    (l: number): boolean => isSourceMarkable && l >= minSourceLine && l <= maxSourceLine,
    [isSourceMarkable, minSourceLine, maxSourceLine],
  );

  const canDragTargetLine = useCallback(
    (l: number): boolean => isTargetMarkable && l >= minTargetLine && l <= maxTargetLine,
    [isTargetMarkable, minTargetLine, maxTargetLine],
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
        await markLines({ path, side, start, end, on: intent });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMutationError(`Mark failed: ${msg}`);
      }
    },
    [effectiveMove, minSourceLine, maxSourceLine, minTargetLine, maxTargetLine, markLines],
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
    // A removal is of lines of an older version, which are in no stop.
    if (matchingGroup && (matchingGroup.viewPath === null || at !== null)) {
      return (
        <>
          <span>Review the removal in Since my review</span>
          <Spacer />
          <Button
            size="sm"
            onClick={() => {
              handleClose();
              actions.openChangedSince(matchingGroup, matchingGroup.path);
            }}
          >
            Open
          </Button>
        </>
      );
    }
    if (matchingGroup) {
      return (
        <>
          <span>Removal not yet reviewed</span>
          <Spacer />
          <Button size="sm" onClick={() => void handleMarkOldPlaceReviewed()}>
            Mark reviewed
          </Button>
        </>
      );
    }
    return null;
  }, [matchingGroup, analysisComplete, handleClose, at]);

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

  const newPlaceChanges = (witnessData?.changed ?? []).map(([start, end]): MarkChange => ({
    path: witnessData?.target.path ?? "",
    side: "RIGHT",
    start,
    end,
    on: true,
  }));
  const newPlaceRevs = {
    left: witnessData?.allChanges.base ?? "",
    right: witnessData?.allChanges.head ?? "",
  };
  const isNewPlaceMarkable = isOfShownStop(at, newPlaceChanges, newPlaceRevs);
  const isMarkNewPlaceDisabled = isChangedEmpty || isTargetFullyCovered || !isNewPlaceMarkable;
  const newPlaceReason = isChangedEmpty
    ? "Nothing to review here in All changes"
    : isNewPlaceMarkable
      ? undefined
      : NOT_OF_STOP;
  const handleMarkNewPlaceReviewed = async () => {
    if (!witnessData || isChangedEmpty || !pr) return;
    if (!isOfShownStop(at, newPlaceChanges, newPlaceRevs)) return;
    setMutationError(null);
    try {
      const res = await actions.batchSetMarks(newPlaceChanges, {
        scope: "head",
        ...(at === null ? {} : { mode: at.ws }),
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

  const moveBadgeKind = effectiveMove.symbol ? "edited" : effectiveMove.kind;
  const dialogContent = (
    <div
      className={backdropClass}
      onClick={handleClose}
      onMouseDown={(e) => e.stopPropagation()}
      onMouseOver={(e) => e.stopPropagation()}
      onMouseEnter={stopNonGutterMouseEnter}
    >
      <div
        ref={dialogRef}
        className={dialogClass}
        data-move-comparison-dialog=""
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onMouseOver={(e) => e.stopPropagation()}
        onMouseEnter={stopNonGutterMouseEnter}
      >
        <header className={headerClass}>
          <div className={titleRowClass}>
            <div className={titleGroupClass} data-move-comparison-title-group="">
              <h3 id={titleId} className={titleClass}>
                Code Move Comparison
              </h3>
              {isSameFile && (
                <span className={titlePathClass} title={effectiveMove.source.path}>
                  {effectiveMove.source.path}
                </span>
              )}
              <span
                className={moveBadgeRecipe({ kind: moveBadgeKind })}
                data-move-badge={moveBadgeKind}
              >
                {effectiveMove.symbol
                  ? formatSymbolMoveBadge(effectiveMove.symbol.changes)
                  : effectiveMove.kind === "exact"
                    ? "Moved unchanged"
                    : "Moved with changes"}
              </span>
              {isSinceReview && (
                <span
                  className={moveBadgeRecipe({ kind: isFullyReviewed ? "exact" : "edited" })}
                  data-move-badge={isFullyReviewed ? "exact" : "edited"}
                >
                  {isFullyReviewed
                    ? `Reviewed at ${shortR}`
                    : `Partly reviewed · ${reviewedWitnessCount} of ${totalWitnessLines}`}
                </span>
              )}
            </div>
            <div className={headerActionsClass}>
              <div className={contextControlsClass}>
                <span
                  className={contextSegClasses.root}
                  role="group"
                  aria-label="Surrounding context"
                >
                  <button
                    type="button"
                    className={contextSegClasses.item}
                    aria-pressed={contextLines === 0}
                    onClick={() => handleSetContext(0)}
                  >
                    Move only
                  </button>
                  <button
                    type="button"
                    className={contextSegClasses.item}
                    aria-pressed={contextLines === 3}
                    onClick={() => handleSetContext(3)}
                  >
                    3 lines
                  </button>
                  <button
                    type="button"
                    className={contextSegClasses.item}
                    aria-pressed={contextLines === 12}
                    onClick={() => handleSetContext(12)}
                  >
                    12 lines
                  </button>
                </span>
                <span className={contextSegClasses.root} role="group" aria-label="Adjust context">
                  <button
                    type="button"
                    className={contextSegClasses.item}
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
                    className={contextSegClasses.item}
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
                  <span className={contextBadgeClass}>{contextLines} lines</span>
                )}
                {contextStatus.isLoading && (
                  <span className={contextLoadingClass} role="status">
                    <Spinner />
                  </span>
                )}
              </div>
              {!isCommitSurface &&
                (!isSinceReview ? (
                  (() => {
                    const isRevisionsUnavailable = !effectiveBase || !effectiveHead;
                    const isMarkBothDisabled =
                      coverage.totalLines === 0 || isRevisionsUnavailable || !isAllMarkable;
                    const markBothReason = isRevisionsUnavailable
                      ? "Review marks are not ready yet"
                      : coverage.totalLines === 0
                        ? "Only partial lines moved — review them in the file diff"
                        : isAllMarkable
                          ? undefined
                          : NOT_OF_STOP;
                    const group = getMoveGroup(effectiveMove);
                    const groupLabel =
                      group?.groupRole === "target"
                        ? "Mark consolidation reviewed"
                        : "Mark all copies reviewed";
                    return (
                      <label
                        className={markBothRecipe({ disabled: isMarkBothDisabled })}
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
                    className={markBothRecipe({ disabled: isMarkNewPlaceDisabled })}
                    title={newPlaceReason}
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
                      aria-label={newPlaceReason ?? "Mark new place reviewed"}
                    />
                    <span>Mark new place reviewed</span>
                  </label>
                ))}
              <IconButton
                variant="ghost"
                size="sm"
                aria-label="Close"
                onClick={handleClose}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
                icon={<X size={14} aria-hidden="true" />}
              />
            </div>
          </div>
          {mutationError && (
            <div className={errorBannerClass} role="alert">
              <span>{mutationError}</span>
              <IconButton
                variant="ghost"
                size="sm"
                aria-label="Dismiss error"
                onClick={() => setMutationError(null)}
                icon={<X size={14} aria-hidden="true" />}
              />
            </div>
          )}
          {contextStatus.hasError && (
            <div className={errorBannerClass} role="alert">
              <span>Failed to load surrounding context.</span>
              <Button
                size="sm"
                onClick={() => {
                  void client.resetQueries({
                    predicate: (candidate) =>
                      isArea(candidate.queryKey, "lines") && candidate.state.status === "error",
                  });
                }}
              >
                Retry
              </Button>
            </div>
          )}
          <div className={subheadClass}>
            <div className={endpointColumnClass}>
              <div className={endpointRowClass}>
                <span className={endpointLabelClass}>Source:</span>
                {!isSameFile && (
                  <span
                    className={endpointPathClass}
                    data-endpoint-path=""
                    title={effectiveMove.source.path}
                  >
                    {effectiveMove.source.path}
                  </span>
                )}
                <span className={endpointRangeClass}>
                  L{effectiveMove.source.startLine}–L{effectiveMove.source.endLine}
                </span>
                <Spacer />
                <Button
                  size="sm"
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
                </Button>
              </div>
              {isSinceReview && oldPlaceStatusNode && (
                <div className={oldPlaceStatusRowClass}>{oldPlaceStatusNode}</div>
              )}
            </div>
            <div className={endpointRowClass}>
              <span className={endpointLabelClass}>Destination:</span>
              {!isSameFile && (
                <span
                  className={endpointPathClass}
                  data-endpoint-path=""
                  title={effectiveMove.target.path}
                >
                  {effectiveMove.target.path}
                </span>
              )}
              <span className={endpointRangeClass}>
                L{effectiveMove.target.startLine}–L{effectiveMove.target.endLine}
              </span>
              <Spacer />
              <Button
                size="sm"
                onClick={() => {
                  openerRef.current = null;
                  jumpToMoveLocation(effectiveMove.target, "RIGHT");
                  onClose();
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onMouseEnter={(e) => e.stopPropagation()}
              >
                Go to destination
              </Button>
            </div>
          </div>
        </header>

        <div ref={bodyRef} className={bodyClass} data-move-comparison-body="">
          {query.isPending && (
            <div className={statusRecipe({ error: false })} role="status">
              <Spinner /> Loading comparison…
            </div>
          )}
          {query.isError && (!isSnapshotChangedError(query.error) || !query.data) && (
            <div className={statusRecipe({ error: true })} role="alert">
              {isSnapshotChangedError(query.error)
                ? SNAPSHOT_CHANGED_NOTICE
                : "Comparison is stale (revisions changed) or unavailable. Please refresh or close."}
            </div>
          )}
          {(!query.isError || isSnapshotChangedError(query.error)) && query.data && (
            <div className={tableWrapClass}>
              <table className={cx("diff-table split", comparisonTableClass)}>
                <colgroup>
                  <col className={numColClass} />
                  <col />
                  <col className={numColClass} />
                  <col />
                </colgroup>
                <thead>
                  <tr>
                    <th colSpan={2} className={tableHeadClass}>
                      {isSameFile ? "Source" : effectiveMove.source.path} (L
                      {effectiveMove.source.startLine}–L{effectiveMove.source.endLine})
                    </th>
                    <th colSpan={2} className={tableHeadClass}>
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
                        data-move-row="context"
                        data-move-context="true"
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
                          className={cx("num", pair.sourceLineNumber === null && "empty")}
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
                          className={cx("code", pair.sourceText === null && "empty")}
                          data-side="LEFT"
                        >
                          {leftHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: leftHtml }} />
                            </div>
                          )}
                        </td>
                        <td
                          className={cx("num", pair.targetLineNumber === null && "empty")}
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
                          className={cx("code", pair.targetText === null && "empty")}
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
                      className={boundaryRowClass}
                      data-boundary="start"
                    >
                      <td colSpan={4} className={boundaryCellRecipe({ edge: "start" })}>
                        <div className={boundaryContentClass}>
                          <ArrowRightLeft size={12} strokeWidth={2.2} aria-hidden="true" />
                          <span className={boundaryLabelClass}>Moved block</span>
                          <span className={boundaryDetailClass}>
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
                          data-move-row={pair.status}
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
                            className={cx("code", leftTone, pair.sourceText === null && "empty")}
                            data-side="LEFT"
                            data-reviewed={isSourceCovered ? "true" : undefined}
                          >
                            {!srcSplit?.isPartial ? (
                              movedLeftHtml !== null && (
                                <div className="code-body">
                                  <span dangerouslySetInnerHTML={{ __html: movedLeftHtml }} />
                                  {isSinceReview && !isFullyReviewed && !isLineReviewed && (
                                    <span
                                      className={notReviewedChipClass}
                                      data-move-review-chip="partial"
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
                                    className={survivingCodeClass}
                                    data-surviving-text="prefix"
                                    dangerouslySetInnerHTML={{ __html: srcPrefixHtml }}
                                  />
                                )}
                                {movedLeftHtml !== null && (
                                  <span
                                    className={movedSliceRecipe({
                                      startPartial: srcSplit.isStartPartial,
                                      endPartial: srcSplit.isEndPartial,
                                    })}
                                    data-moved-slice=""
                                    dangerouslySetInnerHTML={{ __html: movedLeftHtml }}
                                  />
                                )}
                                {srcSuffixHtml && (
                                  <span
                                    className={survivingCodeClass}
                                    data-surviving-text="suffix"
                                    dangerouslySetInnerHTML={{ __html: srcSuffixHtml }}
                                  />
                                )}
                                {isSinceReview && !isFullyReviewed && !isLineReviewed && (
                                  <span
                                    className={notReviewedChipClass}
                                    data-move-review-chip="partial"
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
                            className={cx(
                              "code",
                              rightTone,
                              pair.targetText === null && "empty",
                              hasMovedCodeRight && movedCodeRightClass,
                            )}
                            data-side="RIGHT"
                            data-moved-code-right={hasMovedCodeRight ? "true" : undefined}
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
                                    className={survivingCodeClass}
                                    data-surviving-text="prefix"
                                    dangerouslySetInnerHTML={{ __html: tgtPrefixHtml }}
                                  />
                                )}
                                {movedRightHtml !== null && (
                                  <span
                                    className={movedSliceRecipe({
                                      startPartial: tgtSplit.isStartPartial,
                                      endPartial: tgtSplit.isEndPartial,
                                    })}
                                    data-moved-slice=""
                                    dangerouslySetInnerHTML={{ __html: movedRightHtml }}
                                  />
                                )}
                                {tgtSuffixHtml && (
                                  <span
                                    className={survivingCodeClass}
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
                              data-move-row="collapsed"
                              className={collapsedRowClass}
                            >
                              <td colSpan={4} className={collapsedCellClass}>
                                <button
                                  type="button"
                                  className={collapsedBtnClass}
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
                            data-move-row="collapsed"
                            className={collapsedRowClass}
                          >
                            <td colSpan={4} className={collapsedCellClass}>
                              <button
                                type="button"
                                className={collapsedBtnClass}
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
                    <tr key="move-boundary-end" className={boundaryRowClass} data-boundary="end">
                      <td colSpan={4} className={boundaryCellRecipe({ edge: "end" })}>
                        <div className={boundaryContentClass}>
                          <span className={boundaryLabelClass}>End of moved block</span>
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
                        data-move-row="context"
                        data-move-context="true"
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
                          className={cx("num", pair.sourceLineNumber === null && "empty")}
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
                          className={cx("code", pair.sourceText === null && "empty")}
                          data-side="LEFT"
                        >
                          {leftHtml !== null && (
                            <div className="code-body">
                              <span dangerouslySetInnerHTML={{ __html: leftHtml }} />
                            </div>
                          )}
                        </td>
                        <td
                          className={cx("num", pair.targetLineNumber === null && "empty")}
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
                          className={cx("code", pair.targetText === null && "empty")}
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
