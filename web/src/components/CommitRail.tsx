import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Copy } from "lucide-react";

import type { ChecksRollupPayload, LastReviewPayload, ScopeBaselineReason } from "@purr/api-types";

import { retryScopeView, selectCommit, switchScope } from "../actions.ts";
import {
  parseScope,
  rangeViewOf,
  scopeIndexSpan,
  sinceScopeOf,
  type SessionWithRanges,
} from "../lib/scope.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { useRangeViewFailed, useSession } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { useCloneHistory } from "./HistoryIndicator.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { HistoryIcon } from "./icons.tsx";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { shallowNoteOf, ShallowNoteText, useShallowNote } from "./BaselineNote.tsx";

/**
 * Copies text to the clipboard via `navigator.clipboard.writeText`,
 * with fallback to `document.execCommand("copy")` for non-secure contexts
 * or when the Clipboard API is unavailable.
 */
export const copyToClipboard = async (text: string): Promise<boolean> => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to fallback
    }
  }

  try {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.top = "0";
    textArea.style.left = "0";
    textArea.style.width = "1px";
    textArea.style.height = "1px";
    textArea.style.padding = "0";
    textArea.style.border = "none";
    textArea.style.outline = "none";
    textArea.style.boxShadow = "none";
    textArea.style.background = "transparent";
    textArea.style.opacity = "0";
    textArea.setAttribute("readonly", "");
    textArea.setAttribute("aria-hidden", "true");
    document.body.appendChild(textArea);
    textArea.select();
    textArea.setSelectionRange(0, text.length);
    let success = false;
    if (typeof document.execCommand === "function") {
      try {
        success = document.execCommand("copy");
      } catch {
        success = false;
      }
    }
    textArea.remove();
    return success;
  } catch {
    return false;
  }
};

/**
 * Copies a commit's full OID to the clipboard, preventing event propagation
 * to parent commit-row selectors and showing a brief "Copied" toast feedback.
 */
export const copyCommitHash = async (
  oid: string,
  event?: MouseEvent | KeyboardEvent,
): Promise<boolean> => {
  event?.stopPropagation();
  const success = await copyToClipboard(oid);
  if (success) {
    toast("Copied");
  } else {
    toast("Could not copy commit hash");
  }
  return success;
};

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

/** The since entry's sub-line (design 2026-09-24 §8). */
const sinceSubLine = (last: LastReviewPayload): string => {
  if (last.status === "at-head") return "no changes since your review";
  if (last.status === "unchanged") return "no net changes since your review";
  const short = last.reviewedShort;
  const main =
    last.baseline === "replayed"
      ? `since ${short} · replayed onto the current base`
      : last.baseline === "approximate"
        ? `since ${short} · may include changes from the base`
        : last.baseline === "unavailable"
          ? "all changes · couldn't load your reviewed commit"
          : `since ${short}`;
  return last.baseChanged ? `${main} · the base branch changed since your review` : main;
};

/** The tooltip's plain-words reason for a fallback baseline. */
export const BASELINE_REASON_TEXT: Record<ScopeBaselineReason, string> = {
  conflict: "the replay hit a merge conflict",
  history: "the base branch's history has several merge bases here",
  git: "git couldn't compute this view",
  "git-version": "your git is older than 2.38",
  shallow: "this clone's history is incomplete",
  offline: "purr is offline",
  fetch: "GitHub didn't serve the commit",
};

