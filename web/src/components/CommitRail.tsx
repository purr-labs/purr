import type { ReactNode } from "react";

import { selectScope } from "../actions.ts";
import { useComments, useSession } from "../queries.ts";
import { useUi } from "../store.ts";

export const CommitRail = (): ReactNode => {
  const session = useSession().data;
  const comments = useComments().data;
  const scope = useUi((state) => state.scope);
  if (!session) return <nav className="commit-rail" />;
  const { commits, summary } = session;
  const allDone = summary.reviewed === summary.total && summary.total > 0;
  return (
    <nav className="commit-rail">
      <div
        className={`commit ${scope === "overview" ? "active" : ""}`}
        onClick={() => selectScope("overview")}
      >
        <span className="commit-subject">
          <strong>Conversation</strong>
        </span>
        <span className="commit-badge">{comments?.issue.length ?? 0}</span>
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
        return (
          <div
            key={commit.oid}
            className={`commit ${scope === commit.oid ? "active" : ""}`}
            onClick={() => selectScope(commit.oid)}
          >
            <span className="commit-subject">{commit.subject}</span>
            <span className={`commit-badge ${done ? "done" : ""}`}>
              {commit.reviewedCount}/{commit.files.length}
            </span>
            <span className="commit-sub">
              {index + 1}. {commit.short} · {commit.author}
            </span>
          </div>
        );
      })}
    </nav>
  );
};
