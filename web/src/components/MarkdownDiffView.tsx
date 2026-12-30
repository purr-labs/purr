import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Circle, Link2, Square } from "lucide-react";
import { useQueries } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { escapeHtml, escapeHtmlWithSwatches } from "@purr/highlight";
import {
  type DiffFile,
  type DiffResponse,
  type MarksPayload,
  type NotePayload,
  type Side,
} from "@purr/api-types";
import { chunkId } from "../lib/blockHeights.ts";
import { effectiveView, whitespaceMarks } from "../lib/diff.ts";
import { findSegments } from "../lib/find.ts";
import { EMPTY_SEGMENTS, findMarkedHtml, occurrenceMarkedHtml } from "../lib/findMarks.ts";
import type { Segment } from "../lib/intraline.ts";
import { CHUNK_ROWS, chunkList, type ChunkRanges } from "../lib/largeDiff.ts";
import {
  buildMarkdownDiff,
  buildRenderedFindModel,
  buildRenderedNavModel,
  buildSplitMarkdownRows,
  composeIntralineHtml,
  decodeHtmlText,
  isRenderedLineCovered,
  resolveRenderedCommentTarget,
  resolveRenderedMarkSpan,
  tableRowFindText,
  type MarkdownDiffModel,
  type MarkdownSideContext,
  type RenderedMarkdownLine,
  type SplitMarkdownRow,
} from "../lib/markdownDiff.ts";
import type { Coverage } from "../lib/reviewProgress.ts";
import { markRanges } from "../lib/markRanges.ts";
import { jumpToMermaidSourceLine, useMermaidSemanticDiff } from "../lib/useMermaidSemanticDiff.ts";
import { createPanZoomSyncGroup } from "../lib/usePanZoom.ts";
import { queryLineElement } from "../lib/panels.ts";
import { OpenAtChangeContext } from "../lib/openAtChange.ts";
import { PLACEHOLDER_ATTRIBUTE, PlaceKeeperContext, usePlaceBlock } from "../lib/placeKeeper.ts";
import { resolveCommentLink } from "../lib/commentLinkTarget.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import { occurrenceSegmentsForKey } from "../lib/selectionOccurrences.ts";
import {
  annotationsAt,
  threadsAt,
  type AnnotationPlacements,
  type ThreadPlacements,
} from "../lib/threadPlacement.ts";
import { isHighlightableSnippet, useHighlightSnippetsTarget } from "../lib/useSnippetHighlight.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { useBlob } from "../queries/blob.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import {
  highlightSnippetQuery,
  type CachedHighlightSnippet,
} from "../queries/highlightSnippets.ts";
import { useCommentLinkContext, useConsumerSession } from "../queries.ts";
import { useWebUrl } from "../queries/auth.ts";
import type { DraftPlacements, PlacedLineDraft } from "../lib/drafts.ts";
import { inSelection } from "../lib/lineSelection.ts";
import {
  composerDraftKey,
  focusOn,
  selectNoteForm,
  useUi,
  type RenderedDiffViewMode,
} from "../store.ts";
import { useTheme } from "../theme.ts";
import { css, cva } from "styled-system/css";
import { Badge, Button, Notice, Segmented, Toggle } from "@/ui";
import { formatBytes } from "../lib/storageFormat.ts";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { MermaidHighlightDiffToggle } from "./MermaidDiffView.tsx";
import {
  AnnotationRows,
  AnnotationsContext,
  BlameGutterContext,
  chunkEstimate,
  chunkSeedPx,
  CodeHtml,
  ComposerRow,
  DependencyItemsContext,
  diffCellMarksKey,
  AwaitedNoteForm,
  DiffFileContext,
  DiffTableWithMarks,
  DraftPlacementsContext,
  EMPTY_PLACED_DRAFTS,
  GUTTER_WIDTH,
  GutterCell,
  hasFindCurrent,
  hasOccurrenceMark,
  HunkHead,
  LineDraftRows,
  MarksCoverageContext,
  NO_SPLIT_RATIO,
  NoteChips,
  NoteFormRow,
  notesAt,
  PanelIdContext,
  PlacementsContext,
  PlacementsProvider,
  ReplacedRows,
  renderDiffCellHtml,
  RestoreSelection,
  RowChunk,
  SplitColgroup,
  SplitCommentRow,
  SplitResizeHandle,
  ThreadsRow,
  useBlockScope,
  useRowPrefsKey,
  useSplitTableWidth,
  type PlacementFile,
} from "./DiffPane.tsx";
import { handleCommentLinkClick, handleMarkdownImageClick } from "./RenderedMarkdown.tsx";
import { RENDERED_VIEW_OPTIONS } from "./ImageDiffView.tsx";
import { useReadScope } from "../lib/readScope.tsx";
import { judgedImageUrl, useMintedRender, type ImageResolve } from "../queries/assetUrls.ts";
import type { ResolvedImage } from "../lib/heldImage.ts";
import { BlockImagesContext, useHeldNotices, useImageRecovery } from "./MarkdownImages.tsx";
import { useNoAccount, usePrIncarnation } from "../queries/acting.ts";
import { changeRawUrl, repoRawUrl } from "../queries/raw.ts";

const mermaidPreviewCellClass = css({
  paddingBlock: "3",
  paddingInline: "4",
  verticalAlign: "top",
});

const mermaidPreviewHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  paddingBlockEnd: "2",
});

const mermaidPreviewMetaClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  fontSize: "small",
  color: "text.muted",
});

const mermaid2UpClass = css({
  display: "flex",
  gap: "4",
  flexWrap: "wrap",
});

const mermaid2UpPaneClass = css({
  flex: "[1]",
  minWidth: "[260px]",
  display: "flex",
  flexDirection: "column",
  gap: "1.5",
});

const mermaid2UpLabelRecipe = cva({
  base: {
    fontSize: "small",
    fontWeight: "semibold",
  },
  variants: {
    tone: {
      removed: { color: "red" },
      added: { color: "green" },
    },
  },
});

interface MermaidFenceGroup {
  /** Stable key for source-expansion toggles (content + fence identity, not positional blockId). */
  stableKey: string;
  /** Line IDs (unified) or split row IDs (split) belonging exclusively to this Mermaid fence. */
  memberIds: ReadonlySet<string>;
  /** First member ID in document order where the preview row is inserted. */
  firstMemberId: string;
  before: string | null;
  after: string | null;
  status: "unchanged" | "added" | "removed" | "edited";
  /** True when one side is Mermaid and the paired side is a non-Mermaid code fence (never collapse). */
  isMixedLanguage: boolean;
  /** Combined base source range across all lines in this fence. */
  leftRange: readonly [number, number] | null;
  /** Combined head source range across all lines in this fence. */
  rightRange: readonly [number, number] | null;
  /** Exact 1-based first body line of the base fence (unwidened by list markers). */
  leftBodyStartLine: number | null;
  /** Exact 1-based first body line of the head fence (unwidened by list markers). */
  rightBodyStartLine: number | null;
}

const mergeRange = (
  current: readonly [number, number] | null,
  next: readonly [number, number] | null | undefined,
): readonly [number, number] | null => {
  if (!next) return current;
  if (!current) return [next[0], next[1]];
  return [Math.min(current[0], next[0]), Math.max(current[1], next[1])];
};

const fenceIdentityForLine = (line: RenderedMarkdownLine): string | null => {
  const fm = line.fenceMeta;
  if (!fm || (!fm.isMermaid && !fm.leftIsMermaid)) return null;
  if (fm.leftFenceId !== undefined) {
    return `pair:${fm.leftFenceId}|${fm.fenceId}`;
  }
  return line.status === "removed" ? `left:${fm.fenceId}` : `right:${fm.fenceId}`;
};

const fenceIdentityForSplitRow = (row: SplitMarkdownRow): string | null => {
  const lfm = row.left?.fenceMeta;
  const rfm = row.right?.fenceMeta;
  const leftMermaid = Boolean(lfm?.isMermaid);
  const rightMermaid = Boolean(rfm?.isMermaid);
  if (!leftMermaid && !rightMermaid) return null;
  if (lfm && rfm) return `pair:${lfm.fenceId}|${rfm.fenceId}`;
  if (lfm) return `left:${lfm.fenceId}`;
  return `right:${rfm!.fenceId}`;
};

const buildStableMermaidKey = (
  docScope: string,
  before: string | null,
  after: string | null,
  occurrence: number,
): string => `${docScope}\0${occurrence}\0${before ?? ""}\0${after ?? ""}`;

interface MermaidDraftGroup {
  ident: string;
  memberIds: Set<string>;
  firstMemberId: string;
  before: string | null;
  after: string | null;
  isMixedLanguage: boolean;
  leftRange: readonly [number, number] | null;
  rightRange: readonly [number, number] | null;
  leftBodyStartLine: number | null;
  rightBodyStartLine: number | null;
}

const finalizeMermaidDrafts = (
  drafts: readonly MermaidDraftGroup[],
  docScope: string,
): readonly MermaidFenceGroup[] => {
  const contentCounts = new Map<string, number>();
  return drafts
    .filter((d) => d.before !== null || d.after !== null)
    .map((d) => {
      const contentSig = `${d.before ?? ""}\0${d.after ?? ""}`;
      const occ = contentCounts.get(contentSig) ?? 0;
      contentCounts.set(contentSig, occ + 1);
      const status: MermaidFenceGroup["status"] =
        d.before === null
          ? "added"
          : d.after === null
            ? "removed"
            : d.before.trim() === d.after.trim()
              ? "unchanged"
              : "edited";
      return {
        stableKey: buildStableMermaidKey(docScope, d.before, d.after, occ),
        memberIds: d.memberIds,
        firstMemberId: d.firstMemberId,
        before: d.before,
        after: d.after,
        status,
        isMixedLanguage: d.isMixedLanguage,
        leftRange: d.leftRange,
        rightRange: d.rightRange,
        leftBodyStartLine: d.leftBodyStartLine,
        rightBodyStartLine: d.rightBodyStartLine,
      };
    });
};

/**
 * Groups Mermaid fence lines in Unified view by actual fence identity (never by
 * `blockId`), so surrounding list items and sibling fences inside the same
 * Markdown block stay untouched, and mixed-language transitions (`mermaid` <->
 * `ts`) are flagged so source rows remain visible.
 */
const collectUnifiedMermaidGroups = (
  lines: readonly RenderedMarkdownLine[],
  docScope: string,
): readonly MermaidFenceGroup[] => {
  const drafts: MermaidDraftGroup[] = [];
  const byIdent = new Map<string, MermaidDraftGroup>();
  const aliasToDraft = new Map<string, MermaidDraftGroup>();

  for (const line of lines) {
    const ident = fenceIdentityForLine(line);
    if (!ident) continue;
    const fm = line.fenceMeta!;
    let draft =
      byIdent.get(ident) ??
      (fm.leftFenceId ? aliasToDraft.get(`L:${fm.leftFenceId}`) : undefined) ??
      aliasToDraft.get(line.status === "removed" ? `L:${fm.fenceId}` : `R:${fm.fenceId}`);
    if (!draft) {
      draft = {
        ident,
        memberIds: new Set(),
        firstMemberId: line.id,
        before: null,
        after: null,
        isMixedLanguage: false,
        leftRange: null,
        rightRange: null,
        leftBodyStartLine: null,
        rightBodyStartLine: null,
      };
      drafts.push(draft);
      byIdent.set(ident, draft);
    }
    if (fm.leftFenceId) aliasToDraft.set(`L:${fm.leftFenceId}`, draft);
    if (line.status === "removed") aliasToDraft.set(`L:${fm.fenceId}`, draft);
    else aliasToDraft.set(`R:${fm.fenceId}`, draft);

    draft.memberIds.add(line.id);
    draft.leftRange = mergeRange(draft.leftRange, line.leftRange);
    draft.rightRange = mergeRange(draft.rightRange, line.rightRange);

    if (fm.leftFenceId !== undefined && Boolean(fm.leftIsMermaid) !== Boolean(fm.isMermaid)) {
      draft.isMixedLanguage = true;
    }
    if (draft.before === null) {
      if (fm.leftIsMermaid && fm.leftFullFenceText !== undefined) {
        draft.before = fm.leftFullFenceText;
        draft.leftBodyStartLine = fm.leftBodyStartLine ?? null;
      } else if (fm.isMermaid && (line.status === "removed" || line.status === "unchanged")) {
        draft.before = fm.fullFenceText;
        draft.leftBodyStartLine =
          line.status === "removed"
            ? (fm.bodyStartLine ?? null)
            : (fm.leftBodyStartLine ?? fm.bodyStartLine ?? null);
      }
    }
    if (draft.after === null && fm.isMermaid && line.status !== "removed") {
      draft.after = fm.fullFenceText;
      draft.rightBodyStartLine = fm.bodyStartLine ?? null;
    }
  }

  return finalizeMermaidDrafts(drafts, docScope);
};

const collectSplitMermaidGroups = (
  splitRows: readonly SplitMarkdownRow[],
  docScope: string,
): readonly MermaidFenceGroup[] => {
  const drafts: MermaidDraftGroup[] = [];
  const byIdent = new Map<string, MermaidDraftGroup>();
  const aliasToDraft = new Map<string, MermaidDraftGroup>();

  for (const row of splitRows) {
    const ident = fenceIdentityForSplitRow(row);
    if (!ident) continue;
    const lfm = row.left?.fenceMeta;
    const rfm = row.right?.fenceMeta;
    let draft =
      byIdent.get(ident) ??
      (lfm ? aliasToDraft.get(`L:${lfm.fenceId}`) : undefined) ??
      (rfm ? aliasToDraft.get(`R:${rfm.fenceId}`) : undefined);
    if (!draft) {
      draft = {
        ident,
        memberIds: new Set(),
        firstMemberId: row.id,
        before: null,
        after: null,
        isMixedLanguage: false,
        leftRange: null,
        rightRange: null,
        leftBodyStartLine: null,
        rightBodyStartLine: null,
      };
      drafts.push(draft);
      byIdent.set(ident, draft);
    }
    if (lfm) aliasToDraft.set(`L:${lfm.fenceId}`, draft);
    if (rfm) aliasToDraft.set(`R:${rfm.fenceId}`, draft);

    draft.memberIds.add(row.id);
    draft.leftRange = mergeRange(draft.leftRange, row.left?.leftRange);
    draft.rightRange = mergeRange(draft.rightRange, row.right?.rightRange);

    if (lfm && rfm && Boolean(lfm.isMermaid) !== Boolean(rfm.isMermaid)) {
      draft.isMixedLanguage = true;
    }
    if (draft.before === null && lfm?.isMermaid) {
      draft.before = lfm.fullFenceText;
      draft.leftBodyStartLine = lfm.bodyStartLine ?? null;
    }
    if (draft.after === null && rfm?.isMermaid) {
      draft.after = rfm.fullFenceText;
      draft.rightBodyStartLine = rfm.bodyStartLine ?? null;
    }
  }

  return finalizeMermaidDrafts(drafts, docScope);
};

const rangeContainsKey = (
  range: readonly [number, number] | null,
  side: Side,
  key: string | null,
): boolean => {
  if (!range || !key) return false;
  const prefix = `${side}:`;
  if (!key.startsWith(prefix)) return false;
  const n = Number(key.slice(prefix.length));
  return Number.isFinite(n) && n >= range[0] && n <= range[1];
};

const rangeOverlapsLines = (
  range: readonly [number, number] | null,
  lo: number,
  hi: number,
): boolean => range !== null && range[0] <= hi && range[1] >= lo;

