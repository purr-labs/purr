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
  type ReactNode,
} from "react";
import { useQueries } from "@tanstack/react-query";
import { escapeHtml } from "@purr/highlight";
import type { DiffFile, DiffResponse, MarksPayload, NotePayload, Side } from "@purr/api-types";
import { chunkId } from "../lib/blockHeights.ts";
import { whitespaceMarks } from "../lib/diff.ts";
import { findSegments } from "../lib/find.ts";
import { EMPTY_SEGMENTS, findMarkedHtml, occurrenceMarkedHtml } from "../lib/findMarks.ts";
import type { Segment } from "../lib/intraline.ts";
import { CHUNK_ROWS, chunkList, type ChunkRanges } from "../lib/largeDiff.ts";
import {
  buildMarkdownDiff,
  buildRenderedFindModel,
  buildRenderedNavModel,
  composeIntralineHtml,
  decodeHtmlText,
  isRenderedLineCovered,
  resolveRenderedCommentTarget,
  resolveRenderedMarkSpan,
  tableRowFindText,
  type MarkdownDiffModel,
  type RenderedMarkdownLine,
} from "../lib/markdownDiff.ts";
import { queryLineElement } from "../lib/panels.ts";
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
import { useBlob } from "../queries/blob.ts";
import {
  highlightSnippetQuery,
  type CachedHighlightSnippet,
} from "../queries/highlightSnippets.ts";
import { useBoot, useCommentLinkContext, useConsumerSession } from "../queries.ts";
import { inSelection } from "../lib/lineSelection.ts";
import { focusOn, useUi, type SvgDiffViewMode } from "../store.ts";
import { useTheme } from "../theme.ts";
import { Notice } from "../styles/notice.tsx";
import { Segmented } from "../ui/Segmented/Segmented.tsx";
import {
  AnnotationRows,
  AnnotationsContext,
  chunkEstimate,
  chunkSeedPx,
  CodeHtml,
  ComposerRow,
  DependencyItemsContext,
  diffCellMarksKey,
  DiffFileContext,
  DiffTableWithMarks,
  GutterCell,
  handleCommentLinkClick,
  handleMarkdownImageClick,
  hasFindCurrent,
  hasOccurrenceMark,
  HunkHead,
  MarksCoverageContext,
  NO_SPLIT_RATIO,
  NoteChips,
  NoteFormRow,
  notesAt,
  PanelIdContext,
  PlacementsContext,
  PlacementsProvider,
  renderDiffCellHtml,
  RestoreSelection,
  RowChunk,
  ThreadsRow,
  useBlockScope,
  useRowPrefsKey,
  type PlacementFile,
} from "./DiffPane.tsx";
import { SVG_VIEW_OPTIONS } from "./ImageDiffView.tsx";

