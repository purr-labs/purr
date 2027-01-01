import { isTemporaryReviewComment } from "../lib/reviewEdits.ts";
import { commentSource } from "../lib/contentSource.ts";
/**
 * DiffPane — Main diff viewer for single-file and folder views.
 *
 * NOTE FOR FUTURE AGENTS:
 * Scroll preservation, line focus alignment, and drag resize performance in this
 * component are governed by strict invariants (see `AGENTS.md` §3.1).
 *
 * Key invariants that must never be broken:
 * 1. Intent-gated corrections: Never run scroll reconciliation without an active `correctionRef` session.
 * 2. Gestures always win: Direct user scroll gestures (`wheel`, `touch`, `pointerdown`) terminate active correction sessions immediately.
 * 3. Section-scoped focus: `SIDE:line` keys are not unique in folder view; lookups MUST be scoped to `focusSectionPath`.
 * 4. Self-sufficient imperative styles: Never assume React will re-render after an imperative style write (e.g. split drag release).
 * 5. Display pref pipeline: `context`, `view`, `wrap`, and `hideWhitespace` all participate in `contentKey` and pre-commit capture.
 */

import {
  createContext,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { css, cva, cx } from "styled-system/css";
import { button } from "styled-system/recipes";
import {
  Badge,
  Button,
  Chip,
  EmptyState,
  HStack,
  IconButton,
  Spacer,
  Text,
  type BadgeTone,
} from "@/ui";
import { Popover } from "../ui/Popover/Popover.tsx";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerUpRight,
  FileCode,
  FileText,
  ListPlus,
  PenLine,
  SmilePlus,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const markIconClass = css({
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- 0.3em trailing gap before inline message
  marginInlineEnd: "[0.3em]",
});

const commentTimeClass = css({
  color: "text.muted",
  fontSize: "caption",
  textDecoration: "none",
  whiteSpace: "nowrap",
  "&:hover": {
    textDecoration: "underline",
  },
});

const reactionsClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingTop: "3",
});

const reactionChipRecipe = cva({
  base: {
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    borderRadius: "full",
    background: "bg",
    color: "text",
    fontSize: "small",
    paddingBlock: "px",
    paddingInline: "4",
    lineHeight: "[18px]",
    cursor: "pointer",
  },
  variants: {
    mine: {
      true: {
        borderColor: "accent",
        background: "[color-mix(in srgb, {colors.accent} 12%, {colors.bg})]",
      },
      false: {},
    },
    add: {
      true: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      },
      false: {},
    },
    inPicker: {
      true: {
        borderWidth: "0",
        paddingInline: "2",
      },
      false: {},
    },
  },
  defaultVariants: {
    mine: false,
    add: false,
    inPicker: false,
  },
});

const reactionPickerClass = css({
  display: "inline-flex",
  gap: "1",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "full",
  paddingBlock: "px",
  paddingInline: "2",
  background: "bg.raised",
});

const commentCardRecipe = cva({
  base: {
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "card",
    background: "bg.raised",
    boxShadow: "commentCard",
    paddingBlock: "4",
    paddingInline: "4.5",
    // oxlint-disable-next-line @pandacss/no-margin-properties -- vertical spacing between stacked cards in diff cells and inbox
    marginBlock: "2",
    fontFamily: "sans",
    maxWidth: "[820px]",
    transform: "[translate(0)]",
    ".comment-row td > &": {
      position: "relative",
      zIndex: "canvasCard",
    },
    "& textarea": {
      width: "full",
      minHeight: "[68px]",
      font: "[inherit]",
      borderRadius: "control",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      background: "bg",
      color: "text",
      paddingBlock: "3",
      paddingInline: "4",
      resize: "vertical",
    },
    "& [data-md-editor-preview]": {
      minHeight: "[68px]",
    },
  },
  variants: {
    draft: {
      true: {
        borderColor: "yellow",
      },
      false: {},
    },
    reply: {
      true: {
        // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- 22px reply indent preserves conversation.css .comment-card.reply
        marginInlineStart: "[22px]",
      },
      false: {},
    },
    banner: {
      true: {
        display: "flex",
        alignItems: "center",
        gap: "2",
        paddingBlock: "1",
        paddingInline: "2",
        borderStyle: "dashed",
        borderColor: "[color-mix(in srgb, {colors.yellow} 70%, {colors.border})]",
        background: "[color-mix(in srgb, {colors.yellow} 5%, {colors.bg.raised})]",
        boxShadow: "none",
      },
      false: {},
    },
  },
  compoundVariants: [
    {
      draft: true,
      banner: true,
      css: {
        borderColor: "[color-mix(in srgb, {colors.yellow} 70%, {colors.border})]",
      },
    },
  ],
  defaultVariants: {
    draft: false,
    reply: false,
    banner: false,
  },
});

const commentCardHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "2",
  color: "text.muted",
  fontSize: "small",
  paddingBottom: "2",
});

const commentMetaClass = css({
  display: "inline-flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "3",
});

const commentAuthorClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  cursor: "default",
  borderBottomWidth: "1px",
  borderBottomStyle: "dotted",
  borderBottomColor: "transparent",
  "&:hover, &:focus-visible": {
    borderBottomColor: "text.muted",
  },
});

const authorChipClass = css({
  fontFamily: "[inherit]",
  fontSize: "xs",
  display: "inline-flex",
  alignItems: "center",
  height: "[18px]",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  color: "text.muted",
  textTransform: "uppercase",
  letterSpacing: "[0.02em]",
  whiteSpace: "nowrap",
  boxSizing: "border-box",
});

const replyBoxClass = css({
  paddingTop: "4",
  display: "flex",
  flexDirection: "column",
  gap: "3",
  "& textarea": {
    width: "full",
    minHeight: "[60px]",
    font: "[inherit]",
    borderRadius: "control",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    background: "bg",
    color: "text",
    paddingBlock: "3",
    paddingInline: "4",
    resize: "vertical",
  },
  "& [data-md-editor-preview]": {
    minHeight: "[60px]",
  },
});

const replyBoxHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "2",
  color: "text.muted",
  fontSize: "caption",
});

const threadCardRecipe = cva({
  base: {
    borderLeftWidth: "2px",
    borderLeftStyle: "solid",
    borderLeftColor: "border",
    paddingInlineStart: "3",
    // oxlint-disable-next-line @pandacss/no-margin-properties -- 6px vertical spacing between stacked thread cards in diff cells
    marginBlock: "3",
    ".comment-row td > &": {
      position: "relative",
      zIndex: "canvasCard",
      borderRadius: "card",
      background: "bg.raised",
      boxShadow: "commentCard",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline",
      overflow: "hidden",
      // The boxed card frames its comments, action row and reply composer on
      // all sides, as the new-comment composer card does; without it the
      // actions and the composer's buttons sit on the border and `overflow:
      // hidden` clips the textarea's focus ring. A collapsed card's summary
      // button keeps the full width for its hover fill.
      "&:not([data-collapsed])": {
        paddingInline: "4",
        paddingBlockStart: "2",
        paddingBlockEnd: "4",
      },
    },
  },
  variants: {
    resolved: {
      true: {
        borderLeftColor: "green",
      },
      false: {},
    },
  },
  defaultVariants: {
    resolved: false,
  },
});

const threadHeadClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingBlock: "1",
});

const threadDisclosureClass = css({
  flex: "none",
  borderWidth: "0",
  background: "transparent",
  paddingBlock: "0",
  paddingInline: "1",
  color: "text.muted",
  fontSize: "small",
  lineHeight: "[1]",
  cursor: "pointer",
});

const threadSummaryClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  width: "full",
  minWidth: "[0]",
  borderWidth: "0",
  background: "transparent",
  paddingBlock: "3",
  paddingInline: "4",
  color: "text.muted",
  fontFamily: "sans",
  fontSize: "caption",
  textAlign: "left",
  cursor: "pointer",
  "&:hover": {
    background: "control.bg",
  },
  "& [data-tone]": {
    flex: "none",
  },
});

const threadSummaryTextClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text",
});

const threadSummaryRepliesClass = css({
  flex: "none",
});

const threadTruncatedClass = css({
  color: "text.muted",
  fontSize: "caption",
  fontStyle: "italic",
  paddingBlock: "2",
});

const wrapRowClass = css({
  flexWrap: "wrap",
});

const draftBannerMainClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  display: "flex",
  alignItems: "center",
  gap: "3",
  borderWidth: "0",
  borderRadius: "sm",
  background: "transparent",
  paddingBlock: "2",
  paddingInline: "2",
  color: "text",
  fontFamily: "sans",
  fontSize: "caption",
  textAlign: "left",
  cursor: "pointer",
  "&:hover": {
    background: "control.bg",
  },
});

const draftBannerIconClass = css({
  flex: "none",
  color: "yellow",
});

const draftBannerTextClass = css({
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text",
});

const draftBannerDiscardClass = css({
  flex: "none",
  color: "text.muted",
  "&:hover:not(:disabled)": {
    color: "red",
    background: "control.bg",
  },
});

const composerNoteClass = css({
  fontSize: "small",
  color: "text.muted",
  paddingTop: "2",
  paddingInline: "1",
});

const composerErrorClass = css({
  fontSize: "small",
  color: "red",
  paddingTop: "2",
  paddingInline: "1",
});

const cardBtnRowClass = css({
  paddingTop: "3",
});

/*
 * The buttons of a comment box that asks AI too. Half of a split diff beside two open panels has no
 * room for them all by their full names, so a narrow box says them shorter, on the same one row.
 */
const askingButtonsClass = css({
  containerType: "inline-size",
  containerName: "composer-buttons",
});

// Takes the free room of its row, so the other buttons are at the right end of theirs.
const askButtonsClass = css({ flex: "[1 0 auto]" });

const githubButtonsClass = css({
  flexWrap: "wrap",
  "@container composer-buttons (max-width: 560px)": { gap: "3" },
});

/** Beside the buttons while there is room, and on a line above them when there is not. */
const composerActingClass = css({
  display: "flex",
  flex: "[1 1 0]",
  minWidth: "[5rem]",
  justifyContent: "flex-end",
  _empty: { display: "none" },
  "@container composer-buttons (max-width: 640px)": { order: "[-1]", flex: "[1 0 100%]" },
});

/** What a narrow box leaves out of a button's name; a screen reader still says all of it. */
const longNameClass = css({
  "@container composer-buttons (max-width: 560px)": { srOnly: true },
});

const shortNameClass = css({
  "@container composer-buttons (max-width: 560px)": {
    display: "inline-block",
    _firstLetter: { textTransform: "uppercase" },
  },
});

/** The icon for a name a narrow box leaves out: as tall as the name, so the button is too. */
const narrowIconClass = css({
  display: "none",
  height: "[1lh]",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- an icon needs less room at its sides than a name
  marginInline: "-2",
  "@container composer-buttons (max-width: 560px)": { display: "inline-flex" },
});

// Cancel is the last to lose its name: only beside "Review comment" is there no room for it.
const cancelNameClass = css({
  "@container composer-buttons (max-width: 390px)": { srOnly: true },
});

const cancelIconClass = css({
  display: "none",
  height: "[1lh]",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- an icon needs less room at its sides than a name
  marginInline: "-2",
  "@container composer-buttons (max-width: 390px)": { display: "inline-flex" },
});

const fileThreadsBlockClass = css({
  paddingBlock: "4",
  paddingInline: "5",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border",
});

const unplacedDraftsBlockClass = css({
  paddingBlock: "2",
  paddingInline: "5",
});

const placeBlockClass = css({
  display: "flow-root",
});

const diffDocumentClass = css({
  display: "flex",
  flexDirection: "column",
  minHeight: "full",
  "& > [data-empty-state]": {
    flex: "[1]",
  },
  "& .file-section [data-empty-state]": {
    paddingBlock: "6",
    paddingInline: "5",
  },
});

const unplacedFailedClass = css({
  display: "flex",
  gap: "4",
  alignItems: "center",
  paddingBlock: "4",
  paddingInline: "5",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border",
  color: "text.muted",
  fontSize: "caption",
});

const unplacedThreadsClass = css({
  paddingBlock: "4",
  paddingInline: "5",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border",
  "& > summary": {
    cursor: "pointer",
    fontWeight: "semibold",
    color: "text.muted",
  },
});

const unplacedPendingClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "loadingGapTight",
});

const unplacedThreadsNoteClass = css({
  paddingTop: "3",
  paddingBottom: "4",
  color: "text.muted",
  fontSize: "caption",
});

const unplacedThreadClass = css({
  "& + &": {
    paddingTop: "4",
  },
});

const unplacedReasonClass = css({
  paddingBottom: "2",
  color: "text.muted",
  fontSize: "caption",
});

const unplacedExcerptClass = css({
  paddingBlock: "2",
});

const unplacedActionsClass = css({
  paddingBlock: "2",
});

const noteChipWrapClass = css({
  position: "relative",
  display: "inline-flex",
});

const noteChipClass = css({
  fontFamily: "[inherit]",
  fontSize: "small",
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  height: "[18px]",
  background: "control.bg",
  borderWidth: "0",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  color: "yellow",
  whiteSpace: "nowrap",
  boxSizing: "border-box",
  cursor: "pointer",
});

const notePopoverClass = css({
  position: "absolute",
  // oxlint-disable-next-line @pandacss/prefer-token -- anchors popover directly below chip
  top: "[100%]",
  left: "0",
  zIndex: "sticky",
  display: "flex",
  flexDirection: "column",
  gap: "3",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
  padding: "4",
  minWidth: "[220px]",
  boxShadow: "pop",
  "& input": {
    font: "[inherit]",
    background: "bg",
    color: "text",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "control",
    paddingBlock: "2",
    paddingInline: "3",
  },
});

const noteFormClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  "& input": {
    display: "block",
    width: "full",
    maxWidth: "[320px]",
    font: "[inherit]",
    background: "bg",
    color: "text",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "control",
    paddingBlock: "2",
    paddingInline: "3",
  },
});

const chipClusterClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "chipClusterGap",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- leading offset preserves base.css .chip-cluster
  marginInlineStart: "chipClusterOffset",
  verticalAlign: "middle",
});

const largeDiffGateClass = css({
  boxSizing: "border-box",
  height: "[48px]",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "5",
  background: "bg.sunken",
  color: "text.muted",
  fontSize: "caption",
});

const scopeContextBannerRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "3",
    paddingBlock: "2",
    paddingInline: "4",
    background: "bg.sunken",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "border.muted",
    fontSize: "small",
    lineHeight: "[16px]",
    color: "text.muted",
    "& button": {
      lineHeight: "[16px]",
    },
  },
  variants: {
    reverted: {
      true: {
        background: "del.bg",
      },
      false: {},
    },
  },
  defaultVariants: {
    reverted: false,
  },
});

const renderedRawToolbarClass = css({
  position: "sticky",
  top: "0",
  zIndex: "sectionHead",
  display: "flex",
  alignItems: "center",
  gap: "3",
  height: "renderedRawToolbarH",
  boxSizing: "border-box",
  paddingBlock: "2",
  paddingInline: "4",
  background: "bg.raised",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
  ".file-section &": {
    top: "fileSectionHeadH",
  },
});

// Static icon elements, built once: threads, reactions and note chips render
// per comment, and comments render per diff row.
const REACTION_ADD_ICON = <SmilePlus size={14} aria-hidden="true" />;
const REACTION_CLOSE_ICON = <X size={14} aria-hidden="true" />;
const THREAD_EXPAND_ICON = (
  <ChevronRight size={12} className={inlineIconClass} aria-hidden="true" />
);
const THREAD_COLLAPSE_ICON = (
  <ChevronDown size={12} className={inlineIconClass} aria-hidden="true" />
);
const NOTE_ICON = <FileText size={12} className={inlineIconClass} aria-hidden="true" />;
import type {
  AiAskedPlace,
  AiLines,
  BlameLine,
  BlamePayload,
  AnnotationEvidencePayload,
  CheckAnnotationLevel,
  CodeMove,
  CommentMode,
  CommentSeverity,
  CommitRefPayload,
  ContentSource,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResponse,
  FileView,
  MarksPayload,
  NotePayload,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewPayload,
  ReviewThreadPayload,
  SessionPayload,
  Side,
  ScopeBaseline,
  ScopeBaselineReason,
  MovedSinceReview,
  MovedSinceReviewPayload,
  MovesResponse,
  DependencyChangeItem,
  CloneHistoryScope,
} from "@purr/api-types";
import { commentModes } from "@purr/api-types";
import {
  useQueryClient,
  type DefaultError,
  type FetchStatus,
  type QueryStatus,
  type UseQueryResult,
} from "@tanstack/react-query";

import {
  dropAwaitedNoteForm,
  addCommentAt,
  commentRefusal,
  addFileComment,
  closeBlame,
  createNote,
  deleteComment,
  deleteNote,
  discardDraft,
  discardOutbox,
  jumpToChangesSince,
  jumpToOriginalCommit,
  jumpToAnnotation,
  jumpToDependencyItem,
  activateBlamedCommit,
  openBlame,
  openLineBeforeSnapshot,
  renameNote,
  replyAndResolveThread,
  replyToThread,
  requeueOutbox,
  resumeLineDraft,
  retryThreadPlacement,
  setThreadResolved,
  toggleReaction,
  toggleFocusedRowSymbolFold,
  toggleHunkMark,
  toggleLineMark,
  switchScope,
  updateComment,
  viewFileAtCommit,
} from "../actions.ts";
import { DEFAULT_DIFF_SURFACE, DiffSurfaceContext } from "../lib/diffSurface.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { takesFocusOnMount } from "../lib/draftFocus.ts";
import { focusEditor } from "../lib/editorFocus.ts";
import { COMMIT_MAIN_PANEL_ID, useRegisteredFindSurface } from "../lib/findSources.ts";
import { useRepoFileBlame } from "../queries/blame.ts";
import { commitTabScope, useReadScope } from "../lib/readScope.tsx";
import { addFromComposer, askFromComposer, explain } from "../ask.ts";
import { useAiReady } from "../queries/ai.ts";
import type { ReadScope } from "../lib/prRef.ts";
import {
  commitContent,
  isSameRevs,
  revsAt,
  rowsRead,
  RowRevsContext,
  type SideRevs,
} from "../lib/rowRevs.ts";
import { useUnfinishedNote } from "../lib/unfinishedNote.ts";
import { publishReviewModel, reviewModel, subscribeReviewModels } from "../lib/reviewModels.ts";
import {
  effectiveCoverage,
  hunkProgress,
  isLineCovered,
  isReviewLine,
  progressLabel,
} from "../lib/reviewProgress.ts";
import { lineHtml, useFileHighlight } from "../lib/useBlobHighlight.ts";
import { goToOpener, openerRequest, spliceOpener, useOpenerPieces } from "../lib/openerJump.ts";
import { focusPane } from "../lib/pinRow.ts";
import { PaneRoomsContext, useFileRoom, usePaneRooms } from "../lib/useFileRoom.ts";
import { FileBlocksSource, PaneBlocksContext, useScopeLine } from "../lib/useScopeLine.ts";
import { fullPrefetchItem, fullPrefetchQueueFor } from "../lib/fullPrefetch.ts";
import { AnnotationCard } from "./AnnotationCard.tsx";
import { DependencyChip } from "./DependencyChip.tsx";
import {
  dependencyFindingsText,
  type FileAnnotation,
  isAlertEntry,
} from "../lib/fileAnnotations.ts";
import {
  FileAnnotationsProvider,
  useCiAnnotationsFor,
  useCiAnnotationsLoading,
  useDependencyItemsFor,
  useFileAnnotations,
  useManifestInsightFor,
} from "./FileAnnotations.tsx";
import { blamePopoverClass, BlamePanelContent } from "./BlamePanel.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { FolderDiff } from "./FolderDiff.tsx";
import { LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { isDiffReady, useViewFetching, usePaneReveal } from "../lib/usePaneReveal.ts";
import { whenPresent } from "../lib/whenPresent.ts";
import { useMentionHovercards, UserHoverTrigger } from "./Hovercard.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { RenderedMarkdown } from "./RenderedMarkdown.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { replacePlaceholder, uploadsMoved, type UploadSwap } from "../lib/attachments.ts";
import {
  swapInTextarea,
  useAttachmentPaste,
  type AttachmentOrigin,
} from "../lib/useAttachmentPaste.ts";
import { ApiError, DiscardedResponseError, isSnapshotChangedError } from "../api.ts";
import {
  SNAPSHOT_CHANGED_NOTICE,
  SnapshotNoticeContent,
  SnapshotRefreshButton,
} from "./SnapshotChangedNotice.tsx";
import { useShallow } from "zustand/react/shallow";
import { ImageDiffView, RENDERED_VIEW_OPTIONS } from "./ImageDiffView.tsx";
import { MermaidDiffView } from "./MermaidDiffView.tsx";
import { jumpToMermaidSourceLine } from "../lib/useMermaidSemanticDiff.ts";
import { Segmented } from "../ui/Segmented/Segmented.tsx";
import { originalExcerpt } from "../lib/inbox.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import * as MoveUI from "./MoveMarkers.tsx";
import {
  MoveLaneAcross,
  MoveLaneCell,
  MoveLanesProvider,
  useFirstDisplayRows,
} from "./MoveLaneCell.tsx";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { ButtonProgress, Spinner } from "./Spinner.tsx";
import { ActingAs } from "./ActingAs.tsx";
import {
  SuggestionAnchorProvider,
  SuggestionBody,
  useSuggestionAnchor,
  type SuggestionAnchor,
} from "./SuggestionDiff.tsx";
import { ShallowNoteText, Tooltip, useShallowNote } from "./BaselineNote.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { BASELINE_REASON_TEXT, PrRelativeIcon } from "./CommitRail.tsx";
import { isPrAuthor } from "../lib/author.ts";
import { useThreadsWithActiveReply } from "../lib/useThreadsWithActiveReply.ts";
import { Notice } from "@/ui";
import {
  hunkLayout,
  whitespaceMarks,
  splitPairs,
  lineTextOn,
  effectiveView,
  isImageFilename,
  isMermaidFilename,
  isOneSided,
  isSvgFilename,
  type OneSided,
} from "../lib/diff.ts";
import { fileInScope } from "../lib/files.ts";
import { provenanceTitle } from "../lib/viewContext.ts";
import {
  blockScope,
  chunkId,
  createBlockHeights,
  prefsKey,
  withWidth,
  type BlockHeights,
  type LayoutPrefs,
  type LayoutViewMode,
} from "../lib/blockHeights.ts";
import { createChunkRecycler, NO_RECYCLING, type ChunkRecycler } from "../lib/chunkRecycler.ts";
import {
  createPlaceKeeper,
  NO_PLACE_KEEPING,
  PLACEHOLDER_ATTRIBUTE,
  PlaceRow,
  PlaceKeeperContext,
  usePlaceBlock,
  type PlaceKeeper,
} from "../lib/placeKeeper.ts";
import {
  anchorInRanges,
  buildChunks,
  chunkAttributes,
  keyInRanges,
  largeDiffGate,
  type CollapseReason,
  type HunkChunk,
  type PlacedChunkRanges,
} from "../lib/largeDiff.ts";
import { OVERSCAN_PX, ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";
import {
  cachedMonoCharPx,
  charsPerLine,
  CODE_PADDING_PX,
  monoCharPx,
  indentColumns,
  splitRowLines,
  unifiedRowLines,
  type WrapChars,
} from "../lib/wrapEstimate.ts";
import { markedLineHtml } from "../lib/pairHighlight.ts";
import { markRanges } from "../lib/markRanges.ts";
import type { Segment } from "../lib/intraline.ts";
import {
  cellMarksKey,
  renderMarkedCellHtml,
  hasFindCurrent,
  hasOccurrenceMark,
} from "../lib/findMarks.ts";
import { RestoreSelection } from "../lib/selectionOccurrences.ts";
import { cssEscape } from "../lib/cssEscape.ts";
import { publishReaderAnchor } from "../lib/readerAnchors.ts";
import {
  commentKey,
  createNoteKey,
  editCommentKey,
  fileCommentKey,
  isInflight,
  noteKey,
  placementRetryKey,
  reactionKey,
  replyKey,
  useInflight,
} from "../lib/inflight.ts";
import { inSelection, selectionAnchor, type LineSelection } from "../lib/lineSelection.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { REACTION_CONTENTS, REACTION_EMOJI } from "../lib/reactions.ts";
import { displayPrefsChange, displayPrefsKey, useDisplayPrefs } from "../lib/displayPrefs.ts";
import { hasSuggestion, rangeText } from "../lib/suggestions.ts";
import { registerPaneHold } from "../lib/paneHolds.ts";
import { LAYOUT_CORRECTION_MS } from "../lib/readerPlace.ts";
import { LateRoomsContext, useLateRooms } from "../lib/useLateRooms.ts";
import { useReaderPlace, type ReaderPlace } from "../lib/useReaderPlace.ts";
import { noteSplitStrip, registerFindPane } from "../lib/findGeometry.ts";
import { findController, peekFindController, useFindSelector } from "../lib/findController.ts";
import { docIdOf } from "../lib/findEnv.ts";

const noteSplitStripRef = (): void => noteSplitStrip();
import { isThreadCollapsed } from "../lib/threadCollapse.ts";
import {
  canCompareSinceOriginalCommit,
  commentSnippet,
  hasOriginalCommitInPr,
  isLocalThread,
  sideLineLabel,
  threadLocationLabel,
} from "../lib/threads.ts";
import {
  diffSides,
  lineMapRequests,
  annotationLineMapRequests,
  contextRegions,
  lastTouchingCommit,
  MAX_CONTEXT_LINES,
  NO_ANNOTATION_PLACEMENTS,
  NO_PLACEMENTS,
  pathAtScope,
  placeAnnotations,
  placedRangeStart,
  placeThreads,
  presentRows,
  provisional,
  settleHidden,
  spliceContext,
  threadsAt,
  annotationsAt,
  type AnnotationPlacements,
  type FilledRegion,
  type OpenerPiece,
  type PlacedAnnotationItem,
  type UnplacedAnnotation,
  type Placement,
  type ThreadPlacements,
  type UnplacedReason,
} from "../lib/threadPlacement.ts";
import { getMovesForFile, getMoveGroup } from "../lib/movedCode.ts";
import type { LaneRow } from "../lib/moveLanes.ts";
import {
  flashCommitFocus,
  landedOnLine,
  navigateHunk,
  resolveThreadReveal,
} from "../reviewNavigation.ts";
import { isGestureActive, onGestureIdle } from "../lib/gesture.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import {
  canRunShortcutScope,
  matchesShortcut,
  shortcutText,
  useDocumentShortcuts,
  withShortcut,
} from "../lib/shortcuts.ts";
import { useProgressiveMoves } from "../lib/moveContext.ts";
import { rowModelSignature } from "../lib/rowModel.ts";
import { deriveMoveCoverage, type MoveCoverageInfo } from "../lib/moveReview.ts";
import {
  formatScope,
  isFetchedScope,
  parseScope,
  rangeViewOf,
  scopeChipLabel,
  scopeRevs,
  sessionHasCommit,
} from "../lib/scope.ts";
import { blameAgeBucket, exactTime, relativeTime, relativeTimeLong } from "../lib/time.ts";
import { LINE_BEFORE_NONE_TEXT } from "../lib/lineHistory.ts";
import {
  activePanelPath,
  activatePanel,
  placeRows,
  setLocation,
  setActiveLocation,
} from "../lib/panels.ts";
import { recordRender } from "../perfInstrumentation.ts";
import {
  asHtmlElement,
  cleanupGutterDrag,
  gutterGestureProps,
  isGutterCaptureElement,
  isGutterDragElsewhere,
  isGutterDragging,
  markGutterDragMoved,
  setGutterDragComposerOpener,
  startGutterDrag,
} from "../lib/gutterDrag.ts";
import {
  cachedSession,
  highlightSides,
  prefetchDiff,
  useBlobLines,
  useCachedLineBefore,
  useCommitDiff,
  useCommentAnchor,
  paneDiffPath,
  useDiff,
  useFileBlame,
  useLineMaps,
  useMarks,
  useMoves,
  useMovedSinceReview,
  useNotes,
  useReview,
  useConsumerSession,
  useSession,
  SessionContext,
  ReviewContext,
  type SessionWithRanges,
  type BlobLinesRequest,
  diffQuery,
  prKey,
} from "../queries.ts";
import { useCapability } from "../queries/session.ts";
import { useReviewIncarnation } from "../queries/review.ts";
import { commitPaneKey, paneApi } from "../navRegistry.ts";
import { prefetchable } from "../lib/prefetch.ts";
import { PrefetchContext } from "../lib/prefetchContext.ts";
import { PaneErrorBoundary } from "./PaneErrorBoundary.tsx";
import { PinRoom } from "./PinRoom.tsx";
import { PinnedOverlay, type PinnedRows } from "./PinnedOverlay.tsx";
import {
  CommentControls,
  ThreadActions,
  copyCommentLink,
  copyCommentMarkdown,
  insertMarkdownQuote,
} from "./CommentControls.tsx";
export { CommentControls, ThreadActions, copyCommentLink, copyCommentMarkdown };
export { PrefetchContext } from "../lib/prefetchContext.ts";
import {
  clearMountedDraftDom,
  draftLineMapRequests,
  EMPTY_LINE_DRAFTS,
  fileDraftForScopePath,
  lineDraftShortAnchor,
  lineDraftsForScopePath,
  freeLineDraftKey,
  NO_DRAFT_PLACEMENTS,
  placeLineDrafts,
  registerDraftInstance,
  restoreMountedDraftDom,
  settleHiddenDrafts,
  syncSiblingDraftDom,
  type DraftInstanceHandlers,
  type DraftMeta,
  type DraftPlacements,
  type LineDraftEntry,
  type PlacedLineDraft,
  type UnplacedLineDraft,
  swapMountedUploads,
} from "../lib/drafts.ts";
import { captureDraftPlace, pinVisitedPlace } from "../navRegistry.ts";
import { sameDocument, type Place } from "../lib/visitList.ts";
import {
  beginLineSelection,
  closeFileComposer,
  setCommitActiveSurface,
  setHideWhitespace,
  closeNoteForm,
  selectNoteForm,
  dragLineSelection,
  editDraftKey,
  effectiveContext,
  fileDraftKey,
  focusOn,
  composerDraftKey,
  loadLargeDiff,
  openFileComposer,
  openLineComposer,
  openNoteForm,
  pruneThreadCollapse,
  registerEditing,
  replyDraftKey,
  saveDraft,
  saveDraftFor,
  selectDescribedPr,
  setActivePanel,
  setHoveredBlameOid,
  setMarkdownMode,
  setMermaidMode,
  setSvgMode,
  setThreadCollapsed,
  toast,
  unfinishedNoteKey,
  unregisterEditing,
  useUi,
  type ComposerTarget,
  type NoteFormTarget,
  type RenderedDiffViewMode,
  type RevealRequest,
  type UiState,
  draftOf,
} from "../store.ts";

/* ------------------------------------------------- comment primitives
 *
 * `CommentBody`, `CommentTime`, `Reactions`, `EditControls`, `CommentEditor`
 * and `LocalCommentChip` are the comment-card building blocks. They live here
 * with the thread views that were their first consumer, and are exported for
 * the two surfaces that render the same cards outside the diff:
 * `ConversationPane.tsx` (issue comments and timeline rows) and the review
 * inbox / review bar (pending-comment rows).
 */

export interface MarksCoverageState {
  coveredNew: ReadonlySet<number>;
  coveredOld: ReadonlySet<number>;
  /** Each covered new-side line's provenance hover (absent while its owners are unknown). */
  titlesNew: ReadonlyMap<number, string>;
  /** As `titlesNew`, for old-side lines. */
  titlesOld: ReadonlyMap<number, string>;
  path: string;
}

const NO_TITLES: ReadonlyMap<number, string> = new Map();
const NO_LINES: ReadonlySet<number> = new Set();

const NO_COVERAGE: MarksCoverageState = {
  coveredNew: NO_LINES,
  coveredOld: NO_LINES,
  titlesNew: NO_TITLES,
  titlesOld: NO_TITLES,
  path: "",
};

export const MarksCoverageContext = createContext<MarksCoverageState>(NO_COVERAGE);

export type MovesQueryProjection<TData, TError = DefaultError> = Readonly<{
  data: TData | undefined;
  error: TError | null;
  isError: boolean;
  isPending: boolean;
  isLoading: boolean;
  isSuccess: boolean;
  status: QueryStatus;
  fetchStatus: FetchStatus;
  refetch: () => Promise<UseQueryResult<TData, TError>>;
}>;

export interface FolderMovesContextValue {
  movesQuery: MovesQueryProjection<MovesResponse>;
  movedSinceReviewQuery: MovesQueryProjection<MovedSinceReviewPayload>;
}

/* oxlint-disable typescript/no-unsafe-type-assertion */
// oxlint-disable-next-line purr/query-definitions -- default empty query result for FolderMovesContext, not a query definition
const defaultEmptyQuery = {
  data: undefined,
  error: null,
  isError: false,
  isPending: false,
  isLoading: false,
  isSuccess: false,
  status: "pending",
  fetchStatus: "idle",
  refetch: () => Promise.resolve({ data: undefined } as unknown as UseQueryResult<any>),
} as unknown as MovesQueryProjection<any>;

const defaultEmptyMoves: FolderMovesContextValue = {
  movesQuery: defaultEmptyQuery,
  movedSinceReviewQuery: defaultEmptyQuery,
};
/* oxlint-enable typescript/no-unsafe-type-assertion */

export const FolderMovesContext = createContext<FolderMovesContextValue>(defaultEmptyMoves);

/**
 * One side's provenance hovers, from a marks payload's parallel line/owner
 * arrays — built once per payload (and session history), never per row.
 */
const provenanceTitles = (
  lines: readonly number[],
  owners: readonly string[][] | undefined,
  commits: readonly { oid: string }[],
  base: string,
): ReadonlyMap<number, string> => {
  if (!owners || owners.length === 0) return NO_TITLES;
  const titles = new Map<number, string>();
  lines.forEach((line, i) => {
    const title = provenanceTitle(owners[i], commits, base);
    if (title !== undefined) titles.set(line, title);
  });
  return titles;
};

/**
 * Renders a comment body's markdown, plus a delegated hovercard for any
 * `a.mention-link` inside it (see `Hovercard.tsx`'s `useMentionHovercards` —
 * those anchors are raw HTML, so they need one container-level listener
 * rather than a per-mention React handler).
 */
export const CommentBody = ({
  text,
  incarnation,
  source,
  url = null,
  onToggleTask,
}: {
  text: string;
  /** The binding incarnation `text` was read under (`ContentIncarnation`). */
  incarnation: string | null | undefined;
  /** Whether GitHub already has `text` as shown (`commentSource`). */
  source: ContentSource;
  url?: string | null;
  /**
   * Saves `text` with one task-list item ticked or unticked (answering whether it saved).
   * Given only where the viewer may edit the text; without it, task checkboxes stay disabled.
   */
  onToggleTask?: (next: string) => Promise<boolean>;
}): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  const anchor = useSuggestionAnchor();
  const suggested = useMemo(() => hasSuggestion(text), [text]);
  // A suggestion block only MEANS anything on a comment anchored to lines. In a
  // conversation comment (or a file-level thread) there is no range to replace
  // and github.com renders the fence as an ordinary code block — so purr does
  // too, via the normal markdown path below, instead of drawing a "Suggested
  // change" diff with an apply link pointing at a button that isn't there.
  if (suggested && anchor !== null) {
    return (
      <>
        <SuggestionBody
          text={text}
          incarnation={incarnation}
          source={source}
          anchor={anchor}
          url={url}
          containerRef={containerRef}
        />
        {hovercard}
      </>
    );
  }
  return (
    <>
      <RenderedMarkdown
        text={text}
        incarnation={incarnation}
        source={source}
        containerRef={containerRef}
        onToggleTask={onToggleTask}
        className="comment-body"
      />
      {hovercard}
    </>
  );
};

const closeReply = (): void => useUi.setState({ replyTo: null });
const closeComposer = (): void => useUi.setState({ composer: null, lineSelection: null });

/**
 * A comment's timestamp, GitHub-style: relative text ("2 days ago",
 * "yesterday") with the exact time as a title tooltip. Once the comment has
 * a canonical URL (including the viewer's own synced pending review comments),
 * the text doubles as its permalink (opens in a new tab, same as github.com).
 */
export const CommentTime = ({
  createdAt,
  url,
}: {
  createdAt: string;
  url: string | null;
}): ReactNode => {
  const relative = relativeTimeLong(createdAt);
  const exact = exactTime(createdAt);
  if (!relative) return null;
  return url ? (
    <Tooltip content={exact}>
      <a className={commentTimeClass} href={url} target="_blank" rel="noreferrer">
        {relative}
      </a>
    </Tooltip>
  ) : (
    <Tooltip content={exact}>
      <span className={commentTimeClass}>{relative}</span>
    </Tooltip>
  );
};

/* ------------------------------------------------------------- reactions */

/**
 * One reaction chip: inert while its own emoji's toggle is in flight, so the
 * count can't be double-toggled (the optimistic flip already happened — a
 * second click would compute the opposite `remove` from the flipped cache).
 * Other emojis on the same comment stay live: they're separate keys.
 */
const ReactionChip = ({
  subjectId,
  group,
}: {
  subjectId: string;
  group: ReactionGroup;
}): ReactNode => {
  const busy = useInflight(reactionKey(subjectId, group.content));
  return (
    <Tooltip content={group.content.toLowerCase()}>
      <button
        type="button"
        className={reactionChipRecipe({ mine: group.viewerHasReacted })}
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => void toggleReaction(subjectId, group.content)}
      >
        {REACTION_EMOJI[group.content]} {group.count}
      </button>
    </Tooltip>
  );
};

/**
 * One comment's reaction chips (groups with any weight) plus the picker
 * offering all eight; both toggle the viewer's reaction optimistically.
 */
export const Reactions = ({
  subjectId,
  reactions,
}: {
  subjectId: string;
  reactions: ReactionGroup[];
}): ReactNode => {
  const offered = useCapability("reactions");
  const [pickerOpen, setPickerOpen] = useState(false);
  if (!offered) return null;
  const visible = reactions.filter((group) => group.count > 0 || group.viewerHasReacted);
  return (
    <div data-reactions="" className={reactionsClass}>
      {visible.map((group) => (
        <ReactionChip key={group.content} subjectId={subjectId} group={group} />
      ))}
      <Tooltip content="Add reaction">
        <button
          type="button"
          className={reactionChipRecipe({ add: true })}
          aria-label={pickerOpen ? "Close reactions" : "Add reaction"}
          aria-expanded={pickerOpen}
          onClick={() => setPickerOpen((open) => !open)}
        >
          {pickerOpen ? REACTION_CLOSE_ICON : REACTION_ADD_ICON}
        </button>
      </Tooltip>
      {pickerOpen && (
        <span className={reactionPickerClass}>
          {REACTION_CONTENTS.map((content) => (
            <Tooltip key={content} content={content.toLowerCase()}>
              <button
                type="button"
                className={reactionChipRecipe({ inPicker: true })}
                onClick={() => {
                  setPickerOpen(false);
                  void toggleReaction(subjectId, content);
                }}
              >
                {REACTION_EMOJI[content]}
              </button>
            </Tooltip>
          ))}
        </span>
      )}
    </div>
  );
};

/* --------------------------------------------------------------- threads */

/**
 * The dock panel ID this DiffPane is rendered in (if part of a dockview layout).
 */
export const PanelIdContext = createContext<string | undefined>(undefined);

/**
 * The file whose diff body the current subtree renders under — null wherever
 * a comment card renders outside a diff (the Conversation pane's issue
 * comments have no file section to pin, nor do the inbox's excerpt rows).
 */
const FilePathContext = createContext<string | null>(null);

/**
 * Optional scope override when a diff table renders outside the main DiffPane
 * (e.g. `<DiffRowsSlice />` in Rabbit Hole).
 */
const SliceScopeContext = createContext<string | undefined>(undefined);

/**
 * The PARSED diff of that same file — how anything inside a diff body reads the
 * current text of a line range (a thread's anchor, the composer's target) for
 * suggestion blocks, without re-querying or threading the file through every
 * row component. Null outside a diff body — the Conversation pane, and the
 * inbox (whose own excerpt query supplies the file instead).
 */
const DiffFileContext = createContext<DiffFile | null>(null);

const resolveRangeAnchor = (
  file: DiffFile | null,
  side: Side,
  line: number,
  startLine: number | null,
  revs?: DiffResponse["revs"] | null,
): SuggestionAnchor | null => {
  const { lines, complete } = rangeText(file, side, line, startLine);
  if (!complete || !file) return null;
  const sides = revs ? highlightSides(revs, file) : null;
  const highlightSide = sides ? (side === "LEFT" ? sides.left : sides.right) : null;
  const path =
    highlightSide?.path ?? (side === "LEFT" ? file.oldPath : file.path) ?? file.displayPath ?? null;
  return {
    lines,
    firstLine: Math.min(startLine ?? line, line),
    side: highlightSide,
    path,
  };
};

/**
 * The anchor a thread's suggestions replace: the CURRENT text of its line range
 * in the file on screen.
 */
const useThreadAnchor = (thread: ReviewThreadPayload): SuggestionAnchor | null => {
  const file = useContext(DiffFileContext);
  const revs = useContext(RowRevsContext);
  const placement = useContext(PlacementsContext).byId.get(thread.id);
  return useMemo(
    () => threadAnchor(file, thread, placement, revs),
    [file, thread, placement, revs],
  );
};

/**
 * `useThreadAnchor`'s pure core, shared with the inbox (which holds its own
 * excerpt `DiffFile` rather than a `DiffFileContext`).
 *
 * Null means "this comment is not anchored to lines at all" — a file-level
 * thread, same as a conversation comment — and suppresses suggestion rendering
 * entirely, because a proposal with no range to replace is not what GitHub
 * shows there (it shows a plain code block). A line-anchored thread always gets
 * an anchor object, even when purr cannot resolve the range's text; `lines` is
 * then empty and the mini diff shows the proposal alone. Two ways that happens:
 *  - the thread is NOT PLACED in this diff (`placement` null/undefined) —
 *    outdated, mapped away by a later commit, or simply not among the rows
 *    on screen (see lib/threadPlacement.ts) — so there is no current text
 *    of "what this removes" to show without lying;
 *  - coverage is PARTIAL — the range spans a gap the loaded diff doesn't hold
 *    (see `RangeText`), so the rows we have are a sample, not the range.
 *
 * `placement` is the thread's position IN `file`'s own coordinates (a commit
 * scope's numbering differs from head's) — never `thread.line` directly.
 */
export const threadAnchor = (
  file: DiffFile | null,
  thread: ReviewThreadPayload,
  placement: Placement | null | undefined,
  revs?: DiffResponse["revs"] | null,
): SuggestionAnchor | null => {
  // `subjectType`, not `line`, distinguishes a file-level thread from a
  // line-anchored one (GitHub reports a non-null `line` for some file-level
  // threads — see lib/threads.ts).
  if (thread.subjectType === "FILE") return null;
  const unresolved: SuggestionAnchor = { lines: [], firstLine: null };
  if (!placement) return unresolved;
  return (
    resolveRangeAnchor(file, placement.side, placement.line, placement.startLine, revs) ??
    unresolved
  );
};

/** The inline comment editor: textarea prefilled with the body, save/cancel.
 * Exported for the review inbox drawer, which expands pending-comment rows
 * into the same editor rather than reimplementing it. */
export const CommentEditor = ({
  commentId,
  initial,
  onCancel,
  onSave,
  busy = false,
}: {
  /** The comment being edited: its unsent text is kept across an unmount (`editDraftKey`). */
  commentId: string;
  initial: string;
  onCancel: () => void;
  /** Resolves true once the edit is saved (or there was nothing to save): the draft is done. */
  onSave: (body: string) => Promise<boolean>;
  /**
   * Set by a caller that awaits `onSave`'s effect (e.g. the review bar drawer,
   * whose Save issues a real PATCH) to disable both buttons and relabel Save
   * "Saving…" for the duration — a plain click guard inside `onSave` isn't
   * enough on its own, since without this the button stays enabled and a
   * user can fire a second PATCH before the first one lands. Callers that
   * don't await anything (the diff view's own Save, today) omit it and get
   * the previous fire-and-forget behavior unchanged.
   */
  busy?: boolean;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const draft = useComposerDraft(editDraftKey(commentId), mention.textareaRef, {
    baseline: initial,
  });
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  const save = (): void => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    draft.submitting(body);
    void onSave(body);
  };
  const cancel = (): void => {
    draft.discard();
    onCancel();
  };
  // The draft lives in this uncontrolled textarea; while the editor is open,
  // its file is registered so the folder view never unmounts (and so never
  // discards) it — the same protection the composer gets via the active pin.
  const path = useContext(FilePathContext);
  useEffect(() => {
    if (path === null) return undefined;
    registerEditing(path);
    return () => unregisterEditing(path);
  }, [path]);
  return (
    <>
      <MarkdownEditor
        defaultValue={draft.initial || initial}
        readOnly={busy}
        onBlur={draft.onBlur}
        // One brought back with its unsent text opens as its comment mounts: only a jump to it asks.
        autoFocus={draft.initial === "" || takesFocusOnMount(editDraftKey(commentId), false)}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy && !attach.uploading) save();
        }}
        onCancel={() => {
          if (!busy) cancel();
        }}
      />
      <HStack gap="4" justify="end" className={cx(wrapRowClass, cardBtnRowClass)}>
        <Button onClick={cancel} disabled={busy}>
          Cancel
        </Button>
        {/* Saving mid-upload would post the literal `![Uploading …]()`
            placeholder and then discard the real URL into an unmounting
            textarea — and the orphaned asset can never be deleted. GitHub
            disables submit while an attachment is uploading; so do we. The
            other five composers get this from the in-flight action registry,
            which does not reach this shared editor's own Save. */}
        <Button
          variant="primary"
          disabled={busy || attach.uploading}
          aria-busy={busy || attach.uploading || undefined}
          onClick={save}
        >
          <ButtonProgress
            busy={busy || attach.uploading}
            idleLabel="Save"
            busyLabel={attach.uploading ? "Uploading…" : "Saving…"}
          />
        </Button>
      </HStack>
    </>
  );
};

/** What an outbox comment's id (`local:<entry>`) names: its outbox entry. */
const outboxEntryOf = (id: string): string => id.slice("local:".length);

const SEVERITY_LABEL: Record<CommentSeverity, { text: string; tone: BadgeTone }> = {
  high: { text: "High", tone: "danger" },
  medium: { text: "Medium", tone: "warning" },
  low: { text: "Low", tone: "neutral" },
};

/**
 * The severity GitHub gave a comment (only Copilot code review's carry one),
 * labelled with GitHub's own words: the word leads, the hue backs it up.
 * One look on every surface that shows a comment or its thread — the comment
 * header, the collapsed thread summary and the inbox queue row.
 */
export const CommentSeverityBadge = ({
  severity,
}: {
  severity: CommentSeverity | undefined;
}): ReactNode => {
  if (!severity) return null;
  const { text, tone } = SEVERITY_LABEL[severity];
  return (
    <Badge
      tone={tone}
      // Outline, not subtle: the tone's color sits on the card itself, the
      // pairing each theme's tokens are tuned for (styles.test.ts). Subtle
      // lays it over its own translucent wash, and Medium's `--yellow` then
      // falls below 4.5:1 on a collapsed thread's summary.
      variant="outline"
      size="sm"
      data-comment-severity={severity}
      title={`Copilot code review severity: ${text}`}
    >
      {text}
    </Badge>
  );
};

/**
 * The offline-outbox marker on a comment that only exists locally so far: a
 * cloud-off "pending sync" chip, or — when its replay failed with a real API
 * error — a "sync failed" chip carrying the error (the comment stays
 * editable and deletable, both of which operate on the outbox). A replay that
 * may have reached GitHub and ended ambiguously reads "may not have been
 * posted", and only the user sends it again (Post again) or drops it
 * (Discard): nothing replays it on its own. An entry another signed-in
 * identity than the tab's owns also names who it posts as: its owner's
 * replay posts it, not this tab's identity.
 */
export const LocalCommentChip = ({
  comment,
}: {
  comment: {
    id: string;
    local?: boolean;
    syncError?: string;
    indeterminate?: boolean;
    ownerLogin?: string;
  };
}): ReactNode => {
  if (!comment.local) return null;
  const owner =
    comment.ownerLogin === undefined ? null : (
      <Text
        as="span"
        size="caption"
        tone="muted"
        title={`@${comment.ownerLogin}`}
        data-owner-login=""
      >
        as @{comment.ownerLogin}
      </Text>
    );
  if (comment.indeterminate) {
    const entryIds = [outboxEntryOf(comment.id)];
    return (
      <>
        <Tooltip content="Its sync may have reached GitHub — check the conversation, then post it again or discard it">
          <Chip data-local-chip="" data-indeterminate="" tone="warning">
            <CloudOffIcon /> may not have been posted
          </Chip>
        </Tooltip>
        <Button size="sm" variant="ghost" onClick={() => void requeueOutbox(entryIds)}>
          Post again
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void discardOutbox(entryIds)}>
          Discard
        </Button>
        {owner}
      </>
    );
  }
  if (comment.syncError) {
    return (
      <>
        <Tooltip content={`Sync failed: ${comment.syncError}`}>
          <Chip data-local-chip="" data-sync-error="" tone="danger">
            <CloudOffIcon /> sync failed
          </Chip>
        </Tooltip>
        {owner}
      </>
    );
  }
  return (
    <>
      <Tooltip content="Saved locally — will sync when back online">
        <Chip data-local-chip="" tone="warning">
          <CloudOffIcon /> pending sync
        </Chip>
      </Tooltip>
      {owner}
    </>
  );
};

/** One comment inside a thread, editable/deletable where GitHub allows it.
 * Exported for the review inbox, which renders the same comment cards. */
export const ThreadComment = ({
  comment,
  isReply,
  onQuoteReply,
  copyLinkShortcut,
}: {
  comment: ReviewCommentPayload;
  isReply: boolean;
  onQuoteReply?: (body: string) => void;
  copyLinkShortcut?: string;
}): ReactNode => {
  const incarnation = useReviewIncarnation();
  const [editing, setEditing] = useEditing(comment.id);
  const showEditor = editing && comment.viewerCanUpdate;
  // The SAME pending comment can be mid-edit from this row's own editor AND
  // from the review bar drawer's `PendingCommentRow` at once (they share
  // `editCommentKey`) — reading the registry rather than a local ref/state is
  // what lets this instance disable/relabel correctly even when the OTHER
  // surface is the one with an in-flight PATCH.
  const saving = useInflight(editCommentKey(comment.id));
  const prAuthor = useSession().data?.pr.author;
  const save = async (body: string): Promise<boolean> => {
    if (!body || body === comment.body) {
      setEditing(false);
      return true;
    }
    // Only success closes the editor — a failed PATCH keeps the revised body
    // in place (same convention as every reply/composer box): `updateComment`
    // used to be void and this closed unconditionally, discarding the user's
    // edit the moment the request failed.
    const saved = await updateComment(comment.id, body);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <div
      data-comment-card=""
      data-draft={comment.pending ? "true" : undefined}
      data-reply={isReply ? "true" : undefined}
      className={commentCardRecipe({ draft: comment.pending, reply: isReply })}
      data-pin={showEditor || undefined}
    >
      <header className={commentCardHeaderClass}>
        <span className={commentMetaClass}>
          {comment.author ? (
            <UserHoverTrigger
              login={comment.author}
              kind={comment.authorIsBot ? "bot" : undefined}
              url={comment.authorUrl}
              className={commentAuthorClass}
            >
              {comment.author}
            </UserHoverTrigger>
          ) : (
            ""
          )}
          {/* #15: the PR author's own comments carry an "Author" chip, right
              after the login and before `pending` — the one badge that
              changes how a comment reads (see `isPrAuthor`'s doc). */}
          {isPrAuthor(comment.author, prAuthor) && (
            <span data-author-chip="" className={authorChipClass}>
              Author
            </span>
          )}
          <CommentSeverityBadge severity={comment.severity} />
          {comment.pending && !comment.local && (
            <Chip data-pending-chip="" tone="warning">
              pending
            </Chip>
          )}
          <LocalCommentChip comment={comment} />
          <CommentTime createdAt={comment.createdAt} url={comment.url} />
        </span>
        <CommentControls
          id={comment.id}
          body={comment.body}
          url={comment.url}
          editing={showEditor}
          viewerCanUpdate={comment.viewerCanUpdate}
          onEdit={() => setEditing(true)}
          viewerCanDelete={comment.viewerCanDelete}
          onDelete={() => deleteComment(comment.id)}
          onQuoteReply={onQuoteReply ? () => onQuoteReply(comment.body) : undefined}
          copyLinkShortcut={copyLinkShortcut}
        />
      </header>
      {showEditor ? (
        <CommentEditor
          commentId={comment.id}
          initial={comment.body}
          busy={saving}
          onCancel={() => setEditing(false)}
          onSave={save}
        />
      ) : (
        <>
          {/* A pending comment's `url` resolves to nothing until the review is
              submitted (see `CommentTime`), so no "Apply on GitHub" link
              for it — and a local (outbox) comment has no URL at all. */}
          <CommentBody
            text={comment.body}
            incarnation={incarnation}
            source={commentSource(comment)}
            url={comment.pending ? null : comment.url}
            onToggleTask={
              comment.viewerCanUpdate
                ? (next) => updateComment(comment.id, next, comment.body)
                : undefined
            }
          />
          {/* GitHub rejects reactions on pending comments, and a local
              (outbox) comment has no GitHub node id to react to — queued
              REPLIES synthesize pending: false, so both must be checked. */}
          {!comment.pending && !comment.local && !isTemporaryReviewComment(comment.id) && (
            <Reactions subjectId={comment.id} reactions={comment.reactions} />
          )}
        </>
      )}
    </div>
  );
};

const ReplyBox = ({
  threadId,
  textareaOutRef,
  deleted = false,
}: {
  threadId: string;
  textareaOutRef?: { current: HTMLTextAreaElement | null };
  deleted?: boolean;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const mention = useMentionAutocomplete();
  const draft = useComposerDraft(replyDraftKey(threadId), mention.textareaRef, {
    pinVisit: true,
  });
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  // The box stays open until the reply succeeds (a failure keeps the text), so
  // it is on screen for the whole request — the button carries the pending
  // state. An in-flight image upload blocks it too: the body still holds the
  // `![Uploading …]()` placeholder until the upload settles.
  const busy = useInflight(replyKey(threadId)) || attach.uploading;
  const mentionRef = mention.ref;
  const setTextareaNode = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      mentionRef(node);
      if (textareaOutRef) textareaOutRef.current = node;
    },
    [mentionRef, textareaOutRef],
  );
  const cancel = (): void => {
    if (deleted) {
      const raw = mention.textareaRef.current?.value ?? "";
      if (raw.trim()) {
        // Persist the live text before discarding so the standard undo toast can restore it.
        draft.onBlur();
        discardDraft(replyDraftKey(threadId));
      } else {
        draft.discard();
      }
      closeReply();
      return;
    }
    draft.cancel();
    closeReply();
  };
  const send = async (): Promise<void> => {
    if (deleted) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      closeReply();
      return;
    }
    draft.submitting(body);
    await replyToThread(threadId, body);
  };
  const hasSavedDraft = draft.initial !== "";
  const copyLiveDraft = (): void => {
    const raw = mention.textareaRef.current?.value ?? draft.initial;
    if (raw.trim()) copyCommentMarkdown(raw);
  };
  return (
    <div
      data-reply-box=""
      data-thread-deleted={deleted ? "true" : undefined}
      className={replyBoxClass}
      data-pin=""
    >
      {deleted && (
        <Notice role="status">
          This comment was deleted — copy your reply or dismiss to close.
        </Notice>
      )}
      {hasSavedDraft && (
        <header className={replyBoxHeaderClass}>
          <span>Draft reply</span>
          <HStack as="span" gap="2" justify="end">
            <Tooltip content="Copy markdown">
              <IconButton
                variant="ghost"
                size="sm"
                icon={<Copy size={13} aria-hidden="true" />}
                aria-label="Copy draft"
                onClick={copyLiveDraft}
              />
            </Tooltip>
            <Tooltip content="Delete draft">
              <button
                type="button"
                className={cx(
                  button({ variant: "ghost", size: "sm", icon: true }),
                  draftBannerDiscardClass,
                )}
                aria-label="Delete draft"
                disabled={busy}
                onClick={() => discardDraft(replyDraftKey(threadId))}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          </HStack>
        </header>
      )}
      <MarkdownEditor
        placeholder="Reply…"
        editorSize="compact"
        autoFocus={takesFocusOnMount(replyDraftKey(threadId), true)}
        readOnly={busy}
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={setTextareaNode}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy && !deleted) void send();
        }}
        onCancel={cancel}
      />
      <HStack gap="4" justify="end" className={wrapRowClass}>
        <ActingAs pr={pr} />
        {deleted && <Button onClick={copyLiveDraft}>Copy reply</Button>}
        <Button onClick={cancel}>{deleted ? "Dismiss" : "Cancel"}</Button>
        <Button
          variant="primary"
          disabled={busy || deleted}
          aria-busy={busy || undefined}
          onClick={() => void send()}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </Button>
      </HStack>
    </div>
  );
};

/**
 * A thread card's location label. A thread placed in this diff is labelled
 * with the side and row it sits on here (`line L6`, `lines R4–R9`), which may
 * differ from GitHub's side and numbering (see lib/threadPlacement.ts); one
 * that is not placed, with GitHub's own. Null when there is no line to name.
 */
const cardLocationLabel = (
  thread: ReviewThreadPayload,
  placement: Placement | undefined,
): string | null =>
  placement
    ? sideLineLabel(placement.side, placement.line, placedRangeStart(placement))
    : threadLocationLabel(thread);

/**
 * One review thread: root comment plus nested replies, resolve control, and
 * outdated marker. Resolved threads collapse to an expandable summary row.
 */
const ThreadCard = ({
  thread,
  inUnplacedBlock = false,
  deleted: deletedProp = false,
}: {
  thread: ReviewThreadPayload;
  inUnplacedBlock?: boolean;
  deleted?: boolean;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const cardRef = useRef<HTMLDivElement>(null);
  // Outside a table (the file's threads), each card is a block of its own:
  // a reply or an image landing in one card, while the reader reads a card
  // below it, is then a change of a block wholly above them.
  const keeper = useContext(PlaceKeeperContext);
  usePlaceBlock(cardRef, { kind: "block", enabled: useContext(PlaceItemsContext) });
  const replyTo = useUi((state) => state.replyTo);
  const deletedThreadId = useContext(DeletedThreadIdContext);
  const deleted = deletedProp || deletedThreadId === thread.id;
  const collapsed = useUi(
    (state) =>
      !(deleted && state.replyTo === thread.id) &&
      isThreadCollapsed(thread, state.commentsMode, state.collapsedThreads),
  );
  const replyDraft = useUi((state) => state.drafts[replyDraftKey(thread.id)]);
  const hasEditDraft = useUi((state) =>
    thread.comments.some(
      (comment) => comment.viewerCanUpdate && state.drafts[editDraftKey(comment.id)] !== undefined,
    ),
  );
  const session = useSession().data;
  const [root, ...replies] = thread.comments;
  // Every comment, editor, and reply box below renders suggestion blocks
  // against — and prefills them from — this thread's own anchored range.
  const anchor = useThreadAnchor(thread);
  const location = cardLocationLabel(thread, useContext(PlacementsContext).byId.get(thread.id));
  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const openReply = (): void => {
    if (panelId && useUi.getState().panels.active !== panelId) {
      setActivePanel(panelId);
    }
    useUi.setState({ replyTo: thread.id });
  };
  const quoteReply =
    !isLocalThread(thread) && !deleted
      ? (quotedBody: string): void => {
          if (useUi.getState().replyTo !== thread.id) {
            flushSync(openReply);
          }
          insertMarkdownQuote(replyTextareaRef.current, replyDraftKey(thread.id), quotedBody);
        }
      : undefined;
  const body = (
    <SuggestionAnchorProvider value={anchor}>
      {root && <ThreadComment comment={root} isReply={false} onQuoteReply={quoteReply} />}
      {replies.map((comment) => (
        <ThreadComment key={comment.id} comment={comment} isReply onQuoteReply={quoteReply} />
      ))}
      {thread.commentsTruncated && (
        <div className={threadTruncatedClass}>
          Some comments could not be loaded — see this thread on GitHub for the rest.
        </div>
      )}
      {replyTo === thread.id ? (
        <ReplyBox threadId={thread.id} textareaOutRef={replyTextareaRef} deleted={deleted} />
      ) : (
        <>
          {replyDraft && (
            <DraftCard
              draftKey={replyDraftKey(thread.id)}
              label="reply draft"
              badge="Draft reply"
              text={replyDraft}
              onResume={openReply}
              onDiscard={() => discardDraft(replyDraftKey(thread.id))}
            />
          )}
          <ThreadActions
            thread={thread}
            session={session}
            onOpenReply={openReply}
            onDone={() => void replyAndResolveThread(thread, "Done")}
            onResolve={() => void setThreadResolved(thread.id, true)}
            onUnresolve={() => void setThreadResolved(thread.id, false)}
            showOutdatedNavigation={!inUnplacedBlock}
          />
        </>
      )}
    </SuggestionAnchorProvider>
  );
  const badges = (
    <>
      {thread.isOutdated && (
        <Tooltip content="This comment refers to an earlier version of this line.">
          <Chip data-outdated-chip="">Outdated</Chip>
        </Tooltip>
      )}
      {location !== null && <Chip data-thread-location="">{location}</Chip>}
    </>
  );
  const toggle = (): void =>
    holdInView(cardRef.current, () => setThreadCollapsed(thread.id, !collapsed), keeper);
  const resolvedChip = thread.isResolved && <Chip data-resolved-chip="">Resolved</Chip>;
  if (collapsed) {
    const replyCount = replies.length;
    // Same element type and key as the expanded card, so the toggle keeps the
    // node `holdInView` measures.
    return (
      <div
        data-thread=""
        data-collapsed="true"
        data-resolved={thread.isResolved ? "true" : undefined}
        className={threadCardRecipe({ resolved: thread.isResolved })}
        data-thread-id={thread.id}
        ref={cardRef}
      >
        <button
          type="button"
          data-thread-summary=""
          className={threadSummaryClass}
          aria-expanded={false}
          onClick={toggle}
        >
          <span className={threadDisclosureClass} aria-hidden="true">
            {THREAD_EXPAND_ICON}
          </span>
          <span className={threadSummaryTextClass}>
            <strong>{root?.author ?? ""}</strong>: {commentSnippet(root?.body ?? "")}
          </span>
          {replyCount > 0 && (
            <span className={threadSummaryRepliesClass}>
              · {replyCount} {replyCount === 1 ? "reply" : "replies"}
            </span>
          )}
          <CommentSeverityBadge severity={root?.severity} />
          {(replyDraft || hasEditDraft) && (
            <Chip data-draft-chip="" tone="warning">
              {replyDraft ? "Draft reply" : "Draft edit"}
            </Chip>
          )}
          {thread.isOutdated && <Chip data-outdated-chip="">Outdated</Chip>}
          {location !== null && <Chip data-thread-location="">{location}</Chip>}
          {resolvedChip}
        </button>
      </div>
    );
  }
  return (
    <div
      data-thread=""
      data-resolved={thread.isResolved ? "true" : undefined}
      className={threadCardRecipe({ resolved: thread.isResolved })}
      data-thread-id={thread.id}
      ref={cardRef}
    >
      <div className={threadHeadClass}>
        <button
          type="button"
          data-thread-disclosure=""
          className={threadDisclosureClass}
          aria-label="Collapse thread"
          aria-expanded={true}
          onClick={toggle}
        >
          {THREAD_COLLAPSE_ICON}
        </button>
        {badges}
        {resolvedChip}
      </div>
      {body}
    </div>
  );
};

/**
 * Commits `change` synchronously and keeps `element`'s top edge where it was
 * on screen, so a collapse or expand leaves the clicked card under the pointer.
 * One read before, one after, one write: an explicit intent of its own, not a
 * correction session (see the collapsible-threads spec's scroll section).
 */
const holdInView = (
  element: HTMLElement | null,
  change: () => void,
  /** The pane's place keeper, through which the hold scrolls (it positions the reader itself). */
  keeper: PlaceKeeper,
): void => {
  // Outside a diff pane (an inbox excerpt) there is no pane to hold it in.
  if (!element || keeper === NO_PLACE_KEEPING) {
    change();
    return;
  }
  const before = element.getBoundingClientRect().top;
  flushSync(change);
  const moved = element.getBoundingClientRect().top - before;
  if (moved !== 0) keeper.scrollPaneBy(moved);
};

const ThreadsRow = ({
  threads,
  columns,
}: {
  threads: ReviewThreadPayload[];
  columns: number;
}): ReactNode =>
  threads.length === 0 ? null : (
    <PlaceRow className="comment-row">
      <td colSpan={columns}>
        {threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} />
        ))}
      </td>
    </PlaceRow>
  );

/**
 * Split view's comment row under one pair: each side's composer, note form and
 * threads (in that order, as unified view stacks its rows) in that side's half,
 * spanning the columns `splitColumnLayout` gives it. A thread's side is the one
 * it was PLACED on in this diff, which the caller's per-side lists already are;
 * GitHub's `thread.side` can differ (a RIGHT thread on a deleted row).
 *
 * Both sides share the one row. A half with nothing in it is left empty: plain
 * over a line, and with the placeholder cells' sunken fill over a side with no
 * line, as split move markers do. Every card is a direct child of its cell,
 * which the resize-handle elevation in diff.css depends on. The move lane keeps
 * its own cell between the halves (`lane`).
 */
const EMPTY_PLACED_DRAFTS: readonly PlacedLineDraft[] = Object.freeze([]);

export const SplitCommentRow = ({
  left,
  right,
  path = "",
  composer,
  noteForm,
  leftDrafts = EMPTY_PLACED_DRAFTS,
  rightDrafts = EMPTY_PLACED_DRAFTS,
  leftThreads,
  rightThreads,
  leftColumns,
  rightColumns,
  laneBoundary,
}: {
  left: unknown;
  right: unknown;
  path?: string;
  composer: ComposerTarget | null;
  noteForm: NoteFormTarget | null;
  leftDrafts?: readonly PlacedLineDraft[];
  rightDrafts?: readonly PlacedLineDraft[];
  leftThreads: ReviewThreadPayload[];
  rightThreads: ReviewThreadPayload[];
  /** Each side's span, without the move lane (`splitSpans`). */
  leftColumns: number;
  rightColumns: number;
  /** The lane boundary the row sits at, when the table has the move lane (`MoveLaneCell.tsx`):
   * its cell between the halves draws the arrows crossing there. */
  laneBoundary?: number;
}): ReactNode => {
  const openKey = composer ? composerDraftKey(composer) : null;
  const visibleLeftDrafts = openKey
    ? leftDrafts.filter((d) => d.draft.key !== openKey)
    : leftDrafts;
  const visibleRightDrafts = openKey
    ? rightDrafts.filter((d) => d.draft.key !== openKey)
    : rightDrafts;
  if (
    !composer &&
    !noteForm &&
    visibleLeftDrafts.length === 0 &&
    visibleRightDrafts.length === 0 &&
    leftThreads.length === 0 &&
    rightThreads.length === 0
  )
    return null;
  const half = (
    side: Side,
    line: unknown,
    drafts: readonly PlacedLineDraft[],
    threads: ReviewThreadPayload[],
    columns: number,
  ): ReactNode => {
    const composerHere = composer?.side === side ? composer : null;
    const noteFormHere = noteForm?.side === side ? noteForm : null;
    if (!composerHere && !noteFormHere && drafts.length === 0 && threads.length === 0) {
      return (
        <td
          colSpan={columns}
          data-comment-side={side}
          className={line ? "comment-half-empty" : "comment-half-empty comment-half-empty-bare"}
        />
      );
    }
    return (
      <td colSpan={columns} data-comment-side={side}>
        {composerHere && <Composer target={composerHere} />}
        {drafts.map((placed) => (
          <LineDraftBanner key={placed.draft.key} placed={placed} filePath={path} />
        ))}
        {noteFormHere && <NoteForm target={noteFormHere} />}
        {threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} />
        ))}
      </td>
    );
  };
  return (
    <PlaceRow className={`comment-row comment-row-split${composer || noteForm ? " composer" : ""}`}>
      {half("LEFT", left, visibleLeftDrafts, leftThreads, leftColumns)}
      {laneBoundary !== undefined && <MoveLaneAcross boundary={laneBoundary} />}
      {half("RIGHT", right, visibleRightDrafts, rightThreads, rightColumns)}
    </PlaceRow>
  );
};

const AnnotationRows = ({
  annotations,
  columns,
}: {
  annotations: readonly PlacedAnnotationItem[];
  columns: number;
}): ReactNode =>
  annotations.length === 0 ? null : (
    <PlaceRow className="comment-row annotation-row">
      <td colSpan={columns}>
        {annotations.map(({ annotation, provenance, sourceRev }) => (
          <AnnotationCard
            key={annotation.id}
            annotation={annotation}
            provenance={provenance}
            sourceRev={sourceRev}
          />
        ))}
      </td>
    </PlaceRow>
  );

/* -------------------------------------------------------------- composer */

/**
 * Keeps one composer's unsent text alive across the unmount of its textarea.
 *
 * The body is an uncontrolled textarea (that is what keeps typing cheap), so
 * anything that stops rendering the composer — a scope switch, a jump out of the
 * inbox, `j` to the next file, stashing the tab — silently discarded it. The text
 * is written to the store on BLUR (so an action that follows a click already has
 * it) and again on unmount, and handed back as `defaultValue`.
 *
 * The draft outlives a submit until GitHub CONFIRMS it: `submitting(body)`
 * saves the text being sent (so closing the composer, switching files or
 * even PRs mid-post loses nothing), and only `sent()` — the post went up —
 * drops it, so it does not reappear the next time that anchor is opened. A
 * refused or failed post needs no restoring; it simply never called `sent()`.
 * An explicit dismissal calls `discard()`. Every write goes to the composer's
 * OWN PR's tab (`saveDraftFor`), which may no longer be the active one.
 */
export interface UseComposerDraftOptions {
  /** Baseline body for edit composers: unchanged text saves nothing rather than creating a phantom draft. */
  readonly baseline?: string;
  /** Companion scope/blob anchor metadata saved alongside non-empty prose. */
  readonly meta?: DraftMeta;
  /** True for inline diff composers so saving a draft pins its reading place into `visits` for `g`. */
  readonly pinVisit?: boolean;
}

export const useComposerDraft = (
  key: string,
  textareaRef: { current: HTMLTextAreaElement | null },
  options?: UseComposerDraftOptions,
): {
  initial: string;
  onBlur: () => void;
  onSettled: (value: string, origin: AttachmentOrigin, swap: UploadSwap) => void;
  submitting: (body: string) => void;
  /**
   * Its post went up and the action cleared the draft it sent: a composer that stays open saves
   * what is typed next.
   */
  sent: () => void;
  cancel: () => void;
  discard: () => void;
} => {
  // Read once: this is the textarea's `defaultValue`, and re-reading it while
  // the user types would fight the uncontrolled input.
  const initialRef = useRef(useUi.getState().drafts[key] ?? "");
  const initialMetaRef = useRef(useUi.getState().draftMeta[key]);
  const mountedValueRef = useRef(
    initialRef.current || (options?.baseline !== undefined ? options.baseline : ""),
  );
  const prRef = useRef(useUi.getState().pr);
  const draftPlaceRef = useRef<Place | null>(null);
  const instanceRef = useRef<DraftInstanceHandlers | null>(null);
  const metaRef = useRef(options?.meta);
  metaRef.current = options?.meta;
  const baselineRef = useRef(options?.baseline);
  baselineRef.current = options?.baseline;
  const pinVisit = Boolean(options?.pinVisit);
  const done = useRef(false);
  const prTab = prRef.current ? prRef.current.locator : null;

  useLayoutEffect(() => {
    if (pinVisit && prRef.current) {
      draftPlaceRef.current = captureDraftPlace(key);
    }
  }, [key, pinVisit]);

  const storedText = (): string | undefined =>
    prRef.current ? draftOf(prRef.current, key) : useUi.getState().drafts[key];

  const normalizeValue = (raw: string): string => {
    if (raw.trim().length === 0) return "";
    if (baselineRef.current !== undefined && raw === baselineRef.current) return "";
    return raw;
  };

  const saveText = (text: string): void => {
    const normalized = normalizeValue(text);
    const meta = normalized ? metaRef.current : undefined;
    if (prRef.current) saveDraftFor(prRef.current, key, normalized, meta);
    else saveDraft(key, normalized, meta);
    if (normalized !== "") {
      syncSiblingDraftDom(key, normalized, prTab, instanceRef.current);
      if (pinVisit) {
        pinVisitedPlace(prRef.current, draftPlaceRef.current ?? captureDraftPlace(key));
      }
    }
  };

  const save = (): void => {
    // No textarea to read (already detached) says nothing about the text:
    // leave the saved draft as it is rather than overwrite it with "".
    const textarea = textareaRef.current;
    if (done.current || !textarea) return;
    const activePr = useUi.getState().pr;
    if (pinVisit && prRef.current && activePr && activePr.locator === prTab) {
      const livePlace = captureDraftPlace(key);
      if (!draftPlaceRef.current || (livePlace && sameDocument(draftPlaceRef.current, livePlace))) {
        draftPlaceRef.current = livePlace;
      }
    }
    saveText(textarea.value);
  };

  const saveRef = useRef(save);
  saveRef.current = save;

  // In the layout phase: rows that change around a composer mount another in its place, and that one
  // must find here what was typed in this.
  useLayoutEffect(() => {
    const handlers: DraftInstanceHandlers = {
      isFocused: () =>
        typeof document !== "undefined" &&
        textareaRef.current !== null &&
        document.activeElement === textareaRef.current,
      focus: (within) => {
        const textarea = textareaRef.current;
        return textarea?.closest(within) ? focusEditor(textarea) : false;
      },
      shouldFlush: () => {
        if (done.current) return false;
        const textarea = textareaRef.current;
        if (!textarea) return false;
        return (
          (typeof document !== "undefined" && document.activeElement === textarea) ||
          textarea.value !== mountedValueRef.current
        );
      },
      flush: () => saveRef.current(),
      clearDom: (sent?: string) => {
        const textarea = textareaRef.current;
        // Written over since it was sent: what it holds now is another draft, kept.
        if (
          sent !== undefined &&
          textarea &&
          textarea.value.trim() !== "" &&
          textarea.value.trim() !== sent.trim()
        ) {
          return;
        }
        done.current = true;
        if (textarea) {
          textarea.value = "";
          mountedValueRef.current = "";
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
      restoreDom: (text: string) => {
        done.current = false;
        const textarea = textareaRef.current;
        if (textarea) {
          textarea.value = text;
          mountedValueRef.current = text;
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
          uploadsMoved();
        }
      },
      swapUpload: (swap: UploadSwap) => {
        // What a cancel goes back to as well: nothing would replace it there any more.
        for (const ref of [initialRef, mountedValueRef]) {
          ref.current =
            replacePlaceholder(ref.current, swap.placeholder, swap.replacement)?.value ??
            ref.current;
        }
        if (textareaRef.current) swapInTextarea(textareaRef.current, swap);
      },
    };
    instanceRef.current = handlers;
    const unregister = registerDraftInstance(prTab, key, handlers);
    return () => {
      instanceRef.current = null;
      unregister();
      const textarea = textareaRef.current;
      // Only write on unmount if not marked done by a sibling surface and if
      // either no draft is currently saved or our value actually changed.
      if (
        !done.current &&
        textarea &&
        (textarea.value !== mountedValueRef.current || useUi.getState().drafts[key] === undefined)
      ) {
        saveRef.current();
      }
    };
  }, [prTab, key]);

  // `initialRef` was read as this rendered, before the box it replaces was saved. The textarea is
  // here a render later (`useMentionAutocomplete` keeps it in state), so this waits for it.
  const attachedRef = useRef(false);
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (attachedRef.current || !textarea) return;
    attachedRef.current = true;
    const saved = storedText() ?? "";
    if (saved === initialRef.current || textarea.value !== mountedValueRef.current) return;
    // What a cancel goes back to as well. Cleared in that box, it is clear in this one.
    initialRef.current = saved;
    instanceRef.current?.restoreDom(saved || (baselineRef.current ?? ""));
  });

  const finish = (): void => {
    done.current = true;
    // Mark all mounted sibling surfaces for `(prTab, key)` done BEFORE deleting
    // `state.drafts[key]`, so unmounting a sibling surface never resurrects it.
    clearMountedDraftDom(key, prRef.current ? prRef.current.locator : null);
    saveText("");
    if (textareaRef.current) {
      textareaRef.current.value = "";
      mountedValueRef.current = "";
      done.current = false;
    }
  };

  const cancel = (): void => {
    if (initialRef.current !== "") {
      done.current = true;
      restoreMountedDraftDom(key, initialRef.current, prTab);
      done.current = true;
      const revertMeta = initialMetaRef.current ?? metaRef.current;
      if (prRef.current) saveDraftFor(prRef.current, key, initialRef.current, revertMeta);
      else saveDraft(key, initialRef.current, revertMeta);
      return;
    }
    finish();
  };

  return {
    initial: initialRef.current,
    onBlur: () => {
      done.current = false;
      save();
    },
    onSettled: (value, _origin, swap) => {
      if (textareaRef.current?.isConnected) {
        if (done.current) return;
        saveText(value);
      } else {
        // This box is gone, its text saved with the placeholder: the draft may say more by now.
        const next = replacePlaceholder(storedText() ?? "", swap.placeholder, swap.replacement);
        if (next) {
          const text = normalizeValue(next.value);
          if (prRef.current) saveDraftFor(prRef.current, key, text);
          else saveDraft(key, text);
        }
      }
      swapMountedUploads(prTab, key, swap);
    },
    submitting: (body: string) => {
      done.current = false;
      textareaRef.current?.blur();
      saveText(body);
    },
    sent: () => {
      done.current = false;
    },
    cancel,
    discard: finish,
  };
};

/**
 * Whether a comment's editor is open, starting open when an edit draft exists:
 * an editor that unmounted mid-edit (its thread collapsed, its row scrolled out
 * of a virtualized diff) comes back as it was left, and one seeded while the
 * comment shows opens. `CommentEditor` keeps the draft itself.
 */
export const useEditing = (commentId: string): [boolean, (editing: boolean) => void] => {
  const key = editDraftKey(commentId);
  const [editing, setEditing] = useState(() => Boolean(useUi.getState().drafts[key]));
  useEffect(
    () =>
      useUi.subscribe((state, prev) => {
        if (prev.drafts[key] !== undefined && state.drafts[key] === undefined) {
          setEditing(false);
        } else if (prev.drafts[key] === undefined && state.drafts[key] !== undefined) {
          // Seeded from elsewhere (a refused edit opened on its queued comment).
          setEditing(true);
        }
      }),
    [key],
  );
  return [editing, setEditing];
};

const DraftPlacementsContext = createContext<DraftPlacements>(NO_DRAFT_PLACEMENTS);

/**
 * The draft a composer opened on a row writes to: the one placed on that row, whatever line it
 * was typed at. When the row's own key holds a draft of another revision's text, one that isn't
 * placed here (or not known to be), a new key, so neither overwrites the other.
 */
const draftKeyOnRow = (
  target: Pick<ComposerTarget, "path" | "side" | "line" | "startLine" | "startSide">,
  placements: DraftPlacements | undefined,
  drafts: Readonly<Record<string, string>>,
): { draftKey?: string } => {
  const own = composerDraftKey(target);
  const here = placements?.groups.get(`${target.side}:${target.line}`) ?? EMPTY_PLACED_DRAFTS;
  if (here.some((item) => item.draft.key === own)) return {};
  const startSide = target.startSide === target.side ? undefined : target.startSide;
  const placed = here.find(
    (item) => (item.startLine ?? undefined) === target.startLine && item.startSide === startSide,
  );
  if (placed) return { draftKey: placed.draft.key };
  const free = freeLineDraftKey(own, drafts);
  return free === own ? {} : { draftKey: free };
};

const DraftCard = ({
  draftKey,
  label,
  badge = "Draft",
  location,
  text,
  onResume,
  onDiscard,
}: {
  draftKey: string;
  label: string;
  badge?: string;
  location?: string;
  text: string;
  onResume: () => void;
  onDiscard: () => void;
}): ReactNode => {
  const snippet = commentSnippet(text);
  return (
    <div
      data-comment-card=""
      data-draft="true"
      data-draft-banner=""
      className={commentCardRecipe({ draft: true, banner: true })}
      data-draft-key={draftKey}
    >
      <button
        type="button"
        data-draft-banner-main=""
        className={draftBannerMainClass}
        onClick={onResume}
        aria-label={`Continue ${label}: ${snippet}`}
      >
        <PenLine size={12} className={draftBannerIconClass} aria-hidden="true" />
        <Chip data-draft-chip="" tone="warning">
          {badge}
        </Chip>
        {location && <Chip data-thread-location="">{location}</Chip>}
        <span className={draftBannerTextClass}>{snippet}</span>
      </button>
      <Tooltip content="Copy markdown">
        <IconButton
          variant="ghost"
          size="sm"
          icon={<Copy size={13} aria-hidden="true" />}
          aria-label={`Copy ${label}`}
          onClick={() => copyCommentMarkdown(text)}
        />
      </Tooltip>
      <Tooltip content="Discard draft">
        <button
          type="button"
          className={cx(
            button({ variant: "ghost", size: "sm", icon: true }),
            draftBannerDiscardClass,
          )}
          aria-label={`Discard ${label}`}
          onClick={onDiscard}
        >
          <Trash2 size={13} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
};

const LineDraftBanner = ({
  placed,
  filePath,
}: {
  placed: PlacedLineDraft;
  filePath: string;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const location = sideLineLabel(placed.side, placed.line, placed.startLine, placed.startSide);
  return (
    <DraftCard
      draftKey={placed.draft.key}
      label={`draft on ${location}`}
      location={location}
      text={placed.draft.text}
      onResume={() => resumeLineDraft(placed, filePath, panelId)}
      onDiscard={() => discardDraft(placed.draft.key)}
    />
  );
};

const LineDraftRows = ({
  drafts,
  filePath,
  openKey,
  columns,
}: {
  drafts: readonly PlacedLineDraft[];
  filePath: string;
  openKey: string | null;
  columns: number;
}): ReactNode => {
  const visible = openKey ? drafts.filter((d) => d.draft.key !== openKey) : drafts;
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((placed) => (
        <PlaceRow key={placed.draft.key} className="comment-row">
          <td colSpan={columns}>
            <LineDraftBanner placed={placed} filePath={filePath} />
          </td>
        </PlaceRow>
      ))}
    </>
  );
};

/** The line composer's full-width row (unified view; split view uses `SplitCommentRow`). */
const ComposerRow = ({
  target,
  columns,
}: {
  target: ComposerTarget;
  columns: number;
}): ReactNode => (
  <PlaceRow className="comment-row composer">
    <td colSpan={columns}>
      <Composer target={target} />
    </td>
  </PlaceRow>
);

interface ComposerProps {
  target: ComposerTarget;
  scopeOverride?: string;
  oldPathOverride?: string | null;
  headerLabel?: string;
  onJump?: () => void;
  onDone?: () => void;
  pinVisit?: boolean;
}

/**
 * The line composer's card, for a comment row's cell. Another draft opened in its place gets an
 * editor of its own: two can end on one row, and the text lives in the textarea.
 */
export const Composer = (props: ComposerProps): ReactNode => (
  <LineComposer key={composerDraftKey(props.target)} {...props} />
);

const LineComposer = ({
  target,
  scopeOverride,
  oldPathOverride,
  headerLabel,
  onJump,
  onDone,
  pinVisit = true,
}: ComposerProps): ReactNode => {
  const mention = useMentionAutocomplete();
  const hasPendingReview = useReview().data?.pending != null;
  // Single-flight through the shared registry instead of a per-composer
  // `submittingRef`: the key is the ACTIVE panel's file (what `addComment`
  // posts) plus this anchor, so the guard survives a re-mount of this row and
  // covers every path into the same anchor — the ⌘↵ handler below needs no
  // keyboard-specific code. The key spans BOTH modes on purpose (see
  // `addComment`): one draft, one comment, whichever button was clicked.
  const pr = useUi((state) => state.pr);
  const path = target.path;
  const anchorKey = pr ? commentKey(pr, path ?? "", target.side, target.line) : null;
  const posting = useInflight(anchorKey);
  /** WHICH button is sending — purely for the label, like the review bar's `submitting`. */
  const [mode, setMode] = useState<CommentMode | "ask" | null>(null);
  // A draft shown elsewhere has no diff to lead back to, and a commit's own tab no pull request.
  const isInCommit = useContext(DiffSurfaceContext).kind === "commit";
  const asksAi = useAiReady() && onDone === undefined && !isInCommit;
  // The diff this composer sits in: its rows are numbered in the SCOPE's
  // blobs, and the comment posts at the PR head's line — or, for content head
  // no longer has, at an earlier PR commit that has it (`resolveCommentAnchor`).
  // Resolved once, up front, so the buttons show what will actually happen:
  // `commentRefusal` (the shared `commentModes` rules) withholds a button with
  // its reason instead of letting it fail on click.
  const diffFile = useContext(DiffFileContext);
  const activeScope = useUi((state) => state.scope);
  const sliceScope = useContext(SliceScopeContext);
  const scope = scopeOverride ?? sliceScope ?? activeScope;
  // The rows' revs, recorded on the target when it first renders here: the
  // draft's line stays numbered in these rows' blobs even if a push refetches
  // them while it is open (see `ComposerTarget.revs`).
  const rowRevs = useContext(RowRevsContext);
  const shownOldPath =
    oldPathOverride !== undefined ? oldPathOverride : (diffFile?.oldPath ?? path);
  const anchored = useMemo(
    () =>
      target.revs !== undefined || rowRevs === null
        ? target
        : { ...target, revs: { ...rowRevs, leftPath: shownOldPath } },
    [target, rowRevs, shownOldPath],
  );
  useEffect(() => {
    if (anchored === target) return;
    useUi.setState((state) => (state.composer === target ? { composer: anchored } : {}));
  }, [target, anchored]);
  const effectiveOldPath =
    anchored.revs?.leftPath === undefined ? shownOldPath : anchored.revs.leftPath;
  const anchorFile = useMemo(
    () => diffFile ?? { path, oldPath: effectiveOldPath, displayPath: path },
    [diffFile, path, effectiveOldPath],
  );
  const commentAnchor = useCommentAnchor(pr, scope, anchorFile, anchored);
  // "Start a review" joins a pending review: where the provider has none, a comment posts
  // single, and ⌘↵ (with the note saying why it can't) is about that single comment.
  const reviewOffered = useCapability("batchedReview");
  const reviewRefusal = commentRefusal(commentAnchor, "review", hasPendingReview);
  const singleRefusal = commentRefusal(commentAnchor, "single", hasPendingReview);
  const submitMode: CommentMode = reviewOffered ? "review" : "single";
  const submitRefusal = reviewOffered ? reviewRefusal : singleRefusal;
  /** Why the last submit didn't post — shown where the text is, until the next try. */
  const [failure, setFailure] = useState<string | null>(null);
  const draftKey = composerDraftKey(target);
  // A saved draft's metadata says where its KEY's line is numbered, which need not be this row
  // (a draft placed here from another revision): the text is saved, the metadata kept. The post
  // still goes to this box's own target.
  const savedMeta = useMemo(() => useUi.getState().draftMeta[draftKey], [draftKey]);
  const rowMeta = useMemo(
    (): DraftMeta => ({
      scope,
      oldPath: effectiveOldPath,
      ...(anchored.rightStartLine !== undefined ? { rightStartLine: anchored.rightStartLine } : {}),
      ...(anchored.leftEndLine !== undefined ? { leftEndLine: anchored.leftEndLine } : {}),
      ...(anchored.revs !== undefined ? { revs: anchored.revs } : {}),
    }),
    [scope, effectiveOldPath, anchored.rightStartLine, anchored.leftEndLine, anchored.revs],
  );
  const draft = useComposerDraft(draftKey, mention.textareaRef, {
    meta: savedMeta ?? rowMeta,
    pinVisit,
  });
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  // An in-flight image upload blocks submission too: the body still holds the
  // upload's `![Uploading …]()` placeholder until it settles.
  const busy = posting || attach.uploading;
  /** A comment button's name, without `lead` where the row has to hold the AI buttons as well. */
  const commentName = (lead: string, rest: string): ReactNode =>
    asksAi ? (
      <span>
        <span className={longNameClass}>{lead}</span> <span className={shortNameClass}>{rest}</span>
      </span>
    ) : (
      `${lead} ${rest}`
    );
  /** What is typed goes to AI, now or once the tab's question is sent; never to GitHub. */
  const toAi = async (
    label: "ask" | null,
    send: (typed: string) => string | null | Promise<string | null>,
  ): Promise<void> => {
    if (!writable || (anchorKey !== null && isInflight(anchorKey))) return;
    const typed = mention.textareaRef.current?.value.trim() ?? "";
    setMode(label);
    setFailure(null);
    draft.submitting(typed);
    try {
      setFailure(await send(typed));
    } finally {
      setMode(null);
    }
  };
  // A tab still opening keeps the draft editable, locally, and sends nothing until it is described.
  const writable = useUi(selectDescribedPr) !== null;
  const finishClose = onDone ?? closeComposer;
  const save = async (chosen: CommentMode): Promise<void> => {
    // First: a tab still opening sends nothing and leaves the draft exactly as it is.
    if (!writable) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      finishClose();
      return;
    }
    // A duplicate click landing before React has re-rendered the disabled
    // buttons is dropped by the registry — but it must not repaint the pending
    // label onto the OTHER mode's button on its way out.
    if (anchorKey !== null && isInflight(anchorKey)) return;
    setMode(chosen);
    setFailure(null);
    try {
      draft.submitting(body);
      const outcome = await addCommentAt(anchorFile, anchored, body, chosen, scope);
      // The action closes the composer it was written in when its own draft was still here.
      if (!outcome.posted) setFailure(`${outcome.reason} Your comment is still here as a draft.`);
      else if (outcome.closes) onDone?.();
    } finally {
      setMode(null);
    }
  };
  const location = composerLocationLabel(target, commentAnchor);
  // The composer's own target range — for a multi-line selection that's every
  // line in it, which is exactly what a suggestion has to replace. A range the
  // loaded diff covers only PARTIALLY (a gutter selection may span two hunks;
  // see `RangeText`) offers no suggestion at all: prefilling the handful of
  // lines purr happens to hold would propose replacing the whole range with
  // them, i.e. deleting everything in the gap. Refused, and said so — an
  // absent button with no explanation is its own kind of bug.
  const file = useContext(DiffFileContext);
  const anchor = useMemo(
    () => resolveComposerRangeAnchor(file, target, rowRevs),
    [file, target, rowRevs],
  );
  const rangeGap =
    file !== null &&
    !isCrossSideTarget(target) &&
    anchor === null &&
    target.startLine !== undefined;
  const hasSavedDraft = draft.initial !== "" || failure !== null;
  const copyLiveDraft = (): void => {
    const raw = mention.textareaRef.current?.value ?? draft.initial;
    if (raw.trim()) copyCommentMarkdown(raw);
  };
  const cancelComposer = (): void => {
    if (failure === null) draft.cancel();
    finishClose();
  };
  return (
    <div
      data-comment-card=""
      data-draft="true"
      className={commentCardRecipe({ draft: true })}
      data-pin=""
    >
      <header className={commentCardHeaderClass}>
        <Text as="span" size="small" tone="muted" mono={Boolean(headerLabel)}>
          {headerLabel ?? `New comment on ${location}`}
        </Text>
        <HStack as="span" gap="2" justify="end">
          {onJump && (
            <Tooltip content="Open in diff">
              <IconButton
                variant="ghost"
                size="sm"
                icon={<CornerUpRight size={13} aria-hidden="true" />}
                aria-label="Open in diff"
                onClick={onJump}
              />
            </Tooltip>
          )}
          <Tooltip content="Copy markdown">
            <IconButton
              variant="ghost"
              size="sm"
              icon={<Copy size={13} aria-hidden="true" />}
              aria-label="Copy draft"
              onClick={copyLiveDraft}
            />
          </Tooltip>
          {hasSavedDraft && (
            <Tooltip content="Delete draft">
              <button
                type="button"
                className={cx(
                  button({ variant: "ghost", size: "sm", icon: true }),
                  draftBannerDiscardClass,
                )}
                aria-label="Delete draft"
                disabled={busy}
                onClick={() => {
                  discardDraft(draftKey);
                  onDone?.();
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </HStack>
      </header>
      <SuggestionAnchorProvider value={anchor}>
        <MarkdownEditor
          placeholder={asksAi ? "Leave a comment, or ask AI about this…" : "Leave a comment…"}
          autoFocus={!pinVisit || takesFocusOnMount(draftKey, true)}
          readOnly={busy}
          defaultValue={draft.initial}
          onBlur={draft.onBlur}
          mentionRef={mention.ref}
          after={mention.popup}
          {...attach.handlers}
          attachFiles={attach.attachFiles}
          onSubmit={() => {
            if (!busy && submitRefusal === null) void save(submitMode);
          }}
          onCancel={() => {
            if (!busy) cancelComposer();
          }}
        />
      </SuggestionAnchorProvider>
      {rangeGap && (
        <div className={composerNoteClass}>
          This range isn't shown as one continuous block here, so purr can't offer a suggestion for
          it — a suggestion replaces every line of the range, including the ones off screen.
        </div>
      )}
      {submitRefusal !== null && <div className={composerNoteClass}>{submitRefusal}</div>}
      {failure !== null && (
        <div className={composerErrorClass} role="alert">
          {failure}
        </div>
      )}
      <HStack
        gap="4"
        justify="end"
        className={cx(wrapRowClass, cardBtnRowClass, asksAi && askingButtonsClass)}
      >
        {asksAi && (
          <HStack gap="2" className={askButtonsClass}>
            <Button
              onClick={() => void toAi("ask", (typed) => askFromComposer(anchored, typed, scope))}
              disabled={busy || !writable}
              aria-busy={mode === "ask" || undefined}
            >
              <ButtonProgress busy={mode === "ask"} idleLabel="Ask AI" busyLabel="Asking…" />
            </Button>
            <Tooltip content="Add these lines to a question in the Ask AI tab">
              <Button
                variant="ghost"
                onClick={() => void toAi(null, (typed) => addFromComposer(anchored, typed, scope))}
                disabled={busy || !writable}
              >
                <ListPlus size={16} className={narrowIconClass} aria-hidden="true" />
                <span className={longNameClass}>Add to question</span>
              </Button>
            </Tooltip>
          </HStack>
        )}
        {asksAi && (
          <span className={composerActingClass}>
            <ActingAs pr={pr} />
          </span>
        )}
        <HStack gap="4" justify="end" className={githubButtonsClass}>
          {!asksAi && <ActingAs pr={pr} />}
          <Button onClick={cancelComposer} disabled={busy}>
            <X size={16} className={cancelIconClass} aria-hidden="true" />
            <span className={cancelNameClass}>Cancel</span>
          </Button>
          <Tooltip content={singleRefusal} suppressed={singleRefusal === null}>
            <Button
              variant={reviewOffered ? "default" : "primary"}
              onClick={() => void save("single")}
              disabled={busy || singleRefusal !== null || !writable}
              aria-busy={busy || undefined}
            >
              <ButtonProgress
                busy={mode === "single"}
                idleLabel={commentName("Add single", "comment")}
                busyLabel="Posting…"
              />
            </Button>
          </Tooltip>
          {reviewOffered && (
            <Tooltip content={shortcutText("editor.submit")}>
              <Button
                variant="primary"
                onClick={() => void save("review")}
                disabled={busy || reviewRefusal !== null || !writable}
                aria-busy={busy || undefined}
              >
                <ButtonProgress
                  busy={mode === "review"}
                  idleLabel={
                    hasPendingReview ? commentName("Add", "review comment") : "Start a review"
                  }
                  busyLabel="Posting…"
                />
              </Button>
            </Tooltip>
          )}
        </HStack>
      </HStack>
    </div>
  );
};

/* ---------------------------------------------------------- file comments */

/**
 * The whole-file comment composer — no line, no range, just the file. Mirrors
 * `ComposerRow`'s single/review mode choice and markdown editing/attachments
 * exactly (`MarkdownEditor` + `useAttachmentPaste`, two submit buttons), so a
 * file-level comment is a first-class citizen of the same composer UX, not a
 * stripped-down cousin — including its single-flight treatment: the guard is
 * `fileCommentKey(pr, path)` in the shared registry (`lib/inflight.ts`), which
 * replaced both this composer's own `submittingRef` and `addFileComment`'s
 * private per-path set. One draft, one comment: the key spans both submit modes
 * (see `addComment`), and it carries the PR ref, since a path is only unique
 * within one PR — two tabs on different PRs can comment on the same file at once.
 */
export const FileComposer = ({
  draftKey: savedKey,
  ...props
}: Omit<FileComposerProps, "draftKey"> & { draftKey?: string }): ReactNode => {
  const draftKey = savedKey ?? fileDraftKey(props.path);
  // One editor per draft, as for `Composer`.
  return <WholeFileComposer key={draftKey} draftKey={draftKey} {...props} />;
};

interface FileComposerProps {
  path: string;
  draftKey: string;
  scopeOverride?: string;
  headerLabel?: string;
  onJump?: () => void;
  onDone?: () => void;
  pinVisit?: boolean;
}

const WholeFileComposer = ({
  path,
  draftKey,
  scopeOverride,
  headerLabel,
  onJump,
  onDone,
  pinVisit = true,
}: FileComposerProps): ReactNode => {
  // One of the file's threads block's items (see `ThreadCard`).
  const composerRef = useRef<HTMLDivElement>(null);
  usePlaceBlock(composerRef, { kind: "block" });
  const mention = useMentionAutocomplete();
  const hasPendingReview = useReview().data?.pending != null;
  const pr = useUi((state) => state.pr);
  const activeScope = useUi((state) => state.scope);
  const scope = scopeOverride ?? activeScope;
  const composerKey = pr ? fileCommentKey(pr, path) : null;
  const posting = useInflight(composerKey);
  /** WHICH button is posting — for the label only, exactly like `ComposerRow`. */
  const [mode, setMode] = useState<CommentMode | null>(null);
  const draft = useComposerDraft(draftKey, mention.textareaRef, {
    meta: { scope },
    pinVisit,
  });
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  // An in-flight upload blocks submission: the body still holds its placeholder.
  const busy = posting || attach.uploading;
  // A tab still opening keeps the draft editable, locally, and sends nothing until it is described.
  const writable = useUi(selectDescribedPr) !== null;
  // A whole-file comment is always at head, on no range: only the
  // pending-review rule can refuse it.
  const singleRefusal = commentModes({
    atCommit: false,
    range: false,
    pendingReview: hasPendingReview,
  }).single;
  // As in `Composer`: where the provider has no pending review, ⌘↵ posts a single comment.
  const reviewOffered = useCapability("batchedReview");
  /** Why the last submit didn't post — see `ComposerRow`. */
  const [failure, setFailure] = useState<string | null>(null);
  const finishClose = onDone ?? (() => closeFileComposer(path));
  const save = async (chosen: CommentMode): Promise<void> => {
    // First: a tab still opening sends nothing and leaves the draft exactly as it is.
    if (!writable) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      finishClose();
      return;
    }
    // The registry drops a duplicate click that lands before React re-renders
    // the disabled buttons; it must not repaint the label onto the other mode.
    if (composerKey !== null && isInflight(composerKey)) return;
    setMode(chosen);
    setFailure(null);
    try {
      draft.submitting(body);
      const outcome = await addFileComment(path, body, chosen, draftKey, scope);
      // The action closes the composer it was written in when its own draft was still here.
      if (!outcome.posted) setFailure(outcome.reason);
      else if (outcome.closes) onDone?.();
    } finally {
      setMode(null);
    }
  };
  const hasSavedDraft = draft.initial !== "" || failure !== null;
  const copyLiveDraft = (): void => {
    const raw = mention.textareaRef.current?.value ?? draft.initial;
    if (raw.trim()) copyCommentMarkdown(raw);
  };
  const cancelFileComposer = (): void => {
    if (failure === null) draft.cancel();
    finishClose();
  };
  return (
    <div
      data-comment-card=""
      data-draft="true"
      data-file-comment-composer=""
      className={commentCardRecipe({ draft: true })}
      data-pin=""
      ref={composerRef}
    >
      <header className={commentCardHeaderClass}>
        <Text as="span" size="small" tone="muted" mono={Boolean(headerLabel)}>
          {headerLabel ?? "New comment on this file"}
        </Text>
        <HStack as="span" gap="2" justify="end">
          {onJump && (
            <Tooltip content="Open in diff">
              <IconButton
                variant="ghost"
                size="sm"
                icon={<CornerUpRight size={13} aria-hidden="true" />}
                aria-label="Open in diff"
                onClick={onJump}
              />
            </Tooltip>
          )}
          <Tooltip content="Copy markdown">
            <IconButton
              variant="ghost"
              size="sm"
              icon={<Copy size={13} aria-hidden="true" />}
              aria-label="Copy draft"
              onClick={copyLiveDraft}
            />
          </Tooltip>
          {hasSavedDraft && (
            <Tooltip content="Delete draft">
              <button
                type="button"
                className={cx(
                  button({ variant: "ghost", size: "sm", icon: true }),
                  draftBannerDiscardClass,
                )}
                aria-label="Delete draft"
                disabled={busy}
                onClick={() => {
                  discardDraft(draftKey);
                  onDone?.();
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </HStack>
      </header>
      <MarkdownEditor
        placeholder="Leave a comment on the whole file…"
        autoFocus={!pinVisit || takesFocusOnMount(draftKey, true)}
        readOnly={busy}
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        onSubmit={() => {
          if (busy) return;
          if (reviewOffered) void save("review");
          else if (singleRefusal === null) void save("single");
        }}
        onCancel={() => {
          if (!busy) cancelFileComposer();
        }}
      />
      {failure !== null && (
        <div className={composerErrorClass} role="alert">
          {failure} Your comment is still here as a draft.
        </div>
      )}
      <HStack gap="4" justify="end" className={cx(wrapRowClass, cardBtnRowClass)}>
        <ActingAs pr={pr} />
        <Button onClick={cancelFileComposer} disabled={busy}>
          Cancel
        </Button>
        <Tooltip content={singleRefusal} suppressed={singleRefusal === null}>
          <Button
            variant={reviewOffered ? "default" : "primary"}
            onClick={() => void save("single")}
            disabled={busy || singleRefusal !== null || !writable}
            aria-busy={busy || undefined}
          >
            <ButtonProgress
              busy={mode === "single"}
              idleLabel="Add single comment"
              busyLabel="Posting…"
            />
          </Button>
        </Tooltip>
        {reviewOffered && (
          <Tooltip content={shortcutText("editor.submit")}>
            <Button
              variant="primary"
              onClick={() => void save("review")}
              disabled={busy || !writable}
              aria-busy={busy || undefined}
            >
              <ButtonProgress
                busy={mode === "review"}
                idleLabel={hasPendingReview ? "Add review comment" : "Start a review"}
                busyLabel="Posting…"
              />
            </Button>
          </Tooltip>
        )}
      </HStack>
    </div>
  );
};

/**
 * The whole-file threads block: every FILE-level thread on `path`, plus the
 * open composer, if any — rendered ABOVE the first hunk (GitHub anchors
 * file-level comments at the file header, not inline with any line). Shared
 * by the single-file pane and every folder-view section via `FileDiffBody`.
 * Renders nothing when there's neither a thread nor an open composer, so an
 * untouched file's diff looks exactly as it did before this feature.
 */
export const FileThreadsBlock = ({ path }: { path: string }): ReactNode => {
  const review = useReview().data;
  const session = useConsumerSession();
  const scope = useUi((state) => state.scope);
  const replyTo = useUi((state) => state.replyTo);
  // Same scope-aware path match as `useThreadPlacements`: a file-level thread
  // on a later-renamed file belongs to the old-named section of an earlier scope.
  const liveThreads = useMemo(
    () =>
      (review?.threads ?? []).filter(
        (thread) =>
          thread.subjectType === "FILE" &&
          (session ? pathAtScope(session, scope, thread.path) : thread.path) === path,
      ),
    [review, path, session, scope],
  );
  const { threads, deletedThreadId } = useThreadsWithActiveReply(liveThreads, replyTo);
  const panelId = useContext(PanelIdContext);
  const composerOpen = useUi((state) => state.fileComposerPath === path);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const matchedFileDraft = useMemo(
    () => fileDraftForScopePath(drafts, draftMeta, session ?? undefined, scope, path),
    [drafts, draftMeta, session, scope, path],
  );
  if (threads.length === 0 && !composerOpen && !matchedFileDraft) return null;
  return (
    <div data-file-threads-block="" className={fileThreadsBlockClass}>
      <PlaceItemsContext.Provider value={true}>
        {threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} deleted={thread.id === deletedThreadId} />
        ))}
      </PlaceItemsContext.Provider>
      {composerOpen ? (
        <FileComposer path={path} draftKey={matchedFileDraft?.key} />
      ) : (
        matchedFileDraft && (
          <DraftCard
            draftKey={matchedFileDraft.key}
            label={`file draft on ${path}`}
            location="File"
            text={matchedFileDraft.text}
            onResume={() => openFileComposer(path, panelId)}
            onDiscard={() => discardDraft(matchedFileDraft.key)}
          />
        )
      )}
    </div>
  );
};

/**
 * Where each of `file`'s LINE threads sits in THIS diff — the rendered
 * `DiffFile` of `scope` — per lib/threadPlacement.ts: exact when the
 * scope's side is the thread's own blob, via the server's blob-to-blob line
 * map otherwise, and in `unplaced` when its line is simply not a row here.
 * Shared by the diff panes (every view, every scope) and the inbox's excerpt
 * (`scope: "head"`), so the two can never disagree about a thread's row.
 */
export type PlacementFile = Pick<DiffFile, "path" | "oldPath" | "displayPath"> &
  Partial<Pick<DiffFile, "hunks" | "binary" | "oldBlob" | "newBlob">> & {
    present?: ReadonlySet<string>;
  };

/** Lines to add to a diff, for a comment or for an opener. */
type RegionRequest = BlobLinesRequest & { opener?: OpenerPiece };

const NO_REGIONS: RegionRequest[] = [];

const useSettledBlobLines = (
  lineRequests: readonly RegionRequest[],
  rightBlob: { rev: string; path: string } | null,
): {
  linesFor: ReturnType<typeof useBlobLines>;
  filled: readonly FilledRegion[];
} => {
  const linesFor = useBlobLines(lineRequests);
  const loaded = useMemo(
    () =>
      lineRequests.flatMap((request) => {
        const state = linesFor(request);
        return state.status === "loaded"
          ? [
              {
                from: state.payload.from,
                lines: state.payload.lines,
                ...(request.opener ? { opener: request.opener } : {}),
              },
            ]
          : [];
      }),
    [lineRequests, linesFor],
  );
  // Spliced rows are a change to the file's code-row model, which the reader
  // place holds (`RowModelHold`). Rows that land mid-gesture (a scroll, a
  // drag) wait until it ends: nothing is committed under a moving reader, and
  // the session that holds their place opens once the reader has stopped. A
  // splice from another blob (a new scope) is not held back.
  const source = rightBlob ? `${rightBlob.rev}:${rightBlob.path}` : "";
  const loadedKey = `${source}|${loaded.map((region) => `${region.from}+${region.lines.length}`).join(",")}`;
  const [settled, setSettled] = useState({ key: loadedKey, source, filled: loaded });
  useEffect(() => {
    if (settled.key === loadedKey) return undefined;
    const adopt = (): void => setSettled({ key: loadedKey, source, filled: loaded });
    if (!isGestureActive()) {
      adopt();
      return undefined;
    }
    return onGestureIdle(adopt);
  }, [settled.key, loadedKey, source, loaded]);
  const filled = settled.source === source ? settled.filled : loaded;
  return { linesFor, filled };
};

export const useThreadPlacements = <F extends PlacementFile>(
  file: F,
  scope: string,
  /** The revs of the diff response `file` came from (null before there is one): see `diffSides`. */
  revs: DiffResponse["revs"] | null,
  /**
   * Expand context around placed-but-hidden threads (GitHub's behaviour for
   * a comment on an unchanged line): fetch ±`CONTEXT_RADIUS` rows of the
   * scope's blob and splice them in as synthetic hunks, returning the
   * expanded file. Off for the inbox, whose excerpt is already full-context.
   */
  expand = true,
  sessionProp?: SessionPayload,
  lineDraftEntries: readonly LineDraftEntry[] = EMPTY_LINE_DRAFTS,
): {
  placements: ThreadPlacements;
  draftPlacements: DraftPlacements;
  shownPresent: ReadonlySet<string>;
  file: F;
  deletedThreadId: string | null;
} => {
  const review = useReview().data;
  const consumerSession = useConsumerSession();
  const session = sessionProp ?? consumerSession;
  const path = file.displayPath ?? "";
  const hunks = file.hunks;
  const present = useMemo(() => file.present ?? presentRows(hunks ?? []), [file.present, hunks]);
  // Matched by the thread's path AS OF THIS SCOPE: GitHub names a thread by
  // its HEAD path, and a file renamed in a later commit is on screen under
  // its old name in an earlier scope (see `pathAtScope`) — matching the
  // display path alone made such threads vanish there.
  const replyTo = useUi((state) => state.replyTo);
  const liveThreads = useMemo(
    () =>
      (review?.threads ?? []).filter(
        (thread) =>
          thread.subjectType === "LINE" &&
          (session ? pathAtScope(session, scope, thread.path) : thread.path) === path,
      ),
    [review, path, session, scope],
  );
  const { threads, deletedThreadId } = useThreadsWithActiveReply(liveThreads, replyTo);
  const sides = useMemo(() => diffSides(revs, file), [revs, file]);
  const requests = useMemo(() => {
    if (!session || !sides) return [];
    const threadReqs = lineMapRequests(threads, session, sides);
    const draftReqs = draftLineMapRequests(lineDraftEntries, session, sides);
    return draftReqs.length === 0 ? threadReqs : [...threadReqs, ...draftReqs];
  }, [threads, lineDraftEntries, session, sides]);
  const lookup = useLineMaps(requests);
  // First pass against the rows the diff actually has: what is placed, what
  // is unplaceable (with its reason), and what is placed but HIDDEN by the
  // context setting — the rows to go and fetch.
  const first = useMemo(
    () =>
      session && sides ? placeThreads(threads, session, sides, lookup, present) : NO_PLACEMENTS,
    [threads, session, sides, lookup, present],
  );
  const firstDrafts = useMemo(
    () => placeLineDrafts(lineDraftEntries, session, sides, lookup, present),
    [lineDraftEntries, session, sides, lookup, present],
  );
  // The scope's RIGHT blob is where context rows come from (an unchanged line
  // reads the same on both sides, but for a re-indented one the hidden view
  // left out, whose old text the server sends: `DiffFile.pairedOldText`). No right side (a deleted file) means
  // every row is already a deletion row — nothing to expand. A BINARY file
  // has no line rows at all and its blob is not text: fetching a slice of it
  // would splice bytes in as rows (and, since the binary branch renders
  // static children, place the thread on a row nothing draws) — its threads
  // belong in the unplaced block, said plainly.
  const rightBlob = sides?.right ?? null;
  const binary = file.binary ?? false;
  const expandable = canExpandThreads(expand, binary, file, hunks, rightBlob);
  const hiddenWithDrafts = useMemo(
    () =>
      firstDrafts.hidden.length === 0 ? first.hidden : [...first.hidden, ...firstDrafts.hidden],
    [first.hidden, firstDrafts.hidden],
  );
  const { added: openers } = useOpenerPieces(file, hunks);
  const lineRequests = useMemo((): RegionRequest[] => {
    if (!expandable || !hunks || !rightBlob) return NO_REGIONS;
    if (hiddenWithDrafts.length === 0 && openers.length === 0) return NO_REGIONS;
    const regions: RegionRequest[] = contextRegions(hunks, hiddenWithDrafts).map((region) => ({
      rev: rightBlob.rev,
      path: rightBlob.path,
      from: region.from,
      to: region.to,
    }));
    for (const opener of openers) {
      const request = openerRequest(opener, hunks, rightBlob);
      if (!regions.some(({ from, to }) => from === request.from && to === request.to))
        regions.push({ ...request, opener });
    }
    return regions;
  }, [expandable, hunks, rightBlob, hiddenWithDrafts, openers]);
  const { linesFor, filled } = useSettledBlobLines(lineRequests, rightBlob);
  const shown = useMemo((): F => {
    if (lineRequests.length === 0 || !hunks) return file;
    if (filled.length === 0) return file;
    const comments = filled.filter(({ opener }) => !opener);
    return filled.reduce(
      (next, region) => (region.opener ? spliceOpener(next, region.opener, region) : next),
      spliceContext({ ...file, hunks }, comments),
    );
  }, [file, hunks, lineRequests, filled]);
  // `shown` is `file` itself unless context actually got spliced in (no hidden
  // threads to expand -> nothing to splice), and `presentRows` is a walk over
  // EVERY row of the file. Reusing `present` in that case drops a second
  // full-file walk per mounted section on every `file` identity change — which
  // is every context switch, times every section the folder view has mounted.
  const shownPresent = useMemo(
    () => (shown === file ? present : presentRows(shown.hunks ?? [])),
    [shown, file, present],
  );
  // Why a thread the rule DID place still has no row after expansion — the
  // fate of the region that would have shown it, so the unplaced block's
  // sentence claims only what is actually known. A region still in flight is
  // "pending" (the thread reads as still locating); one whose request FAILED
  // must not be, or the thread waits forever (`retry: false`,
  // `staleTime: Infinity` — nothing ever resolves it).
  const expansionFate = useCallback(
    (placement: Placement<unknown>): UnplacedReason | "pending" => {
      if (binary) return "binary-file";
      if (!expand || !hunks) return "no-row";
      if (!rightBlob) return "deleted-file";
      // This thread's OWN region, to find which (merged) request covers it.
      const region = contextRegions(hunks, [placement])[0];
      const request = region
        ? lineRequests.find((entry) => entry.from <= region.from && region.to <= entry.to)
        : undefined;
      // No region, or none requested: wider than the route serves at once.
      if (!request) return "expand-too-far";
      const state = linesFor(request);
      if (state.status === "loading") return "pending";
      if (state.status === "failed") return "lines-failed";
      // Loaded but not yet spliced in (`useSettledBlobLines` adopts rows in an
      // effect, after any gesture): still locating, not a verdict.
      if (!filled.some((spliced) => spliced.lines === state.payload.lines)) return "pending";
      // Loaded and spliced, and the row still isn't there: the blob has no such line.
      return "no-blob";
    },
    [binary, expand, hunks, rightBlob, lineRequests, linesFor, filled],
  );
  // A fetched scope's range view can add revisions a thread is numbered at:
  // until it lands, these placements are provisional.
  const viewLoaded = !isFetchedScope(scope) || rangeViewOf(session, scope) !== undefined;
  const placements = useMemo(() => {
    const settled =
      !session || !sides || first.hidden.length === 0
        ? first
        : // Second pass against the expanded rows, then each still-hidden
          // thread's verdict from `expansionFate`.
          settleHidden(placeThreads(threads, session, sides, lookup, shownPresent), expansionFate);
    return viewLoaded ? settled : provisional(settled);
  }, [first, threads, session, sides, lookup, shownPresent, expansionFate, viewLoaded]);
  const draftPlacements = useMemo(() => {
    if (firstDrafts.hidden.length === 0) return firstDrafts;
    return settleHiddenDrafts(firstDrafts, shownPresent, expansionFate);
  }, [firstDrafts, shownPresent, expansionFate]);
  return { placements, draftPlacements, shownPresent, file: shown, deletedThreadId };
};

export const useAnnotationPlacements = (
  file: PlacementFile,
  scope: string,
  /** As `useThreadPlacements`'s. */
  revs: DiffResponse["revs"] | null,
): AnnotationPlacements => {
  const session = useConsumerSession();
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const path = file.displayPath ?? "";
  const hunks = file.hunks;
  const present = useMemo(() => file.present ?? presentRows(hunks ?? []), [file.present, hunks]);

  const fileItems = useCiAnnotationsFor(path);

  const sides = useMemo(() => diffSides(revs, file), [revs, file]);

  const requests = useMemo(
    () =>
      session && sides && fileItems.length > 0 && showCiAnnotations
        ? annotationLineMapRequests(fileItems, session, sides)
        : [],
    [fileItems, session, sides, showCiAnnotations],
  );

  const lookup = useLineMaps(requests);

  return useMemo(() => {
    if (!showCiAnnotations || !session || !sides || fileItems.length === 0) {
      return NO_ANNOTATION_PLACEMENTS;
    }
    return placeAnnotations(fileItems, session, sides, lookup, present);
  }, [showCiAnnotations, session, sides, fileItems, lookup, present]);
};

/** Placements for CI check annotations on the active file. */
const AnnotationsContext = createContext<AnnotationPlacements>(NO_ANNOTATION_PLACEMENTS);

/** The active file's placements, for the thread cards' suggestion anchors (see `useThreadAnchor`). */
const PlacementsContext = createContext<ThreadPlacements>(NO_PLACEMENTS);
const DeletedThreadIdContext = createContext<string | null>(null);

/** The pane's reader-place hook, for the split divider's drag intent (see `SplitResizeHandle`). */
export const ReaderPlaceContext = createContext<
  | (Pick<ReaderPlace, "hold" | "extend" | "rowsChanged" | "holdNearest"> &
      Partial<Pick<ReaderPlace, "release">>)
  | null
>(null);

/** The pane's chunk recycler (lib/chunkRecycler.ts); outside a pane, nothing recycles. */
export const ChunkRecyclerContext = createContext<ChunkRecycler>(NO_RECYCLING);

/**
 * The pane's height registry (`lib/blockHeights.ts`): one measured height per
 * block identity and layout, written by the place keeper and read by the
 * recycler (chunk placeholders) and by `FolderDiff` (section placeholders)
 * alike. Outside a pane, this default instance is never fed real measurements.
 */
export const BlockHeightsContext = createContext<BlockHeights>(createBlockHeights());

/**
 * A block of the pane's place keeper (`lib/placeKeeper.ts`) around content
 * that comes and goes — a banner, the file's threads, the unplaced list. The
 * host stays while its content is absent (0px tall), so the content arriving
 * or leaving is a height change of a block the keeper already watches, which
 * it corrects when the block lies above the reader. `display: flow-root`
 * keeps the content's own margins inside the host, where its height counts
 * them.
 */
export const PlaceBlock = ({ children }: { children: ReactNode }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  return (
    <div className={placeBlockClass} ref={ref}>
      {children}
    </div>
  );
};

/**
 * The pane's document — its banners and its file body or folder document —
 * as the place keeper's one root block, inside the `.diff` scroller. A block
 * leaving at the top of the document (a banner, the table swapped for a
 * gate) then changes the root's height, so the keeper's one ResizeObserver
 * reports it even when nothing else resizes; the scroller itself is not
 * observed (the reader place's is the pane's one observer there).
 * `min-height: 100%` and a flex column keep an empty state filling the pane.
 */
const DocumentRoot = ({ children }: { children: ReactNode }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  return (
    <div data-diff-document className={cx("diff-document", diffDocumentClass)} ref={ref}>
      {children}
    </div>
  );
};

/**
 * Holds the reader's place when the file's code-row model changes without an
 * intent of theirs (context spliced around a hidden thread, a diff refetched
 * after a push). Row-model changes are the reader place's to hold, like a
 * context change; the place keeper owns only non-row blocks. Nothing on the
 * first rows a body shows for a document (that is the document arriving,
 * which the restore positions: another file or scope in the same body is
 * navigation), and nothing while the model is what it was: a re-render, or a
 * refresh that brought no new rows. A folder's section starts afresh when its
 * rows were fetched: those left of the reader's are looked for then too.
 */
export const RowModelHold = ({
  document,
  path,
  hunks,
  onHeld,
}: {
  /** Which document the rows are of (scope and file): a new one starts afresh. */
  document: string;
  path: string;
  hunks: readonly DiffHunk[];
  /** The row to mount, held now that none of those on screen are left; null for none. */
  onHeld: (key: string | null) => void;
}): null => {
  const reader = useContext(ReaderPlaceContext);
  const model = useMemo(() => rowModelSignature(hunks), [hunks]);
  const shown = useRef<{ document: string; model: string } | null>(null);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { document, model };
    if (!reader || (before?.document === document && before.model === model)) return;
    onHeld(reader.holdNearest(path, hunks));
    if (before?.document === document) reader.rowsChanged();
  }, [document, model, reader, path, hunks, onHeld]);
  return null;
};

/**
 * Whether a thread card renders as one item of a stacked list outside a
 * table (the file's threads), where it is a place-keeper block of its own.
 * In a table row, the row's chunk is the block.
 */
const PlaceItemsContext = createContext(false);

/**
 * One item of a stacked list outside a table (the unplaced threads and
 * annotations), as a place-keeper block of its own, so a change in one item
 * above the reader is not a change of the whole straddling list.
 */
const PlaceItem = ({
  className,
  children,
  ...rest
}: {
  className: string;
  children: ReactNode;
} & Record<string, unknown>): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  return (
    <div className={className} ref={ref} {...rest}>
      {children}
    </div>
  );
};

/**
 * The scope and revisions the pane's heights belong to (`lib/blockHeights.ts`'s
 * `blockScope`): a file's diff in another scope, after a push or after a
 * rebase measures differently.
 */
export const useBlockScope = (): string => {
  const scope = useUi((state) => state.scope);
  const session = useConsumerSession();
  const revs = session ? scopeRevs(session, scope) : null;
  return blockScope(scope, revs?.base, revs?.head);
};

/**
 * The pane's width in px (from `useReaderPlace`'s one ResizeObserver), for
 * seeding a section's split columns before its own observer reports. A ref,
 * not state: it changes every frame of a sidebar drag, and nothing may
 * re-render for that.
 */
/** The pane's clientWidth, from the reader place's ResizeObserver; null before it reports. */
export const PaneWidthContext = createContext<{ readonly current: number | null }>({
  current: null,
});

/**
 * How many characters a wrapped line of each code column holds (see
 * lib/wrapEstimate.ts), for estimating never-rendered chunks' heights; null
 * when rows do not wrap, or before the table's width and font are known.
 */
const WrapCharsContext = createContext<WrapChars | null>(null);

/**
 * Each code column's characters a line, for a table `tableWidthPx` wide (see
 * `WrapCharsContext`), from the same layouts the colgroups render: unified's
 * (or split view's one-column table for a one-sided file) and split's.
 */
export const wrapCharsFor = ({
  tableWidthPx,
  blameOpen,
  splitRatio,
  charPx,
  view,
  oneSided,
}: {
  tableWidthPx: number;
  blameOpen: boolean;
  splitRatio: number;
  charPx: number;
  view: LayoutViewMode;
  /** Whether the file has one side only: one column in split view, and no move lane. */
  oneSided: boolean;
}): WrapChars => {
  const unified = unifiedColumnLayout(blameOpen, view === "split" && oneSided, !oneSided);
  const split = splitGeometry(tableWidthPx, splitRatio, blameOpen);
  return {
    unified: charsPerLine(Math.max(0, tableWidthPx - unifiedFixedWidth(unified)), charPx),
    left: charsPerLine(split.left, charPx),
    right: charsPerLine(split.right, charPx),
  };
};

/**
 * A chunk's estimated height: its rows' wrapped lines (one each without wrapping), plus its hunk
 * header and the room under it.
 */
const chunkEstimate = <Row,>(
  rows: readonly Row[],
  hasHead: boolean,
  linesOf: (row: Row) => number = () => 1,
  roomPx = 0,
): number => {
  let lines = hasHead ? 1 : 0;
  for (const row of rows) lines += linesOf(row);
  return lines * ROW_HEIGHT + (hasHead ? roomPx : 0);
};

/** The pane's scroll container, for the few writes a thread card makes to keep its place. */
export const DiffScrollerContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

const NO_DEPENDENCY_ITEMS: ReadonlyMap<string, readonly DependencyChangeItem[]> = new Map();
const DependencyItemsContext =
  createContext<ReadonlyMap<string, readonly DependencyChangeItem[]>>(NO_DEPENDENCY_ITEMS);

/**
 * Computes `file`'s thread placements for the tab's scope, provides them to
 * the rows (and thread cards) below, and renders the unplaced block above.
 */
const UnplacedDraftsBlock = ({
  path,
  unplaced,
  shownPresent,
}: {
  path: string;
  unplaced: readonly UnplacedLineDraft[];
  shownPresent: ReadonlySet<string>;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const openComposerTarget = useUi((state) => {
    const c = state.composer;
    if (!c) return null;
    if (c.panelId) {
      if (c.panelId !== pane) return null;
    } else {
      if (panelId && state.panels.active !== panelId) return null;
      if (
        state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path
      ) {
        return null;
      }
    }
    if (c.path !== null && c.path !== undefined && c.path !== path) return null;
    return c;
  });
  const unplacedComposer =
    openComposerTarget && !shownPresent.has(`${openComposerTarget.side}:${openComposerTarget.line}`)
      ? openComposerTarget
      : null;
  const openKey = openComposerTarget ? composerDraftKey(openComposerTarget) : null;
  const visibleUnplaced = useMemo(
    () => (openKey ? unplaced.filter((u) => u.draft.key !== openKey) : unplaced),
    [unplaced, openKey],
  );
  if (!unplacedComposer && visibleUnplaced.length === 0) return null;
  return (
    <div data-unplaced-drafts-block="" className={unplacedDraftsBlockClass}>
      {unplacedComposer && <Composer target={unplacedComposer} />}
      {visibleUnplaced.map(({ draft }) => {
        const anchor = lineDraftShortAnchor(draft);
        return (
          <DraftCard
            key={draft.key}
            draftKey={draft.key}
            label={`draft on ${anchor}`}
            location={`${anchor} · outside current diff`}
            text={draft.text}
            onResume={() => resumeLineDraft(draft, path, panelId)}
            onDiscard={() => discardDraft(draft.key)}
          />
        );
      })}
    </div>
  );
};

const CollapsedFileDraftsBlock = ({ path }: { path: string }): ReactNode => {
  const session = useConsumerSession();
  const scope = useUi((state) => state.scope);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const lineDrafts = useMemo(
    () =>
      path
        ? lineDraftsForScopePath(drafts, draftMeta, session ?? undefined, scope, path)
        : EMPTY_LINE_DRAFTS,
    [drafts, draftMeta, session, scope, path],
  );
  const panelId = useContext(PanelIdContext);
  if (lineDrafts.length === 0) return null;
  return (
    <div data-unplaced-drafts-block="" className={unplacedDraftsBlockClass}>
      {lineDrafts.map((draft) => {
        const anchor = lineDraftShortAnchor(draft);
        return (
          <DraftCard
            key={draft.key}
            draftKey={draft.key}
            label={`draft on ${anchor}`}
            location={anchor}
            text={draft.text}
            onResume={() => resumeLineDraft(draft, path, panelId)}
            onDiscard={() => discardDraft(draft.key)}
          />
        );
      })}
    </div>
  );
};

/** The thread landing (`RevealRequest.scroll === "thread"`) aimed at this file in this panel, if any. */
const useThreadLandingRequest = (path: string, enabled: boolean): RevealRequest | null => {
  const panelId = useContext(PanelIdContext);
  return useUi((state) => {
    const req = state.revealRequest;
    return enabled && req?.scroll === "thread" && req.panelId === panelId && req.path === path
      ? req
      : null;
  });
};

/**
 * Carries out a thread landing for this file: once its diff for the current
 * view is in hand and `placements` has a final verdict on the thread, lands on the
 * row its card is drawn on, or at the file's start when it has none. A thread
 * still being placed (its line map, context rows) is waited for; the
 * request's deadline is the backstop.
 *
 * Mounted only while a landing is in flight, so its query-cache subscriptions
 * (`useViewFetching`) cost the sections it isn't aimed at nothing.
 */
const ThreadLanding = ({
  request,
  placements,
  path,
}: {
  request: RevealRequest;
  placements: ThreadPlacements;
  path: string;
}): null => {
  const queryClient = useQueryClient();
  const snapshotId = useConsumerSession()?.snapshotId ?? "unbound";
  // Waits out a refetch of the view (its diff, its range view), and re-runs
  // when it ends: one returning the same data keeps `placements` (structural
  // sharing), so nothing else would.
  const viewFetching = useViewFetching(snapshotId, path);
  const threads = useReview().data?.threads;
  useEffect(() => {
    const id = request.thread;
    if (id === undefined || placements.provisional || viewFetching) return;
    if (!isDiffReady(queryClient, snapshotId, path)) return;
    const placed = placements.byId.get(id);
    if (placed) resolveThreadReveal(request, { side: placed.side, line: placed.line });
    // No row here — or no thread at all, when a refresh removed it mid-jump.
    else if (placements.reasons.has(id) || (threads && !threads.some((t) => t.id === id))) {
      resolveThreadReveal(request, null);
    }
  }, [request, placements, queryClient, snapshotId, path, viewFetching, threads]);
  return null;
};

const PlacementsProvider = <F extends PlacementFile>({
  file,
  revs,
  noteGroups,
  scopeOverride,
  showUnplaced = true,
  expandThreads = true,
  children,
}: {
  file: F;
  revs: DiffResponse["revs"] | null;
  noteGroups?: ReadonlyMap<string, NotePayload[]>;
  scopeOverride?: string;
  showUnplaced?: boolean;
  expandThreads?: boolean;
  children: ReactNode | ((shown: F) => ReactNode);
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const isCommit = surface.kind === "commit";
  const filePath = file.displayPath ?? file.path ?? file.oldPath ?? "";
  const session = useConsumerSession();
  const activeScope = useUi(
    (state) => scopeOverride ?? (isCommit ? `commit:${surface.oid}` : state.scope),
  );
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const lineDraftEntries = useMemo(
    () =>
      isCommit || !filePath
        ? EMPTY_LINE_DRAFTS
        : lineDraftsForScopePath(drafts, draftMeta, session ?? undefined, activeScope, filePath),
    [isCommit, filePath, drafts, draftMeta, session, activeScope],
  );
  const {
    scope,
    placements,
    draftPlacements,
    shownPresent,
    shown,
    deletedThreadId,
    symbolMeta,
    annotationPlacements,
    expansionMount,
  } = usePlacementsWithSymbols(
    file,
    revs,
    noteGroups,
    typeof children === "function",
    lineDraftEntries,
    scopeOverride,
    expandThreads,
  );
  // Only the diff's own placements land a jump: not a commit tab's, nor an
  // inbox excerpt's (no expansion), nor a pinned other scope's.
  const landing = useThreadLandingRequest(
    filePath,
    !isCommit && expandThreads && scopeOverride === undefined,
  );
  const matching = useDependencyItemsFor(isCommit ? "" : (file.displayPath ?? ""));
  const dependencyItemsMap = useMemo(() => {
    if (!matching || matching.length === 0) return NO_DEPENDENCY_ITEMS;
    const map = new Map<string, DependencyChangeItem[]>();
    for (const item of matching) {
      const key = `RIGHT:${item.line}`;
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return map;
  }, [matching]);

  return (
    <DraftPlacementsContext.Provider value={draftPlacements}>
      <DeletedThreadIdContext.Provider value={deletedThreadId}>
        <PlacementsContext.Provider value={placements}>
          <AnnotationsContext.Provider value={annotationPlacements}>
            <DependencyItemsContext.Provider value={dependencyItemsMap}>
              <SymbolMetaContext.Provider value={symbolMeta}>
                {expansionMount}
                {landing && (
                  <ThreadLanding request={landing} placements={placements} path={filePath} />
                )}
                {!isCommit && showUnplaced && (
                  <>
                    <PlaceBlock>
                      <UnplacedDraftsBlock
                        path={filePath}
                        unplaced={draftPlacements.unplaced}
                        shownPresent={shownPresent}
                      />
                    </PlaceBlock>
                    <PlaceBlock>
                      <UnplacedThreadsBlock placements={placements} scope={scope} />
                    </PlaceBlock>
                    <PlaceBlock>
                      <UnplacedAnnotationsBlock
                        placements={annotationPlacements}
                        scope={scope}
                        shown={shown}
                      />
                    </PlaceBlock>
                  </>
                )}
                {typeof children === "function" ? children(shown) : children}
              </SymbolMetaContext.Provider>
            </DependencyItemsContext.Provider>
          </AnnotationsContext.Provider>
        </PlacementsContext.Provider>
      </DeletedThreadIdContext.Provider>
    </DraftPlacementsContext.Provider>
  );
};

/** Where a scope's diff comes from, for the unplaced block's wording. */
const scopeNoun = (scope: string, session: SessionPayload | undefined): string => {
  if (scope === "head") return "the PR's current diff";
  const commit = session?.commits.find((entry) => entry.oid === scope);
  if (commit) return `commit ${commit.short}`;
  const chip = session ? scopeChipLabel(session.commits, scope) : null;
  return chip ? `this range (${chip})` : "this scope";
};

/**
 * Exactly why a thread has no row here — one sentence per `UnplacedReason`,
 * naming the commit or scope involved so the reader can tell "this code isn't
 * in commit X" from "the commit this was written against is gone". Each
 * sentence states only what that reason actually establishes: a failed fetch
 * is not "past the end of the file", a current comment is not "outdated",
 * and a binary or deleted file is neither.
 */
export const unplacedReasonText = (
  reason: UnplacedReason,
  thread: ReviewThreadPayload,
  scope: string,
  session: SessionPayload | undefined,
): string => {
  const where = scopeNoun(scope, session);
  const original = thread.originalCommit?.slice(0, 7) ?? "an earlier head";
  const texts: Record<UnplacedReason, string> = {
    "not-in-blob": `This line isn't in ${where} — the commented code was added or changed by a later commit.`,
    "outdated-elsewhere": (() => {
      const touching = lastTouchingCommit(session, thread.originalCommit, thread.path);
      const commitNote =
        touching && touching.oid !== thread.originalCommit
          ? `it renders in commit ${touching.short}.`
          : "it renders in that commit's own scope.";
      return `Outdated — written against ${original}, whose version of this file isn't the one shown here; ${commitNote}`;
    })(),
    "original-gone": `Outdated — the commit this was written against (${original}) was force-pushed away; only GitHub's snippet remains (see the inbox).`,
    "left-outdated":
      "Outdated — a comment on the old side of a diff whose base has since changed; its pre-image isn't part of this PR.",
    "left-no-line":
      "No line to place it on — GitHub reports this old-side (LEFT) comment without a line number, so there is no row it belongs to; the inbox shows its snippet.",
    "map-failed":
      "Couldn't be located — the line-map request failed; use Retry above, or refresh the PR.",
    "lines-failed": `Couldn't be shown — the request for the context rows around it failed, so ${where} has no row to hang it under yet; use Retry above, or refresh the PR.`,
    "expand-too-far": `Its line is in ${where}, but showing it would mean expanding more than ${MAX_CONTEXT_LINES} lines of context at once — set Context to "full file" to render every line instead.`,
    "no-blob": `Couldn't be shown — the context rows around it came back empty: ${where}'s version of this file ends before that line, or that version couldn't be read.`,
    "binary-file": `This file is binary in ${where}, so its diff has no lines to hang a comment on.`,
    "deleted-file": `${where[0]!.toUpperCase()}${where.slice(1)} deletes this file, so the rendered diff has no row for its line and there is no later version to expand context from.`,
    "no-row": `Its line is in ${where}, but this file's diff shows no rows here at all (no textual change, or the whitespace setting hid them), so there is nothing to expand around it.`,
  };
  return texts[reason];
};

/** The reasons a fetch could fix — the block offers a Retry for these. */
const RETRYABLE: ReadonlySet<UnplacedReason> = new Set<UnplacedReason>([
  "map-failed",
  "lines-failed",
]);

/**
 * The file's LINE threads that have no row in this diff: outdated, moved by
 * a later commit, on a line the context or whitespace setting hides, or
 * written against a commit a force-push removed. Rendered as a collapsed
 * block above the hunks, each card labelled with its head/original line —
 * never drawn on a same-numbered row whose content isn't the commented one.
 */
const plural = (n: number): string => (n === 1 ? "" : "s");

/**
 * The "a lookup failed" line, OUTSIDE the collapsed `<details>` and in a live
 * region: a failed line map or context-row fetch never retries on its own
 * (both are `staleTime: Infinity`, `retry: false`), so the way out must be
 * reachable — and announced — without first expanding a block whose summary
 * doesn't mention it. `useInflight` shares one truth with the action's own
 * single-flight key, so the button can't be double-fired.
 */
const UnplacedRetryLine = ({ failed }: { failed: number }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const busy = useInflight(pr ? placementRetryKey(pr) : null);
  return (
    <div data-unplaced-failed="" className={unplacedFailedClass} role="status" aria-live="polite">
      <span>
        {failed} comment thread{plural(failed)} couldn't be located — a lookup request failed.
      </span>
      <Button disabled={busy} onClick={() => void retryThreadPlacement()}>
        <ButtonProgress busy={busy} idleLabel="Retry" busyLabel="Retrying…" />
      </Button>
    </div>
  );
};

const UnplacedThreadsBlock = ({
  placements,
  scope,
}: {
  placements: ThreadPlacements;
  scope: string;
}): ReactNode => {
  const session = useConsumerSession();
  const count = placements.unplaced.length;
  const pending = placements.pending.length;
  const failed = placements.unplaced.filter((thread) => {
    const reason = placements.reasons.get(thread.id);
    return reason !== undefined && RETRYABLE.has(reason);
  }).length;
  if (count === 0 && pending === 0) return null;

  return (
    <>
      {failed > 0 && <UnplacedRetryLine failed={failed} />}
      <details data-unplaced-threads="" className={unplacedThreadsClass}>
        <summary>
          {count > 0 && `${count} comment thread${plural(count)} on lines not in this view`}
          {count > 0 && pending > 0 && " · "}
          {pending > 0 && (
            // A thread whose line map (or context rows) are still loading is in
            // neither the rows nor this list yet — say so rather than let it
            // look absent.
            <span
              data-unplaced-pending=""
              className={unplacedPendingClass}
              role="status"
              aria-live="polite"
            >
              <Spinner size="sm" />
              {pending} thread{plural(pending)} still locating…
            </span>
          )}
        </summary>
        <p className={unplacedThreadsNoteClass}>
          These threads' commented code is not part of {scopeNoun(scope, session)}, so there is no
          row to show them under — each says why. Line numbers are GitHub's (head, or the original
          commit for outdated threads); nothing is placed on a guessed row.
        </p>
        {placements.unplaced.map((thread) => {
          const original = originalExcerpt(thread);
          const commit = thread.originalCommit
            ? session?.commits.find((c) => c.oid === thread.originalCommit)
            : undefined;
          const short = commit?.short ?? thread.originalCommit?.slice(0, 7);
          const touchingCommit = lastTouchingCommit(session, thread.originalCommit, thread.path);
          const viewCommitShort = touchingCommit?.short ?? short;
          const canCompareSince =
            canCompareSinceOriginalCommit(thread, session) &&
            scope !== formatScope({ kind: "since", oid: thread.originalCommit });
          const canViewCommit = hasOriginalCommitInPr(thread, session);
          return (
            <PlaceItem key={thread.id} data-unplaced-thread="" className={unplacedThreadClass}>
              <div data-unplaced-reason="" className={unplacedReasonClass}>
                {unplacedReasonText(
                  placements.reasons.get(thread.id) ?? "not-in-blob",
                  thread,
                  scope,
                  session,
                )}
              </div>
              {original && (
                <div className={unplacedExcerptClass}>
                  <ExcerptTable excerpt={original} />
                </div>
              )}
              {(canCompareSince || canViewCommit) && (
                <HStack gap="2" justify="start" className={cx(wrapRowClass, unplacedActionsClass)}>
                  {canCompareSince && (
                    <Button variant="ghost" size="sm" onClick={() => jumpToChangesSince(thread)}>
                      Changes since {short}
                    </Button>
                  )}
                  {canViewCommit && (
                    <Button variant="ghost" size="sm" onClick={() => jumpToOriginalCommit(thread)}>
                      View commit {viewCommitShort}
                    </Button>
                  )}
                </HStack>
              )}
              <ThreadCard thread={thread} inUnplacedBlock />
            </PlaceItem>
          );
        })}
      </details>
    </>
  );
};

const unplacedAnnotationReasonText = (
  reason: UnplacedReason,
  scope: string,
  session: SessionPayload | undefined,
): string => {
  const where = scopeNoun(scope, session);
  switch (reason) {
    case "not-in-blob":
      return `This line isn't in ${where} — the annotated code was added or changed by a later commit.`;
    case "no-row":
      return `Its line is in ${where}, but outside the rendered hunks in this view.`;
    case "map-failed":
      return "Couldn't be located — the line-map request failed.";
    case "binary-file":
      return `This file is binary in ${where}, so its diff has no lines to hang an annotation on.`;
    case "deleted-file":
      return `${where[0]!.toUpperCase()}${where.slice(1)} deletes this file, so the rendered diff has no row for its line.`;
    default:
      return `This line is not shown in ${where}.`;
  }
};

/**
 * Where an unplaced annotation sits, in words that name the coordinate space:
 * this view's line when the rule placed it here (the diff just has no row), or
 * the PR head's lines when it has no line in this view at all.
 */
const annotationLineLabel = ({ annotation, line, startLine }: UnplacedAnnotation): string => {
  if (line !== null) return startLine === null ? `Line ${line}` : `Lines ${startLine}–${line}`;
  return annotation.startLine === annotation.endLine
    ? `Line ${annotation.endLine} at the PR head`
    : `Lines ${annotation.startLine}–${annotation.endLine} at the PR head`;
};

/** Where an unplaced entry's range starts: this view's line, else the head's. */
const firstLine = (entry: UnplacedAnnotation): number =>
  entry.line === null ? entry.annotation.startLine : (entry.startLine ?? entry.line);

export const renderedLineSet = (f: PlacementFile | undefined): ReadonlySet<number> => {
  const set = initRenderedLineSet(f);
  if (!f || !("hunks" in f) || !Array.isArray(f.hunks)) return set;
  for (const hunk of f.hunks) {
    if (!Array.isArray(hunk.lines)) continue;
    for (const l of hunk.lines) {
      if (typeof l.newNumber === "number") set.add(l.newNumber);
    }
  }
  return set;
};

const UnplacedAnnotationsBlock = ({
  placements,
  scope,
  shown,
}: {
  placements: AnnotationPlacements;
  scope: string;
  shown?: PlacementFile;
}): ReactNode => {
  const session = useConsumerSession();
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const ciLoading = useCiAnnotationsLoading();
  const path = shown?.displayPath ?? "";
  const { list } = useFileAnnotations(path);
  const manifestInsightFor = useManifestInsightFor();
  const renderedLines = useMemo(() => renderedLineSet(shown), [shown]);

  const unplacedDepFindings = useMemo(() => {
    if (!showDependencyInsights || !shown || !path) return [];
    return list.filter(
      (a): a is Extract<FileAnnotation, { kind: "dependency" }> =>
        a.kind === "dependency" && !renderedLines.has(a.line),
    );
  }, [showDependencyInsights, shown, path, list, renderedLines]);

  const ciItems = showCiAnnotations ? placements.unplaced : [];
  const ciCount = ciItems.length;
  const depCount = unplacedDepFindings.length;
  const count = ciCount + depCount;
  const pending = showCiAnnotations ? placements.pending.length : 0;
  if (count === 0 && pending === 0) return null;

  const sortedUnplaced = ciItems.toSorted(
    (a, b) => Number(a.line === null) - Number(b.line === null) || firstLine(a) - firstLine(b),
  );

  let depAlerts = 0;
  for (const entry of unplacedDepFindings) {
    if (isAlertEntry(entry, manifestInsightFor)) {
      depAlerts++;
    }
  }

  let summaryText = "";
  if (ciCount > 0 && depCount > 0) {
    summaryText = `${ciCount} CI check annotation${plural(ciCount)} · ${dependencyFindingsText(depCount, depAlerts)} on lines not in this view`;
  } else if (ciCount > 0) {
    summaryText = `${ciCount} CI check annotation${plural(ciCount)} on lines not in this view`;
  } else if (depCount > 0) {
    summaryText = `${dependencyFindingsText(depCount, depAlerts)} on lines not in this view`;
  }

  return (
    <details data-unplaced-threads="" data-unplaced-annotations="" className={unplacedThreadsClass}>
      <summary>
        {summaryText}
        {count > 0 && pending > 0 && " · "}
        {pending > 0 && (
          <span
            data-unplaced-pending=""
            className={unplacedPendingClass}
            role="status"
            aria-live="polite"
          >
            <Spinner size="sm" />
            {pending} annotation{plural(pending)} still locating…
          </span>
        )}
        {ciLoading && (
          <>
            {" · "}
            <span
              data-unplaced-pending=""
              className={unplacedPendingClass}
              role="status"
              aria-live="polite"
            >
              <Spinner size="sm" />
              Loading more checks…
            </span>
          </>
        )}
      </summary>
      <p className={unplacedThreadsNoteClass}>
        These annotations are on lines not shown in {scopeNoun(scope, session)} (outside rendered
        hunks or added in other commits).
      </p>
      {sortedUnplaced.map((entry) => (
        <PlaceItem
          key={entry.annotation.id}
          data-unplaced-thread=""
          className={unplacedThreadClass}
        >
          <div data-unplaced-reason="" className={unplacedReasonClass}>
            {annotationLineLabel(entry)}:{" "}
            {unplacedAnnotationReasonText(entry.reason, scope, session)}
          </div>
          <AnnotationCard
            annotation={entry.annotation}
            provenance={entry.provenance}
            sourceRev={entry.sourceRev}
          />
        </PlaceItem>
      ))}
      {unplacedDepFindings.map((entry) => (
        <PlaceItem key={entry.item.id} data-unplaced-thread="" className={unplacedThreadClass}>
          <div data-unplaced-reason="" className={unplacedReasonClass}>
            Line {entry.line}: <DependencyEntryName item={entry.item} />{" "}
            <DependencyChip item={entry.item} />
          </div>
        </PlaceItem>
      ))}
    </details>
  );
};

/**
 * Opens the composer at a line of the file. A gutter range selection
 * covering that side+line — in the SAME file — turns it into a multi-line
 * comment for the selected range; a leftover selection from another file is
 * ignored (comments post to the active file's path).
 *
 * If targetPath or panelId are provided, the panel is activated so split
 * panels (including inactive / left panes) can open composers directly.
 */
export const openComposer = (
  side: Side,
  line: number,
  targetPath?: string,
  panelId?: string,
): void => {
  useUi.setState((state) => {
    const isDockPanel = !panelId || state.panels.panels.some((p) => p.id === panelId);

    if (!isDockPanel) {
      const composerPath = targetPath ?? state.path;
      const lineSelection = state.lineSelection;
      const hasMatchingSelection = Boolean(
        lineSelection &&
        composerPath !== null &&
        inSelection(lineSelection, composerPath, side, line),
      );
      const target: ComposerTarget = {
        ...buildComposerTarget(
          composerPath,
          side,
          line,
          hasMatchingSelection ? lineSelection : null,
          panelId,
        ),
        panelId,
      };
      return {
        composer: target,
        lineSelection: hasMatchingSelection ? lineSelection : null,
        noteForm: null,
      };
    }

    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    let lineSelection = state.lineSelection;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath && panel.dir !== null && panel.path !== targetPath) {
          panels = setLocation(panels, panelId, targetPath, panel.dir);
        }
        path = targetPath ?? panel.path;
        dir = panel.dir;
      }
      lineSelection = null;
    } else if (dir !== null && path !== null && activePanelPath(panels) !== path) {
      // As in `openNoteForm`: the press on the line moved `path` alone.
      panels = setActiveLocation(panels, path, dir);
    }

    const target: ComposerTarget =
      lineSelection && path !== null && inSelection(lineSelection, path, side, line)
        ? buildComposerTarget(path, side, line, lineSelection, panelId ?? panels.active)
        : buildComposerTarget(path, side, line, null, panelId ?? panels.active);

    return {
      panels,
      path,
      dir,
      focusLine: `${side}:${line}`,
      composer: target,
      lineSelection:
        lineSelection && path !== null && inSelection(lineSelection, path, side, line)
          ? lineSelection
          : null,
      noteForm: null,
    };
  });
};
setGutterDragComposerOpener(openComposer);

const MarkButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const rowRevs = useContext(RowRevsContext);
  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);
  const isCovered = side === "RIGHT" ? coveredNew.has(line) : coveredOld.has(line);
  const lineSelection = useUi((state) => state.lineSelection);
  const isSelected = Boolean(lineSelection && inSelection(lineSelection, path, side, line));

  return (
    <Tooltip
      content={
        isSelected
          ? "Toggle selected lines reviewed"
          : isCovered
            ? "Unmark line reviewed"
            : "Mark line reviewed"
      }
    >
      <button
        type="button"
        className={`comment-button mark-button${isCovered ? " covered reviewed" : ""}${isSelected ? " selected" : ""}`}
        aria-label={
          isSelected
            ? "Toggle selected lines reviewed"
            : isCovered
              ? "Unmark line reviewed"
              : "Mark line reviewed"
        }
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          const isPanelSwitch = Boolean(panelId && useUi.getState().panels.active !== panelId);
          const activeSel = isPanelSwitch ? null : useUi.getState().lineSelection;
          const isCoveredBySelection = Boolean(
            activeSel &&
            !event.shiftKey &&
            activeSel.path === path &&
            activeSel.side === side &&
            inSelection(activeSel, path, side, line),
          );
          startGutterDrag("mark", !isCovered, event.pointerId, asHtmlElement(event.currentTarget), {
            path,
            panelId,
            pinned: rowRevs ?? undefined,
          });
          if (!isCoveredBySelection) {
            beginLineSelection(
              path,
              side,
              line,
              event.shiftKey,
              panelId,
              revsAt(event.currentTarget),
            );
          }
        }}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          const isPanelSwitch = Boolean(panelId && useUi.getState().panels.active !== panelId);
          const activeSel = isPanelSwitch ? null : useUi.getState().lineSelection;
          const isCoveredBySelection = Boolean(
            activeSel &&
            !event.shiftKey &&
            activeSel.path === path &&
            activeSel.side === side &&
            inSelection(activeSel, path, side, line),
          );
          startGutterDrag("mark", !isCovered, null, asHtmlElement(event.currentTarget), {
            path,
            panelId,
            pinned: rowRevs ?? undefined,
          });
          if (!isCoveredBySelection) {
            beginLineSelection(
              path,
              side,
              line,
              event.shiftKey,
              panelId,
              revsAt(event.currentTarget),
            );
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (panelId && useUi.getState().panels.active !== panelId) {
            setActivePanel(panelId);
          }
          void toggleLineMark(path, side, line, event.shiftKey, panelId);
        }}
      >
        <Check size={11} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </Tooltip>
  );
};

const CommentButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const label = useAiReady() ? "Comment or ask AI" : "Comment on this line";
  return (
    <Tooltip content={withShortcut(label, "pr.commentLine")}>
      <button
        className="comment-button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          openComposer(side, line, path, panelId);
        }}
      >
        +
      </button>
    </Tooltip>
  );
};

const NoteAddButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  return (
    <Tooltip content={withShortcut("Note this line", "pr.noteLine")}>
      <button
        className="comment-button note-add-button"
        aria-label="Note this line"
        onClick={(event) => {
          event.stopPropagation();
          openNoteForm(side, line, path, panelId);
        }}
      >
        N
      </button>
    </Tooltip>
  );
};

/**
 * The third gutter affordance beside Comment (+) and Note (N): opens the
 * Blame panel on this line — who wrote it, and the file's history. No
 * keyboard binding claimed (every free single key is already spoken for —
 * see the design doc); this is gutter/header-only, like the Note button
 * for a while before `l` was free.
 *
 * `path` is the file's CURRENT (post-image) path; `oldPath` is its
 * pre-image path (same as `path` for anything that isn't a rename). A LEFT
 * line's content only exists at the scope's BASE rev — for a renamed file
 * that's under `oldPath`, not `path` — so blaming a LEFT line under `path`
 * would 400 (that path doesn't exist yet at the base rev). RIGHT/context
 * lines always blame under the current `path`.
 */
const BlameButton = ({
  path,
  oldPath,
  side,
  line,
}: {
  path: string;
  oldPath: string;
  side: Side;
  line: number;
}): ReactNode => {
  const targetPath = side === "LEFT" ? oldPath : path;
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const blameTarget = useUi((state) => state.blameTarget);
  const inActivePane = useContext(StripInActivePaneContext);
  const isOpen =
    inActivePane &&
    blamePanelOpen &&
    blameTarget?.path === targetPath &&
    blameTarget?.side === side &&
    blameTarget?.line === line;

  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={(next) => {
        if (next) openBlame(targetPath, side, line);
        else closeBlame();
      }}
    >
      <Tooltip content="Who wrote this line, and its history">
        <Popover.Trigger
          className="comment-button blame-button"
          aria-label="Blame this line"
          data-blame-open={isOpen || undefined}
          data-pin={isOpen || undefined}
          onClick={(event) => {
            event.stopPropagation();
            openBlame(targetPath, side, line);
          }}
        >
          B
        </Popover.Trigger>
      </Tooltip>
      {isOpen && (
        <Popover.Portal>
          <Popover.Positioner side="right" align="start" sideOffset={8}>
            <Popover.Popup
              data-blame-popover=""
              className={blamePopoverClass}
              role="dialog"
              aria-label="Blame"
              initialFocus={false}
            >
              <BlamePanelContent path={targetPath} side={side} line={line} onClose={closeBlame} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};

/* ----------------------------------------------------------------- notes */

/**
 * The PR's notes that apply to `path` as CURRENTLY rendered, grouped by
 * `side:line`. Matched by blob, not by `resolved.scope`: a note's identity
 * is its blob, and the same blob can legitimately be on screen under more
 * than one scope (e.g. a file untouched between the commit it was noted at
 * and head) — `resolved` only picks ONE canonical scope (preferring head),
 * so keying chip visibility off it would make the note vanish from every
 * other scope showing that same blob.
 */
const EMPTY_NOTE_GROUPS = new Map<string, NotePayload[]>();

const useNoteGroups = (
  path: string,
  session?: SessionWithRanges,
  scopeOverride?: string,
  fallbackBlob?: string | null,
  oldBlob?: string | null,
): Map<string, NotePayload[]> => {
  const notesOptions = useMemo(
    () => (session?.snapshotId ? { snapshotId: session.snapshotId } : undefined),
    [session?.snapshotId],
  );
  const notes = useNotes(notesOptions).data?.notes;
  const activeScope = useUi((state) => state.scope);
  const scope = scopeOverride ?? activeScope;
  const blob = useMemo(() => {
    if (session) {
      const entry = fileInScope(session, scope, path);
      if (entry?.blob) return entry.blob;
    }
    return fallbackBlob ?? null;
  }, [session, scope, path, fallbackBlob]);
  return useMemo(() => {
    if (!blob && !oldBlob) return EMPTY_NOTE_GROUPS;
    const matching = (notes ?? []).filter(
      (note) =>
        (Boolean(blob) && note.blobSha === blob) ||
        (note.side === "LEFT" && Boolean(oldBlob) && note.blobSha === oldBlob),
    );
    if (matching.length === 0) return EMPTY_NOTE_GROUPS;
    const groups = new Map<string, NotePayload[]>();
    for (const note of matching) {
      const key = `${note.side}:${note.line}`;
      const group = groups.get(key) ?? [];
      group.push(note);
      groups.set(key, group);
    }
    return groups;
  }, [notes, blob, oldBlob]);
};

const notesAt = (groups: Map<string, NotePayload[]>, side: Side, line: number): NotePayload[] =>
  groups.get(`${side}:${line}`) ?? [];

/** One note chip: click opens a small popover to rename, add/edit a note, or delete it. */
const NoteChip = ({ note }: { note: NotePayload }): ReactNode => {
  const [open, setOpen] = useState(false);
  // Rename and delete of one note share a key, and the popover closes on
  // either — so "Working…" covers whichever of the two is running.
  const busy = useInflight(noteKey(note.id));
  const wrap = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const noteInput = useRef<HTMLInputElement>(null);
  // The global Escape handler (App.tsx) only touches store state — it can't
  // reach this popover's local `open` state — and a click anywhere outside
  // it should dismiss it too, same as the reaction picker's picker-toggle
  // button but with the "outside" case added.
  useDismissible(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      if (wrap.current && event.target instanceof Node && !wrap.current.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);
  const save = async (): Promise<void> => {
    const nextName = name.current?.value.trim() ?? "";
    const nextNote = noteInput.current?.value.trim() ?? "";
    // No valid name to save at all — same as clicking Cancel, not a mutation
    // failure, so this closes unconditionally (nothing was submitted).
    if (!nextName) {
      setOpen(false);
      return;
    }
    const patch: { name?: string; note?: string } = {};
    if (nextName !== note.name) patch.name = nextName;
    if (nextNote !== (note.note ?? "")) patch.note = nextNote;
    if (Object.keys(patch).length === 0) {
      setOpen(false);
      return;
    }
    // Only success closes the popover — a failed rename keeps the typed
    // name/note in the (still-mounted) inputs: `renameNote` used to be void
    // and this closed unconditionally, discarding the edit on failure.
    if (await renameNote(note.id, patch)) setOpen(false);
  };
  return (
    <span data-note-chip-wrap="" className={noteChipWrapClass} ref={wrap}>
      <Tooltip content={note.note ? `${note.name} — ${note.note}` : note.name}>
        <button
          type="button"
          data-note-chip=""
          className={noteChipClass}
          onClick={(event) => {
            event.stopPropagation();
            setOpen((value) => !value);
          }}
        >
          {NOTE_ICON}
          {note.name}
        </button>
      </Tooltip>
      {open && (
        <span
          data-note-popover=""
          className={notePopoverClass}
          onClick={(event) => event.stopPropagation()}
        >
          <input
            {...NO_AUTOCORRECT}
            ref={name}
            defaultValue={note.name}
            maxLength={50}
            placeholder="Name"
          />
          <input ref={noteInput} defaultValue={note.note ?? ""} placeholder="Note (optional)" />
          <HStack as="span" gap="2" justify="end" className={wrapRowClass}>
            <Button size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => {
                setOpen(false);
                void deleteNote(note.id);
              }}
            >
              <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Working…" />
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void save()}
            >
              <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
            </Button>
          </HStack>
        </span>
      )}
    </span>
  );
};

const NoteChips = ({
  notes,
  dependencyItems = [],
}: {
  notes: NotePayload[];
  dependencyItems?: readonly DependencyChangeItem[];
}): ReactNode =>
  notes.length === 0 && dependencyItems.length === 0 ? null : (
    <span data-chip-cluster="" className={chipClusterClass}>
      {notes.map((note) => (
        <NoteChip key={note.id} note={note} />
      ))}
      {dependencyItems.map((item) => (
        <DependencyChip key={item.id} item={item} />
      ))}
    </span>
  );

/** The "new note" form's full-width row (unified view; split view uses `SplitCommentRow`). */
const NoteFormRow = ({
  target,
  columns,
}: {
  target: NoteFormTarget;
  columns: number;
}): ReactNode => (
  <PlaceRow className="comment-row composer">
    <td colSpan={columns}>
      <NoteForm target={target} />
    </td>
  </PlaceRow>
);

/** Shows a note form asked for before its file had loaded, once this file's rows are its own. */
const AwaitedNoteForm = (): null => {
  const path = useContext(FilePathContext);
  const file = useContext(DiffFileContext);
  const revs = useContext(RowRevsContext);
  const panelId = useContext(PanelIdContext);
  const isCommit = useContext(DiffSurfaceContext).kind === "commit";
  const arrived = useUi(({ noteForm, panels }) => {
    if (isCommit || file === null || !noteForm?.awaitsRows) return false;
    if (panelId !== undefined && panels.active !== panelId) return false;
    const { side, content } = noteForm;
    return (
      noteForm.path === path && content !== undefined && rowsRead({ side, content }, file, revs)
    );
  });
  useLayoutEffect(() => {
    if (!arrived) return;
    useUi.setState(({ noteForm }) =>
      noteForm ? { noteForm: { ...noteForm, awaitsRows: false } } : {},
    );
  }, [arrived]);
  return null;
};

/**
 * Gives up the note form `path` awaits once its diff is in hand and reads otherwise: a push can
 * replace the revision while it loads. `file` is what the pane shows of the path.
 */
const LostNoteForm = ({
  path,
  fetched,
  file,
}: {
  path: string;
  /** Whether the pane fetches the diff at all: a collapsed large one waits for the reader. */
  fetched: boolean;
  file: DiffFile | null;
}): null => {
  const { data, isFetching } = useDiff(fetched ? path : null);
  const revs = data && !isFetching ? data.revs : null;
  const lost = useUi(({ noteForm }) => {
    if (revs === null || !noteForm?.awaitsRows || noteForm.content === undefined) return false;
    const { side, content } = noteForm;
    return !rowsRead({ side, content }, file, { ...revs, leftCommit: file?.leftCommit ?? null });
  });
  useEffect(() => {
    if (lost) dropAwaitedNoteForm();
  }, [lost]);
  return null;
};

/** The inline "new note" form, opened from the gutter's note button or the `l` shortcut. */
const NoteForm = ({ target }: { target: NoteFormTarget }): ReactNode => {
  const contextPath = useContext(FilePathContext);
  const sliceScope = useContext(SliceScopeContext);
  const diffFile = useContext(DiffFileContext);
  const uiPath = useUi((state) => state.path);
  const targetPath = target.path ?? contextPath ?? uiPath;
  const targetBlob =
    target.side === "LEFT" ? (diffFile?.oldBlob ?? undefined) : (diffFile?.newBlob ?? undefined);
  const rowRevs = useContext(RowRevsContext);
  const rowContent = commitContent(target.side, rowRevs);
  const content = target.content ?? targetBlob ?? rowContent;
  // The note goes on the content the form was opened on, also once the row reads another: it is
  // then listed like any note of an earlier revision. Opened with the blob unknown, it can only be
  // saved while its rows, and the session its blob is looked up in, are still at that revision.
  const session = useConsumerSession();
  const activeScope = useUi((state) => state.scope);
  const noteBlob = content.startsWith("commit:") ? targetBlob : content;
  const versionUnknown =
    content.startsWith("commit:") &&
    (content !== rowContent ||
      (noteBlob === undefined &&
        rowRevs !== null &&
        session !== undefined &&
        scopeRevs(session, sliceScope ?? activeScope).head !== rowRevs.right));
  const { side, line } = target;
  useEffect(() => {
    useUi.setState(({ noteForm: open }) =>
      open !== null &&
      open.content === undefined &&
      open.side === side &&
      open.line === line &&
      (open.path ?? targetPath) === targetPath
        ? { noteForm: { ...open, content } }
        : {},
    );
  }, [side, line, targetPath, content, target.content]);
  const textKey = unfinishedNoteKey({
    kind: "note",
    on: { path: targetPath ?? "", side: target.side, line: target.line, content },
  });
  const unfinished = useUnfinishedNote(textKey);
  const { name, body } = unfinished.value;
  // The trace moved to another revision with this form open (`closeTraceForms`, a scope switch):
  // say that the text is kept, once, also when that closing ran before this effect.
  const { hasText } = unfinished;
  useEffect(() => {
    if (target.panelId !== "rabbit-hole" || useUi.getState().noteForm === null) return undefined;
    return () => {
      const state = useUi.getState();
      if (state.noteForm !== null || state.composer !== null || state.rabbitHole === null) return;
      if (hasText()) toast(`Unfinished note kept on ${targetPath ?? ""}:${target.line}`);
    };
  }, [target, targetPath, hasText]);
  // The form stays open until the note is created (`save` closes it on
  // success), so the Add button is the pending surface — and Enter in either
  // input rides the same key, no keyboard-specific guard needed.
  const pr = useUi((state) => state.pr);
  const busy = useInflight(
    pr ? createNoteKey(pr, target.side, target.line) + (targetPath ? `:${targetPath}` : "") : null,
  );
  const dismiss = (): void => {
    unfinished.drop();
    closeNoteForm();
  };
  const nameRef = useRef<HTMLInputElement | null>(null);
  const prTab = pr?.locator ?? null;
  useEffect(
    () =>
      registerDraftInstance(prTab, textKey, {
        focus: (within) => {
          const field = nameRef.current;
          return field?.closest(within) ? focusEditor(field) : false;
        },
        // The text is the store's as it is typed, so there is nothing to write or replace.
        isFocused: () => false,
        shouldFlush: () => false,
        flush: () => {},
        clearDom: () => {},
        restoreDom: () => {},
        // A note takes no attachments.
        swapUpload: () => {},
      }),
    [prTab, textKey],
  );
  const [nameAsked, setNameAsked] = useState(false);
  const needsName = nameAsked && name.trim() === "";
  const save = (): void => {
    const text = name.trim();
    if (!text && body.trim()) {
      setNameAsked(true);
      nameRef.current?.focus();
      return;
    }
    if (!text) {
      closeNoteForm();
      return;
    }
    if (versionUnknown) return;
    const dropSent = unfinished.dropSent();
    const shownElsewhere =
      noteBlob !== undefined && targetBlob !== undefined && noteBlob !== targetBlob;
    void createNote(target.side, target.line, text, body.trim() || undefined, {
      path: targetPath,
      ...(noteBlob !== undefined ? { blobSha: noteBlob } : {}),
      ...(sliceScope !== undefined ? { scope: sliceScope } : {}),
      onSaved: () => {
        const dropped = dropSent();
        const { noteForm: open, path: shownPath, pr: shownPr } = useUi.getState();
        // Only this form, and only without anything typed since: another may be open by now.
        if (
          dropped &&
          shownPr?.locator === pr?.locator &&
          open?.side === side &&
          open.line === line &&
          open.content === content &&
          (open.path ?? shownPath) === targetPath
        ) {
          closeNoteForm();
        }
        if (shownElsewhere) {
          toast(
            "Note saved on the version of the file you opened it on, not the one shown now. It's in Notes.",
          );
        }
      },
    });
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") save();
    else dismiss();
  };
  return (
    <div
      data-comment-card=""
      data-draft="true"
      data-note-form=""
      className={cx(commentCardRecipe({ draft: true }), noteFormClass)}
      data-pin=""
    >
      <header className={commentCardHeaderClass}>
        <span>New note on line {target.line}</span>
      </header>
      <input
        {...NO_AUTOCORRECT}
        ref={nameRef}
        placeholder="Name (required)"
        aria-invalid={needsName}
        autoFocus={takesFocusOnMount(textKey, true)}
        value={name}
        onChange={(event) => unfinished.save({ name: event.target.value, body })}
        maxLength={50}
        onKeyDown={onKeyDown}
      />
      <input
        placeholder="Note (optional)"
        value={body}
        onChange={(event) => unfinished.save({ name, body: event.target.value })}
        onKeyDown={onKeyDown}
      />
      {needsName && (
        <div className={composerErrorClass} role="alert">
          Give the note a name to add it.
        </div>
      )}
      {versionUnknown && (
        <div className={composerErrorClass} role="alert">
          The diff moved to another commit while you were writing, and which version of the file
          this note is for isn't known, so it can't be added. Copy your text before you cancel.
        </div>
      )}
      <HStack gap="4" justify="end" className={cx(wrapRowClass, cardBtnRowClass)}>
        <Button onClick={dismiss}>Cancel</Button>
        <Button
          variant="primary"
          disabled={busy || versionUnknown}
          aria-busy={busy || undefined}
          onClick={save}
        >
          <ButtonProgress busy={busy} idleLabel="Add note" busyLabel="Adding…" />
        </Button>
      </HStack>
    </div>
  );
};

/**
 * The gutter range gesture: mousedown starts a selection (shift extends it),
 * and entering another line with the button still held drags the range over
 * it.
 *
 * This lives in a helper rather than inline on the line-number cell because
 * the cell is NOT the only thing a real pointer can land on over the gutter:
 * `.line-actions` (the hover-revealed "+"/"N" strip) is absolutely positioned
 * out of the code cell and translated back over the line numbers, so a press
 * aimed at the digits hit-tests to those buttons — which live in a DIFFERENT
 * `<td>`, so the press never reached the gutter cell at all and no selection
 * ever started (drag AND shift-click both silently did nothing; live-verified
 * with real mouse input, where mousedown's target was `button.comment-button`
 * rather than `td.num`). The strip cannot simply be moved: two 18px buttons
 * plus their gap do not fit beside a line number in the gutter's width, and
 * `pointer-events: none` would break the buttons themselves. So the strip
 * carries the SAME gesture as the cell underneath it: pressing it begins the
 * selection, dragging off it extends, and a release without movement still
 * fires the button's own click (mousedown `preventDefault` blocks focus and
 * text selection, not the click) — so a plain "+" click opens the same
 * single-line composer as before, while shift-clicking it now extends the
 * range the way pressing the bare number is supposed to.
 *
 * `keepCoveringSelection` is what makes that safe on the strip: pressing "+"
 * to turn a range you just dragged INTO a comment must not first collapse
 * that range onto the line you pressed (which would silently post a
 * single-line comment instead — caught in live verification). So on the strip,
 * an unshifted press on a line the current selection already covers leaves the
 * selection alone; a drag started there still extends it via `onMouseEnter`,
 * and a press anywhere outside the range starts a fresh one as usual. The bare
 * line-number cell keeps the plain "press restarts" behavior.
 */
export { cleanupGutterDrag };

/**
 * A gutter line-number cell. Mousedown starts a range selection (shift
 * extends), dragging across cells with the button held grows it, and the
 * highlight class shows the in-progress range.
 */
/**
 * The hover action strip (comment / note / blame) hosted by a gutter number
 * cell. The strip keeps its own target props and its own
 * `keepCoveringSelection` gesture handling; its mousedown never reaches the
 * host cell's bare-number handler (which would collapse a covering selection
 * or double-handle the press), while mouse-enter still extends a drag exactly
 * as if it had started on the numbers.
 */
const LineActionsStrip = ({
  path,
  oldPath,
  side,
  line,
  isChanged = true,
}: {
  path: string;
  oldPath: string;
  side: Side;
  line: number;
  isChanged?: boolean;
}): ReactNode => {
  const isCommit = useContext(DiffSurfaceContext).kind === "commit";
  const panelId = useContext(PanelIdContext);
  const blameOpen = useUi(
    (state) =>
      state.blamePanelOpen &&
      state.blameTarget?.path === (side === "LEFT" ? oldPath : path) &&
      state.blameTarget?.side === side &&
      state.blameTarget?.line === line,
  );
  const { onPointerDown, onMouseDown, onMouseEnter } = gutterGestureProps(path, side, line, {
    keepCoveringSelection: true,
    panelId,
  });
  return (
    <span
      className="line-actions"
      data-blame-open={blameOpen || undefined}
      onPointerDown={(event) => {
        event.stopPropagation();
        onPointerDown(event);
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        onMouseDown(event);
      }}
      onMouseEnter={onMouseEnter}
    >
      {!isCommit && <CommentButton path={path} side={side} line={line} />}
      {!isCommit && isChanged && <MarkButton path={path} side={side} line={line} />}
      {!isCommit && <NoteAddButton path={path} side={side} line={line} />}
      <BlameButton path={path} oldPath={oldPath} side={side} line={line} />
    </span>
  );
};

/** The action host of the line an open line blame targets, if it is mounted in `pane`. */
const openBlameHost = (pane: HTMLElement): HTMLElement | null => {
  const { blamePanelOpen, blameTarget } = useUi.getState();
  if (!blamePanelOpen || !blameTarget || blameTarget.side === null || blameTarget.line === null) {
    return null;
  }
  return actionHostFor(pane, blameTarget.path, blameTarget.side, blameTarget.line);
};

/**
 * `openBlameHost` for the pane that owns the open line blame, closing the
 * blame when its row is not in the pane: a line blame lives exactly as long
 * as its row. Its popover is anchored to that row, so once the row has left
 * (a file or scope switch, the file closed, the row recycled far out of
 * view, a restored tab without it) nothing can show it, and holding it open
 * kept the hover strip pinned to a row that is not there.
 */
const blameHostOrClose = (pane: HTMLElement): HTMLElement | null => {
  const host = openBlameHost(pane);
  const { blamePanelOpen, blameTarget } = useUi.getState();
  if (!host && blamePanelOpen && blameTarget !== null && blameTarget.line !== null) {
    closeBlame();
  }
  return host;
};

/** The action host of `side:line` in the table showing `path` (as its current or pre-image path). */
const actionHostFor = (
  pane: HTMLElement,
  path: string,
  side: Side,
  line: number,
): HTMLElement | null => {
  for (const table of pane.querySelectorAll<HTMLElement>("table[data-path]")) {
    if (table.dataset.path !== path && table.dataset.oldPath !== path) continue;
    const host = table.querySelector<HTMLElement>(
      `[data-action-host][data-action-side="${side}"][data-action-line="${line}"]`,
    );
    if (host) return host;
  }
  return null;
};

/** How long after a scroll event hover updates stay suppressed (ms). */
const HOVER_SCROLL_QUIET_MS = 100;

/**
 * The pane's one hover strip. Rows render no line actions; this component
 * portals a single `LineActionsStrip` into whichever host cell the pointer is
 * over. The host is found by ONE delegated `pointerover` on the pane, applied
 * at most once per frame, and ignored while the pane is scrolling (rows
 * sliding under a still pointer are not a hover), during a gutter drag, and
 * while the strip's blame popover is open (moving it would pull the popover's
 * anchor). The strip's geometry is absolute inside its host (diff.css), so
 * mounting it never changes a row's height.
 */
/**
 * The action host for whatever the pointer is over: a gutter host itself, or
 * anywhere on a line (its code too), that row's host on the hovered side,
 * else the row's only host (a split row with one side empty).
 */
const actionHostUnder = (element: Element): HTMLElement | null => {
  const own = element.closest<HTMLElement>("[data-action-host]");
  if (own) return own;
  const row = element.closest("tr");
  if (!row) return null;
  const side = element.closest<HTMLElement>("td[data-side]")?.dataset.side;
  return (
    (side
      ? row.querySelector<HTMLElement>(`[data-action-host][data-action-side="${side}"]`)
      : null) ?? row.querySelector<HTMLElement>("[data-action-host]")
  );
};

/**
 * Whether a line-actions strip is in the active pane. A line blame is opened
 * from one pane, and only that pane's strip opens its popover: another pane
 * showing the same file would otherwise open a second one on the same line.
 */
const StripInActivePaneContext = createContext(true);

const PaneLineActions = ({
  pane,
  active,
}: {
  pane: RefObject<HTMLDivElement | null>;
  active: boolean;
}): ReactNode => {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const node = pane.current;
    if (!node) return undefined;
    let frame = 0;
    let next: HTMLElement | null = null;
    let quietUntil = 0;
    const onScroll = (): void => {
      quietUntil = performance.now() + HOVER_SCROLL_QUIET_MS;
    };
    const onOver = (event: PointerEvent): void => {
      if (performance.now() < quietUntil) return;
      if (document.documentElement.dataset.gutterDragging === "true") return;
      const { blamePanelOpen, blameTarget } = useUi.getState();
      const blameOpen =
        blamePanelOpen && blameTarget?.line !== null && blameTarget?.line !== undefined;
      // The active pane's strip stays on the blamed line while that line is
      // here; a blame whose row is gone closes, and the pane hovers as usual.
      // Other panes hover as usual.
      if (blameOpen && activeRef.current && blameHostOrClose(node)) return;
      const target = event.target instanceof Element ? actionHostUnder(event.target) : null;
      if (!target) return;
      next = target;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setHost((current) => (current === next ? current : next));
      });
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    node.addEventListener("pointerover", onOver);
    return () => {
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("pointerover", onOver);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [pane]);
  // A line blame opened anywhere (a blame-column cell, the Blame panel) opens
  // its popover from the strip, so the strip moves to that line's host.
  const blameLine = useUi((state) =>
    state.blamePanelOpen &&
    state.blameTarget !== null &&
    state.blameTarget.side !== null &&
    state.blameTarget.line !== null
      ? `${state.blameTarget.side}:${state.blameTarget.line}:${state.blameTarget.path}`
      : null,
  );
  useEffect(() => {
    const node = pane.current;
    const found = node && blameLine && active ? openBlameHost(node) : null;
    if (found) setHost(found);
  }, [pane, blameLine, active]);
  // A host that leaves the document (its chunk recycled, its file closed, its
  // row re-keyed) takes the strip with it: drop it, so nothing stays mounted
  // in a detached row. Observed only while there is a host.
  // The same row re-rendered with another line re-targets the strip.
  const [, retarget] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const node = pane.current;
    if (!node || !host) return undefined;
    const observer = new MutationObserver((records) => {
      // The active pane owns the open line blame: its row leaving closes it.
      if (!host.isConnected)
        setHost(activeRef.current ? blameHostOrClose(node) : openBlameHost(node));
      else if (records.some((record) => record.type === "attributes")) retarget();
    });
    observer.observe(node, { childList: true, subtree: true });
    observer.observe(host, {
      attributes: true,
      attributeFilter: ["data-action-side", "data-action-line", "data-action-changed"],
    });
    return () => observer.disconnect();
  }, [pane, host]);
  const slot = host?.isConnected ? host.querySelector<HTMLElement>("[data-action-slot]") : null;
  const table = slot ? host?.closest<HTMLElement>("table[data-path]") : null;
  const path = table?.dataset.path;
  const revLeft = table?.dataset.revLeft;
  const revRight = table?.dataset.revRight;
  const leftCommit = table?.dataset.leftCommit ?? null;
  const rowRevs = useMemo(
    () =>
      revLeft !== undefined && revRight !== undefined
        ? { left: revLeft, right: revRight, leftCommit }
        : null,
    [revLeft, revRight, leftCommit],
  );
  const panelId = useContext(PanelIdContext);
  const model = useSyncExternalStore(subscribeReviewModels, () =>
    path ? reviewModel(panelId, path) : undefined,
  );
  const coverage = useMemo(
    (): MarksCoverageState | undefined =>
      model && {
        coveredNew:
          model.coverage.state === "ready" ? model.coverage.coverage.coveredNew : NO_LINES,
        coveredOld:
          model.coverage.state === "ready" ? model.coverage.coverage.coveredOld : NO_LINES,
        titlesNew: model.titlesNew,
        titlesOld: model.titlesOld,
        path: model.path,
      },
    [model],
  );
  if (!host || !slot) return null;
  const side = host.dataset.actionSide;
  const line = Number(host.dataset.actionLine);
  if (!path || (side !== "LEFT" && side !== "RIGHT") || !Number.isFinite(line)) return null;
  return createPortal(
    <StripInActivePaneContext.Provider value={active}>
      <RowRevsContext.Provider value={rowRevs}>
        <MarksCoverageContext.Provider value={coverage ?? NO_COVERAGE}>
          <LineActionsStrip
            path={path}
            oldPath={table?.dataset.oldPath ?? path}
            side={side}
            line={line}
            isChanged={host.dataset.actionChanged === "true"}
          />
        </MarksCoverageContext.Provider>
      </RowRevsContext.Provider>
    </StripInActivePaneContext.Provider>,
    slot,
  );
};

export { blameAgeBucket };

const BLAME_FILE_AT_ICON = <FileCode size={11} aria-hidden="true" />;
const BLAME_FILE_BEFORE_ICON = <Undo2 size={11} aria-hidden="true" />;

export interface BlameGutterState {
  /** The head's blame, by head (RIGHT) line number. */
  blameMap: Map<number, BlameLine> | null;
  /** The base's blame, by base (LEFT) line number. */
  baseBlameMap?: Map<number, BlameLine> | null;
  /** The file's path at the base, when it differs from the row's `path` (a rename). */
  basePath?: string;
  active: boolean;
  /** The repo blamed (`owner/name`, used whole). */
  repoPath?: string;
  history?: CloneHistoryScope;
}

const DEFAULT_BLAME_GUTTER: BlameGutterState = {
  blameMap: null,
  active: false,
};

export const BlameGutterContext = createContext<BlameGutterState>(DEFAULT_BLAME_GUTTER);

/** A blame payload's lines, by line number. */
const useBlameMap = (payload: BlamePayload | undefined): Map<number, BlameLine> | null =>
  useMemo(
    () => (payload?.lines ? new Map(payload.lines.map((l) => [l.line, l])) : null),
    [payload],
  );

/**
 * The line a unified row's blame cell continues a commit run from: the row
 * above's, only when that row shows the same side's blame. A context row
 * shows the head's; a deleted row after it comparing against the context
 * line's (never shown) base blame would hide its own author and commit.
 */
const unifiedPrevBlameLine = (side: Side, prev: DiffLine | undefined): number | null => {
  if (!prev) return null;
  const prevSide: Side = prev.type === "del" ? "LEFT" : "RIGHT";
  if (prevSide !== side) return null;
  return side === "LEFT" ? prev.oldNumber : prev.newNumber;
};

/** A side's blame map: each side is blamed at its own rev, by its own line numbers. */
const blameMapFor = (state: BlameGutterState, side: Side): Map<number, BlameLine> | null =>
  (side === "LEFT" ? state.baseBlameMap : state.blameMap) ?? null;

/**
 * Mounted ONLY while `isFirstInRun && isHovered` so unhovered diff rows pay zero
 * hook subscriptions or button DOM nodes across large diffs.
 */
const BlameGutterHoverActions = ({
  repoPath,
  path,
  blameLine,
  line,
  history,
}: {
  repoPath: string;
  path: string;
  blameLine: BlameLine;
  line: number;
  history: CloneHistoryScope;
}): ReactNode => {
  const readScope = useReadScope();
  const atPath = blameLine.pathAtCommit ?? path;
  const atLine = blameLine.originalLine ?? line;
  const ask = useMemo(
    () =>
      repoPath
        ? { scope: readScope, repoPath, rev: blameLine.oid, path: atPath, line: atLine, history }
        : null,
    [readScope, repoPath, blameLine.oid, atPath, atLine, history],
  );
  const kept = useCachedLineBefore(ask);
  const why =
    kept?.kind === "none"
      ? LINE_BEFORE_NONE_TEXT[kept.reason]
      : blameLine.noEarlier
        ? LINE_BEFORE_NONE_TEXT[blameLine.noEarlier]
        : null;
  return (
    <span className="blame-col-actions" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        className="blame-col-action-btn"
        aria-label="View file at this commit"
        title={`View file at ${blameLine.short} (version that introduced this line)`}
        onClick={(event) => {
          event.stopPropagation();
          viewFileAtCommit(atPath, blameLine.oid, atLine);
        }}
      >
        {BLAME_FILE_AT_ICON}
      </button>
      <button
        type="button"
        className="blame-col-action-btn"
        aria-label="View file before this change"
        title={why ?? `View file before ${blameLine.short}`}
        disabled={why !== null || !ask}
        onClick={(event) => {
          event.stopPropagation();
          if (ask) openLineBeforeSnapshot(ask);
        }}
      >
        {BLAME_FILE_BEFORE_ICON}
      </button>
    </span>
  );
};

export const BlameGutterCell = ({
  path: rowPath,
  side,
  line,
  prevLine,
}: {
  path: string;
  side: Side;
  line: number | null;
  prevLine?: number | null;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const blameGutter = useContext(BlameGutterContext);
  const { active: blameGutterOpen, repoPath = "", history = "full" } = blameGutter;
  const hoveredBlameOid = useUi((state) => state.hoveredBlameOid);
  const [hasFocus, setHasFocus] = useState(false);
  if (!blameGutterOpen) return null;
  if (line === null) {
    return <td className="blame-col empty" data-blame-col="" data-side={side} />;
  }
  // Each side's line number is only meaningful in its own side's blame.
  const blameMap = blameMapFor(blameGutter, side);
  // A LEFT line is the base's, under the base's path (the old one, if renamed).
  const path = side === "LEFT" ? (blameGutter.basePath ?? rowPath) : rowPath;
  const blameLine = blameMap?.get(line);
  if (!blameLine) {
    return <td className="blame-col empty" data-blame-col="" data-side={side} />;
  }
  const prevBlame = prevLine ? blameMap?.get(prevLine) : undefined;
  const isFirstInRun = !prevBlame || prevBlame.oid !== blameLine.oid;
  const isHovered = Boolean(hoveredBlameOid && blameLine.oid === hoveredBlameOid);
  const showActions = isHovered || hasFocus;
  const bucket = blameAgeBucket(blameLine.authorTime);
  const atPath = blameLine.pathAtCommit ?? path;
  const atLine = blameLine.originalLine ?? line;
  const shaText = blameLine.shallow ? `≤ ${blameLine.short}` : blameLine.short;

  return (
    <td
      className={`blame-col${isHovered ? " blame-commit-match" : ""}`}
      data-blame-col=""
      data-side={side}
      data-blame-oid={blameLine.oid}
      title={`${blameLine.short} · ${blameLine.author} · ${relativeTimeLong(blameLine.authorTime)}: ${blameLine.summary}`}
      onMouseEnter={() => {
        if (useUi.getState().hoveredBlameOid !== blameLine.oid) {
          setHoveredBlameOid(blameLine.oid);
        }
      }}
      onMouseLeave={(event) => {
        const related =
          event.relatedTarget instanceof HTMLElement
            ? event.relatedTarget.closest<HTMLElement>("[data-blame-oid]")
            : null;
        if (related?.dataset.blameOid !== blameLine.oid) {
          setHoveredBlameOid(null);
        }
      }}
      onFocus={() => setHasFocus(true)}
      onBlur={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setHasFocus(false);
        }
      }}
      onClick={(event) => {
        // The row's click would focus its RIGHT line: a cell keeps its own side.
        event.stopPropagation();
        focusOn(side, line, rowPath, panelId);
        openBlame(path, side, line);
      }}
    >
      <span
        className={`blame-gutter-stripe blame-age-${bucket}${showActions ? " blame-highlight" : ""}`}
      />
      {isFirstInRun && (
        <div className="blame-col-content">
          <span className="blame-col-author" title={blameLine.author}>
            {blameLine.author}
          </span>
          {!showActions && (
            <span className="blame-col-date">{relativeTime(blameLine.authorTime)}</span>
          )}
          {repoPath ? (
            <button
              type="button"
              className="blame-col-sha"
              title={`Open commit ${blameLine.short}: ${blameLine.summary}`}
              onClick={(event) => {
                event.stopPropagation();
                activateBlamedCommit(repoPath, blameLine.oid, atPath, {
                  ...(blameLine.previous ? { parent: blameLine.previous.oid } : {}),
                  focus: { path: atPath, line: atLine },
                  standalone: event.metaKey || event.ctrlKey || event.altKey,
                });
              }}
            >
              {shaText}
            </button>
          ) : (
            <span className="blame-col-sha">{shaText}</span>
          )}
          {showActions && (
            <BlameGutterHoverActions
              repoPath={repoPath}
              path={path}
              blameLine={blameLine}
              line={line}
              history={history}
            />
          )}
        </div>
      )}
    </td>
  );
};

const actionHostProps = (action: { side: Side; line: number; changed: boolean } | undefined) =>
  action
    ? {
        "data-action-host": "",
        "data-action-side": action.side,
        "data-action-line": action.line,
        "data-action-changed": action.changed ? "true" : "false",
      }
    : {};

/**
 * The hover strip's mount point inside an action host (see `PaneLineActions`).
 * The strip portals into this empty element, never into the host cell: React
 * owns the cell's own children, and a cell whose only child is its number
 * writes it through `textContent`, which wipes anything else inside it. It
 * generates no box (`display: contents`), so it changes nothing about the
 * cell's layout.
 */
const ACTION_SLOT_ELEMENT = <span className="line-actions-slot" data-action-slot="" />;

const GutterCell = ({
  path,
  side,
  line,
  display = line,
  tone = "",
  className = "",
  action,
  reviewed = false,
  moveFrame,
}: {
  path: string;
  side: Side;
  /** The moved block's frame edge this cell draws (see `useMoveFrameAttrs`). */
  moveFrame?: MoveUI.MoveFrameAttrs;
  /** The comment anchor this cell stands for. */
  line: number | null;
  /** The line is marked reviewed: the cell carries the ✓ (diff.css). */
  reviewed?: boolean;
  /** What the cell shows; defaults to the anchor line. */
  display?: ReactNode;
  /** Diff coloring for this cell: "add", "del", or "" (split view colors per cell). */
  tone?: string;
  /** Optional extra class names. */
  className?: string;
  /** The hover strip's target when this cell hosts it (see `PaneLineActions`).
      The target is the strip's own — physical placement never redefines it — and
      a blank-number host carries one without gaining a bogus selection target. */
  action?: { side: Side; line: number; changed: boolean };
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const blameGutter = useContext(BlameGutterContext);
  // Each side's blame, by that side's line number (see `BlameGutterCell`).
  const blameLine =
    blameGutter.active && line !== null ? blameMapFor(blameGutter, side)?.get(line) : undefined;
  const cellFlags = useUi((state) => {
    const sel = line !== null && inSelection(state.lineSelection, path, side, line) ? 1 : 0;
    const hov =
      blameLine !== undefined &&
      state.hoveredBlameOid !== null &&
      blameLine.oid === state.hoveredBlameOid
        ? 2
        : 0;
    return sel | hov;
  });
  const selected = (cellFlags & 1) !== 0;
  const isHoveredCommit = (cellFlags & 2) !== 0;

  const stripe = blameLine ? (
    <span
      className={`blame-gutter-stripe blame-age-${blameAgeBucket(blameLine.authorTime)}${isHoveredCommit ? " blame-highlight" : ""}`}
      title={`${blameLine.short} · ${blameLine.author} · ${relativeTimeLong(blameLine.authorTime)}: ${blameLine.summary}`}
      onMouseEnter={() => setHoveredBlameOid(blameLine.oid)}
      onMouseLeave={() => setHoveredBlameOid(null)}
      onClick={(e) => {
        e.stopPropagation();
        // A LEFT line blames under the base's path (the old one, if renamed).
        const blamePath = side === "LEFT" ? (blameGutter.basePath ?? path) : path;
        if (line !== null) openBlame(blamePath, side, line);
      }}
    />
  ) : null;

  if (line === null || display === null) {
    return (
      <td
        className={`num ${tone}${className}`}
        data-side={side}
        data-action-host={action ? "" : undefined}
        data-action-side={action?.side}
        data-action-line={action?.line}
        data-action-changed={action ? (action.changed ? "true" : "false") : undefined}
        {...moveFrame}
      >
        {action && ACTION_SLOT_ELEMENT}
      </td>
    );
  }
  return (
    <td
      className={`num ${tone} ${selected ? "range-selected" : ""} ${isHoveredCommit ? "blame-commit-match" : ""}${className}`}
      data-side={side}
      // A Notes-panel jump scrolls to whichever gutter cell carries the
      // target's side+line — both unified's two per-row cells and split's
      // one-per-side cell expose the same key, so one selector covers both.
      data-line-key={`${side}:${line}`}
      data-reviewed={reviewed ? "true" : undefined}
      data-action-host={action ? "" : undefined}
      data-action-side={action?.side}
      data-action-line={action?.line}
      data-action-changed={action ? (action.changed ? "true" : "false") : undefined}
      {...moveFrame}
      {...gutterGestureProps(path, side, line, { panelId })}
    >
      {stripe}
      {display}
      {action && ACTION_SLOT_ELEMENT}
    </td>
  );
};

/** The lines a hunk changes: those it removes as they were, those it adds as they are. */
const changedLinesOf = (
  hunk: DiffFile["hunks"][number],
): Pick<AiAskedPlace, "left" | "right"> | null => {
  const linesOf = (type: "add" | "del"): AiLines | null => {
    const numbers = hunk.lines.flatMap((line) => {
      const number = type === "add" ? line.newNumber : line.oldNumber;
      return line.type === type && number !== null ? [number] : [];
    });
    const [from] = numbers;
    const to = numbers.at(-1);
    return from === undefined || to === undefined ? null : { from, to };
  };
  const [left, right] = [linesOf("del"), linesOf("add")];
  if (left === null && right === null) return null;
  return { ...(left ? { left } : {}), ...(right ? { right } : {}) };
};

const HunkHead = memo(function HunkHead({
  hunk,
  columns,
  path,
  hideHeaderText,
  hunkId,
}: {
  hunk: DiffFile["hunks"][number];
  columns: number;
  path: string;
  hideHeaderText?: boolean;
  hunkId?: string;
}): ReactNode {
  const surface = useContext(DiffSurfaceContext);
  const isCommitSurface = surface.kind === "commit";
  const panelId = useContext(PanelIdContext);
  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);
  const sliceScope = useContext(SliceScopeContext);
  const rowRevs = useContext(RowRevsContext);
  const aiReady = useAiReady();

  const { changed: totalChanged, left } = isCommitSurface
    ? { changed: 0, left: 0 }
    : hunkProgress(hunk, { coveredNew, coveredOld });
  const totalCovered = totalChanged - left;

  const isAllCovered = totalChanged > 0 && totalCovered === totalChanged;
  const isPartiallyCovered = totalCovered > 0 && totalCovered < totalChanged;

  // The "N left" slot (spec 2026-10-05 §2.8): when the hunk turns done while the
  // slot's button has focus, focus moves to the checkbox before paint.
  const slotRef = useRef<HTMLButtonElement>(null);
  const checkRef = useRef<HTMLInputElement | null>(null);
  const wasDone = useRef(isAllCovered);
  const moveFocus = useRef(false);
  if (isAllCovered && !wasDone.current && slotRef.current !== null) {
    moveFocus.current = document.activeElement === slotRef.current;
  }
  wasDone.current = isAllCovered;
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    checkRef.current?.focus({ preventScroll: true });
  }, [isAllCovered]);

  return (
    <tr className={`hunk-head${hunk.synthetic ? " synthetic" : ""}`} data-hunk-head={hunkId ?? ""}>
      {/* No move lane here: a header is sticky, so an arrow passing it would leave a loose
          stroke while it is stuck. The arrow passes under the opaque header instead. */}
      <td colSpan={columns}>
        {totalChanged > 0 && (
          <span className="hunk-lead">
            <input
              type="checkbox"
              className="hunk-check"
              aria-label={isAllCovered ? "Unmark hunk reviewed" : "Mark hunk reviewed"}
              title={isAllCovered ? "Unmark hunk reviewed" : "Mark hunk reviewed"}
              checked={isAllCovered}
              ref={(el) => {
                checkRef.current = el;
                if (el) el.indeterminate = isPartiallyCovered;
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (panelId && useUi.getState().panels.active !== panelId) {
                  setActivePanel(panelId);
                }
              }}
              onChange={() => void toggleHunkMark(path, hunk, panelId)}
            />
            <button
              type="button"
              ref={slotRef}
              className={`hunk-progress${isAllCovered ? " hidden-slot" : ""}`}
              disabled={isAllCovered}
              aria-hidden={isAllCovered || undefined}
              aria-label={
                isAllCovered
                  ? undefined
                  : `${String(left)} unreviewed lines in this hunk — jump to the first`
              }
              onClick={(event) => {
                event.stopPropagation();
                if (!isAllCovered) void navigateHunk(path, hunk, panelId ?? "main");
              }}
            >
              {progressLabel(left)}
            </button>
            {aiReady && rowRevs && (
              <button
                type="button"
                className="hunk-explain"
                aria-label="Explain this hunk"
                onClick={(event) => {
                  event.stopPropagation();
                  const lines = changedLinesOf(hunk);
                  if (lines === null) return;
                  const revs = { left: rowRevs.left, right: rowRevs.right };
                  explain({ places: [{ path, ...lines, revs }], from: "hunk" }, sliceScope);
                }}
              >
                Explain
              </button>
            )}
          </span>
        )}
        {/* Comment-expanded rows (lib/threadPlacement.ts `spliceContext`) are rendered by
            `HunkHeaderContent` so "formatting only" and "context expanded around a comment"
            join with " · " into a single `.hunk-head-note` span. */}
        {hideHeaderText ? (
          <AddedLinesNote hunk={hunk} />
        ) : (
          <HunkHeaderContent hunk={hunk} path={path} />
        )}
      </td>
    </tr>
  );
});

const BlobHighlightContext = createContext<{
  left: readonly string[] | null;
  right: readonly string[] | null;
}>({ left: null, right: null });

export interface SliceTokenSpan {
  side: Side;
  line: number;
  startCol: number;
  endCol: number;
}

interface SliceFocusValue {
  focusKey: string;
  activeSpan: SliceTokenSpan | null;
  peerSpansByKey: ReadonlyMap<string, readonly Segment[]> | null;
}

const SliceFocusContext = createContext<SliceFocusValue | null>(null);

const applySliceTokenMarks = (
  html: string,
  sliceFocus: SliceFocusValue | null,
  cellSide: Side,
  cellLine: number | null,
  altLine?: number | null,
): string => {
  if (!sliceFocus || cellLine === null) return html;
  const primaryKey = `${cellSide}:${cellLine}`;
  const altKey =
    altLine !== null && altLine !== undefined
      ? `${cellSide === "RIGHT" ? "LEFT" : "RIGHT"}:${altLine}`
      : null;
  const peers =
    sliceFocus.peerSpansByKey?.get(primaryKey) ??
    (altKey ? sliceFocus.peerSpansByKey?.get(altKey) : undefined);
  let out = peers && peers.length > 0 ? markRanges(html, peers, "occurrence") : html;
  const active = sliceFocus.activeSpan;
  if (
    active &&
    active.endCol > active.startCol &&
    ((active.side === cellSide && active.line === cellLine) ||
      (altKey !== null && `${active.side}:${active.line}` === altKey))
  ) {
    out = markRanges(out, [{ start: active.startCol, end: active.endCol }], "find-current");
  }
  return out;
};

/**
 * A code cell's line markup. Memoized on the string, which is the point:
 * React compares `dangerouslySetInnerHTML` by object identity and re-sets
 * `innerHTML` whenever the object changes, so an inline `{ __html }` literal
 * tore down and re-parsed every token span of a cell on every render of its
 * row, even when the markup was identical (see `RenderedMarkdown`).
 */
const CodeHtml = memo(function CodeHtml({ html }: { html: string }): ReactNode {
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
});

const isDiffPaneActive = (
  state: UiState,
  panelId: string | undefined,
  isCommit: boolean,
): boolean =>
  isCommit
    ? state.commitActiveSurface === "diff"
    : panelId
      ? state.panels.active === panelId
      : true;

const isRowPathMatch = (state: UiState, pane: string, path: string, isCommit: boolean): boolean =>
  isCommit ||
  state.dir === null ||
  (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path;

/**
 * Combined per-cell selector for find + occurrence marks: returns `""` immediately
 * when neither find nor occurrence is active (zero allocations while scrolling).
 */
const diffCellMarksKey = (
  state: UiState,
  pane: string,
  path: string,
  side: Side,
  line: number | null,
  text: string,
): string => {
  if (state.occurrence === null && !state.find[pane]?.open) return "";
  return cellMarksKey(
    state,
    { kind: "diff", pane, path, side, line },
    pane,
    path,
    side,
    line,
    text,
  );
};
const renderDiffCellHtml = renderMarkedCellHtml;

const splitPairMarksKey = (
  state: UiState,
  pane: string,
  path: string,
  left: DiffLine | null,
  right: DiffLine | null,
): string => {
  const occ = state.occurrence;
  const f = state.find[pane];
  if (occ === null && !(f !== undefined && f.open)) return "";
  const leftKey = left
    ? diffCellMarksKey(state, pane, path, "LEFT", left.oldNumber, lineTextOn(left, "LEFT"))
    : "";
  const rightKey = right
    ? diffCellMarksKey(state, pane, path, "RIGHT", right.newNumber, right.text)
    : "";
  if (leftKey === "" && rightKey === "") return "";
  return `${leftKey}\r${rightKey}`;
};

/**
 * One unified-view diff row (plus its adjacent composer/note-form/threads
 * rows). Memoized, with the focus/flash/composer/note-form store lookups
 * subscribed HERE as per-row booleans (or the one matching target) rather
 * than in the parent: a large diff renders thousands of these, and a parent
 * subscription to `focusLine`/`composer` re-rendered every row on every
 * focus click — measured at ~9.6s for a 20k-line diff (4x CPU throttle).
 * With per-row selectors, a store change re-renders only the rows whose
 * derived value actually changed (the row losing focus and the one gaining
 * it); the rest are a cheap selector call each.
 */
const UnifiedRow = memo(function UnifiedRow({
  path,
  line,
  prevLine,
  marks,
  placements,
  draftPlacements,
  annotationPlacements,
  noteGroups,
  oneSided,
  moveLane,
  displayRow,
  fold,
}: {
  path: string;
  line: DiffLine;
  prevLine?: DiffLine;
  /** The line's intraline marks, from its hunk's layout (`hunkLayout`). */
  marks: readonly Segment[] | undefined;
  placements: ThreadPlacements;
  draftPlacements: DraftPlacements;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
  oneSided?: OneSided | null;
  /** Whether the file is two-sided, so has the move lane (`unifiedColumnLayout`). */
  moveLane: boolean;
  /** The line's display row: its index over all hunks' lines (`MoveLaneCell.tsx`). */
  displayRow: number;
  fold?: SymbolFoldInfo;
}): ReactNode {
  const isCommit = useContext(DiffSurfaceContext).kind === "commit";
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
  const number = line.type === "del" ? line.oldNumber : line.newNumber;
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    const rowKey = number !== null ? `${side}:${number}` : `line:${line.type}`;
    recordRender(`row:${pane}:${path}:${rowKey}`);
  }
  const marksKey = useUi((s) => diffCellMarksKey(s, pane, path, side, number, line.text));
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const totalCols = unifiedColumnLayout(blameGutterOpen, Boolean(oneSided), moveLane).length;
  const isFolded = Boolean(fold && fold.folded !== false);
  const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
  // A unified context row stands for BOTH sides of the line: existing
  // LEFT-side threads (and notes) must render here — they have no
  // other home in unified view — and the composer matches whichever
  // side it targets. NEW comments from a context row are normalized to
  // RIGHT — both gutter cells anchor RIGHT:newNumber (GitHub's unified
  // behavior) — but a LEFT-side note already resolved to this row's
  // old number still needs its OWN scroll/flash anchor, since nothing
  // else on the row carries a LEFT key.
  const leftAnchor = line.oldNumber !== null && line.type !== "add" ? line.oldNumber : null;
  const rightAnchor = line.newNumber;
  const leftKey = leftAnchor === null ? null : `LEFT:${leftAnchor}`;
  const rightKey = rightAnchor === null ? null : `RIGHT:${rightAnchor}`;
  // Line focus and the composer belong to the ACTIVE panel; an inactive
  // panel showing the same file must not mirror them.
  const sliceFocus = useContext(SliceFocusContext);
  const storeFocused = useUi(
    (state) =>
      sliceFocus === null &&
      isDiffPaneActive(state, panelId, isCommit) &&
      isRowPathMatch(state, pane, path, isCommit) &&
      number !== null &&
      state.focusLine === `${side}:${number}`,
  );
  const sliceFocused =
    sliceFocus !== null && (sliceFocus.focusKey === leftKey || sliceFocus.focusKey === rightKey);
  const focused = sliceFocus !== null ? sliceFocused : storeFocused;
  const flashed = useUi(
    (state) =>
      isDiffPaneActive(state, panelId, isCommit) &&
      isRowPathMatch(state, pane, path, isCommit) &&
      state.flashLine !== null &&
      (state.flashLine === leftKey || state.flashLine === rightKey),
  );
  // Returns the (reference-stable) target only to the row it anchors to, so
  // opening/closing the composer re-renders just that row.
  const composer = useUi((state) => {
    if (isCommit || state.composer === null) return null;
    const target = state.composer;
    const panelMatches = target.panelId
      ? target.panelId === pane
      : (panelId ? state.panels.active === panelId : true) &&
        (state.dir === null ||
          (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path);
    if (!panelMatches) return null;
    const anchored =
      (target.path === null || target.path === undefined || target.path === path) &&
      ((rightAnchor !== null && target.side === "RIGHT" && target.line === rightAnchor) ||
        (leftAnchor !== null && target.side === "LEFT" && target.line === leftAnchor));
    return anchored ? target : null;
  });
  const noteFormTarget = useUi((state) => {
    const nf = selectNoteForm(state);
    if (isCommit || nf === null) return null;
    const panelMatches = nf.panelId
      ? nf.panelId === pane
      : (panelId ? state.panels.active === panelId : true) &&
        (state.dir === null ||
          (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path);
    if (!panelMatches) return null;
    const anchored =
      nf.path === path &&
      ((rightAnchor !== null && nf.side === "RIGHT" && nf.line === rightAnchor) ||
        (leftAnchor !== null && nf.side === "LEFT" && nf.line === leftAnchor));
    return anchored ? nf : null;
  });
  const threads = [
    ...(leftAnchor === null ? [] : threadsAt(placements.groups, "LEFT", leftAnchor)),
    ...(rightAnchor === null ? [] : threadsAt(placements.groups, "RIGHT", rightAnchor)),
  ];
  const rowAnnotations = annotationsAt(annotationPlacements, leftAnchor, rightAnchor);
  // Inside a placed multi-line thread's range (GitHub shades every line of it).
  const inRange =
    (leftKey !== null && placements.ranges.has(leftKey)) ||
    (rightKey !== null && placements.ranges.has(rightKey));
  const inDraftRange =
    (leftKey !== null && draftPlacements.ranges.has(leftKey)) ||
    (rightKey !== null && draftPlacements.ranges.has(rightKey));
  const leftLineDrafts = leftKey !== null ? draftPlacements.groups.get(leftKey) : undefined;
  const rightLineDrafts = rightKey !== null ? draftPlacements.groups.get(rightKey) : undefined;
  const rowDrafts =
    leftLineDrafts && rightLineDrafts
      ? [...leftLineDrafts, ...rightLineDrafts]
      : (leftLineDrafts ?? rightLineDrafts ?? EMPTY_PLACED_DRAFTS);
  const openComposerKey = composer ? composerDraftKey(composer) : null;
  const lineNotes = [
    ...(leftAnchor === null ? [] : notesAt(noteGroups, "LEFT", leftAnchor)),
    ...(rightAnchor === null ? [] : notesAt(noteGroups, "RIGHT", rightAnchor)),
  ];
  const highlighted = useContext(BlobHighlightContext);
  const baseHtml = markedLineHtml(
    line.type === "del"
      ? lineHtml(highlighted.left, line.oldNumber, line.text, path)
      : lineHtml(highlighted.right, line.newNumber, line.text, path),
    marks,
  );
  const html =
    sliceFocus !== null
      ? applySliceTokenMarks(
          baseHtml,
          sliceFocus,
          side,
          number,
          line.type === "context" ? line.oldNumber : null,
        )
      : renderDiffCellHtml(baseHtml, line.text, marksKey);
  const rowSelected = useUi((state) => {
    const sel = state.lineSelection;
    if (!sel || sel.path !== path) return false;
    if (line.type === "del") {
      return line.oldNumber !== null && inSelection(sel, path, "LEFT", line.oldNumber);
    }
    if (line.type === "add") {
      return line.newNumber !== null && inSelection(sel, path, "RIGHT", line.newNumber);
    }
    if (sel.side === "LEFT") {
      return line.oldNumber !== null && inSelection(sel, path, "LEFT", line.oldNumber);
    }
    return line.newNumber !== null && inSelection(sel, path, "RIGHT", line.newNumber);
  });

  const gutterLineKey = useUi((state) => {
    if (line.type === "del") return line.oldNumber !== null ? `LEFT:${line.oldNumber}` : null;
    if (line.type === "add") return line.newNumber !== null ? `RIGHT:${line.newNumber}` : null;
    return state.lineSelection?.side === "LEFT"
      ? line.oldNumber !== null
        ? `LEFT:${line.oldNumber}`
        : null
      : line.newNumber !== null
        ? `RIGHT:${line.newNumber}`
        : null;
  });

  const tone = line.type === "del" ? "del" : line.type === "add" ? "add" : "";
  const moveClass = MoveUI.useMoveRowClass(line);
  const moveFrame = MoveUI.useMoveFrameAttrs(line);

  const onUnifiedGutterEnter = (event: React.MouseEvent): void => {
    if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
      return;
    }
    if (event.buttons === 1) {
      if (isGutterDragElsewhere(path)) return;
      if (!isGutterDragging())
        startGutterDrag("comment", true, null, asHtmlElement(event.currentTarget), {
          path,
          panelId,
        });
      markGutterDragMoved();
      const revs = revsAt(event.currentTarget);
      const sel = useUi.getState().lineSelection;
      if (line.type === "del") {
        if (line.oldNumber !== null) dragLineSelection(path, "LEFT", line.oldNumber, revs);
      } else if (line.type === "add") {
        if (line.newNumber !== null) dragLineSelection(path, "RIGHT", line.newNumber, revs);
      } else {
        if (sel?.side === "LEFT") {
          if (line.oldNumber !== null) dragLineSelection(path, "LEFT", line.oldNumber, revs);
        } else {
          if (line.newNumber !== null) dragLineSelection(path, "RIGHT", line.newNumber, revs);
        }
      }
    }
  };

  const handleUnifiedGutterPress = (
    colSide: Side,
    { shiftKey, currentTarget }: React.MouseEvent,
  ): void => {
    const revs = revsAt(currentTarget);
    if (line.type === "del") {
      if (line.oldNumber !== null)
        beginLineSelection(path, "LEFT", line.oldNumber, shiftKey, panelId, revs);
    } else if (line.type === "add") {
      if (line.newNumber !== null)
        beginLineSelection(path, "RIGHT", line.newNumber, shiftKey, panelId, revs);
    } else {
      const sel = useUi.getState().lineSelection;
      if (shiftKey && sel?.side === "LEFT") {
        if (line.oldNumber !== null)
          beginLineSelection(path, "LEFT", line.oldNumber, true, panelId, revs);
      } else if (shiftKey && sel?.side === "RIGHT") {
        if (line.newNumber !== null)
          beginLineSelection(path, "RIGHT", line.newNumber, true, panelId, revs);
      } else if (!shiftKey && colSide === "LEFT" && sel?.side === "LEFT") {
        if (line.oldNumber !== null)
          beginLineSelection(path, "LEFT", line.oldNumber, false, panelId, revs);
      } else {
        if (line.newNumber !== null)
          beginLineSelection(path, "RIGHT", line.newNumber, false, panelId, revs);
      }
    }
  };

  const onUnifiedGutterPointerDown = (event: React.PointerEvent, colSide: Side): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    startGutterDrag("comment", true, event.pointerId, asHtmlElement(event.currentTarget), {
      path,
      panelId,
    });
    handleUnifiedGutterPress(colSide, event);
  };

  const onUnifiedGutterMouseDown = (event: React.MouseEvent, colSide: Side): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    startGutterDrag("comment", true, null, asHtmlElement(event.currentTarget), { path, panelId });
    handleUnifiedGutterPress(colSide, event);
  };

  const { coveredNew, coveredOld, titlesNew, titlesOld } = useContext(MarksCoverageContext);
  const dependencyItemsMap = useContext(DependencyItemsContext);
  const dependencyItems =
    line.newNumber !== null ? (dependencyItemsMap.get(`RIGHT:${line.newNumber}`) ?? []) : [];
  const isCovered = isLineCovered(line, { coveredNew, coveredOld });
  const provenance = !isCovered
    ? undefined
    : line.type === "add"
      ? titlesNew.get(line.newNumber!)
      : titlesOld.get(line.oldNumber!);

  return (
    <>
      <MoveUI.UnifiedMoveMarkers line={line} columns={totalCols} />
      <tr
        className={`${line.type}${moveClass}${isFolded ? " symbol-fold-row" : ""} ${rowSelected ? "range-selected" : ""} ${focused ? "focus" : ""} ${flashed ? "note-flash" : ""} ${inRange ? "thread-range" : ""}${inDraftRange ? " draft-range" : ""}`}
        data-left-key={leftKey ?? undefined}
        data-right-key={rightKey ?? undefined}
        data-slice-focus={sliceFocused ? "true" : undefined}
        data-fold-symbol-id={fold?.symbolId}
        tabIndex={fold ? -1 : undefined}
        data-reviewed={isCovered ? "true" : undefined}
        data-pin={focused || flashed || hasFindCurrent(marksKey) || undefined}
        onClick={() => {
          if (number !== null) focusOn(side, number, path, panelId);
        }}
        onKeyDown={fold ? (event) => handleFoldRowKeyDown(event, path, fold.symbolId) : undefined}
        onMouseEnter={(event) => {
          if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
            return;
          }
          if (event.buttons === 1) {
            onUnifiedGutterEnter(event);
          }
        }}
      >
        {blameGutterOpen && (
          <BlameGutterCell
            path={path}
            side={side}
            line={number}
            prevLine={unifiedPrevBlameLine(side, prevLine)}
          />
        )}
        {oneSided === "removed" ? (
          <td
            className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
            data-side="LEFT"
            data-line-key={gutterLineKey ?? undefined}
            data-reviewed={isCovered ? "true" : undefined}
            {...moveFrame}
            {...actionHostProps(
              number !== null
                ? { side: "LEFT", line: number, changed: isReviewLine(line) }
                : undefined,
            )}
            onPointerDown={(e) => onUnifiedGutterPointerDown(e, "LEFT")}
            onMouseDown={(e) => onUnifiedGutterMouseDown(e, "LEFT")}
            onMouseEnter={onUnifiedGutterEnter}
          >
            {line.oldNumber}
            {number !== null && ACTION_SLOT_ELEMENT}
          </td>
        ) : oneSided === "added" ? (
          <td
            className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
            data-side="RIGHT"
            data-line-key={gutterLineKey ?? undefined}
            data-reviewed={isCovered ? "true" : undefined}
            {...moveFrame}
            {...actionHostProps(
              number !== null
                ? { side: "RIGHT", line: number, changed: isReviewLine(line) }
                : undefined,
            )}
            onPointerDown={(e) => onUnifiedGutterPointerDown(e, "RIGHT")}
            onMouseDown={(e) => onUnifiedGutterMouseDown(e, "RIGHT")}
            onMouseEnter={onUnifiedGutterEnter}
          >
            {line.newNumber}
            {number !== null && ACTION_SLOT_ELEMENT}
          </td>
        ) : (
          <>
            <td
              className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
              data-side="LEFT"
              data-line-key={gutterLineKey ?? undefined}
              // The row's one reviewed ✓ (diff.css) sits in this cell.
              data-reviewed={isCovered ? "true" : undefined}
              {...moveFrame}
              onPointerDown={(e) => onUnifiedGutterPointerDown(e, "LEFT")}
              onMouseDown={(e) => onUnifiedGutterMouseDown(e, "LEFT")}
              onMouseEnter={onUnifiedGutterEnter}
            >
              {line.oldNumber}
            </td>
            <td
              className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
              data-side="RIGHT"
              data-line-key={gutterLineKey ?? undefined}
              {...moveFrame}
              {...actionHostProps(
                number !== null ? { side, line: number, changed: isReviewLine(line) } : undefined,
              )}
              onPointerDown={(e) => onUnifiedGutterPointerDown(e, "RIGHT")}
              onMouseDown={(e) => onUnifiedGutterMouseDown(e, "RIGHT")}
              onMouseEnter={onUnifiedGutterEnter}
            >
              {line.newNumber}
              {number !== null && ACTION_SLOT_ELEMENT}
            </td>
            {moveLane && <MoveLaneCell row={displayRow} frame={moveFrame} />}
          </>
        )}
        {/* The provenance hover sits on the code cell (as in split view), not
            the row, so it never competes with the gutter mark button's own
            tooltip. */}
        <td
          data-code-cell
          className={`code${
            rowAnnotations.strongest
              ? ` annotation-range-${rowAnnotations.strongest.toLowerCase()}`
              : ""
          }`}
          title={provenance}
          {...moveFrame}
        >
          {/* Nowrap's horizontal scrollbox lives on THIS inner wrapper, not
              the cell — the gutter-hosted `.line-actions` sits outside it, so
              it's never clipped by the scrollport. */}
          <div className="code-body">
            {fold ? (
              <SymbolFoldMarkerButton fold={fold} path={path} lineText={line.text} />
            ) : (
              <span className="marker">{marker}</span>
            )}
            <CodeHtml html={html} />
            {isFolded && fold && <SymbolFoldPill fold={fold} path={path} lineText={line.text} />}
            {hasOccurrenceMark(marksKey) && number !== null && (
              <RestoreSelection
                cell={{ kind: "diff", pane, path, side, line: number }}
                html={html}
              />
            )}
            <NoteChips notes={lineNotes} dependencyItems={dependencyItems} />
          </div>
        </td>
      </tr>
      {composer && <ComposerRow target={composer} columns={totalCols} />}
      {rowDrafts.length > 0 && (
        <LineDraftRows
          drafts={rowDrafts}
          filePath={path}
          openKey={openComposerKey}
          columns={totalCols}
        />
      )}
      {noteFormTarget && (
        <NoteFormRow target={{ ...noteFormTarget, path, panelId }} columns={totalCols} />
      )}
      <ThreadsRow threads={threads} columns={totalCols} />
      <AnnotationRows annotations={rowAnnotations.items} columns={totalCols} />
    </>
  );
});

/** How far down (px) chunks start out mounted before any IntersectionObserver
 * has fired: the estimated first viewport plus the shared section overscan. */
const chunkSeedPx = (): number =>
  (typeof window === "undefined" ? 800 : window.innerHeight) + OVERSCAN_PX;

/**
 * The pane's current prefs key (`lib/blockHeights.ts`'s `prefsKey`: the
 * layout without the width), for a file's row chunks — one read per file per
 * render, not one per chunk. `splitRatio` is meaningless in unified view (no
 * columns to split); callers there pass a fixed placeholder so the key stays
 * stable across renders.
 */
const useRowPrefsKey = (
  view: LayoutViewMode,
  splitRatio: number,
): ((pinRoom: LayoutPrefs["pinRoom"]) => string) => {
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const commentsMode = useUi((state) => state.commentsMode);
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const markdownDiffMode = useUi((state) => state.markdownDiffMode);
  const svgDiffMode = useUi((state) => state.svgDiffMode);
  const mermaidDiffMode = useUi((state) => state.mermaidDiffMode);
  const imageZoom = useUi((state) => state.imageZoom);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const prefs = {
    view,
    context,
    hideWhitespace,
    wrap,
    commentsMode,
    showCiAnnotations,
    showDependencyInsights,
    markdownDiffMode,
    svgDiffMode,
    mermaidDiffMode,
    imageZoom,
    blameGutterOpen,
    splitRatio,
  };
  return (pinRoom) => prefsKey({ ...prefs, pinRoom });
};

/** Unified view has no split ratio; a fixed value keeps its layout key stable. */
const NO_SPLIT_RATIO = 0;

/**
 * One chunk of diff rows, as its own `<tbody>`. Until it nears the viewport
 * it is one placeholder row: its measured height if it has rendered before
 * (at this layout), else an estimate from its row count. An
 * IntersectionObserver (rooted at the `.diff` pane, `OVERSCAN_PX` margin)
 * mounts it as it approaches — in a transition, so React renders it in
 * interruptible slices — and hands it to the pane's recycler as it leaves,
 * which unmounts it on the next frame unless it is pinned (see
 * lib/chunkRecycler.ts). A focus/flash/composer/note-form target inside its
 * ranges force-mounts it synchronously, in the same render as the jump.
 */
export const RowChunk = ({
  path,
  columns,
  estimate,
  ranges,
  place,
  roomPx,
  id,
  layout,
  initiallyMounted,
  targetAnchor,
  head,
  render,
}: {
  path: string;
  columns: number;
  /** The placeholder's height before the chunk has ever rendered (see `chunkEstimate`). */
  estimate: number;
  ranges: PlacedChunkRanges;
  /** Its code rows in the file's hunks, and the room above them, for `pinGeometry.ts`. */
  place?: Pick<HunkChunk<unknown>, "hunkIndex" | "hunkOffset" | "rows">;
  roomPx?: number;
  /** This chunk's identity in the height registry: its scope, file and line span (`lib/blockHeights.ts`). */
  id: string;
  /** The pane's current prefs key (`lib/blockHeights.ts`'s `prefsKey`); the width is the pane's own. */
  layout: string;
  initiallyMounted: boolean;
  targetAnchor?: string | null;
  /**
   * Optional sticky `<HunkHead>` row for the first chunk of a hunk. Kept mounted
   * inside the `<tbody>` even when the body rows recycle to a placeholder so the
   * sticky header never vanishes when scrolling deep into an expanded hunk.
   */
  head?: ReactNode;
  /** The chunk's real rows — a callback so unmounted chunks never even build elements. */
  render: () => ReactNode;
}): ReactNode => {
  const recycler = useContext(ChunkRecyclerContext);
  const isTarget = targetAnchor ? keyInRanges(targetAnchor, ranges) : false;
  // jsdom has no IntersectionObserver; everything mounts (tests see all rows). A display change
  // slices a file into new chunks: the ones the reader's rows are now in start out mounted, or
  // alignment would find none of those rows and leave the pane where it is.
  const [mounted, setMounted] = useState(
    () =>
      initiallyMounted ||
      isTarget ||
      typeof IntersectionObserver === "undefined" ||
      recycler.holdsPlace(path, ranges),
  );
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const hasHeadRef = useRef(Boolean(head));
  hasHeadRef.current = Boolean(head);
  const headHeightRef = useRef<number | null>(null);
  // The chunk's height lookups and requests are at the pane's width now.
  const paneWidth = useContext(PaneWidthContext);
  const heightLayout = withWidth(layout, paneWidth.current ?? 0);
  // What an unmount request carries, read when the observer fires: a new
  // layout key (every step of a resize drag's re-wrap) must not re-create
  // the observer, which would also cancel the chunk's pending unmount.
  const requestRef = useRef({ path, ranges, id, layout: heightLayout });
  requestRef.current = { path, ranges, id, layout: heightLayout };
  const ref = useRef<HTMLTableSectionElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const surface = useContext(DiffSurfaceContext);
  const isCommit = surface.kind === "commit";
  const chunkPanel = useContext(PanelIdContext);
  const chunkPanelId = chunkPanel ?? "main";
  const mustMount = useUi((state) => {
    if (mounted) return false;
    // Find's current match (and so its pending reveal) mounts in any section
    // of the active panel, not only the active file's.
    const panelActive = isDiffPaneActive(state, chunkPanel, isCommit);
    const f = state.find[chunkPanelId];
    if (
      panelActive &&
      f?.open &&
      f.current !== null &&
      f.current.section === path &&
      keyInRanges(`${f.current.side}:${f.current.line}`, ranges)
    )
      return true;
    if (!isCommit) {
      if (
        state.composer !== null &&
        state.composer.panelId === chunkPanelId &&
        (state.composer.path === null ||
          state.composer.path === undefined ||
          state.composer.path === path) &&
        anchorInRanges(state.composer.side, state.composer.line, ranges)
      )
        return true;
      if (
        state.noteForm !== null &&
        state.noteForm.panelId === chunkPanelId &&
        (state.noteForm.path === null ||
          state.noteForm.path === undefined ||
          state.noteForm.path === path) &&
        anchorInRanges(state.noteForm.side, state.noteForm.line, ranges)
      )
        return true;
    }
    if (!panelActive) return false;
    if (!isCommit) {
      // A Back/Forward restore or navigation landing pins its target chunk in any
      // section of the active panel (spec 2026-10-05 §2.6, §3.7).
      const pin = state.restorePin;
      if (
        pin !== null &&
        pin.panelId === chunkPanelId &&
        pin.path === path &&
        keyInRanges(pin.key, ranges)
      )
        return true;
      const req = state.revealRequest;
      if (
        req !== null &&
        req.panelId === chunkPanelId &&
        req.path === path &&
        req.target !== undefined &&
        keyInRanges(req.target, ranges)
      )
        return true;
    }
    if (!isRowPathMatch(state, chunkPanelId, path, isCommit)) return false;
    if (isTarget) return true;
    if (keyInRanges(state.focusLine, ranges) || keyInRanges(state.flashLine, ranges)) return true;
    if (isCommit) return false;
    if (
      state.composer !== null &&
      (state.composer.path === null ||
        state.composer.path === undefined ||
        state.composer.path === path) &&
      anchorInRanges(state.composer.side, state.composer.line, ranges)
    )
      return true;
    return (
      state.noteForm !== null && anchorInRanges(state.noteForm.side, state.noteForm.line, ranges)
    );
  });
  // Render-phase upgrade (React's sanctioned setState-during-render pattern):
  // the jump that set flashLine must find this chunk's rows in the SAME
  // render pass its scroll-into-view effect runs after.
  if ((mustMount || isTarget) && !mounted) setMounted(true);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return undefined;
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        if (entry.isIntersecting) {
          recycler.cancel(element);
          if (!mountedRef.current) startTransition(() => setMounted(true));
        } else if (mountedRef.current) {
          if (hasHeadRef.current && element.firstElementChild) {
            headHeightRef.current = element.firstElementChild.getBoundingClientRect().height;
          }
          recycler.requestUnmount(element, {
            ...requestRef.current,
            height: entry.boundingClientRect.height,
            unmount: () => setMounted(false),
          });
        }
      },
      { root: element.closest("[data-diff-root]"), rootMargin: `${OVERSCAN_PX}px 0px` },
    );
    io.observe(element);
    observerRef.current = io;
    return () => {
      io.disconnect();
      observerRef.current = null;
      recycler.cancel(element);
    };
  }, [recycler]);
  // The place keeper watches the chunk (placeholder or rows) for as long as
  // it is in the document: it corrects the scroll when the chunk changes
  // height above the reader, and records its latest height for recycling.
  usePlaceBlock(ref, { kind: "chunk", id, layout });
  // A mount that commits after the chunk already left the band (a transition
  // outlived the scroll) missed its leave: the observer ignored it while the
  // chunk was unmounted and will not fire again by itself. Re-observing makes
  // it report the chunk's current intersection afresh.
  useEffect(() => {
    const element = ref.current;
    const io = observerRef.current;
    if (!mounted || !element || !io) return;
    io.unobserve(element);
    io.observe(element);
    recycler.mounted();
  }, [mounted, recycler]);
  const measured = recycler.heightOf(id, heightLayout);
  const headDeduction = head
    ? measured !== undefined
      ? (headHeightRef.current ?? ROW_HEIGHT)
      : ROW_HEIGHT
    : 0;
  return (
    <tbody
      ref={ref}
      className={mounted || mustMount ? undefined : "row-chunk-placeholder"}
      {...chunkAttributes(ranges)}
      data-chunk-hunk={place?.hunkIndex}
      data-chunk-from={place?.hunkOffset}
      data-chunk-rows={place?.rows.length}
      data-chunk-room={roomPx || undefined}
    >
      {head}
      {mounted || mustMount ? (
        render()
      ) : (
        <tr
          aria-hidden="true"
          {...{ [PLACEHOLDER_ATTRIBUTE]: "" }}
          style={{ height: Math.max(0, (measured ?? estimate) - headDeduction) }}
        >
          <td colSpan={columns} />
        </tr>
      )}
    </tbody>
  );
};

const UnifiedRows = memo(function UnifiedRows({
  file,
  targetAnchor,
  placeholder,
  noteGroups,
  oneSided,
  moveLane,
  narrow,
}: {
  file: DiffFile;
  targetAnchor?: string | null;
  /** The diff is keepPreviousData's placeholder: rows show it unhighlighted (see `useFileHighlight`). */
  placeholder: boolean;
  noteGroups: Map<string, NotePayload[]>;
  oneSided?: OneSided | null;
  /** Whether the file is two-sided, so has the move lane (`unifiedColumnLayout`). */
  moveLane: boolean;
  narrow?: boolean;
}): ReactNode {
  const surface = useContext(DiffSurfaceContext);
  const highlightRepo = useMemo(
    () =>
      surface.kind === "commit"
        ? { repoPath: surface.repoPath, generated: surface.generated }
        : undefined,
    [
      surface.kind,
      surface.kind === "commit" ? surface.repoPath : "",
      surface.kind === "commit" ? surface.generated : false,
    ],
  );
  const path = file.displayPath ?? "";
  const tablePath = useContext(FilePathContext) ?? path;
  // The revs of the diff these rows came from (see `RowRevsContext`).
  const rowRevs = useContext(RowRevsContext);
  const highlighted = useFileHighlight(file, rowRevs, placeholder, undefined, highlightRepo);
  const paneWidth = useContext(PaneWidthContext);
  const foldsByRightLine = useContext(SymbolMetaContext).foldsByRightLine ?? EMPTY_SYMBOL_FOLDS;
  const placements = useContext(PlacementsContext);
  const draftPlacements = useContext(DraftPlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  // Each line's intraline marks, from the same per-hunk layout split view
  // reads, so both views mark the same text. `hunkLayout` caches per hunk, so
  // re-renders hand every row its previous `marks` reference (the rows' memo
  // props must stay stable).
  const marksByHunk = useMemo(
    () => file.hunks.map((hunk) => hunkLayout(hunk.lines, whitespaceMarks(file)).marks),
    [file],
  );
  const linesByHunk = useMemo(() => file.hunks.map((hunk) => hunk.lines), [file]);
  const chunks = useMemo(() => {
    const built = buildChunks(linesByHunk, (line) => ({
      left: line.oldNumber !== null && line.type !== "add" ? line.oldNumber : null,
      right: line.newNumber,
    }));
    for (const chunk of built) {
      if (chunk.rows[0] === file.hunks[chunk.hunkIndex]?.lines[0]) {
        chunk.head = file.hunks[chunk.hunkIndex] ?? null;
      }
    }
    return built;
  }, [file, linesByHunk]);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const totalCols = unifiedColumnLayout(blameGutterOpen, Boolean(oneSided), moveLane).length;
  // Each hunk's first display row: its rows' place in the lane table (`MoveLanesProvider`, below).
  const firstRow = useFirstDisplayRows(linesByHunk);
  const hasFolds = foldsByRightLine.size > 0;
  const row = (
    line: DiffLine,
    hunkIndex: number,
    key: number,
    displayRow: number,
    prevLine?: DiffLine,
  ): ReactNode => (
    <UnifiedRow
      key={key}
      path={path}
      line={line}
      prevLine={prevLine}
      displayRow={displayRow}
      marks={marksByHunk[hunkIndex]?.get(line)}
      placements={placements}
      draftPlacements={draftPlacements}
      annotationPlacements={annotationPlacements}
      noteGroups={noteGroups}
      oneSided={oneSided}
      moveLane={moveLane}
      fold={
        hasFolds && line.type === "context" && line.newNumber !== null
          ? foldsByRightLine.get(line.newNumber)
          : undefined
      }
    />
  );
  const wrapChars = useContext(WrapCharsContext);
  const estimateLineLines = (line: DiffLine): number =>
    hasFolds &&
    line.type === "context" &&
    line.newNumber !== null &&
    foldsByRightLine.get(line.newNumber)?.folded !== false &&
    foldsByRightLine.has(line.newNumber)
      ? 1
      : unifiedRowLines(line, wrapChars);
  const seedPx = chunkSeedPx();
  const roomCapacity = useContext(PaneRoomsContext)?.capacity ?? 0;
  const room = useFileRoom({
    file,
    revs: rowRevs,
    highlighted,
    placeholder,
    repo: highlightRepo,
    isSplit: false,
  });
  const rowsView = oneSided ? "one-column" : "unified";
  const pinColumns = { view: rowsView, blame: blameGutterOpen, moveLane } as const;
  const rowPrefsKey = useRowPrefsKey(rowsView, NO_SPLIT_RATIO);
  const drafts = draftPlacements.groups.size > 0 ? `\0d${draftPlacements.groups.size}` : "";
  // A chunk's own: the others keep the heights they were measured at when some get room.
  const plainLayout = rowPrefsKey(0) + drafts;
  const roomLayout = rowPrefsKey(roomCapacity) + drafts;
  const heightScope = useBlockScope();
  return (
    <FileSymbolsProvider
      file={file}
      placeholder={placeholder}
      narrow={narrow ?? isNarrowHunkWidth(paneWidth.current)}
      highlightedRightLines={highlighted.right}
    >
      <FileBlocksSource
        path={tablePath}
        file={file}
        revs={rowRevs}
        highlighted={highlighted}
        placeholder={placeholder}
        repo={highlightRepo}
        room={room}
        columns={pinColumns}
      />
      <BlobHighlightContext.Provider value={highlighted}>
        <MoveLanesProvider hunks={linesByHunk} toLaneRow={unifiedLaneRow} enabled={moveLane}>
          {chunks.map((chunk) => (
            <RowChunk
              key={chunk.key}
              path={path}
              columns={totalCols}
              estimate={chunkEstimate(
                chunk.rows,
                chunk.head !== null,
                estimateLineLines,
                room?.heights[chunk.hunkIndex],
              )}
              ranges={chunk.ranges}
              place={chunk}
              roomPx={chunk.head ? room?.heights[chunk.hunkIndex] : undefined}
              id={chunkId(heightScope, path, chunk.key)}
              layout={chunk.head && room?.heights[chunk.hunkIndex] ? roomLayout : plainLayout}
              initiallyMounted={chunk.startRow * ROW_HEIGHT < seedPx}
              targetAnchor={targetAnchor}
              head={
                chunk.head ? <HunkHead hunk={chunk.head} columns={totalCols} path={path} /> : null
              }
              render={() => (
                <>
                  {chunk.head && room && (
                    <PinRoom rows={room.rowsOf(chunk.hunkIndex)} {...pinColumns} />
                  )}
                  {chunk.rows.map((line, lineIndex) =>
                    row(
                      line,
                      chunk.hunkIndex,
                      lineIndex,
                      (firstRow[chunk.hunkIndex] ?? 0) + chunk.hunkOffset + lineIndex,
                      file.hunks[chunk.hunkIndex]?.lines[chunk.hunkOffset + lineIndex - 1],
                    ),
                  )}
                </>
              )}
            />
          ))}
        </MoveLanesProvider>
      </BlobHighlightContext.Provider>
    </FileSymbolsProvider>
  );
});

const SplitCell = ({
  path,
  line,
  prevLine,
  side,
  notes,
  html,
  hasOccurrence,
  annotationLevel,
  inDraftRange,
  fold,
  foldRow,
}: {
  path: string;
  line: DiffLine | null;
  prevLine?: DiffLine | null;
  side: Side;
  notes: NotePayload[];
  /** Precomputed highlighted (+ intraline-marked) HTML for `line`. */
  html: string | null;
  hasOccurrence?: boolean;
  annotationLevel?: CheckAnnotationLevel;
  inDraftRange?: boolean;
  fold?: SymbolFoldInfo;
  foldRow?: boolean;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  // Split view colors diff state per CELL, not per row: a del/add pair shares
  // one row (red left, green right), and the missing side of a one-sided
  // change must stay neutral — a row-level add/del class would paint both.
  if (!line) {
    return (
      <>
        {blameGutterOpen && <td className="blame-col empty" data-blame-col="" data-side={side} />}
        <td className={`num empty ${side === "LEFT" ? "left" : "right"}`} data-side={side} />
        <td
          data-blank-cell
          className={`code empty ${side === "LEFT" ? "left" : "right"}`}
          data-side={side}
        />
      </>
    );
  }
  const number = side === "LEFT" ? line.oldNumber : line.newNumber;
  const tone =
    side === "LEFT" ? (line.type === "del" ? "del" : "") : line.type === "add" ? "add" : "";
  const moveClass = MoveUI.useMoveRowClass(line);
  const moveFrame = MoveUI.useMoveFrameAttrs(line);
  const { coveredNew, coveredOld, titlesNew, titlesOld } = useContext(MarksCoverageContext);
  const dependencyItemsMap = useContext(DependencyItemsContext);
  const dependencyItems =
    side === "RIGHT" && number !== null ? (dependencyItemsMap.get(`RIGHT:${number}`) ?? []) : [];
  // A split cell shows one side: only that side's change can be its ✓.
  const isCovered =
    number !== null &&
    (side === "RIGHT" ? line.type === "add" : line.type === "del") &&
    isLineCovered(line, { coveredNew, coveredOld });
  const provenance = isCovered ? (side === "RIGHT" ? titlesNew : titlesOld).get(number) : undefined;
  const isFolded = Boolean(fold && fold.folded !== false);
  // This side's own text (a re-indented context row's old side differs).
  const sideText = lineTextOn(line, side);
  return (
    <>
      {blameGutterOpen && (
        <BlameGutterCell
          path={path}
          side={side}
          line={number}
          prevLine={prevLine ? (side === "LEFT" ? prevLine.oldNumber : prevLine.newNumber) : null}
        />
      )}
      <GutterCell
        path={path}
        side={side}
        line={number}
        tone={tone}
        className={`${moveClass}${isFolded || foldRow ? " symbol-fold-cell" : ""}`}
        reviewed={isCovered}
        action={number !== null ? { side, line: number, changed: isReviewLine(line) } : undefined}
        moveFrame={moveFrame}
      />
      <td
        data-code-cell
        className={`code ${tone} ${side === "LEFT" ? "left" : "right"}${moveClass}${
          isFolded || foldRow ? " symbol-fold-cell" : ""
        }${fold ? " symbol-fold-marker-cell" : ""}${
          annotationLevel ? ` annotation-range-${annotationLevel.toLowerCase()}` : ""
        }${inDraftRange ? " draft-range" : ""}`}
        data-side={side}
        data-reviewed={isCovered ? "true" : undefined}
        {...moveFrame}
        title={provenance}
        onClick={(e) => {
          if (number !== null) {
            e.stopPropagation();
            focusOn(side, number, path, panelId);
          }
        }}
      >
        {/* See UnifiedRows' comment: nowrap scrolls this wrapper, not the cell. */}
        <div className="code-body">
          {fold && (
            <SymbolFoldMarkerButton
              fold={fold}
              path={path}
              lineText={sideText}
              mirror={side === "LEFT"}
            />
          )}
          <CodeHtml html={html ?? lineHtml(null, null, sideText, path)} />
          {isFolded && fold && (
            <SymbolFoldPill fold={fold} path={path} lineText={sideText} mirror={side === "LEFT"} />
          )}
          {hasOccurrence && number !== null && (
            <RestoreSelection
              cell={{ kind: "diff", pane: panelId ?? "main", path, side, line: number }}
              html={html ?? ""}
            />
          )}
          <NoteChips notes={notes} dependencyItems={dependencyItems} />
        </div>
      </td>
    </>
  );
};

/** Which side+line the open composer anchors to within a split pair, if either. */
const composerInPair = (
  composer: ComposerTarget | null,
  left: DiffLine | null,
  right: DiffLine | null,
): ComposerTarget | null => {
  if (!composer) return null;
  const anchored =
    composer.side === "LEFT"
      ? left?.oldNumber === composer.line
      : right?.newNumber === composer.line;
  return anchored ? composer : null;
};

/** Which side+line the open "new note" form anchors to within a split pair, if either. */
const noteFormInPair = (
  noteForm: NoteFormTarget | null,
  left: DiffLine | null,
  right: DiffLine | null,
): NoteFormTarget | null => {
  if (!noteForm) return null;
  const anchored =
    noteForm.side === "LEFT"
      ? left?.oldNumber === noteForm.line
      : right?.newNumber === noteForm.line;
  return anchored ? noteForm : null;
};

/**
 * One split-view pair row (plus its adjacent composer/note-form/threads
 * rows). Memoized with per-row store subscriptions for the same reason as
 * `UnifiedRow` — see its comment.
 */
const SplitRow = memo(function SplitRow({
  displayRow,
  path,
  left,
  right,
  prevLeft,
  prevRight,
  leftMarks,
  rightMarks,
  placements,
  draftPlacements,
  annotationPlacements,
  noteGroups,
  rightFold,
  moveLane,
}: {
  /** The pair's display row: its index over all hunks' pairs (`MoveLaneCell.tsx`). */
  displayRow: number;
  /** Whether the table has the move lane between its sides (`splitColumnLayout`). */
  moveLane: boolean;
  path: string;
  left: DiffLine | null;
  right: DiffLine | null;
  prevLeft?: DiffLine | null;
  prevRight?: DiffLine | null;
  /** Each side's intraline marks, from the hunk's layout (`hunkLayout`). */
  leftMarks?: readonly Segment[];
  rightMarks?: readonly Segment[];
  placements: ThreadPlacements;
  draftPlacements: DraftPlacements;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
  rightFold?: SymbolFoldInfo;
}): ReactNode {
  const isCommit = useContext(DiffSurfaceContext).kind === "commit";
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const pairMarksKey = useUi((s) => splitPairMarksKey(s, pane, path, left, right));
  const cr = pairMarksKey === "" ? -1 : pairMarksKey.indexOf("\r");
  const leftMarksKey = cr === -1 ? "" : pairMarksKey.slice(0, cr);
  const rightMarksKey = cr === -1 ? "" : pairMarksKey.slice(cr + 1);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const spans = splitSpans(blameGutterOpen, moveLane);
  // The rows under this pair sit at the boundary before the next display row.
  const boundaryBelow = moveLane ? displayRow + 1 : undefined;
  // No add/del class on the ROW: `tr.add td.code` (unified's coloring)
  // would paint BOTH columns, empty placeholder included. SplitCell
  // tones each cell instead.
  const anchor = right?.newNumber ?? null;
  const leftAnchor = left?.oldNumber ?? null;
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    const rowKey =
      anchor !== null ? `RIGHT:${anchor}` : leftAnchor !== null ? `LEFT:${leftAnchor}` : "none";
    recordRender(`row:${pane}:${path}:${rowKey}`);
  }
  const sliceFocus = useContext(SliceFocusContext);
  const storeFocused = useUi(
    (state) =>
      sliceFocus === null &&
      isDiffPaneActive(state, panelId, isCommit) &&
      isRowPathMatch(state, pane, path, isCommit) &&
      ((anchor !== null && state.focusLine === `RIGHT:${anchor}`) ||
        (leftAnchor !== null && state.focusLine === `LEFT:${leftAnchor}`)),
  );
  const sliceFocused =
    sliceFocus !== null &&
    ((anchor !== null && sliceFocus.focusKey === `RIGHT:${anchor}`) ||
      (leftAnchor !== null && sliceFocus.focusKey === `LEFT:${leftAnchor}`));
  const focused = sliceFocus !== null ? sliceFocused : storeFocused;
  const flashed = useUi(
    (state) =>
      isDiffPaneActive(state, panelId, isCommit) &&
      isRowPathMatch(state, pane, path, isCommit) &&
      state.flashLine !== null &&
      ((anchor !== null && state.flashLine === `RIGHT:${anchor}`) ||
        (leftAnchor !== null && state.flashLine === `LEFT:${leftAnchor}`)),
  );
  const open = useUi((state) => {
    if (isCommit || state.composer === null) return null;
    const target = state.composer;
    const panelMatches = target.panelId
      ? target.panelId === pane
      : (panelId ? state.panels.active === panelId : true) &&
        (state.dir === null ||
          (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path);
    if (!panelMatches) return null;
    if (target.path !== null && target.path !== undefined && target.path !== path) return null;
    return composerInPair(target, left, right);
  });
  const noteFormTarget = useUi((state) => {
    const nf = selectNoteForm(state);
    if (isCommit || nf === null) return null;
    const panelMatches = nf.panelId
      ? nf.panelId === pane
      : (panelId ? state.panels.active === panelId : true) &&
        (state.dir === null ||
          (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path);
    if (!panelMatches) return null;
    if (nf.path !== null && nf.path !== undefined && nf.path !== path) return null;
    return noteFormInPair(nf, left, right);
  });
  const leftDrafts =
    leftAnchor === null
      ? EMPTY_PLACED_DRAFTS
      : (draftPlacements.groups.get(`LEFT:${leftAnchor}`) ?? EMPTY_PLACED_DRAFTS);
  const rightDrafts =
    anchor === null
      ? EMPTY_PLACED_DRAFTS
      : (draftPlacements.groups.get(`RIGHT:${anchor}`) ?? EMPTY_PLACED_DRAFTS);
  const leftInDraftRange = leftAnchor !== null && draftPlacements.ranges.has(`LEFT:${leftAnchor}`);
  const rightInDraftRange = anchor !== null && draftPlacements.ranges.has(`RIGHT:${anchor}`);
  // Per PLACED side, never `thread.side` (see `SplitCommentRow`).
  const leftThreads = leftAnchor === null ? [] : threadsAt(placements.groups, "LEFT", leftAnchor);
  const rightThreads = anchor === null ? [] : threadsAt(placements.groups, "RIGHT", anchor);
  const rowAnnotations = annotationsAt(annotationPlacements, leftAnchor, anchor);
  // Inside a placed multi-line thread's range (GitHub shades every line of it).
  const inRange =
    (leftAnchor !== null && placements.ranges.has(`LEFT:${leftAnchor}`)) ||
    (anchor !== null && placements.ranges.has(`RIGHT:${anchor}`));
  const highlighted = useContext(BlobHighlightContext);
  // The old side's own text: a re-indented line the whitespace toggle shows
  // as context has the new side's in `text` (see `DiffLine.oldText`).
  const leftText = left ? lineTextOn(left, "LEFT") : "";
  const leftBaseHtml = left
    ? markedLineHtml(lineHtml(highlighted.left, left.oldNumber, leftText, path), leftMarks)
    : null;
  const leftHtml =
    left && leftBaseHtml !== null
      ? sliceFocus !== null
        ? applySliceTokenMarks(leftBaseHtml, sliceFocus, "LEFT", left.oldNumber)
        : renderDiffCellHtml(leftBaseHtml, leftText, leftMarksKey)
      : null;
  const rightBaseHtml = right
    ? markedLineHtml(lineHtml(highlighted.right, right.newNumber, right.text, path), rightMarks)
    : null;
  const rightHtml =
    right && rightBaseHtml !== null
      ? sliceFocus !== null
        ? applySliceTokenMarks(rightBaseHtml, sliceFocus, "RIGHT", right.newNumber)
        : renderDiffCellHtml(rightBaseHtml, right.text, rightMarksKey)
      : null;

  const isRightFolded = Boolean(rightFold && rightFold.folded !== false);

  return (
    <>
      <MoveUI.SplitMoveMarkers
        left={left}
        right={right}
        leftColumns={spans.left}
        rightColumns={spans.right}
        laneBoundary={moveLane ? displayRow : undefined}
      />
      <tr
        className={`${isRightFolded ? "symbol-fold-row " : ""}${focused ? "focus" : ""} ${flashed ? "note-flash" : ""} ${inRange ? "thread-range" : ""}`}
        data-left-key={leftAnchor === null ? undefined : `LEFT:${leftAnchor}`}
        data-right-key={anchor === null ? undefined : `RIGHT:${anchor}`}
        data-slice-focus={sliceFocused ? "true" : undefined}
        data-fold-symbol-id={rightFold?.symbolId}
        tabIndex={rightFold ? -1 : undefined}
        data-pin={
          focused ||
          flashed ||
          hasFindCurrent(leftMarksKey) ||
          hasFindCurrent(rightMarksKey) ||
          undefined
        }
        onClick={() => {
          if (anchor !== null) focusOn("RIGHT", anchor, path, panelId);
          else if (leftAnchor !== null) focusOn("LEFT", leftAnchor, path, panelId);
        }}
        onKeyDown={
          rightFold ? (event) => handleFoldRowKeyDown(event, path, rightFold.symbolId) : undefined
        }
      >
        <SplitCell
          path={path}
          line={left}
          prevLine={prevLeft}
          side="LEFT"
          notes={leftAnchor === null ? [] : notesAt(noteGroups, "LEFT", leftAnchor)}
          html={leftHtml}
          hasOccurrence={hasOccurrenceMark(leftMarksKey)}
          annotationLevel={rowAnnotations.left}
          inDraftRange={leftInDraftRange}
          // A fold row is an unchanged line, and a context pair shares one
          // line object, so the left cell shows the right cell's fold.
          fold={rightFold}
          foldRow={isRightFolded}
        />
        {moveLane && <MoveLaneCell row={displayRow} />}
        <SplitCell
          path={path}
          line={right}
          prevLine={prevRight}
          side="RIGHT"
          notes={anchor === null ? [] : notesAt(noteGroups, "RIGHT", anchor)}
          html={rightHtml}
          hasOccurrence={hasOccurrenceMark(rightMarksKey)}
          annotationLevel={rowAnnotations.right}
          inDraftRange={rightInDraftRange}
          fold={rightFold}
          foldRow={isRightFolded}
        />
      </tr>
      <SplitCommentRow
        left={left}
        right={right}
        path={path}
        composer={open}
        noteForm={noteFormTarget}
        leftDrafts={leftDrafts}
        rightDrafts={rightDrafts}
        leftThreads={leftThreads}
        rightThreads={rightThreads}
        leftColumns={spans.left}
        rightColumns={spans.right}
        laneBoundary={boundaryBelow}
      />
      <AnnotationRows annotations={rowAnnotations.items} columns={spans.total} />
    </>
  );
});

const SplitRows = memo(function SplitRows({
  file,
  targetAnchor,
  placeholder,
  splitRatio,
  noteGroups,
  narrow,
  moveLane = true,
}: {
  file: DiffFile;
  targetAnchor?: string | null;
  /** The diff is keepPreviousData's placeholder: rows show it unhighlighted (see `useFileHighlight`). */
  placeholder: boolean;
  /** The split divider's ratio (0-100): part of the height registry's layout key. */
  splitRatio: number;
  noteGroups: Map<string, NotePayload[]>;
  narrow?: boolean;
  /** Whether the table has the move lane between its sides (`splitColumnLayout`). */
  moveLane?: boolean;
}): ReactNode {
  const surface = useContext(DiffSurfaceContext);
  const highlightRepo = useMemo(
    () =>
      surface.kind === "commit"
        ? { repoPath: surface.repoPath, generated: surface.generated }
        : undefined,
    [
      surface.kind,
      surface.kind === "commit" ? surface.repoPath : "",
      surface.kind === "commit" ? surface.generated : false,
    ],
  );
  const path = file.displayPath ?? "";
  const tablePath = useContext(FilePathContext) ?? path;
  // The revs of the diff these rows came from (see `RowRevsContext`).
  const rowRevs = useContext(RowRevsContext);
  const highlighted = useFileHighlight(file, rowRevs, placeholder, undefined, highlightRepo);
  const paneWidth = useContext(PaneWidthContext);
  const foldsByRightLine = useContext(SymbolMetaContext).foldsByRightLine ?? EMPTY_SYMBOL_FOLDS;
  const placements = useContext(PlacementsContext);
  const draftPlacements = useContext(DraftPlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const totalCols = splitSpans(blameGutterOpen, moveLane).total;
  // Memoized per file so re-renders hand every row its previous left/right
  // references (the rows' memo props must stay stable).
  const pairsByHunk = useMemo(
    () => file.hunks.map((hunk) => splitPairs(hunk.lines, whitespaceMarks(file))),
    [file],
  );
  const marksByHunk = useMemo(
    () => file.hunks.map((hunk) => hunkLayout(hunk.lines, whitespaceMarks(file)).marks),
    [file],
  );
  const chunks = useMemo(() => {
    const built = buildChunks(pairsByHunk, (pair) => ({
      left: pair.left?.oldNumber ?? null,
      right: pair.right?.newNumber ?? null,
    }));
    for (const chunk of built) {
      if (chunk.rows[0] === pairsByHunk[chunk.hunkIndex]?.[0]) {
        chunk.head = file.hunks[chunk.hunkIndex] ?? null;
      }
    }
    return built;
  }, [file, pairsByHunk]);
  // Each hunk's first display row: its pairs' place in the lane table (`MoveLanesProvider`, below).
  const firstRow = useFirstDisplayRows(pairsByHunk);
  const hasFolds = foldsByRightLine.size > 0;
  const row = (
    pair: { left: DiffLine | null; right: DiffLine | null },
    hunkIndex: number,
    key: number,
    displayRow: number,
    prevPair?: { left: DiffLine | null; right: DiffLine | null },
  ): ReactNode => (
    <SplitRow
      key={key}
      displayRow={displayRow}
      path={path}
      left={pair.left}
      right={pair.right}
      prevLeft={prevPair?.left}
      prevRight={prevPair?.right}
      leftMarks={pair.left ? marksByHunk[hunkIndex]?.get(pair.left) : undefined}
      rightMarks={pair.right ? marksByHunk[hunkIndex]?.get(pair.right) : undefined}
      placements={placements}
      draftPlacements={draftPlacements}
      annotationPlacements={annotationPlacements}
      noteGroups={noteGroups}
      moveLane={moveLane}
      rightFold={
        hasFolds && pair.right?.type === "context" && pair.right.newNumber !== null
          ? foldsByRightLine.get(pair.right.newNumber)
          : undefined
      }
    />
  );
  const wrapChars = useContext(WrapCharsContext);
  const estimatePairLines = (pair: { left: DiffLine | null; right: DiffLine | null }): number =>
    hasFolds &&
    pair.right?.type === "context" &&
    pair.right.newNumber !== null &&
    foldsByRightLine.get(pair.right.newNumber)?.folded !== false &&
    foldsByRightLine.has(pair.right.newNumber)
      ? 1
      : splitRowLines(pair, wrapChars);
  const seedPx = chunkSeedPx();
  const roomCapacity = useContext(PaneRoomsContext)?.capacity ?? 0;
  const room = useFileRoom({
    file,
    revs: rowRevs,
    highlighted,
    placeholder,
    repo: highlightRepo,
    isSplit: true,
  });
  const pinColumns = { view: "split", blame: blameGutterOpen, moveLane } as const;
  const rowPrefsKey = useRowPrefsKey("split", splitRatio);
  const drafts = draftPlacements.groups.size > 0 ? `\0d${draftPlacements.groups.size}` : "";
  // A chunk's own: the others keep the heights they were measured at when some get room.
  const plainLayout = rowPrefsKey(0) + drafts;
  const roomLayout = rowPrefsKey(roomCapacity) + drafts;
  const heightScope = useBlockScope();
  return (
    <FileSymbolsProvider
      file={file}
      placeholder={placeholder}
      narrow={narrow ?? isNarrowHunkWidth(paneWidth.current)}
      highlightedRightLines={highlighted.right}
    >
      <FileBlocksSource
        path={tablePath}
        file={file}
        revs={rowRevs}
        highlighted={highlighted}
        placeholder={placeholder}
        repo={highlightRepo}
        room={room}
        columns={pinColumns}
      />
      <BlobHighlightContext.Provider value={highlighted}>
        <MoveLanesProvider hunks={pairsByHunk} toLaneRow={splitLaneRow} enabled={moveLane}>
          {chunks.map((chunk) => (
            <RowChunk
              key={chunk.key}
              path={path}
              columns={totalCols}
              estimate={chunkEstimate(
                chunk.rows,
                chunk.head !== null,
                estimatePairLines,
                room?.heights[chunk.hunkIndex],
              )}
              ranges={chunk.ranges}
              place={chunk}
              roomPx={chunk.head ? room?.heights[chunk.hunkIndex] : undefined}
              id={chunkId(heightScope, path, chunk.key)}
              layout={chunk.head && room?.heights[chunk.hunkIndex] ? roomLayout : plainLayout}
              initiallyMounted={chunk.startRow * ROW_HEIGHT < seedPx}
              targetAnchor={targetAnchor}
              head={
                chunk.head ? <HunkHead hunk={chunk.head} columns={totalCols} path={path} /> : null
              }
              render={() => (
                <>
                  {chunk.head && room && (
                    <PinRoom rows={room.rowsOf(chunk.hunkIndex)} {...pinColumns} />
                  )}
                  {chunk.rows.map((pair, pairIndex) =>
                    row(
                      pair,
                      chunk.hunkIndex,
                      pairIndex,
                      (firstRow[chunk.hunkIndex] ?? 0) + chunk.hunkOffset + pairIndex,
                      pairsByHunk[chunk.hunkIndex]?.[chunk.hunkOffset + pairIndex - 1],
                    ),
                  )}
                </>
              )}
            />
          ))}
        </MoveLanesProvider>
      </BlobHighlightContext.Provider>
    </FileSymbolsProvider>
  );
});

/**
 * Fixed width of every gutter (line-number) column, in px — wide enough for
 * five-digit line numbers with the existing padding. `table-layout: fixed`
 * needs an explicit width on every column (see `SplitColgroup`/
 * `UnifiedColgroup`), so this also has to match (or exceed) `.diff-table
 * td.num`'s CSS width.
 */
export const GUTTER_WIDTH = 56;

/** The blame gutter's own column, when it is open (`blameGutterOpen`). */
const BLAME_GUTTER_WIDTH = 200;

/**
 * The move lane's column, where a same-file move's arrow runs between its two
 * ends: between the sides in split view, between the gutters and the code in
 * unified. Present in every two-sided diff whether or not it has moves, so
 * moves arriving late never change a column's width (AGENTS.md §3.1).
 */
export const MOVE_LANE_WIDTH = 16;

/** What a display row holds on each side, for the lane table (`MoveLanesProvider`): a split pair as is… */
const splitLaneRow = (pair: LaneRow): LaneRow => pair;
/** …and a unified line on both sides. */
const unifiedLaneRow = (line: DiffLine): LaneRow => ({ left: line, right: line });

/** How many of the longest-by-character-count code cells per side get their
 * width measured for real — see the scan in `FileDiffBody`. */
const WIDEST_LINE_SAMPLE = 3;

/**
 * Split view's geometry, the one definition every split width reads (the
 * colgroup, its per-frame repaint, the resize handle, the scrollbars and the
 * wrap estimates): each side's fixed columns (`splitColumnLayout`: the blame
 * column when open, then the gutter), the move lane between the sides (once,
 * belonging to neither), and each code column's share of the rest.
 */
const splitFixedWidth = (blameOpen: boolean): number =>
  GUTTER_WIDTH + (blameOpen ? BLAME_GUTTER_WIDTH : 0);

/** All of split view's fixed columns: both sides' and the move lane (see `splitFixedWidth`). */
const splitFixedTotal = (blameOpen: boolean, moveLane: boolean): number =>
  2 * splitFixedWidth(blameOpen) + (moveLane ? MOVE_LANE_WIDTH : 0);

/**
 * Split view's code columns, in px, for a table `widthPx` wide (see
 * `splitFixedWidth`). `fixed` is one side's fixed columns, so the lane's left
 * edge is `fixed + left`.
 */
export const splitGeometry = (
  widthPx: number,
  ratio: number,
  blameOpen: boolean,
  moveLane = true,
): { fixed: number; left: number; right: number } => {
  const fixed = splitFixedWidth(blameOpen);
  const codeTotal = Math.max(0, widthPx - splitFixedTotal(blameOpen, moveLane));
  const left = codeTotal * (ratio / 100);
  return { fixed, left, right: codeTotal - left };
};

/**
 * The split scrollbars' widths: each bar spans its whole side (fixed columns
 * and code, never the move lane between the sides: the strip leaves a lane-wide
 * gap between the bars), and its spacer the side's fixed columns plus its widest line
 * (`content`: a `.code-body`'s width, inside the code cell's padding) plus
 * that padding, so a bar scrolls exactly as far as the line overflows.
 */
export const splitScrollbarWidths = (
  geometry: { fixed: number; left: number; right: number },
  content: { left: number; right: number },
): { leftBar: number; leftSpacer: number; rightBar: number; rightSpacer: number } => {
  const leftBar = geometry.fixed + geometry.left;
  const rightBar = geometry.fixed + geometry.right;
  return {
    leftBar,
    leftSpacer: Math.max(leftBar, geometry.fixed + CODE_PADDING_PX + content.left),
    rightBar,
    rightSpacer: Math.max(rightBar, geometry.fixed + CODE_PADDING_PX + content.right),
  };
};

/** One split code column's width before the table is measured, as a `calc()` (see `splitGeometry`). */
const splitCodeWidth = (percent: number, blameOpen: boolean, moveLane: boolean): string =>
  `calc((100% - ${splitFixedTotal(blameOpen, moveLane)}px) * ${percent / 100})`;

/**
 * Tracks the width available to a split table via `ResizeObserver`, and hands
 * back a callback ref to plant on the table's block-level wrapper
 * (`.diff-table-wrap`) — deliberately NOT on the `<table>` itself.
 *
 * Why this exists: `SplitColgroup` used to size the two code `<col>`s with a
 * `calc()` string alone (recomputed from `ratio` on every drag frame). That
 * works for the FIRST paint, but real browsers (confirmed in Chrome) do not
 * re-run the fixed-table-layout column-width algorithm when an existing
 * `<col>`'s `width` is reassigned to a NEW `calc()` value — the column
 * silently keeps its previously resolved width. Reassigning to a plain
 * length (`px` or bare `%`) DOES re-trigger it. That's the actual "the
 * divider moved but the columns didn't resize" bug: the handle's own `left`
 * is a plain `calc()` on a normal block element (unaffected — this quirk is
 * specific to table column sizing), so IT visibly tracked the drag, while the
 * colgroup silently didn't. Once this hook has measured for real,
 * `SplitColgroup` switches to plain `px` widths computed from that measurement
 * — every later ratio change is then a plain-px reassignment, which browsers
 * do relayout. Until the first measurement lands (an async `ResizeObserver`
 * callback), it falls back to the original `calc()` string; that fallback is
 * only ever a STATIC first paint, never a later reassignment, so it isn't
 * exposed to the bug.
 *
 * Why the wrapper and not the table: with `table-layout: fixed`, a table's
 * used width is the LARGER of its `width` property (100% here) and the sum of
 * its column widths. Once the colgroup is in plain px, the columns themselves
 * pin the table's width — so when the containing panel shrinks (say a new
 * dockview split panel opens), the table does NOT shrink with it, an observer
 * planted on the table never fires, and the stale px columns keep the table
 * overflowing its panel forever (the old "half the pane slides under its
 * neighbour" bug). The wrapper is a plain block element whose width always
 * tracks the panel, so observing IT breaks that feedback loop: panel resize →
 * wrapper resize → fresh measurement → columns recomputed at the SAME ratio →
 * table matches its panel again.
 *
 * No `typeof ResizeObserver === "undefined"` fallback: every real browser
 * this app targets has had it for years, and `test/setup.ts` installs a
 * no-op stand-in for jsdom unconditionally (every test file gets it via
 * `setupFiles`) — a branch for its absence is unreachable in both, and if it
 * WERE ever reached, `node.getBoundingClientRect().width` is always exactly
 * `0` in jsdom, which would zero out `tableWidthPx` and, via `SplitColgroup`,
 * the code columns themselves.
 */
/**
 * How long the width has to hold still before React is told about it. A drag
 * produces one `ResizeObserver` callback per frame; each one paints
 * imperatively via `apply`, and only the last one of a gesture commits to
 * state. See the note on `apply` for why that split exists.
 */
const WIDTH_SETTLE_MS = 100;

export const useSplitTableWidth = (
  /**
   * Paints a new width straight to the DOM, synchronously, inside the
   * `ResizeObserver` callback.
   *
   * This is the whole point of the hook's shape. A folder document mounts one
   * of these per section, and a sidebar or dockview drag changes every one of
   * their wrappers on every frame — so a `setState` per callback was N React
   * renders per frame, each re-reconciling a whole diff table, plus (until this
   * refactor) N forced layout reads and N scroll corrections on top. Those
   * renders are SELF-originated, so no amount of memoizing the tree above
   * removes them; the width has to stop being React state on the hot path.
   *
   * Writing plain px from here is also the spec-compliant path for the
   * documented Chromium quirk below: a reassignment to a plain length is
   * exactly what re-triggers fixed-table column layout.
   */
  apply: (widthPx: number) => void,
): {
  wrapRef: (node: HTMLDivElement | null) => void;
  tableWidthPx: number | null;
} => {
  const paneWidth = useContext(PaneWidthContext);
  const [tableWidthPx, setTableWidthPx] = useState<number | null>(() => paneWidth.current);
  const wrapNodeRef = useRef<HTMLDivElement | null>(null);
  const stopObserving = useRef<(() => void) | null>(null);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  // The last width actually painted, and the committed one, both readable from
  // inside the observer callback without re-subscribing it.
  const painted = useRef<number | null>(null);
  const committed = useRef<number | null>(tableWidthPx);
  committed.current = tableWidthPx;
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useCallback((width: number): void => {
    if (width <= 0 || width === painted.current) return;
    painted.current = width;
    // Paint first, always synchronously: the DOM is the authority mid-gesture.
    applyRef.current(width);
    if (committed.current === null) {
      // The FIRST measurement must reach React right away — it is what flips
      // `SplitColgroup` out of its `calc()` fallback and into the px path, and
      // until it lands a re-render would overwrite the px we just painted.
      setTableWidthPx(width);
      return;
    }
    // Afterwards, coalesce. A render that slips in mid-gesture renders a width
    // at most one settle-window stale, and the next observer callback repaints
    // over it, so this is self-healing rather than a source of drift.
    if (settle.current) clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      settle.current = null;
      setTableWidthPx(painted.current);
    }, WIDTH_SETTLE_MS);
  }, []);

  // No synchronous first read: a layout read here ran mid-commit, once per
  // mounting section, forcing a layout the frame would then redo. The first
  // width is the pane's (seeded above); the ResizeObserver's first callback
  // (after layout, before paint) paints the section's exact width.

  const wrapRef = useMemo(
    () => (node: HTMLDivElement | null) => {
      wrapNodeRef.current = node;
      stopObserving.current?.();
      stopObserving.current = null;
      if (!node) return;
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width !== undefined) measure(width);
      });
      observer.observe(node);
      stopObserving.current = () => observer.disconnect();
    },
    [measure],
  );
  useEffect(
    () => () => {
      stopObserving.current?.();
      if (settle.current) clearTimeout(settle.current);
    },
    [],
  );
  return { wrapRef, tableWidthPx };
};

type SplitSideColumn = "gutter" | "code" | "blame";
type SplitColumn = SplitSideColumn | "lane";

/**
 * Split view's layout — the single definition of it: each side's columns, in
 * table order, and whether the move lane sits between them. The lane belongs
 * to neither side (no side's span or scrollbar covers it). A split table
 * without move arrows (the rendered Markdown diff) passes `moveLane: false`.
 * `SplitColgroup` renders it; rows that span a side (move markers, comment
 * rows) or the whole table count from it (`splitSpans`). `SplitRow` emits its
 * cells in the same order: the left `SplitCell`, the lane cell, the right
 * `SplitCell`.
 */
export type SplitLayout = {
  left: readonly SplitSideColumn[];
  lane: boolean;
  right: readonly SplitSideColumn[];
};

export const splitColumnLayout = (blameOpen: boolean, moveLane = true): SplitLayout => {
  const side: readonly SplitSideColumn[] = blameOpen
    ? ["blame", "gutter", "code"]
    : ["gutter", "code"];
  return { left: side, lane: moveLane, right: side };
};

/** A split layout's columns in table order: the left side's, the lane, the right side's. */
export const splitTableColumns = (layout: SplitLayout): readonly SplitColumn[] => [
  ...layout.left,
  ...(layout.lane ? (["lane"] as const) : []),
  ...layout.right,
];

/**
 * How many columns a split row spans: one side's (spanning rows give the lane
 * a cell of its own) and the whole table's.
 */
const splitSpans = (
  blameOpen: boolean,
  moveLane = true,
): { left: number; right: number; total: number } => {
  const layout = splitColumnLayout(blameOpen, moveLane);
  return {
    left: layout.left.length,
    right: layout.right.length,
    total: splitTableColumns(layout).length,
  };
};

/**
 * Split view's columns — fixed-width gutters (and blame columns), the move
 * lane between the sides, and two code columns
 * sized by `ratio` (left's share, 0–100; right gets the remainder) — so the
 * two halves are equal by default and stay put regardless of how long an
 * unbreakable line on either side is. Without this, table-layout's default
 * `auto` sizing lets one long line balloon its whole column (and, because the
 * OTHER column then starves for width, wraps its own lines far taller).
 *
 * Once the table's real width has been measured (`tableWidthPx`, from
 * `useSplitTableWidth`), the code columns are sized in plain px derived from
 * it instead of a `calc()` string — see that hook's comment for why a later
 * `calc()` reassignment alone doesn't reliably resize a fixed-layout table's
 * columns in real browsers.
 *
 * Renders `splitColumnLayout`, so the columns and the counts rows span by
 * come from one definition.
 */
export const SplitColgroup = ({
  ratio,
  tableWidthPx,
  blameOpen,
  moveLane = true,
  colgroupRef,
}: {
  ratio: number;
  tableWidthPx: number | null;
  blameOpen?: boolean;
  /** Whether the table has the move lane between its sides (`splitColumnLayout`). */
  moveLane?: boolean;
  /** Handed to `paintSplitWidth`, which rewrites these same `<col>` widths in
   * plain px on every resize frame without going through React. */
  colgroupRef?: RefObject<HTMLTableColElement | null>;
}): ReactNode => {
  const blame = Boolean(blameOpen);
  let leftCode: number | string;
  let rightCode: number | string;
  if (tableWidthPx !== null) {
    ({ left: leftCode, right: rightCode } = splitGeometry(tableWidthPx, ratio, blame, moveLane));
  } else {
    leftCode = splitCodeWidth(ratio, blame, moveLane);
    rightCode = splitCodeWidth(100 - ratio, blame, moveLane);
  }
  const layout = splitColumnLayout(blame, moveLane);
  const width = (column: SplitSideColumn, code: number | string): number | string =>
    column === "code" ? code : fixedColumnWidth(column);
  return (
    <colgroup ref={colgroupRef}>
      {layout.left.map((column) => (
        <col key={`left-${column}`} style={{ width: width(column, leftCode) }} />
      ))}
      {layout.lane && <col key="lane" style={{ width: MOVE_LANE_WIDTH }} />}
      {layout.right.map((column) => (
        <col key={`right-${column}`} style={{ width: width(column, rightCode) }} />
      ))}
    </colgroup>
  );
};

type UnifiedColumn = "blame" | "gutter" | "lane" | "code";

/**
 * Unified view's columns, in table order — the single definition of the
 * unified layout, as `splitColumnLayout` is split's: an optional blame gutter,
 * two line-number gutters (one in split view's one-column table for a one-sided
 * file, `oneColumn`),
 * the move lane (`moveLane`: two-sided files only, whichever view) and one
 * flexible code column. `UnifiedColgroup` renders it, `UnifiedRow` emits its
 * cells in the same order, and full-width rows span `.length` of it.
 */
const unifiedColumnLayout = (
  blameOpen: boolean,
  oneColumn: boolean,
  moveLane: boolean,
): readonly UnifiedColumn[] => [
  ...(blameOpen ? (["blame"] as const) : []),
  "gutter",
  ...(oneColumn ? [] : (["gutter"] as const)),
  ...(moveLane ? (["lane"] as const) : []),
  "code",
];

/** A fixed (non-code) column's width, in px. */
const fixedColumnWidth = (column: Exclude<SplitColumn | UnifiedColumn, "code">): number =>
  column === "gutter" ? GUTTER_WIDTH : column === "blame" ? BLAME_GUTTER_WIDTH : MOVE_LANE_WIDTH;

/** The total width of a unified layout's fixed (non-code) columns, in px. */
const unifiedFixedWidth = (columns: readonly UnifiedColumn[]): number => {
  let fixed = 0;
  for (const column of columns) if (column !== "code") fixed += fixedColumnWidth(column);
  return fixed;
};

/** Unified view's columns (`unifiedColumnLayout`): fixed widths, and the code column takes the rest. */
export const UnifiedColgroup = ({
  blameOpen,
  oneSided,
  moveLane,
}: {
  blameOpen?: boolean;
  oneSided?: OneSided | null;
  /** Whether the file is two-sided, so has the move lane (`unifiedColumnLayout`). */
  moveLane: boolean;
}): ReactNode => {
  const layout = unifiedColumnLayout(Boolean(blameOpen), Boolean(oneSided), moveLane);
  const fixed = unifiedFixedWidth(layout);
  return (
    <colgroup>
      {layout.map((column, index) => (
        <col
          key={index}
          style={{
            width: column === "code" ? `calc(100% - ${fixed}px)` : fixedColumnWidth(column),
          }}
        />
      ))}
    </colgroup>
  );
};

/**
 * The drag handle on the split boundary. Dragging rebalances the two code
 * columns (clamped to 10/90 so neither can vanish); double-click resets to
 * 50/50. Ratio state is local to the hosting `FileDiffBody` — a per-pane,
 * per-file session preference, not persisted.
 */
/**
 * The handle's resting offset: the split boundary, as a percentage `calc()` so
 * it keeps tracking the table's width without JS.
 *
 * Shared by the render and by the end of a drag on purpose — the drag writes a
 * plain px offset while the pointer is down, and has to hand back exactly the
 * string React would have rendered, or the two disagree about where the handle
 * lives.
 */
const splitHandleLeft = (ratio: number, blameOpen: boolean, moveLane: boolean): string => {
  // The boundary: the left side's fixed columns, then its code share — the
  // left code column's right edge, so the move lane sits just past it.
  return `calc(${splitFixedWidth(blameOpen)}px + (100% - ${splitFixedTotal(blameOpen, moveLane)}px) * ${ratio / 100})`;
};

export const SplitResizeHandle = ({
  ratio,
  blameOpen = false,
  moveLane = true,
  onLiveRatio,
  onChange,
  onReset,
}: {
  ratio: number;
  /** Whether each side has a blame column before its gutter (`splitGeometry`). */
  blameOpen?: boolean;
  /** Whether the table has the move lane between its sides (`splitColumnLayout`). */
  moveLane?: boolean;
  /**
   * Paints a mid-drag ratio straight to the DOM (see `paintSplitRatio`).
   * Called at most once per animation frame.
   */
  onLiveRatio: (ratio: number) => void;
  /** Commits the gesture's final ratio to React state, once. */
  onChange: (ratio: number) => void;
  onReset: () => void;
}): ReactNode => {
  // The drag re-wraps every line on both sides: a layout intent. The press
  // opens it; every painted frame and the release extend it without aligning
  // there, because the frame's column widths have not been laid out yet (a
  // read now would force a synchronous layout every frame). The re-wrap is
  // aligned when the pane's resize observer sees it, after layout. Only
  // `scrollTop` is written; no React state changes mid-drag.
  const reader = useContext(ReaderPlaceContext);
  // The current drag's document-level listener teardown, if a drag is live —
  // also called on unmount, so switching files (e.g. `j`/`k`) mid-drag can't
  // leak listeners that would otherwise sit until a pointerup that may never
  // arrive for THIS drag.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    // The handle is a sibling of the table (both direct children of
    // `.diff-table-wrap`), not a descendant of it — `closest` won't reach it.
    const table = event.currentTarget.parentElement?.querySelector("table");
    if (!table) return;
    event.preventDefault();
    // Not implemented in jsdom (the test environment) — real browsers always
    // have it, but the drag still works fine without it either way.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    endDrag.current?.(); // a stray previous drag's listeners, just in case
    const self = event.currentTarget;
    /**
     * Measured ONCE for the whole gesture. The table's box cannot move while
     * its own columns are being rebalanced — the drag changes how the width is
     * divided, not the width itself — and reading it per `pointermove` meant
     * reading layout that the previous move had just dirtied: a forced
     * synchronous reflow on every pointer event, over a table that can be
     * thousands of rows tall.
     */
    const rect = table.getBoundingClientRect();
    const fixed = splitFixedWidth(blameOpen);
    const usable = rect.width - splitFixedTotal(blameOpen, moveLane);
    if (usable <= 0) return;
    const dragPointer = event.pointerId;
    /**
     * Where the press landed. The divider follows the pointer's DISPLACEMENT from here, never its
     * absolute x: the handle's strip lies wholly left of the boundary beside the move lane (and
     * straddles it elsewhere), so the press is a few px off the boundary, and taking the absolute x
     * as the boundary made the divider jump by that offset on the first move.
     */
    const startX = event.clientX;
    const startRatio = ratio;
    reader?.hold(LAYOUT_CORRECTION_MS);
    let latest = ratio;
    let frame: number | null = null;
    /**
     * Whether the pointer actually moved the divider.
     *
     * A press with no movement is a CLICK — every click, and so both halves of
     * a double-click — and must leave the handle completely alone. The release
     * path used to run regardless, which is what broke the divider (see `end`).
     *
     * Keyed off the MOVE, not off the rAF paint: a drag can be released in the
     * same frame it started (a quick flick), and gating on the paint would
     * silently discard it.
     */
    let moved = false;
    const canRaf = typeof requestAnimationFrame !== "undefined";
    const flush = (): void => {
      frame = null;
      onLiveRatio(latest);
      // A plain px offset while the pointer is down, so the handle tracks it
      // without a React render.
      self.style.left = `${fixed + usable * (latest / 100)}px`;
      reader?.extend(LAYOUT_CORRECTION_MS);
    };
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== dragPointer) return;
      const next = Math.min(
        90,
        Math.max(10, startRatio + ((moveEvent.clientX - startX) / usable) * 100),
      );
      if (next === latest) return;
      latest = next;
      moved = true;
      if (!canRaf) {
        flush();
        return;
      }
      // One paint per frame: a high-rate pointer delivers several moves per
      // frame, and every paint past the first in a frame is invisible work.
      if (frame === null) frame = requestAnimationFrame(flush);
    };
    const end = (endEvent?: PointerEvent): void => {
      if (endEvent && endEvent.pointerId !== dragPointer) return;
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      endDrag.current = null;
      if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(frame);
        frame = null;
      }
      // Nothing moved: this was a click, not a drag. Leave both the DOM and
      // React state untouched — the double-click reset is what a click pair is
      // for.
      if (!moved) return;
      /**
       * Hand the inline offset back to the percentage form React renders,
       * rather than REMOVING it.
       *
       * Removing it looked equivalent and was not: React only writes a style
       * property when the rendered value changes, so after a release that
       * commits the ratio it already had, React never re-applied its
       * `style={{ left }}` and the handle was left with no `left` at all. It
       * then fell back to `auto` — computed `0px` — and sat at the far left
       * edge of the wrapper, hundreds of px from the divider, where it could
       * never be grabbed again. A single click was enough to trigger it, and
       * double-clicking could not recover because resetting to a ratio that is
       * already 50 is likewise a no-op for React.
       */
      self.style.left = splitHandleLeft(latest, blameOpen, moveLane);
      onChange(latest);
      reader?.extend(LAYOUT_CORRECTION_MS);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", end);
    // A mid-drag pointercancel (e.g. the OS/browser reclaims the pointer —
    // touch scroll takeover, a system gesture) must end the drag exactly
    // like pointerup, or the listeners (and the drag) would otherwise hang
    // around indefinitely.
    document.addEventListener("pointercancel", end);
    endDrag.current = end;
  };
  const SPLIT_KEY_STEP = 2;
  return (
    <Tooltip content="Drag to resize the split (double-click to reset to 50/50)">
      <div
        className="split-resize-handle"
        // Its strip ends at the lane instead of straddling the boundary (diff-canvas.css).
        data-beside-lane={moveLane ? "" : undefined}
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={Math.round(ratio)}
        aria-valuemin={10}
        aria-valuemax={90}
        tabIndex={0}
        style={{ left: splitHandleLeft(ratio, blameOpen, moveLane) }}
        aria-label="Drag to resize the split"
        onPointerDown={onPointerDown}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          let next: number | null = null;
          if (event.key === "ArrowLeft") next = Math.max(10, ratio - SPLIT_KEY_STEP);
          else if (event.key === "ArrowRight") next = Math.min(90, ratio + SPLIT_KEY_STEP);
          else if (event.key === "Home") next = 10;
          else if (event.key === "End") next = 90;
          if (next === null) return;
          event.preventDefault();
          event.stopPropagation();
          // Open the layout-intent window BEFORE mutating column widths (AGENTS.md §3.1 #1 & #4).
          reader?.hold(LAYOUT_CORRECTION_MS);
          event.currentTarget.style.left = splitHandleLeft(next, blameOpen, moveLane);
          onChange(next);
        }}
        onDoubleClick={() => {
          onReset();
          // Resetting to 50/50 re-wraps both sides just as a drag does.
          reader?.extend(LAYOUT_CORRECTION_MS);
        }}
      />
    </Tooltip>
  );
};

/**
 * Whether `path`'s diff is currently gated behind a "Load diff" button:
 * large (by churn) or generated files collapse by default (see
 * `lib/largeDiff.ts`) until loaded for this tab's session. The classification
 * reads the scope's `FileView` churn, so no diff fetch is needed to decide.
 */
export const useLargeDiffGate = (
  path: string | null,
  sessionProp?: SessionPayload,
  filesOverride?: readonly FileView[],
): { reason: CollapseReason; collapsed: boolean } => {
  const consumerSession = useConsumerSession();
  const session = sessionProp ?? consumerSession;
  const scope = useUi((state) => state.scope);
  const loadedLargeDiffs = useUi((state) => state.loadedLargeDiffs);
  return useMemo(
    () => largeDiffGate(session, scope, path, loadedLargeDiffs, filesOverride),
    [session, scope, path, loadedLargeDiffs, filesOverride],
  );
};

export interface CollapsedSummaryCounts {
  annotations: number;
  dependencies: number;
  alerts: number;
  annotationItems: readonly AnnotationEvidencePayload[];
  dependencyItems: readonly DependencyChangeItem[];
}

/**
 * A dependency entry's name and version, for lists with no code beside the
 * chip (the collapsed summary, the "not in this view" block): on a diff row
 * the line itself names the package.
 */
const DependencyEntryName = ({ item }: { item: DependencyChangeItem }): ReactNode => (
  <span>
    {item.displayName}
    {item.version ? ` ${item.version}` : ""}
  </span>
);

const CollapsedFileSummary = ({ path }: { path: string }): ReactNode => {
  const { list, counts } = useFileAnnotations(path);
  const ciLoading = useCiAnnotationsLoading();

  if (!counts.hasSummary) return null;

  const summaryParts: string[] = [];
  if (counts.annotations > 0) {
    summaryParts.push(`${counts.annotations} CI annotation${plural(counts.annotations)}`);
  }
  if (counts.findings > 0) {
    summaryParts.push(dependencyFindingsText(counts.findings, counts.alerts));
  }
  const summaryText =
    summaryParts.length > 0 ? `${summaryParts.join(" · ")} on this file` : "File annotations";

  return (
    <details data-unplaced-threads="" data-collapsed-summary="" className={unplacedThreadsClass}>
      <summary>
        {summaryText}
        {ciLoading && (
          <>
            {" · "}
            <span
              data-unplaced-pending=""
              className={unplacedPendingClass}
              role="status"
              aria-live="polite"
            >
              <Spinner size="sm" />
              Loading more checks…
            </span>
          </>
        )}
      </summary>
      {list.map((entry) => {
        if (entry.kind === "ci") {
          return (
            <PlaceItem
              key={entry.item.annotation.id}
              data-unplaced-thread=""
              className={unplacedThreadClass}
            >
              <div data-unplaced-reason="" className={unplacedReasonClass}>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => jumpToAnnotation(entry.item.annotation)}
                >
                  {entry.label}
                </Button>
              </div>
              <AnnotationCard
                annotation={entry.item.annotation}
                provenance={entry.item.provenance}
                sourceRev={entry.item.sourceRev}
              />
            </PlaceItem>
          );
        }
        return (
          <PlaceItem key={entry.item.id} data-unplaced-thread="" className={unplacedThreadClass}>
            <div data-unplaced-reason="" className={unplacedReasonClass}>
              <Button variant="ghost" size="sm" onClick={() => jumpToDependencyItem(entry.item)}>
                {entry.label}
              </Button>{" "}
              <DependencyEntryName item={entry.item} /> <DependencyChip item={entry.item} />
            </div>
          </PlaceItem>
        );
      })}
      {counts.quiet > 0 && (
        <div className={unplacedThreadClass}>
          <p className={unplacedThreadsNoteClass}>
            {counts.quiet} other package{plural(counts.quiet)} changed, no findings
          </p>
        </div>
      )}
      {counts.unchecked > 0 && (
        <div className={unplacedThreadClass}>
          <p className={unplacedThreadsNoteClass}>
            {counts.unchecked} package{plural(counts.unchecked)} could not be checked
          </p>
        </div>
      )}
    </details>
  );
};

/**
 * The collapsed placeholder a large/generated diff shows instead of its
 * table — GitHub's "Large diffs are not rendered by default" bar. Loading is
 * per-file session state, so the diff stays rendered for the rest of the tab.
 */
const LargeDiffGate = ({
  path,
  reason,
}: {
  path: string;
  reason: Exclude<CollapseReason, null>;
}): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "block" });
  const { counts } = useFileAnnotations(path);
  const annotations = counts.annotations;
  const dependencies = counts.findings;
  const alerts = counts.alerts;
  const isPending = counts.pending;

  const queryClient = useQueryClient();
  let countsText = "";
  if (isPending) {
    countsText = " · checking dependencies…";
  } else {
    if (annotations > 0) {
      countsText += ` · ${annotations} CI annotation${plural(annotations)}`;
    }
    if (dependencies > 0) {
      countsText += ` · ${dependencyFindingsText(dependencies, alerts)}`;
    }
  }

  return (
    <div data-large-diff-gate="" className={largeDiffGateClass} ref={ref}>
      <span>
        {reason === "generated"
          ? "Generated file — not rendered by default."
          : "Large diffs are not rendered by default."}
        {countsText}
      </span>{" "}
      <Button
        onClick={() => loadLargeDiff(path)}
        onMouseEnter={() => {
          const { pr, scope, hideWhitespace } = useUi.getState();
          if (pr) {
            const session = cachedSession(queryClient, pr);
            void prefetchDiff(
              pr,
              session?.snapshotId ?? "unbound",
              scope,
              path,
              effectiveContext(useUi.getState()),
              hideWhitespace,
            );
          }
        }}
      >
        Load diff
      </Button>
    </div>
  );
};

/**
 * `memo` + the cached `fileInScope` lookup are both load-bearing: this banner is
 * rendered by EVERY `FileDiffBody` return path, so in the folder view it exists
 * once per mounted section. It used to scan the whole scope's file list on every
 * render with no memo of any kind — O(sections x files) per render pass, and in
 * "View all" the list is the entire PR.
 */
const RevertedFileBanner = memo(function RevertedFileBanner({
  path,
  session,
}: {
  path: string;
  session?: SessionWithRanges;
}): ReactNode {
  const scope = useUi((state) => state.scope);
  const file = session ? fileInScope(session, scope, path) : null;
  if (file?.survivesToHead !== false) return null;
  return (
    <div
      data-scope-context-banner=""
      className={scopeContextBannerRecipe({ reverted: true })}
      role="status"
    >
      <span>
        <TriangleAlert
          size={14}
          className={cx(inlineIconClass, markIconClass)}
          aria-hidden="true"
        />
        <strong>This file was reverted or deleted in a later commit</strong> and will not be in the
        final PR.
      </span>
    </div>
  );
});

/**
 * While whitespace is hidden, says so on a file where indentation is syntax
 * (Python, YAML, Makefiles...): the server hid only its trailing whitespace
 * there (`DiffFile.whitespace`), so its indentation changes still show.
 */
const IndentationKeptNote = (): ReactNode => (
  <div data-scope-context-banner="" className={scopeContextBannerRecipe()} role="note">
    <span>
      Indentation is significant in this file, so indentation changes still show while whitespace is
      hidden.
    </span>
  </div>
);

export const ModeChangedNote = ({
  oldMode,
  newMode,
}: {
  oldMode: string;
  newMode: string;
}): ReactNode => {
  let suffix = "";
  if (oldMode === "100644" && newMode === "100755") {
    suffix = " · now executable";
  } else if (oldMode === "100755" && newMode === "100644") {
    suffix = " · no longer executable";
  }
  return (
    <div data-scope-context-banner="" className={scopeContextBannerRecipe()} role="note">
      <span>{`File mode changed from ${oldMode} to ${newMode}${suffix}`}</span>
    </div>
  );
};

/**
 * On a file whose replay conflicted with the base (`DiffFile.replayConflict`,
 * design 2026-10-01): its left side is the scope's own version of the file,
 * so it may show base changes the author merged. Other files merged cleanly.
 */
const ReplayConflictNote = ({ session }: { session?: SessionWithRanges }): ReactNode => {
  const scope = useUi((state) => state.scope);
  const base = session?.pr?.baseRefName ?? "the base branch";
  const kind = parseScope(scope)?.kind;
  const version =
    kind === "since"
      ? "your reviewed version"
      : kind === "commit" || sessionHasCommit(session, scope)
        ? "its version before this commit"
        : "its version before this range";
  return (
    <div data-scope-context-banner="" className={scopeContextBannerRecipe()} role="note">
      <span>
        This file conflicted with {base} when this view was replayed onto it, so it is compared from{" "}
        {version}. It may include changes from {base} that the author merged.
      </span>
    </div>
  );
};

const measureWidestSplitSides = (wrapEl: HTMLElement | null): { left: number; right: number } => {
  if (!wrapEl) return { left: 0, right: 0 };
  const widestOf = (selector: string): number => {
    const bodies = wrapEl.querySelectorAll<HTMLElement>(selector);
    const longest: HTMLElement[] = [];
    let shortestKept = -1;
    for (const el of bodies) {
      const len = el.textContent?.length ?? 0;
      if (longest.length < WIDEST_LINE_SAMPLE) {
        longest.push(el);
        if (longest.length === WIDEST_LINE_SAMPLE) {
          longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
          shortestKept = longest[WIDEST_LINE_SAMPLE - 1]?.textContent?.length ?? -1;
        }
        continue;
      }
      if (len <= shortestKept) continue;
      longest[WIDEST_LINE_SAMPLE - 1] = el;
      longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
      shortestKept = longest[WIDEST_LINE_SAMPLE - 1]?.textContent?.length ?? -1;
    }
    let widest = 0;
    for (const el of longest) {
      const sw = el.scrollWidth;
      if (sw > widest) widest = sw;
    }
    return widest;
  };
  return {
    left: widestOf("td.code.left .code-body, td.code[data-side='LEFT'] .code-body"),
    right: widestOf("td.code.right .code-body, td.code[data-side='RIGHT'] .code-body"),
  };
};

const useDiffTableGeometry = ({
  file,
  view,
  wrap,
  oneSided,
  effective,
  blameGutterOpen,
}: {
  file: DiffFile | null;
  view: LayoutViewMode;
  wrap: boolean;
  oneSided: OneSided | null;
  effective: LayoutViewMode;
  blameGutterOpen: boolean;
}) => {
  // Not persisted — a lightweight per-pane, per-file preference (see
  // `SplitResizeHandle`); resets to 50/50 whenever this body remounts.
  const [splitRatio, setSplitRatio] = useState(50);
  const splitTableRef = useRef<HTMLTableElement | null>(null);
  useSplitSelectionIsolation(splitTableRef, effective === "split");
  // Called unconditionally (rules of hooks) even though the table itself is
  // reached by only some of the early returns below — the gated-then-loaded
  // path in particular remounts the table fresh once `loadLargeDiff` lifts
  // the gate, and this hook's callback ref re-measures it from scratch then.
  const wrapContainerRef = useRef<HTMLDivElement | null>(null);
  // The table wrap is a block of the place keeper: in the single-file view it
  // is what holds the rows, beside the banners and threads above it.
  usePlaceBlock(wrapContainerRef, { kind: "block" });
  const leftScrollbarRef = useRef<HTMLDivElement | null>(null);
  const rightScrollbarRef = useRef<HTMLDivElement | null>(null);
  const colgroupRef = useRef<HTMLTableColElement | null>(null);
  const [splitContentWidths, setSplitContentWidths] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  // Everything the imperative width paint needs that lives in React state, so
  // the paint can read the CURRENT values without the observer callback having
  // to be torn down and re-subscribed whenever one of them changes.
  const paintInputs = useRef({ blameOpen: blameGutterOpen, view: effective });
  paintInputs.current = { blameOpen: blameGutterOpen, view: effective };
  const ratioRef = useRef(splitRatio);
  const draggingRatioRef = useRef(false);
  if (!draggingRatioRef.current) ratioRef.current = splitRatio;
  const lastPaintedWidthRef = useRef<number | null>(null);
  const contentWidthsRef = useRef(splitContentWidths);
  contentWidthsRef.current = splitContentWidths;

  const paintSplitWidth = useCallback((widthPx: number): void => {
    wrapContainerRef.current?.style.setProperty("--diff-pane-width", `${widthPx}px`);
    const { blameOpen, view: currentView } = paintInputs.current;
    const ratio = ratioRef.current;
    if (currentView !== "split") return;
    lastPaintedWidthRef.current = widthPx;
    // The same geometry `SplitColgroup` and the rendered scrollbars read.
    const geometry = splitGeometry(widthPx, ratio, blameOpen);
    const { left, right } = geometry;
    const cols = colgroupRef.current?.children;
    if (cols) {
      // The code columns' places in the order `SplitColgroup` emits.
      const columns = splitTableColumns(splitColumnLayout(blameOpen));
      const leftCol = cols[columns.indexOf("code")];
      const rightCol = cols[columns.lastIndexOf("code")];
      if (leftCol instanceof HTMLElement) leftCol.style.width = `${left}px`;
      if (rightCol instanceof HTMLElement) rightCol.style.width = `${right}px`;
    }
    const leftBar = leftScrollbarRef.current;
    const rightBar = rightScrollbarRef.current;
    const bars = splitScrollbarWidths(geometry, contentWidthsRef.current);
    if (leftBar) {
      leftBar.style.width = `${bars.leftBar}px`;
      const spacer = leftBar.firstElementChild;
      if (spacer instanceof HTMLElement) spacer.style.width = `${bars.leftSpacer}px`;
    }
    if (rightBar) {
      rightBar.style.width = `${bars.rightBar}px`;
      const spacer = rightBar.firstElementChild;
      if (spacer instanceof HTMLElement) spacer.style.width = `${bars.rightSpacer}px`;
    }
  }, []);

  const { wrapRef, tableWidthPx } = useSplitTableWidth(paintSplitWidth);
  const [charPx, setCharPx] = useState<number | null>(cachedMonoCharPx);
  useEffect(() => {
    if (charPx !== null || tableWidthPx === null || !splitTableRef.current) return;
    const measured = monoCharPx(getComputedStyle(splitTableRef.current).font);
    if (measured !== null) setCharPx(measured);
  });
  const wrapChars = useMemo(
    () =>
      wrap && charPx !== null && tableWidthPx !== null
        ? wrapCharsFor({
            tableWidthPx,
            blameOpen: blameGutterOpen,
            splitRatio,
            charPx,
            view,
            oneSided: Boolean(oneSided),
          })
        : null,
    [wrap, charPx, tableWidthPx, blameGutterOpen, splitRatio, view, oneSided],
  );

  const paintSplitRatio = useCallback(
    (ratio: number): void => {
      draggingRatioRef.current = true;
      ratioRef.current = ratio;
      const width = lastPaintedWidthRef.current;
      if (width !== null) paintSplitWidth(width);
    },
    [paintSplitWidth],
  );

  const commitSplitRatio = useCallback(
    (ratio: number): void => {
      draggingRatioRef.current = false;
      ratioRef.current = ratio;
      const width = lastPaintedWidthRef.current;
      if (width !== null) paintSplitWidth(width);
      setSplitRatio(ratio);
    },
    [paintSplitWidth],
  );

  const scrollbarWidths = splitScrollbarWidths(
    splitGeometry(tableWidthPx ?? 800, splitRatio, blameGutterOpen),
    splitContentWidths,
  );

  const setCombinedWrapRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapContainerRef.current = node;
      if (node && tableWidthPx !== null) {
        node.style.setProperty("--diff-pane-width", `${tableWidthPx}px`);
      }
      wrapRef(node);
    },
    [wrapRef, tableWidthPx],
  );

  useLayoutEffect(() => {
    if (effective !== "split" || wrap) return;
    const { left: maxLeft, right: maxRight } = measureWidestSplitSides(wrapContainerRef.current);
    setSplitContentWidths((prev) =>
      prev.left === maxLeft && prev.right === maxRight ? prev : { left: maxLeft, right: maxRight },
    );
  }, [file, effective, wrap]);

  return {
    splitRatio,
    splitTableRef,
    wrapContainerRef,
    leftScrollbarRef,
    rightScrollbarRef,
    colgroupRef,
    splitContentWidths,
    tableWidthPx,
    wrapChars,
    paintSplitRatio,
    commitSplitRatio,
    scrollbarWidths,
    setCombinedWrapRef,
  };
};

interface DiffTableDataAttrs {
  "data-panel-id"?: string;
  "data-repo"?: string;
  "data-commit"?: string;
  "data-parent"?: string;
}

/**
 * For standalone `.mmd`/`.mermaid` files in Rendered mode, renders
 * `<MermaidDiffView>` and automatically reveals the underlying raw diff table
 * beneath it whenever line-level feedback (placed threads, drafts, notes, CI
 * annotations) or source-line navigation/Find/selection targets this file —
 * without mutating the user's persisted `mermaidDiffMode`.
 */
const MermaidRenderedWithFeedback = ({
  path,
  file,
  revs,
  canToggleRaw,
  noteGroups,
  children,
}: {
  path: string;
  file: DiffFile;
  revs: DiffResponse["revs"];
  canToggleRaw: boolean;
  noteGroups: Map<string, NotePayload[]>;
  children: ReactNode;
}): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const isCommit = surface.kind === "commit";
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const placements = useContext(PlacementsContext);
  const draftPlacements = useContext(DraftPlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);

  const docKey = `${pane}\0${path}\0${revs.left}\0${revs.right}`;
  const [retainedDoc, setRetainedDoc] = useState<string | null>(null);

  const { needsSourceUi, hasLineTarget } = useUi(
    useShallow((state) => {
      const isActivePane = isCommit
        ? state.activeCommit !== null && state.commitActiveSurface === "diff"
        : panelId
          ? state.panels.active === panelId
          : true;
      const isTargetPath =
        state.dir === null ||
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path;
      const restoreMatch =
        isActivePane &&
        !isCommit &&
        ((state.restorePin !== null &&
          state.restorePin.panelId === pane &&
          state.restorePin.path === path) ||
          (state.revealRequest !== null &&
            state.revealRequest.panelId === pane &&
            state.revealRequest.path === path &&
            state.revealRequest.target !== undefined));
      if (restoreMatch) return { needsSourceUi: true, hasLineTarget: true };
      if (state.find[pane]?.open) return { needsSourceUi: true, hasLineTarget: false };
      if (state.lineSelection?.path === path) {
        return { needsSourceUi: true, hasLineTarget: false };
      }
      if (isActivePane && isTargetPath) {
        if (state.focusLine || state.flashLine) {
          return { needsSourceUi: true, hasLineTarget: true };
        }
        if (state.noteForm) return { needsSourceUi: true, hasLineTarget: false };
        if (
          state.composer &&
          (state.composer.path === null ||
            state.composer.path === undefined ||
            state.composer.path === path)
        ) {
          return { needsSourceUi: true, hasLineTarget: false };
        }
      }
      return { needsSourceUi: false, hasLineTarget: false };
    }),
  );

  // A line the reader was taken to, or focused, stays on screen when that state is cleared: the
  // restorePin/revealRequest once acknowledged, the focused line once another pane is active.
  useEffect(() => {
    if (hasLineTarget) {
      setRetainedDoc(docKey);
    }
  }, [hasLineTarget, docKey]);

  const hasLineFeedback =
    placements.groups.size > 0 ||
    draftPlacements.groups.size > 0 ||
    annotationPlacements.groups.size > 0 ||
    annotationPlacements.ranges.size > 0 ||
    noteGroups.size > 0;

  const showSourceBelow = hasLineFeedback || needsSourceUi || retainedDoc === docKey;

  const handleSelectSourceLine = useCallback(
    (side: Side, line: number) => {
      setRetainedDoc(docKey);
      void jumpToMermaidSourceLine(file, path, side, line);
    },
    [docKey, file, path],
  );

  return (
    <>
      <MermaidDiffView
        file={file}
        revs={revs}
        mermaidMode="rendered"
        onMermaidModeChange={canToggleRaw ? setMermaidMode : undefined}
        onSelectSourceLine={handleSelectSourceLine}
      />
      {showSourceBelow && children}
    </>
  );
};

const DiffFileContent = ({
  path,
  activeFile,
  diffRevs,
  rowIdentity,
  leftCommit,
  diffSource,
  scope,
  view,
  wrap,
  oneSided,
  effective,
  blameGutter,
  blameGutterOpen,
  markdownMode,
  svgMode,
  mermaidMode,
  isPlaceholderData,
  targetAnchor,
  loading,
  session,
  noteGroups,
  marksPayload,
  moveContextValue,
  banner,
  blameNote,
  moveStatusBanner,
  fileThreads,
  afterTable,
  tableDataAttrs,
  geometry,
}: {
  path: string;
  activeFile: DiffFile;
  diffRevs: DiffResponse["revs"];
  rowIdentity: { left: string; right: string; leftCommit: string | null } | null;
  leftCommit: string | null;
  diffSource: { response: DiffResponse; file: DiffFile } | null;
  scope: string;
  view: LayoutViewMode;
  wrap: boolean;
  oneSided: OneSided | null;
  effective: LayoutViewMode;
  blameGutter: BlameGutterState;
  blameGutterOpen: boolean;
  markdownMode: RenderedDiffViewMode;
  svgMode: RenderedDiffViewMode;
  mermaidMode: RenderedDiffViewMode;
  isPlaceholderData: boolean;
  targetAnchor?: string | null;
  loading: ReactNode;
  session?: SessionWithRanges;
  noteGroups: Map<string, NotePayload[]>;
  marksPayload?: MarksPayload;
  moveContextValue: MoveUI.MoveContextValue;
  banner: ReactNode;
  /** The blame column's failure notes: shown only by the view that draws the column (rows). */
  blameNote?: ReactNode;
  moveStatusBanner: ReactNode;
  fileThreads: ReactNode;
  afterTable?: ReactNode;
  tableDataAttrs?: DiffTableDataAttrs;
  geometry: ReturnType<typeof useDiffTableGeometry>;
}): ReactNode => {
  /** The row `RowModelHold` holds in place of those on screen, mounted for alignment to find. */
  const [heldRow, setHeldRow] = useState<string | null>(null);
  const {
    splitRatio,
    splitTableRef,
    wrapContainerRef,
    leftScrollbarRef,
    rightScrollbarRef,
    colgroupRef,
    tableWidthPx,
    wrapChars,
    paintSplitRatio,
    commitSplitRatio,
    scrollbarWidths,
    setCombinedWrapRef,
  } = geometry;

  const filePath = activeFile.path ?? activeFile.oldPath ?? activeFile.displayPath;
  const isSvg = isSvgFilename(filePath);
  const isMarkdown = isMarkdownFilename(filePath) && !activeFile.binary;
  const isMermaid = isMermaidFilename(filePath) && !activeFile.binary;
  const canToggleRaw =
    (isSvg || isMarkdown || isMermaid) && (!activeFile.binary || activeFile.hunks.length > 0);
  const rawToggleOnChange = isMarkdown ? setMarkdownMode : isMermaid ? setMermaidMode : setSvgMode;
  const rawToggleLabel = isMarkdown
    ? "Markdown diff view"
    : isMermaid
      ? "Mermaid diff view"
      : "SVG diff view";
  const hasModeChange = Boolean(
    activeFile.oldMode && activeFile.newMode && activeFile.oldMode !== activeFile.newMode,
  );
  const modeChangedNote = hasModeChange ? (
    <PlaceBlock>
      <ModeChangedNote oldMode={activeFile.oldMode!} newMode={activeFile.newMode!} />
    </PlaceBlock>
  ) : null;

  if (activeFile.status === "renamed" && !activeFile.binary && activeFile.hunks.length === 0) {
    if (isMarkdown && markdownMode === "rendered") {
      return (
        <BlameGutterContext.Provider value={blameGutter}>
          <FilePathContext.Provider value={path}>
            <RowRevsContext.Provider value={rowIdentity}>
              <MarkdownDiffView
                file={activeFile}
                revs={diffRevs}
                source={diffSource}
                scope={scope}
                path={path}
                targetAnchor={targetAnchor ?? null}
                loading={loading ?? DEFAULT_DIFF_LOADING}
                noteGroups={noteGroups}
                marksPayload={marksPayload}
                splitRatio={splitRatio}
                onSplitRatioChange={commitSplitRatio}
                onRenderedModeChange={setMarkdownMode}
                banner={banner}
                modeChangedNote={modeChangedNote}
                moveStatusBanner={moveStatusBanner}
                fileThreads={fileThreads}
              />
            </RowRevsContext.Provider>
          </FilePathContext.Provider>
        </BlameGutterContext.Provider>
      );
    }
    if (isMermaid && mermaidMode === "rendered") {
      return (
        <PlacementsProvider file={activeFile} revs={diffRevs}>
          {banner}
          {modeChangedNote}
          {moveStatusBanner}
          {fileThreads}
          <MermaidDiffView
            file={activeFile}
            revs={diffRevs}
            mermaidMode="rendered"
            onMermaidModeChange={canToggleRaw ? setMermaidMode : undefined}
          />
        </PlacementsProvider>
      );
    }
    if (isSvg && svgMode === "rendered") {
      return (
        <PlacementsProvider file={activeFile} revs={diffRevs}>
          {banner}
          {modeChangedNote}
          {moveStatusBanner}
          {fileThreads}
          <ImageDiffView
            file={activeFile}
            scope={scope}
            session={session}
            revs={diffRevs}
            svgMode="rendered"
            onSvgModeChange={canToggleRaw ? setSvgMode : undefined}
          />
        </PlacementsProvider>
      );
    }
    return (
      <PlacementsProvider file={activeFile} revs={diffRevs}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        {(isSvg || isMarkdown || isMermaid) && canToggleRaw && (
          <div className={renderedRawToolbarClass} data-rendered-raw-toolbar="">
            <Segmented<RenderedDiffViewMode>
              value="raw"
              onValueChange={rawToggleOnChange}
              options={RENDERED_VIEW_OPTIONS}
              size="mini"
              aria-label={rawToggleLabel}
            />
          </div>
        )}
        <EmptyState>
          <Text size="body" tone="muted">
            File renamed without changes
          </Text>
        </EmptyState>
      </PlacementsProvider>
    );
  }
  if (isMarkdown && markdownMode === "rendered") {
    return (
      <BlameGutterContext.Provider value={blameGutter}>
        <FilePathContext.Provider value={path}>
          <RowRevsContext.Provider value={rowIdentity}>
            <MarkdownDiffView
              file={activeFile}
              revs={diffRevs}
              source={diffSource}
              scope={scope}
              path={path}
              targetAnchor={targetAnchor ?? null}
              loading={loading ?? DEFAULT_DIFF_LOADING}
              noteGroups={noteGroups}
              marksPayload={marksPayload}
              splitRatio={splitRatio}
              onSplitRatioChange={commitSplitRatio}
              onRenderedModeChange={setMarkdownMode}
              banner={banner}
              modeChangedNote={modeChangedNote}
              moveStatusBanner={moveStatusBanner}
              fileThreads={fileThreads}
            />
          </RowRevsContext.Provider>
        </FilePathContext.Provider>
      </BlameGutterContext.Provider>
    );
  }
  if (isSvg && svgMode === "rendered") {
    return (
      <PlacementsProvider file={activeFile} revs={diffRevs}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        <ImageDiffView
          file={activeFile}
          scope={scope}
          session={session}
          revs={diffRevs}
          svgMode="rendered"
          onSvgModeChange={canToggleRaw ? setSvgMode : undefined}
        />
      </PlacementsProvider>
    );
  }
  if (activeFile.binary) {
    if (isImageFilename(filePath)) {
      return (
        <PlacementsProvider file={activeFile} revs={diffRevs}>
          {banner}
          {modeChangedNote}
          {moveStatusBanner}
          {fileThreads}
          <ImageDiffView
            file={activeFile}
            scope={scope}
            session={session}
            revs={diffRevs}
            svgMode={isSvg ? svgMode : undefined}
            onSvgModeChange={canToggleRaw ? setSvgMode : undefined}
          />
        </PlacementsProvider>
      );
    }
    return (
      <PlacementsProvider file={activeFile} revs={diffRevs}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        <EmptyState>Binary file</EmptyState>
      </PlacementsProvider>
    );
  }
  return (
    <BlameGutterContext.Provider value={blameGutter}>
      <FilePathContext.Provider value={path}>
        <PlacementsProvider file={activeFile} revs={diffRevs} noteGroups={noteGroups}>
          {(shown) => {
            const diffTableWrap = (
              <div
                className="diff-table-wrap"
                ref={setCombinedWrapRef}
                onWheel={(event) => {
                  if (effective !== "split" || wrap) return;
                  if (Math.abs(event.deltaX) === 0) return;
                  const target = event.target instanceof HTMLElement ? event.target : null;
                  const cell = target?.closest("td[data-side]");
                  const side =
                    cell?.getAttribute("data-side") ??
                    (event.clientX <
                    (wrapContainerRef.current?.getBoundingClientRect().left ?? 0) +
                      scrollbarWidths.leftBar
                      ? "LEFT"
                      : "RIGHT");
                  if (side === "LEFT" && leftScrollbarRef.current) {
                    leftScrollbarRef.current.scrollLeft += event.deltaX;
                  } else if (side === "RIGHT" && rightScrollbarRef.current) {
                    rightScrollbarRef.current.scrollLeft += event.deltaX;
                  }
                }}
              >
                <DiffTableWithMarks
                  shown={shown}
                  scope={scope}
                  tablePath={path}
                  revs={rowIdentity ?? undefined}
                  source={diffSource}
                  marksPayload={marksPayload}
                >
                  <table
                    ref={splitTableRef}
                    className={`diff-table${wrap ? "" : " nowrap"}${effective === "split" ? " split" : ""}`}
                    data-one-sided={view === "split" && oneSided ? oneSided : undefined}
                    data-path={path}
                    data-old-path={activeFile.oldPath ?? path}
                    data-rev-left={diffRevs.left}
                    data-rev-right={diffRevs.right}
                    data-left-commit={leftCommit ?? undefined}
                    {...tableDataAttrs}
                  >
                    {effective === "split" ? (
                      <SplitColgroup
                        ratio={splitRatio}
                        tableWidthPx={tableWidthPx}
                        blameOpen={blameGutterOpen}
                        colgroupRef={colgroupRef}
                      />
                    ) : (
                      <UnifiedColgroup
                        blameOpen={blameGutterOpen}
                        oneSided={view === "split" ? oneSided : null}
                        moveLane={!oneSided}
                      />
                    )}
                    <WrapCharsContext.Provider value={wrapChars}>
                      {effective === "split" ? (
                        <SplitRows
                          file={shown}
                          targetAnchor={heldRow ?? targetAnchor}
                          placeholder={isPlaceholderData}
                          splitRatio={splitRatio}
                          noteGroups={noteGroups}
                          narrow={isNarrowHunkWidth(tableWidthPx)}
                        />
                      ) : (
                        <UnifiedRows
                          file={shown}
                          targetAnchor={heldRow ?? targetAnchor}
                          placeholder={isPlaceholderData}
                          noteGroups={noteGroups}
                          oneSided={view === "split" ? oneSided : null}
                          moveLane={!oneSided}
                          narrow={isNarrowHunkWidth(tableWidthPx)}
                        />
                      )}
                    </WrapCharsContext.Provider>
                  </table>
                </DiffTableWithMarks>
                {effective === "split" && (
                  <SplitResizeHandle
                    ratio={splitRatio}
                    blameOpen={blameGutterOpen}
                    onLiveRatio={paintSplitRatio}
                    onChange={commitSplitRatio}
                    onReset={() => commitSplitRatio(50)}
                  />
                )}
                {effective === "split" && !wrap && (
                  <div
                    data-split-strip
                    ref={noteSplitStripRef}
                    className="split-scrollbars"
                    data-testid="split-scrollbars"
                    // Each bar spans its own side; the move lane between the
                    // sides belongs to neither (`splitScrollbarWidths`).
                    style={{ columnGap: MOVE_LANE_WIDTH }}
                  >
                    <div
                      className="split-scrollbar left"
                      data-testid="split-scrollbar-left"
                      data-split-scrollbar="left"
                      ref={leftScrollbarRef}
                      style={{ width: scrollbarWidths.leftBar }}
                      onScroll={(e) => {
                        wrapContainerRef.current?.style.setProperty(
                          "--split-scroll-left",
                          `${e.currentTarget.scrollLeft}px`,
                        );
                      }}
                    >
                      <div
                        style={{
                          width: scrollbarWidths.leftSpacer,
                          height: 1,
                        }}
                      />
                    </div>
                    <div
                      className="split-scrollbar right"
                      data-testid="split-scrollbar-right"
                      data-split-scrollbar="right"
                      ref={rightScrollbarRef}
                      style={{ width: scrollbarWidths.rightBar }}
                      onScroll={(e) => {
                        wrapContainerRef.current?.style.setProperty(
                          "--split-scroll-right",
                          `${e.currentTarget.scrollLeft}px`,
                        );
                      }}
                    >
                      <div
                        style={{
                          width: scrollbarWidths.rightSpacer,
                          height: 1,
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            );
            return (
              <DiffFileContext.Provider value={shown}>
                <RowRevsContext.Provider value={rowIdentity}>
                  <RowModelHold
                    document={`${scope} ${path}`}
                    path={path}
                    hunks={shown.hunks}
                    onHeld={setHeldRow}
                  />
                  <AwaitedNoteForm />
                  <MoveUI.MoveContext.Provider value={moveContextValue}>
                    {banner}
                    {blameNote}
                    {activeFile.whitespace === "indentation" && (
                      <PlaceBlock>
                        <IndentationKeptNote />
                      </PlaceBlock>
                    )}
                    {modeChangedNote}
                    {moveStatusBanner}
                    {fileThreads}
                    {(isSvg || isMarkdown || (isMermaid && mermaidMode !== "rendered")) &&
                      canToggleRaw && (
                        <div className={renderedRawToolbarClass} data-rendered-raw-toolbar="">
                          <Segmented<RenderedDiffViewMode>
                            value="raw"
                            onValueChange={rawToggleOnChange}
                            options={RENDERED_VIEW_OPTIONS}
                            size="mini"
                            aria-label={rawToggleLabel}
                          />
                        </div>
                      )}
                    {isMermaid && mermaidMode === "rendered" ? (
                      <MermaidRenderedWithFeedback
                        path={path}
                        file={activeFile}
                        revs={diffRevs}
                        canToggleRaw={canToggleRaw}
                        noteGroups={noteGroups}
                      >
                        {diffTableWrap}
                      </MermaidRenderedWithFeedback>
                    ) : (
                      diffTableWrap
                    )}
                    {afterTable}
                  </MoveUI.MoveContext.Provider>
                </RowRevsContext.Provider>
              </DiffFileContext.Provider>
            );
          }}
        </PlacementsProvider>
      </FilePathContext.Provider>
    </BlameGutterContext.Provider>
  );
};

/**
 * Shared diff body for standalone historical commit inspection (`CommitDiffPane`).
 * Renders the exact same table, hunk symbol headers, symbol expansion & folding,
 * code-move markers & comparison, intraline word diff, split resize handle,
 * blame gutter, line blame hover strip, and markdown/image/svg modes as
 * `FileDiffBody`, without PR review marks or comment composers.
 */
export const CommitFileDiffBody = memo(function CommitFileDiffBody({
  repoPath,
  oid,
  parent,
  path,
  file,
  diffData,
  targetAnchor,
  isPlaceholderData = false,
  panelId,
}: {
  repoPath: string;
  oid: string;
  parent?: string | null;
  path: string;
  file: DiffFile;
  diffData: DiffResponse;
  targetAnchor?: string | null;
  isPlaceholderData?: boolean;
  panelId?: string;
}): ReactNode {
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  const markdownMode = useUi((state) => state.markdownDiffMode);
  const svgMode = useUi((state) => state.svgDiffMode);
  const mermaidMode = useUi((state) => state.mermaidDiffMode);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const oneSided = isOneSided(file);
  const effective = effectiveView(view, file);
  const geometry = useDiffTableGeometry({
    file,
    view,
    wrap,
    oneSided,
    effective,
    blameGutterOpen,
  });
  const { wrapContainerRef } = geometry;

  const diffRevs = diffData.revs;
  const leftCommit = parent ?? file.leftCommit ?? null;
  const rowIdentity = useMemo(
    () => ({ left: diffRevs.left, right: diffRevs.right, leftCommit }),
    [diffRevs.left, diffRevs.right, leftCommit],
  );
  const diffSource = useMemo(() => ({ response: diffData, file }), [diffData, file]);

  const folderMoves = useContext(FolderMovesContext);
  const movesQuery = folderMoves.movesQuery;
  const [activeComparison, setActiveComparison] = useState<{
    move: CodeMove;
    opener: HTMLElement | null;
    head?: string;
    base?: string;
  } | null>(null);

  const isMovesDataCurrent = Boolean(
    movesQuery.data &&
    movesQuery.data.head === diffRevs.right &&
    movesQuery.data.base === diffRevs.left,
  );
  const currentMoves = isMovesDataCurrent ? movesQuery.data : undefined;
  const appliedMoves = useProgressiveMoves({
    currentMoves,
    targetRef: wrapContainerRef,
  });
  const isOpenStale = Boolean(
    activeComparison &&
    (activeComparison.head !== (appliedMoves?.head ?? movesQuery.data?.head) ||
      activeComparison.base !== (appliedMoves?.base ?? movesQuery.data?.base)),
  );
  useEffect(() => {
    setActiveComparison(null);
  }, [oid, parent, appliedMoves?.head, appliedMoves?.base]);

  const handleCompare = useCallback(
    (move: CodeMove, opener: HTMLElement | null) => {
      setActiveComparison({
        move,
        opener,
        head: appliedMoves?.head ?? movesQuery.data?.head,
        base: appliedMoves?.base ?? movesQuery.data?.base,
      });
    },
    [appliedMoves?.head, appliedMoves?.base, movesQuery.data?.head, movesQuery.data?.base],
  );
  const fileMoves = useMemo(
    () =>
      getMovesForFile(
        appliedMoves?.moves,
        file.path ?? path,
        file.oldPath,
        file.displayPath,
        file.status,
        file.hunks,
        effective,
        whitespaceMarks(file),
      ),
    [
      appliedMoves?.moves,
      file.path,
      file.oldPath,
      file.displayPath,
      file.status,
      file.hunks,
      file.whitespace,
      effective,
      path,
    ],
  );
  const coverageFor = useCallback(
    (m: CodeMove): MoveCoverageInfo =>
      deriveMoveCoverage(m, undefined, undefined, `commit:${oid}`, appliedMoves?.moves),
    [oid, appliedMoves?.moves],
  );
  const moveContextValue: MoveUI.MoveContextValue = useMemo(
    () => ({
      fileMoves,
      onCompare: handleCompare,
      base: appliedMoves?.base ?? diffRevs.left,
      head: appliedMoves?.head ?? diffRevs.right,
      coverageFor,
      allMoves: appliedMoves?.moves,
      sinceReview: undefined,
      onCompareSinceReview: () => undefined,
    }),
    [
      fileMoves,
      handleCompare,
      appliedMoves?.base,
      appliedMoves?.head,
      appliedMoves?.moves,
      diffRevs.left,
      diffRevs.right,
      coverageFor,
    ],
  );
  const moveStatusBanner = (
    <PlaceBlock>
      <MoveUI.MoveIndexStatusBanner
        isLoading={movesQuery.isPending || (movesQuery.data !== undefined && !isMovesDataCurrent)}
        isError={movesQuery.isError}
        complete={currentMoves?.complete}
        limited={currentMoves?.limited}
        skippedFiles={currentMoves?.skippedFiles}
        skippedPaths={currentMoves?.skippedPaths}
        errorMessage={movesQuery.error?.message}
        onRetry={() => {
          void movesQuery.refetch();
        }}
      />
    </PlaceBlock>
  );
  const afterTable =
    activeComparison && !isOpenStale ? (
      <MoveComparison
        move={activeComparison.move}
        expectedBase={activeComparison.base ?? appliedMoves?.base ?? movesQuery.data?.base ?? ""}
        expectedHead={activeComparison.head ?? appliedMoves?.head ?? movesQuery.data?.head ?? ""}
        onClose={() => setActiveComparison(null)}
        opener={activeComparison.opener}
      />
    ) : null;

  const fileBlame = useRepoFileBlame(repoPath, path, oid, blameGutterOpen);
  // A disabled repo read still serves its cache: a closed gutter maps nothing.
  const blameMap = useBlameMap(blameGutterOpen ? fileBlame.data : undefined);
  // The LEFT side is blamed at the commit holding its blob (the diff's
  // parent), under its old path; a side no commit holds has no blame.
  const basePath = file.oldPath ?? path;
  const baseBlame = useRepoFileBlame(
    repoPath,
    basePath,
    leftCommit,
    blameGutterOpen && file.status !== "added",
  );
  const baseBlameMap = useBlameMap(blameGutterOpen ? baseBlame.data : undefined);
  const blameHistory = fileBlame.data?.history ?? "full";
  const blameGutter = useMemo(
    () => ({
      blameMap,
      baseBlameMap,
      basePath,
      active: blameGutterOpen,
      repoPath,
      history: blameHistory,
    }),
    [blameMap, baseBlameMap, basePath, blameGutterOpen, repoPath, blameHistory],
  );
  const tableDataAttrs = useMemo(
    (): DiffTableDataAttrs => ({
      "data-panel-id": panelId,
      "data-repo": repoPath,
      "data-commit": oid,
      "data-parent": parent ?? "",
    }),
    [panelId, repoPath, oid, parent],
  );

  return (
    <DiffFileContent
      path={path}
      activeFile={file}
      diffRevs={diffRevs}
      rowIdentity={rowIdentity}
      leftCommit={leftCommit}
      diffSource={diffSource}
      scope={`commit:${oid}`}
      view={view}
      wrap={wrap}
      oneSided={oneSided}
      effective={effective}
      blameGutter={blameGutter}
      blameGutterOpen={blameGutterOpen}
      markdownMode={markdownMode}
      svgMode={svgMode}
      mermaidMode={mermaidMode}
      isPlaceholderData={isPlaceholderData}
      targetAnchor={targetAnchor}
      loading={DEFAULT_DIFF_LOADING}
      noteGroups={EMPTY_NOTE_GROUPS}
      moveContextValue={moveContextValue}
      banner={null}
      moveStatusBanner={moveStatusBanner}
      fileThreads={null}
      afterTable={afterTable}
      tableDataAttrs={tableDataAttrs}
      geometry={geometry}
    />
  );
});

/**
 * Whether a file with no entry in its diff is still drawn as rows: a Markdown file whose only
 * changes are hidden whitespace, which rendered view draws from its blobs.
 */
const drawsHiddenMarkdown = (
  path: string | null,
  whitespaceOnly: boolean,
  mode: RenderedDiffViewMode,
): boolean => whitespaceOnly && mode === "rendered" && isMarkdownFilename(path);

/** That file, from what the session knows of it: its diff has no entry to draw it from. */
const hiddenMarkdownFile = (
  session: SessionWithRanges | undefined,
  scope: string,
  path: string,
): DiffFile => {
  const sessionFile = session ? fileInScope(session, scope, path) : null;
  return {
    oldPath: sessionFile?.oldPath ?? path,
    path: sessionFile?.path ?? path,
    oldBlob: null,
    newBlob: sessionFile?.blob ?? null,
    status: sessionFile?.status ?? "modified",
    binary: false,
    hunks: [],
    displayPath: path,
    additions: 0,
    deletions: 0,
    whitespace: "hidden",
  };
};

/**
 * One file's diff body: the empty/binary/whitespace states plus the actual
 * unified/split diff table — everything below a file's header. Reused by the
 * single-file pane and by every folder-view section, so threads, composers,
 * notes, and line selection behave identically in both. `path` is resolved
 * against the store's current scope by `useDiff`; only the pane whose section
 * is `active` mirrors line focus and the open composer.
 */
export const FileDiffBody = memo(function FileDiffBody({
  path,
  targetAnchor,
  loading = null,
  suppressMoveStatusBanner = false,
  deferRows = false,
}: {
  path: string;
  targetAnchor?: string | null;
  /** Rendered while the diff is in flight (folder sections show a skeleton). */
  loading?: ReactNode;
  suppressMoveStatusBanner?: boolean;
  /**
   * Render the first rows in a deferred render, after the one that mounts
   * this body or receives its diff, showing `loading` until then. For folder
   * sections, which mount as they near the viewport mid-scroll: their rows
   * then render in interruptible slices instead of in the query store's (or
   * the near set's) blocking render. Later diffs (a context change) render at
   * once, as everywhere.
   */
  deferRows?: boolean;
}): ReactNode {
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  const markdownMode = useUi((state) => state.markdownDiffMode);
  const svgMode = useUi((state) => state.svgDiffMode);
  const mermaidMode = useUi((state) => state.mermaidDiffMode);
  const pr = useUi((state) => state.pr);
  const session = useConsumerSession(pr);
  // A gated (collapsed) file never even fetches its diff — the fetch, parse,
  // and render all wait for an explicit "Load diff" (or a jump into the file).
  const gate = useLargeDiffGate(path, session);
  const snapshotId = session?.snapshotId ?? "unbound";
  const diff = useDiff(gate.collapsed ? null : path, snapshotId);
  // While a new file's diff loads, `diff.data` is the previous file's
  // (keepPreviousData). Rendering that under the new file's header would show
  // the wrong hunks, so mismatched placeholder data never falls back to [0].
  const file =
    diff.data?.files?.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files?.[0] ?? null));
  const oneSided = isOneSided(file);
  const effective = effectiveView(view, file);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const geometry = useDiffTableGeometry({
    file,
    view,
    wrap,
    oneSided,
    effective,
    blameGutterOpen,
  });
  const { wrapContainerRef, splitRatio, commitSplitRatio } = geometry;
  // Null until a deferred render has seen this body's diff (see `deferRows`).
  // Only a deferring body feeds its diff through: a body that does not defer
  // (single-file view, the active section) would otherwise pay a second,
  // deferred render of everything for each diff change.
  const seenDiff = useDeferredValue(deferRows ? (diff.data ?? null) : null, null);
  // A body that has shown rows is never held again: deferRows turning on (the
  // section stopped being active) before the deferred render caught up would
  // swap those rows back for the loading placeholder, of another height.
  const shownRows = useRef(false);
  const holdRows = deferRows && !shownRows.current && diff.data !== undefined && seenDiff === null;
  useLayoutEffect(() => {
    if (diff.data !== undefined && !holdRows) shownRows.current = true;
  });
  const scope = useUi((state) => state.scope);
  // The revs of the diff these rows come from: everything drawn on them (the
  // blame gutter, move markers, placements, highlighting) is read at these,
  // not at the scope's current revs, which a push moves before the diff
  // refetches.
  const rowRevs = diff.data?.revs ?? null;
  const blameRev = rowRevs?.right ?? null;
  // A deleted file has no RIGHT side to blame: asking would only fail (`no such path`). Read from
  // the session too: while the last file's diff still shows (`file` null), the session already
  // knows, and blame still starts beside the diff.
  const blamedStatus =
    file?.status ?? (session ? fileInScope(session, scope, path)?.status : undefined);
  const blamesRight = blamedStatus !== "removed";
  const fileBlame = useFileBlame(path, blameRev, blameGutterOpen && blamesRight);
  const blameMap = useBlameMap(fileBlame.data);
  // The LEFT side is blamed at the commit the server says holds its blob
  // (`leftCommit`), not at the rows' left rev: that can be a replayed tree,
  // which `git blame` cannot read. No such commit, no LEFT blame.
  const blameBasePath = file?.oldPath ?? path;
  const baseBlame = useFileBlame(
    blameBasePath,
    file?.leftCommit ?? null,
    blameGutterOpen && file?.leftCommit !== undefined,
  );
  const baseBlameMap = useBlameMap(baseBlame.data);
  const blameRepoPath = pr?.repoPath ?? session?.repo ?? "";
  // A deleted file is blamed on its LEFT side only, whose history then speaks for the gutter.
  const blameHistory = fileBlame.data?.history ?? baseBlame.data?.history ?? "full";
  // Every mounted row and cell reads this context: a fresh object per render
  // re-rendered all of them whenever this body rendered for any reason (a
  // focus click, a folder section's placeholder estimate changing).
  const blameGutter = useMemo(
    () => ({
      blameMap,
      baseBlameMap,
      basePath: blameBasePath,
      active: blameGutterOpen,
      repoPath: blameRepoPath,
      history: blameHistory,
    }),
    [blameMap, baseBlameMap, blameBasePath, blameGutterOpen, blameRepoPath, blameHistory],
  );

  const isHeadScope = !scope || scope === "head";
  const folderMoves = useContext(FolderMovesContext);
  const movesQuery = folderMoves.movesQuery;
  const movedSinceReviewQuery = folderMoves.movedSinceReviewQuery;
  const [activeComparison, setActiveComparison] = useState<
    | {
        kind?: "move";
        move: CodeMove;
        opener: HTMLElement | null;
        head?: string;
        base?: string;
      }
    | {
        kind: "sinceReview";
        witness: MovedSinceReview;
        opener: HTMLElement | null;
      }
    | null
  >(null);

  // Validate that the returned moves response actually matches current session scope revisions.
  // Stale data from a race with PR refresh must never decorate current rows.
  // Moves decorate these rows only when they were detected between the same
  // two revs: a new baseline under the same head (a merge scope's left
  // replayed) moves the left side's lines too.
  const isMovesDataCurrent = Boolean(
    movesQuery.data &&
    rowRevs &&
    movesQuery.data.head === rowRevs.right &&
    movesQuery.data.base === rowRevs.left,
  );
  const currentMoves = isMovesDataCurrent ? movesQuery.data : undefined;
  const appliedMoves = useProgressiveMoves({
    currentMoves,
    targetRef: wrapContainerRef,
  });

  const isOpenStale = Boolean(
    activeComparison &&
    activeComparison.kind !== "sinceReview" &&
    (activeComparison.head !== (appliedMoves?.head ?? movesQuery.data?.head) ||
      activeComparison.base !== (appliedMoves?.base ?? movesQuery.data?.base)),
  );

  // Scope or PR refresh closes or invalidates old comparisons
  useEffect(() => {
    setActiveComparison(null);
  }, [scope, pr, appliedMoves?.head, appliedMoves?.base]);

  const handleCompare = useCallback(
    (move: CodeMove, opener: HTMLElement | null) => {
      setActiveComparison({
        kind: "move",
        move,
        opener,
        head: appliedMoves?.head ?? movesQuery.data?.head,
        base: appliedMoves?.base ?? movesQuery.data?.base,
      });
    },
    [appliedMoves?.head, appliedMoves?.base, movesQuery.data?.head, movesQuery.data?.base],
  );

  const handleCompareSinceReview = useCallback(
    (witness: MovedSinceReview, opener: HTMLElement | null) => {
      setActiveComparison({
        kind: "sinceReview",
        witness,
        opener,
      });
    },
    [],
  );

  const diffSource = useMemo(
    () => (diff.data && file ? { response: diff.data, file } : null),
    [diff.data, file],
  );
  // The rows' identity for what renders in them and what the strip portals
  // into them (see `RowRevsContext`): one object per diff and file.
  const leftCommit = file?.leftCommit ?? null;
  const rowIdentity = useMemo(
    () => (rowRevs ? { left: rowRevs.left, right: rowRevs.right, leftCommit } : null),
    [rowRevs, leftCommit],
  );

  const fileMoves = useMemo(
    () =>
      getMovesForFile(
        appliedMoves?.moves,
        file?.path ?? path,
        file?.oldPath,
        file?.displayPath,
        file?.status,
        file?.hunks,
        effective,
        file ? whitespaceMarks(file) : undefined,
      ),
    [
      appliedMoves?.moves,
      file?.path,
      file?.oldPath,
      file?.displayPath,
      file?.status,
      file?.hunks,
      file?.whitespace,
      effective,
      path,
    ],
  );

  const marksOptions = useMemo(
    () => ({
      enabled: !gate.collapsed,
      session: session ?? undefined,
    }),
    [gate.collapsed, session],
  );
  const { data: marksPayload } = useMarks(scope ?? "head", marksOptions);
  const noteGroups = useNoteGroups(path, session ?? undefined, undefined, undefined, file?.oldBlob);
  const coverageCache = useMemo(
    () => new Map<string, MoveCoverageInfo>(),
    [session, marksPayload, scope],
  );

  const coverageFor = useCallback(
    (m: CodeMove): MoveCoverageInfo => {
      const cacheKey = getMoveGroup(m)?.groupId ?? m.id;
      let result = coverageCache.get(cacheKey);
      if (!result) {
        result = deriveMoveCoverage(m, session, marksPayload, scope ?? "head", appliedMoves?.moves);
        coverageCache.set(cacheKey, result);
      }
      return result;
    },
    [coverageCache, session, marksPayload, scope, appliedMoves?.moves],
  );

  const sinceReviewMap = useMemo(() => {
    if (!isHeadScope) return undefined;
    const moves = movedSinceReviewQuery.data?.moves;
    if (!moves || moves.length === 0) return undefined;
    const targetPath = file?.path ?? file?.oldPath ?? path;
    if (!targetPath) return undefined;

    const isReviewed = Boolean(
      session &&
      (fileInScope(session, scope ?? "head", targetPath)?.reviewed ??
        (file?.oldPath ? fileInScope(session, scope ?? "head", file.oldPath)?.reviewed : false)),
    );
    // Without the file's rows, a reviewed file counts every line covered.
    const own = file
      ? effectiveCoverage({
          revs: rowRevs ?? undefined,
          marks: marksPayload,
          fileReviewed: isReviewed,
          path: targetPath,
          hunks: file.hunks,
        })
      : null;
    const coveredNewSet: ReadonlySet<number> | "all" = own
      ? own.state === "ready"
        ? own.coverage.coveredNew
        : NO_LINES
      : isReviewed
        ? "all"
        : NO_LINES;

    const map = new Map<number, MovedSinceReview[]>();
    let reviewNewLines: Set<number> | null = null;
    const getReviewNewLines = (): Set<number> => {
      if (reviewNewLines !== null) return reviewNewLines;
      reviewNewLines = new Set<number>();
      if (file) {
        for (const h of file.hunks) {
          for (const l of h.lines) {
            if (l.newNumber !== null && isReviewLine(l)) {
              reviewNewLines.add(l.newNumber);
            }
          }
        }
      }
      return reviewNewLines;
    };

    for (const witness of moves) {
      if (witness.target.path !== targetPath || witness.anchorLine === null) {
        continue;
      }
      const rnl = getReviewNewLines();
      const targetReviewLines: number[] = [];
      for (const [start, end] of witness.changed) {
        for (let l = start; l <= end; l++) {
          if (rnl.has(l)) targetReviewLines.push(l);
        }
      }
      if (targetReviewLines.length === 0) {
        continue;
      }
      const allCovered =
        coveredNewSet === "all" || targetReviewLines.every((l) => coveredNewSet.has(l));

      if (!allCovered) {
        const anchor = targetReviewLines[0]!;
        const list = map.get(anchor) ?? [];
        list.push(witness);
        map.set(anchor, list);
      }
    }
    return map.size > 0 ? map : undefined;
  }, [
    isHeadScope,
    movedSinceReviewQuery.data?.moves,
    file,
    path,
    session,
    scope,
    marksPayload,
    rowRevs,
  ]);

  const moveContextValue: MoveUI.MoveContextValue = useMemo(
    () => ({
      fileMoves,
      onCompare: handleCompare,
      base: appliedMoves?.base ?? rowRevs?.left ?? "",
      head: appliedMoves?.head ?? rowRevs?.right ?? "",
      coverageFor,
      allMoves: appliedMoves?.moves,
      sinceReview: sinceReviewMap,
      onCompareSinceReview: handleCompareSinceReview,
    }),
    [
      fileMoves,
      handleCompare,
      handleCompareSinceReview,
      appliedMoves?.base,
      appliedMoves?.head,
      appliedMoves?.moves,
      rowRevs?.left,
      rowRevs?.right,
      coverageFor,
      sinceReviewMap,
    ],
  );

  const moveStatusBanner = suppressMoveStatusBanner ? null : (
    <PlaceBlock>
      <MoveUI.MoveIndexStatusBanner
        isLoading={movesQuery.isPending || (movesQuery.data !== undefined && !isMovesDataCurrent)}
        isError={movesQuery.isError}
        complete={currentMoves?.complete}
        limited={currentMoves?.limited}
        skippedFiles={currentMoves?.skippedFiles}
        skippedPaths={currentMoves?.skippedPaths}
        errorMessage={movesQuery.error?.message}
        onRetry={() => {
          void movesQuery.refetch();
        }}
      />
    </PlaceBlock>
  );
  // Same guard as `file`: a stale placeholder's flag belongs to the previous
  // file, not this one.
  const whitespaceOnly = !diff.isPlaceholderData && (diff.data?.whitespaceOnly ?? false);
  // A file with no rows at all (no textual diff, whitespace-only hidden,
  // binary) still lists its LINE threads as unplaced — the placement hook
  // needs a file shape for that, and a stable one (it keys memos on it).
  const bareFile = useMemo(() => ({ path, oldPath: path, displayPath: path }), [path]);

  // Every presentation below shows these, rows or not (a binary, an image,
  // a rename without changes all carry the replay's label too).
  const replayConflict =
    file?.replayConflict === true ||
    (session ? fileInScope(session, scope, path)?.replayConflict === true : false);
  // The blame column's failures, said as the file view says them: an empty column alone reads as
  // blame still loading. One note per failed side, named when the file is blamed on both; a
  // snapshot change is the diff's own notice to give. A refusal (400, e.g. a file too large to
  // blame whole) gets no Retry, which can't change it; Retry asks again for its own side only.
  const blamesBoth = blamesRight && file?.leftCommit !== undefined;
  const blameNotes = (
    [
      ["new", fileBlame],
      ["old", baseBlame],
    ] as const
  ).flatMap(([side, blame]) =>
    blame.isError && !isSnapshotChangedError(blame.error) ? [{ side, blame }] : [],
  );
  const blameNote = blameNotes.map(({ side, blame }) => (
    <PlaceBlock key={side}>
      <Notice>
        <span>
          Couldn't load blame{blamesBoth ? ` (${side} side)` : ""}: {blame.error?.message}
        </span>
        {!(blame.error instanceof ApiError && blame.error.status === 400) && (
          <>
            {" "}
            <Button variant="ghost" size="sm" onClick={() => void blame.refetch()}>
              Retry
            </Button>
          </>
        )}
      </Notice>
    </PlaceBlock>
  ));
  const banner = (
    <>
      <PlaceBlock>
        <RevertedFileBanner path={path} session={session ?? undefined} />
      </PlaceBlock>
      {replayConflict && (
        <PlaceBlock>
          <ReplayConflictNote session={session ?? undefined} />
        </PlaceBlock>
      )}
    </>
  );
  const fileThreads = (
    <PlaceBlock>
      <FileThreadsBlock path={path} />
    </PlaceBlock>
  );
  if (gate.collapsed && gate.reason)
    return (
      <>
        {banner}
        <LargeDiffGate path={path} reason={gate.reason} />
        <PlaceBlock>
          <FileThreadsBlock path={path} />
        </PlaceBlock>
        <PlaceBlock>
          <CollapsedFileDraftsBlock path={path} />
        </PlaceBlock>
        <PlaceBlock>
          <CollapsedFileSummary path={path} />
        </PlaceBlock>
      </>
    );
  if (diff.isPending || holdRows || (diff.isPlaceholderData && !file)) return loading;
  const isSnapshotChanged = isSnapshotChangedError(diff.error);
  if (diff.isError && !diff.isPlaceholderData && !(isSnapshotChanged && file && diff.data)) {
    const isLocalCopyGone = diff.error instanceof ApiError && diff.error.code === "local-copy-gone";
    return (
      <PlacementsProvider file={bareFile} revs={rowRevs}>
        {banner}
        {moveStatusBanner}
        {fileThreads}
        <Notice>
          {isSnapshotChanged ? (
            <SnapshotNoticeContent action />
          ) : (
            <>
              <span>
                {isLocalCopyGone
                  ? "purr's local copy of this PR is gone"
                  : `Couldn't load this diff: ${
                      diff.error instanceof Error ? diff.error.message : String(diff.error)
                    }`}
              </span>{" "}
              {isLocalCopyGone ? (
                <SnapshotRefreshButton />
              ) : (
                <Button variant="ghost" size="sm" onClick={() => void diff.refetch()}>
                  Retry
                </Button>
              )}
            </>
          )}
        </Notice>
      </PlacementsProvider>
    );
  }
  // `file` is only ever from `diff.data`; the second test narrows it for `diffRevs`.
  if (!file || !diff.data) {
    if (diff.data && whitespaceOnly && isMarkdownFilename(path)) {
      const syntheticMdFile = hiddenMarkdownFile(session, scope, path);
      if (drawsHiddenMarkdown(path, whitespaceOnly, markdownMode)) {
        return (
          <BlameGutterContext.Provider value={blameGutter}>
            <FilePathContext.Provider value={path}>
              <RowRevsContext.Provider value={rowIdentity}>
                <MarkdownDiffView
                  file={syntheticMdFile}
                  revs={diff.data.revs}
                  source={null}
                  scope={scope}
                  path={path}
                  targetAnchor={targetAnchor ?? null}
                  loading={loading ?? DEFAULT_DIFF_LOADING}
                  noteGroups={noteGroups}
                  marksPayload={marksPayload}
                  splitRatio={splitRatio}
                  onSplitRatioChange={commitSplitRatio}
                  onRenderedModeChange={setMarkdownMode}
                  banner={banner}
                  moveStatusBanner={moveStatusBanner}
                  fileThreads={fileThreads}
                />
              </RowRevsContext.Provider>
            </FilePathContext.Provider>
          </BlameGutterContext.Provider>
        );
      }
      return (
        <PlacementsProvider file={bareFile} revs={rowRevs}>
          {banner}
          {moveStatusBanner}
          {fileThreads}
          <div className={renderedRawToolbarClass} data-rendered-raw-toolbar="">
            <Segmented<RenderedDiffViewMode>
              value="raw"
              onValueChange={setMarkdownMode}
              options={RENDERED_VIEW_OPTIONS}
              size="mini"
              aria-label="Markdown diff view"
            />
          </div>
          <EmptyState>Only whitespace changes (hidden)</EmptyState>
        </PlacementsProvider>
      );
    }
    return (
      <PlacementsProvider file={bareFile} revs={rowRevs}>
        {banner}
        {moveStatusBanner}
        {fileThreads}
        <EmptyState>
          {whitespaceOnly ? "Only whitespace changes (hidden)" : "No textual diff for this file"}
        </EmptyState>
      </PlacementsProvider>
    );
  }
  const diffRevs = diff.data.revs;
  const sessionFile = session ? fileInScope(session, scope, path) : null;
  const activeFile =
    sessionFile?.status === "renamed" && sessionFile.oldPath
      ? { ...file, status: "renamed" as const, oldPath: sessionFile.oldPath }
      : file;

  const afterTable =
    activeComparison && !isOpenStale ? (
      activeComparison.kind === "sinceReview" ? (
        <MoveComparison
          witness={activeComparison.witness}
          source={{ kind: "sinceReview", witness: activeComparison.witness }}
          onClose={() => setActiveComparison(null)}
          opener={activeComparison.opener}
        />
      ) : (
        <MoveComparison
          move={activeComparison.move}
          expectedBase={activeComparison.base ?? appliedMoves?.base ?? movesQuery.data?.base ?? ""}
          expectedHead={activeComparison.head ?? appliedMoves?.head ?? movesQuery.data?.head ?? ""}
          onClose={() => setActiveComparison(null)}
          opener={activeComparison.opener}
        />
      )
    ) : null;

  return (
    <DiffFileContent
      path={path}
      activeFile={activeFile}
      diffRevs={diffRevs}
      rowIdentity={rowIdentity}
      leftCommit={leftCommit}
      diffSource={diffSource}
      scope={scope}
      view={view}
      wrap={wrap}
      oneSided={oneSided}
      effective={effective}
      blameGutter={blameGutter}
      blameGutterOpen={blameGutterOpen}
      markdownMode={markdownMode}
      svgMode={svgMode}
      mermaidMode={mermaidMode}
      isPlaceholderData={diff.isPlaceholderData}
      targetAnchor={targetAnchor}
      loading={loading}
      session={session}
      noteGroups={noteGroups}
      marksPayload={marksPayload}
      moveContextValue={moveContextValue}
      banner={banner}
      blameNote={blameNote}
      moveStatusBanner={moveStatusBanner}
      fileThreads={fileThreads}
      afterTable={afterTable}
      geometry={geometry}
    />
  );
});

/**
 * Diff scroll positions keyed `<locator>|<panelId>|<contentKey>` — so a tab
 * switch (which unmounts the whole PR view) comes back where it left off, AND
 * so does a scope switch: coming back to a commit restores not just the file
 * that scope was left on (`lib/scopeMemory.ts`) but the place in it. The
 * `contentKey` is what the pane is actually rendering (scope, file or folder,
 * context, view), so every one of those gets its own remembered position and
 * changing the context or the view honestly starts from the top of a diff the
 * reader has not seen laid out that way.
 *
 * Plain module state: it must survive unmounts but never needs to trigger
 * renders. Never persisted, so it cannot outlive the session.
 *
 * KNOWN GAP: `contentKey` does not include the head oid, so a Refresh that
 * rewrites the diff under an unchanged (scope, file, context, view) restores the
 * old offset onto new content — the reader lands near where they were rather
 * than exactly there. Keying by head oid would fix it and throw away every
 * position on every refresh, which is the worse trade for the common case (a
 * refresh that changes nothing about the file being read).
 */
import {
  copyPanelScrollMemory,
  rememberedPlace,
  scrollMemory,
  unopened,
  type CapturedContext,
  type PinnedPane,
} from "../lib/panels.ts";
import { OpenAtChangeContext, hunkTop } from "../lib/openAtChange.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
export { copyPanelScrollMemory };

const BaselineMarker = ({
  baseline,
  reason,
  baseRefName,
}: {
  baseline?: ScopeBaseline;
  reason?: ScopeBaselineReason;
  baseRefName: string;
}): ReactNode => {
  const shallow = useShallowNote(baseline === "approximate" ? reason : undefined, baseRefName);
  return (
    <>
      {baseline === "replayed" && (
        <>
          {" "}
          <PrRelativeIcon baseRefName={baseRefName} />
        </>
      )}
      {baseline === "approximate" && (
        <>
          {" · "}
          {shallow ? (
            <ShallowNoteText note={shallow} />
          ) : (
            <Tooltip content={reason ? BASELINE_REASON_TEXT[reason] : undefined}>
              <span>may include changes from the base</span>
            </Tooltip>
          )}
        </>
      )}
    </>
  );
};

export const ScopeContextBanner = ({ scope }: { scope: string }): ReactNode => {
  const session = useSession().data;
  const parsed = parseScope(scope);
  const baseRefName = session?.pr.baseRefName ?? "the base branch";
  const since = parsed?.kind === "since" ? parsed.oid : null;
  if (since !== null) {
    const commit = session?.commits.find((c) => c.oid === since);
    const short = commit?.short ?? since.slice(0, 7);
    const rangeView = rangeViewOf(session, scope);
    const baseline =
      rangeView?.baseline ??
      (session?.lastReview?.reviewedOid === since ? session?.lastReview?.baseline : undefined);
    const baselineReason =
      rangeView?.baselineReason ??
      (session?.lastReview?.reviewedOid === since
        ? session?.lastReview?.baselineReason
        : undefined);
    return (
      <div data-scope-context-banner="" className={scopeContextBannerRecipe()}>
        <span>
          Showing changes since <strong>{short}</strong> → Latest (HEAD) · Earlier code on left,
          latest on right
          <BaselineMarker baseline={baseline} reason={baselineReason} baseRefName={baseRefName} />
        </span>
        <Spacer />
        <Button variant="ghost" size="sm" onClick={() => switchScope("head")}>
          Back to All changes
        </Button>
      </div>
    );
  }
  if (parsed?.kind === "range") {
    const fromCommit = session?.commits.find((c) => c.oid === parsed.from);
    const toCommit = session?.commits.find((c) => c.oid === parsed.to);
    const fromShort = fromCommit?.short ?? parsed.from.slice(0, 7);
    const toShort = toCommit?.short ?? parsed.to.slice(0, 7);
    const rangeView = rangeViewOf(session, scope);
    return (
      <div data-scope-context-banner="" className={scopeContextBannerRecipe()}>
        <span>
          <Tooltip content={`changes from ${fromShort}'s parent to ${toShort}`}>
            <span tabIndex={0}>
              Showing changes from <strong>{fromShort}</strong> to <strong>{toShort}</strong>
            </span>
          </Tooltip>
          <BaselineMarker
            baseline={rangeView?.baseline}
            reason={rangeView?.baselineReason}
            baseRefName={baseRefName}
          />
        </span>
        {rangeView?.churn && (
          <ChurnWidget
            additions={rangeView.churn.handwritten.additions + rangeView.churn.generated.additions}
            deletions={rangeView.churn.handwritten.deletions + rangeView.churn.generated.deletions}
            breakdown={rangeView.churn}
          />
        )}
        <Spacer />
        <Button variant="ghost" size="sm" onClick={() => switchScope("head")}>
          Back to All changes
        </Button>
      </div>
    );
  }
  const commit = session?.commits.find(
    (c) => c.oid === scope || (parsed?.kind === "commit" && c.oid === parsed.oid),
  );
  if (commit) {
    const isHeadCommit = commit.oid === session?.head;
    return (
      <div data-scope-context-banner="" className={scopeContextBannerRecipe()}>
        <span>
          Viewing {isHeadCommit ? "commit" : "historical commit"} <strong>{commit.short}</strong>:{" "}
          {commit.subject}
          <BaselineMarker
            baseline={commit.baseline}
            reason={commit.baselineReason}
            baseRefName={baseRefName}
          />
        </span>
        <Spacer />
        {!isHeadCommit && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => switchScope(formatScope({ kind: "since", oid: commit.oid }))}
          >
            Compare with HEAD
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => switchScope("head")}>
          Back to All changes
        </Button>
      </div>
    );
  }
  return null;
};

/**
 * One diff view. Inside a PR it is always hosted by a Dockview panel
 * (`panelId` names it, and its file comes from that panel's slot in the
 * store layout); without a `panelId` it follows the active panel — the
 * single-panel behavior, kept for tests.
 */
export const DiffTableWithMarks = ({
  shown,
  scope,
  tablePath,
  revs: propRevs,
  source,
  marksPayload: propMarksPayload,
  renderedModel,
  children,
}: {
  shown: DiffFile;
  scope: string;
  /** The wrapped table's `data-path`, under which its coverage is published. */
  tablePath: string;
  revs?: { left: string; right: string };
  /** The cached response and file the table started from (find's model provenance). */
  source: { response: DiffResponse; file: DiffFile } | null;
  marksPayload?: MarksPayload;
  renderedModel?: Pick<ReviewModel, "lineSpan" | "commentTarget" | "renderedFind" | "renderedNav">;
  children: ReactNode;
}): ReactNode => {
  const rowRevs = useContext(RowRevsContext);
  const revs = propRevs ?? rowRevs;
  const session = useSession().data;
  const marksQuery = useMarks(scope, {
    enabled: propMarksPayload === undefined,
    session: session ?? undefined,
  });
  const marksPayload = propMarksPayload ?? marksQuery.data;
  const targetPath = shown.path ?? shown.oldPath ?? "";

  const revsMatch = Boolean(
    revs && marksPayload && marksPayload.base === revs.left && marksPayload.head === revs.right,
  );

  const isReviewed = useMemo(() => {
    if (!revsMatch || !session || !targetPath) return false;
    const file =
      fileInScope(session, scope, targetPath) ??
      (shown.oldPath ? fileInScope(session, scope, shown.oldPath) : null);
    return file?.reviewed ?? false;
  }, [revsMatch, session, targetPath, scope, shown.oldPath]);

  const fileCov =
    revsMatch && targetPath && marksPayload?.coverage
      ? marksPayload.coverage[targetPath]
      : undefined;

  // One owner for "which lines are covered" (lib/reviewProgress.ts): the ✓,
  // the hunk checkbox and its "N left" slot, every review write and review
  // navigation read it.
  const effective = useMemo(
    () =>
      effectiveCoverage({
        revs: revs ?? undefined,
        marks: marksPayload,
        fileReviewed: isReviewed,
        path: targetPath,
        hunks: shown.hunks,
      }),
    [revs, marksPayload, isReviewed, targetPath, shown.hunks],
  );
  const coveredNew = effective.state === "ready" ? effective.coverage.coveredNew : NO_LINES;
  const coveredOld = effective.state === "ready" ? effective.coverage.coveredOld : NO_LINES;

  // Labels depend on the PR's commit list, not on the session object: every
  // review write replaces the session, and keying on it would hand every row
  // a new context value (a re-render) for a history that did not change.
  const commitOids = session ? session.commits.map((commit) => commit.oid).join(" ") : "";
  const labelCommits = useMemo(
    () => (commitOids === "" ? [] : commitOids.split(" ").map((oid) => ({ oid }))),
    [commitOids],
  );
  const base = session?.base ?? "";
  const titlesNew = useMemo(
    () =>
      fileCov
        ? provenanceTitles(fileCov.newLines, fileCov.newOwners, labelCommits, base)
        : NO_TITLES,
    [fileCov, labelCommits, base],
  );
  const titlesOld = useMemo(
    () =>
      fileCov
        ? provenanceTitles(fileCov.oldLines, fileCov.oldOwners, labelCommits, base)
        : NO_TITLES,
    [fileCov, labelCommits, base],
  );

  const marksCoverage = useMemo(
    () => ({ coveredNew, coveredOld, titlesNew, titlesOld, path: targetPath }),
    [coveredNew, coveredOld, titlesNew, titlesOld, targetPath],
  );
  // Every review write and the pane's hover strip read the rows and their
  // coverage from here (lib/reviewModels.ts), never from a cache or a copy.
  const panelId = useContext(PanelIdContext);
  const symbolMeta = useContext(SymbolMetaContext);
  const splicedSymbolIds = useMemo(
    () =>
      symbolMeta.splicedSymbols && symbolMeta.splicedSymbols.length > 0
        ? new Set(symbolMeta.splicedSymbols.map((sym) => sym.id))
        : undefined,
    [symbolMeta.splicedSymbols],
  );
  // Read when a composer opens, so a saved draft doesn't publish the table again.
  const draftPlacements = useContext(DraftPlacementsContext);
  const placedDraftsRef = useRef(draftPlacements);
  useLayoutEffect(() => {
    placedDraftsRef.current = draftPlacements;
  }, [draftPlacements]);
  useEffect(
    () =>
      publishReviewModel(panelId, {
        placedDrafts: () => placedDraftsRef.current,
        path: tablePath,
        scope,
        revs: revs ?? undefined,
        hunks: shown.hunks,
        coverage: effective,
        titlesNew,
        titlesOld,
        ...(source ? { source } : {}),
        ...(splicedSymbolIds ? { splicedSymbolIds } : {}),
        ...(symbolMeta.pinnedLineKeys ? { pinnedLineKeys: symbolMeta.pinnedLineKeys } : {}),
        ...(symbolMeta.foldsByRightLine && symbolMeta.foldsByRightLine.size > 0
          ? { foldsByRightLine: symbolMeta.foldsByRightLine }
          : {}),
        ...renderedModel,
      }),
    [
      panelId,
      tablePath,
      scope,
      revs,
      shown.hunks,
      effective,
      titlesNew,
      titlesOld,
      source,
      splicedSymbolIds,
      symbolMeta.pinnedLineKeys,
      symbolMeta.foldsByRightLine,
      renderedModel,
    ],
  );

  return (
    <MarksCoverageContext.Provider value={marksCoverage}>{children}</MarksCoverageContext.Provider>
  );
};

const DEFAULT_DIFF_LOADING = (
  <EmptyState>
    <KrakenLoadingLine text="Loading diff…" />
  </EmptyState>
);
/** How long a commit tab waits for the line it goes to. */
const FLASH_DEADLINE_MS = 500;
const NOOP_PREFETCH_FILES = (_files: readonly FileView[]): void => {};

const useMovesContextProjection = (
  movesQuery: ReturnType<typeof useMoves>,
  movedSinceReviewQuery: ReturnType<typeof useMovedSinceReview>,
): FolderMovesContextValue => {
  const movesRefetchRef = useRef(movesQuery.refetch);
  movesRefetchRef.current = movesQuery.refetch;
  const stableMovesRefetch = useCallback(
    (...args: Parameters<typeof movesQuery.refetch>) => movesRefetchRef.current(...args),
    [],
  );
  const movedSinceReviewRefetchRef = useRef(movedSinceReviewQuery.refetch);
  movedSinceReviewRefetchRef.current = movedSinceReviewQuery.refetch;
  const stableMovedSinceReviewRefetch = useCallback(
    (...args: Parameters<typeof movedSinceReviewQuery.refetch>) =>
      movedSinceReviewRefetchRef.current(...args),
    [],
  );
  return useMemo(
    () => ({
      // oxlint-disable-next-line purr/query-definitions -- query result projection for FolderMovesContext, not a query definition
      movesQuery: {
        data: movesQuery.data,
        error: movesQuery.error,
        isError: movesQuery.isError,
        isPending: movesQuery.isPending,
        isLoading: movesQuery.isLoading,
        isSuccess: movesQuery.isSuccess,
        status: movesQuery.status,
        fetchStatus: movesQuery.fetchStatus,
        refetch: stableMovesRefetch,
      },
      // oxlint-disable-next-line purr/query-definitions -- query result projection for FolderMovesContext, not a query definition
      movedSinceReviewQuery: {
        data: movedSinceReviewQuery.data,
        error: movedSinceReviewQuery.error,
        isError: movedSinceReviewQuery.isError,
        isPending: movedSinceReviewQuery.isPending,
        isLoading: movedSinceReviewQuery.isLoading,
        isSuccess: movedSinceReviewQuery.isSuccess,
        status: movedSinceReviewQuery.status,
        fetchStatus: movedSinceReviewQuery.fetchStatus,
        refetch: stableMovedSinceReviewRefetch,
      },
    }),
    [
      movesQuery.data,
      movesQuery.error,
      movesQuery.isError,
      movesQuery.isPending,
      movesQuery.isLoading,
      movesQuery.isSuccess,
      movesQuery.status,
      movesQuery.fetchStatus,
      stableMovesRefetch,
      movedSinceReviewQuery.data,
      movedSinceReviewQuery.error,
      movedSinceReviewQuery.isError,
      movedSinceReviewQuery.isPending,
      movedSinceReviewQuery.isLoading,
      movedSinceReviewQuery.isSuccess,
      movedSinceReviewQuery.status,
      movedSinceReviewQuery.fetchStatus,
      stableMovedSinceReviewRefetch,
    ],
  );
};

interface DiffViewportProps {
  panelId?: string;
  pane: string;
  active: boolean;
  memoryKey: string;
  navKey: string;
  path: string | null;
  dir: string | null;
  hasContent: boolean;
  /** Whether the file shows only its summary, until "Load diff". */
  isCollapsed: boolean;
  /** Whether the pane draws rows for its file, so a line reveal has somewhere to look. */
  hasFileRows: boolean;
  isPlaceholderData: boolean;
  findDoc: string | null;
  findReady: boolean;
  onActivate?: () => void;
  onScrollNote?: () => void;
  onTryRestore?: (restoreIntent: NonNullable<UiState["restoreIntent"]>, memoryKey: string) => void;
  prefetchFiles?: (files: readonly FileView[]) => void;
  sessionContextValue?: { prKey: string; session: SessionWithRanges };
  reviewData?: ReviewPayload;
  children: (targetAnchor: string | null) => ReactNode;
}

/**
 * Shared scroll & reconciliation viewport for both `DiffPane` (PR single-file &
 * folder views) and `CommitDiffPane` (standalone historical commit inspection).
 * Owns `useReaderPlace`, `PlaceKeeper`, `ChunkRecycler`, `BlockHeights`,
 * `scrollMemory`, `PaneLineActions`, `useDefinitionPeek`, `registerFindPane`,
 * `flashLine` & Find reveal, and `pr.foldRowActivate`.
 */
const DiffViewport = ({
  panelId,
  pane,
  active,
  memoryKey,
  navKey,
  path,
  dir,
  hasContent,
  isCollapsed,
  hasFileRows,
  isPlaceholderData,
  findDoc,
  findReady,
  onActivate,
  onScrollNote,
  onTryRestore,
  prefetchFiles = NOOP_PREFETCH_FILES,
  sessionContextValue,
  reviewData,
  children,
}: DiffViewportProps): ReactNode => {
  // Single active-pane listener for folded-symbol row activation (`Enter` / `Space` / `X`),
  // delegating to `toggleFocusedRowSymbolFold` so Folder View never attaches O(files) listeners.
  useDocumentShortcuts(
    (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (
        !matchesShortcut(event, "pr.foldRowActivate") &&
        !matchesShortcut(event, "pr.toggleHunkSymbol")
      ) {
        return;
      }
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        targetEl?.closest(
          "button, a, input, textarea, select, summary, [role='button'], [role='menuitem'], [role='option'], [role='tab'], [role='checkbox'], [contenteditable]",
        )
      ) {
        return;
      }
      const ui = useUi.getState();
      const activePanel = ui.panels.panels.find((p) => p.id === ui.panels.active);
      if (
        !canRunShortcutScope("diffOrCommit", event, {
          activeModal: ui.activeModal,
          drawerOpen: ui.drawerOpen,
          lightboxOpen: ui.lightboxImage !== null,
          sessionsMenuOpen: ui.sessionsMenuOpen,
          prReady: ui.activeCommit === null,
          hasPr: ui.pr !== null,
          inCommitTab: ui.activeCommit !== null,
          activePanelKind:
            ui.activeCommit !== null
              ? ui.commitBlobPanelId !== null && ui.commitActiveSurface === "blob"
                ? "blob"
                : "diff"
              : activePanel
                ? (activePanel.kind ?? "diff")
                : "diff",
        })
      ) {
        return;
      }
      if (toggleFocusedRowSymbolFold()) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { enabled: active },
  );

  // Every preference that moves rows within the document (see
  // lib/displayPrefs.ts): each one holds the reader's place when it changes.
  const prefs = useDisplayPrefs();
  const container = useRef<HTMLDivElement>(null);
  MoveUI.useMoveHoverPairing(container);
  const paneBlocks = useScopeLine(container, { active, path, dir });
  const { rooms, isFitted, onHeight } = usePaneRooms(navKey);
  const pinnedRows = useRef<PinnedRows>(null);
  const pinnedPane = useMemo(
    (): PinnedPane => ({
      bottom: (side) => pinnedRows.current?.bottom(side) ?? 0,
      over: (element, wanted, side) =>
        pinnedRows.current?.over(element, wanted, side) ?? { bottom: 0, clear: wanted },
      isHolding: () => pinnedRows.current?.isHolding() ?? false,
      setHold: (isHeld) => pinnedRows.current?.setHold(isHeld),
      holdUntilScroll: () => pinnedRows.current?.holdUntilScroll(),
    }),
    [],
  );
  /** A Back/Forward restore is pending for this pane: its other positioning stands down. */
  const restorePending = (): boolean => useUi.getState().restoreIntent?.panelId === pane;

  const restored = useRef(false);
  const restoredDocRef = useRef<string | null>(null);
  const findReadyRef = useRef(findReady);
  findReadyRef.current = findReady;
  const findDocRef = useRef(findDoc);
  findDocRef.current = findDoc;
  /** A restoration finished for the rendered document: tell find once it is real. */
  const noteRestored = useCallback((): void => {
    restoredDocRef.current = findDocRef.current;
    if (findReadyRef.current && findDocRef.current !== null) {
      peekFindController(pane)?.placeRestored(findDocRef.current);
    }
  }, [pane]);
  // Readiness that arrives after the restoration (the diff loaded later).
  useEffect(() => {
    if (findReady && findDoc !== null && restoredDocRef.current === findDoc) {
      peekFindController(pane)?.placeRestored(findDoc);
    }
  }, [findReady, findDoc, pane]);

  const contentKey = `${navKey} ${displayPrefsKey(prefs)} ${hasContent ? "y" : "n"}`;
  const scrollSlot = `${memoryKey}|${contentKey}`;

  const prevNavKeyRef = useRef(navKey);
  const prevPrefsRef = useRef(prefs);
  const prefsChange = displayPrefsChange(prevPrefsRef.current, prefs);
  // `focusLine` is a line of the reader's file, which a press in another file of a folder moves
  // without its panel.
  const focusPath = useUi((state) => (active && dir !== null ? state.path : path));
  const focusSectionPath = dir === null ? null : focusPath;

  const documentSlot = `${memoryKey}|${navKey}`;
  /** The document this pane is still to open on its first change. */
  const [opening, setOpening] = useState<string | null>(null);
  /**
   * The document that already has its place, by the reader's own scroll or a jump into it, which
   * may be before its diff arrived.
   */
  const placedInRef = useRef<string | null>(null);
  const stopOpening = (): void => {
    placedInRef.current = documentSlot;
    if (unopened.delete(documentSlot)) setOpening(null);
  };

  const focusedLine = useUi((state) => (active ? state.focusLine : null));
  const lookAgainRef = useRef<() => void>(() => undefined);
  const stopFlashWaitRef = useRef<() => void>(() => undefined);
  const reader = useReaderPlace({
    container,
    active,
    focusLine: focusedLine,
    focusSectionPath,
    memoryKey,
    scrollSlot,
    hasContent,
    documentKey: navKey,
    onHeight: (px) => {
      onHeight(px);
      if (px > 0) lookAgainRef.current();
    },
    onGesture: () => {
      // A summary has nothing to scroll: the press is on its "Load diff".
      if (!isCollapsed) stopOpening();
      stopFlashWaitRef.current();
      peekFindController(pane)?.gesture();
      pinnedRows.current?.gesture();
    },
    onMove: (scrollTop) => {
      if (!placeKeeper.isOwnScroll(scrollTop)) pinnedRows.current?.scrolled();
    },
    onRestored: noteRestored,
    pins: pinnedPane,
  });
  const { pinsChanged } = reader;
  useEffect(
    () =>
      paneBlocks.onChange(() => {
        pinnedRows.current?.layoutChanged();
        pinsChanged();
      }),
    [paneBlocks, pinsChanged],
  );

  useEffect(
    () =>
      publishReaderAnchor(pane, () => {
        const place = reader.placeRef.current;
        return (place && placeRows(place)[0]) ?? null;
      }),
    [pane, reader],
  );
  useEffect(() => registerPaneHold(pane, reader), [pane, reader]);
  const lateRooms = useLateRooms(container, () => {
    const { revealRequest, restoreIntent, restorePin } = useUi.getState();
    const isMoving = [revealRequest, restoreIntent, restorePin].some((it) => it?.panelId === pane);
    return isMoving || !isFitted || !restored.current || reader.inSession();
  });
  lookAgainRef.current = lateRooms.lookAgain;

  useEffect(
    () =>
      registerFindPane(pane, () => {
        const el = container.current;
        const doc = el?.querySelector<HTMLElement>("[data-diff-document]");
        return el && doc ? { pane: el, doc } : null;
      }),
    [pane],
  );

  const readerHold = useMemo(
    () => ({
      hold: reader.hold,
      extend: reader.extend,
      rowsChanged: reader.rowsChanged,
      holdNearest: reader.holdNearest,
      release: reader.release,
    }),
    [reader.hold, reader.extend, reader.rowsChanged, reader.holdNearest, reader.release],
  );

  const blockHeights = useMemo(createBlockHeights, []);
  const recycler = useMemo(
    () =>
      createChunkRecycler({
        inSession: reader.inSession,
        place: reader.placeRef,
        placeHere: reader.placeHere,
        heights: blockHeights,
        onMounted: reader.rowsMounted,
      }),
    [reader.inSession, reader.placeRef, reader.placeHere, reader.rowsMounted, blockHeights],
  );
  const placeKeeper = useMemo(
    () =>
      createPlaceKeeper({
        scroller: () => container.current,
        inSession: reader.inSession,
        heights: blockHeights,
        onResized: () => pinnedRows.current?.laidOut(),
        pins: pinnedPane,
      }),
    [reader.inSession, blockHeights, container, pinnedPane],
  );

  useLayoutEffect(() => {
    if (!prefsChange || prevNavKeyRef.current !== navKey) return;
    prevPrefsRef.current = prefs;
    reader.hold(prefsChange.windowMs);
    if (prefsChange.refetches && dir === null) reader.awaitData();
  }, [prefs, navKey]);

  const wasPlaceholderRef = useRef(isPlaceholderData);
  useLayoutEffect(() => {
    const was = wasPlaceholderRef.current;
    wasPlaceholderRef.current = isPlaceholderData;
    if (was && !isPlaceholderData) reader.dataArrived();
  }, [isPlaceholderData]);

  /** Leaves a rendered Markdown file to open on its first change, once that is drawn. */
  const awaitOpening = (): void => {
    if (dir !== null || !hasContent || path === null || !isMarkdownFilename(path)) return;
    if (useUi.getState().markdownDiffMode !== "rendered") return;
    if (placedInRef.current === documentSlot) return;
    unopened.add(documentSlot);
    setOpening(documentSlot);
  };

  /**
   * Anything that took the reader somewhere meanwhile (a jump, a focused line, find) comes first,
   * and a change already in view leaves the document at its top.
   */
  const openAtChange = useCallback(
    (change: HTMLElement | null): void => {
      if (!unopened.delete(documentSlot)) return;
      setOpening(null);
      const scroller = container.current;
      const ui = useUi.getState();
      if (
        !scroller ||
        change === null ||
        ui.revealRequest?.panelId === pane ||
        ui.restoreIntent?.panelId === pane ||
        (active && ui.focusLine !== null) ||
        scroller.scrollTop !== 0
      ) {
        return;
      }
      const shown = scroller.getBoundingClientRect();
      const { bottom } = change.getBoundingClientRect();
      if (bottom <= shown.bottom) return;
      // With enough context one hunk is most of the document: its top is no use then.
      const top = hunkTop(change);
      // The room the sticky toolbar and hunk header take above a row brought to the top.
      const covered = Number.parseFloat(getComputedStyle(top).scrollMarginTop) || 0;
      const fits = covered + bottom - top.getBoundingClientRect().top <= shown.height;
      reader.release();
      placeKeeper.revealInPane(fits ? top : change, { block: "start" });
      reader.onScroll(scroller.scrollTop);
    },
    [documentSlot, pane, active, reader, placeKeeper],
  );

  /**
   * The lines the pane left at `scrollTop`, to be held in its place: the hunks above may have more
   * room now than they had, or less. For before the pane scrolls there, as a file too short now for
   * that position replaces it. Left at its very top, it is there again, with the room that is first
   * in it.
   */
  const placeLeftAt = (scrollTop: number | undefined): CapturedContext | undefined =>
    scrollTop && rooms.capacity > 0 ? rememberedPlace(scrollSlot) : undefined;

  const [scrollKey, setScrollKey] = useState(contentKey);
  useEffect(() => {
    if (scrollKey === contentKey) return;
    const prevNav = prevNavKeyRef.current;
    const prefsChanged = prefsChange !== null;
    prevNavKeyRef.current = navKey;
    setScrollKey(contentKey);

    if (prevNav === navKey && prefsChanged) {
      return;
    }
    prevPrefsRef.current = prefs;

    if (prevNav !== navKey) placedInRef.current = null;
    // Kept, it would let the view open the file on return while the pane still has the scroll
    // of the file it came from.
    setOpening(null);
    if (restorePending()) return;
    if (container.current) {
      const remembered = unopened.has(documentSlot) ? undefined : scrollMemory.get(scrollSlot);
      const placeLeft = placeLeftAt(remembered);
      placeKeeper.scrollPaneTo(remembered ?? 0);
      const currentFocus = active ? useUi.getState().focusLine : null;
      if (currentFocus) {
        const target = queryLineElement(container.current, currentFocus, focusSectionPath);
        if (target) {
          placeKeeper.revealInPane(target, { block: "center" });
        }
      }
      reader.onScroll(container.current.scrollTop);
      if (placeLeft && !currentFocus) reader.resume(placeLeft);
      if (remembered === undefined) awaitOpening();
      noteRestored();
    }
  }, [scrollKey, contentKey, scrollSlot, navKey, prefs, noteRestored]);

  const restoreIntent = useUi((state) => {
    const intent = state.restoreIntent;
    return intent !== null && intent.panelId === pane ? intent : null;
  });
  const consumedRestore = useRef<object | null>(null);
  useLayoutEffect(() => {
    if (!restoreIntent || !active || !hasContent || !onTryRestore) return;
    if (consumedRestore.current === restoreIntent.id) return;
    onTryRestore(restoreIntent, memoryKey);
    if (useUi.getState().restoreIntent !== restoreIntent) {
      consumedRestore.current = restoreIntent.id;
    }
  });

  useEffect(() => {
    if (restored.current || !hasContent || !isFitted || !container.current) return;
    restored.current = true;
    if (restorePending()) return;
    const remembered = unopened.has(documentSlot) ? undefined : scrollMemory.get(scrollSlot);
    const placeLeft = placeLeftAt(remembered);
    if (remembered !== undefined) {
      placeKeeper.scrollPaneTo(remembered);
    }
    const currentFocus = active ? useUi.getState().focusLine : null;
    if (currentFocus) {
      const target = queryLineElement(container.current, currentFocus, focusSectionPath);
      if (target) {
        placeKeeper.revealInPane(target, { block: "center" });
      }
    }
    reader.onScroll(container.current.scrollTop);
    if (placeLeft && !currentFocus) reader.resume(placeLeft);
    if (remembered === undefined) awaitOpening();
    noteRestored();
  }, [hasContent, isFitted, scrollSlot, active, noteRestored]);

  const panelCount = useUi((state) => state.panels.panels.length);
  const sidebarOpen = useUi((state) => state.sidebarOpen);
  const inspectorOpen = useUi((state) => state.inspector.open);
  const commitBlobOpen = useUi((state) => state.commitBlobPanelId !== null);
  const layoutSig = `${panelCount}|${sidebarOpen}|${inspectorOpen}|${commitBlobOpen}`;
  const prevLayoutSigRef = useRef(layoutSig);

  useLayoutEffect(() => {
    if (prevLayoutSigRef.current === layoutSig) return;
    prevLayoutSigRef.current = layoutSig;
    reader.hold(LAYOUT_CORRECTION_MS);
  }, [layoutSig]);

  // The pane became too short for as many pinned lines, or tall enough.
  const prevCapacityRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!isFitted || prevCapacityRef.current === rooms.capacity) return;
    // Its first is what it opens with: there is no place to hold yet.
    const isFirst = prevCapacityRef.current === null;
    prevCapacityRef.current = rooms.capacity;
    if (!isFirst) reader.hold(LAYOUT_CORRECTION_MS);
  }, [rooms.capacity, isFitted]);

  const diffReady = hasFileRows && !isPlaceholderData;
  const diffReadyRef = useRef(diffReady);
  diffReadyRef.current = diffReady;

  usePaneReveal({
    panelId: pane,
    active,
    enabled: dir === null,
    mode: "single-file",
    path,
    snapshotId: sessionContextValue?.session?.snapshotId ?? "unbound",
    keeper: placeKeeper,
    readerRelease: () => {
      stopOpening();
      reader.release();
    },
    getTargetRoot: () => (diffReadyRef.current ? container.current : null),
  });

  // Commit-tab line focus (`CommitDiffPane`) and test-only direct `flashLine`
  // writes with no active `RevealRequest` scroll here, as soon as the line is
  // there; every PR review jump goes through `usePaneReveal` above.
  const flashLine = useUi((state) => (active ? state.flashLine : null));
  useEffect(() => {
    if (!flashLine || !active || !hasFileRows || !container.current) return undefined;
    if (useUi.getState().revealRequest !== null) return undefined;
    const find = (): Element | null =>
      container.current && queryLineElement(container.current, flashLine, focusSectionPath);
    // Lines added for the jump come a few frames after it. The flash ends before a later deadline.
    const stop = whenPresent(find, FLASH_DEADLINE_MS, (target) => {
      if (!target) {
        toast("Target line not visible");
        return;
      }
      stopOpening();
      reader.release();
      placeKeeper.revealInPane(target, { block: "center" });
      landedOnLine(flashLine);
    });
    stopFlashWaitRef.current = stop;
    return stop;
  }, [flashLine, active, hasFileRows, focusSectionPath, placeKeeper]);

  /** For the rows in the diff and those that follow scrolling alike. */
  const onPinClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    const cell =
      event.target instanceof Element && event.target.closest<HTMLElement>("[data-pin-line]");
    const table = cell && cell.closest<HTMLElement>("[data-pin-path], table[data-path]");
    const shownPath = table && (table.dataset.pinPath ?? table.dataset.path);
    if (!shownPath) return;
    const side = cell.dataset.pinSide === "LEFT" ? "LEFT" : "RIGHT";
    const line = Number(cell.dataset.pinLine);
    const text = paneBlocks.textOf(shownPath, side, line) ?? "";
    void goToOpener(shownPath, { side, line, text }).then(() => {
      if (useUi.getState().focusLine === `${side}:${line}` && cell.contains(document.activeElement))
        focusPane(cell);
    });
  };

  const revealFindMark = useCallback(
    (row: Element): void => {
      const mark = row.querySelector('[data-find="current"]');
      if (!mark) return;
      // A row's start goes clear of what is pinned, which can put a long one's end below the pane.
      const end = container.current?.getBoundingClientRect().bottom ?? 0;
      const below = mark.getBoundingClientRect().bottom - end;
      if (below > 0) placeKeeper.scrollPaneBy(below);
      const { wrap, view } = useUi.getState();
      if (wrap) return;
      const table = row.closest("table");
      const isSplit = view === "split" && (table?.classList.contains("split") ?? true);
      if (isSplit) {
        const cell = mark.closest("td[data-side]");
        const side = cell?.getAttribute("data-side");
        if (!cell || !side) return;
        const scrollbar = (
          row.closest("[data-section-path]") ?? container.current
        )?.querySelector<HTMLElement>(`[data-split-scrollbar="${side.toLowerCase()}"]`);
        if (!scrollbar) return;
        const cellRect = cell.getBoundingClientRect();
        const markRect = mark.getBoundingClientRect();
        if (markRect.left < cellRect.left) {
          scrollbar.scrollLeft = Math.max(
            0,
            scrollbar.scrollLeft + (markRect.left - cellRect.left) - 40,
          );
        } else if (markRect.right > cellRect.right) {
          scrollbar.scrollLeft = Math.max(
            0,
            scrollbar.scrollLeft + (markRect.right - diffOrCellRight(cellRect)) + 40,
          );
        }
      } else {
        if (!container.current) return;
        const diffRect = container.current.getBoundingClientRect();
        const markRect = mark.getBoundingClientRect();
        if (markRect.left < diffRect.left) {
          placeKeeper.scrollPaneLeft(
            Math.max(0, container.current.scrollLeft + (markRect.left - diffRect.left) - 40),
          );
        } else if (markRect.right > diffRect.right) {
          placeKeeper.scrollPaneLeft(
            Math.max(0, container.current.scrollLeft + (markRect.right - diffRect.right) + 40),
          );
        }
      }
    },
    [placeKeeper],
  );

  const findRequest = useFindSelector(pane, (s) => s.reveal);
  useEffect(() => {
    if (!findRequest || findRequest.state !== "pending" || !active) return undefined;
    const { id, docId, target } = findRequest;
    if (docId !== findDoc) return undefined;
    const controller = findController(pane);
    const key = `${target.side}:${target.line}`;
    const find = (): Element | null =>
      container.current
        ? queryLineElement(container.current, key, dir !== null ? target.section : null)
        : null;
    return whenPresent(find, LANDING_DEADLINE_MS, (row) => {
      if (!controller.isPending(id, docId)) return;
      if (!row) {
        controller.revokeReveal(id);
        return;
      }
      reader.release();
      placeKeeper.revealInPane(row, { block: "center" });
      revealFindMark(row);
      controller.ackReveal(id);
    });
  }, [findRequest, active, findDoc, dir, pane, placeKeeper, revealFindMark, reader]);

  useEffect(() => {
    return () => {
      cleanupGutterDrag();
    };
  }, []);

  const place = reader.placeRef.current;
  const targetAnchor =
    (active ? useUi.getState().focusLine : null) ??
    place?.focusLine ??
    (place && placeRows(place)[0]?.key) ??
    null;

  const findOpen = useUi((s) => !!s.find[pane]?.open);
  const definitionPeek = useDefinitionPeek(container, active);

  return (
    <PanelIdContext.Provider value={panelId}>
      <div
        data-diff-root
        data-panel-id={pane}
        className={`diff${findOpen ? " find-open" : ""}`}
        ref={container}
        onWheelCapture={reader.gesture}
        onTouchStartCapture={reader.gesture}
        onPointerDownCapture={() => {
          reader.gesture();
          onActivate?.();
        }}
        onClickCapture={() => {
          onActivate?.();
        }}
        onClick={onPinClick}
        onScroll={(event) => {
          reader.onScroll(event.currentTarget.scrollTop);
          onScrollNote?.();
        }}
      >
        {rooms.capacity > 0 && (
          <PinnedOverlay
            key={navKey}
            ref={pinnedRows}
            capacity={rooms.capacity}
            hasPins={paneBlocks.hasPins}
            pinsOf={paneBlocks.pinsOf}
          />
        )}
        <PaneErrorBoundary resetKey={navKey}>
          <PaneLineActions pane={container} active={active} />
          {definitionPeek}
          <DiffScrollerContext.Provider value={container}>
            <ReaderPlaceContext.Provider value={readerHold}>
              <PaneWidthContext.Provider value={reader.paneWidthRef}>
                <BlockHeightsContext.Provider value={blockHeights}>
                  <PlaceKeeperContext.Provider value={placeKeeper}>
                    <ChunkRecyclerContext.Provider value={recycler}>
                      <PrefetchContext.Provider value={prefetchFiles}>
                        <SessionContext.Provider value={sessionContextValue}>
                          <ReviewContext.Provider value={reviewData}>
                            <OpenAtChangeContext.Provider
                              value={
                                opening === documentSlot && !isPlaceholderData ? openAtChange : null
                              }
                            >
                              <PaneBlocksContext.Provider value={paneBlocks}>
                                <PaneRoomsContext.Provider value={rooms}>
                                  <LateRoomsContext.Provider value={lateRooms.add}>
                                    <DocumentRoot>{children(targetAnchor)}</DocumentRoot>
                                  </LateRoomsContext.Provider>
                                </PaneRoomsContext.Provider>
                              </PaneBlocksContext.Provider>
                            </OpenAtChangeContext.Provider>
                          </ReviewContext.Provider>
                        </SessionContext.Provider>
                      </PrefetchContext.Provider>
                    </ChunkRecyclerContext.Provider>
                  </PlaceKeeperContext.Provider>
                </BlockHeightsContext.Provider>
              </PaneWidthContext.Provider>
            </ReaderPlaceContext.Provider>
          </DiffScrollerContext.Provider>
        </PaneErrorBoundary>
      </div>
    </PanelIdContext.Provider>
  );
};

const diffOrCellRight = (rect: DOMRect): number => rect.right;

export const DiffPane = ({ panelId }: { panelId?: string } = {}): ReactNode => {
  const session = useSession();
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const path = useUi((state) =>
    panelId
      ? (state.panels.panels.find((panel) => panel.id === panelId)?.path ?? null)
      : state.path,
  );
  const dir = useUi((state) =>
    panelId ? (state.panels.panels.find((panel) => panel.id === panelId)?.dir ?? null) : state.dir,
  );
  const active = useUi((state) => (panelId ? state.panels.active === panelId : true));
  const pane = panelId ?? "main";

  // The tab's collapse overrides stay bounded by the threads its review has.
  const review = useReview();
  const reviewThreads = review.data?.threads;
  useEffect(() => {
    if (reviewThreads) pruneThreadCollapse(reviewThreads.map((thread) => thread.id));
  }, [reviewThreads]);

  const booted = useUi((state) => state.booted);
  // In folder view the sections fetch their own diffs; this query only feeds
  // the single-file scroll gating below. A gated (collapsed) large diff is
  // not fetched here either — FileDiffBody shows its "Load diff" bar instead.
  const gate = useLargeDiffGate(dir === null ? path : null, session.data);
  const diff = useDiff(paneDiffPath({ path, dir }, () => gate.collapsed));
  const isHeadScope = !scope || scope === "head";
  const movesQuery = useMoves({ enabled: dir === null && !gate.collapsed });
  const movedSinceReviewQuery = useMovedSinceReview(pr, {
    enabled: dir === null && !gate.collapsed && isHeadScope,
  });
  const movesContextValue = useMovesContextProjection(movesQuery, movedSinceReviewQuery);
  const sessionContextValue = useMemo(
    () => (session.data && pr ? { prKey: prKey(pr), session: session.data } : undefined),
    [session.data, pr?.locator],
  );
  // One queue for every pane of this PR tab (lib/fullPrefetch.ts); this pane
  // contributes its in-view files as one owner, and takes them back on unmount.
  const prefetchOwner = useId();
  const prefetchQueue = useMemo(() => (pr ? fullPrefetchQueueFor(pr.locator) : null), [pr]);
  useEffect(() => () => prefetchQueue?.release(prefetchOwner), [prefetchQueue, prefetchOwner]);
  const queryClient = useQueryClient();
  const prefetchFiles = useCallback(
    (files: readonly FileView[]): void => {
      const uiState = useUi.getState();
      const sessionData = uiState.pr ? cachedSession(queryClient, uiState.pr) : undefined;
      if (!prefetchQueue || !uiState.pr || !sessionData) return;
      prefetchQueue.want(
        prefetchOwner,
        files
          .filter((file) => prefetchable(file, uiState.loadedLargeDiffs))
          .map((file) =>
            fullPrefetchItem(
              uiState.pr!,
              sessionData,
              uiState.scope,
              file.path,
              uiState.hideWhitespace,
            ),
          ),
      );
    },
    [prefetchQueue, prefetchOwner, queryClient],
  );

  const hideWhitespace = useUi((state) => state.hideWhitespace);
  useEffect(() => {
    if (dir !== null) return;
    if (!path || !session.data) {
      prefetchFiles([]);
      return;
    }
    const file = fileInScope(session.data, scope, path);
    prefetchFiles(file ? [file] : []);
  }, [path, scope, hideWhitespace, dir, prefetchFiles, session.data]);

  const memoryKey = `${pr ? pr.locator : "none"}|${pane}`;
  // Same mismatched-placeholder guard as FileDiffBody: keepPreviousData holds
  // the previous file's payload while a new file loads.
  const file =
    diff.data?.files?.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files?.[0] ?? null));
  const awaitsNoteForm = useUi(
    ({ noteForm }) => noteForm?.awaitsRows === true && noteForm.path === path,
  );
  const markdownMode = useUi((state) => state.markdownDiffMode);
  const drawsHidden = drawsHiddenMarkdown(path, diff.data?.whitespaceOnly ?? false, markdownMode);
  const viewedKey = dir === null ? path : `dir:${dir}`;
  const hasContent = dir !== null || file !== null || gate.collapsed;

  const findDoc = docIdOf(pr, scope, path, dir);
  const findReady =
    dir !== null
      ? session.data !== undefined &&
        (!isFetchedScope(scope) || rangeViewOf(session.data, scope) !== undefined)
      : (file !== null && !diff.isPlaceholderData) || gate.collapsed;

  const navKey = `${scope} ${viewedKey}`;

  const consumedRestoreRef = useRef<object | null>(null);
  const handleTryRestore = useCallback(
    (restoreIntent: NonNullable<UiState["restoreIntent"]>, memKey: string): void => {
      if (consumedRestoreRef.current === restoreIntent.id) return;
      const { place } = restoreIntent;
      const state = useUi.getState();
      if (!state.pr || place.scope !== state.scope || place.dir !== dir) return;
      if (dir === null && place.path !== path) return;
      const shown = queryClient.getQueryData(
        diffQuery(
          state.pr,
          session.data?.snapshotId ?? "unbound",
          state.scope,
          place.path,
          effectiveContext(state),
          state.hideWhitespace,
        ).queryKey,
      );
      if (!shown || shown.revs.left !== place.revs.left || shown.revs.right !== place.revs.right)
        return;
      consumedRestoreRef.current = restoreIntent.id;
      paneApi(memKey)?.restore?.(restoreIntent);
    },
    [dir, path, queryClient, session.data?.snapshotId],
  );

  const handleActivate = useCallback(() => {
    if (panelId && useUi.getState().panels.active !== panelId && dir === null) {
      setActivePanel(panelId);
    }
  }, [panelId, dir]);

  const handleScrollNote = useCallback(() => {
    prefetchQueue?.noteScroll();
  }, [prefetchQueue]);

  return (
    <DiffViewport
      panelId={panelId}
      pane={pane}
      active={active}
      memoryKey={memoryKey}
      navKey={navKey}
      path={path}
      dir={dir}
      hasContent={hasContent}
      isCollapsed={dir === null && gate.collapsed}
      hasFileRows={file !== null || drawsHidden}
      isPlaceholderData={diff.isPlaceholderData}
      findDoc={findDoc}
      findReady={findReady}
      onActivate={handleActivate}
      onScrollNote={handleScrollNote}
      onTryRestore={handleTryRestore}
      prefetchFiles={prefetchFiles}
      sessionContextValue={sessionContextValue}
      reviewData={review.data}
    >
      {(targetAnchor) => {
        if (session.isError && !(session.error instanceof DiscardedResponseError)) {
          return (
            <EmptyState>
              {session.error instanceof Error ? session.error.message : String(session.error)}
            </EmptyState>
          );
        }
        if (!booted) return null;
        if (dir !== null) {
          return (
            <>
              <PlaceBlock>
                <ScopeContextBanner scope={scope} />
              </PlaceBlock>
              <FolderDiff dir={dir} active={active} panelId={panelId} />
            </>
          );
        }
        if (!path) return <EmptyState>Select a file</EmptyState>;
        return (
          <FileAnnotationsProvider scope={scope}>
            {awaitsNoteForm && (
              <LostNoteForm
                path={path}
                fetched={!gate.collapsed}
                file={file ?? (drawsHidden ? hiddenMarkdownFile(session.data, scope, path) : null)}
              />
            )}
            <FolderMovesContext.Provider value={movesContextValue}>
              <PlaceBlock>
                <ScopeContextBanner scope={scope} />
              </PlaceBlock>
              <FileDiffBody
                path={path}
                targetAnchor={targetAnchor}
                loading={DEFAULT_DIFF_LOADING}
              />
            </FolderMovesContext.Provider>
          </FileAnnotationsProvider>
        );
      }}
    </DiffViewport>
  );
};

export interface CommitDiffSource {
  pane: string;
  gate: { reason: CollapseReason; collapsed: boolean };
  commitDiff: ReturnType<typeof useCommitDiff>;
  currentFilePath: string;
  currentFile: DiffFile | undefined;
  findDoc: string;
  findReady: boolean;
}

/**
 * Starts the initial commit file diff in parallel with `useCommitDetail` and
 * registers the commit tab's find surface immediately on mount (even while the
 * commit detail header is still loading, so `⌘F` opens Find right away).
 */
export const useCommitDiffSource = ({
  commit,
  path,
  detailFiles,
  fullContext = false,
  panelId,
}: {
  commit: CommitRefPayload & { scope?: ReadScope };
  path: string | null;
  detailFiles?: readonly FileView[];
  fullContext?: boolean;
  panelId?: string;
}): CommitDiffSource => {
  const pane = panelId ?? COMMIT_MAIN_PANEL_ID;
  const view = useUi((state) => state.view);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const baseContext = useUi(effectiveContext);
  const activeContext = fullContext ? FULL_CONTEXT : baseContext;

  // Lift the large-diff gate automatically when opened with an explicit line focus on `path`.
  useEffect(() => {
    const detailMatch = detailFiles?.find((f) => f.path === path);
    if (
      commit.focus &&
      path &&
      (commit.focus.path === path || commit.focus.path === detailMatch?.oldPath)
    ) {
      loadLargeDiff(path);
    }
  }, [commit.focus, path, detailFiles]);

  const gate = useLargeDiffGate(path, undefined, detailFiles);
  const commitDiff = useCommitDiff(commit.repoPath, commit.oid, {
    path: !gate.collapsed ? (path ?? undefined) : undefined,
    context: activeContext === 3 ? undefined : activeContext,
    ws: hideWhitespace,
    enabled: Boolean(path && !gate.collapsed),
    scope: commitTabScope(commit),
    ...(commit.parent ? { parent: commit.parent } : {}),
  });

  const rawFile =
    commitDiff.data?.files.find((f: DiffFile) => f.path === path || f.displayPath === path) ??
    (commitDiff.isPlaceholderData ? undefined : commitDiff.data?.files[0]);
  const currentFilePath = rawFile
    ? (rawFile.path ?? rawFile.displayPath ?? rawFile.oldPath ?? "")
    : (path ?? "");
  const currentFile = useMemo(
    (): DiffFile | undefined =>
      rawFile
        ? rawFile.displayPath === currentFilePath
          ? rawFile
          : { ...rawFile, displayPath: currentFilePath }
        : undefined,
    [rawFile, currentFilePath],
  );

  const fileView = currentFile ? effectiveView(view, currentFile) : view;
  const findDoc = `commit:${commit.repoPath}@${commit.oid}^${commit.parent ?? ""}:${path ?? ""}`;
  const findReady = (currentFile !== undefined && !commitDiff.isPlaceholderData) || gate.collapsed;

  const findSurface = useMemo(
    () => ({
      docId: () => findDoc,
      activePath: () => path,
      canSearchWholeFile: () => true,
      readSources: () => {
        const model = path ? reviewModel(pane, path) : undefined;
        const modelHunks = model?.hunks ?? null;
        return {
          view: fileView,
          files:
            !path ||
            gate.collapsed ||
            (commitDiff.data !== undefined && (!currentFile || currentFile.binary)) ||
            (commitDiff.isError && !commitDiff.data)
              ? []
              : [
                  {
                    path,
                    eligibility: currentFile ? ("loaded" as const) : ("missing" as const),
                    response: commitDiff.data ?? null,
                    file: currentFile ?? null,
                    hunks: modelHunks ?? currentFile?.hunks ?? null,
                    whitespace: currentFile?.whitespace,
                  },
                ],
        };
      },
    }),
    [
      findDoc,
      pane,
      path,
      gate.collapsed,
      fileView,
      currentFile,
      commitDiff.data,
      commitDiff.isError,
    ],
  );
  useRegisteredFindSurface(pane, findSurface);

  return { pane, gate, commitDiff, currentFilePath, currentFile, findDoc, findReady };
};

export interface CommitDiffPaneProps {
  commit: CommitRefPayload;
  parent: string | null;
  path: string | null;
  source: CommitDiffSource;
  active: boolean;
}

/**
 * Commit tab's diff pane (`CommitViewer`), backed by `DiffViewport` +
 * `CommitFileDiffBody` so standalone historical commits get the exact same
 * scroll preservation, virtualization, hunk symbol expansion/folding, moved-code
 * detection & comparison, large-diff gating, line blame, and rendered modes as `DiffPane`.
 */
export const CommitDiffPane = ({
  commit,
  parent,
  path,
  source,
  active,
}: CommitDiffPaneProps): ReactNode => {
  const { pane, gate, commitDiff, currentFilePath, currentFile, findDoc, findReady } = source;
  const view = useUi((state) => state.view);
  const hideWhitespace = useUi((state) => state.hideWhitespace);

  const movesQuery = useMoves({ enabled: Boolean(path && !gate.collapsed) });
  const disabledSinceReview = useMovedSinceReview(null, { enabled: false });
  const movesContextValue = useMovesContextProjection(movesQuery, disabledSinceReview);

  const focus =
    commit.focus &&
    (commit.focus.path === path ||
      commit.focus.path === currentFile?.oldPath ||
      commit.focus.path === currentFile?.path)
      ? commit.focus
      : null;
  const focusSide: Side = focus?.side ?? "RIGHT";
  const focusShown =
    focus !== null &&
    (currentFile?.hunks.some((hunk) =>
      hunk.lines.some((line) =>
        focusSide === "LEFT"
          ? line.type !== "add" && line.oldNumber === focus.line
          : line.type !== "del" && line.newNumber === focus.line,
      ),
    ) ??
      false);

  useEffect(() => {
    if (!focus || !focusShown) return;
    flashCommitFocus(focusSide, focus.line);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per focused line arrival
  }, [focus?.line, focus?.path, focus?.seq, focusSide, focusShown, view]);

  const memoryKey = commitPaneKey(commit, pane);
  const navKey = `commit:${commit.oid} ${path ?? ""}`;
  const hasContent = currentFile !== undefined || gate.collapsed;

  const handleActivate = useCallback(() => {
    setCommitActiveSurface("diff");
  }, []);

  return (
    <DiffViewport
      panelId={pane}
      pane={pane}
      active={active}
      memoryKey={memoryKey}
      navKey={navKey}
      path={path}
      dir={null}
      hasContent={hasContent}
      isCollapsed={gate.collapsed}
      hasFileRows={Boolean(currentFile)}
      isPlaceholderData={commitDiff.isPlaceholderData}
      findDoc={findDoc}
      findReady={findReady}
      onActivate={handleActivate}
    >
      {(targetAnchor) => (
        <FolderMovesContext.Provider value={movesContextValue}>
          {focus &&
            hideWhitespace &&
            commitDiff.data !== undefined &&
            (currentFile !== undefined || commitDiff.data.whitespaceOnly) &&
            !focusShown && (
              <PlaceBlock>
                <Notice>
                  <span>Hiding whitespace hides this line's change.</span>{" "}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      void setHideWhitespace(false);
                    }}
                  >
                    Show whitespace
                  </Button>
                </Notice>
              </PlaceBlock>
            )}
          {!path ? (
            <EmptyState>Select a file</EmptyState>
          ) : gate.collapsed && gate.reason ? (
            <LargeDiffGate path={path} reason={gate.reason} />
          ) : commitDiff.isPending ? (
            <EmptyState>
              <KrakenLoadingLine text="Loading file diff…" />
            </EmptyState>
          ) : commitDiff.isError &&
            (!isSnapshotChangedError(commitDiff.error) || !commitDiff.data) ? (
            <EmptyState>
              {isSnapshotChangedError(commitDiff.error)
                ? SNAPSHOT_CHANGED_NOTICE
                : `Failed to load diff: ${commitDiff.error.message}`}
            </EmptyState>
          ) : commitDiff.data ? (
            currentFile ? (
              <CommitFileDiffBody
                repoPath={commit.repoPath}
                oid={commit.oid}
                parent={parent}
                path={currentFilePath}
                file={currentFile}
                diffData={commitDiff.data}
                targetAnchor={targetAnchor}
                isPlaceholderData={commitDiff.isPlaceholderData}
                panelId={pane}
              />
            ) : (
              <EmptyState>
                {commitDiff.data.whitespaceOnly
                  ? "Only whitespace changes (hidden)"
                  : "No textual diff for this file"}
              </EmptyState>
            )
          ) : null}
        </FolderMovesContext.Provider>
      )}
    </DiffViewport>
  );
};

import type { OutlineSymbol } from "@purr/api-types";
import { isMarkdownFilename } from "../lib/diff.ts";
import { queryLineElement } from "../lib/panels.ts";
import type { ReviewModel } from "../lib/reviewModels.ts";
import {
  applySymbolExpansion,
  EMPTY_SYMBOL_FOLDS,
  failedExpandedSymbols,
  presentRightLineSet,
  resolveEffectiveExpandedSymbols,
  symbolContextRequests,
  type SymbolFoldInfo,
} from "../lib/symbolExpand.ts";
import { toggleSymbolFold } from "../store.ts";
import { useDefinitionPeek } from "./DefinitionPeek.tsx";
import { MarkdownDiffView } from "./MarkdownDiffView.tsx";
import {
  FileSymbolsContext,
  AddedLinesNote,
  HunkHeaderContent,
  isNarrowHunkWidth,
  useDiffFileSymbols,
} from "./HunkSymbolLabel.tsx";

const EMPTY_SYMBOL_IDS: readonly string[] = [];
const EMPTY_EXPANDED_SYMBOLS: readonly OutlineSymbol[] = [];
const EMPTY_PINNED_KEYS: ReadonlySet<string> = new Set();

interface SymbolMetaContextValue {
  readonly foldsByRightLine?: ReadonlyMap<number, SymbolFoldInfo>;
  readonly baseHunks?: readonly DiffHunk[];
  readonly splicedSymbols?: readonly OutlineSymbol[];
  readonly failedSymbols?: readonly OutlineSymbol[];
  readonly pinnedLineKeys?: ReadonlySet<string>;
}

const DEFAULT_SYMBOL_META: SymbolMetaContextValue = {};

const SymbolMetaContext = createContext<SymbolMetaContextValue>(DEFAULT_SYMBOL_META);

const handleFoldRowKeyDown = (
  event: React.KeyboardEvent<HTMLElement>,
  path: string,
  symbolId: string,
): void => {
  if (
    matchesShortcut(event, "pr.foldRowActivate") ||
    matchesShortcut(event, "pr.toggleHunkSymbol")
  ) {
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    if (
      targetEl &&
      targetEl !== event.currentTarget &&
      targetEl.closest("input, textarea, select, [contenteditable]")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    toggleSymbolFold(path, symbolId);
  }
};

/** `mirror` marks the left pane's copy of a control the right pane also
    shows on the same unchanged line: it works by pointer, while assistive
    tech and Tab meet the control once, on the right. */
const SymbolFoldMarkerButton = ({
  fold,
  path,
  lineText,
  mirror = false,
}: {
  fold: SymbolFoldInfo;
  path: string;
  lineText: string;
  mirror?: boolean;
}): ReactNode => {
  const isFolded = fold.folded !== false;
  // Split view's CSS places the marker in the two columns before the
  // line's first character.
  const indent = indentColumns(lineText);
  return (
    <button
      type="button"
      className="marker symbol-fold-marker"
      data-testid="symbol-fold-marker"
      data-symbol-id={fold.symbolId}
      style={{ "--fold-indent": indent }}
      aria-hidden={mirror || undefined}
      tabIndex={mirror ? -1 : undefined}
      aria-label={isFolded ? `Unfold ${fold.symbolName}` : `Fold ${fold.symbolName}`}
      aria-expanded={!isFolded}
      onClick={(event) => {
        event.stopPropagation();
        toggleSymbolFold(path, fold.symbolId);
      }}
    >
      {isFolded ? "▸" : "▾"}
    </button>
  );
};

const SymbolFoldPill = ({
  fold,
  path,
  lineText,
  mirror = false,
}: {
  fold: SymbolFoldInfo;
  path: string;
  lineText: string;
  mirror?: boolean;
}): ReactNode => {
  const hasOpeningBrace = lineText.trimEnd().endsWith("{");
  return (
    <button
      type="button"
      className="symbol-fold-pill"
      data-testid="symbol-fold-pill"
      data-symbol-id={fold.symbolId}
      aria-hidden={mirror || undefined}
      tabIndex={mirror ? -1 : undefined}
      aria-label={`Unfold ${fold.symbolName} (${fold.hiddenCount} unchanged ${
        fold.hiddenCount === 1 ? "line" : "lines"
      })`}
      onClick={(event) => {
        event.stopPropagation();
        toggleSymbolFold(path, fold.symbolId);
      }}
    >
      <span className="symbol-fold-braces">{hasOpeningBrace ? "⋯ }" : "{ ⋯ }"}</span>
      {"  "}
      <span className="symbol-fold-count">
        {`${fold.hiddenCount} unchanged ${fold.hiddenCount === 1 ? "line" : "lines"}`}
      </span>
    </button>
  );
};

const EMPTY_RIGHT_LINES: ReadonlySet<number> = new Set();

const FileSymbolsProvider = ({
  file,
  placeholder,
  narrow,
  highlightedRightLines,
  children,
}: {
  file: DiffFile;
  placeholder: boolean;
  narrow: boolean;
  highlightedRightLines?: readonly string[] | null;
  children: ReactNode;
}): ReactNode => {
  const symbolMeta = useContext(SymbolMetaContext);
  const fileSymbols = useDiffFileSymbols(
    file,
    placeholder,
    narrow,
    undefined,
    highlightedRightLines,
    symbolMeta.baseHunks ?? file.hunks,
    symbolMeta.splicedSymbols ?? EMPTY_EXPANDED_SYMBOLS,
    symbolMeta.failedSymbols,
    symbolMeta.pinnedLineKeys,
  );
  return <FileSymbolsContext.Provider value={fileSymbols}>{children}</FileSymbolsContext.Provider>;
};

const collectPinnedLineKeys = (
  placements: ThreadPlacements,
  annotationPlacements: AnnotationPlacements,
  noteGroups: ReadonlyMap<string, NotePayload[]> | undefined,
  composer: ComposerTarget | null,
  noteForm: { side: Side; line: number } | null,
  draftRanges?: ReadonlySet<string>,
): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const k of placements.groups.keys()) keys.add(k);
  for (const k of placements.ranges) keys.add(k);
  for (const k of annotationPlacements.groups.keys()) keys.add(k);
  for (const k of annotationPlacements.ranges.keys()) keys.add(k);
  if (noteGroups) {
    for (const k of noteGroups.keys()) keys.add(k);
  }
  if (draftRanges) {
    for (const k of draftRanges) keys.add(k);
  }
  if (composer) {
    if (composer.startSide !== undefined && composer.startSide !== composer.side) {
      if (composer.startLine !== undefined) {
        keys.add(`${composer.startSide}:${composer.startLine}`);
      }
      const rightLo = Math.min(composer.rightStartLine ?? composer.line, composer.line);
      const rightHi = Math.max(composer.rightStartLine ?? composer.line, composer.line);
      for (let line = rightLo; line <= rightHi; line++) {
        keys.add(`${composer.side}:${line}`);
      }
    } else {
      const lo = Math.min(composer.startLine ?? composer.line, composer.line);
      const hi = Math.max(composer.startLine ?? composer.line, composer.line);
      for (let line = lo; line <= hi; line++) {
        keys.add(`${composer.side}:${line}`);
      }
    }
  }
  if (noteForm) {
    keys.add(`${noteForm.side}:${noteForm.line}`);
  }
  return keys.size > 0 ? keys : EMPTY_PINNED_KEYS;
};

const SymbolExpansionMount = <F extends PlacementFile>({
  file,
  scope,
  revs,
  placements,
  noteGroups,
  draftRanges,
  onUpdate,
}: {
  file: F;
  scope: string;
  revs: DiffResponse["revs"] | null;
  placements: ThreadPlacements;
  noteGroups?: ReadonlyMap<string, NotePayload[]>;
  draftRanges: ReadonlySet<string>;
  onUpdate: (state: {
    baseFile: F;
    file: F;
    symbolMeta: SymbolMetaContextValue;
    annotationPlacements: AnnotationPlacements;
  }) => void;
}): ReactNode => {
  const {
    file: shown,
    symbolMeta,
    annotationPlacements,
  } = useSymbolExpansion(file, scope, revs, placements, noteGroups, draftRanges);
  useLayoutEffect(() => {
    onUpdate({
      baseFile: file,
      file: shown,
      symbolMeta,
      annotationPlacements,
    });
  }, [file, shown, symbolMeta, annotationPlacements, onUpdate]);
  return null;
};

const usePlacementsWithSymbols = <F extends PlacementFile>(
  file: F,
  revs: DiffResponse["revs"] | null,
  noteGroups: ReadonlyMap<string, NotePayload[]> | undefined,
  hasRenderPropChildren: boolean,
  lineDraftEntries: readonly LineDraftEntry[] = EMPTY_LINE_DRAFTS,
  scopeOverride?: string,
  expandThreads = true,
): {
  scope: string;
  placements: ThreadPlacements;
  draftPlacements: DraftPlacements;
  shownPresent: ReadonlySet<string>;
  shown: F;
  deletedThreadId: string | null;
  symbolMeta: SymbolMetaContextValue;
  annotationPlacements: AnnotationPlacements;
  expansionMount: ReactNode;
} => {
  const surface = useContext(DiffSurfaceContext);
  const isCommit = surface.kind === "commit";
  const scopeKey = isCommit ? `commit:${surface.oid}` : "";
  const path = file.displayPath ?? file.path ?? file.oldPath ?? "";
  const canExpandSymbols = Boolean(
    expandThreads &&
    hasRenderPropChildren &&
    file.hunks &&
    file.hunks.length > 0 &&
    !file.binary &&
    !file.present &&
    path !== "" &&
    !isMarkdownFilename(path) &&
    !isSvgFilename(path) &&
    !isMermaidFilename(path),
  );
  const stateKey = useUi((state) => {
    const baseScope = scopeOverride ?? (isCommit ? scopeKey : state.scope);
    if (!canExpandSymbols) return baseScope;
    const sv = state.symbolView[path];
    const expLen = sv?.expanded.length ?? 0;
    const c = isCommit ? null : state.composer;
    const hasComposer = c !== null && (c.path === null || c.path === undefined || c.path === path);
    const nf = isCommit ? null : state.noteForm;
    const hasNoteForm = nf !== null && (state.dir === null || state.path === path);
    if (expLen === 0 && !hasComposer && !hasNoteForm) {
      return baseScope;
    }
    return `${baseScope}\0${expLen > 0 ? "1" : "0"}\0${
      hasComposer ? `${c.side}:${c.line}:${c.startSide ?? ""}:${c.startLine ?? ""}` : ""
    }\0${hasNoteForm ? `${nf.side}:${nf.line}` : ""}`;
  });
  const nulIdx = stateKey.indexOf("\0");
  const scope = nulIdx === -1 ? stateKey : stateKey.slice(0, nulIdx);
  const hasExpandedSymbols = nulIdx !== -1 && stateKey[nulIdx + 1] === "1";

  const {
    placements,
    draftPlacements,
    shownPresent,
    file: threadShown,
    deletedThreadId,
  } = useThreadPlacements(file, scope, revs, expandThreads, undefined, lineDraftEntries);
  const annotationPlacements = useAnnotationPlacements(threadShown, scope, revs);

  const unexpandedSymbolMeta = useMemo((): SymbolMetaContextValue => {
    if (!canExpandSymbols || hasExpandedSymbols) return DEFAULT_SYMBOL_META;
    const ui = useUi.getState();
    const c =
      ui.composer !== null &&
      (ui.composer.path === null || ui.composer.path === undefined || ui.composer.path === path)
        ? ui.composer
        : null;
    const nf = ui.noteForm !== null && (ui.dir === null || ui.path === path) ? ui.noteForm : null;
    if (
      placements.groups.size === 0 &&
      placements.ranges.size === 0 &&
      annotationPlacements.groups.size === 0 &&
      annotationPlacements.ranges.size === 0 &&
      (noteGroups?.size ?? 0) === 0 &&
      draftPlacements.ranges.size === 0 &&
      c === null &&
      nf === null
    ) {
      return DEFAULT_SYMBOL_META;
    }
    const pinnedLineKeys = collectPinnedLineKeys(
      placements,
      annotationPlacements,
      noteGroups,
      c,
      nf,
      draftPlacements.ranges,
    );
    return pinnedLineKeys.size > 0 ? { pinnedLineKeys } : DEFAULT_SYMBOL_META;
  }, [
    canExpandSymbols,
    hasExpandedSymbols,
    path,
    placements,
    annotationPlacements,
    noteGroups,
    draftPlacements.ranges,
    stateKey,
  ]);

  const [expansionState, setExpansionState] = useState<{
    baseFile: F;
    file: F;
    symbolMeta: SymbolMetaContextValue;
    annotationPlacements: AnnotationPlacements;
  } | null>(null);

  const activeExpansion =
    hasExpandedSymbols && expansionState !== null && expansionState.baseFile === threadShown
      ? expansionState
      : null;

  return {
    scope,
    placements,
    draftPlacements,
    shownPresent,
    shown: activeExpansion ? activeExpansion.file : threadShown,
    deletedThreadId,
    symbolMeta: activeExpansion ? activeExpansion.symbolMeta : unexpandedSymbolMeta,
    annotationPlacements: activeExpansion
      ? activeExpansion.annotationPlacements
      : annotationPlacements,
    expansionMount: hasExpandedSymbols ? (
      <SymbolExpansionMount
        file={threadShown}
        scope={scope}
        revs={revs}
        placements={placements}
        noteGroups={noteGroups}
        draftRanges={draftPlacements.ranges}
        onUpdate={setExpansionState}
      />
    ) : null,
  };
};

const useSymbolExpansion = <F extends PlacementFile>(
  file: F,
  scope: string,
  revs: DiffResponse["revs"] | null,
  placements: ThreadPlacements,
  noteGroupsProp?: ReadonlyMap<string, NotePayload[]>,
  draftRanges: ReadonlySet<string> = EMPTY_PINNED_KEYS,
): {
  file: F;
  symbolMeta: SymbolMetaContextValue;
  annotationPlacements: AnnotationPlacements;
} => {
  const isCommit = useContext(DiffSurfaceContext).kind === "commit";
  const path = file.displayPath ?? file.path ?? file.oldPath ?? "";
  const session = useConsumerSession();
  const parentSymbols = useContext(FileSymbolsContext);
  const fetchedSymbols = useDiffFileSymbols(file.hunks ? file : null, false, false);
  const newOutline = fetchedSymbols.loaded ? fetchedSymbols.newOutline : parentSymbols.newOutline;
  const correspondence = fetchedSymbols.loaded
    ? fetchedSymbols.correspondence
    : parentSymbols.correspondence;

  const symbolView = useUi((state) => (path ? state.symbolView[path] : undefined));
  const unfoldedIds = symbolView?.unfolded ?? EMPTY_SYMBOL_IDS;

  const effectiveExpandedSymbols = useMemo(
    () =>
      resolveEffectiveExpandedSymbols({
        symbolView,
        newOutline,
        baseHunks: file.hunks ?? [],
        correspondence,
      }),
    [symbolView, newOutline, file.hunks, correspondence],
  );

  // F3: Only walk `file.hunks` to build `basePresentRightLines` when a symbol is expanded.
  const basePresentRightLines = useMemo(
    () =>
      effectiveExpandedSymbols.length > 0 && file.hunks
        ? presentRightLineSet(file.hunks)
        : EMPTY_RIGHT_LINES,
    [effectiveExpandedSymbols.length, file.hunks],
  );

  const sides = useMemo(() => diffSides(revs, file), [revs, file]);
  const rightBlob = sides?.right ?? null;
  const binary = file.binary ?? false;

  const lineRequests = useMemo((): BlobLinesRequest[] => {
    if (binary || !file.hunks || !rightBlob || effectiveExpandedSymbols.length === 0) {
      return NO_REGIONS;
    }
    return symbolContextRequests(
      effectiveExpandedSymbols,
      basePresentRightLines,
      rightBlob.rev,
      rightBlob.path,
    );
  }, [binary, file.hunks, rightBlob, effectiveExpandedSymbols, basePresentRightLines]);

  const { linesFor, filled } = useSettledBlobLines(lineRequests, rightBlob);

  const failedSymbols = useMemo(
    () =>
      rightBlob && effectiveExpandedSymbols.length > 0
        ? failedExpandedSymbols(
            effectiveExpandedSymbols,
            basePresentRightLines,
            rightBlob.rev,
            rightBlob.path,
            linesFor,
          )
        : EMPTY_EXPANDED_SYMBOLS,
    [rightBlob, effectiveExpandedSymbols, basePresentRightLines, linesFor],
  );

  // Splice context lines before running `useAnnotationPlacements` so annotations
  // on newly spliced lines inside an expanded container are placed and prevent
  // folding their enclosing member symbol (B1).
  const splicedUnfoldedFile = useMemo((): F => {
    if (effectiveExpandedSymbols.length === 0 || !file.hunks || filled.length === 0) {
      return file;
    }
    return spliceContext({ ...file, hunks: file.hunks }, filled);
  }, [file, effectiveExpandedSymbols.length, filled]);

  const annotationPlacements = useAnnotationPlacements(splicedUnfoldedFile, scope, revs);
  const fallbackNoteGroups = useNoteGroups(
    isCommit || noteGroupsProp !== undefined ? "" : path,
    session ?? undefined,
  );
  const noteGroups = noteGroupsProp ?? fallbackNoteGroups;
  const composer = useUi((state) => {
    if (isCommit) return null;
    const c = state.composer;
    if (!c) return null;
    if (c.path !== null && c.path !== undefined && c.path !== path) return null;
    return c;
  });
  const noteForm = useUi((state) => {
    if (isCommit) return null;
    if (state.dir !== null && state.path !== path) return null;
    return state.noteForm;
  });

  const pinnedLineKeys = useMemo(
    (): ReadonlySet<string> =>
      collectPinnedLineKeys(
        placements,
        annotationPlacements,
        noteGroups,
        composer,
        noteForm,
        draftRanges,
      ),
    [placements, annotationPlacements, noteGroups, composer, noteForm, draftRanges],
  );

  const hasExpandedSymbols = effectiveExpandedSymbols.length > 0;
  const navUnfoldSpec = useUi((state) => {
    if (!hasExpandedSymbols) return "";
    const keys: string[] = [];
    const focusMatchesFile = isCommit
      ? state.activeCommit?.path === path
      : state.dir === null || state.path === path;
    if (state.focusLine && focusMatchesFile) {
      keys.push(state.focusLine);
    }
    if (!isCommit && state.revealRequest?.path === path && state.revealRequest.target) {
      keys.push(state.revealRequest.target);
    }
    if (!isCommit && state.restorePin?.path === path) {
      keys.push(state.restorePin.key);
    }
    return keys.join("\0");
  });
  const unfoldLineKeys = useMemo(
    (): ReadonlySet<string> | undefined =>
      navUnfoldSpec ? new Set(navUnfoldSpec.split("\0")) : undefined,
    [navUnfoldSpec],
  );

  const unfoldedSet = useMemo(() => new Set(unfoldedIds), [unfoldedIds]);

  const expandedResult = useMemo(() => {
    if (effectiveExpandedSymbols.length === 0 || !file.hunks) {
      return {
        file,
        foldsByRightLine: EMPTY_SYMBOL_FOLDS,
        splicedSymbols: EMPTY_EXPANDED_SYMBOLS,
      };
    }
    return applySymbolExpansion(
      { ...file, hunks: file.hunks },
      filled,
      effectiveExpandedSymbols,
      unfoldedSet,
      correspondence,
      pinnedLineKeys,
      unfoldLineKeys,
    );
  }, [
    file,
    filled,
    effectiveExpandedSymbols,
    unfoldedSet,
    correspondence,
    pinnedLineKeys,
    unfoldLineKeys,
  ]);

  const symbolMeta = useMemo(
    (): SymbolMetaContextValue => ({
      foldsByRightLine: expandedResult.foldsByRightLine,
      baseHunks: file.hunks,
      splicedSymbols: expandedResult.splicedSymbols,
      failedSymbols,
      pinnedLineKeys: pinnedLineKeys.size > 0 ? pinnedLineKeys : undefined,
    }),
    [
      expandedResult.foldsByRightLine,
      file.hunks,
      expandedResult.splicedSymbols,
      failedSymbols,
      pinnedLineKeys,
    ],
  );

  return {
    file: expandedResult.file,
    symbolMeta,
    annotationPlacements,
  };
};

const isCrossSideTarget = (target: ComposerTarget): boolean =>
  target.startSide !== undefined && target.startSide !== target.side;

const composerLocationLabel = (
  target: ComposerTarget,
  resolved?: { side: Side; line: number; startLine?: number; startSide?: Side } | null,
): string => {
  const effective =
    resolved &&
    isCrossSideTarget(target) &&
    (resolved.startSide !== target.startSide || resolved.startLine === undefined)
      ? resolved
      : target;
  return sideLineLabel(
    effective.side,
    effective.line,
    effective.startLine ?? null,
    effective.startSide,
  );
};

const canExpandThreads = (
  expand: boolean,
  binary: boolean,
  file: PlacementFile,
  hunks: DiffFile["hunks"] | undefined,
  rightBlob: { rev: string; path: string } | null,
): boolean => expand && !binary && !file.present && hunks !== undefined && rightBlob !== null;

const resolveComposerRangeAnchor = (
  file: DiffFile | null,
  target: ComposerTarget,
  rowRevs?: DiffResponse["revs"] | null,
): SuggestionAnchor | null =>
  isCrossSideTarget(target)
    ? null
    : resolveRangeAnchor(file, target.side, target.line, target.startLine ?? null, rowRevs);

const initRenderedLineSet = (f: PlacementFile | undefined): Set<number> => {
  const set = new Set<number>();
  const present = f?.present;
  if (!present) return set;
  for (const key of present) {
    if (key.startsWith("RIGHT:")) {
      const n = Number(key.slice(6));
      if (Number.isFinite(n)) set.add(n);
    }
  }
  return set;
};

const buildComposerTarget = (
  path: string | null,
  side: Side,
  line: number,
  lineSelection: UiState["lineSelection"],
  activePanelId: string | undefined,
): ComposerTarget => {
  const activeSelection =
    lineSelection !== null && path !== null && inSelection(lineSelection, path, side, line)
      ? lineSelection
      : null;
  const model =
    path !== null ? (reviewModel(activePanelId, path) ?? reviewModel(undefined, path)) : undefined;
  const placed = (): Omit<ComposerTarget, "path"> => {
    if (model?.commentTarget) {
      const selStart = activeSelection
        ? Math.min(activeSelection.anchor, activeSelection.head)
        : line;
      const selEnd = activeSelection
        ? Math.max(activeSelection.anchor, activeSelection.head)
        : line;
      return model.commentTarget(side, selStart, selEnd);
    }
    return activeSelection ? selectionAnchor(activeSelection) : { side, line };
  };
  /** The versions a selection counts in; null when they are not known, or not what placed it. */
  const versionsOf = (selection: LineSelection): SideRevs | null => {
    const { revs = null } = selection;
    // Rendered rows say which lines are meant, and they are those of the version shown.
    const isPlaced = model?.commentTarget === undefined || isSameRevs(revs, model.revs);
    return isPlaced ? revs : null;
  };
  const target: ComposerTarget = {
    path: path ?? "",
    ...placed(),
    ...(activeSelection ? { selectedRevs: versionsOf(activeSelection) } : {}),
  };
  return {
    ...target,
    ...draftKeyOnRow(target, model?.placedDrafts?.(), useUi.getState().drafts),
  };
};

const hunkHeaderSuffix = (header: string): string => {
  const match = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(.*)$/.exec(header);
  return match?.[1] ?? "";
};

/**
 * Clips `file.hunks` to rows where the `focusSide` line number falls within
 * `[fromLine, toLine]` inclusive, preserving full paired `del`/`add`
 * modification blocks whenever any row in that block overlaps the window.
 */
export const sliceDiffFileToWindow = (
  file: DiffFile,
  focusSide: Side,
  fromLine: number,
  toLine: number,
): DiffFile => {
  const slicedHunks: DiffHunk[] = [];
  const lineMatches = (line: DiffLine): boolean => {
    const n = focusSide === "LEFT" ? line.oldNumber : line.newNumber;
    return n !== null && n >= fromLine && n <= toLine;
  };

  for (const hunk of file.hunks) {
    type Block = {
      lines: DiffLine[];
      oldStart: number;
      newStart: number;
      matches: boolean;
    };
    const blocks: Block[] = [];
    let runningOld = hunk.oldStart;
    let runningNew = hunk.newStart;
    let i = 0;

    while (i < hunk.lines.length) {
      const line = hunk.lines[i]!;
      if (line.type === "context") {
        const blockLines: DiffLine[] = [line];
        const blockOld = line.oldNumber ?? runningOld;
        const blockNew = line.newNumber ?? runningNew;
        runningOld = blockOld + 1;
        runningNew = blockNew + 1;
        i += 1;
        while (i < hunk.lines.length && hunk.lines[i]!.type === "meta") {
          blockLines.push(hunk.lines[i]!);
          i += 1;
        }
        blocks.push({
          lines: blockLines,
          oldStart: blockOld,
          newStart: blockNew,
          matches: lineMatches(line),
        });
        continue;
      }
      if (line.type === "meta") {
        if (blocks.length > 0) {
          blocks[blocks.length - 1]!.lines.push(line);
        }
        i += 1;
        continue;
      }
      const blockLines: DiffLine[] = [];
      const blockOld = runningOld;
      const blockNew = runningNew;
      let matches = false;
      while (i < hunk.lines.length && hunk.lines[i]!.type === "del") {
        const del = hunk.lines[i]!;
        blockLines.push(del);
        if (del.oldNumber !== null) runningOld = del.oldNumber + 1;
        else runningOld += 1;
        if (lineMatches(del)) matches = true;
        i += 1;
      }
      while (i < hunk.lines.length && hunk.lines[i]!.type === "add") {
        const add = hunk.lines[i]!;
        blockLines.push(add);
        if (add.newNumber !== null) runningNew = add.newNumber + 1;
        else runningNew += 1;
        if (lineMatches(add)) matches = true;
        i += 1;
      }
      while (i < hunk.lines.length && hunk.lines[i]!.type === "meta") {
        blockLines.push(hunk.lines[i]!);
        i += 1;
      }
      if (blockLines.length > 0) {
        blocks.push({
          lines: blockLines,
          oldStart: blockOld,
          newStart: blockNew,
          matches,
        });
      }
    }

    let firstMatch = -1;
    let lastMatch = -1;
    for (let b = 0; b < blocks.length; b++) {
      if (blocks[b]!.matches) {
        if (firstMatch === -1) firstMatch = b;
        lastMatch = b;
      }
    }
    if (firstMatch === -1) continue;

    const keptLines: DiffLine[] = [];
    for (let b = firstMatch; b <= lastMatch; b++) {
      keptLines.push(...blocks[b]!.lines);
    }
    if (keptLines.length === 0) continue;

    let firstOld: number | null = null;
    let firstNew: number | null = null;
    for (const l of keptLines) {
      if ((l.type === "context" || l.type === "del") && firstOld === null && l.oldNumber !== null) {
        firstOld = l.oldNumber;
      }
      if ((l.type === "context" || l.type === "add") && firstNew === null && l.newNumber !== null) {
        firstNew = l.newNumber;
      }
    }
    const oldStart = firstOld ?? (hunk.oldStart === 0 ? 0 : blocks[firstMatch]!.oldStart);
    const newStart = firstNew ?? (hunk.newStart === 0 ? 0 : blocks[firstMatch]!.newStart);
    const stripped = hunkHeaderSuffix(hunk.header).trim();
    const header = hunk.header.startsWith("@@ ") ? stripped : hunk.header;
    slicedHunks.push({
      ...hunk,
      header,
      oldStart,
      newStart,
      lines: keptLines,
    });
  }

  return {
    ...file,
    displayPath: file.displayPath ?? file.path ?? file.oldPath ?? "",
    hunks: slicedHunks,
  };
};

export interface DiffRowsSliceProps {
  /** Full DiffFile from `useDiff` (DiffRowsSlice clips hunks to `[fromLine, toLine]` on `focusSide`). */
  file: DiffFile;
  /** Revisions `{ left, right }` from `DiffResponse.revs`. */
  revs: { left: string; right: string };
  /** Active scope string (`"head"`, commit oid, `"since:..."`). */
  scope: string;
  /** Side of the focused appearance (`"LEFT"` or `"RIGHT"`). */
  focusSide: Side;
  /** 1-based line of the focused appearance. */
  focusLine: number;
  /** Inclusive 1-based line window `[fromLine, toLine]` on `focusSide` to clip hunks to. */
  fromLine: number;
  toLine: number;
  /** Optional AST-exact token span to highlight as `find-current` on the focused row. */
  activeSpan?: SliceTokenSpan | null;
  /** Optional peer AST token spans (`"LEFT:10"` / `"RIGHT:10"` -> segments) to highlight as `occurrence`. */
  peerSpansByKey?: ReadonlyMap<string, readonly Segment[]> | null;
  /** Optional view mode override (defaults to `useUi(s => s.view)`). */
  view?: "unified" | "split";
  /** Optional wrap override (defaults to `useUi(s => s.wrap)`). */
  wrap?: boolean;
  /** Dedicated panel ID (defaults to `"rabbit-hole"`) for isolated `ReviewModel` registration. */
  panelId?: string;
  /** Null while the excerpt has no rows to draw. */
  ref?: Ref<DiffRowsSliceHandle | null>;
}

export interface DiffRowsSliceHandle {
  /** Opens the line composer on a row, with the saved draft placed there, if any. */
  readonly openComposer: (side: Side, line: number) => void;
}

const DiffRowsSliceTable = ({
  shown,
  fullHunks,
  scope,
  path,
  revs,
  view,
  wrap,
  focusKey,
  noteGroups,
}: {
  shown: DiffFile;
  fullHunks: DiffHunk[];
  scope: string;
  path: string;
  revs: { left: string; right: string };
  view: "unified" | "split";
  wrap: boolean;
  focusKey: string;
  noteGroups: Map<string, NotePayload[]>;
}): ReactNode => {
  const fullFileContext = useMemo(
    () => (shown.hunks === fullHunks ? shown : { ...shown, hunks: fullHunks }),
    [shown, fullHunks],
  );
  const oneSided = isOneSided(shown);
  const sliceViewMode = view === "split" && !oneSided ? "split" : "unified";
  return (
    <DiffFileContext.Provider value={fullFileContext}>
      <DiffTableWithMarks shown={shown} scope={scope} tablePath={path} revs={revs} source={null}>
        <table
          className={`diff-table${wrap ? "" : " nowrap"}${sliceViewMode === "split" ? " split" : ""}`}
          data-one-sided={view === "split" && oneSided ? oneSided : undefined}
          data-path={path}
          data-old-path={shown.oldPath ?? path}
          data-rev-left={revs.left}
          data-rev-right={revs.right}
          data-left-commit={shown.leftCommit ?? undefined}
        >
          {/* No move lane: an excerpt never draws moves (MoveContext is null here). */}
          {sliceViewMode === "split" ? (
            <SplitColgroup ratio={50} tableWidthPx={null} blameOpen={false} moveLane={false} />
          ) : (
            <UnifiedColgroup
              blameOpen={false}
              oneSided={view === "split" ? oneSided : null}
              moveLane={false}
            />
          )}
          <WrapCharsContext.Provider value={null}>
            {sliceViewMode === "split" ? (
              <SplitRows
                file={shown}
                targetAnchor={focusKey}
                placeholder={false}
                splitRatio={50}
                noteGroups={noteGroups}
                narrow={true}
                moveLane={false}
              />
            ) : (
              <UnifiedRows
                file={shown}
                targetAnchor={focusKey}
                placeholder={false}
                noteGroups={noteGroups}
                oneSided={view === "split" ? oneSided : null}
                moveLane={false}
                narrow={true}
              />
            )}
          </WrapCharsContext.Provider>
        </table>
      </DiffTableWithMarks>
    </DiffFileContext.Provider>
  );
};

export const DiffRowsSlice = ({
  file,
  revs,
  scope,
  focusSide,
  focusLine,
  fromLine,
  toLine,
  activeSpan = null,
  peerSpansByKey = null,
  view: viewProp,
  wrap: wrapProp,
  panelId = "rabbit-hole",
  ref,
}: DiffRowsSliceProps): ReactNode => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pr = useUi((state) => state.pr);
  const storeView = useUi((state) => state.view);
  const storeWrap = useUi((state) => state.wrap);
  const view = viewProp ?? storeView;
  const wrap = wrapProp ?? storeWrap;
  const slicedFile = useMemo(
    () => sliceDiffFileToWindow(file, focusSide, fromLine, toLine),
    [file, focusSide, fromLine, toLine],
  );
  const path = slicedFile.displayPath ?? slicedFile.path ?? slicedFile.oldPath ?? "";
  const session = useSession().data;
  const sessionContextValue = useMemo(
    () => (pr && session ? { prKey: prKey(pr), session } : undefined),
    [pr, session],
  );
  const noteGroups = useNoteGroups(
    path,
    session ?? undefined,
    scope,
    slicedFile.newBlob ?? slicedFile.oldBlob,
    slicedFile.oldBlob,
  );
  const rowIdentity = useMemo(
    () => ({
      left: revs.left,
      right: revs.right,
      leftCommit: slicedFile.leftCommit ?? null,
    }),
    [revs.left, revs.right, slicedFile.leftCommit],
  );
  const hasRows = slicedFile.hunks.length > 0;
  useImperativeHandle<DiffRowsSliceHandle | null, DiffRowsSliceHandle | null>(
    ref,
    () =>
      hasRows
        ? {
            openComposer: (side, line) => {
              const { draftKey } = draftKeyOnRow(
                { path, side, line },
                reviewModel(panelId, path)?.placedDrafts?.(),
                useUi.getState().drafts,
              );
              openLineComposer(side, line, path, panelId, draftKey);
            },
          }
        : null,
    [hasRows, path, panelId],
  );
  const focusKey = `${focusSide}:${focusLine}`;
  const sliceFocusValue = useMemo<SliceFocusValue>(
    () => ({
      focusKey,
      activeSpan,
      peerSpansByKey,
    }),
    [focusKey, activeSpan, peerSpansByKey],
  );

  if (!hasRows) return null;

  return (
    <SessionContext.Provider value={sessionContextValue}>
      <SliceFocusContext.Provider value={sliceFocusValue}>
        <PanelIdContext.Provider value={panelId}>
          <FilePathContext.Provider value={path}>
            <SliceScopeContext.Provider value={scope}>
              <BlameGutterContext.Provider value={DEFAULT_BLAME_GUTTER}>
                <DiffSurfaceContext.Provider value={DEFAULT_DIFF_SURFACE}>
                  <MoveUI.MoveContext.Provider value={null}>
                    <PlaceKeeperContext.Provider value={NO_PLACE_KEEPING}>
                      <ReaderPlaceContext.Provider value={null}>
                        <ChunkRecyclerContext.Provider value={NO_RECYCLING}>
                          <div
                            ref={containerRef}
                            data-diff-slice=""
                            data-panel-id={panelId}
                            className="diff-table-wrap"
                          >
                            <PaneLineActions pane={containerRef} active={false} />
                            <PlacementsProvider
                              file={slicedFile}
                              revs={revs}
                              noteGroups={noteGroups}
                              scopeOverride={scope}
                              showUnplaced={false}
                              expandThreads={false}
                            >
                              {(shown) => (
                                <RowRevsContext.Provider value={rowIdentity}>
                                  <DiffRowsSliceTable
                                    shown={shown}
                                    fullHunks={file.hunks}
                                    scope={scope}
                                    path={path}
                                    revs={revs}
                                    view={view}
                                    wrap={wrap}
                                    focusKey={focusKey}
                                    noteGroups={noteGroups}
                                  />
                                </RowRevsContext.Provider>
                              )}
                            </PlacementsProvider>
                          </div>
                        </ChunkRecyclerContext.Provider>
                      </ReaderPlaceContext.Provider>
                    </PlaceKeeperContext.Provider>
                  </MoveUI.MoveContext.Provider>
                </DiffSurfaceContext.Provider>
              </BlameGutterContext.Provider>
            </SliceScopeContext.Provider>
          </FilePathContext.Provider>
        </PanelIdContext.Provider>
      </SliceFocusContext.Provider>
    </SessionContext.Provider>
  );
};

export {
  AnnotationRows,
  AnnotationsContext,
  chunkEstimate,
  chunkSeedPx,
  CodeHtml,
  ComposerRow,
  cssEscape,
  DependencyItemsContext,
  diffCellMarksKey,
  AwaitedNoteForm,
  DiffFileContext,
  DraftCard,
  DraftPlacementsContext,
  EMPTY_PLACED_DRAFTS,
  FilePathContext,
  GutterCell,
  hasFindCurrent,
  hasOccurrenceMark,
  HunkHead,
  LineDraftRows,
  NO_SPLIT_RATIO,
  NoteChips,
  NoteFormRow,
  notesAt,
  PlacementsContext,
  PlacementsProvider,
  renderDiffCellHtml,
  RestoreSelection,
  RowRevsContext,
  ThreadsRow,
  useRowPrefsKey,
};