const groupHasSourceFeedback = (
  group: MermaidFenceGroup,
  placements: ThreadPlacements,
  draftPlacements: DraftPlacements,
  annotationPlacements: AnnotationPlacements,
  noteGroups: Map<string, NotePayload[]>,
  dependencyItems: ReadonlyMap<string, readonly unknown[]>,
): boolean => {
  if (group.leftRange) {
    for (let ln = group.leftRange[0]; ln <= group.leftRange[1]; ln++) {
      if (threadsAt(placements.groups, "LEFT", ln).length > 0) return true;
      if (draftPlacements.groups.has(`LEFT:${ln}`)) return true;
      if (notesAt(noteGroups, "LEFT", ln).length > 0) return true;
      if (annotationsAt(annotationPlacements, ln, null).items.length > 0) return true;
    }
  }
  if (group.rightRange) {
    for (let rn = group.rightRange[0]; rn <= group.rightRange[1]; rn++) {
      if (threadsAt(placements.groups, "RIGHT", rn).length > 0) return true;
      if (draftPlacements.groups.has(`RIGHT:${rn}`)) return true;
      if (notesAt(noteGroups, "RIGHT", rn).length > 0) return true;
      if (annotationsAt(annotationPlacements, null, rn).items.length > 0) return true;
      if ((dependencyItems.get(`RIGHT:${rn}`)?.length ?? 0) > 0) return true;
    }
  }
  return false;
};

const sameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
};

interface ExpandedMermaidState {
  /** Keys whose source rows are currently visible (manual OR forced). */
  expandedKeys: ReadonlySet<string>;
  /** Keys forced open by feedback, mixed language, Find, selection, focus, or restore pins. */
  forcedKeys: ReadonlySet<string>;
}

/**
 * Shared hook computing which Mermaid fence groups must show their source rows
 * (either explicitly toggled open, mixed-language, containing placed review
 * feedback, or intersecting active selection/focus/composer/Find/restorePin on
 * either side).
 *
 * Feedback-derived expansion is memoized independently from transient UI state,
 * and the returned sets preserve referential stability whenever membership is
 * unchanged so navigating ordinary Markdown rows never rebuilds chunks.
 */
const useExpandedMermaidGroupKeys = (
  mermaidGroups: readonly MermaidFenceGroup[],
  expandedMermaidKeys: ReadonlySet<string>,
  onRetainMermaidSource: (stableKey: string) => void,
  path: string,
  panelId: string | null | undefined,
  placements: ThreadPlacements,
  draftPlacements: DraftPlacements,
  annotationPlacements: AnnotationPlacements,
  noteGroups: Map<string, NotePayload[]>,
  dependencyItems: ReadonlyMap<string, readonly unknown[]>,
): ExpandedMermaidState => {
  const surface = useContext(DiffSurfaceContext);
  const isCommit = surface.kind === "commit";
  const pane = panelId ?? "main";
  const hasMermaid = mermaidGroups.length > 0;

  // 1. Feedback & mixed-language expansion (independent of transient focus/selection).
  const feedbackForcedKeys = useMemo(() => {
    const out = new Set<string>();
    if (!hasMermaid) return out;
    for (const group of mermaidGroups) {
      if (
        group.isMixedLanguage ||
        groupHasSourceFeedback(
          group,
          placements,
          draftPlacements,
          annotationPlacements,
          noteGroups,
          dependencyItems,
        )
      ) {
        out.add(group.stableKey);
      }
    }
    return out;
  }, [
    hasMermaid,
    mermaidGroups,
    placements,
    draftPlacements,
    annotationPlacements,
    noteGroups,
    dependencyItems,
  ]);

  // 2. Transient UI interaction state (only subscribed when the doc has Mermaid fences).
  const uiInteraction = useUi(
    useShallow((state) => {
      if (!hasMermaid) {
        return {
          findOpen: false,
          focusLine: null as string | null,
          flashLine: null as string | null,
          restorePinKey: null as string | null,
          revealTargetKey: null as string | null,
          selSide: null as Side | null,
          selAnchor: 0,
          selHead: 0,
          composerSide: null as Side | null,
          composerLine: 0,
          noteSide: null as Side | null,
          noteLine: 0,
        };
      }
      const isActivePane = isCommit
        ? state.activeCommit !== null && state.commitActiveSurface === "diff"
        : panelId
          ? state.panels.active === panelId
          : true;
      const isTargetPath =
        state.dir === null ||
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) === path;
      const sel = state.lineSelection?.path === path ? state.lineSelection : null;
      const comp =
        isActivePane &&
        isTargetPath &&
        state.composer &&
        (state.composer.path === null ||
          state.composer.path === undefined ||
          state.composer.path === path)
          ? state.composer
          : null;
      const nf =
        isActivePane && isTargetPath && state.noteForm?.path === path ? state.noteForm : null;
      const restorePinKey =
        isActivePane &&
        !isCommit &&
        state.restorePin !== null &&
        state.restorePin.panelId === pane &&
        state.restorePin.path === path
          ? state.restorePin.key
          : null;
      const revealTargetKey =
        isActivePane &&
        !isCommit &&
        state.revealRequest !== null &&
        state.revealRequest.panelId === pane &&
        state.revealRequest.path === path &&
        state.revealRequest.target !== undefined
          ? state.revealRequest.target
          : null;
      return {
        findOpen: Boolean(state.find[pane]?.open),
        focusLine: isActivePane && isTargetPath ? state.focusLine : null,
        flashLine: isActivePane && isTargetPath ? state.flashLine : null,
        restorePinKey,
        revealTargetKey,
        selSide: sel?.side ?? null,
        selAnchor: sel?.anchor ?? 0,
        selHead: sel?.head ?? 0,
        composerSide: comp?.side ?? null,
        composerLine: comp?.line ?? 0,
        noteSide: nf?.side ?? null,
        noteLine: nf?.line ?? 0,
      };
    }),
  );

  // Promote any fence targeted by a transient restorePin/revealRequest into the
  // document-scoped expansion set so clearing the pin on successful navigation
  // acknowledgment does not collapse the restored source row out from under the
  // viewport — while still letting the user click "Hide source" afterward.
  useEffect(() => {
    if (!hasMermaid) return;
    if (!uiInteraction.restorePinKey && !uiInteraction.revealTargetKey) return;
    for (const group of mermaidGroups) {
      if (
        rangeContainsKey(group.leftRange, "LEFT", uiInteraction.restorePinKey) ||
        rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.restorePinKey) ||
        rangeContainsKey(group.leftRange, "LEFT", uiInteraction.revealTargetKey) ||
        rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.revealTargetKey)
      ) {
        onRetainMermaidSource(group.stableKey);
      }
    }
  }, [
    hasMermaid,
    mermaidGroups,
    uiInteraction.restorePinKey,
    uiInteraction.revealTargetKey,
    onRetainMermaidSource,
  ]);

  const prevRef = useRef<ExpandedMermaidState>({
    expandedKeys: new Set(),
    forcedKeys: new Set(),
  });

  return useMemo(() => {
    const forced = new Set<string>(feedbackForcedKeys);
    if (hasMermaid) {
      for (const group of mermaidGroups) {
        if (forced.has(group.stableKey)) continue;
        if (uiInteraction.findOpen) {
          forced.add(group.stableKey);
          continue;
        }
        if (
          rangeContainsKey(group.leftRange, "LEFT", uiInteraction.focusLine) ||
          rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.focusLine) ||
          rangeContainsKey(group.leftRange, "LEFT", uiInteraction.flashLine) ||
          rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.flashLine) ||
          rangeContainsKey(group.leftRange, "LEFT", uiInteraction.restorePinKey) ||
          rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.restorePinKey) ||
          rangeContainsKey(group.leftRange, "LEFT", uiInteraction.revealTargetKey) ||
          rangeContainsKey(group.rightRange, "RIGHT", uiInteraction.revealTargetKey)
        ) {
          forced.add(group.stableKey);
          continue;
        }
        if (uiInteraction.selSide !== null) {
          const lo = Math.min(uiInteraction.selAnchor, uiInteraction.selHead);
          const hi = Math.max(uiInteraction.selAnchor, uiInteraction.selHead);
          if (
            (uiInteraction.selSide === "LEFT" && rangeOverlapsLines(group.leftRange, lo, hi)) ||
            (uiInteraction.selSide === "RIGHT" && rangeOverlapsLines(group.rightRange, lo, hi))
          ) {
            forced.add(group.stableKey);
            continue;
          }
        }
        if (uiInteraction.composerSide !== null) {
          if (
            rangeContainsKey(
              uiInteraction.composerSide === "LEFT" ? group.leftRange : group.rightRange,
              uiInteraction.composerSide,
              `${uiInteraction.composerSide}:${uiInteraction.composerLine}`,
            )
          ) {
            forced.add(group.stableKey);
            continue;
          }
        }
        if (uiInteraction.noteSide !== null) {
          if (
            rangeContainsKey(
              uiInteraction.noteSide === "LEFT" ? group.leftRange : group.rightRange,
              uiInteraction.noteSide,
              `${uiInteraction.noteSide}:${uiInteraction.noteLine}`,
            )
          ) {
            forced.add(group.stableKey);
          }
        }
      }
    }

    const expanded = new Set<string>(forced);
    if (hasMermaid) {
      for (const group of mermaidGroups) {
        if (expandedMermaidKeys.has(group.stableKey)) {
          expanded.add(group.stableKey);
        }
      }
    }

    const prev = prevRef.current;
    if (sameStringSet(prev.expandedKeys, expanded) && sameStringSet(prev.forcedKeys, forced)) {
      return prev;
    }
    const next: ExpandedMermaidState = { expandedKeys: expanded, forcedKeys: forced };
    prevRef.current = next;
    return next;
  }, [hasMermaid, mermaidGroups, feedbackForcedKeys, expandedMermaidKeys, uiInteraction]);
};

const MermaidDiagramStatusBadge = ({
  status,
}: {
  status: MermaidFenceGroup["status"];
}): ReactNode => {
  if (status === "added") {
    return (
      <Badge tone="success" size="sm">
        Added diagram
      </Badge>
    );
  }
  if (status === "removed") {
    return (
      <Badge tone="danger" size="sm">
        Removed diagram
      </Badge>
    );
  }
  if (status === "edited") {
    return (
      <Badge tone="neutral" size="sm">
        Modified diagram
      </Badge>
    );
  }
  return null;
};

const resolveGroupSourceLine = (
  group: MermaidFenceGroup,
  side: Side,
  diagramLine: number,
): number | null => {
  const bodyStart = side === "LEFT" ? group.leftBodyStartLine : group.rightBodyStartLine;
  const range = side === "LEFT" ? group.leftRange : group.rightRange;
  if (bodyStart !== null) {
    const exact = bodyStart + diagramLine - 1;
    return range ? Math.min(range[1], Math.max(range[0], exact)) : exact;
  }
  if (!range) return null;
  const [start, end] = range;
  const candidate = start + diagramLine;
  return Math.min(end, Math.max(start, candidate));
};

const MermaidUnifiedPreviewRow = memo(function MermaidUnifiedPreviewRow({
  group,
  showSource,
  canToggleSource,
  onToggleSource,
  onSelectSourceLine,
}: {
  group: MermaidFenceGroup;
  showSource: boolean;
  canToggleSource: boolean;
  onToggleSource: () => void;
  onSelectSourceLine?: (side: Side, line: number) => void;
}): ReactNode {
  const [syncZoom, setSyncZoom] = useState(true);
  const syncGroup = useMemo(() => createPanZoomSyncGroup(), []);
  const isEdited2Up = group.status === "edited" && group.before !== null && group.after !== null;
  const semanticDiff = useMermaidSemanticDiff(
    isEdited2Up ? group.before : null,
    isEdited2Up ? group.after : null,
  );

  const rowTone =
    group.status === "added"
      ? "add"
      : group.status === "removed"
        ? "del"
        : group.status === "edited"
          ? "md-edited"
          : "context";
  return (
    <tr className={`md-row md-kind-fence ${rowTone}`} data-md-mermaid-preview={group.status}>
      <td className="num" aria-hidden="true" />
      <td className={mermaidPreviewCellClass}>
        <div className={mermaidPreviewHeaderClass}>
          <div className={mermaidPreviewMetaClass}>
            <MermaidDiagramStatusBadge status={group.status} />
            <MermaidHighlightDiffToggle diff={semanticDiff} />
            {isEdited2Up && (
              <Toggle
                size="sm"
                pressed={syncZoom}
                onPressedChange={setSyncZoom}
                aria-label="Sync zoom and pan between Before and After"
              >
                <Link2 size={12} aria-hidden="true" />
                <span>Sync view</span>
              </Toggle>
            )}
          </div>
          {canToggleSource && (
            <Button variant="ghost" size="sm" onClick={onToggleSource}>
              {showSource ? "Hide source" : "Show source"}
            </Button>
          )}
        </div>
        {isEdited2Up ? (
          <div className={mermaid2UpClass} data-md-mermaid-2up="">
            <div className={mermaid2UpPaneClass} data-md-mermaid-side="before">
              <span className={mermaid2UpLabelRecipe({ tone: "removed" })}>Before</span>
              <MermaidDiagram
                source={group.before!}
                renderSource={
                  semanticDiff.showSemanticDiff
                    ? semanticDiff.annotation?.beforeAnnotated
                    : undefined
                }
                title="Before"
                compact
                spacing="flush"
                showSourceToggle={false}
                syncGroup={syncZoom ? syncGroup : null}
                onSelectSourceLine={
                  onSelectSourceLine
                    ? (line) => {
                        const abs = resolveGroupSourceLine(group, "LEFT", line);
                        if (abs !== null) onSelectSourceLine("LEFT", abs);
                      }
                    : undefined
                }
              />
            </div>
            <div className={mermaid2UpPaneClass} data-md-mermaid-side="after">
              <span className={mermaid2UpLabelRecipe({ tone: "added" })}>After</span>
              <MermaidDiagram
                source={group.after!}
                renderSource={
                  semanticDiff.showSemanticDiff
                    ? semanticDiff.annotation?.afterAnnotated
                    : undefined
                }
                title="After"
                compact
                spacing="flush"
                showSourceToggle={false}
                syncGroup={syncZoom ? syncGroup : null}
                onSelectSourceLine={
                  onSelectSourceLine
                    ? (line) => {
                        const abs = resolveGroupSourceLine(group, "RIGHT", line);
                        if (abs !== null) onSelectSourceLine("RIGHT", abs);
                      }
                    : undefined
                }
              />
            </div>
          </div>
        ) : (
          <MermaidDiagram
            source={(group.after ?? group.before)!}
            compact
            spacing="flush"
            showSourceToggle={false}
            onSelectSourceLine={
              onSelectSourceLine
                ? (line) => {
                    const side: Side = group.after !== null ? "RIGHT" : "LEFT";
                    const abs = resolveGroupSourceLine(group, side, line);
                    if (abs !== null) onSelectSourceLine(side, abs);
                  }
                : undefined
            }
          />
        )}
      </td>
    </tr>
  );
});