export interface MarkdownDiffViewProps {
  file: DiffFile;
  revs: DiffResponse["revs"];
  source: { response: DiffResponse; file: DiffFile } | null;
  scope: string;
  path: string;
  targetAnchor: string | null;
  loading: ReactNode;
  noteGroups: Map<string, NotePayload[]>;
  marksPayload?: MarksPayload;
  splitRatio: number;
  onSplitRatioChange: (ratio: number) => void;
  onRenderedModeChange: (mode: SvgDiffViewMode) => void;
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

const expandChunkRanges = (rows: readonly RenderedMarkdownLine[]): ChunkRanges => {
  let leftMin = Infinity;
  let leftMax = -Infinity;
  let rightMin = Infinity;
  let rightMax = -Infinity;
  for (const row of rows) {
    if (row.leftRange) {
      leftMin = Math.min(leftMin, row.leftRange[0]);
      leftMax = Math.max(leftMax, row.leftRange[1]);
    }
    if (row.rightRange) {
      rightMin = Math.min(rightMin, row.rightRange[0]);
      rightMax = Math.max(rightMax, row.rightRange[1]);
    }
  }
  return { leftMin, leftMax, rightMin, rightMax };
};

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
      return composeIntralineHtml(
        leftHl ?? escapeHtml(fm.leftCodeText ?? ""),
        rightHl ?? escapeHtml(fm.codeText),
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
    if (state.dir !== null && target.path !== undefined && target.path !== path) return null;
    return ownerBySourceKey.get(`${target.side}:${target.line}`) === line.id ? target : null;
  });

  const noteFormTarget = useUi((state) => {
    if (
      (panelId ? state.panels.active !== panelId : false) ||
      (state.dir !== null &&
        (state.panels.panels.find((p) => p.id === pane)?.path ?? state.path) !== path) ||
      state.noteForm === null
    ) {
      return null;
    }
    const nf = state.noteForm;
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
    const items = [];
    const seen = new Set<string>();
    let strongest: "FAILURE" | "WARNING" | "NOTICE" | null = null;
    const rank = (lvl: "FAILURE" | "WARNING" | "NOTICE" | null | undefined): number =>
      lvl === "FAILURE" ? 3 : lvl === "WARNING" ? 2 : lvl === "NOTICE" ? 1 : 0;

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
      if (res.strongest && rank(res.strongest) > rank(strongest)) strongest = res.strongest;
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
    if (rightStart === null || rightEnd === null) return [];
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

  const tableScrollStore = useContext(TableScrollStoreContext);
  const tableScrollerRef = useRef<HTMLDivElement | null>(null);
  const tableGroup = line.tableMeta ? `UNIFIED:${line.tableMeta.tableId}` : null;
  const setTableScrollerRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (tableGroup && tableScrollStore) {
        tableScrollStore.register(tableGroup, node, tableScrollerRef.current);
      }
      tableScrollerRef.current = node;
    },
    [tableGroup, tableScrollStore],
  );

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
        className={`md-row ${kindClasses} ${rowTone} ${rowSelected ? "range-selected" : ""} ${focused ? "focus" : ""} ${flashed ? "note-flash" : ""}`}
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
                  : line.listMeta.depth === 0
                    ? "•"
                    : line.listMeta.depth === 1
                      ? "◦"
                      : "▪"}
              </span>
            )}
            {line.tableMeta ? (
              <div
                ref={setTableScrollerRef}
                className="md-table-scroll"
                data-table-group={`UNIFIED:${line.tableMeta.tableId}`}
                data-table-last={line.tableMeta.isLastRow ? "true" : undefined}
                tabIndex={0}
                role="region"
                aria-label="Markdown table"
                style={{ overflowX: "auto" }}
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
                        const markedCellHtml = tableCellsHtml?.[cIdx] ?? cell.html;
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
                            dangerouslySetInnerHTML={{ __html: markedCellHtml }}
                          />
                        );
                      })}
                    </tr>
                  </tbody>
                </table>
              </div>
            ) : (
              <CodeHtml html={html} />
            )}
            {line.formChange && <span className="md-form-badge">{line.formChange}</span>}
            {hasOccurrenceMark(marksKey) && (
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
      {noteFormTarget && <NoteFormRow target={noteFormTarget} columns={totalCols} />}
      <ThreadsRow threads={threads} columns={totalCols} />
      <AnnotationRows annotations={rowAnnotations.items} columns={totalCols} />
    </>
  );
});

interface ChunkedMarkdownItem {
  head: DiffFile["hunks"][number] | null;
  hunkId: string | undefined;
  line: RenderedMarkdownLine;
}

interface MarkdownRowChunk {
  index: number;
  items: ChunkedMarkdownItem[];
  startRow: number;
  ranges: ChunkRanges;
  key: string;
}

