// The PR dashboard (design §3, feedback #18) — replaces the body of
// `Landing.tsx`. One mental model with the finder: an empty query on either
// surface lists what purr already knows; this is the "show me a table with
// filters" half of that story.
//
// RESOLVED, formerly deviations:
//  - Author avatars now render inline via `<Avatar>` (`loading="lazy"`,
//    `referrerPolicy="no-referrer"`, initials fallback).
//  - The filter box filters the loaded rows locally via `rankPrs` and, when
//    the current scope is not fully loaded (`rows.length < total`), queries
//    GitHub (`?q=`, `first: 25`) after the 300 ms debounce and merges those
//    matches into the single sorted table.
//  - The scope chip is now SHARED, live, with the finder's inline selector
//    (`lib/landingScope.ts`) — one chip, per the design, not an independent
//    one under a third `finderScope` variant.
//  - The "Unresolved" refinement is wired up (enables once the Created
//    filter is active, adds `?unresolved=1`). Its cost: MEASURED, not
//    estimated — `test/browseRoute.test.ts`'s fixture confirms 0 additional
//    gh spawns (the field rides the SAME `search(query:$q…)` call
//    `searchPrs` always makes; `withUnresolvedThreads` only widens that
//    call's own GraphQL selection set). The unmeasured part is GraphQL
//    POINT cost (`rateLimit.cost`) from the extra nested connection, which
//    would need a live call against real GitHub to observe and was not
//    spent for this pass — see src/github.ts's `REVIEW_THREADS_SELECTION`.
//  - The court column/"Waiting on you" refinement now run the REVIEW-STATE
//    LAYER's real `deriveCourt` (`lib/court.ts`), not a self-built
//    heuristic — via `lib/browseCourt.ts`'s adapter, which builds the best
//    `DeriveCourtInput` a search-based row can support. Two accepted gaps
//    from that adaptation (no per-row thread data; staleness approximated
//    by date, not head OID) are documented in `browseCourt.ts`'s own header
//    — neither one changes court's practical accuracy for the vast
//    majority of rows, and both were verified, not assumed, before adopting.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { HostReadScope, ReadScopeProvider } from "../lib/readScope.tsx";
import {
  ALL_SCOPE,
  DEGRADED_REMOTE_STATUSES,
  LIST_CHANGED_CODE,
  isRemoteSearchable,
  mergeBrowsePages,
  mergeSearchPrs,
  type BrowseSource,
  type BrowsePrRow,
  type ScopePayload,
  type PrActivityPayload,
  type PrInvolvement,
  type RemoteSearchState,
} from "@purr/api-types";
import {
  formatGitHubAuthor,
  normalizeGitHubLogin,
  normalizeGitHubLogins,
  type WebUrlBuilder,
} from "@purr/github-refs";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  GitBranch,
  Layers2,
  MessageSquare,
  Minus,
  SquareStack,
  X,
} from "lucide-react";
import { css, cva, cx, sva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import { Button, Chip, Kbd, Menu, Popover, Tooltip } from "@/ui";

import { openPr, openPrBackground, openPrFromText } from "../actions.ts";
import { ApiError } from "../api.ts";
import { hasMovedPart, keptParts, lastPartsOf, useAccountsFingerprint } from "../queries/hosts.ts";
import { Avatar } from "./Avatar.tsx";
import { SyncIcon } from "./icons.tsx";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { RemoteSearchStatus } from "./RemoteSearchStatus.tsx";
import { ScopeMenu } from "./ScopeMenu.tsx";
import {
  BatchSelectionBar,
  GroupEditor,
  GroupStatusPills,
  selectionBtnClass,
  SessionSinceView,
  SessionStateBadge,
} from "./SessionLedger.tsx";
import { ButtonProgress, LoadingLine, SkeletonRows } from "./Spinner.tsx";
import { STATUS_MARK_ICON, StatusLineView } from "./statusIcons.tsx";
import { tabActivity, type LastSeenMark } from "../lib/activity.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { hasDetails, refOf } from "../lib/prRef.ts";
import {
  canRunShortcutScope,
  createSequenceTracker,
  matchesShortcut,
  shortcutText,
  useDocumentShortcuts,
} from "../lib/shortcuts.ts";
import {
  BROWSE_COMPACT_QUERY,
  BROWSE_LABEL_QUERY_MEDIUM,
  BROWSE_LABEL_QUERY_NARROW,
  BROWSE_LABEL_QUERY_WIDE,
  browseColumns,
  browseLabelChipLimit,
  browseLabelSummary,
  fitChipCount,
  type BrowseColumn,
  type BrowseColumnId,
} from "../lib/browseColumns.ts";
import { deriveCourtForRow, effectiveReviewDecision } from "../lib/browseCourt.ts";
import { accountsOn, offeredAnywhere, originsOf } from "../lib/accounts.ts";
import { isYou, youOn, type YouByHost } from "../lib/you.ts";
import { useWebUrl } from "../queries/auth.ts";
import { useAccounts } from "../queries/hosts.ts";
import type { CourtVerdict } from "../lib/court.ts";
import { isSortDirection, type SortDirection } from "../lib/files.ts";
import {
  classifyFinderInput,
  isUrlInput,
  searchable,
  type FinderInput,
} from "../lib/finderInput.ts";
import { openInBrowser } from "../lib/openInBrowser.ts";
import { computeBrowseGroupStatusCounts } from "../lib/groupStatus.ts";
import {
  bareNumberRepo,
  initialScope,
  scopeLabel,
  scopeMenuChoices,
  widen,
} from "../lib/finderScope.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { patHintMessage } from "../lib/patHints.ts";
import { setLandingScope, useLandingScope } from "../lib/landingScope.ts";
import {
  applyRefinements,
  BROWSE_REVIEWS,
  DEFAULT_REVIEW,
  groupByRepo,
  isStaleDays,
  matchesReview,
  REFINEMENTS,
  STALE_DAY_OPTIONS,
  type BrowseReview,
  type RefinementContext,
  type RefinementId,
  type StaleDays,
} from "../lib/prFilters.ts";
import { DEFAULT_INVOLVEMENT, INVOLVEMENT_BUTTONS } from "../lib/prInvolvement.ts";
import { sumDiffSizes } from "../lib/diffSize.ts";
import { prPagePath } from "../lib/prRef.ts";
import { isSortField, sortRows, type SortField } from "../lib/prSort.ts";
import { browseRowState, sessionSince } from "../lib/sessionRow.ts";
import { groupByStack, type StackGroupKey } from "../lib/stackGrouping.ts";
import { stackChipLabel } from "../lib/stackLayers.ts";
import type { TabGroupColor } from "../lib/tabGroups.ts";
import { identityFromBrowseRow, overlayLiveActivityOnBrowseRow } from "../lib/tabIdentity.ts";
import { relativeTime, secondsUntil } from "../lib/time.ts";
import { persistGlobal, readGlobal } from "../lib/uiState.ts";
import { isBudgetPauseOnly, useVisibleAndFocused } from "../lib/useBrowseRefresh.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { useRangeSelection } from "../lib/useRangeSelection.ts";
import {
  useStartedInRepo,
  moreBrowsePrs,
  type BrowseList,
  isPageOf,
  useBrowsePrs,
  useBrowsePrsSearch,
  refreshBrowsePrs,
  useOpenTabCourtVerdicts,
  useRecentPrs,
  type BrowseParams,
} from "../queries.ts";
import { keepScope, useRememberedScope } from "../queries/scopes.ts";
import { useHeldActivity } from "../queries/activity.ts";
import {
  addTabsToGroup,
  closeTab,
  createTabGroup,
  toast,
  upsertTabIdentity,
  useUi,
} from "../store.ts";
import { AddToGroupItems, SessionRowMenuItems } from "./SessionMenuItems.tsx";
import { DiffSizeStat } from "./DiffSizeStat.tsx";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const rootClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4.5",
  "&:focus": {
    outline: "[none]",
  },
});

const toolbarClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
  width: "full",
});

const toolbarLeftClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  flexWrap: "wrap",
});

const toolbarRightClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  flexWrap: "wrap",
  gap: "4.5",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- keep Sort/Refresh right-aligned on wrapped line
  marginLeft: "auto",
});

const scopeChipClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
  maxWidth: "[45%]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  background: "bg.sunken",
  fontFamily: "mono",
  fontSize: "small",
});

const scopeChipNameClass = css({
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  cursor: "pointer",
  paddingBlock: "1",
  paddingInlineStart: "4",
  paddingInlineEnd: "2",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const scopeChipWidenClass = css({
  border: "none",
  background: "transparent",
  color: "text.muted",
  font: "[inherit]",
  cursor: "pointer",
  paddingBlock: "1",
  paddingInlineStart: "2",
  paddingInlineEnd: "3.5",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  "&:hover": {
    color: "text",
  },
});

const scopeChipSearchClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
  maxWidth: "[45%]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  background: "bg.sunken",
  fontFamily: "mono",
  fontSize: "small",
  paddingBlock: "1.5",
  paddingInline: "4.5",
  color: "text.muted",
  cursor: "pointer",
  "&:hover": {
    color: "text",
  },
});

const segmentedRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      height: "controlSm",
      background: "control.bg",
      border: "none",
      borderRadius: "md",
      paddingBlock: "px",
      paddingInline: "px",
      gap: "px",
      flex: "none",
      boxSizing: "border-box",
      "& > span": {
        display: "inline-flex",
        alignItems: "center",
      },
    },
    item: {
      font: "[inherit]",
      fontSize: "caption",
      height: "iconXs",
      paddingBlock: "0",
      // oxlint-disable-next-line @pandacss/prefer-token -- 9px horizontal padding preserves base.css .segmented-btn
      paddingInline: "[9px]",
      border: "none",
      borderRadius: "control",
      background: "transparent",
      color: "text.quiet",
      cursor: "pointer",
      lineHeight: "[22px]",
      whiteSpace: "nowrap",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      "&:hover": {
        color: "text",
      },
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        background: "control.raised",
        color: "text",
        borderColor: "transparent",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
      "&:disabled": {
        opacity: "[0.55]",
        cursor: "default",
      },
    },
  },
});

const segmentedClasses = segmentedRecipe();

const smallToggleRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    whiteSpace: "nowrap",
    font: "[inherit]",
    height: "controlSm",
    paddingBlock: "0",
    paddingInlineStart: "4",
    paddingInlineEnd: "4",
    fontSize: "caption",
    lineHeight: "[22px]",
    borderTopLeftRadius: "sm",
    borderTopRightRadius: "sm",
    borderBottomLeftRadius: "sm",
    borderBottomRightRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    background: "bg.sunken",
    color: "text",
    cursor: "pointer",
    "&:hover": {
      borderColor: "text.muted",
    },
    '&:disabled:not([aria-busy="true"])': {
      opacity: "[0.55]",
      cursor: "default",
    },
    '&[aria-busy="true"], &:disabled[aria-busy="true"]': {
      opacity: "[1]",
      cursor: "default",
    },
    "&:disabled:hover": {
      borderColor: "border",
    },
    '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
      background: "control.bg",
      borderColor: "hairline",
      color: "text",
      fontWeight: "medium",
    },
  },
  variants: {
    attached: {
      none: {},
      left: {
        borderTopRightRadius: "none",
        borderBottomRightRadius: "none",
      },
      right: {
        borderTopLeftRadius: "none",
        borderBottomLeftRadius: "none",
        borderLeftWidth: "0",
        paddingInlineStart: "2",
        paddingInlineEnd: "3",
      },
    },
    iconOnly: {
      true: {
        flex: "none",
        paddingInlineStart: "3",
        paddingInlineEnd: "3",
      },
      false: {},
    },
    spinning: {
      true: {
        "& svg": {
          transformOrigin: "[50% 50%]",
          animationName: "spinnerSpin",
          animationDuration: "[0.85s]",
          animationTimingFunction: "[linear]",
          animationIterationCount: "[infinite]",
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
    attached: "none",
    iconOnly: false,
    spinning: false,
  },
});

const attachedGroupClass = css({
  display: "inline-flex",
  alignItems: "stretch",
});

const authorPopupClass = css({
  minWidth: "[240px]",
});

const authorSearchClass = css({
  padding: "2",
});

const authorInputClass = css({
  width: "full",
  boxSizing: "border-box",
  paddingBlock: "2",
  paddingInline: "4",
  font: "[inherit]",
  fontSize: "small",
  color: "text",
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "sm",
  "&:focus": {
    outline: "[none]",
    borderColor: "accent",
  },
});

const searchbarClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingBlock: "1",
  paddingInline: "4",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  background: "bg",
  "&:focus-within": {
    borderColor: "accent",
  },
});

const searchInputClass = css({
  flex: "[1]",
  minWidth: "[0]",
  font: "[inherit]",
  paddingBlock: "1",
  paddingInline: "2",
  border: "none",
  background: "transparent",
  color: "text",
  "&:focus": {
    outline: "[none]",
  },
});

const searchStatusClass = css({
  fontSize: "caption",
});

const refineClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "3",
  color: "text.muted",
  fontSize: "caption",
});

const dividerClass = css({
  width: "[1px]",
  height: "[18px]",
  background: "border.muted",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- inline spacing around refine divider
  marginInline: "1",
  flex: "none",
});

const refineLabelClass = css({
  color: "text.muted",
  fontSize: "caption",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- trailing spacing before review group
  marginInlineEnd: "1",
  userSelect: "none",
});

const footerClass = css({
  color: "text.muted",
  fontSize: "caption",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- top spacing preserves base.css .pr-browser-footer
  marginTop: "2",
});

const linkBtnClass = css({
  border: "none",
  background: "transparent",
  color: "accent",
  cursor: "pointer",
  font: "[inherit]",
  padding: "0",
  "&:disabled": {
    color: "text.muted",
    cursor: "default",
  },
});

const bannerRecipe = cva({
  base: {
    paddingBlock: "3",
    paddingInline: "4.5",
    borderRadius: "control",
    fontSize: "caption",
  },
  variants: {
    tone: {
      warn: {
        color: "yellow",
        background: "[color-mix(in srgb, {colors.yellow} 12%, {colors.bg})]",
      },
      error: {
        color: "red",
        background: "[color-mix(in srgb, {colors.red} 12%, {colors.bg})]",
      },
    },
  },
});

const statusClass = css({
  color: "text.muted",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- vertical spacing preserves base.css .pr-browser-status
  marginBlock: "2",
  paddingInline: "4",
});

const loadingClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4.5",
  paddingBlockStart: "2",
});

const groupPopupClass = css({
  width: "[320px]",
  maxWidth: "[calc(100vw - 32px)]",
  overflow: "hidden",
});

export const tableScrollClass = css({
  overflowX: "auto",
  // Nothing scrolls sideways, and a scroll box would only keep the selection's actions
  // (`selectionHeadClass`) from sticking to the top of the page.
  "&[data-fits]": {
    overflowX: "visible",
  },
});

export const tableClass = css({
  width: "full",
  borderCollapse: "separate",
  borderSpacing: "[0]",
  fontSize: "body",
  tableLayout: "fixed",
  minWidth: "[980px]",
  "& :where(th, td)": {
    paddingInline: "4",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "border.muted",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  "& :where(td)": {
    paddingBlock: "3",
    height: "browseRowH",
    verticalAlign: "middle",
  },
});

/**
 * The header row holds the column names or, while selecting, the selection's actions
 * (`selectionBar`); one height for both keeps the rows still when they swap.
 */
const theadRowClass = css({
  height: "[33px]",
  "& th": {
    textAlign: "left",
    // oxlint-disable-next-line @pandacss/prefer-token -- 500 weight preserves base.css .pr-browser-table th
    fontWeight: "[500]",
    color: "text.muted",
    fontSize: "small",
    paddingBlock: "2",
    "& svg": {
      verticalAlign: "[-2px]",
    },
    "&[data-align='right']": {
      textAlign: "right",
    },
  },
});

/** The header row while selecting: it stays in view, so the actions do on a long list. */
const selectionRowClass = css({
  "& th": {
    position: "sticky",
    top: "0",
    zIndex: "local",
    background: "bg",
  },
});

/**
 * The title's header cell while selecting: its actions run on over the later columns' names.
 * Twice the class, so it wins over the header row's own cells.
 */
const selectionHeadClass = css({
  "&&": {
    paddingBlock: "0",
    overflow: "visible",
    color: "text",
    zIndex: "canvasCard",
  },
});

export const colWidthRecipe = cva({
  // The As column narrows with the compact table (one tag and a `+N`), so the title keeps its room.
  compoundVariants: [{ col: "as", compact: true, css: { width: "[136px]" } }],
  variants: {
    compact: {
      true: {},
      false: {},
    },
    col: {
      court: { width: "[26px]" },
      repo: { width: "[168px]" },
      number: { width: "[72px]" },
      title: {},
      author: { width: "[132px]" },
      as: { width: "[208px]" },
      size: { width: "[132px]" },
      role: { width: "[40px]" },
      rev: { width: "[40px]" },
      checks: { width: "[40px]" },
      comments: { width: "[46px]" },
      created: { width: "[76px]" },
      updated: { width: "[76px]" },
      actions: { width: "[92px]" },
    },
  },
});

const sizeCellClass = css({
  whiteSpace: "nowrap",
  textAlign: "right",
});

const thTitleInnerClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
});

const checkboxClass = css({
  flex: "none",
  width: "[12px]",
  height: "[12px]",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- reset global checkbox margin
  margin: "0",
  cursor: "pointer",
});

/** The checkbox's room while not selecting, so entering the mode moves no title. */
const checkboxSlotClass = css({
  flex: "none",
  width: "[12px]",
});

export const rowRecipe = cva({
  base: {
    cursor: "pointer",
    "&:hover": {
      background: "bg.sunken",
    },
    "&:hover [data-browse-part='row-actions'] button, &:focus-within [data-browse-part='row-actions'] button, &[data-active] [data-browse-part='row-actions'] button":
      {
        opacity: "[1]",
      },
  },
  variants: {
    open: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 4%, transparent)]",
        "&:hover": {
          background: "[color-mix(in srgb, {colors.accent} 8%, {colors.control.hover})]",
        },
      },
      false: {},
    },
    selected: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 8%, transparent)]",
        "&:hover": {
          background: "[color-mix(in srgb, {colors.accent} 12%, {colors.control.hover})]",
        },
      },
      false: {},
    },
    active: {
      true: {
        background: "bg.sunken",
        outline: "[1px solid {colors.accent}]",
        // oxlint-disable-next-line @pandacss/prefer-token -- 1px inset outline offset preserves base.css .pr-browser-row.active
        outlineOffset: "[-1px]",
      },
      false: {},
    },
    stackMember: {
      true: {
        "& td": {
          borderBottomColor: "hairline.soft",
        },
        "& td:first-child": {
          // oxlint-disable-next-line @pandacss/prefer-token -- 1px inset stack edge preserves base.css .pr-browser-stack-member
          boxShadow: "[inset 1px 0 0 {colors.stack.edge}]",
        },
        "& td:last-child": {
          // oxlint-disable-next-line @pandacss/prefer-token -- 1px inset stack edge preserves base.css .pr-browser-stack-member
          boxShadow: "[inset -1px 0 0 {colors.stack.edge}]",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    open: false,
    selected: false,
    active: false,
    stackMember: false,
  },
});

