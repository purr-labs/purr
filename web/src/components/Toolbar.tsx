import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, PenLine } from "lucide-react";
import type { PrIdentity, PrLifecyclePayload } from "@purr/api-types";
import { css, cva, sva } from "styled-system/css";

import { refresh, openPr, openPrBackground, returnToPrReview } from "../actions.ts";
import { deriveCourt } from "../lib/court.ts";
import { subjectsFor } from "../lib/you.ts";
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
  useCheckAnnotations,
  useChecks,
  useCommitDetail,
  useReview,
  useSession,
  useStatus,
} from "../queries.ts";
import { useCapability, useServedWithoutConnection } from "../queries/session.ts";
import {
  openExclusiveModal,
  setProgressMode,
  setSessionsMenuOpen,
  setView,
  showLanding,
  toast,
  toggleConversation,
  toggleSidebar,
  useUi,
  toggleSearch,
} from "../store.ts";
import { Badge, type BadgeTone, Kbd, Pill, Tooltip } from "@/ui";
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
import { IdentityChip } from "./IdentityChip.tsx";
import { SessionsMenu } from "./SessionsMenu.tsx";
import { Spinner } from "./Spinner.tsx";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import {
  useActingLogin,
  useAuth,
  useSignInAuth,
  useSignInScreen,
  useWebUrl,
} from "../queries/auth.ts";
import { useElsewhere, type ElsewhereNotice } from "../queries/snapshot.ts";
import { selectSearchOpen } from "../lib/searchTabs.ts";
import { shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { isMacDesktopShell } from "../lib/shell.ts";
import { hasDetails, prLabel, prPagePath, PR_LOADING_LABEL, type PrTab } from "../lib/prRef.ts";

const stateBadgeTone = (kind: string): BadgeTone => {
  switch (kind) {
    case "open":
      return "success";
    case "merged":
      return "done";
    case "closed":
      return "danger";
    default:
      return "neutral";
  }
};

const toolbarClass = css({
  height: "toolbarH",
  background: "chrome",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  paddingBlock: "0",
  paddingInlineStart: "toolbarStart",
  paddingInlineEnd: "toolbarEnd",
  position: "relative",
  zIndex: "sticky",
  flex: "none",
  boxSizing: "border-box",
  "html[data-shell='desktop'] &": {
    userSelect: "none",
  },
  "& > *": {
    "html[data-shell='desktop'][data-platform='macos'][data-window-inactive] &": {
      opacity: "[0.72]",
    },
  },
});

const leadRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "2",
    flex: "none",
  },
  variants: {
    browse: {
      true: {
        flex: "[1 1 auto]",
        gap: "5",
      },
      false: {},
    },
  },
  defaultVariants: {
    browse: false,
  },
});

const browseHeadingClass = css({
  padding: "0",
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
  lineHeight: "[1]",
  "&:focus": {
    outline: "[none]",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    borderRadius: "sm",
  },
});

const returnBtnClass = css({
  fontSize: "caption",
  paddingBlock: "0",
  paddingInline: "4.5",
  height: "controlMd",
  color: "text",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
  fontWeight: "medium",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "px",
  },
});

const centreClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  paddingBlock: "0",
  paddingInline: "5",
  containerType: "inline-size",
  containerName: "tb-centre",
  "@media (max-width: 1080px)": {
    paddingInline: "4",
  },
});

const capsuleRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "4",
    height: "controlMd",
    maxWidth: "[960px]",
    width: "full",
    borderRadius: "md",
    background: "control.bg",
    paddingBlock: "0",
    paddingInline: "5",
    fontSize: "caption",
    boxSizing: "border-box",
    minWidth: "[0]",
    position: "relative",
    overflow: "hidden",
    "& [data-pr-state-chip]": {
      flex: "none",
    },
    "@container tb-centre (max-width: 760px)": {
      gap: "3",
      paddingInline: "4",
    },
    // With an identity chip (two identities), the narrowest capsule drops the
    // progress bar (the count stays) and lets the title give way further, so
    // the metadata is never clipped. One identity has no chip: unchanged.
    "@container tb-centre (max-width: 470px)": {
      "&:has([data-identity-chip]) [data-progress-bar]": {
        display: "none",
      },
      "&:has([data-identity-chip]) [data-pr-title]": {
        minWidth: "[56px]",
      },
    },
  },
  variants: {
    commit: {
      true: {
        width: "auto",
      },
      false: {},
    },
  },
  defaultVariants: {
    commit: false,
  },
});