const MermaidSplitPreviewRow = memo(function MermaidSplitPreviewRow({
  group,
  showSource,
  canToggleSource,
  onToggleSource,
  onSelectSourceLine,
}: {
  group: MermaidFenceGroup;
  showSource: boolean;
  canToggleSource: boolean;
  onToggleSource: () => void;
  onSelectSourceLine?: (side: Side, line: number) => void;
}): ReactNode {
  const [syncZoom, setSyncZoom] = useState(true);
  const syncGroup = useMemo(() => createPanZoomSyncGroup(), []);
  const isEdited2Up = group.status === "edited" && group.before !== null && group.after !== null;
  const semanticDiff = useMermaidSemanticDiff(
    isEdited2Up ? group.before : null,
    isEdited2Up ? group.after : null,
  );

  return (
    <tr className="md-row md-kind-fence" data-md-mermaid-preview={group.status}>
      <td colSpan={2} className={mermaidPreviewCellClass} data-side="LEFT">
        {group.before !== null && (
          <div data-md-mermaid-side="before">
            <MermaidDiagram
              source={group.before}
              renderSource={
                semanticDiff.showSemanticDiff ? semanticDiff.annotation?.beforeAnnotated : undefined
              }
              title="Before"
              compact
              spacing="flush"
              showSourceToggle={false}
              syncGroup={isEdited2Up && syncZoom ? syncGroup : null}
              onSelectSourceLine={
                onSelectSourceLine
                  ? (line) => {
                      const abs = resolveGroupSourceLine(group, "LEFT", line);
                      if (abs !== null) onSelectSourceLine("LEFT", abs);
                    }
                  : undefined
              }
            />
          </div>
        )}
      </td>
      <td colSpan={2} className={mermaidPreviewCellClass} data-side="RIGHT">
        <div className={mermaidPreviewHeaderClass}>
          <div className={mermaidPreviewMetaClass}>
            <MermaidDiagramStatusBadge status={group.status} />
            <MermaidHighlightDiffToggle diff={semanticDiff} />
            {isEdited2Up && (
              <Toggle
                size="sm"
                pressed={syncZoom}
                onPressedChange={setSyncZoom}
                aria-label="Sync zoom and pan between Before and After"
              >
                <Link2 size={12} aria-hidden="true" />
                <span>Sync view</span>
              </Toggle>
            )}
          </div>
          {canToggleSource && (
            <Button variant="ghost" size="sm" onClick={onToggleSource}>
              {showSource ? "Hide source" : "Show source"}
            </Button>
          )}
        </div>
        {group.after !== null && (
          <div data-md-mermaid-side="after">
            <MermaidDiagram
              source={group.after}
              renderSource={
                semanticDiff.showSemanticDiff ? semanticDiff.annotation?.afterAnnotated : undefined
              }
              title="After"
              compact
              spacing="flush"
              showSourceToggle={false}
              syncGroup={isEdited2Up && syncZoom ? syncGroup : null}
              onSelectSourceLine={
                onSelectSourceLine
                  ? (line) => {
                      const abs = resolveGroupSourceLine(group, "RIGHT", line);
                      if (abs !== null) onSelectSourceLine("RIGHT", abs);
                    }
                  : undefined
              }
            />
          </div>
        )}
      </td>
    </tr>
  );
});

const NOTHING_REVIEWED: Coverage = { coveredOld: new Set(), coveredNew: new Set() };

export interface MarkdownDiffViewProps {
  file: DiffFile;
  revs: DiffResponse["revs"];
  source: { response: DiffResponse; file: DiffFile } | null;
  scope: string;
  path: string;
  targetAnchor: string | null;
  loading: ReactNode;
  /** Rows of the file were shown where this comes, as before a read of it failed. */
  hadRows?: boolean;
  noteGroups: Map<string, NotePayload[]>;
  marksPayload?: MarksPayload;
  splitRatio: number;
  onSplitRatioChange: (ratio: number) => void;
  onRenderedModeChange: (mode: RenderedDiffViewMode) => void;
  banner?: ReactNode;
  modeChangedNote?: ReactNode;
  moveStatusBanner?: ReactNode;
  fileThreads?: ReactNode;
}

export interface TableScrollStore {
  readonly offsets: Map<string, number>;
  readonly peers: Map<string, Set<HTMLElement>>;
  register: (group: string, node: HTMLElement | null, prev?: HTMLElement | null) => void;
  onScroll: (target: HTMLElement) => void;
  dispose: () => void;
  handlerCalls: number;
  peerWrites: number;
}

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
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
    // Not by its token, which has the height that a head has elsewhere.
    top: "[var(--file-section-head-h)]",
  },
});

const formBadgeClass = css({
  display: "inline-flex",
  alignItems: "center",
  paddingBlock: "0",
  paddingInline: "2",
  borderRadius: "sm",
  fontFamily: "mono",
  fontSize: "small",
  background: "control.bg",
  color: "text.muted",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  flex: "none",
});

const splitColHeaderRecipe = cva({
  base: {
    paddingBlock: "2",
    paddingInline: "4",
    fontSize: "small",
    fontWeight: "semibold",
    color: "text.muted",
    textAlign: "left",
    background: "bg.sunken",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "border.muted",
  },
  variants: {
    side: {
      left: {
        borderRightWidth: "1px",
        borderRightStyle: "solid",
        borderRightColor: "border.muted",
      },
      right: {},
    },
  },
});

// A bulleted item's marker by nesting depth — filled disc, open circle, then
// filled square, the browser's own `disc`/`circle`/`square` sequence. Built
// once: every list line of a rendered markdown diff renders one.
const BULLET_DISC = (
  <Circle size={6} fill="currentColor" className={inlineIconClass} aria-hidden="true" />
);
const BULLET_CIRCLE = <Circle size={6} className={inlineIconClass} aria-hidden="true" />;
const BULLET_SQUARE = (
  <Square size={6} fill="currentColor" className={inlineIconClass} aria-hidden="true" />
);
const bulletFor = (depth: number): ReactNode =>
  depth === 0 ? BULLET_DISC : depth === 1 ? BULLET_CIRCLE : BULLET_SQUARE;
export const createTableScrollStore = (): TableScrollStore => {
  const offsets = new Map<string, number>();
  const peers = new Map<string, Set<HTMLElement>>();
  const pendingRaf = new Map<string, number>();
  const applyPeers = (group: string, left: number, origin?: HTMLElement): void => {
    const set = peers.get(group);
    if (!set) return;
    for (const peer of set) {
      if (peer !== origin && peer.scrollLeft !== left) {
        store.peerWrites += 1;
        peer.scrollLeft = left;
      }
    }
  };
  const store: TableScrollStore = {
    offsets,
    peers,
    handlerCalls: 0,
    peerWrites: 0,
    register: (group, node, prev) => {
      if (prev) {
        peers.get(group)?.delete(prev);
      }
      if (!node) return;
      let set = peers.get(group);
      if (!set) {
        set = new Set<HTMLElement>();
        peers.set(group, set);
      }
      set.add(node);
      const saved = offsets.get(group);
      if (saved !== undefined && node.scrollLeft !== saved) {
        node.scrollLeft = saved;
      }
    },
    onScroll: (target) => {
      store.handlerCalls += 1;
      const group = target.dataset.tableGroup;
      if (!group) return;
      const left = target.scrollLeft;
      if (offsets.get(group) === left) return;
      offsets.set(group, left);
      if (!pendingRaf.has(group)) {
        applyPeers(group, left, target);
        if (typeof requestAnimationFrame === "function") {
          const id = requestAnimationFrame(() => {
            pendingRaf.delete(group);
            const latest = offsets.get(group);
            if (latest !== undefined) applyPeers(group, latest);
          });
          pendingRaf.set(group, id);
        }
      }
    },
    dispose: () => {
      if (typeof cancelAnimationFrame === "function") {
        for (const id of pendingRaf.values()) cancelAnimationFrame(id);
      }
      pendingRaf.clear();
    },
  };
  return store;
};

const TableScrollStoreContext = createContext<TableScrollStore | null>(null);

const EMPTY_LIST: never[] = [];
const EMPTY_UNIFIED_ANNOTATIONS = {
  items: EMPTY_LIST as ReturnType<typeof annotationsAt>["items"],
  strongest: null as "FAILURE" | "WARNING" | "NOTICE" | null,
};
const EMPTY_SPLIT_ANNOTATIONS = {
  items: EMPTY_LIST as ReturnType<typeof annotationsAt>["items"],
  left: null as "FAILURE" | "WARNING" | "NOTICE" | null,
  right: null as "FAILURE" | "WARNING" | "NOTICE" | null,
};
const rankAnnotationLevel = (lvl: "FAILURE" | "WARNING" | "NOTICE" | null | undefined): number =>
  lvl === "FAILURE" ? 3 : lvl === "WARNING" ? 2 : lvl === "NOTICE" ? 1 : 0;

const MarkdownTableScroller = ({
  tableGroup,
  isLastRow,
  children,
}: {
  tableGroup: string;
  isLastRow: boolean;
  children: ReactNode;
}): ReactNode => {
  const tableScrollStore = useContext(TableScrollStoreContext);
  const tableScrollerRef = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (tableScrollStore) {
        tableScrollStore.register(tableGroup, node, tableScrollerRef.current);
      }
      tableScrollerRef.current = node;
    },
    [tableGroup, tableScrollStore],
  );
  return (
    <div
      ref={setRef}
      className="md-table-scroll"
      data-table-group={tableGroup}
      data-table-last={isLastRow ? "true" : undefined}
      tabIndex={0}
      role="region"
      aria-label="Markdown table"
      style={{ overflowX: "auto" }}
    >
      {children}
    </div>
  );
};

const encodeRepoPath = (repoRelativePath: string): string =>
  repoRelativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

export const projectCellSegments = (
  rowSegments: readonly Segment[],
  cellStart: number,
  cellLength: number,
  rowCurrentStart: number,
): { segments: readonly Segment[]; currentStart: number } => {
  if (rowSegments.length === 0 || cellLength <= 0) {
    return { segments: EMPTY_SEGMENTS, currentStart: -1 };
  }
  const cellEnd = cellStart + cellLength;
  const out: Segment[] = [];
  let currentStart = -1;
  for (const seg of rowSegments) {
    if (seg.end <= cellStart) continue;
    if (seg.start >= cellEnd) break;
    const start = Math.max(0, seg.start - cellStart);
    const end = Math.min(cellLength, seg.end - cellStart);
    if (end > start) {
      out.push({ start, end });
      if (seg.start === rowCurrentStart) {
        currentStart = start;
      }
    }
  }
  return {
    segments: out.length === 0 ? EMPTY_SEGMENTS : out,
    currentStart,
  };
};

export const renderTableCellsHtml = (
  cells: readonly { html: string }[],
  rowFindText: string,
  rowMarksKey: string,
): readonly string[] => {
  if (rowMarksKey === "") {
    return cells.map((cell) => cell.html);
  }
  const nl = rowMarksKey.indexOf("\n");
  if (nl === -1) {
    return cells.map((cell) => {
      const cellText = decodeHtmlText(cell.html);
      return occurrenceMarkedHtml(cell.html, occurrenceSegmentsForKey(cellText, rowMarksKey));
    });
  }
  const nl2 = rowMarksKey.indexOf("\n", nl + 1);
  const occKey = rowMarksKey.slice(0, nl);
  const findStart = Number(rowMarksKey.slice(nl + 1, nl2));
  const findQuery = rowMarksKey.slice(nl2 + 1);
  const rowFindSegments = findSegments(rowFindText, findQuery);
  let cellOffset = 0;
  return cells.map((cell) => {
    const cellText = decodeHtmlText(cell.html);
    const cellStart = cellOffset;
    const cellLen = cellText.length;
    cellOffset += cellLen + 1;
    const { segments, currentStart } = projectCellSegments(
      rowFindSegments,
      cellStart,
      cellLen,
      findStart,
    );
    return findMarkedHtml(
      cell.html,
      segments,
      currentStart,
      occurrenceSegmentsForKey(cellText, occKey),
    );
  });
};

interface MarkdownChunkSlice<T> {
  index: number;
  items: T[];
  startRow: number;
  ranges: ChunkRanges;
  key: string;
}

const buildMarkdownRowChunks = <T extends { head: DiffFile["hunks"][number] | null }>(
  allItems: readonly T[],
  getRowRanges: (item: T) => {
    leftRange: readonly [number, number] | null | undefined;
    rightRange: readonly [number, number] | null | undefined;
  },
): MarkdownChunkSlice<T>[] => {
  const slices = chunkList(allItems, CHUNK_ROWS);
  let startRow = 0;
  let runningLeftMax = 0;
  let runningRightMax = 0;
  return slices.map((items, index) => {
    let leftMin = Infinity;
    let leftMax = -Infinity;
    let rightMin = Infinity;
    let rightMax = -Infinity;
    for (const item of items) {
      const { leftRange, rightRange } = getRowRanges(item);
      if (leftRange) {
        leftMin = Math.min(leftMin, leftRange[0]);
        leftMax = Math.max(leftMax, leftRange[1]);
      }
      if (rightRange) {
        rightMin = Math.min(rightMin, rightRange[0]);
        rightMax = Math.max(rightMax, rightRange[1]);
      }
    }
    if (Number.isFinite(leftMax) && leftMax > runningLeftMax) {
      runningLeftMax = leftMax;
    }
    if (Number.isFinite(rightMax) && rightMax > runningRightMax) {
      runningRightMax = rightMax;
    }
    const ranges: ChunkRanges = {
      leftMin,
      leftMax,
      rightMin,
      rightMax,
      cumulativeLeftMax: runningLeftMax,
      cumulativeRightMax: runningRightMax,
    };
    const headCount = items.filter((item) => item.head !== null).length;
    const chunk: MarkdownChunkSlice<T> = {
      index,
      items,
      startRow,
      ranges,
      key: `${index}:${ranges.leftMin}-${ranges.leftMax}:${ranges.rightMin}-${ranges.rightMax}`,
    };
    startRow += items.length + headCount;
    return chunk;
  });
};

const renderSplitFenceLineHtml = (
  line: RenderedMarkdownLine,
  side: Side,
  fenceHighlights: ReadonlyMap<string, readonly string[]>,
): string => {
  const fallback =
    side === "LEFT" ? (line.leftHtml ?? line.unifiedHtml) : (line.rightHtml ?? line.unifiedHtml);
  const fm = line.fenceMeta;
  if (!fm) return fallback;
  const hlLines = fenceHighlights.get(fm.fenceId);
  const hl = hlLines?.[fm.fenceLineIndex];
  if (hl === undefined) return fallback;
  const segments = side === "LEFT" ? (fm.oldSegments ?? []) : (fm.newSegments ?? []);
  const tag = side === "LEFT" ? "del" : "ins";
  const className = side === "LEFT" ? "md-intraline-del" : "md-intraline-add";
  const marked =
    line.status === "edited" && segments.length > 0
      ? markRanges(hl, segments, className)
          .replaceAll(`<mark class="${className}">`, `<${tag} class="${className}">`)
          .replaceAll("</mark>", `</${tag}>`)
      : hl;
  return sanitizeHtml(`<pre><code class="hl-fence">${marked}</code></pre>`, undefined, {
    mode: "file",
  });
};

const findHeadingEl = (
  tableEl: HTMLTableElement,
  escapedId: string,
  side: Side | null,
  strictSide = false,
): HTMLElement | null => {
  if (side) {
    const inColumn = tableEl.querySelector<HTMLElement>(
      `td[data-side="${side}"] [id="${escapedId}"]`,
    );
    if (inColumn || strictSide) return inColumn;
  }
  return tableEl.querySelector<HTMLElement>(`[id="${escapedId}"]`);
};

const matchesSplitRowLineKey = (
  lineKey: string | null,
  left: RenderedMarkdownLine | null,
  right: RenderedMarkdownLine | null,
  ownerBySourceKey: ReadonlyMap<string, string>,
): boolean => {
  if (!lineKey) return false;
  if (lineKey.startsWith("LEFT:")) {
    return (
      left !== null &&
      (lineKey === `LEFT:${left.primaryLine}` || ownerBySourceKey.get(lineKey) === left.id)
    );
  }
  if (lineKey.startsWith("RIGHT:")) {
    return (
      right !== null &&
      (lineKey === `RIGHT:${right.primaryLine}` || ownerBySourceKey.get(lineKey) === right.id)
    );
  }
  return false;
};