const courtDotRecipe = cva({
  base: {
    display: "inline-block",
    width: "[8px]",
    height: "[8px]",
    borderRadius: "full",
    background: "current",
    verticalAlign: "middle",
    fontSize: "xs",
    color: "border.muted",
  },
  variants: {
    side: {
      author: { color: "text.muted" },
      reviewers: { color: "text.muted" },
      nobody: { color: "border.muted" },
    },
    yours: {
      true: { color: "accent" },
      false: {},
    },
  },
});

const checksToneRecipe = cva({
  variants: {
    tone: {
      success: { color: "green" },
      failing: { color: "red" },
      pending: { color: "yellow" },
      unknown: { color: "text.muted" },
    },
  },
});

const mutedNowrapCellClass = css({
  color: "text.muted",
  whiteSpace: "nowrap",
});

/**
 * The As cell's tags, from the multi-identity chunk (a merged answer's rows only). The cell's
 * width comes from the colgroup, so the empty fallback while the chunk loads shifts nothing.
 */
const AsCell = ({
  identityKeys,
  compact,
  sources,
}: {
  identityKeys: readonly string[];
  compact: boolean;
  sources?: readonly BrowseSource[];
}): ReactNode => {
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.IdentityTags identityKeys={identityKeys} max={compact ? 1 : 2} sources={sources} />
    </IdentityUiBoundary>
  );
};

/** The identity row's placeholder while its chunk loads: the row's height, so nothing below moves. */
const identityRowSlotClass = css({
  height: "controlSm",
  flex: "none",
});

const repoTextClass = css({
  display: "block",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const numberCellClass = css({
  fontFamily: "mono",
  color: "text.muted",
  whiteSpace: "nowrap",
});

export const titleCellClass = css({
  minWidth: "[0]",
});

export const titleInnerClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
});

export const titleTextClass = css({
  flex: "[0 1 auto]",
  minWidth: "[3em]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const openTabGlyphClass = css({
  display: "inline-block",
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "current",
  verticalAlign: "middle",
  color: "accent",
  flex: "none",
});

const stackLayerClass = css({
  flex: "none",
  display: "inline-grid",
  placeItems: "center",
  minWidth: "[18px]",
  height: "[18px]",
  paddingBlock: "0",
  paddingInline: "2",
  borderRadius: "smAlt",
  fontSize: "caption",
  fontWeight: "semibold",
  fontVariantNumeric: "tabular-nums",
  color: "purple",
  background: "[color-mix(in srgb, {colors.purple} 14%, {colors.bg})]",
});

const targetBranchClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  height: "[18px]",
  lineHeight: "[18px]",
  paddingBlock: "0",
  paddingInline: "3",
  borderRadius: "full",
  fontFamily: "mono",
  fontSize: "caption",
  color: "text.muted",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline.soft",
  maxWidth: "[140px]",
});

const targetBranchTextClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const labelsClusterClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "[var(--chip-cluster-gap, {spacing.2})]",
  verticalAlign: "middle",
  flex: "[0 0 auto]",
  overflow: "hidden",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- cancels title line gap to match --chip-cluster-offset
  marginLeft: "[calc(var(--chip-cluster-offset, {spacing.4}) - {spacing.3})]",
  "&[data-measuring]": {
    visibility: "hidden",
  },
});

export const labelChipClass = css({
  flex: "none",
  display: "inline-block",
  height: "[18px]",
  lineHeight: "[16px]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  fontSize: "small",
  color: "text",
  background: "control.bg",
  boxSizing: "border-box",
  maxWidth: "[calc(14ch + 18px)]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const labelsMoreClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  height: "[18px]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  fontSize: "small",
  color: "text",
  background: "control.bg",
  boxSizing: "border-box",
  whiteSpace: "nowrap",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- matches --chip-cluster-offset when no real chips precede it
  marginLeft: "[calc(var(--chip-cluster-offset, {spacing.4}) - {spacing.3})]",
  "[data-browse-part='labels-cluster'] + &": {
    // oxlint-disable-next-line @pandacss/no-margin-properties -- matches --chip-cluster-gap when following real chips
    marginLeft: "[calc(var(--chip-cluster-gap, {spacing.2}) - {spacing.3})]",
  },
  "&[data-measuring]": {
    visibility: "hidden",
  },
});

const authorCellClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  maxWidth: "full",
  verticalAlign: "middle",
});

const authorAvatarClass = css({
  flex: "none",
});

const authorLoginClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const revCellClass = css({
  textAlign: "center",
});

const commentsCellRecipe = cva({
  variants: {
    unresolved: {
      true: { fontWeight: "semibold" },
      false: {},
    },
  },
});

const dateCellClass = css({
  color: "text.muted",
  whiteSpace: "nowrap",
  fontSize: "caption",
});

export const rowActionsCellClass = css({
  textAlign: "right",
  whiteSpace: "nowrap",
});

export const rowActionsInnerClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  "& button": {
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    background: "transparent",
    color: "text.muted",
    borderRadius: "smAlt",
    fontFamily: "mono",
    fontSize: "small",
    paddingBlock: "px",
    paddingInline: "2.5",
    cursor: "pointer",
    opacity: "[var(--browse-control-opacity, 1)]",
    "& kbd": {
      font: "[inherit]",
      color: "inherit",
    },
    "&:hover, &:focus-visible": {
      opacity: "[1]",
      color: "text",
      borderColor: "text.muted",
    },
  },
});

const titleTipClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1.5",
  maxWidth: "[360px]",
});

const titleTipHeadClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  flexWrap: "wrap",
});

const titleTipRefClass = css({
  fontWeight: "semibold",
  color: "text",
});

const titleTipBranchesClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  color: "text.muted",
});

const titleTipTextClass = css({
  color: "text",
});

const titleTipEventsClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- top spacing preserves PrBrowser.module.css .title-tip-events
  marginTop: "1",
  paddingTop: "2",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  fontSize: "caption",
});

const groupHeaderRowClass = css({
  "& td": {
    paddingTop: "5",
    fontWeight: "semibold",
    color: "text.muted",
    borderBottom: "none",
  },
});

const groupBarClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  minWidth: "[0]",
});

const groupToggleClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  paddingTop: "1",
  paddingBottom: "1",
  paddingInlineEnd: "3",
  paddingInlineStart: "2",
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- negative indent aligns toggle text with table edge
  marginLeft: "[-4px]",
  border: "none",
  borderRadius: "sm",
  background: "transparent",
  font: "[inherit]",
  color: "inherit",
  cursor: "pointer",
  minWidth: "[0]",
  "&:hover, &:focus-visible": {
    background: "control.hover",
    color: "text",
  },
});

const groupChevronClass = css({
  flex: "none",
  color: "text.muted",
});

const groupStackIconClass = css({
  flex: "none",
  color: "purple",
});

const groupRepoNameClass = css({
  fontWeight: "semibold",
  color: "text",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const groupCountClass = css({
  flex: "none",
  fontSize: "caption",
  fontWeight: "normal",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
});

const openAllGroupBtnClass = css({
  // oxlint-disable-next-line @pandacss/no-margin-properties -- right-align group action inside flex bar
  marginLeft: "auto",
  display: "inline-flex",
  alignItems: "center",
  gap: "2.5",
  height: "iconXs",
  paddingBlock: "0",
  paddingInline: "4",
  font: "[inherit]",
  fontSize: "caption",
  color: "text.muted",
  background: "transparent",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  borderRadius: "sm",
  cursor: "pointer",
  "&:hover, &:focus-visible": {
    color: "text",
    background: "control.bg",
    borderColor: "hairline",
  },
});

const stackHeaderRowClass = css({
  "& td": {
    height: "auto",
    paddingBlock: "3",
    paddingInline: "4",
    fontSize: "caption",
    background: "stack.tint",
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "stack.edge",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "hairline.soft",
  },
  "& td:first-child": {
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: "stack.edge",
    borderTopLeftRadius: "md",
  },
  "& td:last-child": {
    borderRightWidth: "1px",
    borderRightStyle: "solid",
    borderRightColor: "stack.edge",
    borderTopRightRadius: "md",
  },
});

const stackHeaderCollapsedClass = css({
  borderBottomLeftRadius: "md",
});

const stackHeaderCollapsedEndClass = css({
  borderBottomRightRadius: "md",
});

const stackLabelClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  "& > svg": {
    color: "purple",
  },
});

const stackNameClass = css({
  color: "text",
  fontWeight: "semibold",
});

const stackCountClass = css({
  color: "text.muted",
});

const stackFooterRowClass = css({
  "& td": {
    height: "auto",
    paddingTop: "2",
    paddingBottom: "2.5",
    paddingInline: "4",
    fontSize: "caption",
    color: "text.muted",
    background: "stack.tint",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "stack.edge",
  },
  "& td:first-child": {
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: "stack.edge",
    borderBottomLeftRadius: "md",
  },
  "& td:last-child": {
    borderRightWidth: "1px",
    borderRightStyle: "solid",
    borderRightColor: "stack.edge",
    borderBottomRightRadius: "md",
  },
});

const stackBaseClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2.5",
  "& code": {
    fontFamily: "mono",
    fontSize: "caption",
    color: "text",
  },
});

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

/** The PR's page on the host's web origin; `undefined` while the origin is unknown. */
const prUrl = (webUrl: WebUrlBuilder | undefined, pr: BrowsePrRow): string | undefined =>
  webUrl?.(prPagePath(pr));

/** Same guarded-clipboard shape as `DiffPane.tsx`'s `copyCommentLink`. */
const copyText = (value: string, successToast: string, failureToast = "Could not copy"): void => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (!clipboard) {
    toast(failureToast);
    return;
  }
  void clipboard
    .writeText(value)
    .then(() => toast(successToast))
    .catch(() => toast(failureToast));
};

const copyPrUrl = (url: string): void => copyText(url, "Link copied", "Could not copy link");

const pluralPr = (n: number): string => `${n} pull request${n === 1 ? "" : "s"}`;

/**
 * The degraded-fetch banner (design §3.5/§3.7). F17: this used to render a
 * static "refresh in a moment" whenever `resetAt` was present, instead of
 * the live countdown the spec actually promises — mirrors
 * `PrSelector.tsx`'s own `RemoteStatus` (same `secondsUntil` helper, so the
 * two surfaces' countdowns can't drift apart). Module-scope for the same
 * reason `Row` is: a component defined inside `PrBrowser`'s body would get
 * remounted (and its own `setInterval` restarted) on every parent render.
 */
const DegradedBanner = ({ remote }: { remote: RemoteSearchState }): ReactNode => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const limited = remote.status === "rate-limited" || remote.status === "budget";
  useEffect(() => {
    if (!limited || remote.resetAt === undefined) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [limited, remote.resetAt]);

  if (limited) {
    const seconds = secondsUntil(remote.resetAt, nowMs);
    return (
      <p className={bannerRecipe({ tone: "warn" })} role="status">
        GitHub rate-limited{seconds === null ? "" : ` — retry in ${seconds}s`}. Showing what purr
        already has.
      </p>
    );
  }
  if (remote.status === "offline") {
    return (
      <p className={bannerRecipe({ tone: "warn" })} role="status">
        Offline — showing what purr already has.
      </p>
    );
  }
  if (remote.code === "sso-required" && remote.url) {
    return (
      <p className={bannerRecipe({ tone: "error" })} role="alert">
        <a href={remote.url} target="_blank" rel="noreferrer">
          {remote.message ?? "Search failed"}
        </a>
        {" — showing what purr already has."}
      </p>
    );
  }
  if (remote.code === "org-restricted" && remote.url) {
    return (
      <p className={bannerRecipe({ tone: "error" })} role="alert">
        {remote.message ?? "Search failed"}{" "}
        <a href={remote.url} target="_blank" rel="noreferrer">
          Request approval
        </a>
        {" — showing what purr already has."}
      </p>
    );
  }
  if ((remote.code === "not-found-or-inaccessible" || remote.code === "forbidden") && remote.hint) {
    return (
      <p className={bannerRecipe({ tone: "error" })} role="alert">
        {remote.message ?? "Search failed"} — showing what purr already has.
        <br />
        {patHintMessage(remote.hint)}
      </p>
    );
  }
  return (
    <p className={bannerRecipe({ tone: "error" })} role="alert">
      {remote.message ?? "Search failed"} — showing what purr already has.
    </p>
  );
};

/** Row click/Enter: plain click opens (non-blocking, activates the tab);
 * ⌘/Ctrl-click opens in the background and keeps the dashboard on screen
 * (design §3.4). The row's own title/author/state ride along as the new tab's
 * identity snapshot (tab-identity design §5) — free, and it is what a
 * BACKGROUND tab (no session, possibly ever) has to live on. `at` is the
 * fetch time of the page this row came from, never `Date.now()`: the snapshot
 * must not claim to be fresher than the data it was made from. */
const onRowClick = (
  pr: BrowsePrRow,
  at: number,
  event: { metaKey: boolean; ctrlKey: boolean },
): void => {
  const identity = identityFromBrowseRow(pr, at);
  if (event.metaKey || event.ctrlKey) openPrBackground(refOf(pr), identity, pr.via);
  else openPr(refOf(pr), identity, pr.via);
};

/** What the dashboard keeps of a page itself, beside the query cache. */
type KeptPage = Pick<BrowseList, "rows" | "sources" | "stamps">;

const EMPTY_BROWSE_PAGE: KeptPage = { rows: [], stamps: [] };
const NO_BROWSE_PAGES: readonly KeptPage[] = [];
const NO_HOSTS: BrowseList["hosts"] = [];

/**
 * `page`, and of each server that gave nothing this time what it was `last` read with: a server
 * that is late or failing is out of date, not gone. Its accounts say which of the two it is, and
 * its rows name none to open them with (`lastPartsOf`).
 */
export const withLastKnown = <P extends KeptPage & Pick<BrowseList, "hosts">>(
  page: P,
  last: KeptPage,
): P => {
  const absent = new Map(
    page.hosts.flatMap((said) => (said.status === "ok" ? [] : [[said.host, said] as const])),
  );
  const { hosts, rows, stamps } = lastPartsOf(page, last, [...absent.keys()]);
  if (hosts.size === 0) return page;
  const now = new Map((page.sources ?? []).map((source) => [source.identityKey, source]));
  const known = (last.sources ?? []).flatMap((source): BrowseSource[] => {
    const { identityKey, readAt, lastGoodAt = readAt } = source;
    const answered = now.get(identityKey);
    if (answered !== undefined) return [answered];
    const host = last.stamps.find((stamp) => stamp.identityKey === identityKey)?.host;
    const said = host === undefined || !hosts.has(host) ? undefined : absent.get(host);
    if (said === undefined) return [];
    return said.status === "failed"
      ? [{ identityKey, lastGoodAt, status: "error", message: said.remote?.message }]
      : [{ identityKey, lastGoodAt, status: "loading" }];
  });
  const listed = new Set(known.map(({ identityKey }) => identityKey));
  const sources = [
    ...known,
    ...(page.sources ?? []).filter(({ identityKey }) => !listed.has(identityKey)),
  ];
  return {
    ...page,
    rows: [...page.rows, ...rows.map(({ via: _via, ...row }) => row)],
    stamps: [...page.stamps, ...stamps],
    sources: sources.length === 0 ? undefined : sources,
  };
};

/**
 * The status each account that a first page was read as has in it, by its revision. One the page
 * doesn't name has its server's: ok only where that one answered well.
 */
const statusesOf = (
  { sources, stamps }: KeptPage,
  hosts: BrowseList["hosts"],
): Map<string, BrowseSource["status"]> =>
  new Map(
    stamps.map(({ host, identityKey, revision }) => {
      const named = sources?.find((source) => source.identityKey === identityKey);
      const said = hosts.find((server) => server.host === host);
      const answered = said?.status === "ok" && (said.remote?.status ?? "ok") === "ok";
      const unnamed = answered ? "ok" : said?.status === "loading" ? "loading" : "error";
      return [revision, named?.status ?? unnamed];
    }),
  );

/** The accounts whose rows further pages go on in: those that answered on the first page. */
const answeredIn = (statuses: ReadonlyMap<string, BrowseSource["status"]>): ReadonlySet<string> =>
  new Set([...statuses].flatMap(([revision, status]) => (status === "ok" ? [revision] : [])));

/**
 * Whether the pages loaded after a first page on which `begun` had answered no longer go on from
 * it as it is `now`: an account answers that had not answered then (its rows have no place in the
 * chain's cursor), or one of the chain can't be read any more (it is signed out, removed, left out
 * by the filter or not loaded), so its loaded rows no longer belong to the list. One that is only
 * late or failing stays: its last rows are shown, and the server keeps its place. Accounts go by
 * their revisions, so one that was built anew, or that GitHub has named since, is another one.
 */
const pagingChainOutdated = (
  begun: ReadonlySet<string>,
  now: ReadonlyMap<string, BrowseSource["status"]>,
): boolean => {
  const joined = [...answeredIn(now)].some((revision) => !begun.has(revision));
  const gone = [...begun].some((revision) => {
    const status = now.get(revision);
    return (
      status === undefined ||
      status === "unselected" ||
      status === "signed-out" ||
      status === "not-live"
    );
  });
  return joined || gone;
};

/**
 * ✓ approved / ✎ changes requested / 💬 commented / ○ requested-or-required
 * / – none (design §3.4, extended). Reads the REVIEWER-DERIVED decision
 * (`effectiveReviewDecision`), not the raw `BrowsePrRow.reviewDecision` —
 * that field is GitHub's branch-protection verdict, `""` -> `null`
 * UNCONDITIONALLY on any repo without required-reviewer protection,
 * regardless of how many people actually approved or requested changes
 * (verified live on purr's own repo — F2). `REVIEW_REQUIRED` is the one
 * exception: it IS the raw field, read directly, because it is exactly the
 * branch-protection signal with no reviewer-derived equivalent — and the
 * one case that already reads correctly on an unprotected repo (it simply
 * never appears there).
 */
// The shared status icons (`statusIcons.tsx`), so a review state looks the
// same here as in the review pill and the tab card. "No review" has no
// status of its own there, so it gets a muted dash here.
const NO_REVIEW_ICON = <Minus size={12} className={inlineIconClass} aria-hidden="true" />;
const REV_ICON: Record<ReturnType<typeof effectiveReviewDecision>, ReactElement> = {
  APPROVED: STATUS_MARK_ICON.approved,
  CHANGES_REQUESTED: STATUS_MARK_ICON.changes_requested,
  COMMENTED: STATUS_MARK_ICON.commented,
  REQUESTED: STATUS_MARK_ICON.requested,
  NONE: NO_REVIEW_ICON,
};

