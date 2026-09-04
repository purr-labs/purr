import type { ReactNode } from "react";

import {
  cycleContext,
  openInSplit,
  setReviewed,
  toggleFolderView,
  toggleView,
  toggleWhitespace,
  toggleWrap,
} from "../actions.ts";
import { contextLabel } from "../lib/diff.ts";
import { filesInScope } from "../lib/files.ts";
import { folderViewLabel } from "../lib/folderView.ts";
import { rangeScopeLabel, rangeViewOf } from "../lib/scope.ts";
import { useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";

export const ContentHead = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const dir = useUi((state) => state.dir);
  const view = useUi((state) => state.view);
  const context = useUi((state) => state.context);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);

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
  const rangeLabel = rangeScopeLabel(session.commits, scope);
  const rangeChurn = rangeViewOf(session, scope)?.churn ?? null;
  const scopeLabel =
    scope === "head"
      ? "cumulative"
      : (rangeLabel ?? `commit ${session.commits.find((commit) => commit.oid === scope)?.short}`);
  return (
    <div className="content-head">
      <div>
        {dir !== null ? (
          <>
            <span className="content-path">{folderViewLabel(dir)}</span>{" "}
            <span className="chip">folder view</span>{" "}
          </>
        ) : (
          <span className="content-path">{path}</span>
        )}{" "}
        <span className="chip">{scopeLabel}</span>{" "}
        {rangeChurn !== null && (
          <>
            <ChurnWidget
              additions={rangeChurn.handwritten.additions + rangeChurn.generated.additions}
              deletions={rangeChurn.handwritten.deletions + rangeChurn.generated.deletions}
              breakdown={rangeChurn}
            />{" "}
          </>
        )}
        {dir === null && file?.status === "renamed" && (
          <span className="chip">from {file.oldPath}</span>
        )}
      </div>
      <div className="content-actions">
        <button
          type="button"
          className={`btn${dir !== null ? " active" : ""}`}
          title={
            dir !== null
              ? "Back to one file at a time (f)"
              : "View this file's folder as one document (f)"
          }
          aria-pressed={dir !== null}
          onClick={toggleFolderView}
        >
          {dir !== null ? "Single file" : "Folder view"}
        </button>
        {path && (
          <button
            className="btn"
            title="Open this file in a new split panel (ctrl/⌘-click a file for the same)"
            onClick={() => openInSplit(path)}
          >
            Split panel
          </button>
        )}
        <button className="btn" title="Cycle diff context (x)" onClick={cycleContext}>
          Context: {contextLabel(context)}
        </button>
        <button className="btn" onClick={toggleView}>
          {view === "unified" ? "Split view" : "Unified view"}
        </button>
        <button
          type="button"
          className={`btn${wrap ? " active" : ""}`}
          title={
            wrap
              ? "Stop wrapping long lines (scroll each side horizontally instead)"
              : "Wrap long lines"
          }
          aria-pressed={wrap}
          onClick={toggleWrap}
        >
          Wrap
        </button>
        <button
          type="button"
          className={`btn${hideWhitespace ? " active" : ""}`}
          title="Hide whitespace-only changes (w)"
          aria-pressed={hideWhitespace}
          onClick={toggleWhitespace}
        >
          Whitespace
        </button>
        {path && dir === null && (
          <label className="toggle-hide">
            <input
              type="checkbox"
              checked={file?.reviewed ?? false}
              onChange={(event) => void setReviewed(path, event.target.checked, { advance: true })}
            />
            Reviewed
          </label>
        )}
      </div>
    </div>
  );
};