const SUPPRESSED_BLAME = { blameMap: null, active: false } as const;

const renderFenceLineHtml = (
  line: RenderedMarkdownLine,
  fenceHighlights: ReadonlyMap<string, readonly string[]>,
  file: DiffFile,
): string => {
  const fm = line.fenceMeta;
  if (!fm) return line.unifiedHtml;
  const rightLines = fenceHighlights.get(fm.fenceId);
  if (
    line.status === "edited" &&
    fm.leftFenceId !== undefined &&
    fm.leftFenceLineIndex !== undefined
  ) {
    const leftLines = fenceHighlights.get(fm.leftFenceId);
    const leftHl = leftLines?.[fm.leftFenceLineIndex];
    const rightHl = rightLines?.[fm.fenceLineIndex];
    if (leftHl !== undefined || rightHl !== undefined) {
      const fallback = fm.language !== null ? escapeHtml : escapeHtmlWithSwatches;
      return composeIntralineHtml(
        leftHl ?? fallback(fm.leftCodeText ?? ""),
        rightHl ?? fallback(fm.codeText),
        whitespaceMarks(file),
        {
          leftOpen: '<pre><code class="hl-fence">',
          leftClose: "</code></pre>",
          rightOpen: '<pre><code class="hl-fence">',
          rightClose: "</code></pre>",
        },
      ).unifiedHtml;
    }
    return line.unifiedHtml;
  }
  const hl = rightLines?.[fm.fenceLineIndex];
  if (hl !== undefined) {
    return sanitizeHtml(`<pre><code class="hl-fence">${hl}</code></pre>`, undefined, {
      mode: "file",
    });
  }
  return line.unifiedHtml;
};

