import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import type {
  DiffFile,
  DiffHunk,
  DiffResponse,
  MarkChange,
  MarksPayload,
  RabbitHoleAppearance,
  RabbitHoleAppearanceRole,
  RabbitHoleDirection,
  RabbitHoleEdge,
  RabbitHoleEdgeKind,
  RabbitHoleFilterMode,
  RabbitHolePayload,
  RabbitHolePlacement,
  RabbitHoleTruncationCap,
  Side,
} from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";
import type { WebUrlBuilder } from "@purr/github-refs";
import {
  ArrowLeft,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleDot,
  CornerDownLeft,
  CornerDownRight,
  Dot,
  Ellipsis,
  Equal,
  HelpCircle,
  PanelBottom,
  PanelRight,
  PenLine,
  PictureInPicture2,
  RotateCcw,
  Route,
  X,
} from "lucide-react";
import { css, cva, sva } from "styled-system/css";

import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Kbd,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
  Notice,
  Segmented,
  TextInput,
  Tooltip,
  type SegmentedOption,
} from "@/ui";
import { isOfShownStop, isOnStop, shownStop } from "../shownStop.ts";
import { addCommentAt, batchSetMarks, createNote, jumpToDefinition } from "../actions.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { useDockCovered } from "../lib/dockCovered.ts";
import { fileInScope, filesInScope } from "../lib/files.ts";
import { commentKey, isInflight, useInflight } from "../lib/inflight.ts";
import type { Segment } from "../lib/intraline.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { markRanges } from "../lib/markRanges.ts";
import { effectiveCoverage, fileCoverage, toggleOn } from "../lib/reviewProgress.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import { leftCommitOf, scopeRevs, type SessionWithRanges } from "../lib/scope.ts";
import { isIdentifierTerm, occurrenceSlotKey } from "../lib/selectionOccurrences.ts";
import { matchesShortcut, shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { useUnfinishedNote } from "../lib/unfinishedNote.ts";
import { prKey, SessionContext, useConsumerSession, useSnapshotId } from "../queries.ts";
import { useWebUrl } from "../queries/auth.ts";
import { useDiff } from "../queries/diff.ts";
import { useMarks } from "../queries/marks.ts";
import {
  usePrefetchRabbitHole,
  useTwoPhaseRabbitHole,
  useTwoPhaseRabbitHoleBranches,
  type RabbitHoleBranchState,
  type RabbitHoleQueryParams,
} from "../queries/rabbitHole.ts";
import {
  closeRabbitHole,
  closeTraceForms,
  effectiveContext,
  effectiveRabbitHolePlacement,
  openNoteForm,
  popRabbitHoleHistory,
  reRootRabbitHole,
  setOccurrence,
  setRabbitHoleDirection,
  setRabbitHoleDockHeight,
  setRabbitHoleFilter,
  setRabbitHolePeekSize,
  setRabbitHolePlacement,
  toast,
  unfinishedNoteKey,
  useUi,
  type RabbitHoleAnchorRect,
  type RabbitHoleSeed,
  type UnfinishedPlace,
} from "../store.ts";
import { isInsideSurface } from "../ui/surface.ts";
import { useCandidateFileLines } from "../lib/candidateFileLines.ts";
import { PrStatusBadge } from "./DefinitionPeek.tsx";
import {
  DiffRowsSlice,
  type DiffRowsSliceHandle,
  type DiffRowsSliceProps,
  type SliceTokenSpan,
} from "./DiffPane.tsx";
import { DockPane } from "./DockPane.tsx";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";

const DEFAULT_SPLIT_RATIO = 0.44;
const MIN_SPLIT_RATIO = 0.16;
const MAX_SPLIT_RATIO = 0.84;
const DEFAULT_DOCK_HEIGHT = 280;
const MIN_DOCK_HEIGHT = 180;
const PREVIEW_MAX_LINES = 40;
const PEEK_DEFAULT_WIDTH = 820;
const PEEK_DEFAULT_HEIGHT = 440;
const PEEK_MIN_WIDTH = 420;
const PEEK_MIN_HEIGHT = 240;
const PEEK_MARGIN = 12;
const PEEK_GAP = 8;
/** Minimum top clearance below Purr's 52px unified toolbar / macOS traffic lights. */
const PEEK_HEADER_FALLBACK_TOP = 56;
const PEEK_HEADER_CLEARANCE = 6;
const EMPTY_HUNKS: readonly DiffHunk[] = [];

const DIRECTION_OPTIONS: ReadonlyArray<SegmentedOption<RabbitHoleDirection>> = [
  {
    value: "down",
    label: "Down",
    tooltip: "Where this value goes — callees, fields, collections, and returns",
  },
  {
    value: "up",
    label: "Up",
    tooltip: "Where this value comes from — callers, assignments, and imports",
  },
];

const FILTER_OPTIONS: ReadonlyArray<SegmentedOption<RabbitHoleFilterMode>> = [
  {
    value: "all",
    label: "All",
    tooltip: "All appearances of this symbol in scope",
  },
  {
    value: "changed",
    label: "Changed",
    tooltip: "Only appearances touched by this PR (plus bridge steps leading to them)",
  },
  {
    value: "unreviewed",
    label: "Unreviewed",
    tooltip: "Only unreviewed PR changes on this trail",
  },
];

type PreviewScopeMode = "snippet" | "function" | "full";

const PLACEMENT_OPTIONS: ReadonlyArray<{
  value: RabbitHolePlacement;
  label: string;
}> = [
  { value: "dock", label: "Bottom dock" },
  { value: "peek", label: "Floating peek" },
  { value: "inspector", label: "Inspector tab" },
];

const explorerRecipe = sva({
  slots: [
    "root",
    "header",
    "headerLeft",
    "headerRight",
    "rootIcon",
    "rootSymbol",
    "rootLoc",
    "body",
    "treePane",
    "splitHandle",
    "previewPane",
    "treeList",
    "previewHeader",
    "previewMeta",
    "previewPath",
    "previewEnclosing",
    "previewLineNum",
    "previewActions",
    "previewBody",
    "previewCode",
    "skeletonWrap",
    "skeletonBar",
  ],
  base: {
    root: {
      display: "flex",
      flexDirection: "column",
      height: "full",
      minHeight: "[0]",
      minWidth: "[0]",
      background: "bg",
      color: "text",
      containerType: "inline-size",
      containerName: "rabbit-hole",
      overflow: "hidden",
    },
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      columnGap: "3",
      rowGap: "1.5",
      minHeight: "[38px]",
      flexShrink: "0",
      paddingInline: "4",
      paddingBlock: "1.5",
      background: "bg.sunken",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      minWidth: "[0]",
      flexWrap: "wrap",
    },
    headerLeft: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      minWidth: "[0]",
      flex: "[1 1 200px]",
      overflow: "hidden",
    },
    headerRight: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      flexShrink: "0",
      flexWrap: "wrap",
      "@container rabbit-hole (max-width: 600px)": {
        width: "full",
        justifyContent: "flex-start",
      },
    },
    rootIcon: {
      color: "accent",
      flexShrink: "0",
      display: "inline-flex",
      alignItems: "center",
    },
    rootSymbol: {
      fontFamily: "mono",
      fontSize: "caption",
      fontWeight: "semibold",
      color: "text",
      flexShrink: "0",
      maxWidth: "[180px]",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    rootLoc: {
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
      fontVariantNumeric: "tabular-nums",
      minWidth: "[0]",
      flexShrink: "1",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    body: {
      display: "flex",
      flexDirection: "row",
      flex: "[1]",
      minHeight: "[0]",
      minWidth: "[0]",
      overflow: "hidden",
      "@container rabbit-hole (max-width: 540px)": {
        flexDirection: "column",
      },
    },
    treePane: {
      width: "[calc(var(--rabbit-split-ratio, 0.44) * 100%)]",
      minWidth: "[200px]",
      minHeight: "[0]",
      background: "bg.sunken",
      display: "flex",
      flexDirection: "column",
      overflowY: "auto",
      overflowX: "hidden",
      outline: "[none]",
      "@container rabbit-hole (max-width: 540px)": {
        width: "full",
        minWidth: "[0]",
        height: "[52%]",
        flex: "none",
        borderBottomWidth: "1px",
        borderBottomStyle: "solid",
        borderBottomColor: "hairline",
      },
    },
    splitHandle: {
      width: "[5px]",
      flexShrink: "0",
      cursor: "col-resize",
      position: "relative",
      background: "transparent",
      borderLeftWidth: "1px",
      borderLeftStyle: "solid",
      borderLeftColor: "hairline",
      boxSizing: "border-box",
      "&:hover, &:active": {
        background: "[color-mix(in srgb, {colors.accent} 28%, transparent)]",
      },
      "@container rabbit-hole (max-width: 540px)": {
        display: "none",
      },
    },
    previewPane: {
      flex: "[1]",
      minWidth: "[0]",
      minHeight: "[0]",
      background: "bg",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
      "@container rabbit-hole (max-width: 540px)": {
        width: "full",
        height: "[48%]",
      },
    },
    treeList: {
      display: "flex",
      flexDirection: "column",
      paddingBottom: "2",
      outline: "[none]",
    },
    previewHeader: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      columnGap: "3",
      rowGap: "1.5",
      minHeight: "[32px]",
      flexShrink: "0",
      paddingInline: "3",
      paddingBlock: "1.5",
      background: "bg.sunken",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      minWidth: "[0]",
      flexWrap: "wrap",
    },
    previewMeta: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      minWidth: "[0]",
      flexWrap: "wrap",
      fontFamily: "mono",
      fontSize: "small",
      fontVariantNumeric: "tabular-nums",
    },
    previewPath: {
      color: "text",
      fontWeight: "medium",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    previewEnclosing: {
      color: "text.muted",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    previewLineNum: {
      color: "text.muted",
      whiteSpace: "nowrap",
      flexShrink: "0",
    },
    previewActions: {
      display: "flex",
      alignItems: "center",
      gap: "1.5",
      minWidth: "[0]",
      flexWrap: "wrap",
    },
    previewBody: {
      flex: "[1]",
      minHeight: "[0]",
      overflow: "auto",
      display: "flex",
      flexDirection: "column",
      "& tr[data-slice-focus='true']": {
        background: "selection.quiet",
      },
      "& tr[data-slice-focus='true'] > td:first-child": {
        boxShadow: "[inset 3px 0 0 {colors.accent}]",
      },
      "& tr.focus td.code.empty": {
        outline: "[none]",
      },
    },
    previewCode: {
      fontFamily: "mono",
      fontSize: "code",
      lineHeight: "[20px]",
      paddingBlock: "2",
      minWidth: "full",
      width: "max-content",
    },
    skeletonWrap: {
      display: "flex",
      flexDirection: "column",
      gap: "2.5",
      paddingBlock: "3",
      paddingInline: "4",
    },
    skeletonBar: {
      height: "[18px]",
      borderRadius: "sm",
      background: "control.bg",
      animation: "skeletonPulse 1.2s ease-in-out infinite alternate",
    },
  },
});

const explorerClasses = explorerRecipe();

const scopeHeaderRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
  minHeight: "hunkHeadH",
  height: "hunkHeadH",
  paddingInlineEnd: "3",
  background: "control.bg",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "small",
  color: "text.muted",
  position: "relative",
  minWidth: "[0]",
  overflow: "hidden",
});

const scopeHeaderLeftClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  overflow: "hidden",
  flex: "[1]",
});

const scopeTransferBadgeClass = css({
  display: "inline-block",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  paddingInline: "2",
  height: "[18px]",
  lineHeight: "[18px]",
  borderRadius: "sm",
  background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
  color: "accent",
  fontFamily: "mono",
  fontSize: "small",
  fontWeight: "medium",
  whiteSpace: "nowrap",
});

const scopeSymbolClass = css({
  fontFamily: "mono",
  fontSize: "small",
  fontWeight: "semibold",
  color: "text",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  flexShrink: "0",
  maxWidth: "[150px]",
});

const scopeLocClass = css({
  fontFamily: "mono",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
  minWidth: "[0]",
  flexShrink: "1",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const scopeHeaderRightClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  flexShrink: "0",
});

const treeRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "2",
    height: "[26px]",
    minHeight: "[26px]",
    paddingInlineEnd: "3",
    cursor: "pointer",
    userSelect: "none",
    color: "text",
    fontSize: "caption",
    transition: "[none]",
    position: "relative",
    minWidth: "[0]",
    "&:hover": {
      background: "control.hover",
    },
  },
  variants: {
    selected: {
      true: {
        background: "selection.quiet",
        boxShadow: "[inset 2px 0 0 {colors.accent}]",
        "&:hover": {
          background: "selection.quiet",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    selected: false,
  },
});

const sameDestRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
  minHeight: "[26px]",
  paddingInlineEnd: "3",
  color: "text.muted",
  fontSize: "small",
  position: "relative",
  minWidth: "[0]",
});

const sameDestLabelClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  fontFamily: "mono",
  fontVariantNumeric: "tabular-nums",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: "[0]",
});

const sameDestActionsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  flexShrink: "0",
});

const previewLineRecipe = cva({
  base: {
    display: "flex",
    alignItems: "baseline",
    minWidth: "full",
    width: "max-content",
    paddingInlineEnd: "4",
    transition: "[none]",
  },
  variants: {
    emphasis: {
      focus: {
        background: "selection.quiet",
        boxShadow: "[inset 3px 0 0 {colors.accent}, inset 0 0 0 1px {colors.accent}]",
      },
      touch: {
        background: "[color-mix(in srgb, {colors.accent} 6%, transparent)]",
      },
      none: {},
    },
  },
  defaultVariants: {
    emphasis: "none",
  },
});

const expandStepBarClass = css({
  display: "flex",
  alignItems: "center",
  gap: "1.5",
  width: "full",
  paddingBlock: "1",
  paddingInline: "3",
  background: "bg.sunken",
  borderTopWidth: "0",
  borderInlineWidth: "0",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "small",
  cursor: "pointer",
  textAlign: "left",
  flexShrink: "0",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

const disclosureBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "[16px]",
  height: "[16px]",
  flexShrink: "0",
  padding: "0",
  borderWidth: "0",
  background: "transparent",
  color: "text.muted",
  cursor: "pointer",
  borderRadius: "sm",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

const leafSpacerClass = css({
  display: "inline-flex",
  width: "[16px]",
  height: "[16px]",
  flexShrink: "0",
});

const lineColClass = css({
  fontFamily: "mono",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
  minWidth: "[4.2em]",
  textAlign: "right",
  flexShrink: "0",
  whiteSpace: "nowrap",
});

const roleIconClass = css({
  display: "inline-flex",
  alignItems: "center",
  flexShrink: "0",
  color: "text.muted",
});

const rowMainClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  flex: "[1]",
  overflow: "hidden",
});

const expressionClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  color: "text",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: "[0]",
});

const inMethodClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
  flexShrink: "0",
});

const edgePillRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    flexShrink: "0",
    paddingInline: "2",
    height: "[18px]",
    borderRadius: "sm",
    fontFamily: "mono",
    fontSize: "small",
    fontWeight: "medium",
    whiteSpace: "nowrap",
  },
  variants: {
    kind: {
      default: {
        background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
        color: "accent",
      },
      element: {
        background: "[color-mix(in srgb, {colors.purple} 14%, transparent)]",
        color: "purple",
      },
    },
  },
  defaultVariants: {
    kind: "default",
  },
});

const edgeKindVariant = (kind: RabbitHoleEdgeKind): "element" | "default" => {
  switch (kind) {
    case "element":
      return "element";
    case "call":
    case "caller":
    case "alias":
    case "field":
    case "return":
    case "spread":
    case "derived":
    case "controls":
    default:
      return "default";
  }
};

const originTextClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
  flexShrink: "0",
});

const rowMetaClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  flexShrink: "0",
  fontFamily: "mono",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
});

const belowChangedClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  paddingInline: "1.5",
  height: "[16px]",
  borderRadius: "full",
  background: "[color-mix(in srgb, {colors.yellow} 16%, transparent)]",
  color: "yellow",
  fontFamily: "mono",
  fontSize: "xs",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

const belowPartialClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  paddingInline: "1.5",
  height: "[16px]",
  borderRadius: "full",
  background: "control.bg",
  color: "text.muted",
  fontFamily: "mono",
  fontSize: "xs",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

const truncationNoticeRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
  height: "[26px]",
  minHeight: "[26px]",
  paddingInlineEnd: "3",
  color: "text.muted",
  fontSize: "small",
  position: "relative",
  minWidth: "[0]",
  background: "bg.sunken",
});

const truncationNoticeLabelClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: "[0]",
});

const truncationLimitTextClass = css({
  fontFamily: "mono",
  fontSize: "xs",
  color: "text.muted",
  whiteSpace: "nowrap",
  flexShrink: "0",
});

const emptyActionsClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  flexWrap: "wrap",
});

const treeErrorBannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
});

const reviewGlyphRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "[14px]",
    height: "[14px]",
    flexShrink: "0",
  },
  variants: {
    status: {
      reviewed: { color: "green" },
      partial: { color: "yellow" },
      unreviewed: { color: "accent" },
      unchanged: { color: "text.muted", opacity: "[0.65]" },
    },
  },
  defaultVariants: {
    status: "unchanged",
  },
});

const deletedBadgeClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  height: "[16px]",
  paddingInline: "1.5",
  borderRadius: "sm",
  fontFamily: "mono",
  fontSize: "xs",
  fontWeight: "semibold",
  background: "[color-mix(in srgb, {colors.red} 14%, transparent)]",
  color: "red",
});

const heuristicTagClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  paddingInline: "1",
});

const lineNumClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: "1",
  minWidth: "[4.2em]",
  paddingInlineEnd: "3",
  paddingInlineStart: "2",
  color: "text.muted",
  userSelect: "none",
  fontVariantNumeric: "tabular-nums",
  flexShrink: "0",
});

const touchMarkerClass = css({
  color: "accent",
  display: "inline-flex",
  alignItems: "center",
});

const lineHtmlClass = css({
  whiteSpace: "pre",
  color: "text",
  flex: "[1]",
});

const previewBannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "2",
  paddingInline: "4",
  paddingBlock: "1.5",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "small",
  color: "text.muted",
  flexShrink: "0",
});

const inlineComposerClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  paddingInline: "4",
  paddingBlock: "2.5",
  background: "bg.raised",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  flexShrink: "0",
});

const composerRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flexWrap: "wrap",
});

const composerTextareaClass = css({
  width: "full",
  minHeight: "[64px]",
  paddingBlock: "2",
  paddingInline: "3",
  fontFamily: "inherit",
  fontSize: "caption",
  lineHeight: "[1.4]",
  background: "bg",
  color: "text",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  resize: "vertical",
  boxSizing: "border-box",
  "&:focus": {
    borderColor: "accent",
    outline: "[none]",
  },
});

const ancestorSelectClass = css({
  height: "controlSm",
  paddingInline: "2",
  fontFamily: "mono",
  fontSize: "small",
  background: "bg",
  color: "text",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "sm",
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

const peekShellClass = css({
  position: "fixed",
  zIndex: "popoverLayer",
  left: "[var(--peek-left, 16px)]",
  top: "[var(--peek-top, 58px)]",
  width: "[var(--peek-width, min(820px, calc(100vw - 24px)))]",
  height: "[var(--peek-height, min(440px, calc(100vh - 70px)))]",
  minWidth: "[420px]",
  minHeight: "[240px]",
  maxWidth: "[calc(100vw - 24px)]",
  maxHeight: "[calc(100vh - var(--peek-min-top, 58px) - 12px)]",
  borderRadius: "lg",
  boxShadow: "pop",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  background: "bg",
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
});

type PeekResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const peekResizeHandleRecipe = cva({
  base: {
    position: "absolute",
    touchAction: "none",
  },
  variants: {
    edge: {
      n: { top: "0", left: "2", right: "2", height: "[6px]", cursor: "ns-resize" },
      s: { bottom: "0", left: "2", right: "2", height: "[6px]", cursor: "ns-resize" },
      e: { right: "0", top: "2", bottom: "2", width: "[6px]", cursor: "ew-resize" },
      w: { left: "0", top: "2", bottom: "2", width: "[6px]", cursor: "ew-resize" },
      ne: { top: "0", right: "0", width: "[12px]", height: "[12px]", cursor: "nesw-resize" },
      nw: { top: "0", left: "0", width: "[12px]", height: "[12px]", cursor: "nwse-resize" },
      se: { bottom: "0", right: "0", width: "[14px]", height: "[14px]", cursor: "nwse-resize" },
      sw: { bottom: "0", left: "0", width: "[12px]", height: "[12px]", cursor: "nesw-resize" },
    },
  },
});

const inspectorEmptyClass = css({
  flex: "[1]",
  minHeight: "[0]",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "5",
});

const emptyIconClass = css({
  color: "accent",
  display: "inline-flex",
  alignItems: "center",
});

const indentGuideClass = css({
  position: "absolute",
  top: "0",
  bottom: "0",
  width: "[1px]",
  background: "hairline",
  pointerEvents: "none",
});

const skeletonWideClass = css({ width: "[76%]" });
const skeletonMediumClass = css({ width: "[62%]" });
const skeletonNarrowClass = css({ width: "[48%]" });

const exprTokenMarkClass = css({
  background: "occurrence",
  color: "text",
  borderRadius: "xs",
  paddingInline: "px",
  fontWeight: "medium",
});

const rootCrumbBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    minWidth: "[0]",
    maxWidth: "full",
    overflow: "hidden",
    paddingBlock: "1",
    paddingInline: "2",
    borderRadius: "sm",
    borderWidth: "0",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    transition: "[none]",
    "&:hover": {
      background: "control.hover",
    },
  },
  variants: {
    active: {
      true: {
        background: "selection.quiet",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
  },
});

export { effectiveRabbitHolePlacement };

const shortPath = (filePath: string): string => {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? filePath : filePath.slice(idx + 1);
};

interface ScopeLimitOverride {
  maxCallsiteFiles?: number;
  maxCandidates?: number;
}

const seedToQueryParams = (
  seed: RabbitHoleSeed,
  limits?: ScopeLimitOverride,
  deepBelow?: boolean,
): RabbitHoleQueryParams => ({
  commit: seed.commit,
  scope: seed.scope,
  path: seed.path,
  line: seed.line,
  column: seed.column,
  ...(seed.side ? { side: seed.side } : {}),
  ...(seed.diffOid ? { diffOid: seed.diffOid } : {}),
  ...(seed.parent ? { parent: seed.parent } : {}),
  ...(seed.paramIndex !== undefined ? { paramIndex: seed.paramIndex } : {}),
  ...(seed.memberName !== undefined ? { memberName: seed.memberName } : {}),
  ...(seed.elementCarrier !== undefined ? { elementCarrier: seed.elementCarrier } : {}),
  ...(seed.transferLabel !== undefined ? { transferLabel: seed.transferLabel } : {}),
  ...(seed.returnTo !== undefined ? { returnTo: seed.returnTo } : {}),
  ...(seed.returnStack !== undefined ? { returnStack: seed.returnStack } : {}),
  ...(seed.repoPath ? { repoPath: seed.repoPath } : {}),
  ...(seed.surface ? { surface: seed.surface } : {}),
  ...(limits?.maxCallsiteFiles !== undefined ? { maxCallsiteFiles: limits.maxCallsiteFiles } : {}),
  ...(limits?.maxCandidates !== undefined ? { maxCandidates: limits.maxCandidates } : {}),
  ...(deepBelow ? { deepBelow: true } : {}),
});

const edgeToQueryParams = (
  base: RabbitHoleSeed,
  parentScope: RabbitHolePayload,
  edge: RabbitHoleEdge,
  limits?: ScopeLimitOverride,
  deepBelow?: boolean,
): RabbitHoleQueryParams => ({
  commit: base.commit,
  scope: base.scope,
  path: edge.cursor.path,
  line: edge.cursor.line,
  column: edge.cursor.column,
  side: parentScope.side,
  ...(base.diffOid ? { diffOid: base.diffOid } : {}),
  ...(base.parent ? { parent: base.parent } : {}),
  ...(edge.cursor.paramIndex !== undefined ? { paramIndex: edge.cursor.paramIndex } : {}),
  ...(edge.cursor.memberName !== undefined ? { memberName: edge.cursor.memberName } : {}),
  ...(edge.cursor.elementCarrier !== undefined
    ? { elementCarrier: edge.cursor.elementCarrier }
    : {}),
  ...(edge.cursor.transferLabel !== undefined ? { transferLabel: edge.cursor.transferLabel } : {}),
  ...(edge.cursor.returnTo !== undefined ? { returnTo: edge.cursor.returnTo } : {}),
  ...(edge.cursor.returnStack !== undefined ? { returnStack: edge.cursor.returnStack } : {}),
  ...(base.repoPath ? { repoPath: base.repoPath } : {}),
  ...(base.surface ? { surface: base.surface } : {}),
  ...(limits?.maxCallsiteFiles !== undefined ? { maxCallsiteFiles: limits.maxCallsiteFiles } : {}),
  ...(limits?.maxCandidates !== undefined ? { maxCandidates: limits.maxCandidates } : {}),
  ...(deepBelow ? { deepBelow: true } : {}),
});

const appearanceToSeed = (
  base: RabbitHoleSeed,
  scope: RabbitHolePayload,
  app: RabbitHoleAppearance,
): RabbitHoleSeed => ({
  commit: base.commit,
  scope: base.scope,
  path: scope.path,
  line: app.line,
  column: app.col,
  side: scope.side,
  surface: base.surface,
  ...(base.repoPath ? { repoPath: base.repoPath } : {}),
  ...(base.diffOid ? { diffOid: base.diffOid } : {}),
  ...(base.parent ? { parent: base.parent } : {}),
  ...(scope.binding.elementCarrier ? { elementCarrier: scope.binding.elementCarrier } : {}),
  symbolHint: scope.binding.displayName,
  ...(base.anchorRect ? { anchorRect: base.anchorRect } : {}),
});

const roleDescription = (role: RabbitHoleAppearanceRole): string => {
  switch (role) {
    case "def":
      return "Declaration / parameter";
    case "write":
      return "Reassigned / mutated";
    case "guard":
      return "Condition / branch guard";
    case "arg":
      return "Passed as argument";
    case "derived":
      return "Used in expression or template";
    case "spread":
      return "Spread into object or props";
    case "return":
      return "Returned from function";
    case "read":
    default:
      return "Read reference";
  }
};

const roleIcon = (role: RabbitHoleAppearanceRole): ReactNode => {
  switch (role) {
    case "def":
      return <Equal size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "write":
      return <PenLine size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "guard":
      return <HelpCircle size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "arg":
      return <CornerDownRight size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "derived":
      return <Braces size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "spread":
      return <Ellipsis size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "return":
      return <CornerDownLeft size={12} strokeWidth={1.5} aria-hidden="true" />;
    case "read":
    default:
      return <Dot size={12} strokeWidth={1.5} aria-hidden="true" />;
  }
};

const placementIcon = (placement: RabbitHolePlacement): ReactNode => {
  switch (placement) {
    case "dock":
      return <PanelBottom size={14} strokeWidth={1.5} aria-hidden="true" />;
    case "peek":
      return <PictureInPicture2 size={14} strokeWidth={1.5} aria-hidden="true" />;
    case "inspector":
    default:
      return <PanelRight size={14} strokeWidth={1.5} aria-hidden="true" />;
  }
};

type FootprintReviewStatus = "reviewed" | "partial" | "unreviewed" | "unchanged";

interface FootprintReviewInfo {
  status: FootprintReviewStatus;
  covered: number;
  total: number;
}

const computeFootprintReview = (
  app: RabbitHoleAppearance,
  scopePath: string,
  marksPayload: MarksPayload | undefined,
  session: SessionWithRanges | null | undefined,
  scopeName: string,
  diffRevs?: { left: string; right: string },
  diffHunks?: readonly DiffHunk[],
): FootprintReviewInfo => {
  if (app.diff.footprint.length === 0) {
    return { status: "unchanged", covered: 0, total: 0 };
  }
  let total = 0;
  for (const span of app.diff.footprint) {
    total += Math.max(0, span.end - span.start + 1);
  }
  if (total === 0) {
    return { status: "unchanged", covered: 0, total: 0 };
  }

  const fileEntry = session ? fileInScope(session, scopeName, scopePath) : null;
  const fileReviewed = fileEntry?.reviewed ?? false;
  const sRevs = session ? scopeRevs(session, scopeName) : null;
  const revs =
    diffRevs ??
    (sRevs?.base
      ? { left: sRevs.base, right: sRevs.head }
      : marksPayload
        ? { left: marksPayload.base, right: marksPayload.head }
        : undefined);

  if (
    !revs ||
    !marksPayload ||
    marksPayload.base !== revs.left ||
    marksPayload.head !== revs.right
  ) {
    return { status: "unreviewed", covered: 0, total };
  }

  const own = fileCoverage(marksPayload, [scopePath], fileReviewed);
  if (own.kind === "all" && !diffHunks) {
    return { status: "reviewed", covered: total, total };
  }

  const eff = effectiveCoverage({
    revs,
    marks: marksPayload,
    fileReviewed,
    path: scopePath,
    hunks: diffHunks ?? EMPTY_HUNKS,
  });

  if (eff.state === "mismatch") {
    return { status: "unreviewed", covered: 0, total };
  }

  let covered = 0;
  for (const span of app.diff.footprint) {
    const set = span.side === "RIGHT" ? eff.coverage.coveredNew : eff.coverage.coveredOld;
    for (let ln = span.start; ln <= span.end; ln++) {
      if (set.has(ln)) covered++;
    }
  }

  const status: FootprintReviewStatus =
    covered >= total ? "reviewed" : covered > 0 ? "partial" : "unreviewed";
  return { status, covered, total };
};

const extractSymbolTerms = (raw: string | undefined): string[] => {
  if (!raw) return [];
  const cleaned = raw.replace(/\(\)$/, "").trim();
  if (!cleaned) return [];
  if (!cleaned.includes(".")) {
    return isIdentifierTerm(cleaned) ? [cleaned] : [];
  }
  const parts = cleaned
    .split(".")
    .map((p) => p.trim())
    .filter(
      (p) => p.length > 0 && p !== "this" && p !== "self" && p !== "cls" && isIdentifierTerm(p),
    );
  const last = parts[parts.length - 1];
  const out: string[] = [];
  if (last) out.push(last);
  for (const p of parts) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
};

const highlightCanvasSymbol = (rawSymbol: string | undefined): void => {
  const primary = extractSymbolTerms(rawSymbol)[0];
  if (!primary) return;
  setOccurrence({
    term: primary,
    wholeWord: true,
    slotKey: occurrenceSlotKey(primary, true),
    at: null,
  });
};

const findExcerptTokenSegment = (app: RabbitHoleAppearance): Segment | null => {
  const excerpt = app.excerpt;
  if (!excerpt) return null;
  if (
    app.excerptSpan &&
    app.excerptSpan.start >= 0 &&
    app.excerptSpan.end > app.excerptSpan.start &&
    app.excerptSpan.end <= excerpt.length
  ) {
    return app.excerptSpan;
  }
  const tokenLen = Math.max(0, app.endCol - app.col);
  if (tokenLen > 0 && app.col >= 0 && app.col + tokenLen <= excerpt.length) {
    return { start: app.col, end: app.col + tokenLen };
  }
  return null;
};

const HighlightedExcerpt = ({
  app,
  hasBadge = false,
}: {
  app: RabbitHoleAppearance;
  hasBadge?: boolean;
}): ReactNode => {
  const seg = useMemo(() => findExcerptTokenSegment(app), [app]);
  if (!seg) return app.excerpt;
  const threshold = hasBadge ? 14 : 32;
  const prefixStart = seg.start > threshold ? Math.max(0, seg.start - 5) : 0;
  return (
    <>
      {prefixStart > 0
        ? `…${app.excerpt.slice(prefixStart, seg.start)}`
        : seg.start > 0
          ? app.excerpt.slice(0, seg.start)
          : null}
      <mark className={exprTokenMarkClass} data-rabbit-expr-mark="">
        {app.excerpt.slice(seg.start, seg.end)}
      </mark>
      {seg.end < app.excerpt.length ? app.excerpt.slice(seg.end) : null}
    </>
  );
};

const computePreviewWindow = (
  app: RabbitHoleAppearance,
  scope: RabbitHolePayload,
  mode: PreviewScopeMode,
  uiContext: number,
  extraAbove: number,
  extraBelow: number,
): { windowStart: number; windowEnd: number; maxLines: number } => {
  if (mode === "full") {
    return { windowStart: 1, windowEnd: 1_000_000, maxLines: 1_000_000 };
  }
  if (mode === "function") {
    const fnStart = scope.enclosingSymbol?.startLine ?? Math.max(1, app.line - 28);
    const fnEnd = scope.enclosingSymbol?.endLine ?? app.line + 28;
    const windowStart = Math.max(1, fnStart - 2 - extraAbove);
    const windowEnd = Math.max(app.line + 4, fnEnd + 2 + extraBelow);
    return {
      windowStart,
      windowEnd,
      maxLines: Math.max(200, windowEnd - windowStart + 1),
    };
  }
  const pad = Math.max(6, uiContext >= FULL_CONTEXT ? 40 : uiContext);
  const startBase = Math.max(1, (app.statementRange?.startLine ?? app.line) - pad - extraAbove);
  const endBase = Math.max(
    app.line + pad,
    (app.statementRange?.endLine ?? app.line) + pad + 1 + extraBelow,
  );
  const cap = PREVIEW_MAX_LINES + extraAbove + extraBelow + Math.max(0, pad - 6) * 2;
  let windowStart = startBase;
  let windowEnd = Math.min(endBase, windowStart + cap - 1);
  if (app.line > windowEnd) {
    windowStart = Math.max(1, app.line - Math.floor(cap / 2));
    windowEnd = windowStart + cap - 1;
  }
  return { windowStart, windowEnd, maxLines: cap };
};

const hunkContainsFocusInWindow = (
  file: DiffFile,
  side: Side,
  focusLine: number,
  windowStart: number,
  windowEnd: number,
): boolean => {
  if (focusLine < windowStart || focusLine > windowEnd) return false;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const lineNum = side === "LEFT" ? line.oldNumber : line.newNumber;
      if (lineNum === focusLine) {
        return true;
      }
    }
  }
  return false;
};

