import { useState, type MouseEvent, type ReactNode } from "react";

import type { ChecksRollupPayload, LastReviewPayload } from "@purr/api-types";

import { retryScopeView, scopeErrorKey, selectCommit, selectScope } from "../actions.ts";
import { rangeViewOf, scopeIndexSpan, sinceScopeOf, type SessionWithRanges } from "../lib/scope.ts";
import { useReview, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * `CommitView.checks` is `null` for a commit with no checks at all (no CI
 * ever ran on it) OR one whose per-commit lookup couldn't be fetched
 * (offline/gh failure) — both render nothing here, deliberately
 * indistinguishable to the user (see the type's own doc in api-types).
 * `ChecksIndicator` already renders nothing for an empty rollup, so this is
 * just the substitution that lets every commit row pass it a value
 * unconditionally rather than branching per row.
 */
const NO_COMMIT_CHECKS: ChecksRollupPayload = { overall: "none", checks: [] };

/** What the since entry's sub-line says, per resolved status (see `LastReviewPayload`). */
const sinceSubLine = (last: LastReviewPayload, short: string): string => {
  switch (last.status) {
    case "at-head":
      return "no changes since your review";
    case "dropped":
      // Deliberately NOT "no changes": the commits this reviewer read were
      // thrown away, which is the opposite of nothing having changed.
      return `the commit you reviewed (${short}) was force-pushed away`;
    default:
      switch (last.anchor) {
        case "ancestor":
          return `since ${short} · nearest shared commit after a force-push`;
        case "base":
          return `all changes · your review predates a rebase of this branch`;
        default:
          return `since ${short}`;
      }
  }
};

/**
 * The "changes since my last review" rail entry, above the commits: GitHub's
 * weakest re-review moment, and nearly free here since the diff is local git.
 *
 * Every state is explicit rather than an empty diff or a blank row:
 * - no prior review of the viewer's → no entry at all (the feature is absent,
 *   not broken);
 * - a review at the current head → an unselectable "nothing new" entry;
 * - a review whose commits a force-push threw away → an unselectable entry
 *   saying exactly that (never "no changes", which is what the old
 *   independent `atHead`/`rebased` booleans could produce);
 * - a rewritten branch that still shares a commit, or that was rebased → the
 *   scope, labelled with how approximate its anchor is;
 * - a prefetch that FAILED → a retry affordance, since this view is fetched
 *   before it is ever selected and so can't rely on a toast.
 */
const SinceReviewEntry = ({
  session,
  scope,
}: {
  session: SessionWithRanges;
  scope: string;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const last = session.lastReview;
  const selectable = sinceScopeOf(session);
  const failed = useUi((state) =>
    pr && selectable !== null ? state.scopeErrors.has(scopeErrorKey(pr, selectable)) : false,
  );
  if (!last) return null;
  const view = selectable === null ? undefined : rangeViewOf(session, selectable);
  const reviewed = view?.files.filter((file) => file.reviewed).length ?? 0;
  const total = view?.files.length ?? 0;
  const short = last.sinceShort ?? last.reviewedOid.slice(0, 7);
  const retry = failed && pr && selectable !== null ? () => retryScopeView(pr, selectable) : null;
  const inert = selectable === null;
  return (
    <Tooltip
      content={`Your last review (${last.state.toLowerCase().replace("_", " ")}) was submitted ${new Date(last.submittedAt).toLocaleString()} against ${last.reviewedOid.slice(0, 7)}`}
    >
      <div
        className={`commit ${inert ? "commit-inert" : ""} ${
          !inert && scope === selectable ? "active" : ""
        }`}
        // Unselectable states stay in the rail (they explain themselves) but
        // are not buttons: no click, no pointer.
        {...(inert ? {} : { onClick: retry ?? (() => selectScope(selectable)) })}
      >
        <span className="commit-subject">
          <strong>Since my review</strong> · {short}
        </span>
        {view && (
          <span className="commit-meta">
            <ChurnWidget
              additions={view.churn.handwritten.additions + view.churn.generated.additions}
              deletions={view.churn.handwritten.deletions + view.churn.generated.deletions}
              breakdown={view.churn}
            />
            <span className={`commit-badge ${total > 0 && reviewed === total ? "done" : ""}`}>
              {reviewed}/{total}
            </span>
          </span>
        )}
        <span className="commit-sub">
          {retry ? "couldn’t load these changes — click to retry" : sinceSubLine(last, short)}
        </span>
      </div>
    </Tooltip>
  );
};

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
  // A multi-commit scope highlights every commit it spans, GitHub-style — for
  // the since scope, every commit after the reviewed one.
  const span = scopeIndexSpan(commits, scope);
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
      <SinceReviewEntry session={session} scope={scope} />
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
              {/* This commit's own CI-checks rollup — ✓/✗/●, reusing the
                  header chip's exact component (and its rich, link-out
                  popover) so a reviewer can see precisely which commit
                  broke which check. Renders nothing for `null` (no checks at
                  all, or the lookup never resolved — see `CommitView.checks`'s
                  doc), same as the header chip does for an empty rollup. */}
              <ChecksIndicator rollup={commit.checks ?? NO_COMMIT_CHECKS} />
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