const RenderedUnifiedRow = memo(function RenderedUnifiedRow({
  path,
  file,
  line,
  hunkId,
  fenceHighlights,
  placements,
  rowDrafts,
  inDraftRange,
  annotationPlacements,
  noteGroups,
  ownerBySourceKey,
}: {
  path: string;
  file: DiffFile;
  line: RenderedMarkdownLine;
  hunkId?: string;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  placements: ThreadPlacements;
  rowDrafts: readonly PlacedLineDraft[];
  inDraftRange: boolean;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
  ownerBySourceKey: ReadonlyMap<string, string>;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const side = line.primarySide;
  const number = line.primaryLine;
  const findText = useMemo(
    () =>
      line.tableMeta
        ? tableRowFindText(line.tableMeta.unifiedCells)
        : line.status === "edited"
          ? decodeHtmlText(line.unifiedHtml)
          : line.plainText,
    [line.tableMeta, line.status, line.unifiedHtml, line.plainText],
  );
  const marksKey = useUi((s) => diffCellMarksKey(s, pane, path, side, number, findText));

  const leftStart = line.leftRange?.[0] ?? null;
  const leftEnd = line.leftRange?.[1] ?? null;
  const rightStart = line.rightRange?.[0] ?? null;
  const rightEnd = line.rightRange?.[1] ?? null;

  const focused = useUi((state) => {
    if (panelId ? state.panels.active !== panelId : false) return false;
    if (
      state.dir !== null &&
      (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path
    ) {
      return false;
    }
    if (!state.focusLine) return false;
    if (state.focusLine === `${side}:${number}`) return true;
    return ownerBySourceKey.get(state.focusLine) === line.id;
  });

  const flashed = useUi((state) => {
    if (panelId ? state.panels.active !== panelId : false) return false;
    if (
      state.dir !== null &&
      (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path
    ) {
      return false;
    }
    if (!state.flashLine) return false;
    if (state.flashLine === `${side}:${number}`) return true;
    return ownerBySourceKey.get(state.flashLine) === line.id;
  });

  const composer = useUi((state) => {
    if (
      (panelId ? state.panels.active !== panelId : false) ||
      (state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path) ||
      state.composer === null
    ) {
      return null;
    }
    const target = state.composer;
    if (target.path !== null && target.path !== undefined && target.path !== path) return null;
    return ownerBySourceKey.get(`${target.side}:${target.line}`) === line.id ? target : null;
  });

  const openComposerKey = composer ? composerDraftKey(composer) : null;

  const noteFormTarget = useUi((state) => {
    const nf = selectNoteForm(state);
    if (
      (panelId ? state.panels.active !== panelId : false) ||
      (state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path) ||
      nf?.path !== path
    ) {
      return null;
    }
    return ownerBySourceKey.get(`${nf.side}:${nf.line}`) === line.id ? nf : null;
  });

  const rowSelected = useUi((state) => {
    const sel = state.lineSelection;
    if (!sel || sel.path !== path) return false;
    const ownLeft = line.leftOwnRange ?? line.leftRange;
    const ownRight = line.rightOwnRange ?? line.rightRange;
    if (sel.side === "LEFT" && ownLeft !== null) {
      const lo = Math.min(sel.anchor, sel.head);
      const hi = Math.max(sel.anchor, sel.head);
      return ownLeft[0] <= hi && ownLeft[1] >= lo;
    }
    if (sel.side === "RIGHT" && ownRight !== null) {
      const lo = Math.min(sel.anchor, sel.head);
      const hi = Math.max(sel.anchor, sel.head);
      return ownRight[0] <= hi && ownRight[1] >= lo;
    }
    return inSelection(sel, path, side, number);
  });

  const threads = useMemo(() => {
    if (placements.groups.size === 0) return EMPTY_LIST;
    const seen = new Set<string>();
    const list = [];
    if (leftStart !== null && leftEnd !== null) {
      for (let ln = leftStart; ln <= leftEnd; ln++) {
        if (ownerBySourceKey.get(`LEFT:${ln}`) !== line.id) continue;
        for (const t of threadsAt(placements.groups, "LEFT", ln)) {
          if (!seen.has(t.id)) {
            seen.add(t.id);
            list.push(t);
          }
        }
      }
    }
    if (rightStart !== null && rightEnd !== null) {
      for (let rn = rightStart; rn <= rightEnd; rn++) {
        if (ownerBySourceKey.get(`RIGHT:${rn}`) !== line.id) continue;
        for (const t of threadsAt(placements.groups, "RIGHT", rn)) {
          if (!seen.has(t.id)) {
            seen.add(t.id);
            list.push(t);
          }
        }
      }
    }
    return list;
  }, [placements.groups, leftStart, leftEnd, rightStart, rightEnd, ownerBySourceKey, line.id]);

  const rowAnnotations = useMemo(() => {
    if (annotationPlacements.groups.size === 0 && annotationPlacements.ranges.size === 0) {
      return EMPTY_UNIFIED_ANNOTATIONS;
    }
    const items = [];
    const seen = new Set<string>();
    let strongest: "FAILURE" | "WARNING" | "NOTICE" | null = null;

    const maxSteps = Math.max(
      leftStart !== null && leftEnd !== null ? leftEnd - leftStart + 1 : 0,
      rightStart !== null && rightEnd !== null ? rightEnd - rightStart + 1 : 0,
    );
    for (let d = 0; d < maxSteps; d++) {
      const l =
        leftStart !== null &&
        leftEnd !== null &&
        leftStart + d <= leftEnd &&
        ownerBySourceKey.get(`LEFT:${leftStart + d}`) === line.id
          ? leftStart + d
          : null;
      const r =
        rightStart !== null &&
        rightEnd !== null &&
        rightStart + d <= rightEnd &&
        ownerBySourceKey.get(`RIGHT:${rightStart + d}`) === line.id
          ? rightStart + d
          : null;
      const res = annotationsAt(annotationPlacements, l, r);
      if (res.strongest && rankAnnotationLevel(res.strongest) > rankAnnotationLevel(strongest)) {
        strongest = res.strongest;
      }
      for (const item of res.items) {
        if (!seen.has(item.annotation.id)) {
          seen.add(item.annotation.id);
          items.push(item);
        }
      }
    }
    return { items, strongest };
  }, [annotationPlacements, leftStart, leftEnd, rightStart, rightEnd, ownerBySourceKey, line.id]);

  const lineNotes = useMemo(() => {
    if (noteGroups.size === 0) return EMPTY_LIST;
    const list: NotePayload[] = [];
    const seen = new Set<string>();
    if (leftStart !== null && leftEnd !== null) {
      for (let ln = leftStart; ln <= leftEnd; ln++) {
        if (ownerBySourceKey.get(`LEFT:${ln}`) !== line.id) continue;
        for (const n of notesAt(noteGroups, "LEFT", ln)) {
          if (!seen.has(n.id)) {
            seen.add(n.id);
            list.push(n);
          }
        }
      }
    }
    if (rightStart !== null && rightEnd !== null) {
      for (let rn = rightStart; rn <= rightEnd; rn++) {
        if (ownerBySourceKey.get(`RIGHT:${rn}`) !== line.id) continue;
        for (const n of notesAt(noteGroups, "RIGHT", rn)) {
          if (!seen.has(n.id)) {
            seen.add(n.id);
            list.push(n);
          }
        }
      }
    }
    return list;
  }, [noteGroups, leftStart, leftEnd, rightStart, rightEnd, ownerBySourceKey, line.id]);

  const { coveredNew, coveredOld, titlesNew, titlesOld } = useContext(MarksCoverageContext);
  const dependencyItemsMap = useContext(DependencyItemsContext);
  const dependencyItems = useMemo(() => {
    if (dependencyItemsMap.size === 0 || rightStart === null || rightEnd === null) {
      return EMPTY_LIST;
    }
    const out = [];
    for (let rn = rightStart; rn <= rightEnd; rn++) {
      if (ownerBySourceKey.get(`RIGHT:${rn}`) !== line.id) continue;
      const items = dependencyItemsMap.get(`RIGHT:${rn}`);
      if (items) out.push(...items);
    }
    return out;
  }, [dependencyItemsMap, rightStart, rightEnd, ownerBySourceKey, line.id]);

  const isCovered = isRenderedLineCovered(line, { coveredNew, coveredOld });
  const provenance = !isCovered
    ? undefined
    : line.changedRightLines.length > 0
      ? titlesNew.get(line.changedRightLines[0]!)
      : line.changedLeftLines.length > 0
        ? titlesOld.get(line.changedLeftLines[0]!)
        : undefined;

  const baseHtml = useMemo(
    () =>
      line.fenceMeta !== undefined
        ? renderFenceLineHtml(line, fenceHighlights, file)
        : line.unifiedHtml,
    [line, fenceHighlights, file],
  );
  const tableCellsHtml = useMemo(
    () =>
      line.tableMeta ? renderTableCellsHtml(line.tableMeta.unifiedCells, findText, marksKey) : null,
    [line.tableMeta, findText, marksKey],
  );
  const html = useMemo(
    () =>
      tableCellsHtml !== null
        ? tableCellsHtml.join("\n")
        : renderDiffCellHtml(baseHtml, findText, marksKey),
    [tableCellsHtml, baseHtml, findText, marksKey],
  );
  // Each cell's HTML object, memoized: a new object would make React re-set the cell (dropping
  // its held-image notice) on every render of the row.
  const tableCellsInner = useMemo(
    () => tableCellsHtml?.map((cellHtml) => ({ __html: cellHtml })) ?? null,
    [tableCellsHtml],
  );
  // The row owns its HTML's held images: mounted, recycled and re-marked (Find) with it.
  const contentRef = useRef<HTMLDivElement | null>(null);
  // Its identity is what writes the DOM: the cell objects for a table (Find can make new ones
  // for the same joined HTML), the HTML otherwise.
  const heldNotices = useHeldNotices(
    contentRef,
    tableCellsInner ?? html,
    useContext(BlockImagesContext),
  );

  const rowTone =
    line.status === "added"
      ? "add"
      : line.status === "removed"
        ? "del"
        : line.status === "edited"
          ? "md-edited"
          : "context";
  const gutterTone = line.status === "added" ? "add" : line.status === "removed" ? "del" : "";
  const totalCols = 2;
  const kindClasses = `md-kind-${line.blockKind}${
    line.fenceMeta && line.blockKind !== "fence" ? " md-kind-fence" : ""
  }${line.tableMeta && line.blockKind !== "table" ? " md-kind-table" : ""}`;
  const listIndentDepth = line.listMeta
    ? line.listMeta.isContinuation
      ? line.listMeta.depth + 1
      : line.listMeta.depth
    : 0;

  return (
    <>
      <tr
        className={`md-row ${kindClasses} ${rowTone} ${rowSelected ? "range-selected" : ""} ${focused ? "focus" : ""} ${flashed ? "note-flash" : ""}${inDraftRange ? " draft-range" : ""}`}
        data-left-key={
          (line.leftOwnRange?.[0] ?? leftStart) !== null
            ? `LEFT:${line.leftOwnRange?.[0] ?? leftStart}`
            : undefined
        }
        data-right-key={
          (line.rightOwnRange?.[0] ?? rightStart) !== null
            ? `RIGHT:${line.rightOwnRange?.[0] ?? rightStart}`
            : undefined
        }
        data-left-range={
          leftStart !== null && leftEnd !== null ? `${leftStart}-${leftEnd}` : undefined
        }
        data-right-range={
          rightStart !== null && rightEnd !== null ? `${rightStart}-${rightEnd}` : undefined
        }
        data-table-first={line.tableMeta?.isFirstRow ? "true" : undefined}
        data-table-last={line.tableMeta?.isLastRow ? "true" : undefined}
        data-fence-first={line.fenceMeta?.isFirstLine ? "true" : undefined}
        data-fence-last={line.fenceMeta?.isLastLine ? "true" : undefined}
        data-hunk-id={hunkId}
        data-reviewed={isCovered ? "true" : undefined}
        data-pin={focused || flashed || hasFindCurrent(marksKey) || undefined}
        onClick={() => {
          focusOn(side, number, path, panelId);
        }}
      >
        <GutterCell
          path={path}
          side={side}
          line={number}
          display={line.gutterLabel}
          tone={gutterTone}
          reviewed={isCovered}
          action={{
            side,
            line: number,
            changed:
              line.changedLeftLines.length > 0 ||
              line.changedRightLines.length > 0 ||
              line.status !== "unchanged",
          }}
        />
        <td
          data-code-cell
          data-side={side}
          className={`code md-prose-cell${
            rowAnnotations.strongest
              ? ` annotation-range-${rowAnnotations.strongest.toLowerCase()}`
              : ""
          }`}
          title={provenance}
        >
          <div
            ref={contentRef}
            className={`md-line-content comment-body${
              line.quoteMeta?.alertKind
                ? ` markdown-alert markdown-alert-${line.quoteMeta.alertKind}`
                : line.quoteMeta
                  ? " md-blockquote-line"
                  : ""
            }`}
            style={listIndentDepth > 0 ? { paddingLeft: `${listIndentDepth * 20}px` } : undefined}
          >
            {line.listMeta && !line.listMeta.isContinuation && (
              <span className="md-list-marker" aria-hidden="true">
                {line.listMeta.kind === "numbered"
                  ? `${line.listMeta.orderNumber ?? 1}.`
                  : bulletFor(line.listMeta.depth)}
              </span>
            )}
            {line.tableMeta ? (
              <MarkdownTableScroller
                tableGroup={`UNIFIED:${line.tableMeta.tableId}`}
                isLastRow={line.tableMeta.isLastRow}
              >
                <table
                  className="md-table"
                  style={
                    line.tableMeta.minWidthPx > 0
                      ? { minWidth: `${line.tableMeta.minWidthPx}px` }
                      : undefined
                  }
                >
                  {line.tableMeta.colWidthsPct.length > 0 && (
                    <colgroup>
                      {line.tableMeta.colWidthsPct.map((pct, cIdx) => (
                        <col key={cIdx} style={{ width: `${pct}%` }} />
                      ))}
                    </colgroup>
                  )}
                  <tbody>
                    <tr>
                      {line.tableMeta.unifiedCells.map((cell, cIdx) => {
                        const cellInner = tableCellsInner?.[cIdx] ?? { __html: cell.html };
                        const CellTag = cell.isHeader ? "th" : "td";
                        const cellClass =
                          cell.status === "added"
                            ? "md-cell-add"
                            : cell.status === "removed"
                              ? "md-cell-del"
                              : undefined;
                        return (
                          <CellTag
                            key={cIdx}
                            align={
                              cell.align === "left" ||
                              cell.align === "center" ||
                              cell.align === "right"
                                ? cell.align
                                : undefined
                            }
                            className={cellClass}
                            dangerouslySetInnerHTML={cellInner}
                          />
                        );
                      })}
                    </tr>
                  </tbody>
                </table>
              </MarkdownTableScroller>
            ) : (
              <CodeHtml html={html} />
            )}
            {line.formChange && <span className={formBadgeClass}>{line.formChange}</span>}
            {hasOccurrenceMark(marksKey) && (
              <RestoreSelection
                cell={{ kind: "diff", pane, path, side, line: number }}
                html={html}
              />
            )}
            <NoteChips notes={lineNotes} dependencyItems={dependencyItems} />
            {heldNotices}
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
      {noteFormTarget && <NoteFormRow target={noteFormTarget} columns={totalCols} />}
      <ThreadsRow threads={threads} columns={totalCols} />
      <AnnotationRows annotations={rowAnnotations.items} columns={totalCols} />
    </>
  );
});

type ChunkedMarkdownItem =
  | {
      kind: "line";
      head: DiffFile["hunks"][number] | null;
      hunkId: string | undefined;
      line: RenderedMarkdownLine;
    }
  | {
      kind: "mermaid-preview";
      key: string;
      head: DiffFile["hunks"][number] | null;
      hunkId: string | undefined;
      group: MermaidFenceGroup;
      showSource: boolean;
    };

const RenderedUnifiedRows = memo(function RenderedUnifiedRows({
  path,
  docScope,
  file,
  model,
  fenceHighlights,
  targetAnchor,
  noteGroups,
  ownerBySourceKey,
  expandedMermaidKeys,
  onToggleMermaidSource,
  onRetainMermaidSource,
}: {
  path: string;
  docScope: string;
  file: DiffFile;
  model: MarkdownDiffModel;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  targetAnchor: string | null;
  noteGroups: Map<string, NotePayload[]>;
  ownerBySourceKey: ReadonlyMap<string, string>;
  expandedMermaidKeys: ReadonlySet<string>;
  onToggleMermaidSource: (stableKey: string) => void;
  onRetainMermaidSource: (stableKey: string) => void;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const placements = useContext(PlacementsContext);
  const draftPlacements = useContext(DraftPlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const dependencyItems = useContext(DependencyItemsContext);
  const seedPx = chunkSeedPx();
  const baseBlockLayout = useRowPrefsKey("unified", NO_SPLIT_RATIO);

  const mermaidGroups = useMemo(
    () => collectUnifiedMermaidGroups(model.lines, docScope),
    [model.lines, docScope],
  );
  const { expandedKeys: expandedGroupKeys, forcedKeys: forcedGroupKeys } =
    useExpandedMermaidGroupKeys(
      mermaidGroups,
      expandedMermaidKeys,
      onRetainMermaidSource,
      path,
      panelId,
      placements,
      draftPlacements,
      annotationPlacements,
      noteGroups,
      dependencyItems,
    );

  const mermaidLayoutSuffix =
    mermaidGroups.length > 0 ? `\0m${[...expandedGroupKeys].toSorted().join(",")}` : "";
  const blockLayout =
    (draftPlacements.groups.size > 0
      ? `${baseBlockLayout}\0d${draftPlacements.groups.size}`
      : baseBlockLayout) + mermaidLayoutSuffix;
  const heightScope = useBlockScope();
  const totalCols = 2;

  const { draftsByLineId, rangeLineIds } = useMemo(
    () => indexMarkdownDraftPlacements(draftPlacements, ownerBySourceKey),
    [draftPlacements, ownerBySourceKey],
  );

  const chunks = useMemo((): MarkdownChunkSlice<ChunkedMarkdownItem>[] => {
    const hunkByStartLine = new Map<number, DiffFile["hunks"][number]>();
    const hunkIdByLine = new Map<number, string>();
    model.renderedHunks.forEach((rh, hunkIdx) => {
      const id = String(hunkIdx);
      hunkByStartLine.set(rh.startLineIndex, rh.hunk);
      for (let idx = rh.startLineIndex; idx <= rh.endLineIndex; idx++) {
        hunkIdByLine.set(idx, id);
      }
    });

    const groupByMemberId = new Map<string, MermaidFenceGroup>();
    for (const g of mermaidGroups) {
      for (const id of g.memberIds) groupByMemberId.set(id, g);
    }

    const allItems: ChunkedMarkdownItem[] = [];
    for (let lineIdx = 0; lineIdx < model.lines.length; lineIdx++) {
      const line = model.lines[lineIdx]!;
      const head = hunkByStartLine.get(lineIdx) ?? null;
      const hunkId = hunkIdByLine.get(lineIdx);
      const group = groupByMemberId.get(line.id);
      if (!group) {
        allItems.push({ kind: "line", head, hunkId, line });
        continue;
      }
      const showSource = expandedGroupKeys.has(group.stableKey);
      if (group.firstMemberId === line.id) {
        allItems.push({
          kind: "mermaid-preview",
          key: `mermaid:${group.stableKey}`,
          head,
          hunkId,
          group,
          showSource,
        });
      }
      if (showSource) {
        allItems.push({
          kind: "line",
          head: group.firstMemberId === line.id ? null : head,
          hunkId,
          line,
        });
      }
    }

    return buildMarkdownRowChunks(allItems, (item) =>
      item.kind === "mermaid-preview"
        ? item.showSource
          ? { leftRange: null, rightRange: null }
          : { leftRange: item.group.leftRange, rightRange: item.group.rightRange }
        : { leftRange: item.line.leftRange, rightRange: item.line.rightRange },
    );
  }, [model.lines, model.renderedHunks, mermaidGroups, expandedGroupKeys]);

  return (
    <>
      {chunks.map((chunk) => (
        <RowChunk
          key={chunk.key}
          path={path}
          columns={totalCols}
          estimate={chunkEstimate(chunk.items, false, (item) =>
            item.kind === "mermaid-preview" ? 12 : (item.head ? 2 : 1) * 2,
          )}
          ranges={chunk.ranges}
          id={chunkId(heightScope, path, `md:${chunk.key}`)}
          layout={blockLayout}
          initiallyMounted={chunk.startRow * 40 < seedPx}
          targetAnchor={targetAnchor}
          render={() => (
            <>
              {chunk.items.map((item) =>
                item.kind === "mermaid-preview" ? (
                  <Fragment key={item.key}>
                    {item.head && (
                      <HunkHead
                        hunk={item.head}
                        columns={totalCols}
                        path={path}
                        hideHeaderText
                        hunkId={item.hunkId}
                      />
                    )}
                    <MermaidUnifiedPreviewRow
                      group={item.group}
                      showSource={item.showSource}
                      canToggleSource={!forcedGroupKeys.has(item.group.stableKey)}
                      onToggleSource={() => onToggleMermaidSource(item.group.stableKey)}
                      onSelectSourceLine={(side, line) => {
                        onRetainMermaidSource(item.group.stableKey);
                        void jumpToMermaidSourceLine(file, path, side, line);
                      }}
                    />
                  </Fragment>
                ) : (
                  <Fragment key={item.line.id}>
                    {item.head && (
                      <HunkHead
                        hunk={item.head}
                        columns={totalCols}
                        path={path}
                        hideHeaderText
                        hunkId={item.hunkId}
                      />
                    )}
                    <RenderedUnifiedRow
                      path={path}
                      file={file}
                      line={item.line}
                      hunkId={item.hunkId}
                      fenceHighlights={fenceHighlights}
                      placements={placements}
                      rowDrafts={draftsByLineId.get(item.line.id) ?? EMPTY_PLACED_DRAFTS}
                      inDraftRange={rangeLineIds.has(item.line.id)}
                      annotationPlacements={annotationPlacements}
                      noteGroups={noteGroups}
                      ownerBySourceKey={ownerBySourceKey}
                    />
                  </Fragment>
                ),
              )}
            </>
          )}
        />
      ))}
    </>
  );
});

const RenderedSplitSideCells = memo(function RenderedSplitSideCells({
  path,
  side,
  line,
  isTableGap,
  marksKey,
  fenceHighlights,
  lineNotes,
  dependencyItems,
  annotationLevel,
  inDraftRange,
}: {
  path: string;
  side: Side;
  line: RenderedMarkdownLine | null;
  isTableGap: boolean;
  marksKey: string;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  lineNotes: NotePayload[];
  dependencyItems: ComponentProps<typeof NoteChips>["dependencyItems"];
  annotationLevel: "FAILURE" | "WARNING" | "NOTICE" | null;
  inDraftRange?: boolean;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const { coveredNew, coveredOld, titlesNew, titlesOld } = useContext(MarksCoverageContext);

  const findText = useMemo(() => {
    if (!line) return "";
    if (line.tableMeta) {
      const cells =
        (side === "LEFT" ? line.tableMeta.leftCells : line.tableMeta.rightCells) ??
        line.tableMeta.unifiedCells;
      return tableRowFindText(cells);
    }
    if (line.status === "edited") {
      const sideHtml = side === "LEFT" ? line.leftHtml : line.rightHtml;
      if (sideHtml) return decodeHtmlText(sideHtml);
    }
    return line.plainText;
  }, [line, side]);

  const baseHtml = useMemo(() => {
    if (!line) return "";
    if (line.fenceMeta !== undefined) {
      return renderSplitFenceLineHtml(line, side, fenceHighlights);
    }
    return side === "LEFT"
      ? (line.leftHtml ?? line.unifiedHtml)
      : (line.rightHtml ?? line.unifiedHtml);
  }, [line, side, fenceHighlights]);

  const tableCells = line?.tableMeta
    ? ((side === "LEFT" ? line.tableMeta.leftCells : line.tableMeta.rightCells) ??
      line.tableMeta.unifiedCells)
    : null;
  const tableCellsHtml = useMemo(
    () => (tableCells ? renderTableCellsHtml(tableCells, findText, marksKey) : null),
    [tableCells, findText, marksKey],
  );
  const html = useMemo(
    () =>
      tableCellsHtml !== null
        ? tableCellsHtml.join("\n")
        : line
          ? renderDiffCellHtml(baseHtml, findText, marksKey)
          : "",
    [tableCellsHtml, line, baseHtml, findText, marksKey],
  );
  // As the unified row's: memoized cell HTML, and the side owns its held images.
  const tableCellsInner = useMemo(
    () => tableCellsHtml?.map((cellHtml) => ({ __html: cellHtml })) ?? null,
    [tableCellsHtml],
  );
  const contentRef = useRef<HTMLDivElement | null>(null);
  // Its identity is what writes the DOM: the cell objects for a table (Find can make new ones
  // for the same joined HTML), the HTML otherwise.
  const heldNotices = useHeldNotices(
    contentRef,
    tableCellsInner ?? html,
    useContext(BlockImagesContext),
  );

  if (!line) {
    return (
      <>
        <td
          className={`num empty ${side === "LEFT" ? "left" : "right"}${isTableGap ? " md-table-gap" : ""}`}
          data-side={side}
        />
        <td
          className={`code empty md-prose-cell ${side === "LEFT" ? "left" : "right"}${isTableGap ? " md-table-gap" : ""}`}
          data-side={side}
        />
      </>
    );
  }

  const number = line.primaryLine;
  const isCovered = isRenderedLineCovered(line, { coveredNew, coveredOld });
  const provenance = !isCovered
    ? undefined
    : side === "RIGHT" && line.changedRightLines.length > 0
      ? titlesNew.get(line.changedRightLines[0]!)
      : side === "LEFT" && line.changedLeftLines.length > 0
        ? titlesOld.get(line.changedLeftLines[0]!)
        : undefined;

  const hasSideChanges =
    side === "LEFT" ? line.changedLeftLines.length > 0 : line.changedRightLines.length > 0;
  const cellTone =
    line.status === "added"
      ? "add"
      : line.status === "removed"
        ? "del"
        : line.status === "edited" && hasSideChanges
          ? "md-edited"
          : "";
  const gutterTone = line.status === "added" ? "add" : line.status === "removed" ? "del" : "";
  const splitTableMinWidthPx =
    line.tableMeta && tableCells
      ? line.tableMeta.minWidthPx > 0
        ? line.tableMeta.minWidthPx
        : tableCells.length >= 4
          ? tableCells.length * 104
          : 0
      : 0;

  const listIndentDepth = line.listMeta
    ? line.listMeta.isContinuation
      ? line.listMeta.depth + 1
      : line.listMeta.depth
    : 0;

  return (
    <>
      <GutterCell
        path={path}
        side={side}
        line={number}
        display={line.gutterLabel}
        tone={gutterTone}
        className={side === "LEFT" ? " left" : " right"}
        reviewed={isCovered}
        action={{
          side,
          line: number,
          changed: hasSideChanges || line.status === "added" || line.status === "removed",
        }}
      />
      <td
        data-code-cell
        data-side={side}
        data-reviewed={isCovered ? "true" : undefined}
        data-table-first={line.tableMeta?.isFirstRow ? "true" : undefined}
        data-table-last={line.tableMeta?.isLastRow ? "true" : undefined}
        data-table-after-gap={line.tableMeta?.isAfterGap ? "true" : undefined}
        data-fence-first={line.fenceMeta?.isFirstLine ? "true" : undefined}
        data-fence-last={line.fenceMeta?.isLastLine ? "true" : undefined}
        className={`code md-prose-cell ${cellTone} ${side === "LEFT" ? "left" : "right"}${
          annotationLevel ? ` annotation-range-${annotationLevel.toLowerCase()}` : ""
        }${inDraftRange ? " draft-range" : ""}`}
        title={provenance}
      >
        <div
          ref={contentRef}
          className={`md-line-content comment-body${
            line.quoteMeta?.alertKind
              ? ` markdown-alert markdown-alert-${line.quoteMeta.alertKind}`
              : line.quoteMeta
                ? " md-blockquote-line"
                : ""
          }`}
          style={listIndentDepth > 0 ? { paddingLeft: `${listIndentDepth * 20}px` } : undefined}
        >
          {line.listMeta && !line.listMeta.isContinuation && (
            <span className="md-list-marker" aria-hidden="true">
              {line.listMeta.kind === "numbered"
                ? `${line.listMeta.orderNumber ?? 1}.`
                : bulletFor(line.listMeta.depth)}
            </span>
          )}
          {line.tableMeta && tableCells ? (
            <MarkdownTableScroller
              tableGroup={`${side}:${line.tableMeta.tableId}`}
              isLastRow={line.tableMeta.isLastRow}
            >
              <table
                className="md-table"
                style={
                  splitTableMinWidthPx > 0 ? { minWidth: `${splitTableMinWidthPx}px` } : undefined
                }
              >
                {line.tableMeta.colWidthsPct.length > 0 && (
                  <colgroup>
                    {line.tableMeta.colWidthsPct.map((pct, cIdx) => (
                      <col key={cIdx} style={{ width: `${pct}%` }} />
                    ))}
                  </colgroup>
                )}
                <tbody>
                  <tr>
                    {tableCells.map((cell, cIdx) => {
                      const cellInner = tableCellsInner?.[cIdx] ?? { __html: cell.html };
                      const CellTag = cell.isHeader ? "th" : "td";
                      const cellClass =
                        cell.status === "added"
                          ? "md-cell-add"
                          : cell.status === "removed"
                            ? "md-cell-del"
                            : undefined;
                      return (
                        <CellTag
                          key={cIdx}
                          align={
                            cell.align === "left" ||
                            cell.align === "center" ||
                            cell.align === "right"
                              ? cell.align
                              : undefined
                          }
                          className={cellClass}
                          dangerouslySetInnerHTML={cellInner}
                        />
                      );
                    })}
                  </tr>
                </tbody>
              </table>
            </MarkdownTableScroller>
          ) : (
            <CodeHtml html={html} />
          )}
          {line.formChange && <span className={formBadgeClass}>{line.formChange}</span>}
          {hasOccurrenceMark(marksKey) && (
            <RestoreSelection cell={{ kind: "diff", pane, path, side, line: number }} html={html} />
          )}
          <NoteChips notes={lineNotes} dependencyItems={dependencyItems} />
          {heldNotices}
        </div>
      </td>
    </>
  );
});

const EMPTY_MD_DRAFT_MAP: ReadonlyMap<string, readonly PlacedLineDraft[]> = new Map();
const EMPTY_MD_DRAFT_SET: ReadonlySet<string> = new Set();

const indexMarkdownDraftPlacements = (
  draftPlacements: DraftPlacements,
  ownerBySourceKey: ReadonlyMap<string, string>,
): {
  draftsByLineId: ReadonlyMap<string, readonly PlacedLineDraft[]>;
  rangeLineIds: ReadonlySet<string>;
} => {
  if (draftPlacements.groups.size === 0 && draftPlacements.ranges.size === 0) {
    return { draftsByLineId: EMPTY_MD_DRAFT_MAP, rangeLineIds: EMPTY_MD_DRAFT_SET };
  }
  const draftsByLineId = new Map<string, PlacedLineDraft[]>();
  for (const [sourceKey, items] of draftPlacements.groups) {
    const lineId = ownerBySourceKey.get(sourceKey);
    if (!lineId) continue;
    const bucket = draftsByLineId.get(lineId);
    if (bucket) bucket.push(...items);
    else draftsByLineId.set(lineId, [...items]);
  }
  const rangeLineIds = new Set<string>();
  for (const sourceKey of draftPlacements.ranges) {
    const lineId = ownerBySourceKey.get(sourceKey);
    if (lineId) rangeLineIds.add(lineId);
  }
  return { draftsByLineId, rangeLineIds };
};

const RenderedSplitRow = memo(function RenderedSplitRow({
  path,
  row,
  hunkId,
  fenceHighlights,
  placements,
  leftDrafts,
  rightDrafts,
  leftInDraftRange,
  rightInDraftRange,
  annotationPlacements,
  noteGroups,
  ownerBySourceKey,
}: {
  path: string;
  row: SplitMarkdownRow;
  hunkId?: string;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  placements: ThreadPlacements;
  leftDrafts: readonly PlacedLineDraft[];
  rightDrafts: readonly PlacedLineDraft[];
  leftInDraftRange: boolean;
  rightInDraftRange: boolean;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
  ownerBySourceKey: ReadonlyMap<string, string>;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const pane = panelId ?? "main";
  const left = row.left;
  const right = row.right;

  const leftFindText = useMemo(() => {
    if (!left) return "";
    if (left.tableMeta) {
      return tableRowFindText(left.tableMeta.leftCells ?? left.tableMeta.unifiedCells);
    }
    if (left.status === "edited" && left.leftHtml) {
      return decodeHtmlText(left.leftHtml);
    }
    return left.plainText;
  }, [left]);

  const rightFindText = useMemo(() => {
    if (!right) return "";
    if (right.tableMeta) {
      return tableRowFindText(right.tableMeta.rightCells ?? right.tableMeta.unifiedCells);
    }
    if (right.status === "edited" && right.rightHtml) {
      return decodeHtmlText(right.rightHtml);
    }
    return right.plainText;
  }, [right]);

  const leftMarksKey = useUi((s) =>
    left ? diffCellMarksKey(s, pane, path, "LEFT", left.primaryLine, leftFindText) : "",
  );
  const rightMarksKey = useUi((s) =>
    right ? diffCellMarksKey(s, pane, path, "RIGHT", right.primaryLine, rightFindText) : "",
  );

  const leftStart = left?.leftRange?.[0] ?? null;
  const leftEnd = left?.leftRange?.[1] ?? null;
  const leftOwnStart = left?.leftOwnRange?.[0] ?? leftStart;
  const rightStart = right?.rightRange?.[0] ?? null;
  const rightEnd = right?.rightRange?.[1] ?? null;
  const rightOwnStart = right?.rightOwnRange?.[0] ?? rightStart;

  const focused = useUi((state) => {
    if (panelId ? state.panels.active !== panelId : false) return false;
    if (
      state.dir !== null &&
      (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path
    ) {
      return false;
    }
    return matchesSplitRowLineKey(state.focusLine, left, right, ownerBySourceKey);
  });

  const flashed = useUi((state) => {
    if (panelId ? state.panels.active !== panelId : false) return false;
    if (
      state.dir !== null &&
      (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path
    ) {
      return false;
    }
    return matchesSplitRowLineKey(state.flashLine, left, right, ownerBySourceKey);
  });

  const composer = useUi((state) => {
    if (
      (panelId ? state.panels.active !== panelId : false) ||
      (state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path) ||
      state.composer === null
    ) {
      return null;
    }
    const target = state.composer;
    if (target.path !== null && target.path !== undefined && target.path !== path) return null;
    if (
      target.side === "LEFT" &&
      left !== null &&
      ownerBySourceKey.get(`LEFT:${target.line}`) === left.id
    ) {
      return target;
    }
    if (
      target.side === "RIGHT" &&
      right !== null &&
      ownerBySourceKey.get(`RIGHT:${target.line}`) === right.id
    ) {
      return target;
    }
    return null;
  });

  const noteFormTarget = useUi((state) => {
    const nf = selectNoteForm(state);
    if (
      (panelId ? state.panels.active !== panelId : false) ||
      (state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path) ||
      nf?.path !== path
    ) {
      return null;
    }
    if (
      nf.side === "LEFT" &&
      left !== null &&
      ownerBySourceKey.get(`LEFT:${nf.line}`) === left.id
    ) {
      return nf;
    }
    if (
      nf.side === "RIGHT" &&
      right !== null &&
      ownerBySourceKey.get(`RIGHT:${nf.line}`) === right.id
    ) {
      return nf;
    }
    return null;
  });

  const leftThreads = useMemo(() => {
    if (placements.groups.size === 0 || !left || leftStart === null || leftEnd === null) {
      return EMPTY_LIST;
    }
    const seen = new Set<string>();
    const list = [];
    for (let ln = leftStart; ln <= leftEnd; ln++) {
      if (ownerBySourceKey.get(`LEFT:${ln}`) !== left.id) continue;
      for (const t of threadsAt(placements.groups, "LEFT", ln)) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          list.push(t);
        }
      }
    }
    return list;
  }, [placements.groups, left, leftStart, leftEnd, ownerBySourceKey]);

  const rightThreads = useMemo(() => {
    if (placements.groups.size === 0 || !right || rightStart === null || rightEnd === null) {
      return EMPTY_LIST;
    }
    const seen = new Set<string>();
    const list = [];
    for (let rn = rightStart; rn <= rightEnd; rn++) {
      if (ownerBySourceKey.get(`RIGHT:${rn}`) !== right.id) continue;
      for (const t of threadsAt(placements.groups, "RIGHT", rn)) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          list.push(t);
        }
      }
    }
    return list;
  }, [placements.groups, right, rightStart, rightEnd, ownerBySourceKey]);

  const rowAnnotations = useMemo(() => {
    if (annotationPlacements.groups.size === 0 && annotationPlacements.ranges.size === 0) {
      return EMPTY_SPLIT_ANNOTATIONS;
    }
    const items = [];
    const seen = new Set<string>();
    let leftStrongest: "FAILURE" | "WARNING" | "NOTICE" | null = null;
    let rightStrongest: "FAILURE" | "WARNING" | "NOTICE" | null = null;

    const maxSteps = Math.max(
      leftStart !== null && leftEnd !== null ? leftEnd - leftStart + 1 : 0,
      rightStart !== null && rightEnd !== null ? rightEnd - rightStart + 1 : 0,
    );
    for (let d = 0; d < maxSteps; d++) {
      const l =
        left !== null &&
        leftStart !== null &&
        leftEnd !== null &&
        leftStart + d <= leftEnd &&
        ownerBySourceKey.get(`LEFT:${leftStart + d}`) === left.id
          ? leftStart + d
          : null;
      const r =
        right !== null &&
        rightStart !== null &&
        rightEnd !== null &&
        rightStart + d <= rightEnd &&
        ownerBySourceKey.get(`RIGHT:${rightStart + d}`) === right.id
          ? rightStart + d
          : null;
      const res = annotationsAt(annotationPlacements, l, r);
      if (res.left && rankAnnotationLevel(res.left) > rankAnnotationLevel(leftStrongest)) {
        leftStrongest = res.left;
      }
      if (res.right && rankAnnotationLevel(res.right) > rankAnnotationLevel(rightStrongest)) {
        rightStrongest = res.right;
      }
      for (const item of res.items) {
        if (!seen.has(item.annotation.id)) {
          seen.add(item.annotation.id);
          items.push(item);
        }
      }
    }
    return { items, left: leftStrongest, right: rightStrongest };
  }, [
    annotationPlacements,
    left,
    right,
    leftStart,
    leftEnd,
    rightStart,
    rightEnd,
    ownerBySourceKey,
  ]);

  const leftNotes = useMemo(() => {
    if (noteGroups.size === 0 || !left || leftStart === null || leftEnd === null) return EMPTY_LIST;
    const list: NotePayload[] = [];
    const seen = new Set<string>();
    for (let ln = leftStart; ln <= leftEnd; ln++) {
      if (ownerBySourceKey.get(`LEFT:${ln}`) !== left.id) continue;
      for (const n of notesAt(noteGroups, "LEFT", ln)) {
        if (!seen.has(n.id)) {
          seen.add(n.id);
          list.push(n);
        }
      }
    }
    return list;
  }, [noteGroups, left, leftStart, leftEnd, ownerBySourceKey]);

  const rightNotes = useMemo(() => {
    if (noteGroups.size === 0 || !right || rightStart === null || rightEnd === null) {
      return EMPTY_LIST;
    }
    const list: NotePayload[] = [];
    const seen = new Set<string>();
    for (let rn = rightStart; rn <= rightEnd; rn++) {
      if (ownerBySourceKey.get(`RIGHT:${rn}`) !== right.id) continue;
      for (const n of notesAt(noteGroups, "RIGHT", rn)) {
        if (!seen.has(n.id)) {
          seen.add(n.id);
          list.push(n);
        }
      }
    }
    return list;
  }, [noteGroups, right, rightStart, rightEnd, ownerBySourceKey]);

  const dependencyItemsMap = useContext(DependencyItemsContext);
  const rightDependencyItems = useMemo(() => {
    if (dependencyItemsMap.size === 0 || !right || rightStart === null || rightEnd === null) {
      return EMPTY_LIST;
    }
    const out = [];
    for (let rn = rightStart; rn <= rightEnd; rn++) {
      if (ownerBySourceKey.get(`RIGHT:${rn}`) !== right.id) continue;
      const items = dependencyItemsMap.get(`RIGHT:${rn}`);
      if (items) out.push(...items);
    }
    return out;
  }, [dependencyItemsMap, right, rightStart, rightEnd, ownerBySourceKey]);

  const hasFence = Boolean(left?.fenceMeta || right?.fenceMeta);
  const hasTable = Boolean(left?.tableMeta || right?.tableMeta);
  const bothFencesFirst =
    hasFence && (left?.fenceMeta?.isFirstLine ?? true) && (right?.fenceMeta?.isFirstLine ?? true);
  const bothFencesLast =
    hasFence && (left?.fenceMeta?.isLastLine ?? true) && (right?.fenceMeta?.isLastLine ?? true);
  const kindClasses = `md-kind-${row.blockKind}${
    hasFence && row.blockKind !== "fence" ? " md-kind-fence" : ""
  }${hasTable && row.blockKind !== "table" ? " md-kind-table" : ""}`;

  return (
    <>
      <tr
        className={`md-row ${kindClasses} ${focused ? "focus" : ""} ${flashed ? "note-flash" : ""}`}
        data-left-key={leftOwnStart !== null ? `LEFT:${leftOwnStart}` : undefined}
        data-right-key={rightOwnStart !== null ? `RIGHT:${rightOwnStart}` : undefined}
        data-left-range={
          leftStart !== null && leftEnd !== null ? `${leftStart}-${leftEnd}` : undefined
        }
        data-right-range={
          rightStart !== null && rightEnd !== null ? `${rightStart}-${rightEnd}` : undefined
        }
        data-fence-first={bothFencesFirst ? "true" : undefined}
        data-fence-last={bothFencesLast ? "true" : undefined}
        data-hunk-id={hunkId}
        data-pin={
          focused ||
          flashed ||
          hasFindCurrent(leftMarksKey) ||
          hasFindCurrent(rightMarksKey) ||
          undefined
        }
        onClick={(e) => {
          const targetEl = e.target instanceof Element ? e.target : null;
          const sideAttr = targetEl?.closest("td[data-side]")?.getAttribute("data-side");
          if (sideAttr === "LEFT" && left) {
            focusOn("LEFT", left.primaryLine, path, panelId);
          } else if (sideAttr === "RIGHT" && right) {
            focusOn("RIGHT", right.primaryLine, path, panelId);
          } else if (right) {
            focusOn("RIGHT", right.primaryLine, path, panelId);
          } else if (left) {
            focusOn("LEFT", left.primaryLine, path, panelId);
          }
        }}
      >
        <RenderedSplitSideCells
          path={path}
          side="LEFT"
          line={left}
          isTableGap={row.isTableGap}
          marksKey={leftMarksKey}
          fenceHighlights={fenceHighlights}
          lineNotes={leftNotes}
          dependencyItems={[]}
          annotationLevel={rowAnnotations.left}
          inDraftRange={leftInDraftRange}
        />
        <RenderedSplitSideCells
          path={path}
          side="RIGHT"
          line={right}
          isTableGap={row.isTableGap}
          marksKey={rightMarksKey}
          fenceHighlights={fenceHighlights}
          lineNotes={rightNotes}
          dependencyItems={rightDependencyItems}
          annotationLevel={rowAnnotations.right}
          inDraftRange={rightInDraftRange}
        />
      </tr>
      <SplitCommentRow
        left={left}
        right={right}
        path={path}
        composer={composer}
        noteForm={noteFormTarget}
        leftDrafts={leftDrafts}
        rightDrafts={rightDrafts}
        leftThreads={leftThreads}
        rightThreads={rightThreads}
        leftColumns={2}
        rightColumns={2}
      />
      <AnnotationRows annotations={rowAnnotations.items} columns={4} />
    </>
  );
});

type ChunkedSplitMarkdownItem =
  | {
      kind: "row";
      head: DiffFile["hunks"][number] | null;
      hunkId: string | undefined;
      row: SplitMarkdownRow;
    }
  | {
      kind: "mermaid-preview";
      key: string;
      head: DiffFile["hunks"][number] | null;
      hunkId: string | undefined;
      group: MermaidFenceGroup;
      showSource: boolean;
    };

const RenderedSplitRows = memo(function RenderedSplitRows({
  file,
  path,
  docScope,
  model,
  splitRows,
  splitRatio,
  fenceHighlights,
  targetAnchor,
  noteGroups,
  ownerBySourceKey,
  expandedMermaidKeys,
  onToggleMermaidSource,
  onRetainMermaidSource,
}: {
  file: DiffFile;
  path: string;
  docScope: string;
  model: MarkdownDiffModel;
  splitRows: readonly SplitMarkdownRow[];
  splitRatio: number;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  targetAnchor: string | null;
  noteGroups: Map<string, NotePayload[]>;
  ownerBySourceKey: ReadonlyMap<string, string>;
  expandedMermaidKeys: ReadonlySet<string>;
  onToggleMermaidSource: (stableKey: string) => void;
  onRetainMermaidSource: (stableKey: string) => void;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const placements = useContext(PlacementsContext);
  const draftPlacements = useContext(DraftPlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const dependencyItems = useContext(DependencyItemsContext);
  const seedPx = chunkSeedPx();
  const baseBlockLayout = useRowPrefsKey("split", splitRatio);

  const mermaidGroups = useMemo(
    () => collectSplitMermaidGroups(splitRows, docScope),
    [splitRows, docScope],
  );
  const { expandedKeys: expandedGroupKeys, forcedKeys: forcedGroupKeys } =
    useExpandedMermaidGroupKeys(
      mermaidGroups,
      expandedMermaidKeys,
      onRetainMermaidSource,
      path,
      panelId,
      placements,
      draftPlacements,
      annotationPlacements,
      noteGroups,
      dependencyItems,
    );

  const mermaidLayoutSuffix =
    mermaidGroups.length > 0 ? `\0m${[...expandedGroupKeys].toSorted().join(",")}` : "";
  const blockLayout =
    (draftPlacements.groups.size > 0
      ? `${baseBlockLayout}\0d${draftPlacements.groups.size}`
      : baseBlockLayout) + mermaidLayoutSuffix;
  const heightScope = useBlockScope();
  const totalCols = 4;

  const { draftsByLineId, rangeLineIds } = useMemo(
    () => indexMarkdownDraftPlacements(draftPlacements, ownerBySourceKey),
    [draftPlacements, ownerBySourceKey],
  );

  const chunks = useMemo((): MarkdownChunkSlice<ChunkedSplitMarkdownItem>[] => {
    const hunkByStartRow = new Map<number, DiffFile["hunks"][number]>();
    const hunkIdByRow = new Map<number, string>();
    model.splitRenderedHunks.forEach((sh, hunkIdx) => {
      const id = String(hunkIdx);
      hunkByStartRow.set(sh.startRowIndex, sh.hunk);
      for (let idx = sh.startRowIndex; idx <= sh.endRowIndex; idx++) {
        hunkIdByRow.set(idx, id);
      }
    });

    const groupByMemberId = new Map<string, MermaidFenceGroup>();
    for (const g of mermaidGroups) {
      for (const id of g.memberIds) groupByMemberId.set(id, g);
    }

    const allItems: ChunkedSplitMarkdownItem[] = [];
    for (let rowIdx = 0; rowIdx < splitRows.length; rowIdx++) {
      const row = splitRows[rowIdx]!;
      const head = hunkByStartRow.get(rowIdx) ?? null;
      const hunkId = hunkIdByRow.get(rowIdx);
      const group = groupByMemberId.get(row.id);
      if (!group) {
        allItems.push({ kind: "row", head, hunkId, row });
        continue;
      }
      const showSource = expandedGroupKeys.has(group.stableKey);
      if (group.firstMemberId === row.id) {
        allItems.push({
          kind: "mermaid-preview",
          key: `mermaid:${group.stableKey}`,
          head,
          hunkId,
          group,
          showSource,
        });
      }
      if (showSource) {
        allItems.push({
          kind: "row",
          head: group.firstMemberId === row.id ? null : head,
          hunkId,
          row,
        });
      }
    }

    return buildMarkdownRowChunks(allItems, (item) =>
      item.kind === "mermaid-preview"
        ? item.showSource
          ? { leftRange: null, rightRange: null }
          : { leftRange: item.group.leftRange, rightRange: item.group.rightRange }
        : { leftRange: item.row.left?.leftRange, rightRange: item.row.right?.rightRange },
    );
  }, [model.splitRenderedHunks, splitRows, mermaidGroups, expandedGroupKeys]);

  return (
    <>
      {chunks.map((chunk) => (
        <RowChunk
          key={chunk.key}
          path={path}
          columns={totalCols}
          estimate={chunkEstimate(chunk.items, false, (item) =>
            item.kind === "mermaid-preview" ? 12 : (item.head ? 2 : 1) * 2,
          )}
          ranges={chunk.ranges}
          id={chunkId(heightScope, path, `md-split:${chunk.key}`)}
          layout={blockLayout}
          initiallyMounted={chunk.startRow * 40 < seedPx}
          targetAnchor={targetAnchor}
          render={() => (
            <>
              {chunk.items.map((item) =>
                item.kind === "mermaid-preview" ? (
                  <Fragment key={item.key}>
                    {item.head && (
                      <HunkHead
                        hunk={item.head}
                        columns={totalCols}
                        path={path}
                        hideHeaderText
                        hunkId={item.hunkId}
                      />
                    )}
                    <MermaidSplitPreviewRow
                      group={item.group}
                      showSource={item.showSource}
                      canToggleSource={!forcedGroupKeys.has(item.group.stableKey)}
                      onToggleSource={() => onToggleMermaidSource(item.group.stableKey)}
                      onSelectSourceLine={(side, line) => {
                        onRetainMermaidSource(item.group.stableKey);
                        void jumpToMermaidSourceLine(file, path, side, line);
                      }}
                    />
                  </Fragment>
                ) : (
                  <Fragment key={item.row.id}>
                    {item.head && (
                      <HunkHead
                        hunk={item.head}
                        columns={totalCols}
                        path={path}
                        hideHeaderText
                        hunkId={item.hunkId}
                      />
                    )}
                    <RenderedSplitRow
                      path={path}
                      row={item.row}
                      hunkId={item.hunkId}
                      fenceHighlights={fenceHighlights}
                      placements={placements}
                      leftDrafts={
                        item.row.left
                          ? (draftsByLineId.get(item.row.left.id) ?? EMPTY_PLACED_DRAFTS)
                          : EMPTY_PLACED_DRAFTS
                      }
                      rightDrafts={
                        item.row.right
                          ? (draftsByLineId.get(item.row.right.id) ?? EMPTY_PLACED_DRAFTS)
                          : EMPTY_PLACED_DRAFTS
                      }
                      leftInDraftRange={Boolean(
                        item.row.left && rangeLineIds.has(item.row.left.id),
                      )}
                      rightInDraftRange={Boolean(
                        item.row.right && rangeLineIds.has(item.row.right.id),
                      )}
                      annotationPlacements={annotationPlacements}
                      noteGroups={noteGroups}
                      ownerBySourceKey={ownerBySourceKey}
                    />
                  </Fragment>
                ),
              )}
            </>
          )}
        />
      ))}
    </>
  );
});

export const MarkdownDiffView = memo(function MarkdownDiffView({
  file,
  revs,
  source,
  scope,
  path,
  targetAnchor,
  loading,
  hadRows = false,
  noteGroups,
  marksPayload,
  splitRatio,
  onSplitRatioChange,
  onRenderedModeChange,
  banner,
  modeChangedNote,
  moveStatusBanner,
  fileThreads,
}: MarkdownDiffViewProps): ReactNode {
  const surface = useContext(DiffSurfaceContext);
  const readScope = useReadScope();
  const rawScope = surface.kind === "commit" ? surface.scope : readScope;
  const panelId = useContext(PanelIdContext);
  const pr = useUi((state) => state.pr);
  const view = useUi((state) => state.view);
  const theme = useTheme((state) => state.effective);
  const session = useConsumerSession();
  const webUrl = useWebUrl();
  const repoPath = surface.kind === "commit" ? surface.repoPath : (pr?.repoPath ?? "");
  const rawPr = surface.kind === "commit" ? null : pr;

  // The PR's own URL (GitHub supplied it), else built on the host's web origin; null while
  // neither is known, or when the PR's provider has no page, and file links then carry no `href`.
  const repoBaseUrl = useMemo(() => {
    if (session?.pr.url === null) return null;
    const fromPrUrl = session?.pr.url.replace(/\/pull\/\d+.*$/, "");
    if (fromPrUrl) return fromPrUrl;
    return webUrl?.(`/${encodeURIComponent(repoPath).replace(/%2F/gi, "/")}`) ?? null;
  }, [session?.pr.url, webUrl, repoPath]);

  const hasBefore = file.status !== "added" && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);

  const beforeBlob = useBlob(repoPath, hasBefore ? file.oldPath : null, revs.left, hasBefore);
  const afterBlob = useBlob(repoPath, hasAfter ? file.path : null, revs.right, hasAfter);

  const loadingRef = useRef<HTMLDivElement | null>(null);
  const isWaitingForBlobs =
    (hasBefore && beforeBlob.data === undefined && !beforeBlob.isError) ||
    (hasAfter && afterBlob.data === undefined && !afterBlob.isError);
  usePlaceBlock(loadingRef, {
    kind: "placeholder-capable",
    enabled: isWaitingForBlobs,
  });

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  usePlaceBlock(wrapRef, { kind: "block", enabled: !isWaitingForBlobs });
  /** The file whose rows were here last: what is read for it now takes their place. */
  const shownPath = useRef(hadRows ? path : null);

  const linkContext = useCommentLinkContext();
  const placeKeeper = useContext(PlaceKeeperContext);
  const [revealAnchor, setRevealAnchor] = useState<string | null>(null);
  const pendingHeadingTargetRef = useRef<{
    lineKey: string;
    escapedId: string;
    side: Side | null;
  } | null>(null);

  const baseText = useMemo(
    () =>
      hasBefore && beforeBlob.data && !beforeBlob.data.tooLarge
        ? `${beforeBlob.data.lines.join("\n")}\n`
        : null,
    [hasBefore, beforeBlob.data],
  );
  const headText = useMemo(
    () =>
      hasAfter && afterBlob.data && !afterBlob.data.tooLarge
        ? `${afterBlob.data.lines.join("\n")}\n`
        : null,
    [hasAfter, afterBlob.data],
  );

  // A file's text is the same whoever reads it: its images mint under the PR's current
  // incarnation, and its relative images read the file's own rev under that incarnation.
  const incarnation = usePrIncarnation(rawScope.kind === "pr" ? rawScope.pr : null);
  const noAccount = useNoAccount(rawPr);
  const rawImage = useCallback(
    (p: string, rev: string): string | null => {
      if (rawScope.kind === "global") return repoRawUrl(rawScope, repoPath, p, rev, null);
      if (incarnation === undefined) return null;
      return rawPr
        ? changeRawUrl(rawPr, noAccount, p, rev, incarnation)
        : repoRawUrl(rawScope, repoPath, p, rev, incarnation);
    },
    [rawPr, rawScope, repoPath, incarnation, noAccount],
  );
  const sideContext = useCallback(
    (
      filePath: string | null | undefined,
      rev: string,
      resolve: ImageResolve,
    ): MarkdownSideContext | undefined =>
      filePath
        ? {
            filePath,
            rev,
            resolveImageUrl: (p: string): ResolvedImage =>
              judgedImageUrl(p) !== null ? resolve(p) : rawImage(p, rev),
            resolveLinkUrl: (p: string, hash: string): string | null =>
              repoBaseUrl === null
                ? null
                : `${repoBaseUrl}/blob/${encodeURIComponent(rev)}/${encodeRepoPath(p)}${hash}`,
          }
        : undefined,
    [rawImage, repoBaseUrl],
  );

  const mintedModel = useMintedRender(
    (resolve): MarkdownDiffModel | null =>
      isWaitingForBlobs
        ? null
        : buildMarkdownDiff({
            file,
            baseText,
            headText,
            leftContext: sideContext(file.oldPath, revs.left, resolve),
            rightContext: sideContext(file.path, revs.right, resolve),
            theme,
          }),
    [isWaitingForBlobs, file, baseText, headText, sideContext, revs.left, revs.right, theme],
    incarnation,
    // Files at the change's revisions, read back from where it lives.
    "published",
  );
  const model = mintedModel.rendered;
  // Past the server's size limit a side has no text to render.
  const tooLargeBlob =
    (hasBefore && beforeBlob.data?.tooLarge ? beforeBlob.data : null) ??
    (hasAfter && afterBlob.data?.tooLarge ? afterBlob.data : null);
  const isFailed = (hasBefore && beforeBlob.isError) || (hasAfter && afterBlob.isError);
  const isShown = !isWaitingForBlobs && !isFailed && tooLargeBlob === null && model !== null;
  useLayoutEffect(() => {
    if (isShown) shownPath.current = path;
  }, [isShown, path]);

  const rawSnippetTarget = useHighlightSnippetsTarget();
  const snippetTarget = useMemo(
    () => rawSnippetTarget ?? { kind: "repo" as const, scope: rawScope, repoPath },
    [rawSnippetTarget, rawScope, repoPath],
  );
  const fenceQueries = useMemo(
    () =>
      (model?.fences ?? []).map((f) =>
        highlightSnippetQuery(
          snippetTarget,
          f.language ?? "",
          f.text,
          Boolean(f.language && isHighlightableSnippet(f.language, f.text)),
        ),
      ),
    [model?.fences, snippetTarget],
  );
  const combineFenceResults = useCallback(
    (results: { data: CachedHighlightSnippet | undefined }[]) => {
      const map = new Map<string, readonly string[]>();
      const fences = model?.fences ?? [];
      fences.forEach((f, idx) => {
        const res = results[idx]?.data;
        if (res?.status === "ok") {
          map.set(f.fenceId, res.lines);
        }
      });
      return map;
    },
    [model?.fences],
  );
  const fenceHighlights = useQueries({
    queries: fenceQueries,
    combine: combineFenceResults,
  });

  const { fullPlacementFile, ownerBySourceKey } = useMemo((): {
    fullPlacementFile: PlacementFile;
    ownerBySourceKey: ReadonlyMap<string, string>;
  } => {
    const owners = new Map<string, string>();
    if (!model) return { fullPlacementFile: file, ownerBySourceKey: owners };
    const present = new Set<string>();
    // First pass: register each line's own content range (`ownRange`) as primary owner
    for (const line of model.lines) {
      const ownLeft = line.leftOwnRange ?? line.leftRange;
      if (ownLeft) {
        for (let l = ownLeft[0]; l <= ownLeft[1]; l++) {
          const k = `LEFT:${l}`;
          present.add(k);
          if (!owners.has(k)) owners.set(k, line.id);
        }
      }
      const ownRight = line.rightOwnRange ?? line.rightRange;
      if (ownRight) {
        for (let r = ownRight[0]; r <= ownRight[1]; r++) {
          const k = `RIGHT:${r}`;
          present.add(k);
          if (!owners.has(k)) owners.set(k, line.id);
        }
      }
    }
    // Second pass: register extended `range` (attached blank separator lines) if not already owned
    for (const line of model.lines) {
      if (line.leftRange) {
        for (let l = line.leftRange[0]; l <= line.leftRange[1]; l++) {
          const k = `LEFT:${l}`;
          present.add(k);
          if (!owners.has(k)) owners.set(k, line.id);
        }
      }
      if (line.rightRange) {
        for (let r = line.rightRange[0]; r <= line.rightRange[1]; r++) {
          const k = `RIGHT:${r}`;
          present.add(k);
          if (!owners.has(k)) owners.set(k, line.id);
        }
      }
    }
    return {
      fullPlacementFile: {
        ...file,
        present,
      },
      ownerBySourceKey: owners,
    };
  }, [file, model]);

  const effective = effectiveView(view, model ? { ...file, hunks: [...model.hunks] } : file);
  const isSplit = effective === "split" && hasBefore && hasAfter;

  const shownForMarks = useMemo(
    (): DiffFile =>
      model ? { ...file, hunks: [...(isSplit ? model.splitHunks : model.hunks)] } : file,
    [file, model, isSplit],
  );

  const splitRows = useMemo(
    (): readonly SplitMarkdownRow[] => (model && isSplit ? buildSplitMarkdownRows(model) : []),
    [model, isSplit],
  );

  const mermaidDocScope = `${path}\0${revs.left}\0${revs.right}`;
  const [expandedMermaidKeys, setExpandedMermaidKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleMermaidSource = useCallback((stableKey: string) => {
    setExpandedMermaidKeys((prev) => {
      const next = new Set(prev);
      if (next.has(stableKey)) next.delete(stableKey);
      else next.add(stableKey);
      return next;
    });
  }, []);
  const retainMermaidSource = useCallback((stableKey: string) => {
    setExpandedMermaidKeys((prev) => {
      if (prev.has(stableKey)) return prev;
      const next = new Set(prev);
      next.add(stableKey);
      return next;
    });
  }, []);

  const renderedReviewModel = useMemo(() => {
    if (!model) return undefined;
    return {
      lineSpan: (side: Side, bounds: { start: number; end: number }) =>
        resolveRenderedMarkSpan(model, side, bounds, { splitView: isSplit }),
      commentTarget: (side: Side, start: number, end: number) =>
        resolveRenderedCommentTarget(model, file, side, start, end, { splitView: isSplit }),
      renderedNav: buildRenderedNavModel(model, { splitView: isSplit }),
      renderedFind: buildRenderedFindModel(model),
    };
  }, [model, file, isSplit]);

  // While the pane is still to open the file, the first change's chunk mounts with the view.
  const openAtChange = useContext(OpenAtChangeContext);
  const firstChange = useMemo(
    () =>
      openAtChange ? (renderedReviewModel?.renderedNav.targets(NOTHING_REVIEWED)[0] ?? null) : null,
    [openAtChange, renderedReviewModel],
  );
  useLayoutEffect(() => {
    if (!openAtChange || !renderedReviewModel || !tableRef.current) return;
    openAtChange(
      firstChange === null ? null : queryLineElement(tableRef.current, firstChange, null),
    );
  }, [openAtChange, renderedReviewModel, firstChange]);

  const colgroupRef = useRef<HTMLTableColElement | null>(null);
  const ratioRef = useRef(splitRatio);
  const draggingRatioRef = useRef(false);
  if (!draggingRatioRef.current) ratioRef.current = splitRatio;
  const lastPaintedWidthRef = useRef<number | null>(null);
  const isSplitRef = useRef(isSplit);
  isSplitRef.current = isSplit;

  const paintSplitWidth = useCallback((widthPx: number): void => {
    if (!isSplitRef.current) return;
    lastPaintedWidthRef.current = widthPx;
    const ratio = ratioRef.current;
    const colTotal = Math.max(0, widthPx - 2 * GUTTER_WIDTH);
    const left = colTotal * (ratio / 100);
    const right = colTotal - left;
    const cols = colgroupRef.current?.children;
    if (cols) {
      const leftCol = cols[1];
      const rightCol = cols[3];
      if (leftCol instanceof HTMLElement) leftCol.style.width = `${left}px`;
      if (rightCol instanceof HTMLElement) rightCol.style.width = `${right}px`;
    }
  }, []);

  const { wrapRef: splitWrapRef, tableWidthPx } = useSplitTableWidth(paintSplitWidth);
  const setCombinedWrapRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapRef.current = node;
      splitWrapRef(node);
    },
    [splitWrapRef],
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
      onSplitRatioChange(ratio);
    },
    [paintSplitWidth, onSplitRatioChange],
  );

  useSplitSelectionIsolation(tableRef, isSplit);

  // Mark in-Purr links on rendered anchors
  useEffect(() => {
    const tableEl = tableRef.current;
    if (!tableEl) return;
    for (const anchor of tableEl.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        anchor.classList.add("in-purr-link");
        continue;
      }
      const target = resolveCommentLink(href, linkContext);
      anchor.classList.toggle("in-purr-link", target !== null && target.kind !== "conversation");
    }
  }, [model, isSplit, linkContext, revealAnchor]);

  // Reveal a heading row after its RowChunk mounts in response to `setRevealAnchor`
  useLayoutEffect(() => {
    const pending = pendingHeadingTargetRef.current;
    if (!pending || !tableRef.current) return;
    const mountedHeading = findHeadingEl(
      tableRef.current,
      pending.escapedId,
      pending.side,
      pending.side !== null,
    );
    if (mountedHeading) {
      pendingHeadingTargetRef.current = null;
      placeKeeper.revealInPane(mountedHeading, { block: "center" });
      return;
    }
    const row = queryLineElement(tableRef.current, pending.lineKey, null);
    if (row) {
      pendingHeadingTargetRef.current = null;
      placeKeeper.revealInPane(row, { block: "center" });
    }
  }, [revealAnchor, model, isSplit, placeKeeper]);

  const tableScrollStore = useMemo(() => createTableScrollStore(), [model]);

  // Imperative horizontal scroll sync across rows of the same markdown table
  useEffect(() => {
    const wrapEl = wrapRef.current;
    if (!wrapEl) return undefined;
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.dataset.tableGroup) return;
      tableScrollStore.onScroll(target);
    };
    wrapEl.addEventListener("scroll", onScroll, true);
    return () => {
      wrapEl.removeEventListener("scroll", onScroll, true);
      tableScrollStore.dispose();
    };
  }, [tableScrollStore]);

  const handleTableClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest("a[href]");
      if (anchor instanceof HTMLAnchorElement) {
        const href = anchor.getAttribute("href") ?? "";
        if (href.startsWith("#") && href.length > 1) {
          event.preventDefault();
          event.stopPropagation();
          let slug = href.slice(1);
          try {
            slug = decodeURIComponent(slug);
          } catch {
            // Keep raw slug if malformed URI component
          }
          const targetId = slug.startsWith("user-content-") ? slug : `user-content-${slug}`;
          const escapedId =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(targetId)
              : targetId.replace(/(["\\])/g, "\\$1");
          const sideCell = anchor.closest<HTMLElement>("td[data-side]");
          const clickedSideAttr = sideCell?.getAttribute("data-side");
          const clickedSide: Side | null =
            clickedSideAttr === "LEFT" || clickedSideAttr === "RIGHT" ? clickedSideAttr : null;
          const lowerId = targetId.toLowerCase();

          if (isSplit && clickedSide !== null) {
            const primaryMap =
              clickedSide === "LEFT" ? model?.leftHeadingLines : model?.rightHeadingLines;
            const fallbackMap =
              clickedSide === "LEFT" ? model?.rightHeadingLines : model?.leftHeadingLines;
            const primaryHit = primaryMap?.get(targetId) ?? primaryMap?.get(lowerId);
            const fallbackHit =
              primaryHit === undefined
                ? (fallbackMap?.get(targetId) ?? fallbackMap?.get(lowerId))
                : undefined;
            const headingLine = primaryHit ?? fallbackHit;
            const resolvedSide: Side =
              primaryHit !== undefined ? clickedSide : clickedSide === "LEFT" ? "RIGHT" : "LEFT";

            if (headingLine) {
              const sideRange =
                resolvedSide === "LEFT"
                  ? (headingLine.leftOwnRange ?? headingLine.leftRange)
                  : (headingLine.rightOwnRange ?? headingLine.rightRange);
              const focusNum = sideRange?.[0] ?? headingLine.primaryLine;
              const lineKey = `${resolvedSide}:${focusNum}`;
              focusOn(resolvedSide, focusNum, path, panelId);

              const mountedHeading = tableRef.current
                ? findHeadingEl(tableRef.current, escapedId, resolvedSide, true)
                : null;
              if (mountedHeading) {
                placeKeeper.revealInPane(mountedHeading, { block: "center" });
                return;
              }
              const existingRow = tableRef.current
                ? queryLineElement(tableRef.current, lineKey, null)
                : null;
              if (existingRow) {
                placeKeeper.revealInPane(existingRow, { block: "center" });
              } else {
                pendingHeadingTargetRef.current = { lineKey, escapedId, side: resolvedSide };
                setRevealAnchor(lineKey);
              }
              return;
            }
          }

          const headingLine = model?.headingLines.get(targetId) ?? model?.headingLines.get(lowerId);
          if (headingLine) {
            const lineKey = `${headingLine.primarySide}:${headingLine.primaryLine}`;
            focusOn(headingLine.primarySide, headingLine.primaryLine, path, panelId);

            const mountedHeading = tableRef.current
              ? findHeadingEl(tableRef.current, escapedId, clickedSide)
              : null;
            if (mountedHeading) {
              placeKeeper.revealInPane(mountedHeading, { block: "center" });
              return;
            }
            const existingRow = tableRef.current
              ? queryLineElement(tableRef.current, lineKey, null)
              : null;
            if (existingRow) {
              placeKeeper.revealInPane(existingRow, { block: "center" });
            } else {
              pendingHeadingTargetRef.current = { lineKey, escapedId, side: clickedSide };
              setRevealAnchor(lineKey);
            }
            return;
          }
          const heading = tableRef.current
            ? findHeadingEl(tableRef.current, escapedId, clickedSide)
            : null;
          if (heading) {
            placeKeeper.revealInPane(heading, { block: "center" });
          }
          return;
        }
      }
      handleCommentLinkClick(event, linkContext);
      handleMarkdownImageClick(event);
    },
    [model, isSplit, path, panelId, linkContext, placeKeeper],
  );

  // The rendered/raw mode is global, so every state of this view keeps the toggle: a file that
  // can't render here (too large, failed to load) can still be read as its raw diff.
  const renderedRawToolbar = (
    <div className={renderedRawToolbarClass} data-rendered-raw-toolbar="">
      <Segmented<RenderedDiffViewMode>
        value="rendered"
        onValueChange={onRenderedModeChange}
        options={RENDERED_VIEW_OPTIONS}
        size="mini"
        aria-label="Markdown diff view"
      />
    </div>
  );

  // Recovery for the file's images, the rows' (not the threads' within them, each its own
  // block); the rows own their held images' notices (`BlockImagesContext`). The listener is
  // re-attached when the model or layout gives the rows new HTML.
  const imagesDom = useMemo(() => ({ model, isSplit }), [model, isSplit]);
  useImageRecovery(wrapRef, imagesDom, mintedModel);

  /** `instead` of rows that were here: nothing marks the file until others are. */
  const inPlace = (instead: ReactNode): ReactNode =>
    shownPath.current === path ? <ReplacedRows path={path}>{instead}</ReplacedRows> : instead;

  if (tooLargeBlob) {
    return inPlace(
      <PlacementsProvider file={file} revs={revs} loading={loading}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        {renderedRawToolbar}
        <Notice>Too large to render here ({formatBytes(tooLargeBlob.size)})</Notice>
      </PlacementsProvider>,
    );
  }

  if (isFailed) {
    const err = beforeBlob.error ?? afterBlob.error;
    return inPlace(
      <PlacementsProvider file={file} revs={revs} loading={loading}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        {renderedRawToolbar}
        <Notice>
          <span>
            Couldn&apos;t load markdown file: {err instanceof Error ? err.message : "unknown error"}
          </span>{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (hasBefore) void beforeBlob.refetch();
              if (hasAfter) void afterBlob.refetch();
            }}
          >
            Retry
          </Button>
        </Notice>
      </PlacementsProvider>,
    );
  }

  if (isWaitingForBlobs || !model) {
    return inPlace(
      <div ref={loadingRef}>
        <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />
        {loading}
      </div>,
    );
  }

  return (
    <BlameGutterContext.Provider value={SUPPRESSED_BLAME}>
      <TableScrollStoreContext.Provider value={tableScrollStore}>
        <PlacementsProvider file={fullPlacementFile} revs={revs} loading={loading}>
          <DiffFileContext.Provider value={file}>
            <AwaitedNoteForm />
            <BlockImagesContext.Provider value={mintedModel.images}>
              {banner}
              {modeChangedNote}
              {moveStatusBanner}
              {fileThreads}
              {renderedRawToolbar}
              <div className="diff-table-wrap" ref={setCombinedWrapRef} onClick={handleTableClick}>
                <DiffTableWithMarks
                  shown={shownForMarks}
                  scope={scope}
                  tablePath={path}
                  revs={revs}
                  source={source}
                  marksPayload={marksPayload}
                  renderedModel={renderedReviewModel}
                >
                  <table
                    ref={tableRef}
                    className={`diff-table md-diff-table${isSplit ? " split" : ""}`}
                    data-md-rendered=""
                    data-path={path}
                    data-old-path={file.oldPath ?? path}
                    data-rev-left={revs.left}
                    data-rev-right={revs.right}
                    data-left-commit={file.leftCommit ?? undefined}
                  >
                    {isSplit ? (
                      <>
                        <SplitColgroup
                          ratio={splitRatio}
                          tableWidthPx={tableWidthPx}
                          blameOpen={false}
                          moveLane={false}
                          colgroupRef={colgroupRef}
                        />
                        <thead>
                          <tr>
                            <th
                              colSpan={2}
                              className={splitColHeaderRecipe({ side: "left" })}
                              scope="col"
                              data-side="LEFT"
                            >
                              BEFORE
                            </th>
                            <th
                              colSpan={2}
                              className={splitColHeaderRecipe({ side: "right" })}
                              scope="col"
                              data-side="RIGHT"
                            >
                              AFTER
                            </th>
                          </tr>
                        </thead>
                        <RenderedSplitRows
                          file={file}
                          path={path}
                          docScope={mermaidDocScope}
                          model={model}
                          splitRows={splitRows}
                          splitRatio={splitRatio}
                          fenceHighlights={fenceHighlights}
                          targetAnchor={firstChange ?? revealAnchor ?? targetAnchor}
                          noteGroups={noteGroups}
                          ownerBySourceKey={ownerBySourceKey}
                          expandedMermaidKeys={expandedMermaidKeys}
                          onToggleMermaidSource={toggleMermaidSource}
                          onRetainMermaidSource={retainMermaidSource}
                        />
                      </>
                    ) : (
                      <>
                        <colgroup>
                          <col style={{ width: 64 }} />
                          <col style={{ width: "calc(100% - 64px)" }} />
                        </colgroup>
                        <RenderedUnifiedRows
                          path={path}
                          docScope={mermaidDocScope}
                          file={file}
                          model={model}
                          fenceHighlights={fenceHighlights}
                          targetAnchor={firstChange ?? revealAnchor ?? targetAnchor}
                          noteGroups={noteGroups}
                          ownerBySourceKey={ownerBySourceKey}
                          expandedMermaidKeys={expandedMermaidKeys}
                          onToggleMermaidSource={toggleMermaidSource}
                          onRetainMermaidSource={retainMermaidSource}
                        />
                      </>
                    )}
                  </table>
                </DiffTableWithMarks>
                {isSplit && (
                  <SplitResizeHandle
                    ratio={splitRatio}
                    moveLane={false}
                    onLiveRatio={paintSplitRatio}
                    onChange={commitSplitRatio}
                    onReset={() => commitSplitRatio(50)}
                  />
                )}
              </div>
            </BlockImagesContext.Provider>
          </DiffFileContext.Provider>
        </PlacementsProvider>
      </TableScrollStoreContext.Provider>
    </BlameGutterContext.Provider>
  );
});
