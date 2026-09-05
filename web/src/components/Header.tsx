import { useEffect, useRef, type ReactNode } from "react";
import type { PrLifecyclePayload } from "@purr/api-types";

import { refresh } from "../actions.ts";
import { deriveCourt } from "../lib/court.ts";
import { inboxProgress } from "../lib/inbox.ts";
import { refreshKey, useInflight } from "../lib/inflight.ts";
import { prStatusChip } from "../lib/prState.ts";
import { pendingCommentCount } from "../lib/threads.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { useIsTruncated } from "../lib/useIsTruncated.ts";
import { useChecks, useNotes, useReview, useSession, useStatus } from "../queries.ts";
import { prTabKey, setProgressMode, toast, toggleInbox, useUi } from "../store.ts";
import { AssigneeStrip } from "./AssigneeStrip.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnIndicator } from "./ChurnIndicator.tsx";
import { HistoryIndicator } from "./HistoryIndicator.tsx";
import { ConversationToggle } from "./ConversationPane.tsx";
import { CourtIndicator } from "./CourtIndicator.tsx";
import { HeaderSettingsSlot } from "./HeaderSettingsSlot.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import {
  CodeIcon,
  FileIcon,
  InboxIcon,
  NoteIcon,
  SearchIcon,
  SizeIcon,
  SyncIcon,
} from "./icons.tsx";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { ReviewStatusPill } from "./ReviewStatusPill.tsx";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** The Inbox button's accessible name: the bare word when there's nothing
 * unresolved, or the count folded IN (not just left to a sighted-only pill)
 * when there is — `aria-label` replaces the button's whole subtree as far
 * as assistive tech is concerned, so the count has to be part of the
 * label itself, not just the `.pill` badge next to the icon. */
const inboxAriaLabel = (unresolvedCount: number): string =>
  unresolvedCount > 0 ? `Inbox, ${unresolvedCount} unresolved` : "Inbox";

/** Same reasoning as `inboxAriaLabel` for the Notes button's count. */
const notesAriaLabel = (noteCount: number): string =>
  noteCount > 0 ? `Notes, ${noteCount}` : "Notes";

/** The Refresh button's tooltip, differentiating new commits from other PR
 * activity. The button's accessible name stays the short "Refresh" /
 * "Refreshing…" (see `refreshLabel` below) — this longer, situational
 * message lives in the tooltip only. */
const refreshTitle = (status: { changed: boolean; headMoved: boolean } | undefined): string => {
  if (status?.headMoved) return "New commits upstream — click to refresh (R)";
  if (status?.changed) return "PR updated upstream — click to refresh (R)";
  return "Re-fetch the PR (R)";
};

/**
 * The status chip's tooltip (#9 of the design spec, §5.1): who merged this
 * PR, into what, and when (with the merge commit's short oid linked) for a
 * merged PR; a bare "Closed · Nd ago" for one closed without merging;
 * `null` for draft/open — the chip's own text already says everything there
 * is to say. `repoUrl` is null when the session hasn't resolved a PR URL
 * (never happens once `pr` exists, but keeps this pure and total).
 */
export const lifecycleTooltip = (
  lifecycle: PrLifecyclePayload,
  kind: string,
  repoUrl: string | null,
): ReactNode | null => {
  if (kind === "merged" && lifecycle.merged) {
    const { by, at, commitOid, into } = lifecycle.merged;
    return (
      <>
        Merged by {by ?? "someone"} into <code>{into}</code> · {relativeTime(at)} ({exactTime(at)})
        {commitOid &&
          (repoUrl ? (
            <>
              {" · "}
              <a href={`${repoUrl}/commit/${commitOid}`} target="_blank" rel="noreferrer">
                <code>{commitOid.slice(0, 7)}</code>
              </a>
            </>
          ) : (
            <>
              {" · "}
              <code>{commitOid.slice(0, 7)}</code>
            </>
          ))}
      </>
    );
  }
  if (kind === "closed" && lifecycle.closedAt) {
    return <>Closed · {relativeTime(lifecycle.closedAt)}</>;
  }
  return null;
};

