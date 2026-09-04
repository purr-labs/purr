import { useState, type MouseEvent, type ReactNode } from "react";

import { selectCommit, selectScope } from "../actions.ts";
import { rangeIndexSpan } from "../lib/scope.ts";
import { useReview, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const CommitRail = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const scope = useUi((state) => state.scope);
  // Which commits' full messages are expanded inline — transient UI state,
  // scoped to this rail and never persisted (mirrors GitHub's own toggle).
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggleExpanded = (oid: string, event: MouseEvent) => {
    event.stopPropagation();
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(oid)) next.delete(oid);
      else next.add(oid);
      return next;
    });
  };
  if (!session) return <nav className="commit-rail" />;
  const { commits, summary } = session;
  const allDone = summary.reviewed === summary.total && summary.total > 0;
  // A range scope highlights every commit it spans, GitHub-style.
  const span = rangeIndexSpan(commits, scope);
  return (
    <nav className="commit-rail">
      <div
        className={`commit ${scope === "overview" ? "active" : ""}`}
        onClick={() => selectScope("overview")}
      >
        <span className="commit-subject">
          <strong>Conversation</strong>
        </span>
        <span className="commit-badge">{review?.conversation.length ?? 0}</span>
        <span className="commit-sub">description and PR comments</span>
      </div>
      <div
        className={`commit ${scope === "head" ? "active" : ""}`}
        onClick={() => selectScope("head")}
      >
        <span className="commit-subject">
          <strong>All changes</strong>
        </span>
        <span className={`commit-badge ${allDone ? "done" : ""}`}>
          {summary.reviewed}/{summary.total}
        </span>
        <span className="commit-sub">cumulative diff at head</span>
      </div>
      {commits.map((commit, index) => {
        const done = commit.reviewedCount === commit.files.length && commit.files.length > 0;
        const hasBody = commit.body.length > 0;
        const isExpanded = expanded.has(commit.oid);
        const fullMessage = hasBody ? `${commit.subject}\n\n${commit.body}` : commit.subject;
        const inRange = span !== null && index >= span.from && index <= span.to;
        return (
          <div
            key={commit.oid}
            className={`commit ${scope === commit.oid || inRange ? "active" : ""}`}
            // Shift-click extends the selection; suppress the browser's own
            // shift-click text selection so the range gesture stays clean.
            onMouseDown={(event) => {
              if (event.shiftKey) event.preventDefault();
            }}
            onClick={(event) => selectCommit(commit.oid, event.shiftKey)}
          >
            <span className="commit-subject-row">
              <Tooltip content={fullMessage}>
                <span className="commit-subject">{commit.subject}</span>
              </Tooltip>
              {hasBody && (
                <Tooltip content={isExpanded ? "Collapse commit message" : "Expand commit message"}>
                  <button
                    type="button"
                    className="commit-expand"
                    aria-expanded={isExpanded}
                    aria-label={isExpanded ? "Collapse commit message" : "Expand commit message"}
                    onClick={(event) => toggleExpanded(commit.oid, event)}
                  >
                    {"…"}
                  </button>
                </Tooltip>
              )}
            </span>
            {/* Grouped so the grid's second (`auto`) column still holds one
                item, same as before the churn widget was added. */}
            <span className="commit-meta">
              <ChurnWidget
                additions={commit.churn.handwritten.additions + commit.churn.generated.additions}
                deletions={commit.churn.handwritten.deletions + commit.churn.generated.deletions}
                breakdown={commit.churn}
              />
              <span className={`commit-badge ${done ? "done" : ""}`}>
                {commit.reviewedCount}/{commit.files.length}
              </span>
            </span>
            <span className="commit-sub">
              {index + 1}. {commit.short} · {commit.author}
            </span>
            {hasBody &&
              isExpanded && (
                // Selecting/copying text inside the expanded body must not bubble
                // to the row's own onClick and change the commit selection.
                <pre className="commit-body" onClick={(event) => event.stopPropagation()}>
                  {commit.body}
                </pre>
              )}
          </div>
        );
      })}
    </nav>
  );
};
