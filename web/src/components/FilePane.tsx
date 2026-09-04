import { useMemo, type ReactNode } from "react";

import { openFolderView, openInSplit, selectFile, setReviewed } from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { filesInScope, statusLetter, visibleFiles, withDirLabels } from "../lib/files.ts";
import { commentCountFor } from "../lib/threads.ts";
import { buildTree, visibleRows, type FileNode, type TreeRow } from "../lib/tree.ts";
import { useReview, useSession } from "../queries.ts";
import { setFileSort, setTreeView, toggleDir, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";

export const FilePane = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const treeView = useUi((state) => state.treeView);
  const fileSort = useUi((state) => state.fileSort);
  const collapsedDirs = useUi((state) => state.collapsedDirs);

  const files = session
    ? visibleFiles(filesInScope(session, scope), filter, hideReviewed, fileSort)
    : [];
  const rows = withDirLabels(files);
  const tree = useMemo(() => buildTree(files, fileSort), [files, fileSort]);
  const treeRows = useMemo(
    () => visibleRows(tree, collapsedDirs, filter !== ""),
    [tree, collapsedDirs, filter],
  );
  const commentCount = (filePath: string): number =>
    review ? commentCountFor(review.threads, filePath) : 0;

  const fileRow = (file: (typeof files)[number], indent = 0): ReactNode => (
    <li
      key={file.path}
      className={`file ${file.reviewed ? "reviewed" : ""} ${path === file.path ? "active" : ""}`}
      style={indent ? { paddingLeft: indent } : undefined}
      title={file.path}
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
      <input
        type="checkbox"
        className="file-check"
        checked={file.reviewed}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => void setReviewed(file.path, event.target.checked, { advance: true })}
      />
      <span className={`status-dot status-${file.status}`}>{statusLetter[file.status] ?? "M"}</span>
      <span className="file-name">{file.path.split("/").pop()}</span>
      <ChurnWidget
        additions={file.additions}
        deletions={file.deletions}
        generated={file.generated}
      />
      {commentCount(file.path) > 0 && (
        <span className="churn" title={`${commentCount(file.path)} comment(s)`}>
          💬{commentCount(file.path)}
        </span>
      )}
    </li>
  );

  const treeRow = (row: TreeRow): ReactNode => {
    if (row.node.kind === "file") {
      const node: FileNode = row.node;
      return fileRow(node.file, 8 + row.depth * 14);
    }
    const dir = row.node;
    const collapsed = collapsedDirs.has(dir.key) && filter === "";
    return (
      <li key={`dir:${dir.key}`} className="dir-node">
        {/* Two separate buttons (never nested — overlapping-interactive
            markup is invalid): the CHEVRON collapses/expands the subtree in
            this list; the NAME opens the folder view — every file under the
            folder as one scrollable document. */}
        <button
          type="button"
          className="dir-toggle"
          style={{ paddingLeft: 8 + row.depth * 14 }}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${dir.key}`}
          onClick={() => toggleDir(dir.key)}
        >
          <span className="dir-chevron">{collapsed ? "▸" : "▾"}</span>
        </button>
        <button
          type="button"
          className="dir-open"
          title={dir.key}
          onClick={() => openFolderView(dir.key)}
        >
          <span className="dir-name">{dir.label}</span>
        </button>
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

  return (
    <div className="file-pane">
      <div className="file-filter">
        <div className="file-filter-row">
          <input
            id="file-filter"
            type="search"
            placeholder="Filter files (s/c/a)"
            value={filter}
            onChange={(event) => useUi.setState({ filter: event.target.value })}
          />
          <div className="tree-toggle" role="group" aria-label="File list view">
            <button
              type="button"
              className={`tree-toggle-btn${!treeView ? " active" : ""}`}
              aria-pressed={!treeView}
              title="Flat file list"
              onClick={() => setTreeView(false)}
            >
              Flat
            </button>
            <button
              type="button"
              className={`tree-toggle-btn${treeView ? " active" : ""}`}
              aria-pressed={treeView}
              title="Collapsible directory tree"
              onClick={() => setTreeView(true)}
            >
              Tree
            </button>
          </div>
          <div className="tree-toggle" role="group" aria-label="File sort order">
            <button
              type="button"
              className={`tree-toggle-btn${fileSort === "path" ? " active" : ""}`}
              aria-pressed={fileSort === "path"}
              title="Sort by path"
              onClick={() => setFileSort("path")}
            >
              Path
            </button>
            <button
              type="button"
              className={`tree-toggle-btn${fileSort === "size" ? " active" : ""}`}
              aria-pressed={fileSort === "size"}
              title="Sort by diff size, largest first"
              onClick={() => setFileSort("size")}
            >
              Diff size
            </button>
          </div>
          <button
            type="button"
            className="btn view-all"
            title="View every file in this scope as one document"
            onClick={() => openFolderView("")}
          >
            View all
          </button>
        </div>
        <label className="toggle-hide">
          <input
            type="checkbox"
            checked={hideReviewed}
            onChange={(event) => useUi.setState({ hideReviewed: event.target.checked })}
          />
          Hide reviewed
        </label>
      </div>
      <ul className="file-list">
        {empty && scope !== "overview" && <li className="dir-label">no files match</li>}
        {treeView
          ? treeRows.map((row) => treeRow(row))
          : rows.map((row, index) =>
              row.kind === "dir" ? (
                // Index keys: the same directory can label several runs of files.
                <li key={`dir:${index}`} className="dir-label" title={row.dir}>
                  {row.dir || "/"}
                </li>
              ) : (
                fileRow(row.file)
              ),
            )}
      </ul>
    </div>
  );
};
