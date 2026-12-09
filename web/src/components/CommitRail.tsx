import {
  Fragment,
  useEffect,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Copy, X } from "lucide-react";
import { css, cva } from "styled-system/css";

import type { ChecksRollupPayload, LastReviewPayload, ScopeBaselineReason } from "@purr/api-types";

import { retryScopeView, selectCommit, switchScope } from "../actions.ts";
import { shouldShowCommitSteppingHint } from "../lib/discovery.ts";
import {
  parseScope,
  rangeViewOf,
  scopeIndexSpan,
  sinceScopeOf,
  type SessionWithRanges,
} from "../lib/scope.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { countsForReview } from "../lib/reviewProgress.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { useCommitChecks, useRangeViewFailed, useSession } from "../queries.ts";
import { dismissDiscoveryHint, toast, useUi } from "../store.ts";
import { IconButton, Kbd, Text, Tooltip } from "@/ui";
import { useCloneHistory } from "./HistoryIndicator.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { HistoryIcon } from "./icons.tsx";
import { LoadingLine, Spinner } from "./Spinner.tsx";
import { ScopeOpsSublist } from "./ScopeOpsSublist.tsx";
import { shallowNoteOf, ShallowNoteText, useShallowNote } from "./BaselineNote.tsx";
import {
  sbDirLabelClass,
  sbGroupClass,
  sbLeadClass,
  sbMetaClass,
  sbNameClass,
  sbRowBaseStyles,
  sbSubClass,
} from "./sidebarListStyles.ts";