const stackChipClass = css({
  font: "[inherit]",
  fontSize: "small",
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  height: "[18px]",
  background: "control.bg",
  border: "none",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  color: "text.muted",
  whiteSpace: "nowrap",
  boxSizing: "border-box",
  cursor: "pointer",
  flex: "none",
});

const prTitleClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[96px]",
  flex: "[0 1 auto]",
  maxWidth: "[460px]",
  textDecoration: "none",
  color: "text",
  fontSize: "body",
  fontWeight: "semibold",
  overflow: "hidden",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  "&:is(a):hover, &:is(a):focus-visible": {
    textDecoration: "underline",
  },
  "&:is(a):hover [data-pr-title-text], &:is(a):focus-visible [data-pr-title-text]": {
    textDecoration: "underline",
  },
});

const prRepoMutedClass = css({
  color: "text.muted",
  fontWeight: "medium",
  "@container tb-centre (max-width: 540px)": {
    display: "none",
  },
});

const prNumberClass = css({
  color: "text.muted",
  fontWeight: "medium",
  // 2px trailing space after #N inside flex gap
  paddingInlineEnd: "1",
});

const prTitleTextClass = css({
  fontWeight: "semibold",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  "& [data-spinner]": {
    // Tight inline gap between spinner and "Loading…"
    // oxlint-disable-next-line @pandacss/no-margin-properties
    marginInlineEnd: "loadingGapTight",
    verticalAlign: "[-1px]",
  },
});

const prAuthorClass = css({
  color: "text.muted",
  fontSize: "caption",
  flex: "none",
  whiteSpace: "nowrap",
  maxWidth: "[140px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  "&:hover": {
    color: "text",
  },
  "@container tb-centre (max-width: 620px)": {
    display: "none",
  },
});

const capsuleMetaClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
  minWidth: "[0]",
  flex: "none",
  // Push metadata cluster to the right edge of the capsule
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInlineStart: "auto",
  "& > *": {
    flex: "none",
    display: "inline-flex",
    alignItems: "center",
  },
  "& > * + *::before": {
    content: '""',
    display: "inline-block",
    width: "[1px]",
    height: "[12px]",
    background: "hairline",
    // Separator divider trailing gap
    // oxlint-disable-next-line @pandacss/no-margin-properties
    marginInlineEnd: "4",
    flex: "none",
  },
  "& [data-offline-chip], & [data-checks-chip], & [data-reviewer-pill]": {
    background: "transparent",
    border: "none",
    paddingInline: "0",
  },
  "& [data-court-chip]": {
    display: "inline-block",
  },
  "@container tb-centre (max-width: 470px)": {
    "& [data-court-chip]": {
      display: "none",
    },
  },
  "@container tb-centre (max-width: 760px)": {
    gap: "3",
  },
});

const sessionsSlotClass = css({
  display: "flex",
  alignItems: "center",
  flex: "none",
  paddingInlineEnd: "4",
});

const trailClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: "2",
  flex: "none",
});

const tbSegRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      background: "control.bg",
      borderRadius: "md",
      padding: "1",
      gap: "px",
      height: "controlMd",
      // Matches legacy .tb-seg right offset before trailing action buttons
      // oxlint-disable-next-line @pandacss/no-margin-properties
      marginInlineEnd: "2",
      border: "none",
      boxSizing: "border-box",
    },
    item: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      height: "controlSm",
      paddingBlock: "0",
      paddingInline: "3.5",
      borderRadius: "sm",
      border: "none",
      background: "transparent",
      color: "text.quiet",
      cursor: "pointer",
      "&:hover": {
        color: "text",
      },
      '&[aria-pressed="true"]': {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const toolbarBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    whiteSpace: "nowrap",
    height: "controlMd",
    minWidth: "[28px]",
    paddingBlock: "0",
    paddingInline: "3",
    borderRadius: "md",
    border: "none",
    background: "transparent",
    color: "text.quiet",
    cursor: "pointer",
    font: "[inherit]",
    fontSize: "caption",
    userSelect: "none",
    position: "relative",
    gap: "3",
    "&:hover": {
      background: "control.hover",
      color: "text",
    },
    '&:disabled:not([aria-busy="true"])': {
      opacity: "[0.55]",
      cursor: "default",
    },
    '&[aria-busy="true"], &:disabled[aria-busy="true"]': {
      opacity: "[1]",
      cursor: "default",
    },
    '&[aria-pressed="true"]': {
      background: "control.bg",
      color: "text",
    },
  },
  variants: {
    primary: {
      true: {
        background: "primary",
        color: "primary.fg",
        fontWeight: "medium",
        fontSize: "caption",
        paddingBlock: "0",
        paddingInline: "5",
        height: "controlMd",
        // Preserves legacy .tb-btn-primary spacing next to Inspector toggle
        // oxlint-disable-next-line @pandacss/no-margin-properties
        marginInlineStart: "2",
        borderRadius: "md",
        boxShadow: "tbPrimary",
        border: "none",
        "&:hover": {
          background: "primary.hover",
          color: "primary.fg",
        },
        "& [data-pill]": {
          background: "pillBg",
          color: "primary.fg",
          fontSize: "small",
          fontWeight: "semibold",
        },
      },
      false: {},
    },
    spinning: {
      true: {
        "& svg": {
          animationName: "spinnerSpin",
          animationDuration: "[0.85s]",
          animationTimingFunction: "[linear]",
          animationIterationCount: "[infinite]",
          transformOrigin: "[50% 50%]",
          "@media (prefers-reduced-motion: reduce)": {
            animationName: "spinnerPulse",
            animationDuration: "[1.4s]",
            animationTimingFunction: "[ease-in-out]",
            animationIterationCount: "[infinite]",
          },
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    primary: false,
    spinning: false,
  },
});

const finderTriggerClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
  whiteSpace: "nowrap",
  height: "controlMd",
  paddingBlock: "0",
  paddingInline: "3.5",
  borderRadius: "md",
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  color: "text.muted",
  gap: "3",
  cursor: "pointer",
  font: "[inherit]",
  fontSize: "caption",
  userSelect: "none",
  "&:hover": {
    borderColor: "border",
    color: "text",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "px",
  },
});

const finderTriggerCodeClass = css({
  fontFamily: "mono",
  color: "text",
});

const reviewAsClass = css({
  display: "inline-block",
  maxWidth: "[9rem]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: "[0]",
});

const draftPillClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  height: "[18px]",
  lineHeight: "[1]",
  paddingBlock: "0",
  paddingInline: "3",
  borderRadius: "full",
  background: "pillBg",
  color: "primary.fg",
  fontSize: "small",
  fontWeight: "semibold",
  fontVariantNumeric: "tabular-nums",
  borderWidth: "1px",
  borderStyle: "dashed",
  borderColor: "[color-mix(in srgb, {colors.primary.fg} 65%, transparent)]",
});

const progressGroupClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
});

const progressBtnClass = css({
  background: "transparent",
  border: "none",
  padding: "0",
  font: "[inherit]",
  fontSize: "small",
  color: "text.muted",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  "&:hover": {
    color: "text",
  },
});

const progressBarClass = css({
  width: "[40px]",
  height: "[5px]",
  borderRadius: "full",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  overflow: "hidden",
  flex: "none",
  display: "inline-block",
  verticalAlign: "middle",
  "& span": {
    display: "block",
    height: "full",
    width: "[0%]",
    background: "green",
    borderRadius: "full",
    transition: "[width 120ms ease-out]",
  },
});

const progressLabelClass = css({
  fontVariantNumeric: "tabular-nums",
  fontWeight: "medium",
});

const refreshDotClass = css({
  position: "absolute",
  top: "2.5",
  right: "2.5",
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "accent",
  boxShadow: "[0 0 0 1.5px {colors.chrome}]",
});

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

const handleOpenLayer = (layerTargetRef: PrTab, identity: PrIdentity, activate: boolean): void => {
  if (activate) openPr(layerTargetRef, identity);
  else openPrBackground(layerTargetRef, identity);
};

export interface ToolbarProps {}

