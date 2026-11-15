import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, PenLine } from "lucide-react";
import type { PrIdentity, PrLifecyclePayload, PrRefPayload } from "@purr/api-types";

import { refresh, openPr, openPrBackground, returnToPrReview } from "../actions.ts";
import { deriveCourt } from "../lib/court.ts";
import { flushActiveDrafts, resolveDrafts } from "../lib/drafts.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { samePrRef } from "../lib/hash.ts";
import { rebaseStackKey, refreshKey, updateBranchKey, useInflight } from "../lib/inflight.ts";
import { prStatusChip } from "../lib/prState.ts";
import { stackChipLabel } from "../lib/stackLayers.ts";
import { mergedIntoLabel } from "../lib/tabIdentity.ts";
import { pendingCommentCount } from "../lib/threads.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { useIsTruncated } from "../lib/useIsTruncated.ts";
import {
  useAuth,
  useBoot,
  useCheckAnnotations,
  useChecks,
  useCommitDetail,
  useReview,
  useSession,
  useStatus,
} from "../queries.ts";
import {
  openExclusiveModal,
  prTabKey,
  setProgressMode,
  setSessionsMenuOpen,
  setView,
  showLanding,
  toast,
  toggleConversation,
  toggleSidebar,
  useUi,
} from "../store.ts";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { ChurnIndicator } from "./ChurnIndicator.tsx";
import { ChangedSinceNotice } from "./ChangedSinceNotice.tsx";
import { CourtIndicator } from "./CourtIndicator.tsx";
import { conversationAriaLabel } from "./ConversationPane.tsx";
import { HeaderSettingsSlot } from "./HeaderSettingsSlot.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import {
  BrowseIcon,
  CommentDiscussionIcon,
  SearchIcon,
  SidebarIcon,
  SplitViewIcon,
  SyncIcon,
  UnifiedViewIcon,
} from "./icons.tsx";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { PrDetailsPopover } from "./PrDetailsPopover.tsx";
import { SessionsMenu } from "./SessionsMenu.tsx";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { useElsewhere, type ElsewhereNotice } from "../queries/snapshot.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { isMacDesktopShell } from "../lib/shell.ts";
import { cx } from "../lib/cx.ts";
import styles from "./Toolbar.module.css";

/**
 * The Refresh button's tooltip, differentiating new commits from other PR
 * activity. The button's accessible name stays the short "Refresh" /
 * "Refreshing…" — this longer, situational message lives in the tooltip only.
 */
export const refreshTitle = (
  status: { changed: boolean; headMoved: boolean; baseMoved: boolean } | undefined,
  elsewhereNotice?: ElsewhereNotice | null,
): string => {
  if (elsewhereNotice) return SNAPSHOT_CHANGED_NOTICE;
  if (status?.headMoved) return "New commits upstream — click to refresh";
  if (status?.baseMoved) return "PR retargeted upstream — click to refresh";
  if (status?.changed) return "PR updated upstream — click to refresh";
  return "Re-fetch the PR";
};

/**
 * The status chip's tooltip: who merged this PR, into what, and when (with
 * the merge commit's short oid linked) for a merged PR; a bare "Closed · Nd ago"
 * for one closed without merging; null for draft/open.
 */
