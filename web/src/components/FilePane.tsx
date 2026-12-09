import { useMemo, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  MessageSquare,
} from "lucide-react";
import { css, cva, sva } from "styled-system/css";

import type { FileView } from "@purr/api-types";
import {
  bulkSetReviewed,
  openFolderView,
  openInSplit,
  resetFileReview,
  selectFile,
  setReviewed,
  toggleOpStepReviewed,
} from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { groupResolvedDraftsByPath, resolveDrafts, type ResolvedDraft } from "../lib/drafts.ts";
import { underDir } from "../lib/folderView.ts";
import {
  compilePathFilter,
  EMPTY_MATCH_SPANS,
  filesInScope,
  mergeMatchSpans,
  sliceMatchSpans,
  statusLetter,
  visibleFiles,
  withDirLabels,
  type CompiledPathFilter,
  type MatchSpan,
  type SortDirection,
} from "../lib/files.ts";
import { isFetchedScope, rangeViewOf, scopeChipLabel } from "../lib/scope.ts";
import { countsForReview } from "../lib/reviewProgress.ts";
import { commentCountFor } from "../lib/threads.ts";
import {
  buildTree,
  filePathsInDir,
  isTouched,
  summarizeFiles,
  visibleRows,
  type DirNode,
  type FileNode,
  type TreeRow,
} from "../lib/tree.ts";
import { useReview, useScopeOps, useSession } from "../queries.ts";
import {
  setFileSort,
  setGroupByDirectory,
  setTreeView,
  toggleDir,
  toggleHideReviewed,
  toggleHideVerifiedOps,
  useUi,
} from "../store.ts";
import { Menu, Tooltip } from "@/ui";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { NothingToReview } from "./NothingToReview.tsx";
import { DraftMarker } from "./DraftMarker.tsx";
import { SinceMarker } from "./SinceMarker.tsx";
import {
  sbDirLabelClass,
  sbGroupClass,
  sbGroupMetaClass,
  sbLeadClass,
  sbNameClass,
  sbRowBaseStyles,
} from "./sidebarListStyles.ts";

const fileRowRecipe = cva({
  base: {
    ...sbRowBaseStyles,
    "& [data-sb-name]": {
      display: "flex",
      alignItems: "baseline",
      textDecoration: "none",
    },
    "&[data-reviewed='true'] [data-file-name], &[data-reverted='true'] [data-file-name]": {
      color: "text.muted",
      textDecoration: "line-through",
    },
  },
  variants: {
    selected: {
      true: {
        background: "selection.quiet",
        color: "text",
        "& input[type='checkbox']:not(:checked):not(:indeterminate)": {
          background: "bg",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    selected: false,
  },
});

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const fileToolsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingTop: "4.5",
  paddingInline: "4",
  paddingBottom: "2",
  flex: "none",
  flexWrap: "wrap",
  border: "none",
  background: "transparent",
});

const miniSegRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "flex",
      alignItems: "center",
      background: "control.bg",
      borderRadius: "md",
      padding: "px",
      height: "[20px]",
      border: "none",
      boxSizing: "border-box",
    },
    item: {
      font: "[inherit]",
      fontSize: "caption",
      paddingBlock: "0",
      paddingInline: "3.5",
      height: "[18px]",
      border: "none",
      borderRadius: "sm",
      background: "transparent",
      color: "text.quiet",
      cursor: "pointer",
      lineHeight: "[1.4]",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      whiteSpace: "nowrap",
      "&:hover": {
        color: "text",
      },
      '&[aria-pressed="true"]': {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const toolBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "[20px]",
    paddingBlock: "0",
    paddingInline: "3.5",
    borderRadius: "sm",
    border: "none",
    background: "transparent",
    color: "text.muted",
    fontSize: "small",
    cursor: "pointer",
    whiteSpace: "nowrap",
    "&:hover": {
      background: "control.bg",
      color: "text",
    },
    '&[aria-pressed="true"]': {
      background: "control.bg",
      color: "text",
      boxShadow: "[inset 0 0 0 0.5px {colors.hairline}]",
      fontWeight: "medium",
    },
  },
  variants: {
    size: {
      sm: {},
      md: {
        fontSize: "caption",
        paddingInline: "4",
        gap: "3",
      },
    },
  },
  defaultVariants: {
    size: "sm",
  },
});

const sortArrowClass = css({
  display: "inline-flex",
  alignItems: "center",
  paddingInlineStart: "1.5",
});

const fileListClass = css({
  listStyle: "none",
  flex: "[1 1 0]",
  minHeight: "[0]",
  overflowY: "auto",
  scrollbarGutter: "stable",
  paddingTop: "0",
  paddingInline: "4",
  paddingBottom: "4",
  scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
  scrollbarWidth: "thin",
});