export const Header = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const notes = useNotes().data;
  const status = useStatus().data;
  // `session.pr` already carries the checks/reviewers computed at session-
  // build time (see `prInfo` in src/server.ts); this poller-backed query
  // takes over once it lands — the same "session seeds the first paint,
  // then the poll refreshes it" pattern `useStatus` already uses.
  const checks = useChecks().data;
  const activeRef = useUi((state) => state.pr);
  const notesPanelOpen = useUi((state) => state.notesPanelOpen);
  const searchPanelOpen = useUi((state) => state.searchPanelOpen);
  const inboxOpen = useUi((state) => state.inboxOpen);
  const progressMode = useUi((state) => state.progressMode);
  const unresolvedCount = review ? inboxProgress(review.threads).unresolved : 0;
  // A refresh rebuilds the whole session server-side — the slowest action in the
  // app, and the one most likely to be clicked twice.
  const refreshing = useInflight(activeRef ? refreshKey(activeRef) : null);
  const pr = session?.pr;
  const summary = session?.summary;
  const pendingCount = review ? pendingCommentCount(review.threads) : 0;
  const noteCount = notes?.notes.length ?? 0;

  let progressTooltip = "Files reviewed at head";
  let progressPercent = 0;
  let progressLabel = progressMode === "files" ? "0 / 0" : "0%";
  if (summary) {
    if (progressMode === "size-excl-generated") {
      progressTooltip = "Cumulative diff size reviewed (excluding generated code)";
      progressPercent = summary.sizeExcludingGenerated.total
        ? (summary.sizeExcludingGenerated.reviewed / summary.sizeExcludingGenerated.total) * 100
        : 0;
      const isComplete =
        summary.sizeExcludingGenerated.total > 0 &&
        summary.sizeExcludingGenerated.reviewed === summary.sizeExcludingGenerated.total;
      progressLabel = isComplete ? "100%" : `${Math.floor(progressPercent)}%`;
    } else if (progressMode === "size") {
      progressTooltip = "Cumulative diff size reviewed";
      progressPercent = summary.size.total ? (summary.size.reviewed / summary.size.total) * 100 : 0;
      const isComplete = summary.size.total > 0 && summary.size.reviewed === summary.size.total;
      progressLabel = isComplete ? "100%" : `${Math.floor(progressPercent)}%`;
    } else {
      progressTooltip = "Files reviewed at head";
      progressPercent = summary.total ? (summary.reviewed / summary.total) * 100 : 0;
      progressLabel = `${summary.reviewed} / ${summary.total}`;
    }
  }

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
  // The status chip prefers the poller-refreshed state (GET checks rides the
  // same 60s server-side poll as the CI rollup), so a PR merged or closed
  // while it's open in a tab flips the chip without a full session refresh.
  const stateChip = pr
    ? prStatusChip(checks?.prState ?? pr.state, checks?.isDraft ?? pr.isDraft)
    : null;
  // Shared by the reviewer/assignee strips below: GitHub 422s a reviewer-
  // request or assignee mutation on a PR that's no longer OPEN, and an
  // unknown viewer (session built offline — `session.viewerLogin` never
  // resolved) can't safely be told apart from the reviewer/assignee they'd
  // be acting on. Same policy the re-request button already applied to
  // itself; this extends it to add/remove too, and to assignees.
  const viewerLogin = session?.viewerLogin ?? null;
  const effectivePrState = pr ? (checks?.prState ?? pr.state) : null;
  const reviewManagementLocked =
    viewerLogin === null || effectivePrState === "MERGED" || effectivePrState === "CLOSED";
  // F9 (adversarial review): GitHub's `reviewDecision` can still read
  // REVIEW_REQUIRED on a MERGED/CLOSED PR (stale branch-protection state)
  // or a draft (protection doesn't apply, but GitHub reports it anyway) —
  // passed to `ReviewStatusPill` so its popover's "GitHub: review
  // required" line doesn't render on either.
  const effectiveIsDraft = pr ? (checks?.isDraft ?? pr.isDraft) : false;
  const reviewRequiredApplies =
    effectivePrState !== "MERGED" && effectivePrState !== "CLOSED" && !effectiveIsDraft;
  const refreshLabel = refreshing ? "Refreshing…" : "Refresh";
  // Gates the title tooltip to actually-truncated titles only (see the hook's doc).
  const [titleRef, titleTruncated] = useIsTruncated();
  const repoUrl = pr?.url.replace(/\/pull\/\d+.*$/, "") ?? null;
  const stateChipTooltip =
    pr && stateChip
      ? lifecycleTooltip(checks?.lifecycle ?? pr.lifecycle, stateChip.kind, repoUrl)
      : null;
  return (
    <header className="topbar">
      {/* Row 1: status + title (ellipsis, shrinks) + the settings slot,
          always on one line — the title is the only thing here that
          shrinks; the chip and the slot are `flex: none`. */}
      <div className="topbar-identity">
        {stateChip &&
          (stateChipTooltip ? (
            <Tooltip content={stateChipTooltip}>
              {/* F8 (adversarial review): a bare `<span>` gets no
                  focus/tabIndex wiring from `<Tooltip>` (that only happens
                  for a natively-focusable child, or one already carrying an
                  explicit `tabIndex`) — the merged-by details were
                  mouse-only. Same fix as `CourtIndicator`'s sibling chip. */}
              <span className={`chip pr-state-chip pr-state-${stateChip.kind}`} tabIndex={0}>
                {stateChip.label}
              </span>
            </Tooltip>
          ) : (
            <span className={`chip pr-state-chip pr-state-${stateChip.kind}`}>
              {stateChip.label}
            </span>
          ))}
        {pr ? (
          titleTruncated ? (
            <Tooltip content={pr.title}>
              <a ref={titleRef} className="pr-title" href={pr.url} target="_blank" rel="noreferrer">
                <span className="pr-number">#{pr.number}</span>
                <span className="pr-title-text">{pr.title}</span>
              </a>
            </Tooltip>
          ) : (
            <a ref={titleRef} className="pr-title" href={pr.url} target="_blank" rel="noreferrer">
              <span className="pr-number">#{pr.number}</span>
              <span className="pr-title-text">{pr.title}</span>
            </a>
          )
        ) : (
          <span className="pr-title" role="status" aria-live="polite">
            <span className="pr-number">#—</span>
            <span className="pr-title-text">
              <Spinner size="sm" />
              Loading…
            </span>
          </span>
        )}
        <HeaderSettingsSlot />
      </div>
      {/* Row 2: the "Inbox line" — author/branch/churn/status meta on the
          left (a plain flex container other work drops indicators into),
          progress + icon actions + the primary Review button on the right. */}
      <div className="topbar-row2">
        <div className="pr-meta">
          {pr && (
            <>
              {pr.author ? (
                <UserHoverTrigger
                  login={pr.author}
                  kind={pr.authorIsBot ? "bot" : undefined}
                  url={pr.authorUrl}
                  className="pr-author"
                >
                  {pr.author}
                </UserHoverTrigger>
              ) : (
                <span>unknown</span>
              )}
              <span className="chip">
                {pr.headRefName} → {pr.baseRefName}
              </span>
              {session?.churn && <ChurnIndicator churn={session.churn} />}
              {/* Hidden entirely for a complete clone, which is the normal
                  case — see `HistoryIndicator`'s own doc. */}
              <HistoryIndicator />
              <ChecksIndicator rollup={checks?.checks ?? pr.checks} />
              <ReviewStatusPill
                review={checks?.review ?? pr.review}
                viewerLogin={viewerLogin}
                authorLogin={pr.author ?? null}
                locked={reviewManagementLocked}
                reviewRequiredApplies={reviewRequiredApplies}
              />
              {/* Immediately after the pill (§3.5): "what reviewers said → so
                  whose move". `deriveCourt` also wants the review-payload's
                  unresolved threads, which only `useReview` (not the 60s
                  poll) carries — and F4 (adversarial review): rendering
                  before that query resolves fed `deriveCourt` an empty
                  `threads: []` it can't tell apart from "genuinely no
                  unresolved threads," so the chip flashed whatever verdict
                  R1-R7 land on (often "your court") and then flipped to
                  R8's thread-aware one the instant `useReview` landed. Held
                  until `review` has actually loaded rather than guessed at. */}
              {review && (
                <CourtIndicator
                  verdict={deriveCourt({
                    review: checks?.review ?? pr.review,
                    prState: checks?.prState ?? pr.state,
                    isDraft: checks?.isDraft ?? pr.isDraft,
                    lifecycle: checks?.lifecycle ?? pr.lifecycle,
                    threads: review.threads,
                    author: pr.author ?? "",
                    viewerLogin,
                  })}
                />
              )}
              <AssigneeStrip
                assignees={checks?.assignees ?? pr.assignees}
                locked={reviewManagementLocked}
              />
            </>
          )}
          <OfflineIndicator />
        </div>
        <div className="topbar-actions">
          <div className="progress-group">
            <Tooltip content={progressTooltip}>
              <div className="progress">
                <div className="progress-bar">
                  <span style={{ width: `${progressPercent}%` }} />
                </div>
                <span className="progress-label">{progressLabel}</span>
              </div>
            </Tooltip>
            <div className="tree-toggle" role="group" aria-label="Progress mode">
              <Tooltip content="Show by file count">
                <button
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={progressMode === "files"}
                  aria-label="Show by file count"
                  onClick={() => setProgressMode("files")}
                >
                  <FileIcon />
                </button>
              </Tooltip>
              <Tooltip content="Show by diff size">
                <button
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={progressMode === "size"}
                  aria-label="Show by diff size"
                  onClick={() => setProgressMode("size")}
                >
                  <SizeIcon />
                </button>
              </Tooltip>
              <Tooltip content="Show by diff size (excluding generated code)">
                <button
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={progressMode === "size-excl-generated"}
                  aria-label="Show by diff size (excluding generated code)"
                  onClick={() => setProgressMode("size-excl-generated")}
                >
                  <CodeIcon />
                </button>
              </Tooltip>
            </div>
          </div>
          <ConversationToggle />
          <Tooltip content="Review inbox — respond to feedback thread by thread (i)">
            <button
              className="btn btn-icon-btn btn-toggle"
              aria-pressed={inboxOpen}
              aria-label={inboxAriaLabel(unresolvedCount)}
              onClick={toggleInbox}
            >
              <InboxIcon />
              {unresolvedCount > 0 && <span className="pill">{unresolvedCount}</span>}
            </button>
          </Tooltip>
          <Tooltip content="Notes">
            <button
              className="btn btn-icon-btn btn-toggle"
              aria-pressed={notesPanelOpen}
              aria-label={notesAriaLabel(noteCount)}
              onClick={() => useUi.setState((state) => ({ notesPanelOpen: !state.notesPanelOpen }))}
            >
              <NoteIcon />
              {noteCount > 0 && <span className="pill">{noteCount}</span>}
            </button>
          </Tooltip>
          <Tooltip content="Search the PR diff or repo (s)">
            <button
              className="btn btn-icon-btn btn-toggle"
              aria-pressed={searchPanelOpen}
              aria-label="Search"
              onClick={() =>
                useUi.setState((state) => ({ searchPanelOpen: !state.searchPanelOpen }))
              }
            >
              <SearchIcon />
            </button>
          </Tooltip>
          <Tooltip content={refreshTitle(status)}>
            <button
              className={`btn btn-icon-btn${refreshing ? " btn-icon-spinning" : ""}`}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              aria-label={refreshLabel}
              onClick={() => void refresh()}
            >
              <SyncIcon />
              {status?.changed && <span className="refresh-dot" aria-hidden="true" />}
            </button>
          </Tooltip>
          <Tooltip content="Submit review (⌘↵)">
            <button
              className="btn btn-primary"
              onClick={() => useUi.setState({ drawerOpen: true })}
            >
              Review
              {pendingCount > 0 && (
                <Tooltip content="Unsubmitted pending comments">
                  <span className="pill">{pendingCount}</span>
                </Tooltip>
              )}
            </button>
          </Tooltip>
        </div>
      </div>
    </header>
  );
};
