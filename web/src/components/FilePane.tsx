import { useMemo, type ReactNode } from "react";

import { openInSplit, selectFile, setReviewed } from "../actions.ts";
import { filesInScope, statusLetter, visibleFiles, withDirLabels } from "../lib/files.ts";
import { buildTree, visibleRows, type FileNode, type TreeRow } from "../lib/tree.ts";
import { useComments, useSession } from "../queries.ts";
import { setTreeView, toggleDir, useUi } from "../store.ts";

export const FilePane = (): ReactNode => {
  const session = useSession().data;
  const comments = useComments().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const treeView = useUi((state) => state.treeView);
  const collapsedDirs = useUi((state) => state.collapsedDirs);

  const files = session ? visibleFiles(filesInScope(session, scope), filter, hideReviewed) : [];
  const rows = withDirLabels(files);
  const tree = useMemo(() => buildTree(files), [files]);
  const treeRows = useMemo(
    () => visibleRows(tree, collapsedDirs, filter !== ""),
    [tree, collapsedDirs, filter],
  );
  const commentCount = (filePath: string): number =>
    (comments?.review.filter((comment) => comment.path === filePath).length ?? 0) +
    (session?.drafts.filter((draft) => draft.path === filePath).length ?? 0);

  const fileRow = (file: (typeof files)[number], indent = 0): ReactNode => (
    <li
      key={file.path}
      className={`file ${file.reviewed ? "reviewed" : ""} ${path === file.path ? "active" : ""}`}
      style={indent ? { paddingLeft: indent } : undefined}
      title={file.path}
      // Plain click replaces the active panel's file; ctrl/⌘-click (or
      // middle-click below) opens the file in a new split panel instead.
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey) openInSplit(file.path);
        else selectFile(file.path);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) openInSplit(file.path);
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
        <button
          type="button"
          className="dir-toggle"
          style={{ paddingLeft: 8 + row.depth * 14 }}
          aria-expanded={!collapsed}
          title={dir.key}
          onClick={() => toggleDir(dir.key)}
        >
          <span className="dir-chevron">{collapsed ? "▸" : "▾"}</span>
          <span className="dir-name">{dir.label}</span>
          <span className="dir-count">
            {dir.reviewedCount}/{dir.fileCount}
          </span>
        </button>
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
            placeholder="Filter files (/)"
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