const filePaneClass = css({
  display: "flex",
  flexDirection: "column",
  flex: "[1]",
  minHeight: "[0]",
});

const dirNodeClass = css({
  listStyle: "none",
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingInlineEnd: "4",
  borderRadius: "sm",
  height: "[26px]",
  userSelect: "none",
  "&:hover": {
    background: "selection.quiet",
  },
});

const dirBtnBase = {
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  padding: "0",
  border: "none",
  background: "transparent",
  color: "text.muted",
  font: "[inherit]",
  fontSize: "small",
  fontFamily: "mono",
  textAlign: "left",
  cursor: "pointer",
} as const;

const dirToggleClass = css(dirBtnBase);

const dirOpenClass = css({
  ...dirBtnBase,
  flex: "[1]",
  "&:hover [data-dir-name]": {
    color: "text",
    textDecoration: "underline",
  },
});

const dirChevronClass = css({
  width: "[12px]",
  flex: "none",
  textAlign: "center",
});

const dirNameClass = css({
  flex: "[1]",
  minWidth: "[0]",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const dirCountClass = css({
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
  flex: "none",
  fontSize: "small",
});

const statusDotRecipe = cva({
  base: {
    width: "[14px]",
    textAlign: "center",
    fontFamily: "mono",
    fontSize: "small",
    fontWeight: "semibold",
    display: "inline-block",
    flex: "none",
  },
  variants: {
    status: {
      added: { color: "green" },
      removed: { color: "red" },
      renamed: { color: "yellow" },
      modified: { color: "accent" },
      copied: { color: "accent" },
    },
  },
  defaultVariants: {
    status: "modified",
  },
});

const fileNameClass = css({
  flex: "[0 1 auto]",
  minWidth: "[0]",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const commentCountClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  fontSize: "xs",
  color: "text.muted",
  paddingInlineStart: "2",
});

const filterMatchClass = css({
  background: "[color-mix(in srgb, {colors.yellow} 36%, transparent)]",
  color: "text",
  borderRadius: "2xs",
  fontWeight: "semibold",
});

const mutedPathClass = css({
  color: "text.muted",
  fontWeight: "normal",
});

const renameArrowClass = css({
  color: "text.muted",
  fontWeight: "normal",
  paddingInline: "1",
  display: "inline-flex",
  alignItems: "center",
});

const revertedBadgeClass = css({
  fontSize: "small",
  color: "text.muted",
  fontStyle: "italic",
  paddingInlineStart: "2",
  textDecoration: "none",
  display: "inline-block",
});

/** A sort option's spoken direction, appended to its accessible name only while it's the
 * active option (e.g. "Diff size, descending") — an inactive option has no direction yet,
 * so its name stays plain. */
const directionWord: Record<SortDirection, string> = { asc: "ascending", desc: "descending" };
const directionArrow: Record<SortDirection, ReactNode> = {
  asc: <ArrowUp size={12} className={inlineIconClass} aria-hidden="true" />,
  desc: <ArrowDown size={12} className={inlineIconClass} aria-hidden="true" />,
};

// Built once: every file row and directory row in the sidebar renders these.
const RENAME_ARROW = <ArrowRight size={11} className={inlineIconClass} aria-hidden="true" />;
const COMMENT_COUNT_ICON = <MessageSquare size={10} aria-hidden="true" />;
const DIR_EXPAND_ICON = <ChevronRight size={12} className={inlineIconClass} aria-hidden="true" />;
const DIR_COLLAPSE_ICON = <ChevronDown size={12} className={inlineIconClass} aria-hidden="true" />;

/**
 * Tri-state bulk-reviewed checkbox shared by directory rows and the pinned `/`
 * root row: checked when every counted file is reviewed, unchecked when none
 * are touched, indeterminate (set imperatively via ref) in between.
 *
 * A bulk mark is one POST reviewed/bulk request applied as one server write.
 * Writes queue per-PR and apply optimistically, with nothing disabled.
 */
const BulkCheckbox = ({
  label,
  fileCount,
  reviewedCount,
  touchedCount,
  getPaths,
}: {
  label: string;
  fileCount: number;
  reviewedCount: number;
  touchedCount: number;
  getPaths: () => string[];
}): ReactNode => {
  if (fileCount === 0) return <NothingToReview />;
  const allReviewed = reviewedCount === fileCount;
  // Partial when any file under it is touched — reviewed, partly covered, or
  // with a changed-since entry — but not every file is reviewed.
  const someReviewed = !allReviewed && touchedCount > 0;
  return (
    <input
      type="checkbox"
      data-dir-check=""
      checked={allReviewed}
      ref={(el) => {
        if (el) el.indeterminate = someReviewed;
      }}
      aria-label={`Mark ${label} as ${allReviewed ? "unviewed" : "viewed"}`}
      onClick={(event) => event.stopPropagation()}
      onChange={() => void bulkSetReviewed(getPaths(), !allReviewed)}
    />
  );
};

const DirCheckbox = ({ dir }: { dir: DirNode }): ReactNode => (
  <BulkCheckbox
    label={dir.key}
    fileCount={dir.fileCount}
    reviewedCount={dir.reviewedCount}
    touchedCount={dir.touchedCount}
    getPaths={() => filePathsInDir(dir)}
  />
);

/** Where a file row's menu opens: the pointer for a right-click, the row itself from the keyboard. */
type RowMenuAnchor = Element | { getBoundingClientRect: () => DOMRect };

interface RowMenuTarget {
  /** A file row's menu, or a folder row's (changed-since-noise spec §5). */
  kind: "file" | "dir";
  /** The file's path, or the folder's key. */
  path: string;
  anchor: RowMenuAnchor;
}

/** A zero-size anchor at a viewport point (a right-click's position). */
const pointAnchor = (x: number, y: number): RowMenuAnchor => ({
  getBoundingClientRect: () => new DOMRect(x, y, 0, 0),
});

/** What a row's menu acts on: its label, whether Reset has anything to clear, and the reset. */
interface RowMenuSubject {
  label: string;
  touched: boolean;
  reset: () => void;
}

/**
 * The rows' one shared menu — a file row's or a folder row's (right-click, or
 * Shift+F10 / the menu key on a focused row), mounted once for the list
 * rather than once per row.
 */
const RowMenu = ({
  target,
  subject,
  onClose,
}: {
  target: RowMenuTarget | null;
  subject: RowMenuSubject | undefined;
  onClose: () => void;
}): ReactNode => (
  <Menu.Root
    open={target !== null && subject !== undefined}
    modal={false}
    onOpenChange={(open) => {
      if (!open) onClose();
    }}
  >
    <Menu.Portal>
      <Menu.Positioner anchor={target?.anchor} side="bottom" align="start" sideOffset={2}>
        <Menu.Popup role="menu" aria-label={subject ? `Actions for ${subject.label}` : "Actions"}>
          <Menu.Item disabled={!subject?.touched} onClick={() => subject?.reset()}>
            Reset review here
          </Menu.Item>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>
);

export const FileToolsRow = (): ReactNode => {
  const treeView = useUi((state) => state.treeView);
  const groupByDirectory = useUi((state) => state.groupByDirectory);
  const fileSort = useUi((state) => state.fileSort);
  const fileSortDirection = useUi((state) => state.fileSortDirection);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const hideVerifiedOps = useUi((state) => state.hideVerifiedOps);
  const activeStep = useUi((state) => state.activeStep);
  const scope = useUi((state) => state.scope);
  const scopeOps = useScopeOps(scope).data;
  const hasVerifiedOps = (scopeOps?.verifiedOpsCount ?? 0) > 0;
  const segStyles = miniSegRecipe();

  /** Each sort option's own name plus, only while it's the active one, its current
   * direction word — the arrow glyph is decorative (aria-hidden) so this text alone
   * carries the accessible name ("Diff size, descending"). */
  const sortOptionLabel = (label: string, active: boolean): string =>
    active ? `${label}, ${directionWord[fileSortDirection]}` : label;

  const sortButton = (mode: "path" | "size", label: string, hint: string): ReactNode => {
    const active = fileSort === mode;
    return (
      <Tooltip content={hint}>
        <button
          type="button"
          className={segStyles.item}
          aria-pressed={active}
          aria-label={sortOptionLabel(label, active)}
          onClick={() => setFileSort(mode)}
        >
          {label}
          {active && (
            <span className={sortArrowClass} aria-hidden="true">
              {directionArrow[fileSortDirection]}
            </span>
          )}
        </button>
      </Tooltip>
    );
  };

  return (
    <div data-file-tools="" className={fileToolsClass} role="toolbar" aria-label="File tools">
      <div className={segStyles.root} role="group" aria-label="File list view">
        <Tooltip content="Flat file list">
          <button
            type="button"
            className={segStyles.item}
            aria-pressed={!treeView}
            onClick={() => setTreeView(false)}
          >
            Flat
          </button>
        </Tooltip>
        <Tooltip content="Collapsible directory tree">
          <button
            type="button"
            className={segStyles.item}
            aria-pressed={treeView}
            onClick={() => setTreeView(true)}
          >
            Tree
          </button>
        </Tooltip>
      </div>
      <div className={segStyles.root} role="group" aria-label="File sort order">
        {sortButton("path", "Path", "Sort by path — click again to flip direction")}
        {sortButton("size", "Diff size", "Sort by diff size — click again to flip direction")}
      </div>
      {!treeView && (
        <Tooltip
          content={groupByDirectory ? "Group by directory (on)" : "Group by directory (off)"}
        >
          <button
            type="button"
            className={toolBtnRecipe()}
            aria-pressed={groupByDirectory}
            aria-label="Group by directory"
            onClick={() => setGroupByDirectory(!groupByDirectory)}
          >
            Group
          </button>
        </Tooltip>
      )}
      <Tooltip content="Hide files already marked reviewed">
        <button
          type="button"
          className={toolBtnRecipe({ size: "md" })}
          aria-pressed={hideReviewed}
          onClick={toggleHideReviewed}
        >
          <svg
            viewBox="0 0 16 16"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2" y="2" width="12" height="12" rx="2.5" />
            {hideReviewed && <polyline points="4.8 8.3 7 10.5 11.2 5.6" strokeWidth="2" />}
          </svg>
          Hide reviewed
        </button>
      </Tooltip>
      {activeStep === null && hasVerifiedOps && (
        <Tooltip content="Hide changes explained by verified operations (residual only)">
          <button
            type="button"
            data-hide-verified-ops=""
            className={toolBtnRecipe({ size: "md" })}
            aria-pressed={hideVerifiedOps}
            onClick={toggleHideVerifiedOps}
          >
            <svg
              viewBox="0 0 16 16"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2" y="2" width="12" height="12" rx="2.5" />
              {hideVerifiedOps && <polyline points="4.8 8.3 7 10.5 11.2 5.6" strokeWidth="2" />}
            </svg>
            Hide Verified Ops
          </button>
        </Tooltip>
      )}
      <Tooltip content="View every file in this scope as one document">
        <button
          type="button"
          className={toolBtnRecipe({ size: "md" })}
          onClick={() => openFolderView("")}
        >
          <svg
            viewBox="0 0 16 16"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polygon points="8 2 14 5 8 8 2 5 8 2" />
            <polyline points="2 8 8 11 14 8" />
            <polyline points="2 11 8 14 14 11" />
          </svg>
          View all
        </button>
      </Tooltip>
    </div>
  );
};

interface FileListHighlights {
  readonly spansByPath: ReadonlyMap<string, readonly MatchSpan[]>;
  readonly spansByDir: ReadonlyMap<string, readonly MatchSpan[]>;
}

const EMPTY_HIGHLIGHTS: FileListHighlights = {
  spansByPath: new Map(),
  spansByDir: new Map(),
};

const buildFileHighlights = (
  files: readonly { readonly path: string }[],
  compiled: CompiledPathFilter,
): FileListHighlights => {
  if (!compiled.active) return EMPTY_HIGHLIGHTS;
  const spansByPath = new Map<string, readonly MatchSpan[]>();
  const rawByDir = new Map<string, MatchSpan[]>();

  for (const file of files) {
    const spans = compiled.spans(file.path);
    if (spans.length === 0) continue;
    spansByPath.set(file.path, spans);
    const firstStart = spans[0]!.start;
    for (
      let slash = file.path.indexOf("/");
      slash !== -1;
      slash = file.path.indexOf("/", slash + 1)
    ) {
      if (slash > 0 && firstStart < slash) {
        const dirKey = file.path.slice(0, slash);
        const bucket = rawByDir.get(dirKey);
        const sliced = sliceMatchSpans(spans, 0, slash);
        if (bucket) bucket.push(...sliced);
        else rawByDir.set(dirKey, sliced);
      }
    }
  }

  const spansByDir = new Map<string, readonly MatchSpan[]>();
  for (const [dirKey, spans] of rawByDir) {
    spansByDir.set(dirKey, mergeMatchSpans(spans));
  }
  return { spansByPath, spansByDir };
};

const renderMarkedSlice = (
  fullText: string,
  sliceStart: number,
  sliceEnd: number,
  spans: readonly MatchSpan[],
): ReactNode => {
  const text = fullText.slice(sliceStart, sliceEnd);
  const local = sliceMatchSpans(spans, sliceStart, sliceEnd);
  if (local.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const span of local) {
    if (span.start > cursor) parts.push(text.slice(cursor, span.start));
    parts.push(
      <mark key={span.start} data-filter-match="" className={filterMatchClass}>
        {text.slice(span.start, span.end)}
      </mark>,
    );
    cursor = span.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
};

const renderFileName = (
  file: { readonly path: string; readonly oldPath: string },
  isRenamed: boolean,
  showFullPath: boolean,
  fileSpans: readonly MatchSpan[],
): ReactNode => {
  const lastSlash = file.path.lastIndexOf("/");
  const nameStart = lastSlash + 1;
  if (isRenamed) {
    return showFullPath ? (
      <>
        <span data-file-old-path="" className={mutedPathClass}>
          {file.oldPath}
        </span>
        <span data-rename-arrow="" className={renameArrowClass}>
          {RENAME_ARROW}
        </span>
        <span>{renderMarkedSlice(file.path, 0, file.path.length, fileSpans)}</span>
      </>
    ) : (
      <>
        <span data-file-old-path="" className={mutedPathClass}>
          {file.oldPath.split("/").pop()}
        </span>
        <span data-rename-arrow="" className={renameArrowClass}>
          {RENAME_ARROW}
        </span>
        <span>{renderMarkedSlice(file.path, nameStart, file.path.length, fileSpans)}</span>
      </>
    );
  }
  return (
    <>
      {showFullPath && lastSlash > 0 ? (
        <span data-file-dir-prefix="" className={mutedPathClass}>
          {renderMarkedSlice(file.path, 0, nameStart, fileSpans)}
        </span>
      ) : null}
      {renderMarkedSlice(file.path, nameStart, file.path.length, fileSpans)}
    </>
  );
};

/** The files list on its own, so the sidebar can mount it as an independent
    scroller with the file tools row fixed above it. */
export const FileList = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const scope = useUi((state) => state.scope);
  const activeStep = useUi((state) => state.activeStep);
  const hideVerifiedOps = useUi((state) => state.hideVerifiedOps);
  const scopeOps = useScopeOps(scope).data;
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const treeView = useUi((state) => state.treeView);
  const groupByDirectory = useUi((state) => state.groupByDirectory);
  const fileSort = useUi((state) => state.fileSort);
  const fileSortDirection = useUi((state) => state.fileSortDirection);
  const collapsedDirs = useUi((state) => state.collapsedDirs);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const [rowMenu, setRowMenu] = useState<RowMenuTarget | null>(null);

  const compiledFilter = useMemo(() => compilePathFilter(filter), [filter]);
  const filterError = compiledFilter.error;

  const resolvedDrafts = useMemo(
    () => resolveDrafts(drafts, review ?? undefined, session ?? undefined, scope, draftMeta),
    [drafts, draftMeta, review, session, scope],
  );
  const draftsByPath = useMemo(() => groupResolvedDraftsByPath(resolvedDrafts), [resolvedDrafts]);
  const pinnedDraftPaths = useMemo(
    (): ReadonlySet<string> | undefined =>
      draftsByPath.size > 0 ? new Set(draftsByPath.keys()) : undefined,
    [draftsByPath],
  );

  const selectedStep = useMemo(
    () => (activeStep ? (scopeOps?.steps.find((s) => s.stepId === activeStep) ?? null) : null),
    [activeStep, scopeOps],
  );

  const allFilesInScope = useMemo((): FileView[] => {
    if (!session) return [];
    if (selectedStep !== null) {
      return selectedStep.files.map((f) => ({
        path: f.path,
        oldPath: f.oldPath ?? f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        reviewed: f.reviewed,
        blob: f.newBlob ?? "absent",
        generated: false,
      }));
    }
    const base = filesInScope(session, scope);
    if (!hideVerifiedOps || !scopeOps || scopeOps.verifiedOpsCount === 0) return base;
    const residualStep = scopeOps.steps.find((s) => s.kind === "residual");
    if (!residualStep) return [];
    const residualByPath = new Map(residualStep.files.map((f) => [f.path, f]));
    return base
      .filter((f) => residualByPath.has(f.path))
      .map((f) => {
        const resFile = residualByPath.get(f.path)!;
        return {
          ...f,
          additions: resFile.additions,
          deletions: resFile.deletions,
        };
      });
  }, [session, scope, selectedStep, hideVerifiedOps, scopeOps]);
  const matchingFiles = useMemo(
    () =>
      compiledFilter.active
        ? allFilesInScope.filter((file) => compiledFilter.test(file.path))
        : allFilesInScope,
    [allFilesInScope, compiledFilter],
  );

  const files = useMemo(
    () =>
      session
        ? visibleFiles(
            allFilesInScope,
            compiledFilter,
            hideReviewed,
            fileSort,
            fileSortDirection,
            pinnedDraftPaths,
          )
        : [],
    [
      session,
      allFilesInScope,
      compiledFilter,
      hideReviewed,
      fileSort,
      fileSortDirection,
      pinnedDraftPaths,
    ],
  );
  const rootSummary = useMemo(() => summarizeFiles(files), [files]);
  const highlights = useMemo(
    () => buildFileHighlights(files, compiledFilter),
    [files, compiledFilter],
  );
  const rows = withDirLabels(files, groupByDirectory);
  const tree = useMemo(
    () => buildTree(files, fileSort, fileSortDirection),
    [files, fileSort, fileSortDirection],
  );
  const treeRows = useMemo(
    () => visibleRows(tree, collapsedDirs, compiledFilter.active),
    [tree, collapsedDirs, compiledFilter.active],
  );
  const commentCount = (filePath: string): number =>
    review ? commentCountFor(review.threads, filePath) : 0;

  const scopeChip = session ? scopeChipLabel(session.commits, scope) : null;
  const commit = session?.commits.find((c) => c.oid === scope);
  const scopeDisplayName =
    scope === "head" ? "All changes" : (scopeChip ?? (commit ? `commit ${commit.short}` : scope));

  const fileRow = (file: (typeof files)[number], indent = 0): ReactNode => {
    const isReverted = file.survivesToHead === false;
    const isSelected = path === file.path;
    const isRenamed =
      file.status === "renamed" && Boolean(file.oldPath) && file.oldPath !== file.path;
    const tooltipContent = isReverted
      ? `${file.path} — Reverted or deleted in a later commit and will not be in the final PR`
      : isRenamed
        ? `${file.oldPath} → ${file.path}`
        : file.path;
    return (
      <Tooltip key={file.path} content={tooltipContent}>
        <li
          data-sb-row=""
          data-file-row=""
          data-reviewed={file.reviewed ? "true" : undefined}
          data-reverted={isReverted ? "true" : undefined}
          data-selected={isSelected ? "true" : undefined}
          className={fileRowRecipe({ selected: isSelected })}
          style={indent ? { paddingLeft: indent } : undefined}
          tabIndex={0}
          // Plain click replaces the active panel's file; ctrl/⌘-click (or
          // middle-click below) opens the file in a new split panel instead.
          onClick={(event) => {
            if (isSplitClick(event)) openInSplit(file.path);
            else selectFile(file.path);
          }}
          onAuxClick={(event) => {
            if (isMiddleClick(event)) openInSplit(file.path);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") selectFile(file.path);
            if (event.key === "F10" && event.shiftKey) {
              event.preventDefault();
              setRowMenu({ kind: "file", path: file.path, anchor: event.currentTarget });
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            // The menu key reports no pointer position: anchor to the row.
            const fromKeyboard = event.clientX === 0 && event.clientY === 0;
            setRowMenu({
              kind: "file",
              path: file.path,
              anchor: fromKeyboard
                ? event.currentTarget
                : pointAnchor(event.clientX, event.clientY),
            });
          }}
        >
          <span data-sb-lead="" className={sbLeadClass}>
            {!countsForReview(file) ? (
              <NothingToReview />
            ) : (
              <Tooltip
                content={
                  isReverted
                    ? "This file was reverted/deleted in a later commit and will not be in the final PR"
                    : undefined
                }
              >
                <input
                  type="checkbox"
                  data-file-check=""
                  checked={file.reviewed}
                  ref={(el) => {
                    if (el) {
                      // A file with a changed-since-review entry is never
                      // checked while the entry stands, even fully covered (spec §5.7).
                      el.indeterminate =
                        !file.reviewed &&
                        ((file.coverage?.outstanding ?? 0) > 0 ||
                          Boolean(
                            file.coverage &&
                            file.coverage.covered > 0 &&
                            file.coverage.covered < file.coverage.total,
                          ));
                    }
                  }}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => {
                    if (activeStep !== null) {
                      void toggleOpStepReviewed(scope, activeStep, event.target.checked, [
                        file.path,
                      ]);
                      return;
                    }
                    void setReviewed(file.path, event.target.checked, { advance: true });
                  }}
                />
              </Tooltip>
            )}
          </span>
          <span data-sb-name="" className={sbNameClass}>
            <span
              data-sb-status=""
              data-status={file.status}
              className={statusDotRecipe({ status: file.status })}
            >
              {statusLetter[file.status] ?? "M"}
            </span>
            <span data-file-name="" className={fileNameClass}>
              {renderFileName(
                file,
                isRenamed,
                !treeView && !groupByDirectory,
                highlights.spansByPath.get(file.path) ?? EMPTY_MATCH_SPANS,
              )}
              {isReverted && (
                <span
                  data-reverted-badge=""
                  className={revertedBadgeClass}
                  title="Reverted or deleted in a later commit and will not be in the final PR"
                >
                  (reverted later)
                </span>
              )}
            </span>
            <SinceMarker path={file.path} outstanding={file.coverage?.outstanding ?? 0} />
            <DraftMarker drafts={draftsByPath.get(file.path)} />
            {commentCount(file.path) > 0 && (
              <Tooltip content={`${commentCount(file.path)} comment(s)`}>
                <span data-sb-cc="" className={commentCountClass}>
                  {COMMENT_COUNT_ICON}
                  {commentCount(file.path)}
                </span>
              </Tooltip>
            )}
          </span>
          <ChurnWidget
            additions={file.additions}
            deletions={file.deletions}
            generated={file.generated}
          />
        </li>
      </Tooltip>
    );
  };

  const treeRow = (row: TreeRow): ReactNode => {
    if (row.node.kind === "file") {
      const node: FileNode = row.node;
      return fileRow(node.file, 8 + row.depth * 14);
    }
    const dir = row.node;
    const collapsed = collapsedDirs.has(dir.key) && !compiledFilter.active;
    let collapsedDirDrafts: ResolvedDraft[] | undefined;
    if (collapsed && draftsByPath.size > 0) {
      const prefix = `${dir.key}/`;
      for (const [draftPath, items] of draftsByPath) {
        if (draftPath.startsWith(prefix)) {
          collapsedDirDrafts ??= [];
          collapsedDirDrafts.push(...items);
        }
      }
    }
    return (
      <li
        key={`dir:${dir.key}`}
        data-dir-node=""
        className={dirNodeClass}
        style={{ paddingLeft: 8 + row.depth * 14 }}
        onKeyDown={(event) => {
          if (event.key === "F10" && event.shiftKey) {
            event.preventDefault();
            setRowMenu({ kind: "dir", path: dir.key, anchor: event.currentTarget });
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          // The menu key reports no pointer position: anchor to the row.
          const fromKeyboard = event.clientX === 0 && event.clientY === 0;
          setRowMenu({
            kind: "dir",
            path: dir.key,
            anchor: fromKeyboard ? event.currentTarget : pointAnchor(event.clientX, event.clientY),
          });
        }}
      >
        <DirCheckbox dir={dir} />
        {/* Two separate buttons (never nested — overlapping-interactive
            markup is invalid): the CHEVRON collapses/expands the subtree in
            this list; the NAME opens the folder view — every file under the
            folder as one scrollable document. */}
        <button
          type="button"
          data-dir-toggle=""
          className={dirToggleClass}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${dir.key}`}
          onClick={() => toggleDir(dir.key)}
        >
          <span data-dir-chevron="" className={dirChevronClass}>
            {collapsed ? DIR_EXPAND_ICON : DIR_COLLAPSE_ICON}
          </span>
        </button>
        <Tooltip content={dir.key}>
          <button
            type="button"
            data-dir-open=""
            className={dirOpenClass}
            onClick={() => openFolderView(dir.key)}
          >
            <span data-dir-name="" className={dirNameClass}>
              {renderMarkedSlice(
                dir.key,
                dir.key.length - dir.label.length,
                dir.key.length,
                highlights.spansByDir.get(dir.key) ?? EMPTY_MATCH_SPANS,
              )}
            </span>
          </button>
        </Tooltip>
        {collapsedDirDrafts && <DraftMarker drafts={collapsedDirDrafts} dirLabel={dir.key} />}
        <ChurnWidget
          additions={dir.churn.handwritten.additions + dir.churn.generated.additions}
          deletions={dir.churn.handwritten.deletions + dir.churn.generated.deletions}
          breakdown={dir.churn}
        />
        <span data-dir-count="" className={dirCountClass}>
          {dir.reviewedCount}/{dir.fileCount}
        </span>
      </li>
    );
  };

  const empty = treeView ? treeRows.length === 0 : rows.length === 0;
  // A fetched scope (a commit range, or "since my last review") shows no
  // files until `useRangeScope` (App.tsx) resolves its `/range` fetch —
  // `filesInScope` returns `[]` for it either way, so without this check an
  // in-flight fetch and a genuinely empty range both rendered the same "no
  // files match" text, telling a user mid-fetch that their range was empty
  // when it simply hadn't loaded yet.
  const scopeLoading = session
    ? isFetchedScope(scope) && rangeViewOf(session, scope) === undefined
    : false;

  const rowMenuSubject = ((): RowMenuSubject | undefined => {
    if (!rowMenu) return undefined;
    if (rowMenu.kind === "file") {
      const file = allFilesInScope.find((each) => each.path === rowMenu.path);
      return file
        ? {
            label: file.path,
            touched: isTouched(file),
            reset: () => void resetFileReview(file.path),
          }
        : undefined;
    }
    // Every file of the folder in this view and filter, reviewed ones too
    // even while Hide reviewed leaves them out of the tree: they are what a
    // reset is for (changed-since-noise spec §5).
    const under = allFilesInScope.filter(
      (file) => underDir(file.path, rowMenu.path) && compiledFilter.test(file.path),
    );
    return {
      label: rowMenu.path || "/",
      touched: under.some(isTouched),
      reset: () =>
        void bulkSetReviewed(
          under.filter(countsForReview).map((file) => file.path),
          false,
        ).catch(() => undefined),
    };
  })();

  return (
    <ul data-file-tree="" className={fileListClass}>
      <RowMenu target={rowMenu} subject={rowMenuSubject} onClose={() => setRowMenu(null)} />
      <li data-sb-group="" className={sbGroupClass}>
        Files <span className={sbGroupMetaClass}>· {scopeDisplayName}</span>
      </li>
      {!empty && (
        <li
          data-dir-node=""
          data-root-dir-node=""
          className={dirNodeClass}
          style={{ paddingLeft: 8 }}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "F10" && event.shiftKey) {
              event.preventDefault();
              setRowMenu({ kind: "dir", path: "", anchor: event.currentTarget });
            }
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            const fromKeyboard = event.clientX === 0 && event.clientY === 0;
            setRowMenu({
              kind: "dir",
              path: "",
              anchor: fromKeyboard
                ? event.currentTarget
                : pointAnchor(event.clientX, event.clientY),
            });
          }}
        >
          <BulkCheckbox
            label="/"
            fileCount={rootSummary.fileCount}
            reviewedCount={rootSummary.reviewedCount}
            touchedCount={rootSummary.touchedCount}
            getPaths={() => rootSummary.paths}
          />
          <Tooltip content="/">
            <button
              type="button"
              data-dir-open=""
              className={dirOpenClass}
              onClick={() => openFolderView("")}
            >
              <span data-dir-name="" className={dirNameClass}>
                /
              </span>
            </button>
          </Tooltip>
          <ChurnWidget
            additions={
              rootSummary.churn.handwritten.additions + rootSummary.churn.generated.additions
            }
            deletions={
              rootSummary.churn.handwritten.deletions + rootSummary.churn.generated.deletions
            }
            breakdown={rootSummary.churn}
          />
          <span data-dir-count="" className={dirCountClass}>
            {rootSummary.reviewedCount}/{rootSummary.fileCount}
          </span>
        </li>
      )}
      {matchingFiles.length === 0 && scopeLoading && (
        <li data-dir-label="" className={sbDirLabelClass}>
          <LoadingLine text="Loading…" size="sm" inline />
        </li>
      )}
      {matchingFiles.length === 0 && !scopeLoading && (
        <li
          data-dir-label=""
          className={sbDirLabelClass}
          title={filterError ? `Invalid regex: ${filterError}` : undefined}
        >
          {filterError ? "invalid regex" : "no files match"}
        </li>
      )}
      {matchingFiles.length > 0 && empty && (
        <li data-dir-label="" className={sbDirLabelClass}>
          {compiledFilter.active ? "all matching files reviewed" : "all files reviewed"}
        </li>
      )}
      {treeView
        ? treeRows.map((row) => treeRow(row))
        : rows.map((row) =>
            row.kind === "dir" ? (
              // One section per directory now (see `withDirLabels`) — the dir path is
              // a stable, unique key. `(root)` disambiguates root-level files from the
              // pinned `/` whole-repo row at the top of the list.
              <Tooltip key={`dir:${row.dir}`} content={row.dir || "(root)"}>
                <li data-dir-label="" className={sbDirLabelClass}>
                  {row.dir
                    ? renderMarkedSlice(
                        row.dir,
                        0,
                        row.dir.length,
                        highlights.spansByDir.get(row.dir) ?? EMPTY_MATCH_SPANS,
                      )
                    : "(root)"}
                </li>
              </Tooltip>
            ) : (
              fileRow(row.file)
            ),
          )}
    </ul>
  );
};

/** Files list plus tools row (legacy composition; the sidebar mounts the
    pieces separately so each list scrolls on its own). */
export const FilePane = (): ReactNode => (
  <div data-file-pane="" className={filePaneClass}>
    <FileToolsRow />
    <FileList />
  </div>
);