export const PrRelativeIcon = ({ baseRefName }: { baseRefName: string }): ReactNode => (
  <Tooltip content={`Only this PR's changes. Changes merged in from ${baseRefName} are hidden.`}>
    <svg
      className="i sm pr-relative-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="currentColor"
      data-pr-relative="replayed"
      tabIndex={0}
      aria-label="PR-relative scope"
    >
      <path d="M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0zm0 9.5a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0zm7-4.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0zM4.25 1.5a1.75 1.75 0 0 0-.75 3.336v6.328a1.75 1.75 0 1 0 1.5 0V7.75A1.75 1.75 0 0 1 6.75 6h3.586a1.75 1.75 0 1 0 0-1.5H6.75A3.25 3.25 0 0 0 3.5 7.75v3.414A1.75 1.75 0 0 0 4.25 14.5a1.75 1.75 0 0 0 1-3.186V4.836A1.75 1.75 0 0 0 4.25 1.5z" />
    </svg>
  </Tooltip>
);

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
  const baseRefName = session.pr?.baseRefName ?? "the base branch";
  const shallowNote = useShallowNote(last?.baselineReason, baseRefName);
  const selectable = sinceScopeOf(session);
  const failed = useRangeViewFailed(pr, selectable);
  if (!last) return null;
  const view = selectable === null ? undefined : rangeViewOf(session, selectable);
  const reviewed = view?.files.filter((file) => file.reviewed).length ?? 0;
  const total = view?.files.length ?? 0;
  const short = last.reviewedShort;
  const retry = failed && pr && selectable !== null ? () => retryScopeView(pr, selectable) : null;
  const inert = selectable === null;
  const reasonSuffix = shallowNote?.spinning
    ? ` — ${shallowNote.tooltip}`
    : last.baselineReason
      ? ` — ${BASELINE_REASON_TEXT[last.baselineReason]}`
      : "";
  return (
    <Tooltip
      content={`Your last review (${last.state.toLowerCase().replace("_", " ")}) was submitted ${new Date(last.submittedAt).toLocaleString()} against ${last.reviewedOid.slice(0, 7)}${reasonSuffix}`}
    >
      <li
        className={`sb-row sb-row-two two commit ${inert ? "sb-inert commit-inert" : ""} ${
          !inert && scope === selectable ? "sb-sel active" : ""
        }`}
        tabIndex={inert ? undefined : 0}
        // Unselectable states stay in the rail (they explain themselves) but
        // are not buttons: no click, no pointer.
        {...(inert
          ? {}
          : {
              onClick: retry ?? (() => switchScope(selectable)),
              onKeyDown: (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  (retry ?? (() => switchScope(selectable)))();
                }
              },
            })}
      >
        <span className="sb-lead lead">
          <HistoryIcon />
        </span>
        <span className="sb-name commit-subject">
          <strong>Since my review</strong> · <span className="muted mono">{short}</span>
          {last.baseline === "replayed" && <PrRelativeIcon baseRefName={session.pr.baseRefName} />}
        </span>
        {(view || shallowNote?.spinning) && (
          <span className="sb-meta commit-meta">
            {view && (
              <>
                <ChurnWidget
                  additions={view.churn.handwritten.additions + view.churn.generated.additions}
                  deletions={view.churn.handwritten.deletions + view.churn.generated.deletions}
                  breakdown={view.churn}
                />
                <span
                  className={`sb-count count commit-badge ${total > 0 && reviewed === total ? "done" : ""}`}
                >
                  {reviewed}/{total}
                </span>
              </>
            )}
            {shallowNote?.spinning && <Spinner size="sm" />}
          </span>
        )}
        <span className="sb-sub sub commit-sub">
          {retry ? "couldn’t load these changes — click to retry" : sinceSubLine(last)}
        </span>
      </li>
    </Tooltip>
  );
};

