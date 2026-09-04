import type { ReactNode } from "react";

import {
  cycleContext,
  openInSplit,
  setReviewed,
  toggleFileHistory,
  toggleFolderView,
  toggleView,
  toggleWhitespace,
  toggleWrap,
} from "../actions.ts";
import { contextLabel } from "../lib/diff.ts";
import { filesInScope } from "../lib/files.ts";
import { folderViewLabel } from "../lib/folderView.ts";
import { reviewedKey, useInflight } from "../lib/inflight.ts";
import { scopeChipLabel, rangeViewOf } from "../lib/scope.ts";
import { useIsTruncated } from "../lib/useIsTruncated.ts";
import { useSession } from "../queries.ts";
import { openFileComposer, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { HistoryIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const ContentHead = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const dir = useUi((state) => state.dir);
  const view = useUi((state) => state.view);
  const context = useUi((state) => state.context);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const activeRef = useUi((state) => state.pr);
  // Keyed by the file, so this checkbox and the file pane's row for the same file
  // go inert together — and the second of two rapid toggles is swallowed rather
  // than racing the first to decide the verdict.
  const marking = useInflight(activeRef && path ? reviewedKey(activeRef, path) : null);
  // Gates the path/folder tooltip to actually-truncated labels only (see
  // the hook's doc) — declared before the early returns below, same as
  // every other hook here, even though only the non-early-return path ends
  // up rendering a tooltip with it.
  const [pathRef, pathTruncated] = useIsTruncated();

  if (scope === "overview") {
    return (
      <div className="content-head">
        <div>
          <span className="content-path">Conversation</span>
        </div>
      </div>
    );
  }
  if ((dir === null && !path) || !session) return <div className="content-head" />;

  const file = filesInScope(session, scope).find((entry) => entry.path === path) ?? null;
  const spanLabel = scopeChipLabel(session.commits, scope);
  const rangeChurn = rangeViewOf(session, scope)?.churn ?? null;
  const scopeLabel =
    scope === "head"
      ? "cumulative"
      : (spanLabel ?? `commit ${session.commits.find((commit) => commit.oid === scope)?.short}`);
  // Full, untruncated text for the path/folder label's tooltip — the label
  // itself shrinks with an ellipsis (see `.content-path` in styles.css), so
  // hovering (or focusing, once it's an actual affordance elsewhere) is the
  // only way to read a deeply nested path in full.
  const pathTooltipText = dir !== null ? folderViewLabel(dir) : (path ?? "");
  return (
    <div className="content-head">
      <div className="content-path-row">
        {pathTruncated ? (
          <Tooltip content={pathTooltipText}>
            <span ref={pathRef} className="content-path">
              {dir !== null ? folderViewLabel(dir) : path}
            </span>
          </Tooltip>
        ) : (
          <span ref={pathRef} className="content-path">
            {dir !== null ? folderViewLabel(dir) : path}
          </span>
        )}
        {dir !== null && <span className="chip">folder view</span>}
        <span className="chip">{scopeLabel}</span>
        {rangeChurn !== null && (
          <ChurnWidget
            additions={rangeChurn.handwritten.additions + rangeChurn.generated.additions}
            deletions={rangeChurn.handwritten.deletions + rangeChurn.generated.deletions}
            breakdown={rangeChurn}
          />
        )}
        {dir === null && file?.status === "renamed" && (
          <span className="chip">from {file.oldPath}</span>
        )}
      </div>
      <div className="content-actions">
        <Tooltip
          content={
            path
              ? "This file's history (or click a line's B gutter icon for its blame)"
              : "Open a file first"
          }
        >
          <button
            type="button"
            className="btn btn-icon-btn btn-toggle"
            aria-pressed={blamePanelOpen}
            aria-label="History"
            disabled={!path}
            onClick={() => path && toggleFileHistory(path)}
          >
            <HistoryIcon />
          </button>
        </Tooltip>
        <Tooltip
          content={
            dir !== null
              ? "Back to one file at a time (f)"
              : "View this file's folder as one document (f)"
          }
        >
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={dir !== null}
            onClick={toggleFolderView}
          >
            Folder view
          </button>
        </Tooltip>
        {path && (
          <Tooltip content="Open this file in a new split panel (ctrl/⌘-click a file for the same)">
            <button className="btn" onClick={() => openInSplit(path)}>
              Split panel
            </button>
          </Tooltip>
        )}
        {path && dir === null && (
          <Tooltip content="Add a comment on the whole file">
            <button
              type="button"
              className="btn"
              aria-label="Add file comment"
              onClick={() => openFileComposer(path)}
            >
              💬 File comment
            </button>
          </Tooltip>
        )}
        <Tooltip content="Cycle diff context (x)">
          <button className="btn" onClick={cycleContext}>
            Context: {contextLabel(context)}
          </button>
        </Tooltip>
        <Tooltip
          content={view === "unified" ? "Show side-by-side diff (v)" : "Show unified diff (v)"}
        >
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={view === "split"}
            onClick={toggleView}
          >
            Split view
          </button>
        </Tooltip>
        <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
          <button type="button" className="btn btn-toggle" aria-pressed={wrap} onClick={toggleWrap}>
            Wrap
          </button>
        </Tooltip>
        <Tooltip content="Hide whitespace-only changes (w)">
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={hideWhitespace}
            onClick={toggleWhitespace}
          >
            Whitespace
          </button>
        </Tooltip>
        {path && dir === null && (
          <label className="toggle-hide">
            <input
              type="checkbox"
              checked={file?.reviewed ?? false}
              disabled={marking}
              onChange={(event) => void setReviewed(path, event.target.checked, { advance: true })}
            />
            Reviewed
          </label>
        )}
      </div>
    </div>
  );
};