const RenderedUnifiedRows = memo(function RenderedUnifiedRows({
  path,
  file,
  model,
  fenceHighlights,
  targetAnchor,
  noteGroups,
  ownerBySourceKey,
}: {
  path: string;
  file: DiffFile;
  model: MarkdownDiffModel;
  fenceHighlights: ReadonlyMap<string, readonly string[]>;
  targetAnchor: string | null;
  noteGroups: Map<string, NotePayload[]>;
  ownerBySourceKey: ReadonlyMap<string, string>;
}): ReactNode {
  const placements = useContext(PlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const seedPx = chunkSeedPx();
  const blockLayout = useRowPrefsKey("unified", NO_SPLIT_RATIO);
  const heightScope = useBlockScope();
  const totalCols = 2;

  const chunks = useMemo((): MarkdownRowChunk[] => {
    const hunkByStartLine = new Map<number, DiffFile["hunks"][number]>();
    const hunkIdByLine = new Map<number, string>();
    model.renderedHunks.forEach((rh, hunkIdx) => {
      const id = String(hunkIdx);
      hunkByStartLine.set(rh.startLineIndex, rh.hunk);
      for (let idx = rh.startLineIndex; idx <= rh.endLineIndex; idx++) {
        hunkIdByLine.set(idx, id);
      }
    });
    const allItems: ChunkedMarkdownItem[] = model.lines.map((line, lineIdx) => ({
      head: hunkByStartLine.get(lineIdx) ?? null,
      hunkId: hunkIdByLine.get(lineIdx),
      line,
    }));
    const slices = chunkList(allItems, CHUNK_ROWS);
    let startRow = 0;
    let runningLeftMax = 0;
    let runningRightMax = 0;
    return slices.map((items, index) => {
      const lines = items.map((item) => item.line);
      const rawRanges = expandChunkRanges(lines);
      if (Number.isFinite(rawRanges.leftMax) && rawRanges.leftMax > runningLeftMax) {
        runningLeftMax = rawRanges.leftMax;
      }
      if (Number.isFinite(rawRanges.rightMax) && rawRanges.rightMax > runningRightMax) {
        runningRightMax = rawRanges.rightMax;
      }
      const ranges: ChunkRanges = {
        ...rawRanges,
        cumulativeLeftMax: runningLeftMax,
        cumulativeRightMax: runningRightMax,
      };
      const headCount = items.filter((item) => item.head !== null).length;
      const chunk: MarkdownRowChunk = {
        index,
        items,
        startRow,
        ranges,
        key: `${index}:${ranges.leftMin}-${ranges.leftMax}:${ranges.rightMin}-${ranges.rightMax}`,
      };
      startRow += items.length + headCount;
      return chunk;
    });
  }, [model.lines, model.renderedHunks]);

  return (
    <>
      {chunks.map((chunk) => (
        <RowChunk
          key={chunk.key}
          path={path}
          columns={totalCols}
          estimate={chunkEstimate(chunk.items, false, (item) => (item.head ? 2 : 1) * 2)}
          ranges={chunk.ranges}
          id={chunkId(heightScope, path, `md:${chunk.key}`)}
          layout={blockLayout}
          initiallyMounted={chunk.startRow * 40 < seedPx}
          targetAnchor={targetAnchor}
          render={() => (
            <>
              {chunk.items.map((item) => (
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
                    annotationPlacements={annotationPlacements}
                    noteGroups={noteGroups}
                    ownerBySourceKey={ownerBySourceKey}
                  />
                </Fragment>
              ))}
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
  noteGroups,
  marksPayload,
  onRenderedModeChange,
  banner,
  modeChangedNote,
  moveStatusBanner,
  fileThreads,
}: MarkdownDiffViewProps): ReactNode {
  const panelId = useContext(PanelIdContext);
  const pr = useUi((state) => state.pr);
  const theme = useTheme((state) => state.effective);
  const session = useConsumerSession();
  const boot = useBoot(false).data;
  const owner = pr?.owner ?? "";
  const repo = pr?.repo ?? "";
  const prNumber = pr?.number ?? 0;

  const repoBaseUrl = useMemo(() => {
    const fromPrUrl = session?.pr.url.replace(/\/pull\/\d+.*$/, "");
    if (fromPrUrl) return fromPrUrl;
    const host =
      (pr && "host" in pr && typeof pr.host === "string" ? pr.host : undefined) ??
      boot?.host ??
      "github.com";
    return `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }, [session?.pr.url, pr, boot?.host, owner, repo]);

  const hasBefore = file.status !== "added" && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);

  const beforeBlob = useBlob(owner, repo, hasBefore ? file.oldPath : null, revs.left, hasBefore);
  const afterBlob = useBlob(owner, repo, hasAfter ? file.path : null, revs.right, hasAfter);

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

  const linkContext = useCommentLinkContext();
  const placeKeeper = useContext(PlaceKeeperContext);
  const [revealAnchor, setRevealAnchor] = useState<string | null>(null);
  const pendingHeadingLineRef = useRef<string | null>(null);

  const baseText = useMemo(
    () => (hasBefore && beforeBlob.data ? `${beforeBlob.data.lines.join("\n")}\n` : null),
    [hasBefore, beforeBlob.data],
  );
  const headText = useMemo(
    () => (hasAfter && afterBlob.data ? `${afterBlob.data.lines.join("\n")}\n` : null),
    [hasAfter, afterBlob.data],
  );

  const leftContext = useMemo(() => {
    if (!file.oldPath) return undefined;
    const oldPath = file.oldPath;
    const rev = revs.left;
    return {
      filePath: oldPath,
      rev,
      resolveImageUrl: (p: string): string => {
        if (/^(?:https?:|mailto:|data:)/i.test(p) || p.startsWith("/")) return p;
        return `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${String(prNumber)}/raw?path=${encodeURIComponent(p)}&rev=${encodeURIComponent(rev)}`;
      },
      resolveLinkUrl: (p: string, hash: string): string =>
        `${repoBaseUrl}/blob/${encodeURIComponent(rev)}/${encodeRepoPath(p)}${hash}`,
    };
  }, [file.oldPath, revs.left, owner, repo, prNumber, repoBaseUrl]);

  const rightContext = useMemo(() => {
    if (!file.path) return undefined;
    const curPath = file.path;
    const rev = revs.right;
    return {
      filePath: curPath,
      rev,
      resolveImageUrl: (p: string): string => {
        if (/^(?:https?:|mailto:|data:)/i.test(p) || p.startsWith("/")) return p;
        return `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${String(prNumber)}/raw?path=${encodeURIComponent(p)}&rev=${encodeURIComponent(rev)}`;
      },
      resolveLinkUrl: (p: string, hash: string): string =>
        `${repoBaseUrl}/blob/${encodeURIComponent(rev)}/${encodeRepoPath(p)}${hash}`,
    };
  }, [file.path, revs.right, owner, repo, prNumber, repoBaseUrl]);

  const model = useMemo((): MarkdownDiffModel | null => {
    if (isWaitingForBlobs) return null;
    return buildMarkdownDiff({
      file,
      baseText,
      headText,
      leftContext,
      rightContext,
      theme,
    });
  }, [isWaitingForBlobs, file, baseText, headText, leftContext, rightContext, theme]);

  const rawSnippetTarget = useHighlightSnippetsTarget();
  const snippetTarget = useMemo(
    () => rawSnippetTarget ?? { kind: "repo" as const, owner, repo },
    [rawSnippetTarget, owner, repo],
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

  const renderedReviewModel = useMemo(() => {
    if (!model) return undefined;
    return {
      lineSpan: (side: Side, bounds: { start: number; end: number }) =>
        resolveRenderedMarkSpan(model, side, bounds),
      commentTarget: (side: Side, start: number, end: number) =>
        resolveRenderedCommentTarget(model, file, side, start, end),
      renderedNav: buildRenderedNavModel(model),
      renderedFind: buildRenderedFindModel(model),
    };
  }, [model, file]);

  const shownForMarks = useMemo(
    (): DiffFile => (model ? { ...file, hunks: [...model.hunks] } : file),
    [file, model],
  );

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
  }, [model, linkContext, revealAnchor]);

  // Reveal a heading row after its RowChunk mounts in response to `setRevealAnchor`
  useLayoutEffect(() => {
    const lineKey = pendingHeadingLineRef.current;
    if (!lineKey || !tableRef.current) return;
    const row = queryLineElement(tableRef.current, lineKey, null);
    if (row) {
      pendingHeadingLineRef.current = null;
      placeKeeper.revealInPane(row, { block: "center" });
    }
  }, [revealAnchor, model, placeKeeper]);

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
          const headingLine =
            model?.headingLines.get(targetId) ?? model?.headingLines.get(targetId.toLowerCase());
          if (headingLine) {
            const lineKey = `${headingLine.primarySide}:${headingLine.primaryLine}`;
            focusOn(headingLine.primarySide, headingLine.primaryLine, path, panelId);
            const existingRow = tableRef.current
              ? queryLineElement(tableRef.current, lineKey, null)
              : null;
            if (existingRow) {
              placeKeeper.revealInPane(existingRow, { block: "center" });
            } else {
              pendingHeadingLineRef.current = lineKey;
              setRevealAnchor(lineKey);
            }
            return;
          }
          const escapedId =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(targetId)
              : targetId.replace(/(["\\])/g, "\\$1");
          const heading = tableRef.current?.querySelector<HTMLElement>(`[id="${escapedId}"]`);
          if (heading) {
            const row = heading.closest("tr") ?? heading;
            placeKeeper.revealInPane(row, { block: "center" });
          }
          return;
        }
      }
      handleCommentLinkClick(event, linkContext);
      handleMarkdownImageClick(event);
    },
    [model, path, panelId, linkContext, placeKeeper],
  );

  if ((hasBefore && beforeBlob.isError) || (hasAfter && afterBlob.isError)) {
    const err = beforeBlob.error ?? afterBlob.error;
    return (
      <PlacementsProvider file={file} revs={revs}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        <Notice>
          <span>
            Couldn&apos;t load markdown file: {err instanceof Error ? err.message : "unknown error"}
          </span>{" "}
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => {
              if (hasBefore) void beforeBlob.refetch();
              if (hasAfter) void afterBlob.refetch();
            }}
          >
            Retry
          </button>
        </Notice>
      </PlacementsProvider>
    );
  }

  if (isWaitingForBlobs || !model) {
    return (
      <div ref={loadingRef}>
        <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />
        {loading}
      </div>
    );
  }

  return (
    <PlacementsProvider file={fullPlacementFile} revs={revs}>
      <DiffFileContext.Provider value={file}>
        {banner}
        {modeChangedNote}
        {moveStatusBanner}
        {fileThreads}
        <div className="svg-raw-toolbar" data-svg-raw-toolbar="">
          <Segmented<SvgDiffViewMode>
            value="rendered"
            onValueChange={onRenderedModeChange}
            options={SVG_VIEW_OPTIONS}
            size="mini"
            aria-label="Markdown diff view"
          />
        </div>
        <div className="diff-table-wrap md-diff-wrap" ref={wrapRef} onClick={handleTableClick}>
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
              className="diff-table md-diff-table"
              data-md-rendered=""
              data-path={path}
              data-old-path={file.oldPath ?? path}
              data-rev-left={revs.left}
              data-rev-right={revs.right}
              data-left-commit={file.leftCommit ?? undefined}
            >
              <colgroup>
                <col className="col-num" style={{ width: 64 }} />
                <col style={{ width: "calc(100% - 64px)" }} />
              </colgroup>
              <TableScrollStoreContext.Provider value={tableScrollStore}>
                <RenderedUnifiedRows
                  path={path}
                  file={file}
                  model={model}
                  fenceHighlights={fenceHighlights}
                  targetAnchor={revealAnchor ?? targetAnchor}
                  noteGroups={noteGroups}
                  ownerBySourceKey={ownerBySourceKey}
                />
              </TableScrollStoreContext.Provider>
            </table>
          </DiffTableWithMarks>
        </div>
      </DiffFileContext.Provider>
    </PlacementsProvider>
  );
});
