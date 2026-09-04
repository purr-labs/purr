import type { ReactNode } from "react";

import { refresh } from "../actions.ts";
import { pendingCommentCount } from "../lib/threads.ts";
import { useLabels, useReview, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { ThemeToggle } from "./ThemeToggle.tsx";

export const Header = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const labels = useLabels().data;
  const pr = session?.pr;
  const summary = session?.summary;
  const pendingCount = review ? pendingCommentCount(review.threads) : 0;
  const labelCount = labels?.labels.length ?? 0;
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
          title="Labels"
          onClick={() => useUi.setState((state) => ({ labelsPanelOpen: !state.labelsPanelOpen }))}
        >
          Labels
          {labelCount > 0 && <span className="pill">{labelCount}</span>}
        </button>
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
          className="btn btn-primary"
          title="Submit review (⌘↵)"
          onClick={() => useUi.setState({ drawerOpen: true })}
        >
          Review
          {pendingCount > 0 && (
            <span className="pill" title="Unsubmitted pending comments">
              {pendingCount}
            </span>
          )}
        </button>
      </div>
    </header>
  );
};