const commitRowRecipe = cva({
  base: {
    ...sbRowBaseStyles,
    height: "[40px]",
    alignContent: "center",
  },
  variants: {
    expanded: {
      true: {
        height: "auto",
        minHeight: "[40px]",
        paddingTop: "2",
        paddingBottom: "3",
        alignContent: "start",
      },
      false: {},
    },
    selected: {
      true: {
        background: "selection.quiet",
        color: "text",
        "& [data-sb-lead]": {
          color: "text.muted",
        },
      },
      false: {},
    },
    inert: {
      true: {
        cursor: "default",
        opacity: "[0.7]",
        "&:hover": {
          background: "transparent",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    expanded: false,
    selected: false,
    inert: false,
  },
});

const commitCountRecipe = cva({
  base: {
    fontSize: "small",
    fontVariantNumeric: "tabular-nums",
    color: "text.muted",
    alignSelf: "center",
  },
  variants: {
    done: {
      true: {
        color: "green",
        "[data-sidebar]:focus-within [data-sb-row][data-selected='true'] &": {
          color: "accent.fg",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    done: false,
  },
});

const commitRailClass = css({
  listStyle: "none",
  flex: "[0 1 var(--sidebar-split, 40%)]",
  minHeight: "[0]",
  overflowY: "auto",
  scrollbarGutter: "stable",
  borderBottom: "none",
  paddingTop: "2",
  paddingInline: "4",
  paddingBottom: "0",
  scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
  scrollbarWidth: "thin",
});

const commitDotClass = css({
  width: "[8px]",
  height: "[8px]",
  borderRadius: "full",
  background: "text.muted",
  opacity: "[0.55]",
  display: "block",
});

const commitSubjectClass = css({
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const commitSubjectRowClass = css({
  display: "flex",
  alignItems: "baseline",
  gap: "2",
  minWidth: "[0]",
  "& [data-commit-subject]": {
    flex: "[1]",
    minWidth: "[0]",
  },
});

const commitExpandClass = css({
  flex: "none",
  border: "none",
  background: "transparent",
  color: "text.muted",
  cursor: "pointer",
  fontSize: "small",
  lineHeight: "[1]",
  paddingBlock: "0",
  paddingInline: "2",
  borderRadius: "sm",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

const commitCopyClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  verticalAlign: "middle",
  border: "none",
  background: "transparent",
  color: "inherit",
  cursor: "pointer",
  paddingBlock: "px",
  paddingInline: "1",
  borderRadius: "xs",
  lineHeight: "[1]",
  opacity: "[0.6]",
  "&:hover, &:focus-visible": {
    opacity: "[1]",
    background: "control.bg",
    color: "text",
  },
  "[data-sb-row]:hover &": {
    opacity: "[0.85]",
    "&:hover": {
      opacity: "[1]",
    },
  },
  "[data-sb-row]:focus-within &": {
    opacity: "[0.85]",
    "&:hover": {
      opacity: "[1]",
    },
  },
});

const commitBodyClass = css({
  gridColumn: "[1 / -1]",
  // Body block spacing between header sub-line and next row
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginBlockStart: "2",
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginBlockEnd: "1",
  paddingBlock: "3",
  paddingInline: "4",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline.soft",
  borderRadius: "sm",
  fontFamily: "mono",
  fontSize: "small",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  overflowWrap: "anywhere",
  color: "text",
  userSelect: "text",
  maxHeight: "[200px]",
  overflowY: "auto",
  overscrollBehavior: "contain",
});

const sinceMonoClass = css({
  fontFamily: "mono",
  color: "text.muted",
});

const prRelativeIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const commitHintWrapClass = css({
  paddingInline: "1.5",
  paddingBottom: "2",
});

const commitHintCardClass = css({
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: "3",
  paddingBlock: "4",
  paddingInline: "4",
  borderRadius: "control",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  fontSize: "caption",
  lineHeight: "[1.4]",
  color: "text.muted",
});

const commitHintTextClass = css({
  flex: "[1]",
  minWidth: "[0]",
});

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
      className={prRelativeIconClass}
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
  const countingFiles = view?.files.filter(countsForReview) ?? [];
  const reviewed = countingFiles.filter((file) => file.reviewed).length;
  const total = countingFiles.length;
  const short = last.reviewedShort;
  const retry = failed && pr && selectable !== null ? () => retryScopeView(pr, selectable) : null;
  const inert = selectable === null;
  const isSelected = !inert && scope === selectable;
  const done = total > 0 && reviewed === total;
  const reasonSuffix = shallowNote?.spinning
    ? ` — ${shallowNote.tooltip}`
    : last.baselineReason
      ? ` — ${BASELINE_REASON_TEXT[last.baselineReason]}`
      : "";
  return (
    <>
      <Tooltip
        // `by` names another of your identities whose review is the baseline
        // (spec §4), as the server sent it: it need not be in today's set (a
        // removed identity's review persists until the next lookup).
        content={`Your last review${last.by ? `, as @${last.by},` : ""} (${last.state.toLowerCase().replace("_", " ")}) was submitted ${new Date(last.submittedAt).toLocaleString()} against ${last.reviewedOid.slice(0, 7)}${reasonSuffix}`}
      >
        <li
          data-sb-row=""
          data-row-two="true"
          data-commit-row=""
          data-inert={inert ? "true" : undefined}
          data-selected={isSelected ? "true" : undefined}
          className={commitRowRecipe({ inert, selected: isSelected })}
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
          <span data-sb-lead="" className={sbLeadClass}>
            <HistoryIcon />
          </span>
          <span data-sb-name="" className={`${sbNameClass} ${commitSubjectClass}`}>
            <strong>Since my review</strong> · <span className={sinceMonoClass}>{short}</span>
            {last.baseline === "replayed" && (
              <PrRelativeIcon baseRefName={session.pr.baseRefName} />
            )}
          </span>
          {(view || shallowNote?.spinning) && (
            <span data-sb-meta="" className={sbMetaClass}>
              {view && (
                <>
                  <ChurnWidget
                    additions={view.churn.handwritten.additions + view.churn.generated.additions}
                    deletions={view.churn.handwritten.deletions + view.churn.generated.deletions}
                    breakdown={view.churn}
                  />
                  <span
                    data-sb-count=""
                    data-commit-badge=""
                    data-done={done ? "true" : undefined}
                    className={commitCountRecipe({ done })}
                  >
                    {reviewed}/{total}
                  </span>
                </>
              )}
              {shallowNote?.spinning && <Spinner size="sm" />}
            </span>
          )}
          <span data-sb-sub="" className={sbSubClass}>
            {retry ? "couldn’t load these changes — click to retry" : sinceSubLine(last)}
          </span>
        </li>
      </Tooltip>
      {isSelected && selectable !== null && <ScopeOpsSublist scope={selectable} />}
    </>
  );
};

export const CommitRail = (): ReactNode => {
  const session = useSession().data;
  const commitChecksData = useCommitChecks().data;
  const commitChecks = commitChecksData?.checks;
  const commitChecksLoading = commitChecksData?.loading === true;
  const scope = useUi((state) => state.scope);
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);
  const currentScope = scope ?? "head";
  const hasSteppedCommit = currentScope !== "head" && parseScope(currentScope)?.kind !== "since";

  useEffect(() => {
    if (hasSteppedCommit && !dismissedHints.includes("commit-stepping")) {
      dismissDiscoveryHint("commit-stepping");
    }
  }, [hasSteppedCommit, dismissedHints]);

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
  if (!session) return <ul data-commit-rail="" className={commitRailClass} />;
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
    <ul data-commit-rail="" className={commitRailClass}>
      <li data-sb-group="" className={sbGroupClass}>
        Scopes
      </li>
      <li
        data-sb-row=""
        data-row-two="true"
        data-commit-row=""
        data-selected={scope === "head" ? "true" : undefined}
        className={commitRowRecipe({ selected: scope === "head" })}
        tabIndex={0}
        onClick={() => switchScope("head")}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") switchScope("head");
        }}
      >
        <span data-sb-lead="" className={sbLeadClass}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M7.177 3.073L9.573.677A.25.25 0 0110 .854v4.792a.25.25 0 01-.427.177L7.177 3.427a.25.25 0 010-.354zM3.75 2.5a.75.75 0 100 1.5.75.75 0 000-1.5zm-2.25.75a2.25 2.25 0 113 2.122v5.256a2.251 2.251 0 11-1.5 0V5.372A2.25 2.25 0 011.5 3.25zM11 2.5h-1V4h1a1 1 0 011 1v5.628a2.251 2.251 0 101.5 0V5A2.5 2.5 0 0011 2.5zm1 10.25a.75.75 0 111.5 0 .75.75 0 01-1.5 0zM3.75 12a.75.75 0 100 1.5.75.75 0 000-1.5z" />
          </svg>
        </span>
        <span data-sb-name="" className={`${sbNameClass} ${commitSubjectClass}`}>
          <strong>All changes</strong>
        </span>
        <span
          data-sb-count=""
          data-commit-badge=""
          data-done={allDone ? "true" : undefined}
          className={commitCountRecipe({ done: allDone })}
        >
          {summary.reviewed}/{summary.total}
        </span>
        <span data-sb-sub="" className={sbSubClass}>
          cumulative diff at head
        </span>
      </li>
      {scope === "head" && <ScopeOpsSublist scope="head" />}
      <SinceReviewEntry session={session} scope={scope} />
      <li data-sb-group="" className={sbGroupClass}>
        Commits
      </li>
      {shouldShowCommitSteppingHint({
        commitCount: commits.length,
        scope: currentScope,
        dismissedHints,
        hasSteppedCommit,
        showDiscoveryHints,
      }) && (
        <li data-discovery-hint="commit-stepping" className={commitHintWrapClass}>
          <div className={commitHintCardClass}>
            <span className={commitHintTextClass}>
              <Text as="strong" size="caption" weight="semibold">
                Review commit by commit:
              </Text>{" "}
              step with <Kbd>{shortcutText("pr.nextScope")}</Kbd> — untouched files stay reviewed in
              All changes.
            </span>
            <IconButton
              variant="ghost"
              size="xs"
              aria-label="Dismiss commit stepping tip"
              onClick={() => dismissDiscoveryHint("commit-stepping")}
              icon={<X size={12} aria-hidden="true" />}
            />
          </div>
        </li>
      )}
      {session.commitsLoading && (
        <li data-dir-label="" className={sbDirLabelClass}>
          <LoadingLine text="Loading more commits…" size="sm" inline />
        </li>
      )}
      {!session.commitsLoading &&
        commits.length > 0 &&
        typeof session.commitsTotal === "number" &&
        commits.length < session.commitsTotal && (
          <li data-dir-label="" className={sbDirLabelClass}>
            GitHub lists {commits.length} of {session.commitsTotal} commits
          </li>
        )}
      {commitChecksLoading && (
        <li data-dir-label="" className={sbDirLabelClass}>
          <LoadingLine text="Loading more checks…" size="sm" inline />
        </li>
      )}
      {commits.map((commit, index) => {
        const shallow = shallowNoteOf(
          commit.baseline === "approximate" ? commit.baselineReason : undefined,
          cloneState,
          isCloneManaged,
          baseRefName,
        );
        const done = commit.reviewedCount === commit.fileCount && commit.fileCount > 0;
        const hasBody = commit.body.length > 0;
        const isExpanded = expanded.has(commit.oid);
        const fullMessage = hasBody ? `${commit.subject}\n\n${commit.body}` : commit.subject;
        const inRange = span !== null && index >= span.from && index <= span.to;
        const isSelected = scope === commit.oid || inRange;
        const commitTime = commit.date ? relativeTime(commit.date) : "";
        const commitExactTime = commit.date ? exactTime(commit.date) : "";
        const showCommitOps =
          scope === commit.oid ||
          (parseScope(scope)?.kind === "range" && span !== null && index === span.to);
        return (
          <Fragment key={commit.oid}>
            <li
              data-sb-row=""
              data-row-two="true"
              data-commit-row=""
              data-expanded={isExpanded ? "true" : undefined}
              data-selected={isSelected ? "true" : undefined}
              className={commitRowRecipe({ expanded: isExpanded, selected: isSelected })}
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
              <span data-sb-lead="" className={sbLeadClass}>
                <i data-sb-commit-dot="" className={commitDotClass} />
              </span>
              <span data-sb-name="" className={`${sbNameClass} ${commitSubjectRowClass}`}>
                <Tooltip content={fullMessage}>
                  <span data-commit-subject="" className={commitSubjectClass}>
                    {commit.subject}
                  </span>
                </Tooltip>
                {commit.baseline === "replayed" && (
                  <PrRelativeIcon baseRefName={session.pr.baseRefName} />
                )}
                {hasBody && (
                  <Tooltip
                    content={isExpanded ? "Collapse commit message" : "Expand commit message"}
                  >
                    <button
                      type="button"
                      data-commit-expand=""
                      className={commitExpandClass}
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
              <span data-sb-meta="" className={sbMetaClass}>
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
                <ChecksIndicator
                  rollup={commitChecks?.[commit.oid] ?? commit.checks ?? NO_COMMIT_CHECKS}
                />
                <span
                  data-sb-count=""
                  data-commit-badge=""
                  data-done={done ? "true" : undefined}
                  className={commitCountRecipe({ done })}
                >
                  {commit.reviewedCount}/{commit.fileCount}
                </span>
              </span>
              <span data-sb-sub="" className={sbSubClass}>
                {index + 1}. {commit.short}{" "}
                <Tooltip content="Copy commit hash">
                  <button
                    type="button"
                    data-commit-copy=""
                    className={commitCopyClass}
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
                      <span data-commit-time="">{commitTime}</span>
                    </Tooltip>
                  </>
                )}
                {commit.baseline === "approximate" && (
                  <>
                    {" · "}
                    {shallow ? (
                      <span data-commit-approximate-note="">
                        <ShallowNoteText note={shallow} />
                      </span>
                    ) : (
                      <Tooltip
                        content={
                          commit.baselineReason
                            ? BASELINE_REASON_TEXT[commit.baselineReason]
                            : undefined
                        }
                      >
                        <span data-commit-approximate-note="">
                          may include changes from the base
                        </span>
                      </Tooltip>
                    )}
                  </>
                )}
              </span>
              {hasBody && isExpanded && (
                // Selecting/copying text inside the expanded body must not bubble
                // to the row's own onClick and change the commit selection.
                <pre
                  data-commit-body=""
                  className={commitBodyClass}
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  {commit.body}
                </pre>
              )}
            </li>
            {showCommitOps && <ScopeOpsSublist scope={scope} />}
          </Fragment>
        );
      })}
    </ul>
  );
};