const buildSnippetRows = (
  htmlLines: readonly string[] | null,
  plainLines: readonly string[] | null,
  focusLine: number,
  fromLine: number,
  toLine: number,
  maxLines: number,
): Array<{ line: number; html: string }> | null => {
  const total = htmlLines?.length ?? plainLines?.length ?? 0;
  if (total === 0) return null;
  const rawStart = Math.max(1, fromLine);
  const rawEnd = Math.min(total, toLine);
  let from = rawStart;
  let to = rawEnd;
  if (to - from + 1 > maxLines) {
    const half = Math.floor((maxLines - 1) / 2);
    from = Math.max(rawStart, Math.min(focusLine - half, rawEnd - (maxLines - 1)));
    to = Math.min(rawEnd, from + maxLines - 1);
  }
  if (focusLine < from) from = Math.max(1, focusLine - 3);
  if (focusLine > to) to = Math.min(total, focusLine + 3);

  const out: Array<{ line: number; html: string }> = [];
  for (let ln = from; ln <= to; ln++) {
    const rawHtml = htmlLines?.[ln - 1];
    const text = plainLines?.[ln - 1] ?? "";
    out.push({
      line: ln,
      html: rawHtml !== undefined ? sanitizeHtml(rawHtml) : escapeHtml(text),
    });
  }
  return out;
};

const measurePeekMinTop = (): number => {
  if (typeof document === "undefined") return PEEK_HEADER_FALLBACK_TOP;
  const toolbar = document.querySelector<HTMLElement>("[data-toolbar]");
  const rectBottom = toolbar ? Math.ceil(toolbar.getBoundingClientRect().bottom) : 0;
  return Math.max(PEEK_HEADER_FALLBACK_TOP, rectBottom + PEEK_HEADER_CLEARANCE);
};

const computePeekBox = (
  anchorRect: RabbitHoleAnchorRect | null | undefined,
  desiredWidth: number,
  desiredHeight: number,
): { left: number; top: number; width: number; height: number; minTop: number } => {
  const vw =
    typeof window !== "undefined"
      ? window.innerWidth || document.documentElement.clientWidth || 1280
      : 1280;
  const vh =
    typeof window !== "undefined"
      ? window.innerHeight || document.documentElement.clientHeight || 800
      : 800;
  const minTop = measurePeekMinTop();
  const maxW = Math.max(280, vw - 2 * PEEK_MARGIN);
  const maxH = Math.max(220, vh - minTop - PEEK_MARGIN);
  const width = Math.min(maxW, Math.max(Math.min(PEEK_MIN_WIDTH, maxW), desiredWidth));
  const height = Math.min(maxH, Math.max(Math.min(PEEK_MIN_HEIGHT, maxH), desiredHeight));

  if (!anchorRect) {
    return {
      left: Math.max(PEEK_MARGIN, Math.round((vw - width) / 2)),
      top: Math.max(minTop, Math.round((vh - height) / 2)),
      width,
      height,
      minTop,
    };
  }

  const maxLeft = Math.max(PEEK_MARGIN, vw - width - PEEK_MARGIN);
  const left = Math.max(PEEK_MARGIN, Math.min(anchorRect.left, maxLeft));

  const spaceBelow = vh - anchorRect.bottom - PEEK_GAP - PEEK_MARGIN;
  const spaceAbove = anchorRect.top - PEEK_GAP - minTop;

  if (spaceBelow < height && spaceAbove > spaceBelow) {
    const top = Math.max(minTop, anchorRect.top - height - PEEK_GAP);
    return { left, top, width, height, minTop };
  }
  const top = Math.max(minTop, Math.min(anchorRect.bottom + PEEK_GAP, vh - height - PEEK_MARGIN));
  return { left, top, width, height, minTop };
};

interface TrailStep {
  scope: RabbitHolePayload;
  app: RabbitHoleAppearance;
  edge?: RabbitHoleEdge;
}

type TreeItem =
  | {
      kind: "scope-header";
      id: string;
      depth: number;
      scope: RabbitHolePayload;
      viaEdge: RabbitHoleEdge | null;
      hiddenCount: number;
    }
  | {
      kind: "appearance";
      rowId: string;
      parentRowId: string | null;
      depth: number;
      scope: RabbitHolePayload;
      app: RabbitHoleAppearance;
      activeEdges: readonly RabbitHoleEdge[];
      isExpanded: boolean;
      review: FootprintReviewInfo;
      trail: readonly TrailStep[];
    }
  | {
      kind: "same-dest";
      id: string;
      depth: number;
      branchKey: string;
      firstRowId: string;
      firstLine: number;
      firstOrdinal?: number;
    }
  | {
      kind: "cycle";
      id: string;
      depth: number;
      edge: RabbitHoleEdge;
    }
  | {
      kind: "branch-loading";
      id: string;
      depth: number;
    }
  | {
      kind: "branch-error";
      id: string;
      depth: number;
      onRetry: () => void;
    }
  | {
      kind: "truncation-notice";
      id: string;
      depth: number;
      scopeInstanceId: string;
      appRowId: string | null;
      cap: RabbitHoleTruncationCap | null;
      isRefetching: boolean;
    };

const formatTruncationMessage = (cap: RabbitHoleTruncationCap | null): string => {
  if (!cap) {
    return "Partial results — repository search reached its scan limit";
  }
  if (cap.kind === "callsite_files") {
    return cap.total !== undefined
      ? `Showing callers from ${cap.scanned} of ${cap.total} matching files`
      : `Showing callers from first ${cap.scanned} matching files`;
  }
  return cap.total !== undefined
    ? `Showing ${cap.scanned} of ${cap.total} matching targets`
    : `Showing first ${cap.scanned} matching targets`;
};

const formatScopePartialTooltip = (
  scope: RabbitHolePayload,
  dirCaps: readonly RabbitHoleTruncationCap[],
): string => {
  if (dirCaps.length > 0) {
    return dirCaps.map((c) => formatTruncationMessage(c)).join(" · ");
  }
  return scope.complete ? "" : "Partial results — repository search reached its scan limit";
};

type AppearanceTreeItem = Extract<TreeItem, { kind: "appearance" }>;

const isAppearanceChanged = (r: AppearanceTreeItem): boolean =>
  r.app.diff.footprint.length > 0 ||
  r.app.diff.state === "added" ||
  r.app.diff.state === "modified" ||
  r.app.diff.state === "deleted";

const isAppearanceUnreviewed = (r: AppearanceTreeItem): boolean =>
  r.review.status === "unreviewed" || r.review.status === "partial";

/** A blob permalink on the host's web origin; the bare `path#Lline` while it is unknown. */
const buildGithubPermalink = (
  webUrl: WebUrlBuilder | undefined,
  repoPath: string,
  sha: string,
  path: string,
  line: number,
): string => {
  if (!webUrl || !repoPath || !sha) return `${path}#L${line}`;
  const encodedPath = path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return webUrl(
    `/${encodeURIComponent(repoPath).replace(/%2F/gi, "/")}/blob/${encodeURIComponent(sha)}/${encodedPath}#L${line}`,
  );
};

/** A form of the preview's own, open at a row. */
interface OpenForm {
  readonly kind: "note" | "comment";
  readonly place: string;
  readonly hasText: () => boolean;
}

/** A row of the trace, for the text typed at it (`unfinishedNoteKey`). */
const unfinishedPlace = (
  seed: RabbitHoleSeed,
  scope: RabbitHolePayload,
  app: RabbitHoleAppearance,
): UnfinishedPlace => ({
  path: scope.path,
  side: scope.side,
  line: app.line,
  content: scope.blob ?? `commit:${seed.commit}`,
});

type UntouchedFormState = { kind: "untouched-comment" } | { kind: "blob-note" } | null;

interface RabbitHolePreviewProps {
  seed: RabbitHoleSeed;
  scope: RabbitHolePayload;
  app: RabbitHoleAppearance;
  trail: readonly TrailStep[];
  canReview: boolean;
  isRootAppearance: boolean;
  composerMode: UntouchedFormState;
  onSetComposerMode: (mode: UntouchedFormState) => void;
  /** The diff excerpt's handle, null while the preview shows no diff rows. */
  sliceRef: Ref<DiffRowsSliceHandle>;
  /** Asked when the trace moves to another revision: the open form's place, if its text is kept. */
  onOpenForm: (form: OpenForm | null) => void;
  onReRoot: (scope: RabbitHolePayload, app: RabbitHoleAppearance) => void;
  onJump: (scope: RabbitHolePayload, app: RabbitHoleAppearance, split: boolean) => void;
}

