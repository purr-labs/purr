import { useMemo, type ReactNode } from "react";

import {
  bulkSetReviewed,
  openFolderView,
  openInSplit,
  selectFile,
  setReviewed,
} from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { bulkReviewedKey, reviewedKey, useInflight, useInflightKeys } from "../lib/inflight.ts";
import {
  filesInScope,
  statusLetter,
  visibleFiles,
  withDirLabels,
  type SortDirection,
} from "../lib/files.ts";
import { isFetchedScope, rangeViewOf } from "../lib/scope.ts";
import { commentCountFor } from "../lib/threads.ts";
import {
  buildTree,
  filePathsInDir,
  visibleRows,
  type DirNode,
  type FileNode,
  type TreeRow,
} from "../lib/tree.ts";
import { useReview, useSession } from "../queries.ts";
import { setFileSort, setTreeView, toggleDir, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** A sort option's spoken direction, appended to its accessible name only while it's the
 * active option (e.g. "Diff size, descending") — an inactive option has no direction yet,
 * so its name stays plain. */
const directionWord: Record<SortDirection, string> = { asc: "ascending", desc: "descending" };
const directionArrow: Record<SortDirection, string> = { asc: "↑", desc: "↓" };

/**
 * A folder's "mark viewed" checkbox: checked when every file the folder's
 * badge counts is reviewed, unchecked when none are, and indeterminate (a
 * DOM-only property, not a JSX attribute — set imperatively via ref) in
 * between. Toggling marks or unmarks that same set — the files aggregated
 * into `dir.fileCount`/`reviewedCount` (post filter/hide-reviewed, per tree
 * mode's shared file list), so the checkbox and the count badge always agree
 * about what "this folder" covers.
 */
const DirCheckbox = ({ dir }: { dir: DirNode }): ReactNode => {
  const allReviewed = dir.fileCount > 0 && dir.reviewedCount === dir.fileCount;
  const someReviewed = dir.reviewedCount > 0 && dir.reviewedCount < dir.fileCount;
  // A folder mark is a bulk write: one request per path server-side, so it stays
  // slow even after the per-file path got fast. Every bulk surface in the PR
  // shares the key, so they disable together while one runs.
  const pr = useUi((state) => state.pr);
  const busy = useInflight(pr ? bulkReviewedKey(pr) : null);
  return (
    <input
      type="checkbox"
      className="dir-check"
      checked={allReviewed}
      disabled={busy}
      ref={(el) => {
        if (el) el.indeterminate = someReviewed;
      }}
      aria-label={`Mark ${dir.key} as ${allReviewed ? "unviewed" : "viewed"}`}
      onClick={(event) => event.stopPropagation()}
      onChange={() => void bulkSetReviewed(filePathsInDir(dir), !allReviewed)}
    />
  );
};

export const FilePane = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const treeView = useUi((state) => state.treeView);
  const fileSort = useUi((state) => state.fileSort);
  const fileSortDirection = useUi((state) => state.fileSortDirection);
  const collapsedDirs = useUi((state) => state.collapsedDirs);
  const activeRef = useUi((state) => state.pr);
  // One snapshot of the whole registry, not a hook per row: `fileRow` runs
  // inside a `.map`, where a per-row hook would make the hook count vary.
  const inflight = useInflightKeys();

  const files = session
    ? visibleFiles(filesInScope(session, scope), filter, hideReviewed, fileSort, fileSortDirection)
    : [];
  const rows = withDirLabels(files);
  const tree = useMemo(
    () => buildTree(files, fileSort, fileSortDirection),
    [files, fileSort, fileSortDirection],
  );
  const treeRows = useMemo(
    () => visibleRows(tree, collapsedDirs, filter !== ""),
    [tree, collapsedDirs, filter],
  );
  const commentCount = (filePath: string): number =>
    review ? commentCountFor(review.threads, filePath) : 0;

  const fileRow = (file: (typeof files)[number], indent = 0): ReactNode => (
    <Tooltip key={file.path} content={file.path}>
      <li
        className={`file ${file.reviewed ? "reviewed" : ""} ${file.survivesToHead === false ? "reverted" : ""} ${path === file.path ? "active" : ""}`}
        style={indent ? { paddingLeft: indent } : undefined}
        // Plain click replaces the active panel's file; ctrl/⌘-click (or
        // middle-click below) opens the file in a new split panel instead.
        onClick={(event) => {
          if (isSplitClick(event)) openInSplit(file.path);
          else selectFile(file.path);
        }}
        onAuxClick={(event) => {
          if (isMiddleClick(event)) openInSplit(file.path);
        }}
      >
        <Tooltip
          content={
            file.survivesToHead === false
              ? "This file was reverted/deleted in a later commit and will not be in the final PR"
              : undefined
          }
        >
          <input
            type="checkbox"
            className="file-check"
            checked={file.reviewed}
            disabled={activeRef !== null && inflight.has(reviewedKey(activeRef, file.path))}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) =>
              void setReviewed(file.path, event.target.checked, { advance: true })
            }
          />
        </Tooltip>
        <span className={`status-dot status-${file.status}`}>
          {statusLetter[file.status] ?? "M"}
        </span>
        <span className="file-name">{file.path.split("/").pop()}</span>
        <ChurnWidget
          additions={file.additions}
          deletions={file.deletions}
          generated={file.generated}
        />
        {commentCount(file.path) > 0 && (
          <Tooltip content={`${commentCount(file.path)} comment(s)`}>
            <span className="churn">💬{commentCount(file.path)}</span>
          </Tooltip>
        )}
      </li>
    </Tooltip>
  );

  const treeRow = (row: TreeRow): ReactNode => {
    if (row.node.kind === "file") {
      const node: FileNode = row.node;
      return fileRow(node.file, 8 + row.depth * 14);
    }
    const dir = row.node;
    const collapsed = collapsedDirs.has(dir.key) && filter === "";
    return (
      <li key={`dir:${dir.key}`} className="dir-node" style={{ paddingLeft: 8 + row.depth * 14 }}>
        <DirCheckbox dir={dir} />
        {/* Two separate buttons (never nested — overlapping-interactive
            markup is invalid): the CHEVRON collapses/expands the subtree in
            this list; the NAME opens the folder view — every file under the
            folder as one scrollable document. */}
        <button
          type="button"
          className="dir-toggle"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${dir.key}`}
          onClick={() => toggleDir(dir.key)}
        >
          <span className="dir-chevron">{collapsed ? "▸" : "▾"}</span>
        </button>
        <Tooltip content={dir.key}>
          <button type="button" className="dir-open" onClick={() => openFolderView(dir.key)}>
            <span className="dir-name">{dir.label}</span>
          </button>
        </Tooltip>
        <ChurnWidget
          additions={dir.churn.handwritten.additions + dir.churn.generated.additions}
          deletions={dir.churn.handwritten.deletions + dir.churn.generated.deletions}
          breakdown={dir.churn}
        />
        <span className="dir-count">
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
          className="tree-toggle-btn btn-toggle"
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
    <div className="file-pane">
      <div className="file-filter">
        <div className="file-filter-row file-filter-search">
          <input
            id="file-filter"
            type="search"
            placeholder="Filter files (s/c/a)"
            value={filter}
            onChange={(event) => useUi.setState({ filter: event.target.value })}
          />
        </div>
        <div className="file-filter-row file-filter-controls">
          <div className="tree-toggle" role="group" aria-label="File list view">
            <Tooltip content="Flat file list">
              <button
                type="button"
                className="tree-toggle-btn btn-toggle"
                aria-pressed={!treeView}
                onClick={() => setTreeView(false)}
              >
                Flat
              </button>
            </Tooltip>
            <Tooltip content="Collapsible directory tree">
              <button
                type="button"
                className="tree-toggle-btn btn-toggle"
                aria-pressed={treeView}
                onClick={() => setTreeView(true)}
              >
                Tree
              </button>
            </Tooltip>
          </div>
          <div className="tree-toggle" role="group" aria-label="File sort order">
            {sortButton("path", "Path", "Sort by path — click again to flip direction")}
            {sortButton("size", "Diff size", "Sort by diff size — click again to flip direction")}
          </div>
          <Tooltip content="Hide files already marked reviewed">
            <button
              type="button"
              className="btn btn-toggle toggle-hide"
              aria-pressed={hideReviewed}
              onClick={() => useUi.setState((state) => ({ hideReviewed: !state.hideReviewed }))}
            >
              Hide reviewed
            </button>
          </Tooltip>
          <Tooltip content="View every file in this scope as one document">
            <button type="button" className="btn view-all" onClick={() => openFolderView("")}>
              View all
            </button>
          </Tooltip>
        </div>
      </div>
      <ul className="file-list">
        {empty && scopeLoading && (
          <li className="dir-label">
            <LoadingLine text="Loading…" size="sm" className="loading-line-inline" />
          </li>
        )}
        {empty && !scopeLoading && <li className="dir-label">no files match</li>}
        {treeView
          ? treeRows.map((row) => treeRow(row))
          : rows.map((row) =>
              row.kind === "dir" ? (
                // One section per directory now (see `withDirLabels`) — the dir path is
                // a stable, unique key.
                <Tooltip key={`dir:${row.dir}`} content={row.dir || "/"}>
                  <li className="dir-label">{row.dir || "/"}</li>
                </Tooltip>
              ) : (
                fileRow(row.file)
              ),
            )}
      </ul>
    </div>
  );
};
