import type { ReactNode } from "react";

import { refresh, syncViewed } from "../actions.ts";
import { useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { ThemeToggle } from "./ThemeToggle.tsx";

export const Header = (): ReactNode => {
  const session = useSession().data;
  const pr = session?.pr;
  const summary = session?.summary;
  const draftCount = session?.drafts.length ?? 0;
  const percent = summary?.total ? (summary.reviewed / summary.total) * 100 : 0;
  return (
    <header className="topbar">
      <div className="topbar-main">
        <div className="pr-title">
          <span className="pr-number">{pr ? `#${pr.number}` : "#—"}</span>
          <span>{pr ? pr.title : "Loading…"}</span>
        </div>
        <div className="pr-meta">
          {pr && (
            <>
              <span>{pr.author ?? "unknown"}</span>
              <span className="chip">
                {pr.headRefName} → {pr.baseRefName}
              </span>
              <span className="churn">
                <span className="plus">+{pr.additions}</span>{" "}
                <span className="minus">−{pr.deletions}</span>
              </span>
              {pr.isDraft && <span className="chip">draft</span>}
              {pr.reviewDecision && <span className="chip">{pr.reviewDecision.toLowerCase()}</span>}
              <a className="chip" href={pr.url} target="_blank" rel="noreferrer">
                open on GitHub
              </a>
            </>
          )}
        </div>
      </div>
      <div className="topbar-side">
        <div className="progress" title="Files reviewed at head">
          <div className="progress-bar">
            <span style={{ width: `${percent}%` }} />
          </div>
          <span className="progress-label">
            {summary ? `${summary.reviewed} / ${summary.total}` : "0 / 0"}
          </span>
        </div>
        <ThemeToggle />
        <button
          className="btn"
          title="Open another PR (⌘K)"
          onClick={() => useUi.setState({ selectorOpen: true })}
        >
          Open PR
        </button>
        <button className="btn" title="Re-fetch the PR (R)" onClick={() => void refresh()}>
          Refresh
        </button>
        <button
          className="btn"
          title="Push viewed state to GitHub (S)"
          onClick={() => void syncViewed()}
        >
          Sync viewed
        </button>
        <button
          className="btn btn-primary"
          title="Submit review (⌘↵)"
          onClick={() => useUi.setState({ drawerOpen: true })}
        >
          Submit review
          {draftCount > 0 && <span className="pill">{draftCount}</span>}
        </button>
      </div>
    </header>
  );
};