const revIcon = (pr: BrowsePrRow): ReactElement =>
  pr.reviewDecision === "REVIEW_REQUIRED"
    ? STATUS_MARK_ICON.requested
    : REV_ICON[effectiveReviewDecision(pr)];

const REV_TITLE: Record<ReturnType<typeof effectiveReviewDecision>, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  COMMENTED: "Commented",
  REQUESTED: "Review requested",
  NONE: "No review",
};

const revTitle = (pr: BrowsePrRow): string =>
  pr.reviewDecision === "REVIEW_REQUIRED"
    ? "Review required"
    : REV_TITLE[effectiveReviewDecision(pr)];

/** Own compact glyph — `ChecksIndicator` expects the full per-check rollup
 * payload the search API doesn't return, only the head commit's aggregate
 * state, so this is a small dedicated mapping (deviation #4's sibling: same
 * color tokens, not the same component). */
const CHECKS_GLYPH: Record<
  string,
  { icon: ReactElement; tone: "success" | "failing" | "pending"; label: string }
> = {
  SUCCESS: {
    icon: STATUS_MARK_ICON.checks_success,
    tone: "success",
    label: "Checks passing",
  },
  FAILURE: {
    icon: STATUS_MARK_ICON.checks_failure,
    tone: "failing",
    label: "Checks failing",
  },
  ERROR: {
    icon: STATUS_MARK_ICON.checks_failure,
    tone: "failing",
    label: "Checks errored",
  },
  PENDING: {
    icon: STATUS_MARK_ICON.checks_running,
    tone: "pending",
    label: "Checks running",
  },
  EXPECTED: {
    icon: STATUS_MARK_ICON.checks_queued,
    tone: "pending",
    label: "Checks expected",
  },
};
const ChecksGlyph = ({ checks }: { checks: BrowsePrRow["checks"] }): ReactNode => {
  const entry = checks === null ? null : CHECKS_GLYPH[checks];
  if (!entry) {
    return (
      <span className={checksToneRecipe({ tone: "unknown" })} aria-label="No checks" role="img">
        {NO_REVIEW_ICON}
      </span>
    );
  }
  return (
    // The repo convention is the rich `Tooltip`, not a native `title` —
    // see "no browser titles" in docs/guide.md.
    <Tooltip content={entry.label}>
      <span className={checksToneRecipe({ tone: entry.tone })} aria-label={entry.label} role="img">
        {entry.icon}
      </span>
    </Tooltip>
  );
};

/** Filled when it's the viewer's own move (`verdict.yours`), hollow
 * otherwise; `data-side` carries author/reviewers/nobody for styling.
 * Tooltip is `deriveCourt`'s own `headline`+`why` — the real
 * heuristic's prose, not a re-derived string. `threadBlind` (item 6,
 * final-batch review) says so explicitly when this verdict came from
 * `browseCourt.ts`'s adapter (no per-row thread data) rather than the
 * header's own full-fidelity session+review payload — so this dot never
 * reads as equally authoritative as a verdict that actually had thread
 * data to work with. */
const CourtDot = ({
  verdict,
  threadBlind,
}: {
  verdict: CourtVerdict;
  threadBlind: boolean;
}): ReactNode => {
  const label = verdict.headline ? `${verdict.headline} — ${verdict.why}` : verdict.why;
  const tooltip = threadBlind ? `${label} (without thread data)` : label;
  return (
    // The repo convention is the rich `Tooltip`, not a native `title`. No
    // `tabIndex` here (unlike `Header.tsx`'s single court/state chip): this
    // glyph repeats up to 100 times per page, and each row is already
    // keyboard-reachable via j/k, not Tab — adding a tab stop per row would
    // make Tab-only navigation of the page impractical. `aria-label` still
    // carries the same text to a screen reader without needing focus.
    <Tooltip content={tooltip}>
      <span
        data-browse-part="court-dot"
        data-side={verdict.side}
        data-yours={verdict.yours ? "" : undefined}
        className={courtDotRecipe({ side: verdict.side, yours: verdict.yours })}
        aria-label={tooltip}
      />
    </Tooltip>
  );
};

/** A/R/V glyph cluster — author / requested-reviewer / already-reviewed,
 * each for any of your logins (`you`).
 * `M` (mentioned) is only ever known while the Mentioned filter is active
 * (accepted gap §5), so it is derived from `filter`, not from a row field. */
const yourRole = (pr: BrowsePrRow, you: readonly string[], filter: PrInvolvement): string => {
  if (you.length === 0) return "";
  const parts: string[] = [];
  if (isYou(pr.author, you)) parts.push("A");
  if (pr.reviewRequests.some((r) => isYou(r.login ?? (r.team ? `team:${r.team}` : null), you))) {
    parts.push("R");
  }
  if (pr.latestReviews.some((r) => isYou(r.author, you))) parts.push("V");
  if (filter === "mentions") parts.push("M");
  return parts.join("");
};

/** The role column's letters, spelled out for its tooltip. A bare "A" or
 * "RV" means nothing on its own, and the column header only says "You". */
const ROLE_NAMES: Record<string, string> = {
  A: "You authored it",
  R: "Your review is requested",
  V: "You reviewed it",
  M: "You are mentioned",
};
const roleTitle = (role: string): string =>
  role
    .split("")
    .map((letter) => ROLE_NAMES[letter] ?? letter)
    .join(" · ");

/**
 * Each column's header cell, keyed the same way the row's cells are, so the
 * `<thead>` is generated from `columns` rather than hand-ordered beside it.
 * The glyph columns carry an `aria-label` and no visible text — a header
 * reading "●" or "y" would be noise for a sighted reader and nonsense for a
 * screen reader.
 */
const COLUMN_HEADERS: Record<
  BrowseColumnId,
  { children?: ReactNode; "aria-label"?: string; "data-align"?: "right" }
> = {
  court: { "aria-label": "Court" },
  repo: { children: "Repo" },
  number: { children: "#" },
  title: { children: "Title" },
  author: { children: "Author" },
  as: { children: "As" },
  size: { children: "Size", "data-align": "right" },
  role: { children: "You", "aria-label": "Your role" },
  rev: { children: "Rev", "aria-label": "Review" },
  checks: { children: "CI", "aria-label": "Checks" },
  comments: {
    children: <MessageSquare size={12} aria-hidden="true" />,
    "aria-label": "Comments",
  },
  created: { children: "Created" },
  updated: { children: "Updated" },
  actions: { "aria-label": "Actions" },
};

/**
 * A tooltip body that names an action AND shows the key that runs it — the
 * app's convention for a control whose visible glyph IS its key hint
 * (`Header.tsx` spells its keys into the tooltip text instead, because its
 * glyphs are icons that already say what they do). The `<kbd>` is the
 * accessible, styleable form of "press this"; the trigger keeps its own
 * `aria-label`, so the accessible NAME is still the action, never the key.
 */
const KeyHintTip = ({ label, hint }: { label: string; hint: string }): ReactNode => (
  <>
    {label} <Kbd variant="tooltip">{hint}</Kbd>
  </>
);

const DEFAULT_BASE_BRANCHES = new Set(["main", "master"]);

const nonDefaultBaseOf = (pr: BrowsePrRow): string | null => {
  const effectiveBase = pr.stack ? pr.stack.baseRefName : pr.baseRefName;
  if (!effectiveBase || DEFAULT_BASE_BRANCHES.has(effectiveBase)) return null;
  return effectiveBase;
};

const openRowsAsNamedGroup = (
  groupRows: readonly BrowsePrRow[],
  groupName: string,
  color: TabGroupColor,
  rowsAt: number,
): void => {
  const keys: string[] = [];
  for (const pr of groupRows) {
    const ref = refOf(pr);
    const key = ref.locator;
    keys.push(key);
    openPrBackground(ref, identityFromBrowseRow(pr, rowsAt), pr.via);
  }
  if (keys.length === 0) return;
  const existing = useUi.getState().tabGroups.find((g) => g.name === groupName);
  if (existing) {
    addTabsToGroup(existing.id, keys);
    toast(`Updated ${groupName}`);
  } else {
    createTabGroup(keys, groupName, color);
    toast(`Opened ${keys.length} in ${groupName}`);
  }
};

const PrRowTitleTip = ({
  refText,
  pr,
  act,
}: {
  refText: string;
  pr: BrowsePrRow;
  act: ReturnType<typeof tabActivity> | null;
}): ReactNode => (
  <div className={titleTipClass}>
    <div className={titleTipHeadClass}>
      <span className={titleTipRefClass}>{refText}</span>
      {(pr.baseRefName || pr.headRefName) && (
        <span className={titleTipBranchesClass}>
          {pr.baseRefName || "base"} ← {pr.headRefName || "head"}
        </span>
      )}
    </div>
    <span className={titleTipTextClass}>{pr.title}</span>
    {act && act.tooltipLines.length > 0 && (
      <div className={titleTipEventsClass}>
        {act.tooltipLines.map((line, idx) => (
          // Unseen events, newest first, rebuilt on render: position is identity.
          // oxlint-disable-next-line no-array-index-key -- see above
          <span key={idx}>
            <StatusLineView line={line} />
          </span>
        ))}
        {act.tooltipMore > 0 && <span>+{act.tooltipMore} more</span>}
      </div>
    )}
  </div>
);

/**
 * The chip cluster's `column-gap`, read from the DOM ONCE and remembered.
 *
 * It resolves `--chip-cluster-gap`, a static design token with the same value in
 * every row and every theme, so reading it per row per measurement was 100
 * redundant `getComputedStyle` calls — the one API here that is guaranteed to
 * force a style recalculation — on every layout change. Cached against the
 * document rather than a module-level `let` alone, so a test rendering into a
 * fresh document is not handed another document's number.
 */
let cachedChipGap: { doc: Document; px: number } | null = null;
const chipGapPx = (cluster: Element): number => {
  const doc = cluster.ownerDocument;
  if (cachedChipGap?.doc === doc) return cachedChipGap.px;
  const px = Number.parseFloat(getComputedStyle(cluster).columnGap) || 0;
  cachedChipGap = { doc, px };
  return px;
};

/**
 * Measures how many of a row's label chips actually FIT, and returns that
 * count plus the ref the cluster must carry.
 *
 * Why measurement rather than the tier bound alone: chips are `flex: none`
 * inside a cluster that clips (that is what protects the collapse chip — see
 * `LabelChips` below), so `text-overflow` never fires on a chip and the
 * cluster cuts it mid-glyph instead. Rendering the tier's bound blind produced
 * chips 0px and 1.9px wide sitting next to a "+4" that was counting something
 * else entirely. Only the browser knows a chip's width, so only the browser
 * can answer "how many fit".
 *
 * The protocol is two renders, never more, per (layout width, tier, label
 * list):
 *
 *  1. The MEASURING render puts all `bound` chips in the cluster plus a
 *     collapse chip carrying this row's widest possible text, and marks both
 *     `data-measuring` (which hides them, belt-and-braces — a
 *     `useLayoutEffect` already runs before paint, so the torn intermediate is
 *     never shown).
 *  2. `fitChipCount` turns the measured numbers into k, one `setState`
 *     follows, and the FITTED render draws exactly k whole chips.
 *
 * The available width is a property of the LINE, not of the cluster's own box:
 *
 *     available = the cluster's current width + the line's own spare width
 *
 * and it is computed TWICE from the one pass, because whether the fitted row
 * needs a collapse chip at all depends on the answer:
 *
 *     withoutCollapse = clusterWidth + spare + the collapse chip's own cost
 *     withCollapse    = clusterWidth + spare
 *
 * A row whose labels all fit renders no collapse chip, so measuring it as
 * though it had one loses that chip's width for nothing. It is not a rounding
 * error: the stand-in costs 35.25px of line (a 31.25px "+N" chip, the 6px line
 * gap, its own −2px margin), and at 1180px that was every single-label row
 * collapsing to "1 label" — 10 of 10 measured — when the label's own name would
 * have fitted the moment the chip it was making room for went away. So `all`
 * below is tried against the unreserved budget first, and only a row that
 * really does have to hide something is measured against the reserved one.
 * (The chip a k = 0 row actually renders is the wider "N labels" form, 64.36px
 * and 72.36px of line; nothing budgets for that — the table's `min-width` floor
 * is what guarantees the title column can hold it, and is calibrated against
 * exactly that line.)
 *
 * Reading the CLUSTER's own width as "available" — which this did at first —
 * is circular, and off by exactly one chip. The cluster is content-sized, so
 * whenever the line has room to spare its box is precisely the chips it
 * contains: `available === sum(bound chips)`, the 1px margin then rejects the
 * last one, and the effective cap comes out one below the documented bound on
 * every row with slack. At the 800–1023px tier, whose bound is 1, that meant a
 * chip could never be drawn AT ALL — 25 of 75 labelled rows showed "1 label"
 * with ~290px of free space beside it.
 *
 * The spare term is the line's width less the EXTENT its items actually
 * occupy, not `clientWidth − scrollWidth`: `scrollWidth` is defined as at least
 * `clientWidth`, so a line with room to spare reports the two as equal and the
 * whole correction collapses to zero (the off-by-one survived a first attempt
 * at this fix for exactly that reason). Measuring the extent as
 * `max(right) − min(left)` over the items — rather than the simpler
 * `lineRight − lastItemRight` — costs one loop over at most five rects and buys
 * two things.
 *
 * One: it is correct whichever inline direction the line runs in. Under
 * `dir=rtl` a line packs from the right, so the edge form reads the whole
 * unused width as spare — measured on a real row, 291.5px of phantom room where
 * the true spare was 45.25px, which draws the tier's bound unconditionally.
 * purr has no RTL support anywhere, so this is latent rather than a bug today;
 * the extent form costs nothing to be right about it, and (verified on the same
 * row) is identical to the edge form in LTR, 47.25px both ways.
 *
 * Two: the collapse chip's own cost on the line falls out of the same rects, as
 * the difference between the extent with it and the extent without it, so no
 * gap or margin has to be re-derived in JS.
 *
 * The measurement happens AFTER the flex layout has squeezed the title as far
 * as it will go (the title is the only shrinkable item — see
 * `.pr-browser-title-text`), so the spare term is genuinely "what is left once
 * the title has yielded". It goes NEGATIVE when the line is over, which is
 * what lets the fit drop chips, and positive when there is room, which is what
 * lets it keep them.
 *
 * All reads happen in one layout-effect phase with no interleaved writes, so
 * the browser computes layout once however many rows are on screen; the guard
 * on `shown === null` is what makes this a fixed two-render protocol rather
 * than a measure/render loop. A width change re-enters step 1 (nothing is
 * cached across widths — the available width is exactly what changed).
 *
 * Measuring with a collapse chip present even when the row may not end up
 * needing one is deliberate: it makes the available width a floor rather than
 * a guess, so the fit can be conservative by at most that chip's ~31px but can
 * never overflow. The alternative — measuring without it and then discovering
 * one is needed — puts a chip on the line that was never budgeted for, and
 * since the collapse chip is last on the line, the cell would clip exactly the
 * thing it exists to protect.
 */
const useFittedChipCount = (
  labels: BrowsePrRow["labels"],
  bound: number,
  lineKey: string,
): {
  clusterRef: RefObject<HTMLSpanElement | null>;
  /** The fitted count, or `null` while step 1 (the measuring render) is live. */
  shown: number | null;
} => {
  const clusterRef = useRef<HTMLSpanElement>(null);
  // The identity of the thing being measured. Anything in it changing means
  // the previous answer is stale and step 1 has to run again — `lineKey` is
  // everything OUTSIDE the cluster that moves the width available to it (see
  // `Row`), and the rest is the cluster's own content.
  const measureKey = `${lineKey}|${bound}|${labels.map((label) => label.name).join("\u0000")}`;
  const [fit, setFit] = useState<{ key: string; shown: number }>({ key: "", shown: 0 });
  const shown = fit.key === measureKey ? fit.shown : null;

  useLayoutEffect(() => {
    if (shown !== null) return;
    const cluster = clusterRef.current;
    if (!cluster) {
      // No cluster to measure means the row is rendering no chips at all
      // (`bound` is 0), which is already the settled answer.
      setFit({ key: measureKey, shown: 0 });
      return;
    }
    // Batched: every read below, then exactly one write (the `setFit`).
    // FRACTIONAL chip widths (`getBoundingClientRect`, not `offsetWidth`):
    // flex sizes boxes to fractions of a pixel, and rounding each chip UP
    // while rounding the container DOWN manufactures a 1px overflow out of an
    // exact fit.
    const gap = chipGapPx(cluster);
    const widths = [...cluster.children].map((chip) => chip.getBoundingClientRect().width);
    const clusterWidth = cluster.getBoundingClientRect().width;
    const line = cluster.parentElement;
    // A missing parent cannot happen in this component's markup; falling back
    // to no spare just reproduces the old conservative answer, not a throw.
    const items = line
      ? [...line.children].map((item) => ({ item, rect: item.getBoundingClientRect() }))
      : [];
    const extentOf = (of: typeof items): number =>
      of.length === 0
        ? 0
        : Math.max(...of.map((each) => each.rect.right)) -
          Math.min(...of.map((each) => each.rect.left));
    const extent = extentOf(items);
    const sansCollapse = items.filter(
      (each) => each.item.getAttribute("data-browse-part") !== "labels-more",
    );
    const spare = line ? line.getBoundingClientRect().width - extent : 0;
    // What the collapse chip costs the line: its width, the gap before it and
    // its own margin, all at once — see this hook's doc.
    const collapseCost = sansCollapse.length === items.length ? 0 : extent - extentOf(sansCollapse);
    const withCollapse = clusterWidth + spare;
    // Every label fitting means the fitted row renders NO collapse chip, so
    // that is the budget to try first; anything less has to hide something and
    // is measured against the reserved budget instead.
    const all = fitChipCount(widths, gap, withCollapse + collapseCost, widths.length);
    setFit({
      key: measureKey,
      shown: all === labels.length ? all : fitChipCount(widths, gap, withCollapse, widths.length),
    });
  }, [measureKey, shown]);

  return { clusterRef, shown };
};