export const CommitRail = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const { clone, state: cloneState } = useCloneHistory(false);
  const baseRefName = session?.pr.baseRefName ?? "the base branch";
  const isCloneManaged = clone?.managed === true;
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
  if (!session) return <ul className="sb-srclist srclist commit-rail" />;
  const { commits, summary } = session;
  const allDone = summary.reviewed === summary.total && summary.total > 0;
  // A multi-commit scope highlights every commit it spans, GitHub-style — for
  // the since scope, every commit after the reviewed one. A since scope whose
  // baseline isn't `exact` doesn't get this treatment: the reviewed commit may
  // still happen to appear in `commits` (GitHub's own PR metadata, not local
  // git) while the resolver itself couldn't confirm the base only moved
  // forward, so highlighting "everything after it" would overstate what the
  // scope actually covers. The baseline is the SELECTED scope's own (its
  // range view's), not the viewer's last review: "Compare with HEAD" or
  // another reviewer's link is a different since scope with its own baseline.
  const isExactSince =
    parseScope(scope)?.kind !== "since" || rangeViewOf(session, scope)?.baseline === "exact";
  const span = isExactSince ? scopeIndexSpan(commits, scope) : null;
  return (
    <ul className="sb-srclist srclist commit-rail">
      <li className="sb-group group">Scopes</li>
      <li
        className={`sb-row sb-row-two two commit ${scope === "head" ? "sb-sel active" : ""}`}
        tabIndex={0}
        onClick={() => switchScope("head")}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") switchScope("head");
        }}
      >
        <span className="sb-lead lead">
          <svg
            className="i sm"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M7.177 3.073L9.573.677A.25.25 0 0110 .854v4.792a.25.25 0 01-.427.177L7.177 3.427a.25.25 0 010-.354zM3.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122v5.256a2.251 2.251 0 11-1.5 0V5.372A2.25 2.25 0 011.5 3.25zM11 2.5h-1V4h1a1 1 0 011 1v5.628a2.251 2.251 0 101.5 0V5A2.5 2.5 0 0011 2.5zm1 10.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0zM3.75 12a.75.75 0 100 1.5.75.75 0 000-1.5z" />
          </svg>
        </span>
        <span className="sb-name commit-subject">
          <strong>All changes</strong>
        </span>
        <span className={`sb-count count commit-badge ${allDone ? "done" : ""}`}>
          {summary.reviewed}/{summary.total}
        </span>
        <span className="sb-sub sub commit-sub">cumulative diff at head</span>
      </li>
      <SinceReviewEntry session={session} scope={scope} />
      <li className="sb-group group">Commits</li>
      {commits.map((commit, index) => {
        const shallow = shallowNoteOf(
          commit.baseline === "approximate" ? commit.baselineReason : undefined,
          cloneState,
          isCloneManaged,
          baseRefName,
        );
        const done = commit.reviewedCount === commit.files.length && commit.files.length > 0;
        const hasBody = commit.body.length > 0;
        const isExpanded = expanded.has(commit.oid);
        const fullMessage = hasBody ? `${commit.subject}\n\n${commit.body}` : commit.subject;
        const inRange = span !== null && index >= span.from && index <= span.to;
        const isSelected = scope === commit.oid || inRange;
        const commitTime = commit.date ? relativeTime(commit.date) : "";
        const commitExactTime = commit.date ? exactTime(commit.date) : "";
        return (
          <li
            key={commit.oid}
            className={`sb-row sb-row-two two commit ${isExpanded ? "expanded" : ""} ${isSelected ? "sb-sel active" : ""}`}
            tabIndex={0}
            // Shift-click extends the selection; suppress the browser's own
            // shift-click text selection so the range gesture stays clean.
            onMouseDown={(event) => {
              if (event.shiftKey) event.preventDefault();
            }}
            onClick={(event) => selectCommit(commit.oid, event.shiftKey)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                selectCommit(commit.oid, event.shiftKey);
              }
            }}
          >
            <span className="sb-lead lead">
              <i className="sb-commit-dot commit-dot" />
            </span>
            <span className="sb-name commit-subject-row">
              <Tooltip content={fullMessage}>
                <span className="commit-subject">{commit.subject}</span>
              </Tooltip>
              {commit.baseline === "replayed" && (
                <PrRelativeIcon baseRefName={session.pr.baseRefName} />
              )}
              {hasBody && (
                <Tooltip content={isExpanded ? "Collapse commit message" : "Expand commit message"}>
                  <button
                    type="button"
                    className="sb-more commit-expand"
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
            <span className="sb-meta meta commit-meta">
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
              <span className={`sb-count count commit-badge ${done ? "done" : ""}`}>
                {commit.reviewedCount}/{commit.files.length}
              </span>
            </span>
            <span className="sb-sub sub commit-sub">
              {index + 1}. {commit.short}{" "}
              <Tooltip content="Copy commit hash">
                <button
                  type="button"
                  className="commit-copy"
                  aria-label="Copy commit hash"
                  onClick={(event) => {
                    void copyCommitHash(commit.oid, event);
                  }}
                  onMouseDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      void copyCommitHash(commit.oid, event);
                    }
                  }}
                >
                  <Copy size={11} aria-hidden="true" />
                </button>
              </Tooltip>
              {commit.author && <> · {commit.author}</>}
              {commitTime && (
                <>
                  {" · "}
                  <Tooltip content={commitExactTime}>
                    <span className="commit-time">{commitTime}</span>
                  </Tooltip>
                </>
              )}
              {commit.baseline === "approximate" && (
                <>
                  {" · "}
                  {shallow ? (
                    <ShallowNoteText note={shallow} className="commit-approximate-note" />
                  ) : (
                    <Tooltip
                      content={
                        commit.baselineReason
                          ? BASELINE_REASON_TEXT[commit.baselineReason]
                          : undefined
                      }
                    >
                      <span className="commit-approximate-note">
                        may include changes from the base
                      </span>
                    </Tooltip>
                  )}
                </>
              )}
            </span>
            {hasBody &&
              isExpanded && (
                // Selecting/copying text inside the expanded body must not bubble
                // to the row's own onClick and change the commit selection.
                <pre
                  className="sb-commit-body commit-body"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  {commit.body}
                </pre>
              )}
          </li>
        );
      })}
    </ul>
  );
};
