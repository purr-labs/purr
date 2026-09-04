import type { ReactNode } from "react";

import {
  cycleContext,
  openInSplit,
  setReviewed,
  toggleView,
  toggleWhitespace,
} from "../actions.ts";
import { contextLabel } from "../lib/diff.ts";
import { filesInScope } from "../lib/files.ts";
import { useSession } from "../queries.ts";
import { useUi } from "../store.ts";

export const ContentHead = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const view = useUi((state) => state.view);
  const context = useUi((state) => state.context);
  const hideWhitespace = useUi((state) => state.hideWhitespace);

  if (scope === "overview") {
    return (
      <div className="content-head">
        <div>
          <span className="content-path">Conversation</span>
        </div>
      </div>
    );
  }
  if (!path || !session) return <div className="content-head" />;

  const file = filesInScope(session, scope).find((entry) => entry.path === path) ?? null;
  const scopeLabel =
    scope === "head"
      ? "cumulative"
      : `commit ${session.commits.find((commit) => commit.oid === scope)?.short}`;
  return (
    <div className="content-head">
      <div>
        <span className="content-path">{path}</span> <span className="chip">{scopeLabel}</span>{" "}
        {file?.status === "renamed" && <span className="chip">from {file.oldPath}</span>}
      </div>
      <div className="content-actions">
        <button
          className="btn"
          title="Open this file in a new split panel (ctrl/⌘-click a file for the same)"
          onClick={() => openInSplit(path)}
        >
          Split panel
        </button>
        <button className="btn" title="Cycle diff context (x)" onClick={cycleContext}>
          Context: {contextLabel(context)}
        </button>
        <button className="btn" onClick={toggleView}>
          {view === "unified" ? "Split view" : "Unified view"}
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
        <label className="toggle-hide">
          <input
            type="checkbox"
            checked={file?.reviewed ?? false}
            onChange={(event) => void setReviewed(path, event.target.checked, { advance: true })}
          />
          Reviewed
        </label>
      </div>
    </div>
  );
};