/**
 * A row's GitHub labels: the chips that FIT (at most the width tier's bound —
 * see `lib/browseColumns.ts`) plus ONE collapse chip for whatever is left.
 *
 * Why a bound at all: the table is `table-layout: fixed`, so a long label list
 * has nowhere to go but DOWN, and a row that grows to two lines for its
 * labels breaks the scan rhythm of every row around it (a real six-label PR
 * measured 52px against its neighbours' 33px).
 *
 * Why the collapse chip is a SIBLING of the chip cluster rather than its last
 * child: the title cell clips (`overflow: hidden`, the rule that stops any
 * column painting over the next), so whatever sits at the end of the title
 * line is what gets cut — and that was the chip saying how much is hidden.
 * With the cluster as the clipping/shrinking box and the collapse chip beside
 * it at `flex: none`, the chips are what gets cut and the count never is
 * (measured before this: 42% of the "+N" drawn at 1280px, none at 800px, with
 * its tooltip unreachable because there was nothing left to hover). See
 * `.pr-browser-labels` in styles.css for the flex mechanics, including the
 * nested arrangement that looked equivalent and was not.
 *
 * A chip is now drawn in full or not drawn — `useFittedChipCount` above is
 * what makes that true, and it is why the cluster's own clipping should never
 * actually be reached. When nothing fits, this is a single "N labels" chip.
 *
 * BOTH affordances carry the same tooltip: every one of the row's label names,
 * not just the hidden tail. A row whose labels all fit has no collapse chip to
 * hover, and either affordance should answer the same question — what are this
 * row's labels.
 */
const LabelChips = ({
  labels,
  chipLimit,
  lineKey,
}: {
  labels: BrowsePrRow["labels"];
  /** The width tier's UPPER bound. The count actually drawn is measured. */
  chipLimit: number;
  /** Everything outside this cluster that moves the width available to it —
   * see `Row`, which composes it. Purely a CHANGE SIGNAL: the measurement
   * reads real geometry from the DOM, this only says the last answer is
   * stale. */
  lineKey: string;
}): ReactNode => {
  const bound = Math.min(chipLimit, labels.length);
  const { clusterRef, shown } = useFittedChipCount(labels, bound, lineKey);
  if (labels.length === 0) return null;
  // Step 1 renders the bound; step 2 renders what fit.
  const measuring = shown === null;
  const chipCount = shown ?? bound;
  const hidden = labels.length - chipCount;
  const allNames = labels.map((label) => label.name).join(", ");
  return (
    <>
      {chipCount > 0 && (
        <Tooltip content={allNames}>
          <span
            className={labelsClusterClass}
            data-browse-part="labels-cluster"
            ref={clusterRef}
            data-measuring={measuring || undefined}
          >
            {labels.slice(0, chipCount).map((label) => (
              <span
                key={label.name}
                data-browse-chip=""
                className={labelChipClass}
                style={{ background: `color-mix(in srgb, #${label.color} 13%, var(--bg))` }}
              >
                {label.name}
              </span>
            ))}
          </span>
        </Tooltip>
      )}
      {/* While measuring, the collapse chip stands in at its WIDEST for this
       * row ("+<total>"), so the width the chips are measured against is a
       * width the real chip can never exceed once k is known. */}
      {(measuring || hidden > 0) && (
        // A SIBLING of the cluster, not its last child — see
        // `labelsClusterClass` above for why.
        <Tooltip content={allNames}>
          <span
            className={labelsMoreClass}
            data-browse-part="labels-more"
            data-browse-chip=""
            data-measuring={measuring || undefined}
          >
            {measuring ? `+${labels.length}` : browseLabelSummary(hidden, chipCount)}
          </span>
        </Tooltip>
      )}
    </>
  );
};

/**
 * One table row. Module-scope, not defined inside `PrBrowser` — a component
 * defined INSIDE another component's body gets a fresh function identity on
 * every parent render, which makes React treat every render's `<Row/>` as a
 * different element TYPE and remount its `<tr>` from scratch. That is
 * silent in normal use but fatal to anything that holds a DOM reference
 * across a render (a test's `fireEvent.click(previouslyFoundRow)`, but also
 * a real browser's own text selection or focus inside a row) — the node
 * goes stale the moment anything upstream re-renders.
 */
const Row = ({
  pr,
  index,
  activeIndex,
  you,
  filter,
  columns,
  compact,
  sources,
  chipLimit,
  layoutWidth,
  isOpenTab,
  selected,
  selecting,
  liveActivity,
  mark,
  fullFidelityVerdict,
  member,
  rowsAt,
  onSelect,
  onToggleSelect,
}: {
  pr: BrowsePrRow;
  index: number;
  activeIndex: number;
  /** The logins that count as you on the row's server, one stable array for every row of it. */
  you: readonly string[];
  filter: PrInvolvement;
  /** The visible column set, in order — the SAME list the `<colgroup>` and
   * the `<thead>` are built from, so a row can never hand a cell to the
   * wrong `<col>`'s width. See `lib/browseColumns.ts`. */
  columns: readonly BrowseColumn[];
  compact: boolean;
  sources?: readonly BrowseSource[];
  /** The UPPER BOUND on labels that get their own chip at this width
   * (`browseLabelChipLimit`); the count actually drawn is measured per row. */
  chipLimit: number;
  /** The dashboard's layout width, from ONE `ResizeObserver` in `PrBrowser`
   * rather than one per row (100 observers reporting the same resize is 100
   * callbacks and 100 chances to interleave a read with a write). Only ever
   * compared for inequality, so jsdom's lack of `ResizeObserver` leaves it a
   * perfectly good constant 0. */
  layoutWidth: number;
  isOpenTab: boolean;
  selected: boolean;
  /** Whether rows are being selected: each row then has its checkbox. */
  selecting: boolean;
  liveActivity: PrActivityPayload | undefined;
  mark: LastSeenMark | undefined;
  /** When the page these rows came from was fetched — the `asOf` any identity
   * snapshot taken from this row is stamped with. */
  rowsAt: number;
  /** The header's own full-fidelity verdict, when this row is ALSO an open
   * tab with a session+review payload already cached (item 6, final-batch
   * review) — `undefined` otherwise, in which case `deriveCourtForRow`'s
   * thread-blind adapter is the best this row can do, and `CourtDot` says
   * so in its tooltip rather than presenting it as equally authoritative. */
  fullFidelityVerdict: CourtVerdict | undefined;
  /** Set only when this row sits inside a rendered stack card (a group with
   * >1 visible member) — carries the row's own layer position, shown as the
   * title's layer badge in place of the per-row stack chip. */
  member?: { position: number };
  onSelect: (key: string) => void;
  onToggleSelect: (key: string, shiftKey: boolean) => void;
}): ReactNode => {
  const verdict = fullFidelityVerdict ?? deriveCourtForRow(pr, you);
  const role = yourRole(pr, you, filter);
  const url = prUrl(useWebUrl(), pr);
  const tabGroups = useUi((state) => state.tabGroups);
  const key = keyOf(pr);
  const ref = `${pr.repoPath}#${pr.number}`;
  const isInCustomGroup = useMemo(
    () => tabGroups.some((g) => g.keys.includes(key)),
    [tabGroups, key],
  );

  const rowState = browseRowState(pr);
  const targetBase = !member && !compact ? nonDefaultBaseOf(pr) : null;
  const act = useMemo(
    () => (isOpenTab && liveActivity ? tabActivity(liveActivity, mark, you) : null),
    [isOpenTab, liveActivity, mark, you],
  );
  const rowSince = useMemo(
    () => (isOpenTab && liveActivity ? sessionSince(liveActivity, mark, you) : null),
    [isOpenTab, liveActivity, mark, you],
  );

  // Everything OUTSIDE the label cluster that changes the width available to
  // it, so `LabelChips` re-measures when any of it moves. Two entries are easy
  // to miss and both were, each with its own measured symptom: the COLUMN SET
  // (widening the scope adds the Repo column and takes 168px off Title with no
  // resize at all — three chips rendered into room for two, the third cut) and
  // the TITLE itself. The badges and the open-tab glyph share the title line
  // too, so they count as well.
  const lineKey = [
    layoutWidth,
    columns.map((column) => column.id).join(","),
    isOpenTab,
    rowState ?? "",
    targetBase ?? "",
    rowSince?.text ?? "",
    // The stack chip is another sibling on the same line — a row that
    // gains/loses one (a stack membership answer landing after the row's
    // first paint) moves the space left for label chips exactly like the
    // state badge/draft chip already do above.
    Boolean(pr.stack),
    // The TITLE, because the line's spare width is measured after the title
    // has taken (or been squeezed out of) its own room: a refetch that changes
    // only the title changes how much is left for chips, in both directions. A
    // long→short edit used to leave a row saying "1 label" with 172px free,
    // and short→long used to overflow.
    pr.title,
  ].join("|");
  // Keyed by column id and rendered through `columns` below — never as a
  // hand-ordered JSX list. See `lib/browseColumns.ts` for why.
  const cells: Record<BrowseColumnId, ReactNode> = {
    court: (
      <td key="court">
        <CourtDot verdict={verdict} threadBlind={fullFidelityVerdict === undefined} />
      </td>
    ),
    repo: (
      <td key="repo" className={mutedNowrapCellClass}>
        {/* Truncation (the shared cell rule clips every fixed-width column —
         * see `tableClass`) would otherwise silently eat the tail
         * of a long `owner/repo`, so the full ref is one hover away, the
         * same treatment the title gets. */}
        <Tooltip content={pr.repoPath}>
          <span className={repoTextClass}>{pr.repoPath}</span>
        </Tooltip>
      </td>
    ),
    number: (
      <td key="number" data-browse-part="number" className={numberCellClass}>
        #{pr.number}
      </td>
    ),
    title: (
      <td key="title" className={titleCellClass}>
        {/* The flex line lives on this wrapper, not on the `<td>` — see
         * `titleInnerClass`/`rowActionsCellClass` above
         * for what `display: flex` on a table cell costs. */}
        <span data-browse-part="title-inner" className={titleInnerClass}>
          {selecting ? (
            <input
              type="checkbox"
              data-row-checkbox=""
              className={checkboxClass}
              aria-label={`Select ${ref}`}
              checked={selected}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const shiftKey =
                  "shiftKey" in event.nativeEvent && Boolean(event.nativeEvent.shiftKey);
                onToggleSelect(key, shiftKey);
              }}
            />
          ) : (
            <span className={checkboxSlotClass} aria-hidden="true" />
          )}
          {isOpenTab && (
            <Tooltip content="Open in a review session">
              <Chip data-browse-part="open-session-chip" tone="tint">
                <span className={openTabGlyphClass} aria-hidden="true" />
                <span>Open</span>
              </Chip>
            </Tooltip>
          )}
          {/* Mirrors `SessionsMenu`'s `positionLabel` prefix ("23 · ") — a
           * sibling of the truncating title span, not folded into it, so a
           * long title still ellipsizes on its own and the position stays
           * fully visible regardless. */}
          {member && (
            <span
              data-browse-part="stack-layer"
              className={stackLayerClass}
              aria-label={`Layer ${member.position}`}
            >
              {member.position}
            </span>
          )}
          {/* F15: the title text alone gets the ellipsis treatment — the
           * glyph/chips beside it stay full-size regardless of how long the
           * title is, rather than the whole cell (and everything in it)
           * getting clipped together. */}
          <Tooltip content={<PrRowTitleTip refText={ref} pr={pr} act={act} />}>
            <span data-browse-part="title-text" className={titleTextClass}>
              {pr.title}
            </span>
          </Tooltip>
          {/* Inside a stack card the card's header already names the stack and
           * the badge gives the layer, so the chip only shows on a stack row
           * that stands alone. */}
          {pr.stack && !member && <Chip size="inherit">{stackChipLabel(pr.stack)}</Chip>}
          <SessionStateBadge
            state={rowState}
            size={rowState === "merged" || rowState === "closed" ? "xs" : "sm"}
          />
          {targetBase && (
            <Tooltip content={`Targets branch ${targetBase}`}>
              <span className={targetBranchClass}>
                <GitBranch size={10} aria-hidden="true" />
                <span className={targetBranchTextClass}>{targetBase}</span>
              </span>
            </Tooltip>
          )}
          <SessionSinceView since={rowSince} />
          <LabelChips labels={pr.labels} chipLimit={chipLimit} lineKey={lineKey} />
        </span>
      </td>
    ),
    author: (() => {
      const authorLabel = pr.author ? formatGitHubAuthor(pr.author, pr.authorIsBot) : "";
      return (
        <td key="author" className={mutedNowrapCellClass}>
          {authorLabel ? (
            <Tooltip content={authorLabel}>
              <span className={authorCellClass}>
                <Avatar
                  login={authorLabel}
                  avatarUrl={pr.authorAvatarUrl}
                  size={16}
                  className={authorAvatarClass}
                />
                <span className={authorLoginClass}>{authorLabel}</span>
              </span>
            </Tooltip>
          ) : (
            ""
          )}
        </td>
      );
    })(),
    size: (
      <td key="size" className={sizeCellClass}>
        <DiffSizeStat
          additions={pr.additions}
          deletions={pr.deletions}
          changedFiles={pr.changedFiles}
          withTooltip
          align="end"
        />
      </td>
    ),
    as: (
      <td key="as" className={mutedNowrapCellClass}>
        {pr.as !== undefined && pr.as.length > 0 ? (
          <AsCell identityKeys={pr.as} compact={compact} sources={sources} />
        ) : null}
      </td>
    ),
    role: role ? (
      <Tooltip key="role" content={roleTitle(role)}>
        <td className={mutedNowrapCellClass}>{role}</td>
      </Tooltip>
    ) : (
      <td key="role" className={mutedNowrapCellClass} />
    ),
    rev: (
      <Tooltip key="rev" content={revTitle(pr)}>
        <td className={revCellClass} aria-label={revTitle(pr)}>
          {revIcon(pr)}
        </td>
      </Tooltip>
    ),
    checks: (
      <td key="checks">
        <ChecksGlyph checks={pr.checks} />
      </td>
    ),
    comments: (
      <td
        key="comments"
        className={commentsCellRecipe({ unresolved: Boolean(pr.unresolvedThreads) })}
      >
        {pr.commentsCount}
      </td>
    ),
    created: (
      <td key="created" className={dateCellClass}>
        {relativeTime(pr.createdAt)}
      </td>
    ),
    updated: (
      <td key="updated" className={dateCellClass}>
        {relativeTime(pr.updatedAt)}
      </td>
    ),
    actions: (
      <td key="actions" data-browse-part="row-actions" className={rowActionsCellClass}>
        <span data-browse-part="row-actions-inner" className={rowActionsInnerClass}>
          <Tooltip
            content={
              <KeyHintTip label={`Copy link to ${ref}`} hint={shortcutText("browse.copyLink")} />
            }
          >
            <button
              type="button"
              aria-label={`Copy link to ${ref}`}
              disabled={url === undefined}
              onClick={(event) => {
                event.stopPropagation();
                if (url !== undefined) copyPrUrl(url);
              }}
            >
              <Kbd variant="plain">{shortcutText("browse.copyLink")}</Kbd>
            </button>
          </Tooltip>
          <Tooltip content="Open on GitHub">
            <button
              type="button"
              aria-label={`Open ${ref} on GitHub`}
              disabled={url === undefined}
              onClick={(event) => {
                event.stopPropagation();
                if (url !== undefined) openInBrowser(url);
              }}
            >
              <ExternalLink size={12} aria-hidden="true" />
            </button>
          </Tooltip>
          <Menu.Root>
            <Menu.Trigger
              type="button"
              aria-label={`Actions for ${ref}`}
              onClick={(event) => event.stopPropagation()}
            >
              <Ellipsis size={14} aria-hidden="true" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                <Menu.Popup tone="pop">
                  <SessionRowMenuItems
                    tab={refOf(pr)}
                    tabTitle={pr.title ?? ref}
                    headRefName={pr.headRefName || undefined}
                    tabGroups={tabGroups}
                    isInCustomGroup={isInCustomGroup}
                    isOpenSession={isOpenTab}
                    onEnsureOpen={() =>
                      openPrBackground(refOf(pr), identityFromBrowseRow(pr, rowsAt), pr.via)
                    }
                    onClose={() => closeTab(refOf(pr))}
                  />
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </span>
      </td>
    ),
  };
  const isActive = index === activeIndex;
  return (
    <tr
      data-browse-row=""
      className={rowRecipe({
        open: isOpenTab,
        selected,
        active: isActive,
        stackMember: Boolean(member),
      })}
      {...(isActive ? { "data-active": "" } : {})}
      {...(isOpenTab ? { "data-open-tab": "" } : {})}
      {...(selected ? { "data-selected": "" } : {})}
      {...(member ? { "data-stack-member": "" } : {})}
      aria-selected={selecting ? selected : isActive}
      // While selecting, the whole row is the checkbox's target; Ctrl/Cmd-click still opens in
      // the background. Shift extends the selection, not the page's text selection.
      onMouseDown={(event) => {
        if (selecting && event.shiftKey) event.preventDefault();
      }}
      onClick={(event) => {
        onSelect(key);
        if (selecting && !event.metaKey && !event.ctrlKey) onToggleSelect(key, event.shiftKey);
        else onRowClick(pr, rowsAt, event);
      }}
    >
      {columns.map((column) => cells[column.id])}
    </tr>
  );
};

const DEFAULT_STALE_DAYS: StaleDays = 7;

const SORT_FIELD_LABELS: Record<SortField, string> = {
  updated: "Updated",
  created: "Created",
  court: "Court",
  checks: "Checks",
  size: "Size",
};

/** Persisted browse prefs, read once at mount — later changes go through
 * `persistGlobal` from the setters below, same convention as every other
 * `uiState` consumer. */
const initialPrefs = () => {
  const saved = readGlobal();
  return {
    filter: saved.browseFilter ?? DEFAULT_INVOLVEMENT,
    authors: [...(saved.browseAuthors ?? [])],
    identities: [...(saved.browseIdentities ?? [])],
    // "Open" / "Recently closed" (design §3.2's state toggle) — the one
    // refinement-shaped control that DOES refetch, because it changes the
    // row set rather than filtering what's already in hand.
    state: saved.browseState ?? "open",
    sortField: saved.browseSortField ?? "updated",
    sortDirection: saved.browseSortDirection ?? "desc",
    groupByRepoOn: saved.browseGroupByRepo ?? false,
    refinements: new Set<RefinementId>(saved.browseRefinements ?? []),
    review: saved.browseReview ?? DEFAULT_REVIEW,
    staleDays: saved.browseStaleDays ?? DEFAULT_STALE_DAYS,
  };
};

const keyOf = (pr: BrowsePrRow): string => pr.locator;

/** A row's `groupByStack` key (task 5): a row joins a group only when its
 * OWN `stack` is a real object — `null`/`undefined` both fall through to
 * `groupByStack`'s own singleton handling, same rule `groupTabs` uses for
 * tabs. The group key is the stack's own key, named by the server (the same
 * one a tab's stack group takes), never re-derived here. */
const rowStackKeyOf = (pr: BrowsePrRow): StackGroupKey | null =>
  pr.stack
    ? {
        groupKey: pr.stack.key,
        position: pr.stack.position,
        stack: { number: pr.stack.number, size: pr.stack.size, baseRefName: pr.stack.baseRefName },
      }
    : null;

export const PrBrowser = (): ReactNode => (
  <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>
    <PrBrowserInner />
  </ReadScopeProvider>
);