export const lifecycleTooltip = (
  lifecycle: PrLifecyclePayload,
  kind: string,
  repoUrl: string | null,
  mergedInto: string | null,
): ReactNode | null => {
  if (kind === "merged" && lifecycle.merged) {
    const { by, at, commitOid } = lifecycle.merged;
    const into = mergedInto ?? lifecycle.merged.into;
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

const handleOpenLayer = (
  layerTargetRef: PrRefPayload,
  identity: PrIdentity,
  activate: boolean,
): void => {
  if (activate) openPr(layerTargetRef, identity);
  else openPrBackground(layerTargetRef, identity);
};

export interface ToolbarProps {}

export const Toolbar = (_props: ToolbarProps = {}): ReactNode => {
  const session = useSession().data;
  const checkAnnotations = useCheckAnnotations("head").data;
  const review = useReview().data;
  const status = useStatus().data;
  const checks = useChecks().data;
  const activeRef = useUi((state) => state.pr);
  const elsewhereNotice = useElsewhere(activeRef);
  const sidebarOpen = useUi((state) => state.sidebarOpen);
  const view = useUi((state) => state.view);
  const inspectorOpen = useUi((state) => state.inspector.open);
  const inspectorTab = useUi((state) => state.inspector.tab);
  const searchPanelOpen = useUi((state) => state.searchPanelOpen);
  const progressMode = useUi((state) => state.progressMode);
  const lastReviewRef = useUi((state) => state.lastReviewRef);
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);

  const refreshing = useInflight(activeRef ? refreshKey(activeRef) : null);
  const updatingBranch = useInflight(activeRef ? updateBranchKey(activeRef) : null);
  const rebasingStack = useInflight(activeRef ? rebaseStackKey(activeRef) : null);
  const syncingOwnHead = refreshing || updatingBranch || rebasingStack;
  const pr = session?.pr;
  const summary = session?.summary;
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const pendingCount = review?.threads ? pendingCommentCount(review.threads) : 0;
  const draftCount = useMemo(
    () => resolveDrafts(drafts, review ?? undefined, session ?? undefined, scope, draftMeta).length,
    [drafts, draftMeta, review, session, scope],
  );
  const conversationCount = review?.conversation?.length ?? 0;

  // Progress computation
  let progressTooltip = "Files reviewed at head";
  let progressPercent = 0;
  let progressLabel = progressMode === "files" ? "0 / 0" : "0%";
  if (summary) {
    if (progressMode === "size-excl-generated") {
      progressTooltip =
        "Share of human-written changed code reviewed (generated files count toward neither side)";
      progressPercent = summary.sizeExcludingGenerated.total
        ? (summary.sizeExcludingGenerated.reviewed / summary.sizeExcludingGenerated.total) * 100
        : 0;
      const isComplete =
        summary.sizeExcludingGenerated.total > 0 &&
        summary.sizeExcludingGenerated.reviewed === summary.sizeExcludingGenerated.total;
      progressLabel = isComplete ? "100%" : `${Math.floor(progressPercent)}%`;
    } else if (progressMode === "size") {
      progressTooltip = "Share of all changed code reviewed (including generated files)";
      progressPercent = summary.size.total ? (summary.size.reviewed / summary.size.total) * 100 : 0;
      const isComplete = summary.size.total > 0 && summary.size.reviewed === summary.size.total;
      progressLabel = isComplete ? "100%" : `${Math.floor(progressPercent)}%`;
    } else {
      progressTooltip = "Files reviewed at head";
      progressPercent = summary.total ? (summary.reviewed / summary.total) * 100 : 0;
      progressLabel = `${summary.reviewed} / ${summary.total}`;
    }
  }

  // Toasts once per (PR, drift) pair — suppressed while Purr's own branch
  // update, stack rebase, or session refresh is actively syncing the new head
  // (residual drift if a refresh fails still notifies once `syncingOwnHead` clears).
  const notifiedDrift = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!activeRef || syncingOwnHead || (!status?.headMoved && !status?.baseMoved)) return;
    const key = `${prTabKey(activeRef)}:${status.updatedAt}`;
    if (notifiedDrift.current.has(key)) return;
    notifiedDrift.current.add(key);
    toast(status.headMoved ? "New commits on this PR — refresh" : "PR retargeted — refresh");
  }, [activeRef, syncingOwnHead, status?.headMoved, status?.baseMoved, status?.updatedAt]);

  const boot = useBoot(false).data;
  const auth = useAuth().data;
  const host =
    (activeRef && "host" in activeRef && typeof activeRef.host === "string"
      ? activeRef.host
      : undefined) ??
    boot?.host ??
    null;
  const activeIdentity = activeRef ? identities[prTabKey(activeRef)] : undefined;
  const effectivePrState = checks?.prState ?? activeIdentity?.state ?? pr?.state ?? null;
  const effectiveIsDraft = checks?.isDraft ?? activeIdentity?.isDraft ?? pr?.isDraft ?? false;
  const effectiveTitle = activeIdentity?.title ?? pr?.title ?? null;
  const repoLabel = session?.repo ?? (activeRef ? `${activeRef.owner}/${activeRef.repo}` : "");
  const repoUrl =
    pr?.url.replace(/\/pull\/\d+.*$/, "") ??
    (host && activeRef ? `https://${host}/${activeRef.owner}/${activeRef.repo}` : null);
  const prUrl =
    pr?.url ??
    (host && activeRef
      ? `https://${host}/${activeRef.owner}/${activeRef.repo}/pull/${activeRef.number}`
      : null);
  const displayNumber = pr?.number ?? (effectiveTitle ? activeRef?.number : null);

  const stateChip = effectivePrState ? prStatusChip(effectivePrState, effectiveIsDraft) : null;

  const viewerLogin = session?.viewerLogin ?? null;
  const reviewManagementLocked =
    viewerLogin === null || effectivePrState === "MERGED" || effectivePrState === "CLOSED";
  const reviewRequiredApplies =
    effectivePrState !== "MERGED" && effectivePrState !== "CLOSED" && !effectiveIsDraft;
  const refreshLabel = refreshing ? "Refreshing…" : "Refresh";

  const [titleRef, titleTruncated] = useIsTruncated();
  const lifecycle = checks?.lifecycle ?? pr?.lifecycle;
  const stateChipTooltip =
    stateChip && lifecycle
      ? lifecycleTooltip(
          lifecycle,
          stateChip.kind,
          repoUrl,
          mergedIntoLabel(lifecycle, activeIdentity?.stack),
        )
      : null;

  const stack = activeIdentity?.stack;
  const openKeys = useMemo(() => new Set(tabs.map(prTabKey)), [tabs]);

  const courtVerdict = useMemo(() => {
    if (!pr || !review) return null;
    return deriveCourt({
      review: checks?.review ?? pr.review,
      prState: checks?.prState ?? pr.state,
      isDraft: checks?.isDraft ?? pr.isDraft,
      lifecycle: checks?.lifecycle ?? pr.lifecycle,
      threads: review.threads,
      author: pr.author ?? "",
      viewerLogin,
    });
  }, [checks, pr, review, viewerLogin]);

  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    setDetailsOpen(false);
  }, [activeRef]);

  useEffect(() => {
    if (detailsOpen) setSessionsMenuOpen(false);
  }, [detailsOpen]);

  useEffect(() => {
    if (!detailsOpen) return undefined;
    return pushDismissible(() => setDetailsOpen(false));
  }, [detailsOpen]);

  const cycleProgressMode = (): void => {
    if (progressMode === "files") setProgressMode("size");
    else if (progressMode === "size") setProgressMode("size-excl-generated");
    else setProgressMode("files");
  };

  const progressElement = (
    <div className={cx("tb-progress-group", styles["tb-progress-group"])}>
      <Tooltip content={`${progressTooltip} (click to cycle mode)`}>
        <button
          type="button"
          className={cx("tb-progress-btn", styles["tb-progress-btn"])}
          aria-label={progressTooltip}
          onClick={cycleProgressMode}
        >
          <span className="progress-bar tb-progress-bar">
            <span style={{ width: `${progressPercent}%` }} />
          </span>
          <span className={cx("tb-progress-label progress-label", styles["tb-progress-label"])}>
            {progressLabel}
          </span>
        </button>
      </Tooltip>
      <ChangedSinceNotice />
    </div>
  );

  const activeCommit = useUi((state) => state.activeCommit);
  const commitDetail = useCommitDetail(
    activeCommit?.owner ?? "",
    activeCommit?.repo ?? "",
    activeCommit?.oid ?? null,
    activeCommit !== null,
  );

  const macDragToolbar = isMacDesktopShell() ? { "data-tauri-drag-region": "deep" } : {};
  const macNoDrag = isMacDesktopShell() ? { "data-tauri-drag-region": "false" } : {};

  if (auth?.state === "signed-out") {
    return (
      <header
        className={cx(
          "tb-toolbar tb-toolbar-browse",
          styles["tb-toolbar"],
          styles["tb-toolbar-browse"],
        )}
        data-toolbar=""
        {...macDragToolbar}
        aria-label="Toolbar"
      >
        <div className={cx("tb-lead", styles["tb-lead"])} />
        <div className={cx("tb-trail", styles["tb-trail"])}>
          <HeaderSettingsSlot />
        </div>
      </header>
    );
  }

  if (activeCommit !== null) {
    const returnTarget =
      lastReviewRef && tabs.some((tab) => samePrRef(tab, lastReviewRef))
        ? lastReviewRef
        : (tabs[0] ?? null);
    const returnIdentity = returnTarget ? identities[prTabKey(returnTarget)] : undefined;
    const returnTitle = returnIdentity?.title;
    const returnTargetName = returnTarget
      ? `${returnTarget.owner}/${returnTarget.repo}#${returnTarget.number}`
      : "";
    const returnTooltip = returnTarget
      ? returnTitle
        ? `${returnTargetName} — ${returnTitle}`
        : returnTargetName
      : "";
    const returnLabel = returnTarget ? `Return to PR #${returnTarget.number}` : "Return to PR";

    return (
      <header
        className={cx("tb-toolbar", styles["tb-toolbar"])}
        data-toolbar=""
        {...macDragToolbar}
        aria-label="Toolbar"
      >
        <div className={cx("tb-lead", styles["tb-lead"])}>
          {returnTarget && (
            <Tooltip
              content={returnTooltip ? `Return to review: ${returnTooltip}` : "Return to review"}
            >
              <button
                type="button"
                className={cx(
                  "btn tb-btn tb-btn-return",
                  styles["tb-btn"],
                  styles["tb-btn-return"],
                )}
                aria-label={returnLabel}
                onClick={returnToPrReview}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                {returnLabel}
              </button>
            </Tooltip>
          )}
        </div>

        <div className={cx("tb-centre", styles["tb-centre"])}>
          <div
            className={cx(
              "tb-capsule tb-capsule-commit",
              styles["tb-capsule"],
              styles["tb-capsule-commit"],
            )}
          >
            <span
              className={cx("pr-title tb-title", styles["pr-title"], styles["tb-title"])}
              {...macNoDrag}
            >
              <span className={cx("pr-number", styles["pr-number"])}>
                @{activeCommit.oid.slice(0, 7)}
              </span>
              <span className={cx("pr-title-text", styles["pr-title-text"])}>
                {commitDetail.data ? (
                  commitDetail.data.subject
                ) : (
                  <>
                    <Spinner size="sm" />
                    Loading…
                  </>
                )}
              </span>
            </span>
            {commitDetail.data?.author && (
              <span
                className={cx("pr-author tb-author", styles["pr-author"], styles["tb-author"])}
                {...macNoDrag}
              >
                {commitDetail.data.author}
              </span>
            )}
          </div>
        </div>

        <div className={cx("tb-sessions-slot", styles["tb-sessions-slot"])}>
          <SessionsMenu variant="capsule" onOpen={() => setDetailsOpen(false)} />
        </div>

        <div className={cx("tb-trail", styles["tb-trail"])}>
          {/* Unified/Split segmented control (v) */}
          <span
            className={cx("tb-seg", styles["tb-seg"])}
            role="group"
            aria-label="View mode"
            {...macNoDrag}
          >
            <Tooltip content={withShortcut("Unified view", "pr.toggleView")}>
              <button
                type="button"
                className={view === "unified" ? "on" : ""}
                aria-pressed={view === "unified"}
                aria-label="Unified view"
                onClick={() => setView("unified")}
              >
                <UnifiedViewIcon />
              </button>
            </Tooltip>
            <Tooltip content={withShortcut("Split view", "pr.toggleView")}>
              <button
                type="button"
                className={view === "split" ? "on" : ""}
                aria-pressed={view === "split"}
                aria-label="Split view"
                onClick={() => setView("split")}
              >
                <SplitViewIcon />
              </button>
            </Tooltip>
          </span>
          <Tooltip content={withShortcut("Open a pull request", "global.finder")}>
            <button
              type="button"
              className={cx("btn btn-icon-btn tb-btn", styles["tb-btn"])}
              aria-label="Open a pull request"
              onClick={() => openExclusiveModal("selector")}
            >
              <SearchIcon />
            </button>
          </Tooltip>
          <HeaderSettingsSlot />
        </div>
      </header>
    );
  }

  if (activeRef === null) {
    const returnTarget =
      lastReviewRef && tabs.some((tab) => samePrRef(tab, lastReviewRef)) ? lastReviewRef : null;
    const returnIdentity = returnTarget ? identities[prTabKey(returnTarget)] : undefined;
    const returnTitle = returnIdentity?.title;
    const returnTargetName = returnTarget
      ? `${returnTarget.owner}/${returnTarget.repo}#${returnTarget.number}`
      : "";
    const returnTooltip = returnTarget
      ? returnTitle
        ? `${returnTargetName} — ${returnTitle}`
        : returnTargetName
      : "";
    const returnAriaLabel = returnTarget
      ? `Return to review: ${returnTooltip}`
      : "Return to review";

    return (
      <header
        className={cx(
          "tb-toolbar tb-toolbar-browse",
          styles["tb-toolbar"],
          styles["tb-toolbar-browse"],
        )}
        data-toolbar=""
        {...macDragToolbar}
        aria-label="Toolbar"
      >
        <div className={cx("tb-lead", styles["tb-lead"])}>
          <h1 className={cx("tb-browse-heading", styles["tb-browse-heading"])} tabIndex={-1}>
            Browse
          </h1>
          {returnTarget && (
            <Tooltip content={returnTooltip}>
              <button
                type="button"
                className={cx(
                  "btn tb-btn tb-btn-return",
                  styles["tb-btn"],
                  styles["tb-btn-return"],
                )}
                aria-label={returnAriaLabel}
                onClick={() => openPr(returnTarget)}
              >
                Return to review
              </button>
            </Tooltip>
          )}
        </div>
        <div className={cx("tb-sessions-slot", styles["tb-sessions-slot"])}>
          <SessionsMenu variant="browse" onOpen={() => setDetailsOpen(false)} />
        </div>
        <div className={cx("tb-trail", styles["tb-trail"])}>
          <Tooltip content={withShortcut("Open a pull request", "global.finder")}>
            <button
              type="button"
              className={cx("btn btn-icon-btn tb-btn", styles["tb-btn"])}
              aria-label="Open a pull request"
              onClick={() => openExclusiveModal("selector")}
            >
              <SearchIcon />
            </button>
          </Tooltip>
          <HeaderSettingsSlot />
        </div>
      </header>
    );
  }

  const sidebarTooltip = withShortcut(
    sidebarOpen ? "Hide sidebar" : "Show sidebar",
    "pr.toggleSidebar",
  );
  const inspectorTooltip = withShortcut(
    !inspectorOpen
      ? "Show inspector"
      : inspectorTab === "convo"
        ? "Hide inspector"
        : "Switch to conversation",
    "pr.toggleConversation",
  );

  return (
    <header
      className={cx("tb-toolbar", styles["tb-toolbar"])}
      data-toolbar=""
      {...macDragToolbar}
      aria-label="Toolbar"
    >
      {/* Leading controls */}
      <div className={cx("tb-lead", styles["tb-lead"])}>
        <Tooltip content={sidebarTooltip}>
          <button
            type="button"
            id="side-toggle"
            className={cx(
              "btn btn-icon-btn btn-toggle tb-btn",
              styles["tb-btn"],
              sidebarOpen && styles["on"],
            )}
            aria-pressed={sidebarOpen}
            aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            onClick={toggleSidebar}
          >
            <SidebarIcon />
          </button>
        </Tooltip>
        <Tooltip content="Browse pull requests">
          <button
            type="button"
            className={cx("btn btn-icon-btn tb-btn", styles["tb-btn"])}
            aria-label="Browse"
            onClick={showLanding}
          >
            <BrowseIcon />
          </button>
        </Tooltip>
      </div>

      {/* Centre Activity Capsule */}
      <div className={cx("tb-centre", styles["tb-centre"])}>
        <div className={cx("tb-capsule", styles["tb-capsule"])}>
          {pr && (
            <PrDetailsPopover
              open={detailsOpen}
              onOpenChange={setDetailsOpen}
              pr={pr}
              repoLabel={repoLabel}
              repoUrl={repoUrl}
              session={session}
              review={review}
              checks={checks}
              viewerLogin={viewerLogin}
              reviewManagementLocked={reviewManagementLocked}
              reviewRequiredApplies={reviewRequiredApplies}
              stateChip={stateChip}
              stateChipTooltip={stateChipTooltip}
              progressLabel={progressLabel}
              progressTooltip={progressTooltip}
              progressPercent={progressPercent}
              cycleProgressMode={cycleProgressMode}
              activeRef={activeRef ?? undefined}
              stack={stack}
              stackAsOf={activeIdentity?.asOf}
              openKeys={openKeys}
              onOpenLayer={handleOpenLayer}
            />
          )}

          {stateChip &&
            (stateChipTooltip ? (
              <Tooltip content={stateChipTooltip}>
                <span
                  className={`chip pr-state-chip pr-state-${stateChip.kind}`}
                  tabIndex={0}
                  {...macNoDrag}
                >
                  {stateChip.label}
                </span>
              </Tooltip>
            ) : (
              <span className={`chip pr-state-chip pr-state-${stateChip.kind}`} {...macNoDrag}>
                {stateChip.label}
              </span>
            ))}

          {stack && (
            <button type="button" className="chip stack-chip" onClick={() => setDetailsOpen(true)}>
              {stackChipLabel(stack)}
            </button>
          )}

          {effectiveTitle ? (
            prUrl ? (
              titleTruncated ? (
                <Tooltip content={effectiveTitle}>
                  <a
                    ref={titleRef}
                    className={cx("pr-title tb-title", styles["pr-title"], styles["tb-title"])}
                    href={prUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {repoLabel ? (
                      <span className={cx("pr-repo-muted", styles["pr-repo-muted"])}>
                        {repoLabel}{" "}
                      </span>
                    ) : null}
                    <span className={cx("pr-number", styles["pr-number"])}>#{displayNumber}</span>
                    <span className={cx("pr-title-text", styles["pr-title-text"])}>
                      {effectiveTitle}
                    </span>
                  </a>
                </Tooltip>
              ) : (
                <a
                  ref={titleRef}
                  className={cx("pr-title tb-title", styles["pr-title"], styles["tb-title"])}
                  href={prUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {repoLabel ? (
                    <span className={cx("pr-repo-muted", styles["pr-repo-muted"])}>
                      {repoLabel}{" "}
                    </span>
                  ) : null}
                  <span className={cx("pr-number", styles["pr-number"])}>#{displayNumber}</span>
                  <span className={cx("pr-title-text", styles["pr-title-text"])}>
                    {effectiveTitle}
                  </span>
                </a>
              )
            ) : (
              <span
                ref={titleRef}
                className={cx("pr-title tb-title", styles["pr-title"], styles["tb-title"])}
                {...macNoDrag}
              >
                {repoLabel ? (
                  <span className={cx("pr-repo-muted", styles["pr-repo-muted"])}>{repoLabel} </span>
                ) : null}
                <span className={cx("pr-number", styles["pr-number"])}>#{displayNumber}</span>
                <span className={cx("pr-title-text", styles["pr-title-text"])}>
                  {effectiveTitle}
                </span>
              </span>
            )
          ) : (
            <span
              className={cx("pr-title", styles["pr-title"], styles["tb-loading"])}
              role="status"
              aria-live="polite"
              {...macNoDrag}
            >
              <span className={cx("pr-number", styles["pr-number"])}>
                #{displayNumber !== null ? displayNumber : "—"}
              </span>
              <span className={cx("pr-title-text", styles["pr-title-text"])}>
                <Spinner size="sm" />
                Loading…
              </span>
            </span>
          )}

          {pr && pr.author && (
            <UserHoverTrigger
              login={pr.author}
              kind={pr.authorIsBot ? "bot" : undefined}
              url={pr.authorUrl}
              className={cx("pr-author tb-author", styles["pr-author"], styles["tb-author"])}
            >
              {pr.author}
            </UserHoverTrigger>
          )}

          {pr && (
            <div className={cx("tb-capsule-meta", styles["tb-capsule-meta"])} {...macNoDrag}>
              <OfflineIndicator />
              {session?.churn && <ChurnIndicator churn={session.churn} />}
              <ChecksIndicator
                rollup={checks?.checks ?? pr.checks}
                session={session}
                annotationsData={checkAnnotations}
                rollupCommit={checks?.headOid}
              />
              {courtVerdict && <CourtIndicator verdict={courtVerdict} />}
              {progressElement}
            </div>
          )}
        </div>
      </div>

      <div className={cx("tb-sessions-slot", styles["tb-sessions-slot"])}>
        <SessionsMenu variant="capsule" onOpen={() => setDetailsOpen(false)} />
      </div>

      {/* Trailing controls */}
      <div className={cx("tb-trail", styles["tb-trail"])}>
        {/* Unified/Split segmented control (v) */}
        <span
          className={cx("tb-seg", styles["tb-seg"])}
          role="group"
          aria-label="View mode"
          {...macNoDrag}
        >
          <Tooltip content={withShortcut("Unified view", "pr.toggleView")}>
            <button
              type="button"
              className={view === "unified" ? "on" : ""}
              aria-pressed={view === "unified"}
              aria-label="Unified view"
              onClick={() => setView("unified")}
            >
              <UnifiedViewIcon />
            </button>
          </Tooltip>
          <Tooltip content={withShortcut("Split view", "pr.toggleView")}>
            <button
              type="button"
              className={view === "split" ? "on" : ""}
              aria-pressed={view === "split"}
              aria-label="Split view"
              onClick={() => setView("split")}
            >
              <SplitViewIcon />
            </button>
          </Tooltip>
        </span>

        {/* Search (s) */}
        <Tooltip content={withShortcut("Search the PR diff or repo", "pr.search")}>
          <button
            type="button"
            className={cx(
              "btn btn-icon-btn btn-toggle tb-btn",
              styles["tb-btn"],
              searchPanelOpen && "on",
            )}
            aria-pressed={searchPanelOpen}
            aria-label="Search"
            onClick={() => useUi.setState((state) => ({ searchPanelOpen: !state.searchPanelOpen }))}
          >
            <SearchIcon />
          </button>
        </Tooltip>

        {/* Refresh with drift dot */}
        <Tooltip content={refreshTitle(status, elsewhereNotice)}>
          <button
            type="button"
            className={cx(
              "btn btn-icon-btn tb-btn",
              styles["tb-btn"],
              refreshing && "btn-icon-spinning",
            )}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label={refreshLabel}
            onClick={() => void refresh()}
          >
            <SyncIcon />
            {(status?.changed || Boolean(elsewhereNotice)) && (
              <span className={cx("refresh-dot", styles["refresh-dot"])} aria-hidden="true" />
            )}
          </button>
        </Tooltip>

        {/* Inspector toggle (Conversation toggle) */}
        <Tooltip content={inspectorTooltip}>
          <button
            type="button"
            id="insp-toggle"
            className={cx(
              "btn btn-icon-btn btn-toggle tb-btn",
              styles["tb-btn"],
              inspectorOpen && "on",
            )}
            aria-pressed={inspectorOpen}
            aria-label={conversationAriaLabel(conversationCount)}
            onClick={toggleConversation}
          >
            <CommentDiscussionIcon />
            {conversationCount > 0 && <span className="pill">{conversationCount}</span>}
          </button>
        </Tooltip>

        {/* Review primary + pending pill (⌘↵) */}
        <Tooltip content={withShortcut("Submit review", "pr.openReviewBar")}>
          <button
            type="button"
            className={cx(
              "btn btn-primary tb-btn tb-btn-primary",
              styles["tb-btn"],
              styles["tb-btn-primary"],
            )}
            onClick={() => {
              flushActiveDrafts();
              useUi.setState({ drawerOpen: true });
            }}
          >
            Review
            {pendingCount > 0 && (
              <Tooltip content="Unsubmitted pending comments">
                <span className="pill">{pendingCount}</span>
              </Tooltip>
            )}
            {draftCount > 0 && (
              <Tooltip content={`${draftCount} unsent ${draftCount === 1 ? "draft" : "drafts"}`}>
                <span className={cx("pill", styles["tb-draft-pill"])} data-draft-pill="">
                  <PenLine size={10} aria-hidden="true" />
                  {draftCount}
                </span>
              </Tooltip>
            )}
          </button>
        </Tooltip>

        {/* Settings gear (⌘,) */}
        <HeaderSettingsSlot />
      </div>
    </header>
  );
};
