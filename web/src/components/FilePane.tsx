import type { ReactNode } from "react";

import { selectFile, setReviewed } from "../actions.ts";
import { filesInScope, statusLetter, visibleFiles, withDirLabels } from "../lib/files.ts";
import { useComments, useSession } from "../queries.ts";
import { useUi } from "../store.ts";

export const FilePane = (): ReactNode => {
  const session = useSession().data;
  const comments = useComments().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);

  const files = session ? visibleFiles(filesInScope(session, scope), filter, hideReviewed) : [];
  const rows = withDirLabels(files);
  const commentCount = (filePath: string): number =>
    (comments?.review.filter((comment) => comment.path === filePath).length ?? 0) +
    (session?.drafts.filter((draft) => draft.path === filePath).length ?? 0);

  return (
    <div className="file-pane">
      <div className="file-filter">
        <input
          id="file-filter"
          type="search"
          placeholder="Filter files (/)"
          value={filter}
          onChange={(event) => useUi.setState({ filter: event.target.value })}
        />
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
        {rows.length === 0 && scope !== "overview" && <li className="dir-label">no files match</li>}
        {rows.map((row, index) =>
          row.kind === "dir" ? (
            // Index keys: the same directory can label several runs of files.
            <li key={`dir:${index}`} className="dir-label" title={row.dir}>
              {row.dir || "/"}
            </li>
          ) : (
            <li
              key={row.file.path}
              className={`file ${row.file.reviewed ? "reviewed" : ""} ${
                path === row.file.path ? "active" : ""
              }`}
              title={row.file.path}
              onClick={() => selectFile(row.file.path)}
            >
              <input
                type="checkbox"
                className="file-check"
                checked={row.file.reviewed}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) =>
                  void setReviewed(row.file.path, event.target.checked, { advance: true })
                }
              />
              <span className={`status-dot status-${row.file.status}`}>
                {statusLetter[row.file.status] ?? "M"}
              </span>
              <span className="file-name">{row.file.path.split("/").pop()}</span>
              {commentCount(row.file.path) > 0 && (
                <span className="churn" title={`${commentCount(row.file.path)} comment(s)`}>
                  💬{commentCount(row.file.path)}
                </span>
              )}
            </li>
          ),
        )}
      </ul>
    </div>
  );
};