const NO_YOU: YouByHost = [];

const PrBrowserInner = (): ReactNode => {
  const currentRepo = useStartedInRepo();
  // One cached observer: every server's stored identities and `you` (stable while the
  // answer is) for every consumer below.
  const accounts = useAccounts();
  const you = accounts?.you ?? NO_YOU;
  // "Draft" only where a server's provider has draft PRs: hidden, and a saved one not applied,
  // until one says so.
  const draftsOffered = offeredAnywhere(accounts)?.draftState === true;
  const recents = useRecentPrs();
  const tabs = useUi((state) => state.tabs);
  const tabGroups = useUi((state) => state.tabGroups);
  const lastSeen = useUi((state) => state.lastSeen);
  const activity = useHeldActivity(tabs);

  const [prefs, setPrefs] = useState(initialPrefs);
  const [menuOpen, setMenuOpen] = useState(false);
  const [authorQuery, setAuthorQuery] = useState("");
  const [searchText, setSearchText] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  // The last answer whose remote status was ok: rows and `sources` together, so the degraded
  // path shows a page with the sources it was merged from.
  const [lastGood, setLastGood] = useState<BrowseList | undefined>(undefined);
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<Set<string>>(() => new Set());
  const [groupingOpen, setGroupingOpen] = useState(false);
  // On from the Select button or the first row selected by keyboard, until the reader leaves it:
  // a filter that hides every selected row doesn't.
  const [selecting, setSelecting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const authorTriggerRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Whichever of the two scope-menu triggers is currently rendered — the
  // chip's own name button, or its global-scope "Search in owner/repo…"
  // stand-in — never both at once, so one ref covers either: `ScopeMenu`'s
  // `onClose` refocuses it, matching `PrSelector.tsx`'s own chip.
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  // The button that last opened the scope menu — the chip, its global-scope
  // stand-in, or the empty table's "Pick an org or repo" link — so closing
  // the menu returns focus there. Falls back to `scopeTriggerRef` when that
  // button is gone (picking a scope unmounts the link).
  const scopeMenuOpener = useRef<HTMLButtonElement | null>(null);
  const toggleScopeMenu = (event: MouseEvent<HTMLButtonElement>): void => {
    scopeMenuOpener.current = event.currentTarget;
    setMenuOpen(!menuOpen);
  };

  // F6: the keyboard layer (`onKeyDown` below) lives on this DIV, but a
  // keydown event only ever reaches a listener if the event's TARGET is
  // the element itself or one of its descendants — a div with no
  // `tabIndex` is never a valid focus target, so until the user clicked
  // something focusable INSIDE the table (a row, the search box), every
  // keystroke's target was `document.body` and never bubbled in at all.
  // `tabIndex={-1}` makes the container programmatically focusable
  // (without adding it to the Tab order — there's nothing to visibly focus
  // ON, it's a capture zone) and this effect claims focus once on mount,
  // so `/`, `j`/`k`, `1`-`7` etc. all work the instant the dashboard opens.
  useEffect(() => {
    // `preventScroll`: this focus only arms the keyboard layer. A plain
    // focus() scrolled the landing down to the table on every load, hiding
    // the Open sessions list above it.
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  // ONE `ResizeObserver` for the whole table, feeding the `layoutWidth` every
  // row's label-fit measurement keys off (see `LabelChips`). On this container
  // rather than the `<table>` because the container is always mounted (the
  // table is not — it has loading and empty states) and because the table's
  // width is a pure function of it (`width: 100%` over a `min-width` floor).
  // Rows read their OWN geometry from the DOM; this only says "it moved".
  //
  // Rounded to whole pixels and compared before storing, so fractional
  // scrollbar jitter cannot re-enter the measuring pass for all 100 rows on
  // every animation frame.
  const [layoutWidth, setLayoutWidth] = useState(0);
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      setLayoutWidth((previous) => (previous === width ? previous : width));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // SHARED with the finder's inline selector (`PrSelector.tsx` variant=
  // "inline") — one chip, per the design, via `lib/landingScope.ts`: an
  // explicit choice made in either surface is visible in the other on the
  // same render, and both persist under the SAME `finderScope.inline` slot.
  const chosenScope = useLandingScope();
  const remembered = useRememberedScope("inline");
  // Null until the server has read the remembered chip: no list is asked for meanwhile, for a
  // scope guessed here would show another repository's.
  const knownScope =
    chosenScope ??
    initialScope({
      currentPr: null,
      remembered: remembered.scope,
      startedIn: currentRepo?.scope,
      recent: recents.data?.rows[0] ?? null,
    });
  const scope = knownScope ?? ALL_SCOPE;
  const scopeError = knownScope === null ? remembered.error : null;

  const setAuthors = (next: readonly string[]): void => {
    const normalized = normalizeGitHubLogins(next);
    setPrefs((prev) => ({ ...prev, authors: normalized }));
  };
  const toggleAuthor = (login: string): void => {
    const canonical = normalizeGitHubLogin(login) ?? login;
    const lower = canonical.toLowerCase();
    const has = prefs.authors.some((a) => a.toLowerCase() === lower);
    setAuthors(
      has ? prefs.authors.filter((a) => a.toLowerCase() !== lower) : [...prefs.authors, canonical],
    );
  };

  // Single mechanism for clearing authors on scope change (covers both
  // `chooseScope` and external `setLandingScope` updates) without a render
  // frame that fetches the new scope with the old authors.
  const currentScopeKey = knownScope?.scope ?? "";
  const [lastScopeKey, setLastScopeKey] = useState(currentScopeKey);
  const scopeJustChanged = lastScopeKey !== currentScopeKey;
  if (scopeJustChanged) {
    setLastScopeKey(currentScopeKey);
    // A scope nobody chose follows what is known: whose PRs to show was chosen, and stands.
    if (chosenScope !== null && prefs.authors.length > 0)
      setPrefs((prev) => ({ ...prev, authors: [] }));
  }
  const activeAuthors = prefs.authors;
  // Saved in one place, after render: covers picks, clears and the scope
  // change above (which may not write during render).
  const savedAuthorsKey = prefs.authors.join(",");
  useEffect(() => {
    persistGlobal({ browseAuthors: prefs.authors });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- savedAuthorsKey tracks prefs.authors content
  }, [savedAuthorsKey]);

  const queryClient = useQueryClient();
  const chooseScope = (next: ScopePayload): void => {
    setLandingScope(next);
    keepScope(queryClient, "inline", next);
    setMenuOpen(false);
  };

  const setFilter = (next: PrInvolvement): void => {
    setPrefs((prev) => ({ ...prev, filter: next }));
    persistGlobal({ browseFilter: next });
  };
  const setBrowseState = (next: "open" | "closed"): void => {
    setPrefs((prev) => ({ ...prev, state: next }));
    persistGlobal({ browseState: next });
  };
  const setSortField = (next: SortField): void => {
    setPrefs((prev) => ({ ...prev, sortField: next }));
    persistGlobal({ browseSortField: next });
  };
  const setSortDirection = (next: SortDirection): void => {
    setPrefs((prev) => ({ ...prev, sortDirection: next }));
    persistGlobal({ browseSortDirection: next });
  };
  const setGroupByRepoOn = (next: boolean): void => {
    setPrefs((prev) => ({ ...prev, groupByRepoOn: next }));
    persistGlobal({ browseGroupByRepo: next });
  };
  const setStaleDays = (next: StaleDays): void => {
    setPrefs((prev) => ({ ...prev, staleDays: next }));
    persistGlobal({ browseStaleDays: next });
  };
  const setReview = (next: BrowseReview): void => {
    setPrefs((prev) => ({ ...prev, review: next }));
    persistGlobal({ browseReview: next });
  };
  const toggleRefinement = (id: RefinementId): void => {
    setPrefs((prev) => {
      const next = new Set(prev.refinements);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      persistGlobal({ browseRefinements: [...next] });
      return { ...prev, refinements: next };
    });
  };

  // Only `updated`/`created` are real fetch qualifiers; `court`/`checks` are
  // purely local re-orderings of whatever the server already returned
  // (sorted `updated-desc`, a reasonable base order for either).
  const fetchSort = prefs.sortField === "created" ? "created-desc" : "updated-desc";
  // The Created filter's own opt-in (src/browse.ts's `withUnresolvedThreads`
  // — never measured against a live budget, so it rides on the fetch only
  // when BOTH the filter that makes it meaningful AND the refinement that
  // consumes it are active).
  const unresolvedAvailable = prefs.filter === "author";
  const authorFilterDisabled = prefs.filter === "author";
  const effectiveAuthors = authorFilterDisabled ? [] : activeAuthors;
  const unresolvedThreads = unresolvedAvailable && prefs.refinements.has("unresolved");
  const authorsKey = effectiveAuthors.join(",");
  // The identity filter: sent (and part of the key) only while two or more identities are
  // stored, the same condition under which the server answers with `sources`. Which of them can
  // act, and which one serves, is the server's answer (`sources`), never decided here. On
  // involvement filters, multi-select persists in `browseIdentities`. On `All` (1-search budget),
  // an explicit single-identity pick lives in ephemeral `allIdentity` (reset when scope changes
  // so org/repo-aware auto-selection picks the right identity).
  const storedIdentities =
    accounts !== null && accounts.identities.length >= 2 ? accounts.identities : undefined;
  const isAllFilter = prefs.filter === "all";
  const [allIdentity, setAllIdentity] = useState<string | null>(null);
  useEffect(() => {
    setAllIdentity(null);
  }, [currentScopeKey]);
  const selectedIdentities = useMemo(() => {
    if (storedIdentities === undefined) return undefined;
    if (isAllFilter) {
      if (allIdentity !== null && storedIdentities.some((i) => i.identityKey === allIdentity)) {
        return [allIdentity];
      }
      return undefined;
    }
    // In stored order, so one set is one cache key whatever order it was clicked in.
    const known = storedIdentities
      .map((identity) => identity.identityKey)
      .filter((identityKey) => prefs.identities.includes(identityKey));
    return known.length > 0 ? known : undefined;
  }, [storedIdentities, isAllFilter, allIdentity, prefs.identities]);
  const identitiesKey = (selectedIdentities ?? []).join(",");
  const unfilteredAuthorParams: BrowseParams = useMemo(
    () => ({
      scope: currentScopeKey,
      filter: prefs.filter,
      state: prefs.state,
      sort: fetchSort,
      recentlyClosed: prefs.state === "closed",
      unresolvedThreads,
      ...(selectedIdentities === undefined ? {} : { identities: selectedIdentities }),
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- identitiesKey tracks selectedIdentities content
    [currentScopeKey, prefs.filter, prefs.state, fetchSort, unresolvedThreads, identitiesKey],
  );
  const setIdentities = (next: readonly string[] | null): void => {
    if (isAllFilter) {
      setAllIdentity(next && next.length === 1 ? next[0]! : null);
      return;
    }
    const identityKeys = next === null ? [] : [...next];
    setPrefs((prev) => ({ ...prev, identities: identityKeys }));
    persistGlobal({ browseIdentities: identityKeys });
  };
  const browseParams: BrowseParams = useMemo(
    () => ({
      ...unfilteredAuthorParams,
      ...(effectiveAuthors.length > 0 ? { authors: effectiveAuthors } : {}),
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- authorsKey tracks effectiveAuthors content
    [unfilteredAuthorParams, authorsKey],
  );

  // Gated per design §3.5: 60s while visible+focused, paused whenever the
  // last fetch itself landed in a degraded status (rate-limited/budget/
  // offline/error) or the shared budget's `remaining` dropped under the
  // design's literal 500-point floor, and sooner while a source is still
  // loading. `useBrowsePrs` reads all of that from the query's own latest
  // answer (see `browseRefetchInterval`).
  const activeAndFocused = useVisibleAndFocused();
  const browse = useBrowsePrs(browseParams, activeAndFocused, { passive: knownScope === null });
  const unfilteredBrowse = useBrowsePrs(unfilteredAuthorParams, false, { passive: true });
  // `browse.isFetching` is true for a silent background poll too (the
  // refetch interval above) — spinning the toolbar icon on every one of
  // those would animate the chrome every few seconds with nothing the user
  // did to explain it. Tracked separately so only an explicit click spins
  // the icon, the same split Header's own refresh button makes between its
  // in-flight action key and the header's other, unrelated polls.
  const [manualRefreshing, setManualRefreshing] = useState(false);
  // A filter change is something the user did too: until its own result
  // lands the table shows the previous filter's rows (keepPreviousData), so
  // the icon spins for that fetch as well. Not while the same list is read
  // again because an account moved.
  const otherList = browse.data !== undefined && !isPageOf(browse.data, browseParams);
  const refreshing = manualRefreshing || (browse.isFetching && otherList);

  // What stands in for a list until it answers may be another one's: that is never its last good.
  const goodPage = browse.data?.remote.status === "ok" && !otherList ? browse.data : undefined;
  useEffect(() => {
    if (goodPage) {
      setLastGood((last) => withLastKnown(goodPage, last ? keptParts(last) : EMPTY_BROWSE_PAGE));
    }
  }, [goodPage]);

  // "Load more" (design §3.5/§7): an imperative fetch per page, kept OUTSIDE
  // React Query's own cache (a cursor-keyed query per page would just be
  // more cache entries to invalidate together) and reset whenever the
  // FETCH KEY itself changes — a filter/scope/state/sort switch starts over
  // at page 1, but a same-key background refresh does not disturb pages
  // already loaded. A deliberate refresh, and a first page whose sources no
  // longer match the ones the chain began from, start over too.
  const [extraPages, setExtraPages] = useState<readonly KeptPage[]>(NO_BROWSE_PAGES);
  // undefined: the first page's cursor applies; null: the last Load-more page had none (exhausted).
  const [nextCursor, setNextCursor] = useState<BrowseList["next"] | null>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  // Which Load-more chain an answer belongs to: bumped whenever paging starts over, so an answer
  // that lands after a filter switch (or after a change of sources restarted the list) is
  // dropped instead of appending to, or ending, the new list.
  const pagingEpoch = useRef(0);
  // The accounts that had answered on the first page the loaded ones go on from (`answeredIn`).
  const [chain, setChain] = useState<ReadonlySet<string> | undefined>(undefined);
  const restartPaging = useCallback((): void => {
    pagingEpoch.current += 1;
    setChain(undefined);
    setExtraPages(NO_BROWSE_PAGES);
    setNextCursor(undefined);
    setLoadingMore(false);
  }, []);
  useEffect(() => {
    restartPaging();
    // F5: the last-good degrade fallback was NOT keyed by the fetch — a
    // filter/scope/state/sort switch that then degrades before its first
    // success showed the PREVIOUS key's stale rows under the NEW button
    // (e.g. Created's rows under Involved's pressed state). Clearing it in
    // the same effect that already resets "load more" for a key change
    // keeps both invariants next to each other instead of drifting apart.
    // It begins with the list's own page where that is held already (the
    // dashboard opened again, a filter taken back), or a next read that fails
    // or is late would take the rows away.
    setLastGood(goodPage);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the page as the list begins, no later one
  }, [
    restartPaging,
    browseParams.scope,
    browseParams.filter,
    browseParams.state,
    browseParams.sort,
    browseParams.recentlyClosed,
    browseParams.unresolvedThreads,
    authorsKey,
    identitiesKey,
  ]);
  // No query holds these pages, so what an account that moved had in them is dropped here, as the
  // accounts move (the fingerprint).
  const fingerprint = useAccountsFingerprint();
  const [keptPages, pagesMoved] = useMemo(
    () => [extraPages.map(keptParts), extraPages.some(hasMovedPart)] as const,
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `keptParts` reads the accounts itself
    [extraPages, fingerprint],
  );
  // Shown for its own list alone: the effect above clears it only once the new list has rendered.
  const lastGoodPage = useMemo(
    (): KeptPage =>
      lastGood && isPageOf(lastGood, browseParams) ? keptParts(lastGood) : EMPTY_BROWSE_PAGE,
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- as above
    [lastGood, browseParams, fingerprint],
  );
  const degraded = browse.data ? DEGRADED_REMOTE_STATUSES.has(browse.data.remote.status) : false;
  // A merged answer (one with `sources`) is its own last good: the server serves each degraded
  // source's last good rows, without a `via`, so a stale window never decides. Only an answer
  // without `sources` (one identity) falls back to the client's last good page. A server that gave
  // nothing at all has nobody to serve its rows, so those are the client's too.
  const firstPage = useMemo((): KeptPage => {
    if (browse.data === undefined) return EMPTY_BROWSE_PAGE;
    return degraded && browse.data.sources === undefined
      ? lastGoodPage
      : withLastKnown(browse.data, lastGoodPage);
  }, [browse.data, degraded, lastGoodPage]);
  const statuses = useMemo(
    () => statusesOf(firstPage, browse.data?.hosts ?? NO_HOSTS),
    [firstPage, browse.data?.hosts],
  );
  // The first page's accounts moved away from the chain's (see `pagingChainOutdated`), or an
  // account the loaded pages were read as did: they are not shown from this render on, and the
  // chain starts over. Not before the new first page is there: the other accounts' rows stay.
  const chainOutdated =
    chain !== undefined &&
    !browse.isPlaceholderData &&
    (pagesMoved || pagingChainOutdated(chain, statuses));
  useEffect(() => {
    if (chainOutdated) restartPaging();
  }, [chainOutdated, restartPaging]);
  const shownExtraPages = chainOutdated ? NO_BROWSE_PAGES : keptPages;
  const cursor = chainOutdated
    ? browse.data?.next
    : nextCursor === null
      ? undefined
      : (nextCursor ?? browse.data?.next);
  const loadMore = (): void => {
    if (!cursor || loadingMore) return;
    const epoch = pagingEpoch.current;
    // Until a page is loaded each click begins anew: one that failed left nothing to go on from.
    if (extraPages.length === 0) setChain(answeredIn(statuses));
    setLoadingMore(true);
    void moreBrowsePrs(browseParams, cursor)
      .then((page) => {
        if (epoch !== pagingEpoch.current) return;
        // One identity answers a failed page with 200, no rows and no cursor, and a degraded
        // `remote`: that is not the end of the list. A merged answer keeps a failing source's
        // cursor itself and says so in `sources`.
        if (page.sources === undefined && DEGRADED_REMOTE_STATUSES.has(page.remote.status)) {
          toast("Could not load more");
          return;
        }
        // A server that gave nothing keeps its place in `next`, so the next click asks it again.
        const absent = page.hosts.filter(({ status }) => status !== "ok");
        if (absent.length > 0) {
          const names = absent.map(({ host }) => host).join(" and ");
          const yet = absent.every(({ status }) => status === "loading") ? " yet" : "";
          toast(`Could not load more from ${names}${yet}`);
        }
        setExtraPages((prev) => [...prev, page]);
        setNextCursor(page.next ?? null);
      })
      .catch(async (error: unknown) => {
        if (epoch !== pagingEpoch.current) return;
        if (!(error instanceof ApiError) || error.code !== LIST_CHANGED_CODE) {
          toast("Could not load more");
          return;
        }
        // Nobody signed in now can go on from here: the list is read from its start.
        restartPaging();
        await refreshBrowsePrs(queryClient, browseParams).catch(() => undefined);
      })
      .finally(() => {
        if (epoch === pagingEpoch.current) setLoadingMore(false);
      });
  };

  // Held only by the budget floor: background reads pause, a deliberate Refresh is still served.
  const budgetPaused = browse.data
    ? isBudgetPauseOnly(browse.data.remote.status, browse.data.sources)
    : false;
  // Sources that failed on the latest Load more: its caption names them (they continue next click).
  const loadMoreFailed = (shownExtraPages.at(-1)?.sources ?? [])
    .filter((source) => DEGRADED_REMOTE_STATUSES.has(source.status))
    .map((source) => source.identityKey);
  // With several servers: those that could not be read at all, and whether one still loads.
  const listHosts = browse.data?.hosts ?? NO_HOSTS;
  // One whose accounts are among the sources, with its last rows, is named by them.
  const unnamedFailures = listHosts.filter(
    ({ host, status }) =>
      status === "failed" &&
      !firstPage.stamps.some(
        (stamp) =>
          stamp.host === host &&
          firstPage.sources?.some(({ identityKey }) => identityKey === stamp.identityKey),
      ),
  );
  const hostLoading = listHosts.some(({ status }) => status === "loading");
  // The sources of the page shown: the answer's own, or (degraded, no sources) the last good
  // page's, so the column and the row stay with the rows they describe. The Identity row renders
  // these and nothing else: while a new filter's answer is on its way, the previous answer's
  // (the placeholder's); before any answer, no row.
  const sources = firstPage.sources;
  // The selection as shown: the server's decision, not the request. It drops an id that
  // is not a candidate (a signed-out identity) and reads all when none is left, so the toggles
  // never say "only carol" over a list of everyone's rows. On `All` (single-identity mode),
  // highlights whichever single identity `sources` shows as active (not unselected/signed-out,
  // preferring the active non-not-live source when one exists).
  const shownSelection = useMemo((): readonly string[] | null => {
    if (sources === undefined || otherList) {
      // The request, until its answer lands, minus any identity the answer shown reports as
      // signed out: such a toggle never reads as selected over another identity's rows.
      const requested = (selectedIdentities ?? []).filter(
        (identityKey) =>
          !sources?.some(
            (source) => source.identityKey === identityKey && source.status === "signed-out",
          ),
      );
      return requested.length > 0 ? requested : null;
    }
    // Every account in the filter is another server's than the scope's: none is asked.
    if (sources.length > 0 && sources.every((source) => source.status === "unselected")) return [];
    if (isAllFilter) {
      const hasLiveActive = sources.some(
        (source) =>
          source.status !== "unselected" &&
          source.status !== "not-live" &&
          source.status !== "signed-out",
      );
      const active = sources
        .filter(
          (source) =>
            source.status !== "unselected" &&
            source.status !== "signed-out" &&
            !(hasLiveActive && source.status === "not-live"),
        )
        .map((source) => source.identityKey);
      return active.length > 0 ? active : null;
    }
    if (!sources.some((source) => source.status === "unselected")) return null;
    const ids = sources
      .filter((source) => source.status !== "unselected" && source.status !== "signed-out")
      .map((source) => source.identityKey);
    return ids.length > 0 ? ids : null;
  }, [sources, otherList, selectedIdentities, isAllFilter]);
  // Every selected source, or its whole server, still loading (and none answered): a loading line,
  // not the empty state.
  const identityLoading =
    !otherList &&
    (sources?.some((source) => source.status === "loading") === true ||
      (hostLoading && browse.data?.remote.status !== "ok")) &&
    (sources ?? []).every(
      (source) =>
        source.status === "unselected" ||
        source.status === "loading" ||
        source.status === "not-live" ||
        source.status === "signed-out",
    );
  // Every selected source waiting (not loaded, or signed out), or none asked because the filter
  // names only accounts of other servers: the table area prompts instead.
  const identityPrompt =
    sources !== undefined &&
    sources.length > 0 &&
    !otherList &&
    !hostLoading &&
    sources.every(
      (source) =>
        source.status === "unselected" ||
        source.status === "not-live" ||
        source.status === "signed-out",
    );
  // One merge for every page (`mergeBrowsePages`, shared with the server): the same PR can arrive
  // in two pages (a PR updated between the fetches moves in the sort order), and two rows with one
  // key give React two siblings with the same `key`; a live resize probe caught that desyncing 7
  // rows' cells for a frame. With sources the helper also unions `as` and drops a `via` that no
  // longer matches; a row Load more adds mid-list is re-sorted below.
  const rows = useMemo(
    () => mergeBrowsePages([firstPage, ...shownExtraPages], (row) => row.locator),
    [firstPage, shownExtraPages],
  );
  // When these rows were fetched — what an identity snapshot taken from one is
  // stamped with (never `Date.now()`, which would claim a stale row is fresh).
  const rowsAt = browse.dataUpdatedAt;

  const trimmedSearch = searchText.trim();
  // What the filter text is, decided before anything is debounced or sent
  // (`classifyFinderInput`): a pasted URL never reaches GitHub's search. The debounced value
  // is classified again, so a pasted link replaced by text is never sent.
  const classifySearch = (text: string): FinderInput =>
    classifyFinderInput(text, {
      origins: originsOf(accounts),
      repo: bareNumberRepo(knownScope, currentRepo?.nameWithOwner),
    });
  const classifiedSearch = classifySearch(trimmedSearch);
  const debouncedSearch = useDebouncedValue(trimmedSearch, 300);
  const sendableSearch = searchable(classifySearch(debouncedSearch)) ? debouncedSearch : "";
  // The current view's own first page has answered. Not `!isFetching`: a
  // background poll flips that, and re-enabling the text query afterwards
  // refetched it (a second GitHub call per poll). A placeholder from the
  // previous filter/author is what must not count; the server's per-scope
  // lane already keeps a poll and a text search from overlapping.
  const firstPageSettled = browse.data !== undefined && !otherList && !degraded;
  // A merged answer's `total` is an upper bound (an identity's remaining pages), so its cursor
  // says whether more exists; one identity keeps today's count rule.
  const moreRowsExist =
    browse.data?.sources === undefined
      ? rows.length < (browse.data?.total ?? 0)
      : cursor !== undefined;
  const scopeIncomplete = firstPageSettled && moreRowsExist;
  const remoteSearchEnabled =
    scopeIncomplete &&
    searchable(classifiedSearch) &&
    isRemoteSearchable(trimmedSearch) &&
    isRemoteSearchable(sendableSearch);
  const remoteSearch = useBrowsePrsSearch(browseParams, sendableSearch, remoteSearchEnabled);
  const candidateRows = useMemo(() => {
    const merged =
      !remoteSearchEnabled || !remoteSearch.data?.rows.length
        ? rows
        : mergeSearchPrs(
            (pr) => pr.locator,
            rows,
            trimmedSearch !== debouncedSearch
              ? remoteSearch.data.rows.map(({ searchRank: _dropped, ...rest }) => rest)
              : remoteSearch.data.rows,
          );
    if (!activity) return merged;
    return merged.map((row) => overlayLiveActivityOnBrowseRow(row, activity[keyOf(row)], rowsAt));
  }, [
    rows,
    remoteSearchEnabled,
    remoteSearch.data,
    trimmedSearch,
    debouncedSearch,
    activity,
    rowsAt,
  ]);

  const textSearching =
    scopeIncomplete &&
    searchable(classifiedSearch) &&
    isRemoteSearchable(trimmedSearch) &&
    (trimmedSearch !== debouncedSearch || remoteSearch.isFetching);
  const textRemote: RemoteSearchState | undefined =
    scopeIncomplete && isRemoteSearchable(trimmedSearch) && trimmedSearch === debouncedSearch
      ? remoteSearch.isError
        ? {
            status: "error",
            message:
              remoteSearch.error instanceof Error
                ? remoteSearch.error.message
                : String(remoteSearch.error),
          }
        : remoteSearch.data?.remote
      : undefined;
  const textRemoteDegraded =
    textRemote !== undefined && DEGRADED_REMOTE_STATUSES.has(textRemote.status);

  const suggestionSourceRows = unfilteredBrowse.data?.rows ?? rows;
  const authorSuggestions = useMemo(() => {
    const counts = new Map<string, { login: string; count: number }>();
    for (const row of suggestionSourceRows) {
      if (!row.author) continue;
      const login = formatGitHubAuthor(row.author, row.authorIsBot);
      const key = login.toLowerCase();
      const existing = counts.get(key);
      if (existing) existing.count += 1;
      else counts.set(key, { login, count: 1 });
    }
    for (const selected of activeAuthors) {
      const key = selected.toLowerCase();
      if (!counts.has(key)) {
        counts.set(key, { login: selected, count: 0 });
      }
    }
    const filterLower = authorQuery.trim().toLowerCase();
    const appPrefixQuery = filterLower.startsWith("app/") ? filterLower.slice("app/".length) : null;
    return [...counts.values()]
      .filter((entry) => {
        if (!filterLower) return true;
        const lower = entry.login.toLowerCase();
        if (appPrefixQuery !== null) {
          return (
            lower.endsWith("[bot]") && lower.slice(0, -"[bot]".length).includes(appPrefixQuery)
          );
        }
        return lower.includes(filterLower);
      })
      .toSorted((a, b) => b.count - a.count || a.login.localeCompare(b.login));
  }, [suggestionSourceRows, activeAuthors, authorQuery]);

  const normalizedTypedAuthor = normalizeGitHubLogin(authorQuery);
  const canUseTypedAuthor =
    normalizedTypedAuthor !== null &&
    !authorSuggestions.some(
      (entry) => entry.login.toLowerCase() === normalizedTypedAuthor.toLowerCase(),
    ) &&
    !activeAuthors.some((login) => login.toLowerCase() === normalizedTypedAuthor.toLowerCase());

  const textFiltered = useMemo(
    () => rankPrs(searchText, candidateRows, () => 0, { scope }),
    [searchText, candidateRows, scope],
  );
  const refinementCtx: RefinementContext = { you, now: Date.now(), staleDays: prefs.staleDays };
  // F8: `prefs.refinements` PERSISTS across filter switches and relaunches,
  // but "Unresolved"'s own button is only enabled under the Created
  // filter (`unresolvedAvailable` above) — a stale `unresolved: true` from
  // a previous session applied unconditionally under every OTHER filter
  // too, where `unresolvedThreads` was never fetched for a row, so the
  // predicate (`(pr.unresolvedThreads ?? 0) > 0`) failed for every row: an
  // empty table behind a disabled button, with no visible refinement chip
  // to explain why. Drop it from the ACTIVE set whenever its button isn't
  // enabled, without touching the persisted preference itself — flipping
  // back to Created still shows it toggled on.
  // A persisted "Draft" is dropped the same way until the provider is known to have drafts.
  const activeRefinements = useMemo(() => {
    const dropUnresolved = !unresolvedAvailable && prefs.refinements.has("unresolved");
    const dropDraft = !draftsOffered && prefs.refinements.has("draft");
    if (!dropUnresolved && !dropDraft) return prefs.refinements;
    const next = new Set(prefs.refinements);
    if (dropUnresolved) next.delete("unresolved");
    if (dropDraft) next.delete("draft");
    return next;
  }, [prefs.refinements, unresolvedAvailable, draftsOffered]);
  const refined = useMemo(
    () => {
      const base = applyRefinements(textFiltered, activeRefinements, refinementCtx);
      return prefs.review === "any" ? base : base.filter((row) => matchesReview(row, prefs.review));
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refinementCtx is a fresh object every render; its own fields are the real deps
    [textFiltered, activeRefinements, you, prefs.staleDays, prefs.review],
  );
  const sorted = useMemo(
    () => sortRows(refined, prefs.sortField, prefs.sortDirection, you),
    [refined, prefs.sortField, prefs.sortDirection, you],
  );
  // Two levels of grouping, nested: the existing repo grouping (a "bucket"
  // per repo, or one implicit bucket covering `sorted` when it's off) and,
  // WITHIN each bucket, the stack grouping this task adds — rows sharing
  // (owner, repo, stack.number) render adjacent, in position order,
  // anchored at the first member's own index in that bucket (task 5's
  // brief; `groupByStack`'s own rule, shared with `tabGroups.ts`'s tab
  // strip). One `useMemo`, one O(rows) pass total (`groupByRepo` partitions
  // once, `groupByStack` partitions each bucket once) — never a
  // per-row/per-stack scan.
  const toggleGroupCollapsed = useCallback((groupKey: string): void => {
    setCollapsedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const displayGroups = useMemo(() => {
    const buckets: { repoKey: string | null; rows: BrowsePrRow[] }[] =
      prefs.groupByRepoOn && scope.kind !== "repo"
        ? groupByRepo(sorted).map(([repoKey, groupRows]) => ({ repoKey, rows: groupRows }))
        : [{ repoKey: null, rows: sorted }];
    // Preserve the active sort order inside each stack card so sorting by
    // Size, Updated, Court, etc. orders layers within a stack as well as
    // anchoring where the stack sits in the table.
    return buckets.map((bucket) => ({
      repoKey: bucket.repoKey,
      allRows: bucket.rows,
      stackGroups: groupByStack(bucket.rows, rowStackKeyOf, { preserveOrder: true }),
    }));
  }, [sorted, prefs.groupByRepoOn, scope.kind]);

  // The flat DISPLAY order — what keyboard nav walks, what Shift-click range
  // selection spans, and what `activeIndex` indexes into. Collapsed repo
  // groups and collapsed multi-layer stack cards are omitted so `j`/`k` never
  // step onto hidden rows.
  const displayRows = useMemo(
    () =>
      displayGroups.flatMap((bucket) => {
        if (bucket.repoKey !== null && collapsedGroupKeys.has(`repo:${bucket.repoKey}`)) {
          return [];
        }
        return bucket.stackGroups.flatMap((group) => {
          if (
            group.stack &&
            group.items.length > 1 &&
            collapsedGroupKeys.has(`stack:${group.key}`)
          ) {
            return [];
          }
          return group.items;
        });
      }),
    [displayGroups, collapsedGroupKeys],
  );

  const rowKeys = useMemo(() => displayRows.map(keyOf), [displayRows]);
  const rowByKey = useMemo(() => new Map(sorted.map((r) => [keyOf(r), r])), [sorted]);
  const sortedKeySet = useMemo(() => new Set(rowByKey.keys()), [rowByKey]);

  const {
    selectedKeys: activeSelectedKeys,
    allVisibleSelected,
    someVisibleSelected,
    toggleSelect,
    toggleSelectAllVisible,
    clearSelection,
  } = useRangeSelection(rowKeys, sortedKeySet);
  const stopSelecting = (): void => {
    clearSelection();
    setSelecting(false);
    setGroupingOpen(false);
  };

  const openSelectedInBackground = useCallback((): string[] => {
    const keys: string[] = [];
    for (const key of activeSelectedKeys) {
      const pr = rowByKey.get(key);
      if (!pr) continue;
      openPrBackground(refOf(pr), identityFromBrowseRow(pr, rowsAt), pr.via);
      keys.push(key);
    }
    return keys;
  }, [activeSelectedKeys, rowByKey, rowsAt]);
  // F17: a refetch that drops the previously active row (merged out of an
  // "open" filter, say) used to clamp the missing index to 0 — snapping
  // the keyboard cursor to the TOP row as if the user had pressed Home, not
  // just losing track of where they were. `-1` (no `Row` ever matches it)
  // is a deliberately unforced "nothing's active right now" instead;
  // `activeKey === null` (never selected yet) is the one case that still
  // defaults to row 0, so Enter works immediately on a fresh table.
  const activeIndex = activeKey === null ? 0 : rowKeys.indexOf(activeKey);
  const activeRow = activeIndex >= 0 ? (displayRows[activeIndex] ?? null) : null;

  const openTabKeys = useMemo(() => new Set(tabs.map((ref) => ref.locator)), [tabs]);
  // Free consistency (tab-identity design §5's "dashboard rows render" row):
  // every fetched row that happens to BE an open tab refreshes that tab's
  // identity snapshot. The dashboard paid for these rows already, and the
  // newest-wins merge means a row can never regress a fresher session's
  // fields — it only fills in what the strip didn't know.
  useEffect(() => {
    for (const row of rows) {
      if (!openTabKeys.has(keyOf(row))) continue;
      const identity = identityFromBrowseRow(row, rowsAt);
      if (identity) upsertTabIdentity(refOf(row), identity);
    }
  }, [rowsAt, rows, openTabKeys]);
  // Item 6 (final-batch review): reuse the header's own full-fidelity
  // verdict for any row that's ALSO an open tab with a session+review
  // payload already cached — see the hook's own doc for why two DIFFERENT
  // verdicts for the same PR on one screen is the bug this closes.
  const fullFidelityVerdicts = useOpenTabCourtVerdicts(tabs, you);

  const scopeLabelText = scopeLabel(scope);
  const filterLabel = INVOLVEMENT_BUTTONS.find((button) => button.id === prefs.filter)?.label ?? "";

  const moveActive = (delta: 1 | -1): void => {
    if (rowKeys.length === 0) return;
    if (activeIndex < 0) {
      setActiveKey(rowKeys[delta > 0 ? 0 : rowKeys.length - 1] ?? null);
      return;
    }
    const next = (activeIndex + delta + rowKeys.length) % rowKeys.length;
    setActiveKey(rowKeys[next] ?? null);
  };

  const sequenceTrackerRef = useRef(createSequenceTracker());
  const activeRowUrl = useWebUrl({ host: activeRow?.host });

  useDocumentShortcuts((event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    const ui = useUi.getState();
    if (
      !canRunShortcutScope("browse", event, {
        activeModal: ui.activeModal,
        drawerOpen: ui.drawerOpen,
        lightboxOpen: ui.lightboxImage !== null,
        sessionsMenuOpen: ui.sessionsMenuOpen,
        prReady: false,
        hasPr: ui.pr !== null,
        inCommitTab: ui.activeCommit !== null,
        activePanelKind: undefined,
      })
    ) {
      sequenceTrackerRef.current.reset();
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    const typingInSearch = target === inputRef.current;
    if (isTypingTarget(target) && !typingInSearch) {
      sequenceTrackerRef.current.reset();
      return;
    }
    // Keep unmodified Enter/Space button activation intact, while allowing
    // `⇧↵` (`browse.openRowBackground`) even when a button holds focus.
    const plainButtonActivate =
      (event.key === "Enter" || event.key === " ") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey;
    if (target?.closest("button") && plainButtonActivate) {
      sequenceTrackerRef.current.reset();
      return;
    }

    if (typingInSearch) {
      sequenceTrackerRef.current.reset();
    } else if (sequenceTrackerRef.current.match(event, "browse.groupByRepo")) {
      event.preventDefault();
      setGroupByRepoOn(!prefs.groupByRepoOn);
      return;
    }

    // Enter on a URL in the filter acts on the URL before any row shortcut: an origin PR link
    // opens that PR, another host's link opens in the browser, and held input does nothing —
    // never the highlighted row. Typed text keeps the row shortcuts.
    if (typingInSearch && event.key === "Enter" && isUrlInput(classifiedSearch)) {
      event.preventDefault();
      if (classifiedSearch.kind === "external") openInBrowser(classifiedSearch.url);
      else if (classifiedSearch.kind === "pr") {
        openPrFromText(classifiedSearch.text).catch((error: unknown) => {
          toast(
            `Couldn't open ${classifiedSearch.label ?? classifiedSearch.text}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
      return;
    }

    if (event.key === "Escape" && !typingInSearch && selecting) {
      event.preventDefault();
      stopSelecting();
      return;
    }
    if (
      !typingInSearch &&
      activeRow &&
      (matchesShortcut(event, "browse.selectRow") || matchesShortcut(event, "browse.selectRange"))
    ) {
      event.preventDefault();
      setSelecting(true);
      toggleSelect(keyOf(activeRow), event.shiftKey || event.key === "X");
      return;
    }
    if (!typingInSearch && matchesShortcut(event, "browse.focusFilter")) {
      event.preventDefault();
      inputRef.current?.focus();
      return;
    }
    if (
      (typingInSearch &&
        event.key === "ArrowDown" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey) ||
      (!typingInSearch && matchesShortcut(event, "browse.nextRow"))
    ) {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (
      (typingInSearch &&
        event.key === "ArrowUp" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey) ||
      (!typingInSearch && matchesShortcut(event, "browse.prevRow"))
    ) {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (matchesShortcut(event, "browse.openRowBackground")) {
      if (!activeRow) return;
      event.preventDefault();
      openPrBackground(refOf(activeRow), identityFromBrowseRow(activeRow, rowsAt), activeRow.via);
      return;
    }
    if (matchesShortcut(event, "browse.openRow")) {
      if (!activeRow) return;
      event.preventDefault();
      openPr(refOf(activeRow), identityFromBrowseRow(activeRow, rowsAt), activeRow.via);
      return;
    }
    const activeUrl = activeRow ? prUrl(activeRowUrl, activeRow) : undefined;
    if (!typingInSearch && matchesShortcut(event, "browse.copyLink") && activeUrl !== undefined) {
      event.preventDefault();
      copyPrUrl(activeUrl);
    }
  });

  // Shared with `PrSelector.tsx`'s own chip menu via `lib/finderScope.ts`'s
  // `scopeMenuChoices` — the two menus' CONTENTS can't drift the way they
  // had before this extraction (this menu had no owner-level entry at all).
  const menuChoices = useMemo(
    () => scopeMenuChoices(scope, tabs.filter(hasDetails), recents.data?.rows ?? [], chooseScope),
    // `chooseScope` is stable enough for this: it closes over setState
    // setters only (mirrors `PrSelector.tsx`'s identical memo).
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [tabs, recents.data, scope],
  );

  // The ONE column set (`lib/browseColumns.ts`) the `<colgroup>`, the
  // `<thead>` and every row are all built from — F11's hand-counted colSpan
  // (and the CSS-only responsive hiding that used to shift each row's tail
  // one column left of its `<col>`) are both gone: `columns.length` IS the
  // group header's span, by construction.
  const lazyIdentityUi = getMultiIdentityLazy();
  const compact = useMediaQuery(BROWSE_COMPACT_QUERY);
  const columns = browseColumns({
    repo: scope.kind !== "repo",
    compact,
    // Only a merged answer (one with `sources`) names identities per row.
    as: sources !== undefined,
  });
  // Whether the table needs no sideways scroll, read while selecting. False until read: a box
  // that stops scrolling loses its place, so it may only stop once it is known to have none.
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const [tableFits, setTableFits] = useState(false);
  const columnIds = columns.map((column) => column.id).join(",");
  useLayoutEffect(() => {
    const box = tableScrollRef.current;
    setTableFits(selecting && box !== null && box.scrollWidth <= box.clientWidth);
  }, [selecting, layoutWidth, columnIds]);
  // The label chip cap rides the same breakpoint mechanism as the column set
  // (see `browseLabelChipLimit`): three unconditional `useMediaQuery` calls,
  // widest tier first, rather than a loop over the queries — hooks may not be
  // called from a callback.
  const wideLabels = useMediaQuery(BROWSE_LABEL_QUERY_WIDE);
  const mediumLabels = useMediaQuery(BROWSE_LABEL_QUERY_MEDIUM);
  const narrowLabels = useMediaQuery(BROWSE_LABEL_QUERY_NARROW);
  const chipLimit = browseLabelChipLimit({
    wide: wideLabels,
    medium: mediumLabels,
    narrow: narrowLabels,
  });

  const renderRow = (pr: BrowsePrRow, index: number, member?: { position: number }): ReactNode => {
    const key = keyOf(pr);
    const row = (
      <Row
        pr={pr}
        index={index}
        activeIndex={activeIndex}
        you={youOn(you, pr)}
        filter={prefs.filter}
        member={member}
        columns={columns}
        compact={compact}
        sources={sources}
        chipLimit={chipLimit}
        layoutWidth={layoutWidth}
        isOpenTab={openTabKeys.has(key)}
        selected={activeSelectedKeys.has(key)}
        selecting={selecting}
        liveActivity={activity?.[key]}
        mark={lastSeen[key]}
        fullFidelityVerdict={fullFidelityVerdicts.get(key)}
        rowsAt={rowsAt}
        onSelect={setActiveKey}
        onToggleSelect={toggleSelect}
      />
    );
    return (
      <HostReadScope key={key} host={pr.host}>
        {row}
      </HostReadScope>
    );
  };

  const tableBody = ((): ReactNode => {
    // Runs across every bucket/group below, so a row's `index` prop (what
    // `Row` compares against `activeIndex`) lands on its DISPLAY position —
    // the same order `displayRows`/`rowKeys` above were built from.
    let index = 0;
    return displayGroups.map((bucket, bucketIndex) => {
      const repoCollapseKey = bucket.repoKey !== null ? `repo:${bucket.repoKey}` : null;
      const repoCollapsed = repoCollapseKey !== null && collapsedGroupKeys.has(repoCollapseKey);
      const repoCounts =
        bucket.repoKey !== null ? computeBrowseGroupStatusCounts(bucket.allRows) : null;

      return (
        <Fragment key={bucket.repoKey ?? `__all-${bucketIndex}`}>
          {bucket.repoKey !== null && repoCollapseKey !== null && (
            <tr
              key={`${bucket.repoKey}-header`}
              data-browse-part="group-header"
              className={groupHeaderRowClass}
            >
              <td colSpan={columns.length}>
                <div className={groupBarClass}>
                  <button
                    type="button"
                    className={groupToggleClass}
                    aria-expanded={!repoCollapsed}
                    aria-label={`${bucket.repoKey} (${bucket.allRows.length})`}
                    onClick={() => toggleGroupCollapsed(repoCollapseKey)}
                  >
                    {repoCollapsed ? (
                      <ChevronRight size={14} className={groupChevronClass} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} className={groupChevronClass} aria-hidden="true" />
                    )}
                    <span className={groupRepoNameClass} data-browse-part="repo-group-name">
                      {bucket.repoKey}
                    </span>
                    <span className={groupCountClass}>{bucket.allRows.length}</span>
                  </button>
                  {repoCounts && <GroupStatusPills counts={repoCounts} />}
                  <button
                    type="button"
                    className={openAllGroupBtnClass}
                    onClick={() =>
                      openRowsAsNamedGroup(
                        bucket.allRows,
                        bucket.repoKey ?? "Repo PRs",
                        "blue",
                        rowsAt,
                      )
                    }
                  >
                    <SquareStack size={13} aria-hidden="true" />
                    Open all as group
                  </button>
                </div>
              </td>
            </tr>
          )}
          {!repoCollapsed &&
            bucket.stackGroups.map((group) => {
              const isMultiStack = Boolean(group.stack && group.items.length > 1);
              const stackCollapseKey = `stack:${group.key}`;
              const stackCollapsed = isMultiStack && collapsedGroupKeys.has(stackCollapseKey);
              const stackCounts = isMultiStack ? computeBrowseGroupStatusCounts(group.items) : null;

              return (
                <Fragment key={group.key}>
                  {/* A stack group with only ONE visible member shows the row's
                   * own chip (see `Row`) but no header — the header exists to say
                   * "these rows are one stack", which a single row doesn't need
                   * saying about itself. */}
                  {group.stack && group.items.length > 1 && (
                    <tr
                      key={`${group.key}-header`}
                      data-browse-part="stack-header"
                      className={stackHeaderRowClass}
                    >
                      {/* Court's slot stays its own cell so the card's left edge
                       * lines up with every row's first cell. */}
                      <td className={stackCollapsed ? stackHeaderCollapsedClass : undefined}></td>
                      <td
                        colSpan={columns.length - 1}
                        className={stackCollapsed ? stackHeaderCollapsedEndClass : undefined}
                      >
                        <div className={stackLabelClass}>
                          <button
                            type="button"
                            className={groupToggleClass}
                            aria-expanded={!stackCollapsed}
                            onClick={() => toggleGroupCollapsed(stackCollapseKey)}
                          >
                            {stackCollapsed ? (
                              <ChevronRight
                                size={13}
                                className={groupChevronClass}
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronDown
                                size={13}
                                className={groupChevronClass}
                                aria-hidden="true"
                              />
                            )}
                            <Layers2 size={14} className={groupStackIconClass} aria-hidden="true" />
                            <span className={stackNameClass}>{`Stack #${group.stack.number}`}</span>
                            <span className={stackCountClass}>
                              {group.items.length === 1
                                ? "1 layer"
                                : `${group.items.length} layers`}
                            </span>
                          </button>
                          {stackCounts && <GroupStatusPills counts={stackCounts} />}
                          {(() => {
                            const stackSize = sumDiffSizes(group.items);
                            return stackSize ? <DiffSizeStat {...stackSize} withTooltip /> : null;
                          })()}
                          <button
                            type="button"
                            data-browse-part="open-all-group-btn"
                            className={openAllGroupBtnClass}
                            onClick={() =>
                              openRowsAsNamedGroup(
                                group.items,
                                `Stack #${group.stack?.number}`,
                                "purple",
                                rowsAt,
                              )
                            }
                          >
                            <SquareStack size={13} aria-hidden="true" />
                            Open all as group
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                  {!stackCollapsed &&
                    group.items.map((pr) => {
                      const rowIndex = index;
                      index += 1;
                      const member =
                        group.stack && group.items.length > 1 && pr.stack
                          ? { position: pr.stack.position }
                          : undefined;
                      return renderRow(pr, rowIndex, member);
                    })}
                  {group.stack && group.items.length > 1 && !stackCollapsed && (
                    <tr
                      key={`${group.key}-footer`}
                      data-browse-part="stack-footer"
                      className={stackFooterRowClass}
                    >
                      <td></td>
                      <td colSpan={columns.length - 1}>
                        <span className={stackBaseClass}>
                          <GitBranch size={12} aria-hidden="true" />
                          lands on <code>{group.stack.baseRefName}</code>
                        </span>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
        </Fragment>
      );
    });
  })();

  // The selection's actions start at the title column, so "select all" stands over the rows'
  // own checkboxes.
  const titleIndex = columns.findIndex((column) => column.id === "title");
  const noneSelected = activeSelectedKeys.size === 0;
  const selectionBar = (
    <BatchSelectionBar
      count={activeSelectedKeys.size}
      variant="header"
      ariaLabel="Selected pull requests"
      leading={
        <input
          type="checkbox"
          data-row-checkbox=""
          className={checkboxClass}
          aria-label="Select all visible pull requests"
          checked={allVisibleSelected}
          ref={(el) => {
            if (el) el.indeterminate = someVisibleSelected;
          }}
          onChange={toggleSelectAllVisible}
        />
      }
    >
      <button
        type="button"
        className={selectionBtnClass()}
        disabled={noneSelected}
        onClick={() => {
          const opened = openSelectedInBackground();
          stopSelecting();
          if (opened.length > 0) {
            toast(`Opened ${opened.length} in background`);
          }
        }}
      >
        Open in background
      </button>
      <Popover.Root open={groupingOpen && !noneSelected} onOpenChange={setGroupingOpen}>
        <Popover.Trigger type="button" className={selectionBtnClass()} disabled={noneSelected}>
          Group selected
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner align="start">
            {/* The editor is the dialog; this is only its box. */}
            <Popover.Popup className={groupPopupClass} role="presentation" initialFocus={false}>
              <GroupEditor
                ariaLabel="Group selected pull requests"
                initialName=""
                initialColor="blue"
                saveLabel="Create group"
                onCancel={() => setGroupingOpen(false)}
                onSave={(name, color) => {
                  const keys = openSelectedInBackground();
                  if (keys.length > 0) {
                    createTabGroup(keys, name.trim() || "New group", color ?? "blue");
                    toast(`Created ${name.trim() || "New group"}`);
                  }
                  stopSelecting();
                }}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {tabGroups.length > 0 && (
        <Menu.Root>
          <Menu.Trigger type="button" className={selectionBtnClass()} disabled={noneSelected}>
            Add to group
            <ChevronDown size={12} aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner align="start" side="bottom" sideOffset={4}>
              <Menu.Popup tone="pop">
                <AddToGroupItems
                  groups={tabGroups}
                  onSelect={(g) => {
                    const keys = openSelectedInBackground();
                    if (keys.length > 0) {
                      addTabsToGroup(g.id, keys);
                      toast(`Added ${keys.length} to ${g.name}`);
                    }
                    stopSelecting();
                  }}
                />
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      )}
      <button type="button" className={selectionBtnClass(true)} onClick={stopSelecting}>
        Cancel
      </button>
    </BatchSelectionBar>
  );

  const emptyMessage = (): string => {
    const where = scope.kind === "all" ? "anywhere" : `in ${scopeLabelText}`;
    const kind =
      prefs.filter === "all"
        ? prefs.state === "closed"
          ? "recently closed"
          : "open"
        : filterLabel.toLowerCase();
    return `No ${kind} pull requests ${where}.`;
  };

  // F17: a zero-row result under a NARROW scope offered no way out other
  // than the search bar's own Backspace-to-widen shortcut — spelled out
  // here as a visible link, mirroring the scope chip's own "×" widen.
  const widenLink = (): ReactNode => {
    if (scope.kind === "all") return null;
    const next = widen(scope);
    const label = next.kind === "all" ? "everywhere" : `owner ${next.label}`;
    return (
      <>
        {" "}
        <button type="button" className={linkBtnClass} onClick={() => chooseScope(next)}>
          Widen to {label}
        </button>
      </>
    );
  };

  return (
    <div data-pr-browser="" className={rootClass} ref={containerRef} tabIndex={-1}>
      {sources === undefined && storedIdentities !== undefined && (
        // Two or more identities are stored but no answer with sources is shown yet: keep the
        // row's height, empty, so the toolbar does not move when it lands.
        <div className={identityRowSlotClass} aria-hidden="true" data-identity-row-slot="" />
      )}
      {sources !== undefined && (
        <IdentityUiBoundary
          lazyId={lazyIdentityUi.id}
          fallback={<div className={identityRowSlotClass} aria-hidden="true" />}
        >
          <lazyIdentityUi.BrowseIdentityFilter
            sources={sources}
            selected={shownSelection}
            onChange={setIdentities}
            singleIdentityMode={isAllFilter}
            listRemaining={browse.data?.remote.remaining}
            readsAs={accountsOn(accounts, undefined)?.login}
          />
        </IdentityUiBoundary>
      )}
      {/* The toolbar (design §3, consistent with the PR header's row 2): the
          ONE scope chip and the involvement filter group on the left — the
          chip is `landingScope`'s, the same store a `PrSelector` dialog
          opened from here would read if it chose to (it keeps its own local
          scope by design, see that file's own doc) — the search icon, the
          settings cogwheel, and the fetch/refresh state on the right. */}
      <div className={toolbarClass}>
        <div className={toolbarLeftClass}>
          {scopeLabelText !== null ? (
            <span className={scopeChipClass} data-scope-menu-part="trigger">
              <button
                type="button"
                ref={scopeTriggerRef}
                className={scopeChipNameClass}
                aria-label={`Scope: ${scopeLabelText}. Change scope`}
                aria-expanded={menuOpen}
                onClick={toggleScopeMenu}
              >
                {scopeLabelText}
              </button>
              <button
                type="button"
                className={scopeChipWidenClass}
                aria-label={`Widen scope from ${scopeLabelText}`}
                onClick={() => chooseScope(widen(scope))}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ) : (
            // The chip itself has nothing to show at global scope, but
            // narrowing FROM global still needs a visible way in — the widen
            // link only ever widens, and the modal's Tab-narrows-a-row
            // shortcut (Help.tsx) is real but undiscoverable without opening
            // it first. Same menu the chip's own name button opens, once
            // there IS a scope (`scopeMenuChoices`'s tabs/recents list, plus
            // "Everywhere" — see `<ScopeMenu>` below, unconditional on
            // `menuOpen` regardless of which button raised it).
            <button
              type="button"
              ref={scopeTriggerRef}
              className={scopeChipSearchClass}
              data-scope-menu-part="trigger"
              aria-label="Search in a repo or owner"
              aria-expanded={menuOpen}
              onClick={toggleScopeMenu}
            >
              Search in owner/repo…
            </button>
          )}
          <div className={segmentedClasses.root} role="group" aria-label="Involvement">
            {INVOLVEMENT_BUTTONS.map((button) => {
              const disabled = button.id === "all" && scope.kind === "all";
              const btn = (
                <button
                  key={button.id}
                  type="button"
                  className={segmentedClasses.item}
                  aria-pressed={prefs.filter === button.id}
                  disabled={disabled}
                  onClick={() => setFilter(button.id)}
                >
                  {button.label}
                </button>
              );
              if (disabled) {
                return (
                  <Tooltip key={button.id} content="Pick an org or repo to see all PRs">
                    {btn}
                  </Tooltip>
                );
              }
              return btn;
            })}
          </div>
          <div className={attachedGroupClass}>
            {authorFilterDisabled ? (
              <Tooltip content="Created already means your own PRs">
                <button
                  type="button"
                  ref={authorTriggerRef}
                  className={smallToggleRecipe()}
                  aria-pressed={false}
                  disabled
                >
                  Author: anyone
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </Tooltip>
            ) : (
              <>
                <Menu.Root
                  onOpenChange={(open) => {
                    if (!open) setAuthorQuery("");
                  }}
                >
                  <Menu.Trigger
                    type="button"
                    ref={authorTriggerRef}
                    className={smallToggleRecipe({
                      attached: effectiveAuthors.length > 0 ? "left" : "none",
                    })}
                    aria-pressed={effectiveAuthors.length > 0}
                  >
                    {effectiveAuthors.length === 0 ? (
                      <>
                        Author: anyone
                        <ChevronDown size={12} aria-hidden="true" />
                      </>
                    ) : (
                      `Author: ${effectiveAuthors.join(", ")}`
                    )}
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Positioner align="start" side="bottom" sideOffset={4}>
                      <Menu.Popup tone="pop" className={authorPopupClass}>
                        <div className={authorSearchClass}>
                          <input
                            {...NO_AUTOCORRECT}
                            type="text"
                            className={authorInputClass}
                            placeholder="Filter or type a GitHub username…"
                            aria-label="Filter or type a GitHub username"
                            value={authorQuery}
                            onChange={(event) => setAuthorQuery(event.target.value)}
                            onKeyDown={(event) => {
                              event.stopPropagation();
                              if (event.key === "Enter" && normalizedTypedAuthor !== null) {
                                event.preventDefault();
                                const typedLower = normalizedTypedAuthor.toLowerCase();
                                const exactMatch = authorSuggestions.find(
                                  (entry) => entry.login.toLowerCase() === typedLower,
                                );
                                const soleBotMatch =
                                  !exactMatch && authorSuggestions.length === 1
                                    ? authorSuggestions.find(
                                        (entry) =>
                                          entry.login.toLowerCase() === `${typedLower}[bot]`,
                                      )
                                    : undefined;
                                toggleAuthor(
                                  exactMatch?.login ?? soleBotMatch?.login ?? normalizedTypedAuthor,
                                );
                                setAuthorQuery("");
                              }
                            }}
                          />
                        </div>
                        <Menu.Item
                          onClick={() => {
                            setAuthors([]);
                            setAuthorQuery("");
                          }}
                          label="Anyone"
                        />
                        {(authorSuggestions.length > 0 || canUseTypedAuthor) && <Menu.Separator />}
                        {authorSuggestions.map(({ login, count }) => (
                          <Menu.CheckboxItem
                            key={login.toLowerCase()}
                            checked={effectiveAuthors.some(
                              (a) => a.toLowerCase() === login.toLowerCase(),
                            )}
                            onCheckedChange={() => toggleAuthor(login)}
                            label={login}
                            shortcut={
                              count > 0 ? `${count} PR${count === 1 ? "" : "s"} here` : undefined
                            }
                          />
                        ))}
                        {canUseTypedAuthor && normalizedTypedAuthor !== null && (
                          <Menu.Item
                            closeOnClick={false}
                            onClick={() => {
                              toggleAuthor(normalizedTypedAuthor);
                              setAuthorQuery("");
                            }}
                            label={`Use “${normalizedTypedAuthor}”`}
                            shortcut="any GitHub user"
                          />
                        )}
                      </Menu.Popup>
                    </Menu.Positioner>
                  </Menu.Portal>
                </Menu.Root>
                {effectiveAuthors.length > 0 && (
                  <button
                    type="button"
                    className={smallToggleRecipe({ attached: "right" })}
                    aria-label="Clear author filter"
                    onClick={() => {
                      setAuthors([]);
                      authorTriggerRef.current?.focus();
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </>
            )}
          </div>
          <OfflineIndicator variant="landing" />
        </div>
        <div data-browse-part="toolbar-right" className={toolbarRightClass}>
          {(sorted.length > 0 || selecting) && (
            <Tooltip
              content={
                selecting ? (
                  <KeyHintTip label="Stop selecting" hint="Esc" />
                ) : (
                  <KeyHintTip
                    label="Select several pull requests"
                    hint={shortcutText("browse.selectRow")}
                  />
                )
              }
            >
              <button
                type="button"
                className={smallToggleRecipe()}
                aria-pressed={selecting}
                onClick={() => (selecting ? stopSelecting() : setSelecting(true))}
              >
                Select
              </button>
            </Tooltip>
          )}
          <Menu.Root>
            <Menu.Trigger
              type="button"
              data-browse-part="sort-trigger"
              className={smallToggleRecipe()}
              aria-label={`Sort: ${SORT_FIELD_LABELS[prefs.sortField]}, ${prefs.sortDirection === "desc" ? "descending" : "ascending"}`}
            >
              Sort: {SORT_FIELD_LABELS[prefs.sortField]}
              {prefs.sortDirection === "desc" ? (
                <ArrowDown size={12} aria-hidden="true" />
              ) : (
                <ArrowUp size={12} aria-hidden="true" />
              )}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                <Menu.Popup tone="pop">
                  <Menu.RadioGroup
                    aria-label="Sort field"
                    value={prefs.sortField}
                    onValueChange={(val) => {
                      if (isSortField(val)) setSortField(val);
                    }}
                  >
                    {Object.entries(SORT_FIELD_LABELS).map(([field, label]) => (
                      <Menu.RadioItem key={field} value={field}>
                        {label}
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                  <Menu.Separator />
                  <Menu.RadioGroup
                    aria-label="Sort direction"
                    value={prefs.sortDirection}
                    onValueChange={(val) => {
                      if (isSortDirection(val)) setSortDirection(val);
                    }}
                  >
                    <Menu.RadioItem value="desc">Descending</Menu.RadioItem>
                    <Menu.RadioItem value="asc">Ascending</Menu.RadioItem>
                  </Menu.RadioGroup>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <Tooltip
            content={
              budgetPaused
                ? "Background refresh is paused to save GitHub budget — refresh now"
                : degraded
                  ? "GitHub is unreachable or rate-limited — refresh is paused"
                  : "Refresh the pull request list"
            }
          >
            <button
              type="button"
              data-spinning={refreshing ? "" : undefined}
              className={smallToggleRecipe({ iconOnly: true, spinning: refreshing })}
              disabled={(degraded && !budgetPaused) || browse.isFetching || knownScope === null}
              aria-busy={refreshing || undefined}
              aria-label={refreshing ? "Refreshing…" : "Refresh"}
              onClick={() => {
                setManualRefreshing(true);
                // A deliberate refresh starts the list over (the server's rule: Load starts
                // over), so no page loaded before it outlives it.
                refreshBrowsePrs(queryClient, browseParams)
                  .then(restartPaging)
                  .catch(() => undefined)
                  .finally(() => setManualRefreshing(false));
              }}
            >
              <SyncIcon />
            </button>
          </Tooltip>
        </div>
      </div>
      {menuOpen && (
        <ScopeMenu
          choices={menuChoices}
          onClose={() => {
            // Dismissing returns focus where it came from — the chip's own
            // name button, or its global-scope stand-in — rather than
            // leaving it on a button that no longer exists.
            setMenuOpen(false);
            const opener = scopeMenuOpener.current;
            (opener?.isConnected ? opener : scopeTriggerRef.current)?.focus();
          }}
        />
      )}

      {/* Filters loaded rows locally and, when the current scope is not fully
          loaded (`rows.length < total`), queries GitHub after the 300 ms
          debounce and merges matches into the single table. No Backspace-widens-
          the-scope coupling here (the finder's own convention) — the chip lives
          in the toolbar, not beside this box. */}
      <div className={searchbarClass}>
        <input
          {...NO_AUTOCORRECT}
          ref={inputRef}
          type="text"
          className={searchInputClass}
          aria-label="Filter visible pull requests"
          placeholder="Filter…"
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
        />
        {classifiedSearch.kind === "external" && (
          <Button variant="ghost" size="sm" onClick={() => openInBrowser(classifiedSearch.url)}>
            Open in browser
          </Button>
        )}
      </div>
      {textSearching ? (
        <LoadingLine
          text="Searching GitHub…"
          size="sm"
          inline
          inset="sm"
          className={searchStatusClass}
        />
      ) : textRemoteDegraded && textRemote ? (
        <RemoteSearchStatus remote={textRemote} variant="browse" />
      ) : null}

      <div className={refineClass} role="group" aria-label="Refine">
        <div className={segmentedClasses.root} role="group" aria-label="State">
          <button
            type="button"
            className={segmentedClasses.item}
            aria-pressed={prefs.state === "open"}
            onClick={() => setBrowseState("open")}
          >
            Open
          </button>
          <button
            type="button"
            className={segmentedClasses.item}
            aria-pressed={prefs.state === "closed"}
            onClick={() => setBrowseState("closed")}
          >
            Recently closed
          </button>
        </div>

        <span className={dividerClass} aria-hidden="true" />

        <span className={refineLabelClass}>Review</span>
        <div className={segmentedClasses.root} role="group" aria-label="Review">
          {BROWSE_REVIEWS.map((review) => (
            <button
              key={review.id}
              type="button"
              className={segmentedClasses.item}
              aria-pressed={prefs.review === review.id}
              onClick={() => setReview(review.id)}
            >
              {review.label}
            </button>
          ))}
        </div>

        <span className={dividerClass} aria-hidden="true" />

        {REFINEMENTS.map((refinement) => {
          if (refinement.id === "draft" && !draftsOffered) return null;
          const disabled =
            (refinement.id === "waitingOnYou" && you.every((on) => on.you.length === 0)) ||
            (refinement.id === "unresolved" && !unresolvedAvailable);
          const reason =
            refinement.id === "unresolved" && !unresolvedAvailable
              ? "Only counted for the Created filter (an opt-in extra fetch)"
              : disabled
                ? "No signed-in viewer"
                : undefined;

          if (refinement.id === "stale") {
            const isStaleActive = prefs.refinements.has("stale");
            const staleBtn = (
              <button
                type="button"
                className={smallToggleRecipe({ attached: isStaleActive ? "left" : "none" })}
                aria-pressed={isStaleActive}
                onClick={() => toggleRefinement("stale")}
              >
                Stale
              </button>
            );
            return (
              <div key="stale" className={attachedGroupClass}>
                {staleBtn}
                {isStaleActive && (
                  <Menu.Root>
                    <Menu.Trigger
                      type="button"
                      className={smallToggleRecipe({ attached: "right" })}
                      aria-label="Stale threshold"
                    >
                      {prefs.staleDays}d
                      <ChevronDown size={12} aria-hidden="true" />
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Positioner align="start" side="bottom" sideOffset={4}>
                        <Menu.Popup tone="pop">
                          <Menu.RadioGroup
                            aria-label="Stale threshold"
                            value={String(prefs.staleDays)}
                            onValueChange={(val) => {
                              const days = Number(val);
                              if (isStaleDays(days)) setStaleDays(days);
                            }}
                          >
                            {STALE_DAY_OPTIONS.map((days) => (
                              <Menu.RadioItem key={days} value={String(days)}>
                                {days}d
                              </Menu.RadioItem>
                            ))}
                          </Menu.RadioGroup>
                        </Menu.Popup>
                      </Menu.Positioner>
                    </Menu.Portal>
                  </Menu.Root>
                )}
              </div>
            );
          }

          const button = (
            <button
              type="button"
              className={smallToggleRecipe()}
              aria-pressed={prefs.refinements.has(refinement.id)}
              disabled={disabled}
              onClick={() => toggleRefinement(refinement.id)}
            >
              {refinement.label}
            </button>
          );
          // The repo convention is the rich `Tooltip`, not a native `title`
          // — only wrapped when there's actually a reason to show (a bare
          // enabled button needs no tooltip at all).
          return (
            <span key={refinement.id}>
              {reason === undefined ? button : <Tooltip content={reason}>{button}</Tooltip>}
            </span>
          );
        })}
        {scope.kind !== "repo" && (
          <button
            type="button"
            className={smallToggleRecipe()}
            aria-pressed={prefs.groupByRepoOn}
            onClick={() => setGroupByRepoOn(!prefs.groupByRepoOn)}
          >
            Group by repo
          </button>
        )}
      </div>

      {browse.data && moreRowsExist && !degraded && (
        <p className={footerClass}>
          Showing the {rows.length}{" "}
          {fetchSort === "created-desc" ? "newest" : "most recently updated"} of{" "}
          {browse.data.totalExact === false ? "up to " : ""}
          {browse.data.total} {prefs.state === "closed" ? "recently closed" : "open"} PRs
          {scope.kind === "all" ? "" : ` in ${scopeLabelText}`} —{" "}
          {cursor ? (
            <>
              <button
                type="button"
                className={linkBtnClass}
                disabled={loadingMore}
                aria-busy={loadingMore || undefined}
                onClick={loadMore}
              >
                <ButtonProgress busy={loadingMore} idleLabel="load more" busyLabel="loading…" />
              </button>
              {loadMoreFailed.length > 0 && (
                <>
                  {" ("}
                  <IdentityUiBoundary lazyId={lazyIdentityUi.id}>
                    <lazyIdentityUi.BrowseLoadMoreNote identityKeys={loadMoreFailed} />
                  </IdentityUiBoundary>
                  {")"}
                </>
              )}
              , or add a filter to narrow the list.
            </>
          ) : (
            "add a filter to narrow the list."
          )}
        </p>
      )}

      {scopeError !== null ? (
        <p className={bannerRecipe({ tone: "error" })} role="alert">
          Could not read the saved scope: {scopeError.message}{" "}
          <Button
            size="sm"
            onClick={() => {
              // The button goes as it is used.
              containerRef.current?.focus({ preventScroll: true });
              remembered.retry();
            }}
          >
            Try again
          </Button>
        </p>
      ) : browse.data && degraded && (listHosts.length < 2 || sources === undefined) ? (
        <DegradedBanner remote={browse.data.remote} />
      ) : browse.error ? (
        <DegradedBanner
          remote={{
            status: "error",
            message: browse.error instanceof Error ? browse.error.message : String(browse.error),
            code: browse.error instanceof ApiError ? browse.error.code : undefined,
            hint:
              browse.error instanceof ApiError && typeof browse.error.payload?.hint === "string"
                ? browse.error.payload.hint
                : undefined,
            url:
              browse.error instanceof ApiError &&
              (browse.error.code === "sso-required" || browse.error.code === "org-restricted") &&
              typeof browse.error.payload.url === "string"
                ? browse.error.payload.url
                : undefined,
          }}
        />
      ) : sources !== undefined &&
        sources.some((source) => DEGRADED_REMOTE_STATUSES.has(source.status)) ? (
        <IdentityUiBoundary lazyId={lazyIdentityUi.id}>
          <lazyIdentityUi.BrowseStaleSourcesNotice sources={sources} />
        </IdentityUiBoundary>
      ) : null}
      {unnamedFailures.map(({ host, remote }) => (
        <p key={host} className={bannerRecipe({ tone: "warn" })} role="status">
          {host} {remote?.message} — showing{" "}
          {firstPage.rows.some((row) => row.host === host)
            ? "what it last listed."
            : "the other servers' pull requests."}
        </p>
      ))}

      {scopeError !== null ? null : browse.isPending ? (
        <div className={loadingClass}>
          <LoadingLine text="Loading…" size="sm" inline inset="sm" />
          <SkeletonRows count={8} widths={[40, 10, 14, 10, 10]} inset="sm" />
        </div>
      ) : identityPrompt ? (
        <IdentityUiBoundary lazyId={lazyIdentityUi.id}>
          <lazyIdentityUi.BrowseIdentityPrompt
            sources={sources}
            onShowAll={() => setIdentities(null)}
          />
        </IdentityUiBoundary>
      ) : identityLoading && sorted.length === 0 ? (
        <div className={loadingClass}>
          <LoadingLine text="Loading…" size="sm" inline inset="sm" />
        </div>
      ) : sorted.length === 0 ? (
        <p className={statusClass}>
          {(() => {
            // F12: this used to always blame "refinements" (with a `clear`
            // that only ever cleared REFINEMENTS) whenever `rows.length` was
            // nonzero, even when the SEARCH TEXT — filtered in first, via
            // `textFiltered` — was what actually hid everything; that
            // "clear" was then a no-op against the real cause, and the
            // refinements branch never pluralized its own count correctly
            // either ("1 pull requests"). Distinguish which stage actually
            // emptied the table and offer the matching clear action.
            if (
              browse.data?.remote.status === "skipped" &&
              browse.data.remote.code === "needs-scope"
            ) {
              return (
                <button
                  type="button"
                  className={linkBtnClass}
                  data-scope-menu-part="trigger"
                  aria-expanded={menuOpen}
                  onClick={toggleScopeMenu}
                >
                  Pick an org or repo to see all PRs.
                </button>
              );
            }
            if (rows.length === 0) {
              return (
                <>
                  {emptyMessage()}
                  {widenLink()}
                </>
              );
            }
            if (textFiltered.length === 0) {
              return (
                <>
                  No pull requests match “{searchText}”.{" "}
                  <button type="button" className={linkBtnClass} onClick={() => setSearchText("")}>
                    clear search
                  </button>
                </>
              );
            }
            return (
              <>
                {pluralPr(textFiltered.length)} hidden by refinements —{" "}
                <button
                  type="button"
                  className={linkBtnClass}
                  onClick={() => {
                    setPrefs((prev) => ({ ...prev, refinements: new Set(), review: "any" }));
                    persistGlobal({ browseRefinements: [], browseReview: "any" });
                  }}
                >
                  clear
                </button>
              </>
            );
          })()}
        </p>
      ) : (
        <>
          <div
            ref={tableScrollRef}
            className={tableScrollClass}
            {...(selecting && tableFits ? { "data-fits": "" } : {})}
          >
            <table data-browse-table="" className={tableClass}>
              {/* F15: `table-layout: fixed` (below) sizes columns off the
               * FIRST row of cells, which for a table with no per-`<th>`
               * width would just split evenly — a `<colgroup>` gives every
               * column a reserved width and lets Title (the one column with
               * no width set) absorb whatever's left. Both this and the
               * `<thead>` come off `columns`, the same list the rows do. */}
              <colgroup>
                {columns.map((column) => (
                  <col
                    key={column.id}
                    data-browse-col={column.id}
                    className={colWidthRecipe({ col: column.id, compact }) || undefined}
                  />
                ))}
              </colgroup>
              <thead>
                <tr className={cx(theadRowClass, selecting && selectionRowClass)}>
                  {columns.map((column, index) => {
                    const { children, ...header } = COLUMN_HEADERS[column.id];
                    if (column.id === "title") {
                      return selecting ? (
                        <th key="title" aria-label="Title" className={selectionHeadClass}>
                          {selectionBar}
                        </th>
                      ) : (
                        <th key="title">
                          <span className={thTitleInnerClass}>
                            <span className={checkboxSlotClass} aria-hidden="true" />
                            <span>{children}</span>
                          </span>
                        </th>
                      );
                    }
                    // The selection's actions lie over these; each still names its column.
                    const covered = selecting && index > titleIndex;
                    return (
                      <th key={column.id} {...header}>
                        {covered && children !== undefined ? (
                          <span className={visuallyHidden()}>{children}</span>
                        ) : (
                          children
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>{tableBody}</tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};