const RabbitHolePreview = ({
  seed,
  scope,
  app,
  trail,
  canReview,
  isRootAppearance,
  composerMode,
  onSetComposerMode,
  sliceRef,
  onOpenForm,
  onReRoot,
  onJump,
}: RabbitHolePreviewProps): ReactNode => {
  const pr = useUi((state) => state.pr);
  const view = useUi((state) => state.view);
  const uiContext = useUi(effectiveContext);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const session = useConsumerSession(pr);
  const webUrl = useWebUrl();
  const previewRootRef = useRef<HTMLDivElement | null>(null);

  const [previewScope, setPreviewScope] = useState<PreviewScopeMode>("snippet");
  const [extraAbove, setExtraAbove] = useState(0);
  const [extraBelow, setExtraBelow] = useState(0);

  const { windowStart, windowEnd, maxLines } = useMemo(
    () => computePreviewWindow(app, scope, previewScope, uiContext, extraAbove, extraBelow),
    [app, scope, previewScope, uiContext, extraAbove, extraBelow],
  );

  const needsFullDiffContext =
    previewScope !== "snippet" || extraAbove > 0 || extraBelow > 0 || uiContext >= FULL_CONTEXT;
  const diffOverrides = useMemo(
    () => ({
      scope: seed.scope,
      context: needsFullDiffContext ? FULL_CONTEXT : uiContext,
    }),
    [seed.scope, needsFullDiffContext, uiContext],
  );

  const diffQueryResult = useDiff(
    scope.fileInDiff && canReview ? scope.path : null,
    snapshotId,
    diffOverrides,
  );
  const diffData: DiffResponse | undefined = diffQueryResult.data;
  const diffFile: DiffFile | null = useMemo(() => {
    if (!diffData || diffQueryResult.isPlaceholderData) return null;
    return (
      diffData.files.find((entry) => (entry.displayPath ?? entry.path) === scope.path) ??
      diffData.files[0] ??
      null
    );
  }, [diffData, diffQueryResult.isPlaceholderData, scope.path]);

  const hasOverlappingHunks = useMemo(
    () =>
      Boolean(
        scope.fileInDiff &&
        diffFile &&
        hunkContainsFocusInWindow(diffFile, scope.side, app.line, windowStart, windowEnd),
      ),
    [scope.fileInDiff, diffFile, scope.side, app.line, windowStart, windowEnd],
  );

  const useDiffSliceMode = Boolean(scope.fileInDiff && diffFile && diffData && hasOverlappingHunks);

  const previewScopeOptions = useMemo<ReadonlyArray<SegmentedOption<PreviewScopeMode>>>(() => {
    const enc = scope.enclosingSymbol;
    const middleLabel =
      enc?.kind === "class"
        ? "Class"
        : enc?.kind === "method"
          ? "Method"
          : enc
            ? "Function"
            : "Expanded";
    const middleTooltip = enc ? `Show entire ${enc.name}` : "Show wider surrounding context";
    return [
      {
        value: "snippet",
        label: "Context",
        tooltip: "Lines surrounding the selected appearance",
      },
      {
        value: "function",
        label: middleLabel,
        tooltip: middleTooltip,
      },
      {
        value: "full",
        label: "File",
        tooltip: "Show the entire file",
      },
    ];
  }, [scope.enclosingSymbol]);

  const blobTarget = useMemo(
    () => ({
      commit: seed.commit,
      side: scope.side,
      surface: seed.surface,
      ...(seed.repoPath ? { repoPath: seed.repoPath } : {}),
    }),
    [seed.commit, scope.side, seed.surface, seed.repoPath],
  );

  const { htmlLines, plainLines } = useCandidateFileLines(
    blobTarget,
    scope.path,
    !useDiffSliceMode,
    scope.blob,
  );

  const activeSpan = useMemo<SliceTokenSpan>(
    () => ({
      side: scope.side,
      line: app.line,
      startCol: app.col,
      endCol: app.endCol,
    }),
    [scope.side, app.line, app.col, app.endCol],
  );

  const peerSegmentsByLine = useMemo(() => {
    const map = new Map<number, Segment[]>();
    for (const entry of scope.appearances) {
      if (entry.key === app.key || entry.endCol <= entry.col) continue;
      let list = map.get(entry.line);
      if (!list) {
        list = [];
        map.set(entry.line, list);
      }
      list.push({ start: entry.col, end: entry.endCol });
    }
    return map;
  }, [scope.appearances, app.key]);

  const peerSpansByKey = useMemo(() => {
    const map = new Map<string, Segment[]>();
    for (const [line, segs] of peerSegmentsByLine) {
      map.set(`${scope.side}:${line}`, segs);
    }
    return map;
  }, [peerSegmentsByLine, scope.side]);

  const appearanceRoleByLine = useMemo(() => {
    const map = new Map<number, RabbitHoleAppearanceRole>();
    for (const entry of scope.appearances) {
      if (entry.key === app.key || !map.has(entry.line)) {
        map.set(entry.line, entry.role);
      }
    }
    return map;
  }, [scope.appearances, app.key]);

  const snippetRows = useMemo(
    () =>
      useDiffSliceMode
        ? null
        : buildSnippetRows(htmlLines, plainLines, app.line, windowStart, windowEnd, maxLines),
    [useDiffSliceMode, htmlLines, plainLines, app.line, windowStart, windowEnd, maxLines],
  );

  // Covered by search the preview writes no scroll, and showing again moves it only if what it
  // shows changed meanwhile.
  const covered = useDockCovered();
  const landing = JSON.stringify([
    scope.path,
    scope.side,
    app.key,
    app.line,
    snippetRows?.length ?? null,
    useDiffSliceMode,
    view,
    previewScope,
  ]);
  const landedRef = useRef<string | null>(null);
  useEffect(() => {
    const root = previewRootRef.current;
    if (!root || covered || landedRef.current === landing) return undefined;
    landedRef.current = null;
    const selector = useDiffSliceMode ? '[data-slice-focus="true"]' : '[data-preview-focus="true"]';
    const scrollNow = (): boolean => {
      const targetRow = root.querySelector<HTMLElement>(selector);
      if (!targetRow) return false;
      targetRow.scrollIntoView?.({ block: "center" });
      landedRef.current = landing;
      return true;
    };
    if (scrollNow()) return undefined;
    const frameId = requestAnimationFrame(() => {
      scrollNow();
    });
    return () => cancelAnimationFrame(frameId);
  }, [landing, useDiffSliceMode, covered]);

  // Changed ancestors along active trail (nearest to root) for untouched-file comments.
  const changedAncestors = useMemo(() => {
    const ancestors = trail.slice(0, -1);
    const matching = ancestors.filter(
      (step) => step.scope.fileInDiff && step.app.diff.footprint.length > 0,
    );
    return matching.toReversed();
  }, [trail]);

  const previewTargetKey = `${scope.path}\0${app.key}`;
  const [prevPreviewKey, setPrevPreviewKey] = useState(previewTargetKey);
  if (prevPreviewKey !== previewTargetKey) {
    setPrevPreviewKey(previewTargetKey);
    setExtraAbove(0);
    setExtraBelow(0);
  }

  const repoPath = seed.repoPath || pr?.repoPath || session?.repo || "";
  const sha = seed.commit || session?.head || "";

  const formOn = unfinishedPlace(seed, scope, app);
  const note = useUnfinishedNote(unfinishedNoteKey({ kind: "note", on: formOn }));
  const { name: noteName, body: noteBody } = note.value;

  // Each ancestor keeps its own text, and the comment opens on the first that has some, else the
  // nearest. From then on it stays on the one it is being written for, while the trace has it.
  const ancestorKeys = changedAncestors.map((step) =>
    unfinishedNoteKey({
      kind: "comment",
      on: formOn,
      postsTo: unfinishedPlace(seed, step.scope, step.app),
    }),
  );
  const commentTarget = composerMode?.kind === "untouched-comment" ? previewTargetKey : null;
  const [chosen, setChosen] = useState<{ target: string; key: string } | null>(null);
  if (commentTarget === null) {
    if (chosen !== null) setChosen(null);
  } else if (chosen?.target !== commentTarget || !ancestorKeys.includes(chosen.key)) {
    const kept = useUi.getState().unfinishedNotes;
    const key = ancestorKeys.find((candidate) => candidate in kept) ?? ancestorKeys[0];
    if (key !== undefined) setChosen({ target: commentTarget, key });
    else if (chosen !== null) setChosen(null);
  }
  const chosenIdx = chosen ? ancestorKeys.indexOf(chosen.key) : -1;
  const chosenAncestor = changedAncestors[chosenIdx] ?? null;
  const comment = useUnfinishedNote(chosen?.key ?? "");

  // `chosen` is a new object each time the form opens or its ancestor changes, so it also says
  // which form a post was sent from.
  const [submittedFrom, setSubmittedFrom] = useState<typeof chosen>(null);
  /** This form's own post is out. */
  const submitting = chosen !== null && submittedFrom === chosen;
  /** The form on screen, read when a post lands. */
  const shownRef = useRef<typeof chosen>(null);
  useEffect(() => {
    shownRef.current = chosen;
    return () => {
      shownRef.current = null;
    };
  }, [chosen]);

  const buildDefaultAncestorDraft = useCallback(
    (ancestorStep: TrailStep | null): string => {
      const permalink = buildGithubPermalink(webUrl, repoPath, sha, scope.path, app.line);
      if (!ancestorStep) return `Downstream in ${permalink}\n\n`;
      const idx = trail.findIndex(
        (s) =>
          s.scope.scopeKey === ancestorStep.scope.scopeKey && s.app.key === ancestorStep.app.key,
      );
      const slice = idx >= 0 ? trail.slice(idx) : [ancestorStep, { scope, app }];
      const breadcrumb = slice
        .map((s) => `\`${s.scope.binding.displayName}\` (${shortPath(s.scope.path)}:${s.app.line})`)
        .join(" → ");
      return `Downstream in ${permalink}\n\nTrail: ${breadcrumb}\n\n`;
    },
    [webUrl, repoPath, sha, scope, app, trail],
  );

  // Text cleared by hand isn't kept, and the template doesn't come back under the caret.
  const [cleared, setCleared] = useState<{ key: string; text: string } | null>(null);
  if (chosen === null && cleared !== null) setCleared(null);
  const commentTemplate = buildDefaultAncestorDraft(chosenAncestor);
  const commentBody =
    comment.value.body ||
    (cleared !== null && cleared.key === chosen?.key ? cleared.text : commentTemplate);
  const handleCommentChange = (body: string): void => {
    if (!chosen) return;
    const blank = body.trim() === "";
    setCleared(blank ? { key: chosen.key, text: body } : null);
    if (blank || body === commentTemplate) comment.drop();
    else comment.save({ name: "", body });
  };

  const closeForm = (): void => onSetComposerMode(null);
  const dismissForm = (): void => {
    if (composerMode?.kind === "blob-note") note.drop();
    // Text already sent is kept until its post lands, in case it fails.
    else if (!submitting) comment.drop();
    closeForm();
  };
  useDismissible(composerMode !== null, dismissForm);
  const handleFormKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    dismissForm();
  };

  const formKind =
    composerMode === null ? null : composerMode.kind === "blob-note" ? "note" : "comment";
  const formHasText = formKind === "comment" ? comment.hasText : note.hasText;
  const formPlace = `${scope.path}:${app.line}`;
  useEffect(() => {
    if (formKind === null) return undefined;
    onOpenForm({ kind: formKind, place: formPlace, hasText: formHasText });
    return () => onOpenForm(null);
  }, [formKind, formPlace, formHasText, onOpenForm]);

  const handleSubmitNote = (): void => {
    const trimmedName = noteName.trim() || scope.binding.displayName;
    const trimmedBody = noteBody.trim();
    void createNote(scope.side, app.line, trimmedName, trimmedBody || undefined, {
      path: scope.path,
      blobSha: scope.blob ?? undefined,
      scope: seed.scope,
      onSaved: note.dropSent(),
    });
    closeForm();
  };

  const ancestorSide = chosenAncestor?.scope.side ?? "RIGHT";
  const ancestorLine = chosenAncestor?.app.line ?? 0;
  const tracedPath = chosenAncestor?.scope.path ?? "";
  // A deleted line is traced under the file's old name; a comment names the file as the diff does.
  const ancestorPath =
    (ancestorSide === "LEFT" && session
      ? filesInScope(session, seed.scope).find((file) => file.oldPath === tracedPath)?.path
      : undefined) ?? tracedPath;
  const ancestorKey =
    pr && chosenAncestor ? commentKey(pr, ancestorPath, ancestorSide, ancestorLine) : null;
  const ancestorInflight = useInflight(ancestorKey);
  const handleSubmitAncestorComment = async (): Promise<void> => {
    const body = commentBody.trim();
    // One comment per anchor at a time, wherever it was sent from (as the diff's composer).
    if (!body || ancestorKey === null || isInflight(ancestorKey)) return;
    // The trace reads its own side at `seed.commit`: that is what the line is numbered in.
    const sides = session ? scopeRevs(session, seed.scope) : null;
    const revs =
      sides?.base != null
        ? {
            left: ancestorSide === "LEFT" ? seed.commit : sides.base,
            right: ancestorSide === "RIGHT" ? seed.commit : sides.head,
            leftCommit: leftCommitOf(session, seed.scope, tracedPath),
            leftPath: tracedPath,
          }
        : undefined;
    const dropSent = comment.dropSent();
    setSubmittedFrom(chosen);
    try {
      const outcome = await addCommentAt(
        { path: ancestorPath, oldPath: tracedPath, displayPath: ancestorPath },
        {
          path: ancestorPath,
          side: ancestorSide,
          line: ancestorLine,
          ...(revs ? { revs } : {}),
        },
        body,
        "review",
        seed.scope,
        true,
      );
      if (outcome.posted) {
        dropSent();
        if (shownRef.current === chosen) closeForm();
      }
    } finally {
      setSubmittedFrom((current) => (current === chosen ? null : current));
    }
  };

  const sliceProps: DiffRowsSliceProps | null =
    useDiffSliceMode && diffFile && diffData
      ? {
          file: diffFile,
          revs: diffData.revs,
          scope: seed.scope,
          focusSide: scope.side,
          focusLine: app.line,
          fromLine: windowStart,
          toLine: windowEnd,
          activeSpan,
          peerSpansByKey,
          view,
        }
      : null;

  const totalBlobLines = htmlLines?.length ?? plainLines?.length ?? 0;
  const maxDiffLine = useMemo(() => {
    if (!diffFile) return 0;
    let max = 0;
    for (const hunk of diffFile.hunks) {
      for (const l of hunk.lines) {
        const n = scope.side === "LEFT" ? l.oldNumber : l.newNumber;
        if (n !== null && n > max) max = n;
      }
    }
    return max;
  }, [diffFile, scope.side]);
  const canExpandAbove = previewScope !== "full" && windowStart > 1;
  const canExpandBelow =
    previewScope !== "full" &&
    (useDiffSliceMode ? maxDiffLine === 0 || windowEnd < maxDiffLine : windowEnd < totalBlobLines);

  return (
    <div ref={previewRootRef} className={explorerClasses.previewPane} data-rabbit-preview="">
      <div className={explorerClasses.previewHeader}>
        <div className={explorerClasses.previewMeta}>
          <span className={explorerClasses.previewPath} title={scope.path}>
            {shortPath(scope.path)}
          </span>
          {scope.enclosingSymbol?.name && (
            <span className={explorerClasses.previewEnclosing}>· {scope.enclosingSymbol.name}</span>
          )}
          <span className={explorerClasses.previewLineNum}>:{app.line}</span>
          {!scope.fileInDiff && (
            <Chip size="sm" data-rabbit-preview-state="untouched">
              Not changed in this PR
            </Chip>
          )}
          {scope.fileInDiff && app.diff.state === "context" && (
            <Chip size="sm" data-rabbit-preview-state="context">
              Unchanged context
            </Chip>
          )}
        </div>

        <div className={explorerClasses.previewActions}>
          <Segmented
            size="mini"
            aria-label="Preview scope"
            value={previewScope}
            onValueChange={(next) => {
              setPreviewScope(next);
              setExtraAbove(0);
              setExtraBelow(0);
            }}
            options={previewScopeOptions}
          />
          {!isRootAppearance && (
            <Tooltip
              content={withShortcut("Start a fresh trace from this symbol", "rabbit.reRoot")}
            >
              <Button variant="ghost" size="sm" onClick={() => onReRoot(scope, app)}>
                Trace from here
              </Button>
            </Tooltip>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={(event) => onJump(scope, app, event.metaKey || event.ctrlKey)}
          >
            Open in diff
            <Kbd variant="plain">{shortcutText("rabbit.open")}</Kbd>
          </Button>
        </div>
      </div>

      {composerMode?.kind === "blob-note" && (
        <form
          className={inlineComposerClass}
          data-rabbit-note-form=""
          onKeyDown={handleFormKeyDown}
          onSubmit={(event) => {
            event.preventDefault();
            handleSubmitNote();
          }}
        >
          <div className={composerRowClass}>
            <TextInput
              size="sm"
              autoFocus
              aria-label="Note label"
              placeholder={`Label for ${shortPath(scope.path)}:${app.line}…`}
              value={noteName}
              onChange={(event) => note.save({ name: event.target.value, body: noteBody })}
            />
            <TextInput
              size="sm"
              aria-label="Note details"
              placeholder="Optional note…"
              value={noteBody}
              onChange={(event) => note.save({ name: noteName, body: event.target.value })}
            />
            <Button type="submit" variant="primary" size="sm">
              Save note
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={dismissForm}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {composerMode?.kind === "untouched-comment" && (
        <div
          className={inlineComposerClass}
          data-rabbit-untouched-comment=""
          onKeyDown={handleFormKeyDown}
        >
          <div className={composerRowClass}>
            <span>
              {scope.fileInDiff
                ? `${shortPath(scope.path)}:${app.line} is outside this PR's diff hunks.`
                : `${shortPath(scope.path)} is not changed in this PR.`}
            </span>
            <Button
              variant="default"
              size="sm"
              disabled={submitting}
              onClick={() => onSetComposerMode({ kind: "blob-note" })}
            >
              Save private note on {shortPath(scope.path)}:{app.line}
            </Button>
            <Button variant="ghost" size="sm" disabled={submitting} onClick={dismissForm}>
              Cancel
            </Button>
          </div>

          {chosenAncestor ? (
            <>
              <div className={composerRowClass}>
                <span>Comment on changed PR ancestor:</span>
                {changedAncestors.length > 1 ? (
                  <select
                    aria-label="Changed PR ancestor"
                    className={ancestorSelectClass}
                    disabled={submitting}
                    value={String(chosenIdx)}
                    onChange={(event) => {
                      const key = ancestorKeys[Number(event.target.value)];
                      if (key !== undefined) setChosen({ target: previewTargetKey, key });
                    }}
                  >
                    {changedAncestors.map((step, idx) => (
                      <option key={`${step.scope.scopeKey}:${step.app.key}`} value={String(idx)}>
                        {shortPath(step.scope.path)}:{step.app.line} (
                        {step.scope.binding.displayName})
                      </option>
                    ))}
                  </select>
                ) : (
                  <Chip size="sm" mono>
                    {shortPath(chosenAncestor.scope.path)}:{chosenAncestor.app.line}
                  </Chip>
                )}
              </div>
              <textarea
                className={composerTextareaClass}
                autoFocus
                aria-label="Comment on changed PR ancestor"
                value={commentBody}
                disabled={submitting}
                onChange={(event) => handleCommentChange(event.target.value)}
              />
              <div className={composerRowClass}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!commentBody.trim() || ancestorInflight}
                  aria-busy={submitting || undefined}
                  onClick={() => void handleSubmitAncestorComment()}
                >
                  Comment on {shortPath(chosenAncestor.scope.path)}:{chosenAncestor.app.line}
                </Button>
              </div>
            </>
          ) : (
            <div className={composerRowClass}>
              <span>No changed line on this trail to anchor a GitHub diff comment.</span>
            </div>
          )}
        </div>
      )}

      {scope.fileInDiff && diffQueryResult.isPending && (
        <div className={previewBannerClass} data-rabbit-preview-banner="">
          <LoadingLine size="sm" inline text="Loading diff hunks…" />
        </div>
      )}
      {scope.fileInDiff && !diffQueryResult.isPending && !useDiffSliceMode && (
        <div className={previewBannerClass} data-rabbit-preview-banner="">
          <span>Unchanged in this scope — outside diff hunks</span>
        </div>
      )}

      <div className={explorerClasses.previewBody}>
        {canExpandAbove && (sliceProps !== null || snippetRows !== null) && (
          <button
            type="button"
            className={expandStepBarClass}
            data-rabbit-expand="above"
            onClick={() => setExtraAbove((n) => n + 20)}
          >
            <ChevronUp size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>Show more lines above (from line {windowStart})</span>
          </button>
        )}
        {sliceProps ? (
          <DiffRowsSlice ref={sliceRef} {...sliceProps} />
        ) : snippetRows ? (
          <div className={explorerClasses.previewCode}>
            {snippetRows.map((row) => {
              const isFocus = row.line === app.line;
              const peerSegs = peerSegmentsByLine.get(row.line);
              const role = appearanceRoleByLine.get(row.line);
              const hasAppearance = isFocus || Boolean(peerSegs && peerSegs.length > 0);
              const emphasis = isFocus ? "focus" : hasAppearance ? "touch" : "none";
              let markedHtml =
                peerSegs && peerSegs.length > 0
                  ? markRanges(row.html, peerSegs, "occurrence")
                  : row.html;
              if (isFocus && app.endCol > app.col) {
                markedHtml = markRanges(
                  markedHtml,
                  [{ start: app.col, end: app.endCol }],
                  "find-current",
                );
              }
              return (
                <div
                  key={row.line}
                  data-preview-line={row.line}
                  data-preview-focus={isFocus ? "true" : undefined}
                  data-touch-role={role}
                  className={previewLineRecipe({ emphasis })}
                >
                  <span className={lineNumClass}>
                    {role && (
                      <span className={touchMarkerClass} title={roleDescription(role)}>
                        {roleIcon(role)}
                      </span>
                    )}
                    <span>{row.line}</span>
                  </span>
                  <span
                    className={lineHtmlClass}
                    dangerouslySetInnerHTML={{ __html: markedHtml }}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className={explorerClasses.skeletonWrap} aria-busy="true">
            <div className={`${explorerClasses.skeletonBar} ${skeletonWideClass}`} />
            <div className={`${explorerClasses.skeletonBar} ${skeletonMediumClass}`} />
            <div className={`${explorerClasses.skeletonBar} ${skeletonNarrowClass}`} />
          </div>
        )}
        {canExpandBelow && (sliceProps !== null || snippetRows !== null) && (
          <button
            type="button"
            className={expandStepBarClass}
            data-rabbit-expand="below"
            onClick={() => setExtraBelow((n) => n + 20)}
          >
            <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
            <span>Show more lines below</span>
          </button>
        )}
      </div>
    </div>
  );
};

interface ScopeHeaderRowProps {
  depth: number;
  scope: RabbitHolePayload;
  viaEdge: RabbitHoleEdge | null;
  hiddenCount: number;
  direction: RabbitHoleDirection;
}

const ScopeHeaderRow = memo(function ScopeHeaderRow({
  depth,
  scope,
  viaEdge,
  hiddenCount,
  direction,
}: ScopeHeaderRowProps): ReactNode {
  const indentPx = 8 + depth * 14;
  const scopeUntouched = !scope.fileInDiff;
  const scopeUnchanged =
    scope.fileInDiff &&
    !scope.enclosingChanged &&
    scope.appearances.every((a) => a.diff.footprint.length === 0);
  const headerLine =
    scope.enclosingSymbol?.startLine ?? scope.appearances[0]?.line ?? viaEdge?.targetLine ?? 1;
  const rawTransferText = scope.transferLabel ?? viaEdge?.label ?? null;
  const fullTransferText =
    rawTransferText && viaEdge?.qualifier && !rawTransferText.includes(viaEdge.qualifier)
      ? `${rawTransferText} · ${viaEdge.qualifier}`
      : rawTransferText;

  const allCaps = scope.truncations ?? [];
  const dirCaps = allCaps.filter((c) => c.direction === direction);
  const hasNoDirInfo =
    allCaps.length === 0 && scope.appearances.every((a) => (a.truncations?.length ?? 0) === 0);
  const showPartial = !scope.complete && (dirCaps.length > 0 || hasNoDirInfo);

  return (
    <div
      data-rabbit-scope-header=""
      className={scopeHeaderRowClass}
      style={{ paddingInlineStart: `${indentPx}px` }}
    >
      {Array.from({ length: depth }, (_, idx) => (
        <span
          key={idx}
          className={indentGuideClass}
          style={{ left: `${15 + idx * 14}px` }}
          aria-hidden="true"
        />
      ))}
      <span className={scopeHeaderLeftClass}>
        <span className={scopeSymbolClass}>
          {scope.enclosingSymbol?.name ?? scope.binding.displayName}
        </span>
        <span className={scopeLocClass} title={scope.path}>
          {shortPath(scope.path)}:{headerLine}
        </span>
        {fullTransferText && (
          <span
            className={scopeTransferBadgeClass}
            title={fullTransferText}
            data-rabbit-transfer=""
          >
            {fullTransferText}
          </span>
        )}
        {viaEdge?.confidence === "heuristic" && (
          <span className={heuristicTagClass} data-confidence="heuristic">
            by name
          </span>
        )}
      </span>
      <span className={scopeHeaderRightClass}>
        {hiddenCount > 0 && <span data-rabbit-hidden-count="">{hiddenCount} hidden</span>}
        {showPartial && (
          <Tooltip content={formatScopePartialTooltip(scope, dirCaps)}>
            <Chip size="sm" tone="tint" data-scope-partial="">
              partial
            </Chip>
          </Tooltip>
        )}
        {scopeUntouched && (
          <Chip size="sm" data-scope-diff="untouched">
            not in this PR
          </Chip>
        )}
        {scopeUnchanged && (
          <Chip size="sm" data-scope-diff="unchanged">
            unchanged
          </Chip>
        )}
      </span>
    </div>
  );
});

interface AppearanceRowProps {
  item: AppearanceTreeItem;
  isSelected: boolean;
  direction: RabbitHoleDirection;
  subject: "PR" | "commit";
  deepBelow: boolean;
  onSelect: (rowId: string) => void;
  onToggleExpand: (rowId: string) => void;
  onJump: (scope: RabbitHolePayload, app: RabbitHoleAppearance, split: boolean) => void;
  onPrefetchEdges: (item: AppearanceTreeItem) => void;
}

const AppearanceRow = memo(function AppearanceRow({
  item,
  isSelected,
  direction,
  subject,
  deepBelow,
  onSelect,
  onToggleExpand,
  onJump,
  onPrefetchEdges,
}: AppearanceRowProps): ReactNode {
  const { app, scope, activeEdges, isExpanded, review } = item;
  const indentPx = 8 + item.depth * 14;
  const canExpand = activeEdges.length > 0;
  const lineText =
    app.ordinalOnLine !== undefined ? `${app.line} · ${app.ordinalOnLine}` : `${app.line}`;

  const belowByDest = new Map<string, number>();
  let minBelowDepth = Infinity;
  let anyBelowIncomplete = false;
  let minScannedDepth = Infinity;
  let maxScannedDepth = 0;
  let hasDepthReason = false;
  for (const edge of activeEdges) {
    if (edge.below && !edge.below.complete) {
      anyBelowIncomplete = true;
      const sd = edge.below.scannedDepth ?? 0;
      if (sd > 0 && sd < minScannedDepth) {
        minScannedDepth = sd;
      }
      if (sd > maxScannedDepth) {
        maxScannedDepth = sd;
      }
      if (edge.below.truncatedReason === "depth") {
        hasDepthReason = true;
      }
    }
    const count = edge.below?.changedCount ?? 0;
    if (count <= 0) continue;
    const prev = belowByDest.get(edge.destinationKey) ?? 0;
    if (count > prev) belowByDest.set(edge.destinationKey, count);
    const depth = edge.below?.nearestChangedDepth ?? 1;
    if (depth < minBelowDepth) minBelowDepth = depth;
  }
  let totalBelowChanged = 0;
  for (const count of belowByDest.values()) {
    totalBelowChanged += count;
  }
  if (!Number.isFinite(minBelowDepth)) minBelowDepth = 1;
  const fallbackScannedDepth = maxScannedDepth > 0 ? maxScannedDepth : deepBelow ? 8 : 4;
  const displayScannedDepth = Number.isFinite(minScannedDepth)
    ? minScannedDepth
    : fallbackScannedDepth;

  const belowCountStr = anyBelowIncomplete ? `${totalBelowChanged}+` : `${totalBelowChanged}`;
  const belowChangeNoun = totalBelowChanged === 1 && !anyBelowIncomplete ? "change" : "changes";
  const belowBase = `${belowCountStr} ${belowChangeNoun}`;
  const belowLabel = minBelowDepth > 1 ? `${belowBase} · ${minBelowDepth} hops` : belowBase;
  const belowTooltipNoun = totalBelowChanged === 1 ? "change" : "changes";
  const belowTooltip = anyBelowIncomplete
    ? `At least ${totalBelowChanged} PR ${belowTooltipNoun} within ${displayScannedDepth} hops — deeper branches not yet scanned`
    : minBelowDepth > 1
      ? `${totalBelowChanged} PR ${belowTooltipNoun} ${minBelowDepth} hops ${direction}`
      : `${totalBelowChanged} PR ${belowTooltipNoun} in next hop`;

  const partialBelowLabel =
    Number.isFinite(minScannedDepth) && minScannedDepth > 0 && hasDepthReason
      ? `${minScannedDepth}+ hops`
      : "unscanned";
  const partialBelowTooltip = `Checked ${displayScannedDepth} hops ${direction} with no PR changes so far — expand or click Scan deeper to check further`;

  const reviewTooltip =
    review.status === "reviewed"
      ? "Reviewed"
      : review.status === "partial"
        ? "Partially reviewed"
        : review.status === "unreviewed"
          ? "Unreviewed change in this PR"
          : "Unchanged in this PR";

  return (
    <div
      role="treeitem"
      aria-level={item.depth + 1}
      aria-expanded={canExpand ? isExpanded : undefined}
      aria-selected={isSelected}
      data-rabbit-appearance={app.key}
      data-row-id={item.rowId}
      data-selected={isSelected ? "true" : undefined}
      className={treeRowRecipe({ selected: isSelected })}
      style={{ paddingInlineStart: `${indentPx}px` }}
      onClick={() => onSelect(item.rowId)}
      onPointerEnter={canExpand && !isExpanded ? () => onPrefetchEdges(item) : undefined}
      onDoubleClick={(event) => {
        onJump(scope, app, event.metaKey || event.ctrlKey);
      }}
    >
      {Array.from({ length: item.depth }, (_, idx) => (
        <span
          key={idx}
          className={indentGuideClass}
          style={{ left: `${15 + idx * 14}px` }}
          aria-hidden="true"
        />
      ))}

      {canExpand ? (
        <button
          type="button"
          className={disclosureBtnClass}
          aria-label={isExpanded ? "Collapse hop" : "Expand hop"}
          onClick={(event) => {
            event.stopPropagation();
            onToggleExpand(item.rowId);
          }}
        >
          {isExpanded ? (
            <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} strokeWidth={1.5} aria-hidden="true" />
          )}
        </button>
      ) : (
        <span className={leafSpacerClass} aria-hidden="true" />
      )}

      <span className={lineColClass} data-rabbit-line="">
        {lineText}
      </span>

      <span
        className={roleIconClass}
        title={roleDescription(app.role)}
        data-appearance-role={app.role}
      >
        {roleIcon(app.role)}
      </span>

      <span className={rowMainClass}>
        <span className={expressionClass} title={app.excerpt}>
          <HighlightedExcerpt app={app} hasBadge={activeEdges.length > 0} />
        </span>
        {app.inMethod && (
          <span className={inMethodClass} data-rabbit-in-method="">
            {app.inMethod.startsWith("in ") ? app.inMethod : `in ${app.inMethod}`}
          </span>
        )}
        {activeEdges.length > 0 ? (
          <span
            className={edgePillRecipe({
              kind: edgeKindVariant(activeEdges[0]!.kind),
            })}
            data-rabbit-edge-badge=""
            data-edge-kind={activeEdges[0]!.kind}
          >
            {activeEdges[0]!.label}
            {activeEdges.length > 1 ? ` +${activeEdges.length - 1}` : ""}
          </span>
        ) : app.inlineOrigin ? (
          <span className={originTextClass} data-rabbit-origin="">
            {app.inlineOrigin}
          </span>
        ) : null}
      </span>

      <span className={rowMetaClass}>
        {!isExpanded && totalBelowChanged > 0 && (
          <Tooltip content={belowTooltip}>
            <span
              className={belowChangedClass}
              data-rabbit-below-changed={String(totalBelowChanged)}
              data-rabbit-below-depth={String(minBelowDepth)}
              data-rabbit-below-partial={anyBelowIncomplete ? "true" : undefined}
            >
              {belowLabel}
            </span>
          </Tooltip>
        )}
        {!isExpanded && totalBelowChanged === 0 && anyBelowIncomplete && (
          <Tooltip content={partialBelowTooltip}>
            <span className={belowPartialClass} data-rabbit-below-partial="true">
              {partialBelowLabel}
            </span>
          </Tooltip>
        )}
        <Tooltip content={reviewTooltip}>
          <span
            className={reviewGlyphRecipe({ status: review.status })}
            data-review-state={review.status}
          >
            {review.status === "reviewed" ? (
              <Check size={12} strokeWidth={1.75} aria-label="Reviewed" />
            ) : review.status === "partial" ? (
              <CircleDot size={12} strokeWidth={1.75} aria-label="Partially reviewed" />
            ) : review.status === "unreviewed" ? (
              <Circle size={11} strokeWidth={1.75} aria-label="Unreviewed" />
            ) : (
              <Dot size={12} strokeWidth={1.5} aria-label="Unchanged" />
            )}
          </span>
        </Tooltip>
        {(app.diff.state === "added" || app.diff.state === "modified") && (
          <PrStatusBadge status={app.diff.state} subject={subject} compact />
        )}
        {app.diff.state === "deleted" && (
          <span className={deletedBadgeClass} data-pr-status="deleted">
            D
          </span>
        )}
      </span>
    </div>
  );
});

interface RabbitHoleExplorerBodyProps {
  seed: RabbitHoleSeed;
  seedIdentity: string;
  placement: RabbitHolePlacement;
  onHeaderPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  splitRatio: number;
  onSplitRatioChange: (ratio: number) => void;
  session: SessionWithRanges | undefined;
  canUseInspector: boolean;
  canReview: boolean;
}

const RabbitHoleExplorerBody = ({
  seed,
  seedIdentity,
  placement,
  onHeaderPointerDown,
  splitRatio,
  onSplitRatioChange,
  session,
  canUseInspector,
  canReview,
}: RabbitHoleExplorerBodyProps): ReactNode => {
  const historyLen = useUi((state) => state.rabbitHoleHistory.length);
  const direction = useUi((state) => state.rabbitHoleDirection);
  const filter = useUi((state) => state.rabbitHoleFilter);
  const configuredPlacement = useUi((state) => state.rabbitHolePlacement);
  const { data: marksPayload } = useMarks(seed.scope, {
    enabled: canReview,
  });

  const [expandedAppIds, setExpandedAppIds] = useState<ReadonlySet<string>>(() => new Set());
  const [forceExpandOverrides, setForceExpandOverrides] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [composerMode, setComposerMode] = useState<UntouchedFormState>(null);
  const [autoExpandWaveBudget, setAutoExpandWaveBudget] = useState(0);
  const [scopeLimits, setScopeLimits] = useState<ReadonlyMap<string, ScopeLimitOverride>>(
    () => new Map(),
  );
  const [deepBelow, setDeepBelow] = useState(false);

  const [prevSeedIdentity, setPrevSeedIdentity] = useState(seedIdentity);
  if (prevSeedIdentity !== seedIdentity) {
    setPrevSeedIdentity(seedIdentity);
    setExpandedAppIds(new Set());
    setForceExpandOverrides(new Set());
    setSelectedRowId(null);
    setComposerMode(null);
    setScopeLimits(new Map());
    setDeepBelow(false);
    setAutoExpandWaveBudget(0);
  }

  const [prevDirection, setPrevDirection] = useState(direction);
  if (prevDirection !== direction) {
    setPrevDirection(direction);
    setAutoExpandWaveBudget(0);
  }

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const treeListRef = useRef<HTMLDivElement | null>(null);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);
  const preWaveRowIdsRef = useRef<ReadonlySet<string> | null>(null);
  const branchPayloadsRef = useRef<Map<string, RabbitHolePayload>>(new Map());
  const sliceRef = useRef<DiffRowsSliceHandle | null>(null);

  // Another revision: its rows are other rows, so the forms open on the old ones close, and say
  // that their text is kept. Nothing reopens by itself.
  const openFormRef = useRef<OpenForm | null>(null);
  const handleOpenForm = useCallback((form: OpenForm | null): void => {
    openFormRef.current = form;
  }, []);
  const formsIdentityRef = useRef(seedIdentity);
  useLayoutEffect(() => {
    if (formsIdentityRef.current === seedIdentity) return;
    formsIdentityRef.current = seedIdentity;
    closeTraceForms();
    const form = openFormRef.current;
    if (form?.hasText()) toast(`Unfinished ${form.kind} kept on ${form.place}`);
  }, [seedIdentity]);

  useEffect(() => () => splitDragCleanupRef.current?.(), []);

  const rootLimits = scopeLimits.get("root");
  const prefetchRabbitHole = usePrefetchRabbitHole();
  const baseRootParams = useMemo(
    () => ({ ...seedToQueryParams(seed, rootLimits, deepBelow), direction }),
    [seed, rootLimits, deepBelow, direction],
  );
  const rootQuery = useTwoPhaseRabbitHole(baseRootParams, { canReview });
  const {
    data: rootPayload,
    isPending: isRootPending,
    isError: isRootError,
    isBelowError: isRootBelowError,
    refetch: refetchRoot,
  } = rootQuery;

  const activeBranches = useMemo(() => {
    if (!rootPayload) {
      return [] as Array<{ id: string; params: RabbitHoleQueryParams }>;
    }
    const specs: Array<{ id: string; params: RabbitHoleQueryParams }> = [];
    const seenDest = new Set<string>([rootPayload.scopeKey]);

    const walk = (
      scope: RabbitHolePayload,
      scopeInstanceId: string,
      ancestors: ReadonlySet<string>,
    ): void => {
      for (const app of scope.appearances) {
        const appRowId = `${scopeInstanceId}::${app.key}`;
        if (!expandedAppIds.has(appRowId)) continue;
        const activeEdges = app.edges.filter((edge) => edge.direction === direction);
        for (const edge of activeEdges) {
          if (ancestors.has(edge.destinationKey)) continue;
          const branchKey = `${appRowId}::edge::${edge.id}`;
          if (seenDest.has(edge.destinationKey) && !forceExpandOverrides.has(branchKey)) {
            continue;
          }
          seenDest.add(edge.destinationKey);
          specs.push({
            id: branchKey,
            params: {
              ...edgeToQueryParams(seed, scope, edge, scopeLimits.get(branchKey), deepBelow),
              direction,
            },
          });
          const loaded = branchPayloadsRef.current.get(branchKey);
          if (loaded) {
            seenDest.add(loaded.scopeKey);
            const nextAncestors = new Set(ancestors);
            nextAncestors.add(loaded.scopeKey);
            walk(loaded, branchKey, nextAncestors);
          }
        }
      }
    };

    walk(rootPayload, "root", new Set([rootPayload.scopeKey]));
    return specs;
  }, [seed, rootPayload, expandedAppIds, direction, forceExpandOverrides, scopeLimits, deepBelow]);

  const branchStates: ReadonlyMap<string, RabbitHoleBranchState> = useTwoPhaseRabbitHoleBranches(
    activeBranches,
    { canReview },
  );

  useEffect(() => {
    const next = new Map<string, RabbitHolePayload>();
    for (const branch of activeBranches) {
      const data = branchStates.get(branch.id)?.data;
      if (data) next.set(branch.id, data);
    }
    branchPayloadsRef.current = next;
  }, [activeBranches, branchStates]);

  const computeAppReview = useCallback(
    (app: RabbitHoleAppearance, scopePath: string): FootprintReviewInfo =>
      computeFootprintReview(app, scopePath, marksPayload, session, seed.scope),
    [marksPayload, session, seed.scope],
  );

  // Build visible tree items (Scope Headers + Appearance Rows + Same-Dest + Cycle + Loading/Error + Truncation)
  // AND compute trail progress across all loaded changed footprints.
  const { treeItems, appearanceRows, progress, hasAnyIncompleteBelow } = useMemo(() => {
    if (!rootPayload) {
      return {
        treeItems: [] as TreeItem[],
        appearanceRows: [] as AppearanceTreeItem[],
        progress: { reviewed: 0, total: 0 },
        hasAnyIncompleteBelow: false,
      };
    }

    const items: TreeItem[] = [];
    const appRows: AppearanceTreeItem[] = [];
    const countedFootprints = new Map<string, boolean>();
    let incompleteBelowFound = false;
    const expandedScopeByKey = new Map<
      string,
      { firstRowId: string; label: string; line: number; ordinal?: number }
    >();
    expandedScopeByKey.set(rootPayload.scopeKey, {
      firstRowId: `root::${rootPayload.appearances[rootPayload.initialAppearanceIndex]?.key ?? rootPayload.appearances[0]?.key ?? ""}`,
      label: rootPayload.binding.displayName,
      line: rootPayload.appearances[rootPayload.initialAppearanceIndex]?.line ?? 1,
      ordinal: rootPayload.appearances[rootPayload.initialAppearanceIndex]?.ordinalOnLine,
    });

    const matchesAppearanceFilter = (
      app: RabbitHoleAppearance,
      review: FootprintReviewInfo,
    ): boolean => {
      if (filter === "all") return true;
      const isChanged =
        app.diff.footprint.length > 0 ||
        app.diff.state === "added" ||
        app.diff.state === "modified" ||
        app.diff.state === "deleted";
      if (filter === "changed") return isChanged;
      return app.diff.footprint.length > 0 && review.status !== "reviewed";
    };

    const scopeHasMatchingDescendant = (
      scope: RabbitHolePayload,
      scopeInstanceId: string,
      ancestors: ReadonlySet<string>,
    ): boolean => {
      for (const app of scope.appearances) {
        const rev = computeAppReview(app, scope.path);
        if (matchesAppearanceFilter(app, rev)) return true;
        const appRowId = `${scopeInstanceId}::${app.key}`;
        const activeEdges = app.edges.filter((e) => e.direction === direction);
        if (!expandedAppIds.has(appRowId)) {
          if (activeEdges.some((e) => (e.below?.changedCount ?? 0) > 0)) return true;
          continue;
        }
        if (filter === "changed" && activeEdges.some((e) => (e.below?.changedCount ?? 0) > 0)) {
          return true;
        }
        for (const edge of activeEdges) {
          if (ancestors.has(edge.destinationKey)) continue;
          const branchKey = `${appRowId}::edge::${edge.id}`;
          const state = branchStates.get(branchKey);
          if (!state || (state.isPending && !state.data) || (state.isError && !state.data)) {
            if (filter === "unreviewed") {
              if ((edge.below?.changedCount ?? 0) > 0) return true;
              continue;
            }
            return true;
          }
          if (state.data) {
            const nextAnc = new Set(ancestors);
            nextAnc.add(state.data.scopeKey);
            if (scopeHasMatchingDescendant(state.data, branchKey, nextAnc)) return true;
          }
        }
      }
      return false;
    };

    const appShouldBeVisible = (
      app: RabbitHoleAppearance,
      appRowId: string,
      review: FootprintReviewInfo,
      activeEdges: readonly RabbitHoleEdge[],
      ancestors: ReadonlySet<string>,
    ): boolean => {
      if (matchesAppearanceFilter(app, review)) return true;
      if (!expandedAppIds.has(appRowId)) {
        return activeEdges.some((e) => (e.below?.changedCount ?? 0) > 0);
      }
      if (filter === "changed" && activeEdges.some((e) => (e.below?.changedCount ?? 0) > 0)) {
        return true;
      }
      for (const edge of activeEdges) {
        if (ancestors.has(edge.destinationKey)) continue;
        const branchKey = `${appRowId}::edge::${edge.id}`;
        const state = branchStates.get(branchKey);
        if (!state || (state.isPending && !state.data) || (state.isError && !state.data)) {
          if (filter === "unreviewed") {
            if ((edge.below?.changedCount ?? 0) > 0) return true;
            continue;
          }
          return true;
        }
        if (state.data) {
          const nextAnc = new Set(ancestors);
          nextAnc.add(state.data.scopeKey);
          if (scopeHasMatchingDescendant(state.data, branchKey, nextAnc)) return true;
        }
      }
      return false;
    };

    const walkScope = (
      scope: RabbitHolePayload,
      scopeInstanceId: string,
      depth: number,
      viaEdge: RabbitHoleEdge | null,
      ancestors: ReadonlySet<string>,
      parentRowId: string | null,
      parentTrail: readonly TrailStep[],
    ): void => {
      if (!scope.complete) {
        const allScopeCaps = scope.truncations ?? [];
        if (allScopeCaps.length === 0 || allScopeCaps.some((c) => c.direction === direction)) {
          incompleteBelowFound = true;
        }
      }
      const reviews = scope.appearances.map((app) => {
        const rev = computeAppReview(app, scope.path);
        if (app.diff.footprint.length > 0) {
          const fpId = `${scope.path}\0${app.key}`;
          if (!countedFootprints.has(fpId)) {
            countedFootprints.set(fpId, rev.status === "reviewed");
          }
        }
        for (const edge of app.edges) {
          if (edge.direction === direction && edge.below && !edge.below.complete) {
            incompleteBelowFound = true;
          }
        }
        return rev;
      });

      const branchState =
        scopeInstanceId === "root" ? undefined : branchStates.get(scopeInstanceId);
      const isScopeRefetching =
        scopeInstanceId === "root"
          ? isRootPending && Boolean(rootPayload)
          : Boolean(branchState?.isPending && branchState.data);
      const emittedCaps = new Set<string>();

      const visibleIndices: number[] = [];
      scope.appearances.forEach((app, idx) => {
        const appRowId = `${scopeInstanceId}::${app.key}`;
        const activeEdges = app.edges.filter((edge) => edge.direction === direction);
        if (appShouldBeVisible(app, appRowId, reviews[idx]!, activeEdges, ancestors)) {
          visibleIndices.push(idx);
        }
      });

      const hiddenCount = scope.appearances.length - visibleIndices.length;

      items.push({
        kind: "scope-header",
        id: `${scopeInstanceId}::header`,
        depth,
        scope,
        viaEdge,
        hiddenCount,
      });

      for (const idx of visibleIndices) {
        const app = scope.appearances[idx]!;
        const review = reviews[idx]!;
        const appRowId = `${scopeInstanceId}::${app.key}`;
        const activeEdges = app.edges.filter((edge) => edge.direction === direction);
        const isExpanded = activeEdges.length > 0 && expandedAppIds.has(appRowId);
        const currentTrail: TrailStep[] = [...parentTrail, { scope, app }];

        const appItem: AppearanceTreeItem = {
          kind: "appearance",
          rowId: appRowId,
          parentRowId,
          depth,
          scope,
          app,
          activeEdges,
          isExpanded,
          review,
          trail: currentTrail,
        };
        items.push(appItem);
        appRows.push(appItem);

        const appCaps = (app.truncations ?? []).filter((cap) => cap.direction === direction);

        if (isExpanded) {
          for (const edge of activeEdges) {
            const branchKey = `${appRowId}::edge::${edge.id}`;
            if (ancestors.has(edge.destinationKey)) {
              items.push({
                kind: "cycle",
                id: `${branchKey}::cycle`,
                depth: depth + 1,
                edge,
              });
              continue;
            }

            const earlier = expandedScopeByKey.get(edge.destinationKey);
            if (earlier && !forceExpandOverrides.has(branchKey)) {
              items.push({
                kind: "same-dest",
                id: `${branchKey}::same-dest`,
                depth: depth + 1,
                branchKey,
                firstRowId: earlier.firstRowId,
                firstLine: earlier.line,
                firstOrdinal: earlier.ordinal,
              });
              continue;
            }

            const state = branchStates.get(branchKey);
            const loaded = state?.data;

            if (!earlier) {
              const firstTargetApp =
                loaded?.appearances[loaded.initialAppearanceIndex] ?? loaded?.appearances[0];
              expandedScopeByKey.set(edge.destinationKey, {
                firstRowId: firstTargetApp ? `${branchKey}::${firstTargetApp.key}` : appRowId,
                label: edge.targetSymbol,
                line: app.line,
                ordinal: app.ordinalOnLine,
              });
            }

            if (state?.isPending && !loaded) {
              items.push({
                kind: "branch-loading",
                id: `${branchKey}::loading`,
                depth: depth + 1,
              });
              continue;
            }

            if (state?.isError && !loaded) {
              items.push({
                kind: "branch-error",
                id: `${branchKey}::error`,
                depth: depth + 1,
                onRetry: state.refetch,
              });
              continue;
            }

            if (loaded) {
              if (
                loaded.scopeKey !== edge.destinationKey &&
                !expandedScopeByKey.has(loaded.scopeKey)
              ) {
                const firstTargetApp =
                  loaded.appearances[loaded.initialAppearanceIndex] ?? loaded.appearances[0];
                expandedScopeByKey.set(loaded.scopeKey, {
                  firstRowId: firstTargetApp ? `${branchKey}::${firstTargetApp.key}` : appRowId,
                  label: loaded.binding.displayName,
                  line: app.line,
                  ordinal: app.ordinalOnLine,
                });
              }
              const nextAncestors = new Set(ancestors);
              nextAncestors.add(loaded.scopeKey);
              const stepTrail: TrailStep[] = [...parentTrail, { scope, app, edge }];
              walkScope(loaded, branchKey, depth + 1, edge, nextAncestors, appRowId, stepTrail);
            }
          }
        }

        for (const cap of appCaps) {
          emittedCaps.add(`${cap.kind}:${cap.direction}`);
          items.push({
            kind: "truncation-notice",
            id: `${appRowId}::trunc::${cap.kind}:${cap.direction}`,
            depth,
            scopeInstanceId,
            appRowId,
            cap,
            isRefetching: isScopeRefetching,
          });
        }
      }

      const allScopeCaps = scope.truncations ?? [];
      const scopeDirCaps = allScopeCaps.filter((cap) => cap.direction === direction);
      const hasNoDirectionalInfo =
        allScopeCaps.length === 0 &&
        scope.appearances.every((a) => (a.truncations?.length ?? 0) === 0);

      for (const cap of scopeDirCaps) {
        if (emittedCaps.has(`${cap.kind}:${cap.direction}`)) continue;
        emittedCaps.add(`${cap.kind}:${cap.direction}`);
        items.push({
          kind: "truncation-notice",
          id: `${scopeInstanceId}::trunc::${cap.kind}:${cap.direction}`,
          depth,
          scopeInstanceId,
          appRowId: null,
          cap,
          isRefetching: isScopeRefetching,
        });
      }

      if (!scope.complete && scopeDirCaps.length === 0 && hasNoDirectionalInfo) {
        items.push({
          kind: "truncation-notice",
          id: `${scopeInstanceId}::trunc::general`,
          depth,
          scopeInstanceId,
          appRowId: null,
          cap: null,
          isRefetching: isScopeRefetching,
        });
      }
    };

    walkScope(rootPayload, "root", 0, null, new Set([rootPayload.scopeKey]), null, []);

    let reviewed = 0;
    for (const done of countedFootprints.values()) {
      if (done) reviewed++;
    }

    return {
      treeItems: items,
      appearanceRows: appRows,
      progress: { reviewed, total: countedFootprints.size },
      hasAnyIncompleteBelow: incompleteBelowFound,
    };
  }, [
    rootPayload,
    isRootPending,
    filter,
    direction,
    expandedAppIds,
    forceExpandOverrides,
    branchStates,
    computeAppReview,
  ]);

  useEffect(() => {
    if (typeof window === "undefined" || !rootPayload || treeItems.length === 0) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      let prefetched = 0;
      for (const item of treeItems) {
        if (item.kind !== "appearance") continue;
        if (item.isExpanded || item.activeEdges.length === 0) continue;
        const firstEdge = item.activeEdges[0];
        if (!firstEdge) continue;
        const branchKey = `${item.rowId}::edge::${firstEdge.id}`;
        prefetchRabbitHole({
          ...edgeToQueryParams(seed, item.scope, firstEdge, scopeLimits.get(branchKey), deepBelow),
          direction,
          includeBelow: false,
        });
        prefetched++;
        if (prefetched >= 4) break;
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [seed, rootPayload, treeItems, scopeLimits, deepBelow, direction, prefetchRabbitHole]);

  const initialRootRowId = useMemo(() => {
    if (!rootPayload || rootPayload.appearances.length === 0) return null;
    const initApp =
      rootPayload.appearances[rootPayload.initialAppearanceIndex] ?? rootPayload.appearances[0];
    return initApp ? `root::${initApp.key}` : null;
  }, [rootPayload]);

  const activeRow = useMemo((): AppearanceTreeItem | null => {
    const targetId = selectedRowId ?? initialRootRowId;
    if (targetId) {
      const found = appearanceRows.find((r) => r.rowId === targetId);
      if (found) return found;
    }
    return appearanceRows[0] ?? null;
  }, [appearanceRows, selectedRowId, initialRootRowId]);

  const toggleExpand = useCallback((rowId: string): void => {
    setExpandedAppIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }, []);

  const handleSelectRow = useCallback((rowId: string): void => {
    setSelectedRowId(rowId);
    setComposerMode(null);
  }, []);

  const handlePrefetchEdges = useCallback(
    (item: AppearanceTreeItem): void => {
      for (const edge of item.activeEdges) {
        const branchKey = `${item.rowId}::edge::${edge.id}`;
        prefetchRabbitHole({
          ...edgeToQueryParams(seed, item.scope, edge, scopeLimits.get(branchKey), deepBelow),
          direction,
          includeBelow: false,
        });
      }
    },
    [seed, scopeLimits, deepBelow, direction, prefetchRabbitHole],
  );

  const currentDiffPath = useUi((state) => state.path);

  useEffect(() => {
    if (activeRow) {
      const sym = activeRow.scope.binding.member ?? activeRow.scope.binding.name;
      if (currentDiffPath && activeRow.scope.path === currentDiffPath) {
        highlightCanvasSymbol(sym);
        return;
      }
    }
    const rootSym = rootPayload?.binding.member ?? rootPayload?.binding.name ?? seed.symbolHint;
    if (rootSym) {
      highlightCanvasSymbol(rootSym);
    }
  }, [currentDiffPath, activeRow, rootPayload, seed.symbolHint]);

  useEffect(
    () => () => {
      if (useUi.getState().occurrence?.at === null) {
        setOccurrence(null);
      }
    },
    [],
  );

  const handleToggleFootprint = useCallback(
    (scope: RabbitHolePayload, app: RabbitHoleAppearance, review: FootprintReviewInfo): void => {
      if (!canReview || app.diff.footprint.length === 0) return;
      const on = toggleOn(review.covered, review.total);
      const changes: MarkChange[] = app.diff.footprint.map((span) => ({
        path: scope.path,
        side: span.side,
        start: span.start,
        end: span.end,
        on,
      }));
      // From a stop of a walkthrough, no key marks lines of another one.
      const at = shownStop();
      if (
        isOnStop() &&
        (at === null ||
          marksPayload === undefined ||
          !isOfShownStop(at, changes, {
            left: marksPayload.base,
            right: marksPayload.head,
          }))
      ) {
        toast("These lines are not all in this stop. Open the file to mark them");
        return;
      }
      void batchSetMarks(changes, {
        scope: seed.scope,
        ...(marksPayload
          ? { expectedBase: marksPayload.base, expectedHead: marksPayload.head }
          : {}),
      });
    },
    [seed.scope, canReview, marksPayload],
  );

  const handleJump = useCallback(
    (scope: RabbitHolePayload, app: RabbitHoleAppearance, split: boolean): void => {
      highlightCanvasSymbol(scope.binding.member ?? scope.binding.name);
      const prStatus =
        app.diff.state === "added"
          ? "added"
          : app.diff.state === "modified" || app.diff.state === "deleted"
            ? "modified"
            : "none";
      jumpToDefinition(
        {
          path: scope.path,
          line: app.line,
          kind: scope.enclosingSymbol?.kind ?? scope.binding.kind ?? "function",
          name: scope.binding.displayName,
          prStatus,
          match: "scope",
        },
        {
          scope: seed.scope,
          rev: seed.commit,
          side: scope.side,
          split,
          surface: seed.surface,
        },
      );
    },
    [seed],
  );

  const handleReRoot = useCallback(
    (scope: RabbitHolePayload, app: RabbitHoleAppearance): void => {
      reRootRabbitHole(appearanceToSeed(seed, scope, app));
    },
    [seed],
  );

  // Covered by search the list writes no scroll: the row waits until the trace shows again.
  const covered = useDockCovered();
  const rowToShowRef = useRef<string | null>(null);
  const showRow = useCallback((rowId: string): void => {
    treeListRef.current
      ?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(rowId)}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, []);
  useEffect(() => {
    if (covered || rowToShowRef.current === null) return;
    showRow(rowToShowRef.current);
    rowToShowRef.current = null;
  }, [covered, showRow]);

  const selectRowAndScroll = useCallback(
    (rowId: string): void => {
      setSelectedRowId(rowId);
      setComposerMode(null);
      if (covered) rowToShowRef.current = rowId;
      else showRow(rowId);
    },
    [covered, showRow],
  );

  const handleLoadMore = useCallback(
    (scopeInstanceId: string, cap: RabbitHoleTruncationCap, appRowId: string | null): void => {
      if (cap.nextLimit === undefined) return;
      const nextLimit = cap.nextLimit;
      setScopeLimits((prev) => {
        const next = new Map(prev);
        const cur = next.get(scopeInstanceId) ?? {};
        next.set(
          scopeInstanceId,
          cap.kind === "callsite_files"
            ? { ...cur, maxCallsiteFiles: nextLimit }
            : { ...cur, maxCandidates: nextLimit },
        );
        return next;
      });
      if (appRowId) {
        setExpandedAppIds((prev) => {
          if (prev.has(appRowId)) return prev;
          const next = new Set(prev);
          next.add(appRowId);
          return next;
        });
      }
    },
    [],
  );

  const maxExpandDepth = deepBelow ? 8 : 4;

  const hasCollapsedChangedSubtree = useMemo(
    () =>
      appearanceRows.some(
        (item) =>
          !item.isExpanded &&
          item.depth < maxExpandDepth &&
          item.activeEdges.some((edge) => (edge.below?.changedCount ?? 0) > 0),
      ),
    [appearanceRows, maxExpandDepth],
  );

  const handleExpandChanged = useCallback((): void => {
    const targets: string[] = [];
    for (const item of appearanceRows) {
      if (item.isExpanded || item.depth >= maxExpandDepth) continue;
      if (item.activeEdges.some((edge) => (edge.below?.changedCount ?? 0) > 0)) {
        targets.push(item.rowId);
      }
    }
    if (targets.length === 0) return;
    preWaveRowIdsRef.current = new Set(appearanceRows.map((r) => r.rowId));
    setExpandedAppIds((prev) => {
      const next = new Set(prev);
      for (const rowId of targets) next.add(rowId);
      return next;
    });
    setAutoExpandWaveBudget(maxExpandDepth);
  }, [appearanceRows, maxExpandDepth]);

  useEffect(() => {
    if (autoExpandWaveBudget <= 0) return;

    const nextToExpand: string[] = [];
    for (const item of treeItems) {
      if (item.kind !== "appearance") continue;
      if (item.isExpanded || item.depth >= maxExpandDepth) continue;
      if (item.activeEdges.some((edge) => (edge.below?.changedCount ?? 0) > 0)) {
        nextToExpand.push(item.rowId);
      }
    }

    if (nextToExpand.length > 0) {
      setExpandedAppIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const rowId of nextToExpand) {
          if (!next.has(rowId)) {
            next.add(rowId);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setAutoExpandWaveBudget((n) => Math.max(0, n - 1));
      return;
    }

    const anyBranchPending = activeBranches.some((b) => {
      const st = branchStates.get(b.id);
      return Boolean(st?.isPending || st?.isBelowPending);
    });
    if (anyBranchPending) return;

    setAutoExpandWaveBudget(0);
    const preWaveIds = preWaveRowIdsRef.current;
    preWaveRowIdsRef.current = null;

    if (!activeRow || activeRow.app.diff.footprint.length === 0) {
      const newlyRevealed = preWaveIds
        ? appearanceRows.filter((r) => !preWaveIds.has(r.rowId))
        : [];
      const target =
        newlyRevealed.find((r) => isAppearanceChanged(r) && isAppearanceUnreviewed(r)) ??
        newlyRevealed.find(isAppearanceChanged) ??
        appearanceRows.find((r) => isAppearanceChanged(r) && isAppearanceUnreviewed(r)) ??
        appearanceRows.find(isAppearanceChanged);
      if (target) {
        selectRowAndScroll(target.rowId);
      }
    }
  }, [
    autoExpandWaveBudget,
    treeItems,
    activeBranches,
    branchStates,
    activeRow,
    appearanceRows,
    selectRowAndScroll,
    maxExpandDepth,
  ]);

  const stepUnreviewed = useCallback(
    (dir: 1 | -1): void => {
      if (appearanceRows.length === 0) return;
      const unreviewed = appearanceRows.filter(
        (r) => r.review.status === "unreviewed" || r.review.status === "partial",
      );
      if (unreviewed.length === 0) return;
      const currentIdx = activeRow
        ? appearanceRows.findIndex((r) => r.rowId === activeRow.rowId)
        : -1;
      if (dir === 1) {
        const nextAfter = unreviewed.find(
          (r) => appearanceRows.findIndex((x) => x.rowId === r.rowId) > currentIdx,
        );
        const target = nextAfter ?? unreviewed[0]!;
        selectRowAndScroll(target.rowId);
      } else {
        const before = unreviewed.filter(
          (r) => appearanceRows.findIndex((x) => x.rowId === r.rowId) < currentIdx,
        );
        const target = before[before.length - 1] ?? unreviewed[unreviewed.length - 1]!;
        selectRowAndScroll(target.rowId);
      }
    },
    [appearanceRows, activeRow, selectRowAndScroll],
  );

  const handleExplorerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (isTypingTarget(event.target instanceof HTMLElement ? event.target : null)) return;

      const currentIdx =
        activeRow && appearanceRows.length > 0
          ? Math.max(
              0,
              appearanceRows.findIndex((r) => r.rowId === activeRow.rowId),
            )
          : -1;
      const current = currentIdx >= 0 ? appearanceRows[currentIdx] : undefined;

      if (matchesShortcut(event, "rabbit.next")) {
        event.preventDefault();
        event.stopPropagation();
        if (current && appearanceRows.length > 0) {
          const next = appearanceRows[Math.min(appearanceRows.length - 1, currentIdx + 1)];
          if (next) selectRowAndScroll(next.rowId);
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.prev")) {
        event.preventDefault();
        event.stopPropagation();
        if (current && appearanceRows.length > 0) {
          const prev = appearanceRows[Math.max(0, currentIdx - 1)];
          if (prev) selectRowAndScroll(prev.rowId);
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.expand")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current || current.activeEdges.length === 0) return;
        if (!current.isExpanded) {
          toggleExpand(current.rowId);
        } else {
          const child = appearanceRows.find(
            (r, idx) => idx > currentIdx && r.parentRowId === current.rowId,
          );
          if (child) selectRowAndScroll(child.rowId);
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.collapse")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current) return;
        if (current.isExpanded) {
          toggleExpand(current.rowId);
        } else if (current.parentRowId) {
          selectRowAndScroll(current.parentRowId);
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.markReviewed")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current || !canReview || current.app.diff.footprint.length === 0) return;
        handleToggleFootprint(current.scope, current.app, current.review);
        return;
      }
      if (matchesShortcut(event, "rabbit.nextUnreviewed")) {
        event.preventDefault();
        event.stopPropagation();
        stepUnreviewed(1);
        return;
      }
      if (matchesShortcut(event, "rabbit.prevUnreviewed")) {
        event.preventDefault();
        event.stopPropagation();
        stepUnreviewed(-1);
        return;
      }
      if (matchesShortcut(event, "rabbit.comment")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current || !canReview) return;
        if (sliceRef.current) {
          setComposerMode(null);
          sliceRef.current.openComposer(current.scope.side, current.app.line);
        } else {
          setComposerMode({ kind: "untouched-comment" });
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.note")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current || !canReview) return;
        if (sliceRef.current) {
          setComposerMode(null);
          openNoteForm(current.scope.side, current.app.line, current.scope.path, "rabbit-hole");
        } else {
          setComposerMode({ kind: "blob-note" });
        }
        return;
      }
      if (matchesShortcut(event, "rabbit.reRoot")) {
        event.preventDefault();
        event.stopPropagation();
        if (!current) return;
        handleReRoot(current.scope, current.app);
        return;
      }
      if (matchesShortcut(event, "rabbit.openSplit")) {
        if (
          event.target instanceof Element &&
          event.target.closest("button, a, [role='radio'], [role='menuitem'], select")
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (current) handleJump(current.scope, current.app, true);
        return;
      }
      if (matchesShortcut(event, "rabbit.open")) {
        if (
          event.target instanceof Element &&
          event.target.closest("button, a, [role='radio'], [role='menuitem'], select")
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (current) handleJump(current.scope, current.app, false);
      }
    },
    [
      activeRow,
      appearanceRows,
      canReview,
      selectRowAndScroll,
      toggleExpand,
      handleToggleFootprint,
      stepUnreviewed,
      handleJump,
      handleReRoot,
    ],
  );

  const handleSplitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const container = bodyRef.current;
      if (!container) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      splitDragCleanupRef.current?.();
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pointerId = event.pointerId;
      let latest = splitRatio;
      let frame: number | null = null;
      const flush = (): void => {
        frame = null;
        container.style.setProperty("--rabbit-split-ratio", String(latest));
      };
      const move = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) return;
        const raw = (moveEvent.clientX - rect.left) / rect.width;
        latest = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, raw));
        if (typeof requestAnimationFrame !== "undefined") {
          if (frame === null) frame = requestAnimationFrame(flush);
        } else {
          flush();
        }
      };
      const end = (endEvent?: PointerEvent): void => {
        if (endEvent && endEvent.pointerId !== pointerId) return;
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", end);
        document.removeEventListener("pointercancel", end);
        splitDragCleanupRef.current = null;
        if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(frame);
          frame = null;
        }
        container.style.setProperty("--rabbit-split-ratio", String(latest));
        onSplitRatioChange(latest);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", end);
      document.addEventListener("pointercancel", end);
      splitDragCleanupRef.current = end;
    },
    [splitRatio, onSplitRatioChange],
  );

  const handleSplitDoubleClick = useCallback((): void => {
    bodyRef.current?.style.setProperty("--rabbit-split-ratio", String(DEFAULT_SPLIT_RATIO));
    onSplitRatioChange(DEFAULT_SPLIT_RATIO);
  }, [onSplitRatioChange]);

  const subject: "PR" | "commit" = seed.surface === "commit" ? "commit" : "PR";
  const headerSymbol = rootPayload?.binding.displayName || seed.symbolHint || "(symbol)";
  const headerPath = rootPayload?.path ?? seed.path;
  const headerTargetLabel = rootPayload?.enclosingSymbol?.name
    ? `${shortPath(headerPath)}:${rootPayload.enclosingSymbol.name}`
    : `${shortPath(headerPath)}:${seed.line}`;
  const hasAnyAppearances = (rootPayload?.appearances.length ?? 0) > 0;
  const bodyStyle = { "--rabbit-split-ratio": String(splitRatio) } as CSSProperties;

  return (
    <div
      className={explorerClasses.root}
      data-rabbit-hole=""
      data-rabbit-placement={placement}
      onKeyDown={handleExplorerKeyDown}
    >
      <div className={explorerClasses.header} onPointerDown={onHeaderPointerDown}>
        <div className={explorerClasses.headerLeft}>
          {historyLen > 0 && (
            <Tooltip content="Previous root">
              <IconButton
                variant="ghost"
                size="sm"
                aria-label="Previous root"
                onClick={popRabbitHoleHistory}
                icon={<ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />}
              />
            </Tooltip>
          )}
          <Tooltip content="Reveal root symbol in diff">
            <button
              type="button"
              className={rootCrumbBtnRecipe({
                active: Boolean(activeRow && activeRow.rowId === initialRootRowId),
              })}
              onClick={(event) => {
                if (initialRootRowId) selectRowAndScroll(initialRootRowId);
                const rootApp =
                  rootPayload?.appearances[rootPayload.initialAppearanceIndex] ??
                  rootPayload?.appearances[0];
                if (rootPayload && rootApp) {
                  handleJump(rootPayload, rootApp, event.metaKey || event.ctrlKey);
                } else {
                  jumpToDefinition(
                    {
                      path: seed.path,
                      line: seed.line,
                      kind: "variable",
                      name: seed.symbolHint || headerSymbol,
                      prStatus: "none",
                      match: "scope",
                    },
                    {
                      scope: seed.scope,
                      rev: seed.commit,
                      side: seed.side ?? "RIGHT",
                      split: event.metaKey || event.ctrlKey,
                      surface: seed.surface,
                    },
                  );
                }
              }}
            >
              <span className={explorerClasses.rootIcon}>
                <Route size={14} strokeWidth={1.5} aria-hidden="true" />
              </span>
              <span className={explorerClasses.rootSymbol} title={headerSymbol}>
                {headerSymbol}
              </span>
              <span
                className={explorerClasses.rootLoc}
                title={`${headerPath} (${headerTargetLabel})`}
              >
                {headerTargetLabel}
              </span>
            </button>
          </Tooltip>
          {progress.total > 0 && (
            <Chip size="sm" mono data-rabbit-progress="">
              {progress.reviewed}/{progress.total} reviewed
            </Chip>
          )}
        </div>

        <div className={explorerClasses.headerRight}>
          <Segmented
            size="mini"
            aria-label="Trace direction"
            value={direction}
            onValueChange={setRabbitHoleDirection}
            options={DIRECTION_OPTIONS}
          />
          <Segmented
            size="mini"
            aria-label="Appearance filter"
            value={filter}
            onValueChange={setRabbitHoleFilter}
            options={FILTER_OPTIONS}
          />
          {canReview && !deepBelow && hasAnyIncompleteBelow && (
            <Tooltip content="Extend PR change lookahead up to 8 hops / 60 scopes">
              <Button
                variant="ghost"
                size="sm"
                data-rabbit-scan-deeper=""
                onClick={() => setDeepBelow(true)}
              >
                Scan deeper
              </Button>
            </Tooltip>
          )}
          {canReview && (hasCollapsedChangedSubtree || autoExpandWaveBudget > 0) && (
            <Tooltip content="Auto-expand hops leading to PR changes">
              <Button
                variant="ghost"
                size="sm"
                data-rabbit-expand-changed=""
                onClick={handleExpandChanged}
              >
                <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
                Expand changed
              </Button>
            </Tooltip>
          )}
          <MenuRoot>
            <Tooltip content="Placement">
              <MenuTrigger
                render={
                  <IconButton
                    variant="ghost"
                    size="sm"
                    aria-label="Value flow placement"
                    icon={placementIcon(configuredPlacement)}
                  />
                }
              />
            </Tooltip>
            <MenuPortal>
              <MenuPositioner
                side="bottom"
                align="end"
                sideOffset={4}
                className={popoverLayerClass}
              >
                <MenuPopup tone="pop">
                  <MenuGroup>
                    <MenuGroupLabel>Placement</MenuGroupLabel>
                    <MenuRadioGroup
                      value={configuredPlacement}
                      onValueChange={(value) => {
                        if (value === "dock" || value === "peek" || value === "inspector") {
                          setRabbitHolePlacement(value);
                        }
                      }}
                    >
                      {PLACEMENT_OPTIONS.map((opt) => (
                        <MenuRadioItem
                          key={opt.value}
                          value={opt.value}
                          icon={placementIcon(opt.value)}
                          disabled={opt.value === "inspector" && !canUseInspector}
                        >
                          {opt.label}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuGroup>
                </MenuPopup>
              </MenuPositioner>
            </MenuPortal>
          </MenuRoot>
          <Tooltip content="Close value flow">
            <IconButton
              variant="ghost"
              size="sm"
              aria-label="Close value flow"
              onClick={closeRabbitHole}
              icon={<X size={14} strokeWidth={1.5} aria-hidden="true" />}
            />
          </Tooltip>
        </div>
      </div>

      <div ref={bodyRef} className={explorerClasses.body} style={bodyStyle}>
        <div className={explorerClasses.treePane}>
          {isRootError && rootPayload && (
            <Notice role="alert" data-rabbit-root-error="">
              <div className={treeErrorBannerClass}>
                <span>Could not refresh trace results.</span>
                <Button size="sm" variant="ghost" onClick={refetchRoot}>
                  Retry
                </Button>
              </div>
            </Notice>
          )}
          {!isRootError && isRootBelowError && rootPayload && (
            <Notice data-rabbit-below-error="">
              <div className={treeErrorBannerClass}>
                <span>Could not check deeper hops for PR changes.</span>
                <Button size="sm" variant="ghost" onClick={refetchRoot}>
                  Retry
                </Button>
              </div>
            </Notice>
          )}
          {isRootPending && !rootPayload ? (
            <div className={explorerClasses.skeletonWrap} aria-busy="true" data-rabbit-loading="">
              <div className={`${explorerClasses.skeletonBar} ${skeletonWideClass}`} />
              <div className={`${explorerClasses.skeletonBar} ${skeletonMediumClass}`} />
              <div className={`${explorerClasses.skeletonBar} ${skeletonWideClass}`} />
              <div className={`${explorerClasses.skeletonBar} ${skeletonNarrowClass}`} />
            </div>
          ) : isRootError && !rootPayload ? (
            <EmptyState compact>
              <span>Could not trace {seed.symbolHint || shortPath(seed.path)}</span>
              <Button size="sm" onClick={refetchRoot}>
                Retry
              </Button>
            </EmptyState>
          ) : appearanceRows.length === 0 ? (
            <EmptyState compact>
              {hasAnyAppearances ? (
                <>
                  <span>
                    {hasAnyIncompleteBelow
                      ? `No ${filter === "unreviewed" ? "unreviewed" : "changed"} appearances found within the initial ${deepBelow ? 8 : 4}-hop lookahead (deeper branches were not scanned).`
                      : filter === "unreviewed"
                        ? "No unreviewed appearances on this trail."
                        : "No changed appearances on this trail."}
                  </span>
                  <div className={emptyActionsClass}>
                    {!deepBelow && hasAnyIncompleteBelow && (
                      <Button size="sm" onClick={() => setDeepBelow(true)}>
                        Scan deeper
                      </Button>
                    )}
                    <Button size="sm" onClick={() => setRabbitHoleFilter("all")}>
                      Show all
                    </Button>
                  </div>
                </>
              ) : (
                <span>No appearances found for {headerSymbol} in this scope.</span>
              )}
            </EmptyState>
          ) : (
            <div
              ref={treeListRef}
              role="tree"
              aria-label="Value flow tree"
              tabIndex={0}
              className={explorerClasses.treeList}
            >
              {treeItems.map((item) => {
                const indentPx = 8 + item.depth * 14;

                if (item.kind === "scope-header") {
                  return (
                    <ScopeHeaderRow
                      key={item.id}
                      depth={item.depth}
                      scope={item.scope}
                      viaEdge={item.viaEdge}
                      hiddenCount={item.hiddenCount}
                      direction={direction}
                    />
                  );
                }

                if (item.kind === "same-dest") {
                  const lineStr =
                    item.firstOrdinal !== undefined
                      ? `${item.firstLine} · ${item.firstOrdinal}`
                      : `${item.firstLine}`;
                  return (
                    <div
                      key={item.id}
                      data-rabbit-same-dest=""
                      className={sameDestRowClass}
                      style={{ paddingInlineStart: `${indentPx + 18}px` }}
                    >
                      {Array.from({ length: item.depth }, (_, idx) => (
                        <span
                          key={idx}
                          className={indentGuideClass}
                          style={{ left: `${15 + idx * 14}px` }}
                          aria-hidden="true"
                        />
                      ))}
                      <span className={sameDestLabelClass}>
                        <CornerDownRight size={12} strokeWidth={1.5} aria-hidden="true" />
                        <span>same destination as line {lineStr}</span>
                      </span>
                      <span className={sameDestActionsClass}>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => selectRowAndScroll(item.firstRowId)}
                        >
                          Focus
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setForceExpandOverrides((prev) => {
                              const next = new Set(prev);
                              next.add(item.branchKey);
                              return next;
                            });
                          }}
                        >
                          Show here
                        </Button>
                      </span>
                    </div>
                  );
                }

                if (item.kind === "cycle") {
                  return (
                    <div
                      key={item.id}
                      className={sameDestRowClass}
                      style={{ paddingInlineStart: `${indentPx + 18}px` }}
                    >
                      {Array.from({ length: item.depth }, (_, idx) => (
                        <span
                          key={idx}
                          className={indentGuideClass}
                          style={{ left: `${15 + idx * 14}px` }}
                          aria-hidden="true"
                        />
                      ))}
                      <span className={sameDestLabelClass}>
                        <span>{item.edge.label}</span>
                        <span>
                          {shortPath(item.edge.targetPath)}:{item.edge.targetLine}
                        </span>
                      </span>
                      <Chip size="sm" tone="tint" data-rabbit-cycle="">
                        <RotateCcw size={11} strokeWidth={1.5} aria-hidden="true" />
                        Cycle
                      </Chip>
                    </div>
                  );
                }

                if (item.kind === "branch-loading") {
                  return (
                    <div
                      key={item.id}
                      className={sameDestRowClass}
                      style={{ paddingInlineStart: `${indentPx + 18}px` }}
                      data-rabbit-branch-loading=""
                    >
                      {Array.from({ length: item.depth }, (_, idx) => (
                        <span
                          key={idx}
                          className={indentGuideClass}
                          style={{ left: `${15 + idx * 14}px` }}
                          aria-hidden="true"
                        />
                      ))}
                      <LoadingLine size="sm" inline text="Tracing hop…" />
                    </div>
                  );
                }

                if (item.kind === "branch-error") {
                  return (
                    <div
                      key={item.id}
                      className={sameDestRowClass}
                      style={{ paddingInlineStart: `${indentPx + 18}px` }}
                    >
                      <Button size="sm" variant="ghost" onClick={item.onRetry}>
                        Retry hop
                      </Button>
                    </div>
                  );
                }

                if (item.kind === "truncation-notice") {
                  const cap = item.cap;
                  const message = formatTruncationMessage(cap);
                  const loadMoreLabel =
                    cap && cap.nextLimit !== undefined
                      ? cap.total !== undefined && cap.nextLimit >= cap.total
                        ? `Load all ${cap.total}`
                        : `Load more (${cap.nextLimit})`
                      : null;
                  return (
                    <div
                      key={item.id}
                      data-rabbit-truncation=""
                      className={truncationNoticeRowClass}
                      style={{ paddingInlineStart: `${indentPx + 18}px` }}
                    >
                      {Array.from({ length: item.depth }, (_, idx) => (
                        <span
                          key={idx}
                          className={indentGuideClass}
                          style={{ left: `${15 + idx * 14}px` }}
                          aria-hidden="true"
                        />
                      ))}
                      <span className={truncationNoticeLabelClass} title={message}>
                        {message}
                      </span>
                      {cap && cap.nextLimit !== undefined && loadMoreLabel ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={item.isRefetching}
                          aria-busy={item.isRefetching || undefined}
                          data-rabbit-load-more=""
                          onClick={() => handleLoadMore(item.scopeInstanceId, cap, item.appRowId)}
                        >
                          <ButtonProgress
                            busy={item.isRefetching}
                            idleLabel={loadMoreLabel}
                            busyLabel="Loading…"
                          />
                        </Button>
                      ) : cap && cap.nextLimit === undefined ? (
                        <span className={truncationLimitTextClass} data-rabbit-limit-reached="">
                          Limit reached ({cap.scanned} max)
                        </span>
                      ) : null}
                    </div>
                  );
                }

                const isSelected = activeRow?.rowId === item.rowId;
                return (
                  <AppearanceRow
                    key={item.rowId}
                    item={item}
                    isSelected={isSelected}
                    direction={direction}
                    subject={subject}
                    deepBelow={deepBelow}
                    onSelect={handleSelectRow}
                    onToggleExpand={toggleExpand}
                    onJump={handleJump}
                    onPrefetchEdges={handlePrefetchEdges}
                  />
                );
              })}
            </div>
          )}
        </div>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize value flow panes"
          title="Drag to resize (double-click to reset)"
          className={explorerClasses.splitHandle}
          onPointerDown={handleSplitPointerDown}
          onDoubleClick={handleSplitDoubleClick}
        />

        {activeRow ? (
          <RabbitHolePreview
            seed={seed}
            scope={activeRow.scope}
            app={activeRow.app}
            trail={activeRow.trail}
            canReview={canReview}
            isRootAppearance={activeRow.rowId === initialRootRowId}
            composerMode={composerMode}
            onSetComposerMode={setComposerMode}
            sliceRef={sliceRef}
            onOpenForm={handleOpenForm}
            onReRoot={handleReRoot}
            onJump={handleJump}
          />
        ) : (
          <div className={explorerClasses.previewPane} />
        )}
      </div>
    </div>
  );
};

export const RabbitHoleExplorer = ({
  placement,
  onHeaderPointerDown,
}: {
  placement: RabbitHolePlacement;
  onHeaderPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
}): ReactNode => {
  const rawSeed = useUi((state) => state.rabbitHole);
  const activeUiScope = useUi((state) => state.scope);
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const canUseInspector = pr !== null && activeCommit === null;
  const canReview = pr !== null && activeCommit === null;
  const session = useConsumerSession(pr);
  const sessionContextValue = useMemo(
    () => (pr && session ? { prKey: prKey(pr), session } : undefined),
    [pr, session],
  );

  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);

  const revs = session ? scopeRevs(session, activeUiScope) : null;
  const seed = useMemo((): RabbitHoleSeed | null => {
    if (!rawSeed) return null;
    if (rawSeed.surface !== "diff" || !session || !revs) return rawSeed;
    const resolvedCommit = (rawSeed.side === "LEFT" ? revs.base : revs.head) ?? rawSeed.commit;
    if (rawSeed.scope === activeUiScope && rawSeed.commit === resolvedCommit) {
      return rawSeed;
    }
    return {
      ...rawSeed,
      scope: activeUiScope,
      commit: resolvedCommit,
    };
  }, [rawSeed, session, revs, activeUiScope]);

  if (!seed) return null;

  // R4: Notice direction is deliberately excluded from seedIdentity!
  const seedIdentity = `${seed.commit}\0${seed.scope}\0${seed.path}\0${seed.line}\0${seed.column}\0${seed.paramIndex ?? ""}\0${seed.memberName ?? ""}\0${seed.elementCarrier ?? ""}`;

  return (
    <SessionContext.Provider value={sessionContextValue}>
      <RabbitHoleExplorerBody
        seed={seed}
        seedIdentity={seedIdentity}
        placement={placement}
        onHeaderPointerDown={onHeaderPointerDown}
        splitRatio={splitRatio}
        onSplitRatioChange={setSplitRatio}
        session={session}
        canUseInspector={canUseInspector}
        canReview={canReview}
      />
    </SessionContext.Provider>
  );
};

export const RabbitHoleDock = (): ReactNode => {
  const rabbitHole = useUi((state) => state.rabbitHole);
  const placement = useUi((state) => state.rabbitHolePlacement);
  const height = useUi((state) => state.rabbitHoleDockHeight);
  const hasPr = useUi((state) => state.pr !== null);
  const inCommitTab = useUi((state) => state.activeCommit !== null);
  if (
    rabbitHole === null ||
    effectiveRabbitHolePlacement(placement, hasPr, inCommitTab) !== "dock"
  ) {
    return null;
  }
  return (
    <DockPane
      aria-label="Value flow dock"
      data-rabbit-dock=""
      resizeLabel="Resize value flow dock"
      height={height}
      onHeight={setRabbitHoleDockHeight}
      defaultHeight={DEFAULT_DOCK_HEIGHT}
      minHeight={MIN_DOCK_HEIGHT}
    >
      <RabbitHoleExplorer placement="dock" />
    </DockPane>
  );
};

const PEEK_RESIZE_EDGES: readonly PeekResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

export const RabbitHolePeek = (): ReactNode => {
  const rabbitHole = useUi((state) => state.rabbitHole);
  const placement = useUi((state) => state.rabbitHolePlacement);
  const storedWidth = useUi((state) => state.rabbitHolePeekWidth);
  const storedHeight = useUi((state) => state.rabbitHolePeekHeight);
  const hasPr = useUi((state) => state.pr !== null);
  const inCommitTab = useUi((state) => state.activeCommit !== null);
  const effective = effectiveRabbitHolePlacement(placement, hasPr, inCommitTab);
  const open = rabbitHole !== null && effective === "peek";

  const peekRef = useRef<HTMLDivElement | null>(null);
  const gestureCleanupRef = useRef<(() => void) | null>(null);
  const [manualOrigin, setManualOrigin] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => () => gestureCleanupRef.current?.(), []);

  const seedAnchorKey = rabbitHole
    ? `${rabbitHole.path}:${rabbitHole.line}:${rabbitHole.column}:${rabbitHole.anchorRect?.top ?? ""}:${rabbitHole.anchorRect?.left ?? ""}`
    : "";
  useEffect(() => {
    setManualOrigin(null);
  }, [seedAnchorKey]);

  useDismissible(open, closeRabbitHole);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const node = peekRef.current;
      const target = event.target;
      if (!node || !(target instanceof Node)) return;
      if (node.contains(target)) return;
      if (isInsideSurface(target)) return;
      closeRabbitHole();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const startPeekResize = useCallback(
    (edge: PeekResizeEdge, event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) return;
      const node = peekRef.current;
      if (!node) return;
      event.preventDefault();
      event.stopPropagation();

      const startRect = node.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const minTop = measurePeekMinTop();
      const minW = Math.min(PEEK_MIN_WIDTH, Math.max(280, vw - 2 * PEEK_MARGIN));
      const minH = Math.min(PEEK_MIN_HEIGHT, Math.max(220, vh - minTop - PEEK_MARGIN));
      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;

      let latestL = startRect.left;
      let latestT = Math.max(minTop, startRect.top);
      let latestW = startRect.width;
      let latestH = startRect.height;
      let frame: number | null = null;

      const applyDom = (): void => {
        frame = null;
        node.style.setProperty("--peek-left", `${Math.round(latestL)}px`);
        node.style.setProperty("--peek-top", `${Math.round(latestT)}px`);
        node.style.setProperty("--peek-width", `${Math.round(latestW)}px`);
        node.style.setProperty("--peek-height", `${Math.round(latestH)}px`);
      };

      const onMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;

        let left = startRect.left;
        let right = startRect.right;
        let top = Math.max(minTop, startRect.top);
        let bottom = startRect.bottom;

        if (edge.includes("e")) {
          right = Math.min(vw - PEEK_MARGIN, Math.max(left + minW, startRect.right + dx));
        }
        if (edge.includes("w")) {
          left = Math.max(PEEK_MARGIN, Math.min(right - minW, startRect.left + dx));
        }
        if (edge.includes("s")) {
          bottom = Math.min(vh - PEEK_MARGIN, Math.max(top + minH, startRect.bottom + dy));
        }
        if (edge.includes("n")) {
          top = Math.max(minTop, Math.min(bottom - minH, startRect.top + dy));
        }

        latestL = left;
        latestT = top;
        latestW = right - left;
        latestH = bottom - top;

        if (typeof requestAnimationFrame !== "undefined") {
          if (frame === null) frame = requestAnimationFrame(applyDom);
        } else {
          applyDom();
        }
      };

      const onEnd = (endEvent?: PointerEvent): void => {
        if (endEvent && endEvent.pointerId !== pointerId) return;
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onEnd);
        document.removeEventListener("pointercancel", onEnd);
        gestureCleanupRef.current = null;
        if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(frame);
          frame = null;
        }
        applyDom();
        setManualOrigin({ left: Math.round(latestL), top: Math.round(latestT) });
        setRabbitHolePeekSize(Math.round(latestW), Math.round(latestH));
      };

      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onEnd);
      document.addEventListener("pointercancel", onEnd);
      gestureCleanupRef.current = onEnd;
    },
    [],
  );

  const handlePeekHeaderDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("button, a, input, select, textarea, [role='radio'], [role='menuitem']")
    ) {
      return;
    }
    const node = peekRef.current;
    if (!node) return;
    event.preventDefault();

    const startRect = node.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const minTop = measurePeekMinTop();
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;

    let latestL = startRect.left;
    let latestT = Math.max(minTop, startRect.top);
    let frame: number | null = null;

    const applyDom = (): void => {
      frame = null;
      node.style.setProperty("--peek-left", `${Math.round(latestL)}px`);
      node.style.setProperty("--peek-top", `${Math.round(latestT)}px`);
    };

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return;
      const maxL = Math.max(PEEK_MARGIN, vw - startRect.width - PEEK_MARGIN);
      const maxT = Math.max(minTop, vh - startRect.height - PEEK_MARGIN);
      latestL = Math.max(
        PEEK_MARGIN,
        Math.min(maxL, startRect.left + (moveEvent.clientX - startX)),
      );
      latestT = Math.max(minTop, Math.min(maxT, startRect.top + (moveEvent.clientY - startY)));
      if (typeof requestAnimationFrame !== "undefined") {
        if (frame === null) frame = requestAnimationFrame(applyDom);
      } else {
        applyDom();
      }
    };

    const onEnd = (endEvent?: PointerEvent): void => {
      if (endEvent && endEvent.pointerId !== pointerId) return;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
      gestureCleanupRef.current = null;
      if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(frame);
        frame = null;
      }
      applyDom();
      setManualOrigin({ left: Math.round(latestL), top: Math.round(latestT) });
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
    gestureCleanupRef.current = onEnd;
  }, []);

  const handleResetPeekSize = useCallback((): void => {
    setManualOrigin(null);
    setRabbitHolePeekSize(PEEK_DEFAULT_WIDTH, PEEK_DEFAULT_HEIGHT);
  }, []);

  if (!open || !rabbitHole || typeof document === "undefined") return null;

  const computed = computePeekBox(rabbitHole.anchorRect, storedWidth, storedHeight);
  const left = manualOrigin ? manualOrigin.left : computed.left;
  const top = manualOrigin ? Math.max(computed.minTop, manualOrigin.top) : computed.top;
  const positionStyle = {
    "--peek-min-top": `${computed.minTop}px`,
    "--peek-left": `${left}px`,
    "--peek-top": `${top}px`,
    "--peek-width": `${computed.width}px`,
    "--peek-height": `${computed.height}px`,
  } as CSSProperties;

  return createPortal(
    <div
      ref={peekRef}
      role="dialog"
      aria-label="Value flow"
      data-floating-overlay=""
      data-rabbit-peek=""
      className={peekShellClass}
      style={positionStyle}
    >
      <RabbitHoleExplorer placement="peek" onHeaderPointerDown={handlePeekHeaderDrag} />
      {PEEK_RESIZE_EDGES.map((edge) => (
        <div
          key={edge}
          data-rabbit-peek-resize={edge}
          className={peekResizeHandleRecipe({ edge })}
          onPointerDown={(event) => startPeekResize(edge, event)}
          onDoubleClick={handleResetPeekSize}
        />
      ))}
    </div>,
    document.body,
  );
};