export const Toolbar = (_props: ToolbarProps = {}): ReactNode => {
  const sessionQuery = useSession();
  const session = sessionQuery.data;
  const reviewOffered = session?.capabilities.batchedReview === true;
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
  const searchOpen = useUi(selectSearchOpen);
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
    const key = `${activeRef.locator}:${status.updatedAt}`;
    if (notifiedDrift.current.has(key)) return;
    notifiedDrift.current.add(key);
    toast(status.headMoved ? "New commits on this PR — refresh" : "PR retargeted — refresh");
  }, [activeRef, syncingOwnHead, status?.headMoved, status?.baseMoved, status?.updatedAt]);

  const auth = useAuth(activeRef?.host).data;
  const actingLogin = useActingLogin(activeRef);
  const signInScreen = useSignInScreen(useSignInAuth(), sessionQuery.error);
  const webUrl = useWebUrl();
  const activeIdentity = activeRef ? identities[activeRef.locator] : undefined;
  const effectivePrState = checks?.prState ?? activeIdentity?.state ?? pr?.state ?? null;
  const effectiveIsDraft = checks?.isDraft ?? activeIdentity?.isDraft ?? pr?.isDraft ?? false;
  const effectiveTitle = activeIdentity?.title ?? pr?.title ?? null;
  // A tab still opening by its locator alone has no repo to name or link yet.
  const describedRef = activeRef && hasDetails(activeRef) ? activeRef : null;
  const repoLabel = session?.repo ?? (activeRef ? (activeRef.repoPath ?? PR_LOADING_LABEL) : "");
  // GitHub's own PR URL first (a non-empty one); built on the host's web origin otherwise;
  // null while unknown.
  const suppliedPrUrl = activeRef?.webLinks === false ? undefined : pr?.url || undefined;
  const repoUrl =
    suppliedPrUrl?.replace(/\/pull\/\d+.*$/, "") ??
    (describedRef ? webUrl?.(`/${describedRef.repoPath}`) : undefined) ??
    null;
  const prUrl =
    suppliedPrUrl ?? (describedRef ? webUrl?.(prPagePath(describedRef)) : undefined) ?? null;
  const displayNumber = pr?.number ?? (effectiveTitle ? activeRef?.number : null);

  const stateChip = effectivePrState ? prStatusChip(effectivePrState, effectiveIsDraft) : null;

  const viewerLogin = session?.viewerLogin ?? null;
  const reviewRequestsOffered = useCapability("reviewRequests");
  const assigneesOffered = useCapability("assignees");
  const servedWithoutConnection = useServedWithoutConnection();
  // Court counts every identity (spec §4); review management, the pill's
  // "(you)" and the self-review block stay on `viewerLogin`, the tab's own.
  const you = subjectsFor(auth, activeRef, viewerLogin);
  const reviewManagementLocked =
    viewerLogin === null || effectivePrState === "MERGED" || effectivePrState === "CLOSED";
  // Who reviews and who is assigned are managed only where the provider serves it.
  const reviewersLocked = reviewManagementLocked || !reviewRequestsOffered;
  const assigneesLocked = reviewManagementLocked || !assigneesOffered;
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
  const openKeys = useMemo(() => new Set(tabs.map((ref) => ref.locator)), [tabs]);

  const courtVerdict = useMemo(() => {
    if (!pr || !review) return null;
    return deriveCourt({
      review: checks?.review ?? pr.review,
      prState: checks?.prState ?? pr.state,
      isDraft: checks?.isDraft ?? pr.isDraft,
      lifecycle: checks?.lifecycle ?? pr.lifecycle,
      threads: review.threads,
      author: pr.author ?? "",
      you,
    });
  }, [checks, pr, review, you]);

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
    <div data-progress-group="" className={progressGroupClass}>
      <Tooltip content={`${progressTooltip} (click to cycle mode)`}>
        <button
          type="button"
          className={progressBtnClass}
          aria-label={progressTooltip}
          onClick={cycleProgressMode}
        >
          <span data-progress-bar="" className={progressBarClass}>
            <span style={{ width: `${progressPercent}%` }} />
          </span>
          <span className={progressLabelClass}>{progressLabel}</span>
        </button>
      </Tooltip>
      <ChangedSinceNotice />
    </div>
  );

  const activeCommit = useUi((state) => state.activeCommit);
  const commitDetail = useCommitDetail(
    activeCommit?.repoPath ?? "",
    activeCommit?.oid ?? null,
    activeCommit !== null,
  );

  const macDragToolbar = isMacDesktopShell() ? { "data-tauri-drag-region": "deep" } : {};
  const macNoDrag = isMacDesktopShell() ? { "data-tauri-drag-region": "false" } : {};
  const segStyles = tbSegRecipe();

  if (signInScreen) {
    return (
      <header className={toolbarClass} data-toolbar="" {...macDragToolbar} aria-label="Toolbar">
        <div data-lead="" className={leadRecipe({ browse: true })} />
        <div data-trail="" className={trailClass}>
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
    const returnIdentity = returnTarget ? identities[returnTarget.locator] : undefined;
    const returnTitle = returnIdentity?.title;
    const returnTargetName = returnTarget ? prLabel(returnTarget) : "";
    const returnTooltip = returnTarget
      ? returnTitle
        ? `${returnTargetName} — ${returnTitle}`
        : returnTargetName
      : "";
    const returnLabel =
      returnTarget?.number !== undefined ? `Return to PR #${returnTarget.number}` : "Return to PR";

    return (
      <header className={toolbarClass} data-toolbar="" {...macDragToolbar} aria-label="Toolbar">
        <div data-lead="" className={leadRecipe()}>
          {returnTarget && (
            <Tooltip
              content={returnTooltip ? `Return to review: ${returnTooltip}` : "Return to review"}
            >
              <button
                type="button"
                className={returnBtnClass}
                aria-label={returnLabel}
                onClick={returnToPrReview}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                {returnLabel}
              </button>
            </Tooltip>
          )}
        </div>

        <div data-centre="" className={centreClass}>
          <div
            data-capsule=""
            data-capsule-commit="true"
            className={capsuleRecipe({ commit: true })}
          >
            <span data-pr-title="" className={prTitleClass} {...macNoDrag}>
              <span data-pr-number="" className={prNumberClass}>
                @{activeCommit.oid.slice(0, 7)}
              </span>
              <span data-pr-title-text="" className={prTitleTextClass}>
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
              <span className={prAuthorClass} {...macNoDrag}>
                {commitDetail.data.author}
              </span>
            )}
          </div>
        </div>

        <div data-sessions-slot="" className={sessionsSlotClass}>
          <SessionsMenu variant="capsule" onOpen={() => setDetailsOpen(false)} />
        </div>

        <div data-trail="" className={trailClass}>
          {/* Unified/Split segmented control (v) */}
          <span
            data-view-seg=""
            className={segStyles.root}
            role="group"
            aria-label="View mode"
            {...macNoDrag}
          >
            <Tooltip content={withShortcut("Unified view", "pr.toggleView")}>
              <button
                type="button"
                className={segStyles.item}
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
                className={segStyles.item}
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
              className={finderTriggerClass}
              aria-label="Open a pull request"
              onClick={() => openExclusiveModal("selector")}
            >
              <SearchIcon />
              <Kbd variant="subtle">{shortcutText("global.finder")}</Kbd>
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
    const returnIdentity = returnTarget ? identities[returnTarget.locator] : undefined;
    const returnTitle = returnIdentity?.title;
    const returnTargetName = returnTarget ? prLabel(returnTarget) : "";
    const returnTooltip = returnTarget
      ? returnTitle
        ? `${returnTargetName} — ${returnTitle}`
        : returnTargetName
      : "";
    const returnAriaLabel = returnTarget
      ? `Return to review: ${returnTooltip}`
      : "Return to review";

    return (
      <header className={toolbarClass} data-toolbar="" {...macDragToolbar} aria-label="Toolbar">
        <div data-lead="" className={leadRecipe({ browse: true })}>
          <h1 data-browse-heading="" className={browseHeadingClass} tabIndex={-1}>
            Browse
          </h1>
          {returnTarget && (
            <Tooltip content={returnTooltip}>
              <button
                type="button"
                className={returnBtnClass}
                aria-label={returnAriaLabel}
                onClick={() => openPr(returnTarget)}
              >
                Return to review
              </button>
            </Tooltip>
          )}
        </div>
        <div data-sessions-slot="" className={sessionsSlotClass}>
          <SessionsMenu variant="browse" onOpen={() => setDetailsOpen(false)} />
        </div>
        <div data-trail="" className={trailClass}>
          <Tooltip content={withShortcut("Open a pull request", "global.finder")}>
            <button
              type="button"
              className={finderTriggerClass}
              aria-label="Open a pull request"
              onClick={() => openExclusiveModal("selector")}
            >
              <SearchIcon />
              <span>
                Open PR or <code className={finderTriggerCodeClass}>&gt;</code> command…
              </span>
              <Kbd variant="subtle">{shortcutText("global.finder")}</Kbd>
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
    <header className={toolbarClass} data-toolbar="" {...macDragToolbar} aria-label="Toolbar">
      {/* Leading controls */}
      <div data-lead="" className={leadRecipe()}>
        <Tooltip content={sidebarTooltip}>
          <button
            type="button"
            id="side-toggle"
            data-toggle=""
            className={toolbarBtnRecipe()}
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
            className={toolbarBtnRecipe()}
            aria-label="Browse"
            onClick={showLanding}
          >
            <BrowseIcon />
          </button>
        </Tooltip>
      </div>

      {/* Centre Activity Capsule */}
      <div data-centre="" className={centreClass}>
        <div data-capsule="" className={capsuleRecipe()}>
          {activeRef && <IdentityChip key={activeRef.locator} pr={activeRef} />}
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
              you={you}
              reviewersLocked={reviewersLocked}
              assigneesLocked={assigneesLocked}
              reviewRequiredApplies={reviewRequiredApplies}
              stateChip={stateChip}
              stateChipTooltip={stateChipTooltip}
              progressLabel={progressLabel}
              progressTooltip={progressTooltip}
              progressPercent={progressPercent}
              cycleProgressMode={cycleProgressMode}
              activeRef={describedRef ?? undefined}
              stack={stack}
              stackAsOf={activeIdentity?.asOf}
              openKeys={openKeys}
              onOpenLayer={handleOpenLayer}
            />
          )}

          {stateChip &&
            (stateChipTooltip ? (
              <Tooltip content={stateChipTooltip}>
                <Badge
                  tone={stateBadgeTone(stateChip.kind)}
                  data-pr-state-chip=""
                  data-pr-state={stateChip.kind}
                  tabIndex={0}
                  {...macNoDrag}
                >
                  {stateChip.label}
                </Badge>
              </Tooltip>
            ) : (
              <Badge
                tone={stateBadgeTone(stateChip.kind)}
                data-pr-state-chip=""
                data-pr-state={stateChip.kind}
                {...macNoDrag}
              >
                {stateChip.label}
              </Badge>
            ))}

          {stack && (
            <button type="button" className={stackChipClass} onClick={() => setDetailsOpen(true)}>
              {stackChipLabel(stack)}
            </button>
          )}

          {effectiveTitle ? (
            prUrl ? (
              titleTruncated ? (
                <Tooltip content={effectiveTitle}>
                  <a
                    ref={titleRef}
                    data-pr-title=""
                    className={prTitleClass}
                    href={prUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {repoLabel ? (
                      <span data-pr-repo-muted="" className={prRepoMutedClass}>
                        {repoLabel}{" "}
                      </span>
                    ) : null}
                    {displayNumber != null && (
                      <span data-pr-number="" className={prNumberClass}>
                        #{displayNumber}
                      </span>
                    )}
                    <span data-pr-title-text="" className={prTitleTextClass}>
                      {effectiveTitle}
                    </span>
                  </a>
                </Tooltip>
              ) : (
                <a
                  ref={titleRef}
                  data-pr-title=""
                  className={prTitleClass}
                  href={prUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {repoLabel ? (
                    <span data-pr-repo-muted="" className={prRepoMutedClass}>
                      {repoLabel}{" "}
                    </span>
                  ) : null}
                  <span data-pr-number="" className={prNumberClass}>
                    #{displayNumber}
                  </span>
                  <span data-pr-title-text="" className={prTitleTextClass}>
                    {effectiveTitle}
                  </span>
                </a>
              )
            ) : (
              <span ref={titleRef} data-pr-title="" className={prTitleClass} {...macNoDrag}>
                {repoLabel ? (
                  <span data-pr-repo-muted="" className={prRepoMutedClass}>
                    {repoLabel}{" "}
                  </span>
                ) : null}
                <span data-pr-number="" className={prNumberClass}>
                  #{displayNumber}
                </span>
                <span data-pr-title-text="" className={prTitleTextClass}>
                  {effectiveTitle}
                </span>
              </span>
            )
          ) : (
            <span
              data-pr-title=""
              className={prTitleClass}
              role="status"
              aria-live="polite"
              {...macNoDrag}
            >
              <span data-pr-number="" className={prNumberClass}>
                #{displayNumber !== null ? displayNumber : "—"}
              </span>
              <span data-pr-title-text="" className={prTitleTextClass}>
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
              className={prAuthorClass}
            >
              {pr.author}
            </UserHoverTrigger>
          )}

          {pr && (
            <div data-capsule-meta="" className={capsuleMetaClass} {...macNoDrag}>
              <OfflineIndicator servedWithoutConnection={servedWithoutConnection} />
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

      <div data-sessions-slot="" className={sessionsSlotClass}>
        <SessionsMenu variant="capsule" onOpen={() => setDetailsOpen(false)} />
      </div>

      {/* Trailing controls */}
      <div data-trail="" className={trailClass}>
        {/* Unified/Split segmented control (v) */}
        <span
          data-view-seg=""
          className={segStyles.root}
          role="group"
          aria-label="View mode"
          {...macNoDrag}
        >
          <Tooltip content={withShortcut("Unified view", "pr.toggleView")}>
            <button
              type="button"
              className={segStyles.item}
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
              className={segStyles.item}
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
            data-toggle=""
            className={toolbarBtnRecipe()}
            aria-pressed={searchOpen}
            aria-label="Search"
            onClick={toggleSearch}
          >
            <SearchIcon />
          </button>
        </Tooltip>

        {/* Refresh with drift dot */}
        <Tooltip content={refreshTitle(status, elsewhereNotice)}>
          <button
            type="button"
            className={toolbarBtnRecipe({ spinning: refreshing })}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label={refreshLabel}
            onClick={() => void refresh()}
          >
            <SyncIcon />
            {(status?.changed || Boolean(elsewhereNotice)) && (
              <span data-refresh-dot="" className={refreshDotClass} aria-hidden="true" />
            )}
          </button>
        </Tooltip>

        {/* Inspector toggle (Conversation toggle) */}
        <Tooltip content={inspectorTooltip}>
          <button
            type="button"
            id="insp-toggle"
            data-toggle=""
            className={toolbarBtnRecipe()}
            aria-pressed={inspectorOpen}
            aria-label={conversationAriaLabel(conversationCount)}
            onClick={toggleConversation}
          >
            <CommentDiscussionIcon />
            {conversationCount > 0 && <Pill count={conversationCount} />}
          </button>
        </Tooltip>

        {/* Review primary + pending pill (⌘↵): it submits a pending review, so it is absent
            where the provider has none. */}
        {reviewOffered && (
          <Tooltip
            content={withShortcut(
              actingLogin === null ? "Submit review" : `Submit review as @${actingLogin}`,
              "pr.openReviewBar",
            )}
          >
            <button
              type="button"
              className={toolbarBtnRecipe({ primary: true })}
              onClick={() => {
                flushActiveDrafts();
                useUi.setState({ drawerOpen: true });
              }}
            >
              Review
              {actingLogin !== null && (
                <>
                  {" "}
                  <span className={reviewAsClass}>as @{actingLogin}</span>
                </>
              )}
              {pendingCount > 0 && (
                <Tooltip content="Unsubmitted pending comments">
                  <Pill count={pendingCount} />
                </Tooltip>
              )}
              {draftCount > 0 && (
                <Tooltip content={`${draftCount} unsent ${draftCount === 1 ? "draft" : "drafts"}`}>
                  <span className={draftPillClass} data-draft-pill="">
                    <PenLine size={10} aria-hidden="true" />
                    {draftCount}
                  </span>
                </Tooltip>
              )}
            </button>
          </Tooltip>
        )}

        {/* Settings gear (⌘,) */}
        <HeaderSettingsSlot />
      </div>
    </header>
  );
};
