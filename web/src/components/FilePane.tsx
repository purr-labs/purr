import { useMemo, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  MessageSquare,
} from "lucide-react";

import {
  bulkSetReviewed,
  openFolderView,
  openInSplit,
  resetFileReview,
  selectFile,
  setReviewed,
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
import { useReview, useSession } from "../queries.ts";
import { setFileSort, setGroupByDirectory, setTreeView, toggleDir, useUi } from "../store.ts";
import { Menu } from "../ui/Menu/Menu.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { NothingToReview } from "./NothingToReview.tsx";
import { DraftMarker } from "./DraftMarker.tsx";
import { SinceMarker } from "./SinceMarker.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** A sort option's spoken direction, appended to its accessible name only while it's the
 * active option (e.g. "Diff size, descending") — an inactive option has no direction yet,
 * so its name stays plain. */
const directionWord: Record<SortDirection, string> = { asc: "ascending", desc: "descending" };
const directionArrow: Record<SortDirection, ReactNode> = {
  asc: <ArrowUp size={12} className="inline-icon" aria-hidden="true" />,
  desc: <ArrowDown size={12} className="inline-icon" aria-hidden="true" />,
};

// Built once: every file row and directory row in the sidebar renders these.
const RENAME_ARROW = <ArrowRight size={11} className="inline-icon" aria-hidden="true" />;
const COMMENT_COUNT_ICON = <MessageSquare size={10} aria-hidden="true" />;
const DIR_EXPAND_ICON = <ChevronRight size={12} className="inline-icon" aria-hidden="true" />;
const DIR_COLLAPSE_ICON = <ChevronDown size={12} className="inline-icon" aria-hidden="true" />;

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
      className="dir-check sb-dir-check"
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
          className={`tree-toggle-btn btn-toggle sb-seg-btn${active ? " on active" : ""}`}
          aria-pressed={active}
          aria-label={sortOptionLabel(label, active)}
          onClick={() => setFileSort(mode)}
        >
          {label}
          {active && (
            <span className="sort-arrow" aria-hidden="true">
              {directionArrow[fileSortDirection]}
            </span>
          )}
        </button>
      </Tooltip>
    );
  };

  return (
    <div
      className="filetools sb-filetools file-filter-controls"
      role="toolbar"
      aria-label="File tools"
    >
      <div className="seg mini tree-toggle sb-seg" role="group" aria-label="File list view">
        <Tooltip content="Flat file list">
          <button
            type="button"
            className={`tree-toggle-btn btn-toggle sb-seg-btn${!treeView ? " on active" : ""}`}
            aria-pressed={!treeView}
            onClick={() => setTreeView(false)}
          >
            Flat
          </button>
        </Tooltip>
        <Tooltip content="Collapsible directory tree">
          <button
            type="button"
            className={`tree-toggle-btn btn-toggle sb-seg-btn${treeView ? " on active" : ""}`}
            aria-pressed={treeView}
            onClick={() => setTreeView(true)}
          >
            Tree
          </button>
        </Tooltip>
      </div>
      <div className="seg mini tree-toggle sb-seg" role="group" aria-label="File sort order">
        {sortButton("path", "Path", "Sort by path — click again to flip direction")}
        {sortButton("size", "Diff size", "Sort by diff size — click again to flip direction")}
      </div>
      {!treeView && (
        <Tooltip
          content={groupByDirectory ? "Group by directory (on)" : "Group by directory (off)"}
        >
          <button
            type="button"
            className={`push quiet btn btn-toggle sb-tool-btn${groupByDirectory ? " on active" : ""}`}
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
          className={`push quiet btn btn-toggle toggle-hide sb-tool-btn${hideReviewed ? " on" : ""}`}
          aria-pressed={hideReviewed}
          onClick={() => useUi.setState((state) => ({ hideReviewed: !state.hideReviewed }))}
        >
          <svg
            className="i sm"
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
      <Tooltip content="View every file in this scope as one document">
        <button
          type="button"
          className="push quiet btn view-all sb-tool-btn"
          onClick={() => openFolderView("")}
        >
          <svg
            className="i sm"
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
      <mark key={span.start} className="filter-match">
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
        <span className="file-old-path muted">{file.oldPath}</span>
        <span className="rename-arrow muted">{RENAME_ARROW}</span>
        <span>{renderMarkedSlice(file.path, 0, file.path.length, fileSpans)}</span>
      </>
    ) : (
      <>
        <span className="file-old-path muted">{file.oldPath.split("/").pop()}</span>
        <span className="rename-arrow muted">{RENAME_ARROW}</span>
        <span>{renderMarkedSlice(file.path, nameStart, file.path.length, fileSpans)}</span>
      </>
    );
  }
  return (
    <>
      {showFullPath && lastSlash > 0 ? (
        <span className="file-dir-prefix muted">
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

  const allFilesInScope = useMemo(
    () => (session ? filesInScope(session, scope) : []),
    [session, scope],
  );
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
          className={`sb-row sb-file row file ${file.reviewed ? "reviewed" : ""} ${
            isReverted ? "reverted" : ""
          } ${path === file.path ? "sb-sel sel active" : ""}`}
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
          <span className="sb-lead lead">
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
                  className="file-check sb-check check"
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
                  onChange={(event) =>
                    void setReviewed(file.path, event.target.checked, { advance: true })
                  }
                />
              </Tooltip>
            )}
          </span>
          <span className="sb-name name">
            <span className={`status status-dot status-${file.status} ${file.status}`}>
              {statusLetter[file.status] ?? "M"}
            </span>
            <span className="file-name">
              {renderFileName(
                file,
                isRenamed,
                !treeView && !groupByDirectory,
                highlights.spansByPath.get(file.path) ?? EMPTY_MATCH_SPANS,
              )}
              {isReverted && (
                <span
                  className="reverted-badge"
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
                <span className="cc churn">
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
        className="dir-node sb-dir-node"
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
          className="dir-toggle sb-dir-toggle"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${dir.key}`}
          onClick={() => toggleDir(dir.key)}
        >
          <span className="dir-chevron sb-dir-chevron">
            {collapsed ? DIR_EXPAND_ICON : DIR_COLLAPSE_ICON}
          </span>
        </button>
        <Tooltip content={dir.key}>
          <button
            type="button"
            className="dir-open sb-dir-open"
            onClick={() => openFolderView(dir.key)}
          >
            <span className="dir-name sb-dir-name">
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
        <span className="dir-count sb-dir-count">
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
    <ul className="file-list srclist sb-srclist">
      <RowMenu target={rowMenu} subject={rowMenuSubject} onClose={() => setRowMenu(null)} />
      <li className="group sb-group">
        Files{" "}
        <span className="muted sb-group-meta" style={{ fontWeight: 400 }}>
          · {scopeDisplayName}
        </span>
      </li>
      {!empty && (
        <li
          className="dir-node sb-dir-node root-dir-node"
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
              className="dir-open sb-dir-open"
              onClick={() => openFolderView("")}
            >
              <span className="dir-name sb-dir-name">/</span>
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
          <span className="dir-count sb-dir-count">
            {rootSummary.reviewedCount}/{rootSummary.fileCount}
          </span>
        </li>
      )}
      {matchingFiles.length === 0 && scopeLoading && (
        <li className="dir-label sb-dirlabel dirlabel">
          <LoadingLine text="Loading…" size="sm" className="loading-line-inline" />
        </li>
      )}
      {matchingFiles.length === 0 && !scopeLoading && (
        <li
          className="dir-label sb-dirlabel dirlabel"
          title={filterError ? `Invalid regex: ${filterError}` : undefined}
        >
          {filterError ? "invalid regex" : "no files match"}
        </li>
      )}
      {matchingFiles.length > 0 && empty && (
        <li className="dir-label sb-dirlabel dirlabel">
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
                <li className="dir-label sb-dirlabel dirlabel">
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
  <div className="file-pane sb-file-pane">
    <FileToolsRow />
    <FileList />
  </div>
);