export const RabbitHoleInspectorPanel = (): ReactNode => {
  const rabbitHole = useUi((state) => state.rabbitHole);
  const placement = useUi((state) => state.rabbitHolePlacement);
  const hasPr = useUi((state) => state.pr !== null);
  const inCommitTab = useUi((state) => state.activeCommit !== null);
  const effective = effectiveRabbitHolePlacement(placement, hasPr, inCommitTab);

  if (rabbitHole === null || effective !== "inspector") {
    return (
      <div className={inspectorEmptyClass} data-rabbit-inspector-empty="">
        <EmptyState compact>
          <span className={emptyIconClass}>
            <Route size={22} strokeWidth={1.5} aria-hidden="true" />
          </span>
          {rabbitHole !== null ? (
            <>
              <span>
                Value flow is open in {effective === "peek" ? "Floating peek" : "Bottom dock"}.
              </span>
              <Button size="sm" onClick={() => setRabbitHolePlacement("inspector")}>
                Move to Inspector
              </Button>
            </>
          ) : (
            <span>
              Select any identifier in the diff and press <Kbd>{shortcutText("pr.rabbitHole")}</Kbd>{" "}
              (or click Trace flow) to follow where its value goes or came from.
            </span>
          )}
        </EmptyState>
      </div>
    );
  }

  return <RabbitHoleExplorer placement="inspector" />;
};
