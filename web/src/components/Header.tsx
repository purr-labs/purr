import { useEffect, useRef, type ReactNode } from "react";

import { refresh, toggleFileHistory } from "../actions.ts";
import { inboxProgress } from "../lib/inbox.ts";
import { refreshKey, useInflight } from "../lib/inflight.ts";
import { pendingCommentCount } from "../lib/threads.ts";
import { useChecks, useLabels, useReview, useSession, useStatus } from "../queries.ts";
import { prTabKey, toast, toggleInbox, useUi } from "../store.ts";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnIndicator } from "./ChurnIndicator.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { ReviewerStrip } from "./ReviewerStrip.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** The Refresh button's title, differentiating new commits from other PR activity. */
const refreshTitle = (status: { changed: boolean; headMoved: boolean } | undefined): string => {
  if (status?.headMoved) return "New commits upstream — click to refresh (R)";
  if (status?.changed) return "PR updated upstream — click to refresh (R)";
  return "Re-fetch the PR (R)";
};

export const Header = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const labels = useLabels().data;
  const status = useStatus().data;
  // `session.pr` already carries the checks/reviewers computed at session-
  // build time (see `prInfo` in src/server.ts); this poller-backed query
  // takes over once it lands — the same "session seeds the first paint,
  // then the poll refreshes it" pattern `useStatus` already uses.
  const checks = useChecks().data;
  const activeRef = useUi((state) => state.pr);
  const labelsPanelOpen = useUi((state) => state.labelsPanelOpen);
  const searchPanelOpen = useUi((state) => state.searchPanelOpen);
  const inboxOpen = useUi((state) => state.inboxOpen);
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const activePath = useUi((state) => state.path);
  const unresolvedCount = review ? inboxProgress(review.threads).unresolved : 0;
  // A refresh rebuilds the whole session server-side — the slowest action in the
  // app, and the one most likely to be clicked twice.
  const refreshing = useInflight(activeRef ? refreshKey(activeRef) : null);
  const pr = session?.pr;
  const summary = session?.summary;
  const pendingCount = review ? pendingCommentCount(review.threads) : 0;
  const labelCount = labels?.labels.length ?? 0;
  const percent = summary?.total ? (summary.reviewed / summary.total) * 100 : 0;

  // Toasts once per (PR, drift) pair — the moment new commits are first
  // detected for a given `updatedAt` — and never for a plain PR update
  // (comments, pushes without a head move), which the badge alone covers.
  // Keying by PR ref + updatedAt (not just a single boolean) means: the same
  // still-unrefreshed drift never re-toasts on an A↔B tab round trip, each
  // PR's drift is tracked independently, and a genuinely NEW drift (a fresh
  // `updatedAt`, e.g. after a refresh followed by more upstream commits)
  // still gets its own toast.
  const notifiedDrift = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!activeRef || !status?.headMoved) return;
    const key = `${prTabKey(activeRef)}:${status.updatedAt}`;
    if (notifiedDrift.current.has(key)) return;
    notifiedDrift.current.add(key);
    toast("New commits on this PR — refresh");
  }, [activeRef, status?.headMoved, status?.updatedAt]);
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
              {pr.author ? (
                <UserHoverTrigger login={pr.author} className="pr-author">
                  {pr.author}
                </UserHoverTrigger>
              ) : (
                <span>unknown</span>
              )}
              <span className="chip">
                {pr.headRefName} → {pr.baseRefName}
              </span>
              {session?.churn && <ChurnIndicator churn={session.churn} />}
              {pr.isDraft && <span className="chip">draft</span>}
              {pr.reviewDecision && <span className="chip">{pr.reviewDecision.toLowerCase()}</span>}
              <ChecksIndicator rollup={checks?.checks ?? pr.checks} />
              <ReviewerStrip reviewers={checks?.reviewers ?? pr.reviewers} />
              <a className="chip" href={pr.url} target="_blank" rel="noreferrer">
                open on GitHub
              </a>
            </>
          )}
        </div>
      </div>
      <div className="topbar-side">
        <OfflineIndicator />
        <Tooltip content="Files reviewed at head">
          <div className="progress">
            <div className="progress-bar">
              <span style={{ width: `${percent}%` }} />
            </div>
            <span className="progress-label">
              {summary ? `${summary.reviewed} / ${summary.total}` : "0 / 0"}
            </span>
          </div>
        </Tooltip>
        <ThemeToggle />
        <Tooltip content="Review inbox — respond to feedback thread by thread (i)">
          <button className="btn btn-toggle" aria-pressed={inboxOpen} onClick={toggleInbox}>
            Inbox
            {unresolvedCount > 0 && <span className="pill">{unresolvedCount}</span>}
          </button>
        </Tooltip>
        <Tooltip content="Labels">
          <button
            className="btn btn-toggle"
            aria-pressed={labelsPanelOpen}
            onClick={() => useUi.setState((state) => ({ labelsPanelOpen: !state.labelsPanelOpen }))}
          >
            Labels
            {labelCount > 0 && <span className="pill">{labelCount}</span>}
          </button>
        </Tooltip>
        <Tooltip
          content={
            activePath
              ? "This file's history (or click a line's B gutter icon for its blame)"
              : "Open a file first"
          }
        >
          <button
            className="btn btn-toggle"
            aria-pressed={blamePanelOpen}
            disabled={!activePath}
            onClick={() => activePath && toggleFileHistory(activePath)}
          >
            History
          </button>
        </Tooltip>
        <Tooltip content="Search the PR diff or repo (s)">
          <button
            className="btn btn-toggle"
            aria-pressed={searchPanelOpen}
            onClick={() => useUi.setState((state) => ({ searchPanelOpen: !state.searchPanelOpen }))}
          >
            Search
          </button>
        </Tooltip>
        <Tooltip content="Switch to another PR (⌘K)">
          <button className="btn" onClick={() => useUi.setState({ selectorOpen: true })}>
            Switch PR
          </button>
        </Tooltip>
        <Tooltip content={refreshTitle(status)}>
          <button
            className="btn"
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            onClick={() => void refresh()}
          >
            {refreshing ? "Refreshing…" : "Refresh"}
            {status?.changed && <span className="refresh-dot" aria-hidden="true" />}
          </button>
        </Tooltip>
        <Tooltip content="Submit review (⌘↵)">
          <button className="btn btn-primary" onClick={() => useUi.setState({ drawerOpen: true })}>
            Review
            {pendingCount > 0 && (
              <Tooltip content="Unsubmitted pending comments">
                <span className="pill">{pendingCount}</span>
              </Tooltip>
            )}
          </button>
        </Tooltip>
      </div>
    </header>
  );
};
