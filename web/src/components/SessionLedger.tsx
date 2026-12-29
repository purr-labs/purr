import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Dot,
  Ellipsis,
  FileDiff,
  GitBranch,
  GitCommit,
  GitMerge,
  Layers2,
  LoaderCircle,
  MessageSquare,
  X,
} from "lucide-react";
import type {
  ChecksOverallState,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
} from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";
import { css, cva, cx } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import { HStack, Spacer } from "@/ui";

import { closeCommitSession } from "../actions.ts";
import { tabActivity, type DotKind, type LastSeenMark } from "../lib/activity.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { matchesShortcut } from "../lib/shortcuts.ts";
import {
  computeGroupStatusCounts,
  useGroupStatusChecks,
  useGroupStatusSessions,
  type GroupStatusCounts,
} from "../lib/groupStatus.ts";
import { sumDiffSizes, summarizeDiffSize } from "../lib/diffSize.ts";
import { samePrRef } from "../lib/hash.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import {
  commitSessionDisplayMove,
  sessionAriaLabel,
  sessionRowState,
  sessionSince,
  type SessionRowState,
  type SessionSince,
} from "../lib/sessionRow.ts";
import { prLabel, prShortLabel } from "../lib/prRef.ts";
import { isTrackedActivity } from "../lib/tabCard.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import {
  groupTabs,
  TAB_GROUP_COLORS,
  type TabGroup,
  type TabGroupColor,
  type TabGroupRecord,
} from "../lib/tabGroups.ts";
import { relativeTime } from "../lib/time.ts";
import { useListDrag } from "../lib/useListDrag.ts";
import { useStripViewerLogin } from "../queries.ts";
import { tabActingIdentityKey } from "../queries/acting.ts";
import { accountsOn, severalCanAct } from "../lib/accounts.ts";
import { useAccounts } from "../queries/hosts.ts";
import { subjectsFor } from "../lib/you.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";
import { activityQuery } from "../queries/activity.ts";
import {
  addTabsToGroup,
  closeTab,
  createTabGroup,
  moveGroup,
  removeTabFromGroup,
  renameTabGroup,
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  useUi,
  type CommitTab,
} from "../store.ts";
import { DiffSizeStat } from "./DiffSizeStat.tsx";
import {
  CustomGroupMenuItems,
  SessionRowMenuItems,
  SessionSubmenu,
  StackGroupMenuItems,
} from "./SessionMenuItems.tsx";
import { StatusLineView } from "./statusIcons.tsx";
import { TabCard } from "./TabCard.tsx";
import { Tooltip } from "./Tooltip.tsx";

import type { PrTab } from "../lib/prRef.ts";
const DEFAULT_HOVER_DELAY_MS = 400;
const WARM_WINDOW_MS = 300;

const ROW_MENU_ICON = <Ellipsis size={14} aria-hidden="true" />;
const CLOSE_ICON = <X size={14} aria-hidden="true" />;
const READY_MERGE_ICON = <GitMerge size={10} aria-hidden="true" />;
const STATE_CHANGE_ICON = <GitMerge size={12} aria-hidden="true" />;

const shortTime = (iso: string): string => relativeTime(iso).replace(/ ago$/, "");

const groupRailColor = (group: Pick<TabGroup, "kind" | "color">): string =>
  group.kind === "custom"
    ? group.color
      ? TAB_GROUP_COLOR_CONFIG[group.color].dot
      : "var(--text-muted)"
    : "var(--purple)";

/* ------------------------------------------------------------------ styles */

const ledgerListClass = css({
  display: "flex",
  flexDirection: "column",
  "& > :last-child": {
    borderBottomWidth: "0",
  },
});

const ledgerEmptyClass = css({
  paddingBlock: "7",
  paddingInline: "5",
  textAlign: "center",
  fontSize: "caption",
  color: "text.muted",
  userSelect: "none",
});

const draggingStyleClass = css({
  "&.dragging": {
    opacity: "[0.9]",
    boxShadow: "pop",
    zIndex: "raised",
    position: "relative",
    background: "bg.raised",
    cursor: "grabbing",
  },
});

const dropBeforeStyleClass = css({
  "&.drop-before::before": {
    content: '""',
    position: "absolute",
    // oxlint-disable-next-line @pandacss/prefer-token -- 1px border overlap for drag indicator
    top: "[-1px]",
    left: "0",
    right: "0",
    height: "[2px]",
    background: "accent",
    pointerEvents: "none",
    zIndex: "sticky",
  },
});

const dropAfterStyleClass = css({
  "&.drop-after::after": {
    content: '""',
    position: "absolute",
    // oxlint-disable-next-line @pandacss/prefer-token -- 1px border overlap for drag indicator
    bottom: "[-1px]",
    left: "0",
    right: "0",
    height: "[2px]",
    background: "accent",
    pointerEvents: "none",
    zIndex: "sticky",
  },
});

const groupHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  minHeight: "[30px]",
  paddingBlock: "0",
  paddingInlineStart: "4",
  paddingInlineEnd: "3",
  fontSize: "caption",
  color: "text.muted",
  fontWeight: "medium",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline.soft",
  cursor: "grab",
  userSelect: "none",
  touchAction: "none",
  position: "relative",
  "&:focus": {
    outline: "[none]",
  },
  "&:focus-visible": {
    outline: "[2px solid color-mix(in srgb, {colors.accent} 75%, transparent)]",
    // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-2px)
    outlineOffset: "[-2px]",
  },
  "&:hover, &:focus-visible, &:focus-within": {
    background: "control.hover",
  },
});

const groupHeaderLeftClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  minWidth: "[0]",
  flex: "[1]",
});

const groupCollapseBtnClass = css({
  flex: "none",
  display: "grid",
  placeItems: "center",
  width: "[18px]",
  height: "[18px]",
  padding: "0",
  color: "text.muted",
  background: "transparent",
  border: "none",
  borderRadius: "sm",
  cursor: "pointer",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-2px)
    outlineOffset: "[-2px]",
  },
});

const groupMarkClass = css({
  flex: "none",
  display: "grid",
  placeItems: "center",
  width: "[14px]",
  height: "[14px]",
});

const groupColorDotClass = css({
  width: "[8px]",
  height: "[8px]",
  borderRadius: "full",
  flexShrink: "[0]",
  background: "[var(--rail, {colors.text.muted})]",
});

const groupIconClass = css({
  color: "[var(--rail, {colors.purple})]",
});

const groupTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text",
  whiteSpace: "nowrap",
});

const groupMetaClass = css({
  fontSize: "caption",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const groupNewsClass = css({
  fontSize: "small",
  color: "accent",
  background: "[color-mix(in srgb, {colors.accent} 12%, {colors.bg})]",
  paddingBlock: "0",
  paddingInline: "3",
  lineHeight: "[18px]",
  height: "[18px]",
  borderRadius: "full",
  fontWeight: "semibold",
  fontVariantNumeric: "tabular-nums",
  flex: "none",
});

const groupPillRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "1.5",
    paddingBlock: "0",
    paddingInline: "3",
    height: "[18px]",
    lineHeight: "[18px]",
    borderRadius: "full",
    fontSize: "small",
    fontWeight: "medium",
    fontVariantNumeric: "tabular-nums",
    color: "text.muted",
    background: "control.bg",
    flex: "none",
  },
  variants: {
    tone: {
      approved: {
        background: "[color-mix(in srgb, {colors.green} 15%, {colors.bg})]",
        color: "green",
      },
      changes: {
        background: "[color-mix(in srgb, {colors.red} 15%, {colors.bg})]",
        color: "red",
      },
      merged: {
        background: "[color-mix(in srgb, {colors.purple} 15%, {colors.bg})]",
        color: "purple",
      },
      branch: {
        fontFamily: "mono",
        maxWidth: "[160px]",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
      rule: {
        maxWidth: "[160px]",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      },
    },
  },
});

const groupPillIconClass = css({
  flexShrink: "[0]",
});

const groupStatusPopoverClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  fontSize: "small",
  maxWidth: "[320px]",
});

const groupStatusTitleClass = css({
  fontWeight: "semibold",
  fontSize: "caption",
  color: "text.muted",
  textTransform: "uppercase",
  letterSpacing: "[0.04em]",
});

const groupStatusListClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const groupStatusDetailClass = css({
  paddingInlineStart: "4",
  color: "red",
  fontSize: "caption",
});

const rowHoverMenuClass = css({
  '&:hover [data-sessions-part="row-menu"], &:focus-within [data-sessions-part="row-menu"]': {
    opacity: "[1]",
  },
});

const rowHoverCloseClass = css({
  '&:hover [data-sessions-part="close"], &:focus-within [data-sessions-part="close"]': {
    opacity: "[0.9]",
  },
});

const rowHoverCheckboxClass = css({
  "&:hover [data-row-checkbox]": {
    opacity: "[1]",
  },
});

const rowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "1",
    minHeight: "[30px]",
    paddingBlock: "0",
    paddingInlineStart: "4",
    paddingInlineEnd: "3",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "hairline.soft",
    position: "relative",
    userSelect: "none",
    touchAction: "none",
    cursor: "grab",
    "&:hover, &:focus-within": {
      background: "control.hover",
    },
    '&:has([data-sessions-part="row-main"]:focus-visible)': {
      outline: "[2px solid color-mix(in srgb, {colors.accent} 75%, transparent)]",
      // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-2px)
      outlineOffset: "[-2px]",
    },
  },
  variants: {
    selected: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 8%, transparent)]",
      },
      false: {},
    },
    active: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 10%, transparent)]",
        "&:hover, &:focus-within": {
          background: "[color-mix(in srgb, {colors.accent} 16%, transparent)]",
        },
      },
      false: {},
    },
    commit: {
      true: {
        cursor: "pointer",
      },
      false: {},
    },
    indented: {
      true: {
        // oxlint-disable-next-line @pandacss/prefer-token -- 18px slot + 2x spacing.4 indent preserves SessionLedger.module.css geometry
        paddingInlineStart: "[calc({spacing.4} + 18px + {spacing.4})]",
      },
      false: {},
    },
  },
  defaultVariants: {
    selected: false,
    active: false,
    commit: false,
    indented: false,
  },
});

const groupEditorItemClass = css({
  position: "relative",
  // oxlint-disable-next-line @pandacss/prefer-token -- 18px slot + 2x spacing.4 indent preserves SessionLedger.module.css geometry
  paddingInlineStart: "[calc({spacing.4} + 18px + {spacing.4})]",
});

const groupRailClass = css({
  position: "absolute",
  top: "0",
  bottom: "0",
  // oxlint-disable-next-line @pandacss/prefer-token -- centers 2px rail inside 18px slot after spacing.4 inset
  left: "[calc({spacing.4} + 18px / 2 - 1px)]",
  width: "[2px]",
  background: "[color-mix(in srgb, var(--rail, {colors.text.muted}) 55%, transparent)]",
  pointerEvents: "none",
});

const checkboxWrapClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  width: "[calc(18px + {spacing.4} - {spacing.1})]",
});

const checkboxRecipe = cva({
  base: {
    cursor: "pointer",
    opacity: "[0]",
    "&:focus-visible, &:checked": {
      opacity: "[1]",
    },
  },
  variants: {
    selecting: {
      true: {
        opacity: "[1]",
      },
      false: {},
    },
  },
  defaultVariants: {
    selecting: false,
  },
});

const rowMainClass = css({
  flex: "[1]",
  minWidth: "[0]",
  height: "[30px]",
  display: "flex",
  alignItems: "center",
  gap: "4",
  paddingBlock: "0",
  paddingInlineStart: "0",
  paddingInlineEnd: "2",
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  fontSize: "body",
  textAlign: "left",
  cursor: "inherit",
  userSelect: "none",
  touchAction: "none",
  "&:focus, &:focus-visible": {
    outline: "[none]",
  },
});

const rowDotSlotRecipe = cva({
  base: {
    flex: "none",
    display: "inline-grid",
    placeItems: "center",
  },
  variants: {
    compactSlot: {
      false: {
        width: "[18px]",
        height: "[18px]",
      },
      true: {
        width: "[14px]",
        height: "[14px]",
      },
    },
  },
  defaultVariants: {
    compactSlot: false,
  },
});

const tabDotRecipe = cva({
  base: {
    flex: "none",
    width: "[6px]",
    height: "[6px]",
    borderRadius: "full",
    background: "text.muted",
  },
  variants: {
    kind: {
      state: { background: "purple" },
      "changes-requested": { background: "red" },
      approved: { background: "green" },
      "review-requested": { background: "accent" },
      "checks-failure": { background: "red" },
      commits: { background: "accent" },
      "checks-success": { background: "green" },
      commented: { background: "yellow" },
      activity: { background: "text.muted" },
    },
  },
});

const rowActiveDotClass = css({
  width: "[6px]",
  height: "[6px]",
  borderRadius: "full",
  background: "accent",
});

const rowRefRecipe = cva({
  base: {
    fontFamily: "mono",
    fontSize: "small",
    flex: "none",
    color: "text.muted",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  variants: {
    active: {
      true: {
        color: "text.quiet",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
  },
});

const rowTitleWrapClass = css({
  flex: "[1]",
  minWidth: "[0]",
  display: "flex",
  alignItems: "center",
  gap: "3",
});

const rowTitleRecipe = cva({
  base: {
    minWidth: "[0]",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  variants: {
    active: {
      true: {
        fontWeight: "medium",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
  },
});

const layerBadgeClass = css({
  flex: "none",
  display: "inline-grid",
  placeItems: "center",
  minWidth: "[18px]",
  height: "[18px]",
  paddingBlock: "0",
  paddingInline: "2",
  borderRadius: "smAlt",
  fontSize: "small",
  fontWeight: "semibold",
  fontVariantNumeric: "tabular-nums",
  color: "purple",
  background: "[color-mix(in srgb, {colors.purple} 14%, {colors.bg})]",
});

const rowStateRecipe = cva({
  base: {
    flex: "none",
    paddingBlock: "0",
    paddingInline: "3",
    height: "[18px]",
    lineHeight: "[18px]",
    borderRadius: "full",
    fontWeight: "medium",
    color: "text.muted",
    background: "control.bg",
  },
  variants: {
    size: {
      sm: {
        fontSize: "small",
      },
      xs: {
        fontSize: "2xs",
        textTransform: "uppercase",
      },
    },
    state: {
      merged: {
        color: "purple",
        background: "[color-mix(in srgb, {colors.purple} 14%, {colors.bg})]",
      },
      closed: {
        color: "red",
        background: "[color-mix(in srgb, {colors.red} 12%, {colors.bg})]",
      },
      draft: {},
      ready: {
        display: "inline-flex",
        alignItems: "center",
        gap: "1.5",
        color: "green",
        background: "[color-mix(in srgb, {colors.green} 14%, {colors.bg})]",
      },
      queued: {
        display: "inline-flex",
        alignItems: "center",
        gap: "1.5",
        color: "yellow",
        background: "[color-mix(in srgb, {colors.yellow} 14%, {colors.bg})]",
      },
      "auto-merge": {
        display: "inline-flex",
        alignItems: "center",
        gap: "1.5",
        color: "accent",
        background: "[color-mix(in srgb, {colors.accent} 14%, {colors.bg})]",
      },
      conflicts: {
        display: "inline-flex",
        alignItems: "center",
        gap: "1.5",
        color: "red",
        background: "[color-mix(in srgb, {colors.red} 12%, {colors.bg})]",
      },
    },
  },
  compoundVariants: [
    {
      size: "xs",
      state: "merged",
      css: {
        color: "text.muted",
      },
    },
    {
      size: "xs",
      state: "closed",
      css: {
        color: "text.muted",
      },
    },
  ],
  defaultVariants: {
    size: "sm",
  },
});

const rowSinceRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "1.5",
    fontSize: "caption",
    color: "accent",
    whiteSpace: "nowrap",
    flex: "none",
  },
  variants: {
    kind: {
      approved: { color: "green" },
      "checks-success": { color: "green" },
      "changes-requested": { color: "red" },
      "checks-failure": { color: "red" },
      state: { color: "purple" },
      commits: {},
      commented: {},
      "review-requested": {},
      activity: {},
    },
  },
});

const rowSinceMoreClass = css({
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const rowCiRecipe = cva({
  base: {
    display: "inline-grid",
    placeItems: "center",
    width: "[16px]",
    height: "[16px]",
    flex: "none",
  },
  variants: {
    state: {
      success: { color: "green" },
      failure: { color: "red" },
      running: { color: "yellow" },
    },
  },
});

const updatedClass = css({
  width: "[44px]",
  flex: "none",
  fontSize: "caption",
  color: "text.muted",
  textAlign: "right",
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
});

const rowTipClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  fontSize: "small",
});

const rowTipSizeClass = css({
  color: "text.muted",
  fontFamily: "mono",
  fontVariantNumeric: "tabular-nums",
});

const rowActionBtnRecipe = cva({
  base: {
    width: "iconXs",
    height: "iconXs",
    minWidth: "iconXs",
    flex: "none",
    display: "inline-grid",
    placeItems: "center",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    borderRadius: "sm",
    lineHeight: "[1]",
    padding: "0",
    "&:hover, &:focus-visible, &[data-popup-open]": {
      opacity: "[1]",
      color: "text",
      background: "control.hover",
      borderColor: "hairline",
    },
    "&:focus-visible": {
      outline: "[2px solid {colors.accent}]",
      // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-2px)
      outlineOffset: "[-2px]",
    },
  },
  variants: {
    role: {
      menu: {
        opacity: "[0]",
      },
      close: {
        opacity: "[0.8]",
      },
      groupMenu: {},
    },
  },
});

const commitRowIconClass = css({
  color: "text.muted",
});

const commitRowRefClass = css({
  fontFamily: "mono",
  fontSize: "code",
  color: "text",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const commitRowBadgeClass = css({
  flex: "none",
  paddingBlock: "0",
  paddingInline: "3",
  lineHeight: "[18px]",
  height: "[18px]",
  borderRadius: "full",
  fontSize: "small",
  fontWeight: "medium",
  color: "text.muted",
  background: "control.bg",
});

const editorClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  paddingBlock: "4",
  paddingInline: "5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline.soft",
  background: "bg.sunken",
});

const editorInputClass = css({
  height: "controlMd",
  paddingBlock: "0",
  paddingInline: "4",
  font: "[inherit]",
  fontSize: "caption",
  color: "text",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  borderRadius: "sm",
  width: "full",
  boxSizing: "border-box",
  "&:focus-visible": {
    outline: "[2px solid color-mix(in srgb, {colors.accent} 65%, transparent)]",
    // oxlint-disable-next-line @pandacss/prefer-token -- negative focus inset offset (-1px)
    outlineOffset: "[-1px]",
    borderColor: "accent",
  },
});

const editorControlsClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
});

const editorSwatchClass = css({
  width: "[16px]",
  height: "[16px]",
  padding: "0",
  borderRadius: "full",
  border: "none",
  background: "[var(--swatch)]",
  cursor: "pointer",
  boxShadow: "[inset 0 0 0 1px {colors.hairline}]",
  "&:hover": {
    transform: "[scale(1.1)]",
  },
  '&[aria-pressed="true"]': {
    boxShadow: "[0 0 0 2px {colors.bg.sunken}, 0 0 0 3.5px {colors.text}]",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "1",
  },
});

const editorBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "controlSm",
    paddingBlock: "0",
    paddingInline: "4.5",
    font: "[inherit]",
    fontSize: "caption",
    fontWeight: "medium",
    borderRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    cursor: "pointer",
    "&:focus-visible": {
      outline: "[2px solid {colors.accent}]",
      outlineOffset: "px",
    },
  },
  variants: {
    primary: {
      false: {
        borderColor: "border",
        background: "bg.raised",
        color: "text.muted",
        "&:hover": {
          color: "text",
          background: "control.hover",
        },
      },
      true: {
        borderColor: "transparent",
        background: "primary",
        color: "primary.fg",
        "&:hover": {
          color: "primary.fg",
          background: "primary.hover",
        },
      },
    },
  },
  defaultVariants: {
    primary: false,
  },
});

const selectionBarRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
    paddingTop: "2",
    paddingBottom: "2",
    paddingInlineStart: "5",
    paddingInlineEnd: "4",
    fontSize: "caption",
    color: "text",
    background: "[color-mix(in srgb, {colors.accent} 9%, {colors.bg.raised})]",
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: "[color-mix(in srgb, {colors.accent} 28%, transparent)]",
  },
  variants: {
    variant: {
      flush: {},
      // Stands in a table's header row, in the height that row already has, as wide as it needs.
      header: {
        width: "[max-content]",
        justifyContent: "flex-start",
        paddingBlock: "0",
        paddingInlineStart: "0",
        paddingInlineEnd: "0",
        background: "transparent",
        borderBottomWidth: "0",
      },
    },
  },
  defaultVariants: {
    variant: "flush",
  },
});

const selectionCountClass = css({
  fontWeight: "semibold",
  fontVariantNumeric: "tabular-nums",
});

const selectionActionsClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "2",
});

const selectionBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    height: "controlSm",
    paddingBlock: "0",
    paddingInline: "4",
    font: "[inherit]",
    fontSize: "caption",
    fontWeight: "medium",
    borderWidth: "1px",
    borderStyle: "solid",
    borderRadius: "sm",
    cursor: "pointer",
    "&:disabled": {
      opacity: "[0.55]",
      pointerEvents: "none",
    },
  },
  variants: {
    ghost: {
      false: {
        color: "text",
        background: "control.bg",
        borderColor: "hairline",
        "&:hover, &:focus-visible, &[data-popup-open]": {
          color: "text",
          background: "control.hover",
          borderColor: "border",
        },
      },
      true: {
        color: "text.muted",
        background: "transparent",
        borderColor: "transparent",
        "&:hover, &:focus-visible": {
          color: "text",
          background: "control.bg",
          borderColor: "hairline",
        },
      },
    },
  },
  defaultVariants: {
    ghost: false,
  },
});

const useWarmHoverDelay = (): {
  hoverDelayMs: number;
  onCardOpenChange: (key: string, open: boolean) => void;
} => {
  const [hoverDelayMs, setHoverDelayMs] = useState(DEFAULT_HOVER_DELAY_MS);
  const openCards = useRef<Set<string>>(new Set());
  const cooldown = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onCardOpenChange = useCallback((key: string, open: boolean): void => {
    if (cooldown.current) {
      clearTimeout(cooldown.current);
      cooldown.current = null;
    }
    if (open) {
      openCards.current.add(key);
      setHoverDelayMs(0);
      return;
    }
    openCards.current.delete(key);
    if (openCards.current.size > 0) return;
    cooldown.current = setTimeout(() => setHoverDelayMs(DEFAULT_HOVER_DELAY_MS), WARM_WINDOW_MS);
  }, []);

  useEffect(
    () => () => {
      if (cooldown.current) clearTimeout(cooldown.current);
    },
    [],
  );

  return { hoverDelayMs, onCardOpenChange };
};

/* ------------------------------------------- shared group & row indicators */

export const GroupStatusPills = ({ counts }: { counts: GroupStatusCounts }): ReactNode => (
  <>
    {counts.ready > 0 && (
      <Tooltip
        content={
          <div className={groupStatusPopoverClass}>
            <div className={groupStatusTitleClass}>Ready to Merge</div>
            <div role="list" className={groupStatusListClass}>
              {counts.readyItems.map((item) => (
                <div role="listitem" key={item.tab.locator}>
                  <strong>{item.repo}</strong>
                  {item.branch ? ` (${item.branch})` : ""}
                </div>
              ))}
            </div>
          </div>
        }
      >
        <span className={groupPillRecipe({ tone: "approved" })}>
          {READY_MERGE_ICON}
          {counts.ready}
          <span className={visuallyHidden()}> ready to merge</span>
        </span>
      </Tooltip>
    )}
    {counts.approved > 0 && (
      <Tooltip
        content={
          <div className={groupStatusPopoverClass}>
            <div className={groupStatusTitleClass}>Approved PRs</div>
            <div role="list" className={groupStatusListClass}>
              {counts.approvedItems.map((item) => (
                <div role="listitem" key={item.tab.locator}>
                  <strong>{item.repo}</strong>
                  {item.branch ? ` (${item.branch})` : ""}
                </div>
              ))}
            </div>
          </div>
        }
      >
        <span className={groupPillRecipe({ tone: "approved" })}>
          <Check size={11} aria-label="Approved" role="img" />
          {counts.approved}
          <span className={visuallyHidden()}> approved</span>
        </span>
      </Tooltip>
    )}
    {counts.failingItems.length > 0 && (
      <Tooltip
        content={
          <div className={groupStatusPopoverClass}>
            <div className={groupStatusTitleClass}>Failing Checks & Reviews</div>
            <div role="list" className={groupStatusListClass}>
              {counts.failingItems.map((item) => (
                <div role="listitem" key={item.tab.locator}>
                  <div>
                    <strong>{item.repo}</strong>
                    {item.branch ? ` (${item.branch})` : ""}
                  </div>
                  {item.failingChecks.length > 0 && (
                    <div className={groupStatusDetailClass}>
                      Checks: {item.failingChecks.join(", ")}
                    </div>
                  )}
                  {item.reviewDecision === "changes_requested" && (
                    <div className={groupStatusDetailClass}>Changes requested</div>
                  )}
                  {item.failureDetail &&
                    item.failingChecks.length === 0 &&
                    item.reviewDecision !== "changes_requested" && (
                      <div className={groupStatusDetailClass}>{item.failureDetail}</div>
                    )}
                </div>
              ))}
            </div>
          </div>
        }
      >
        <span className={groupPillRecipe({ tone: "changes" })}>
          <CircleX size={11} aria-label="Failing" role="img" />
          {counts.failingItems.length}
          <span className={visuallyHidden()}> failing</span>
        </span>
      </Tooltip>
    )}
    {counts.merged > 0 && (
      <Tooltip
        content={
          <div className={groupStatusPopoverClass}>
            <div className={groupStatusTitleClass}>Merged PRs</div>
            <div role="list" className={groupStatusListClass}>
              {counts.mergedItems.map((item) => (
                <div role="listitem" key={item.tab.locator}>
                  <strong>{item.repo}</strong>
                  {item.branch ? ` (${item.branch})` : ""}
                </div>
              ))}
            </div>
          </div>
        }
      >
        <span className={groupPillRecipe({ tone: "merged" })}>
          <GitMerge size={11} aria-label="Merged" role="img" />
          {counts.merged}
          <span className={visuallyHidden()}> merged</span>
        </span>
      </Tooltip>
    )}
  </>
);

const GroupRulePills = ({ branch, title }: { branch?: string; title?: string }): ReactNode => (
  <>
    {branch && (
      <span className={groupPillRecipe({ tone: "branch" })}>
        <GitBranch size={10} className={groupPillIconClass} aria-hidden="true" />
        <span>{branch}</span>
      </span>
    )}
    {title && !branch && (
      <span className={groupPillRecipe({ tone: "rule" })}>
        <span>{title}</span>
      </span>
    )}
  </>
);

export const selectionBtnClass = (ghost = false): string => selectionBtnRecipe({ ghost });

export const BatchSelectionBar = ({
  count,
  variant = "flush",
  ariaLabel,
  leading,
  children,
}: {
  count: number;
  variant?: "flush" | "header";
  ariaLabel?: string;
  /** Before the count: a table's select-all checkbox. */
  leading?: ReactNode;
  children: ReactNode;
}): ReactNode => (
  <div
    className={selectionBarRecipe({ variant })}
    {...(ariaLabel ? { role: "region", "aria-label": ariaLabel } : {})}
  >
    {leading}
    <span className={selectionCountClass}>{count} selected</span>
    <div className={selectionActionsClass}>{children}</div>
  </div>
);

export const SessionStateBadge = ({
  state,
  size = "sm",
}: {
  state: SessionRowState | null;
  size?: "sm" | "xs";
}): ReactNode => {
  if (!state) return null;
  const cls = rowStateRecipe({ state, size });
  if (state === "ready") {
    return (
      <span className={cls} data-state="ready">
        {READY_MERGE_ICON}
        ready to merge
      </span>
    );
  }
  if (state === "queued") {
    return (
      <span className={cls} data-state="queued">
        <Clock size={10} aria-hidden="true" />
        queued
      </span>
    );
  }
  if (state === "auto-merge") {
    return (
      <span className={cls} data-state="auto-merge">
        <GitMerge size={10} aria-hidden="true" />
        auto-merge
      </span>
    );
  }
  if (state === "conflicts") {
    return (
      <span className={cls} data-state="conflicts">
        <AlertTriangle size={10} aria-hidden="true" />
        conflicts
      </span>
    );
  }
  return (
    <span className={cls} data-state={state}>
      {state}
    </span>
  );
};

const PLAIN_STATUS_ICON: Record<
  | "commits"
  | "approved"
  | "changes_requested"
  | "commented"
  | "requested"
  | "checks_failure"
  | "checks_success"
  | "checks_running"
  | "updated",
  ReactNode
> = {
  commits: <ArrowUp size={12} aria-hidden="true" />,
  approved: <Check size={12} aria-hidden="true" />,
  changes_requested: <FileDiff size={12} aria-hidden="true" />,
  commented: <MessageSquare size={12} aria-hidden="true" />,
  requested: <CircleDashed size={12} aria-hidden="true" />,
  checks_failure: <CircleX size={12} aria-hidden="true" />,
  checks_success: <CircleCheck size={12} aria-hidden="true" />,
  checks_running: <LoaderCircle size={12} aria-hidden="true" />,
  updated: <Dot size={12} aria-hidden="true" />,
};

const SINCE_MARK: Record<Exclude<DotKind, "state">, keyof typeof PLAIN_STATUS_ICON> = {
  commits: "commits",
  approved: "approved",
  "changes-requested": "changes_requested",
  commented: "commented",
  "review-requested": "requested",
  "checks-failure": "checks_failure",
  "checks-success": "checks_success",
  activity: "updated",
};

const SinceIcon = ({ kind }: { kind: DotKind }): ReactNode =>
  kind === "state" ? STATE_CHANGE_ICON : PLAIN_STATUS_ICON[SINCE_MARK[kind]];

export const SessionSinceView = ({ since }: { since: SessionSince | null }): ReactNode => {
  if (!since) return null;
  return (
    <span className={rowSinceRecipe({ kind: since.kind })} data-kind={since.kind}>
      <SinceIcon kind={since.kind} />
      <span>{since.text}</span>
      {since.more > 0 && <span className={rowSinceMoreClass}>+{since.more}</span>}
    </span>
  );
};

const CHECKS_LABEL: Record<ChecksOverallState, string> = {
  success: "Checks passing",
  failure: "Checks failing",
  running: "Checks running",
  none: "No checks",
};

const SessionChecksIcon = ({ state }: { state: ChecksOverallState | undefined }): ReactNode => {
  if (state === undefined || state === "none") return null;
  return (
    <span className={rowCiRecipe({ state })} data-ci={state}>
      <span role="img" aria-label={CHECKS_LABEL[state]}>
        {PLAIN_STATUS_ICON[`checks_${state}`]}
      </span>
    </span>
  );
};

const SessionRowTip = ({
  refText,
  title,
  act,
  actingLogin,
  actingLabel,
  identity,
}: {
  refText: string;
  title: string | undefined;
  act: ReturnType<typeof tabActivity>;
  actingLogin?: string | null;
  actingLabel?: string | null;
  identity: PrIdentity | undefined;
}): ReactNode => {
  const size = identity ? summarizeDiffSize(identity) : null;
  return (
    <div className={rowTipClass}>
      <strong>{refText}</strong>
      {title && <span>{title}</span>}
      {actingLogin ? (
        <span>as {actingLabel ? `${actingLabel} (@${actingLogin})` : `@${actingLogin}`}</span>
      ) : null}
      {size && (
        <span className={rowTipSizeClass}>
          +{size.exactAdditions} −{size.exactDeletions}
          {size.changedFiles !== undefined
            ? ` · ${size.changedFiles} ${size.changedFiles === 1 ? "file" : "files"}`
            : ""}
          {` · ${size.tierName}`}
        </span>
      )}
      {act.tooltipLines.map((line, index) => (
        // Unseen events, newest first, rebuilt on every render: position is identity.
        // oxlint-disable-next-line no-array-index-key -- see above
        <span key={index}>
          <StatusLineView line={line} />
        </span>
      ))}
      {act.tooltipMore > 0 && <span>+{act.tooltipMore} more</span>}
    </div>
  );
};

/* ----------------------------------------------------- shared group editor */

export interface GroupEditorProps {
  ariaLabel: string;
  initialName: string;
  initialColor: TabGroupColor | undefined;
  saveLabel?: string;
  onCancel: () => void;
  onSave: (name: string, color: TabGroupColor | undefined) => void;
}

/** Inline group name + color editor shared by group rename and selection grouping.
 * Holds its own draft state so background identity polls never clobber typing. */
export const GroupEditor = ({
  ariaLabel,
  initialName,
  initialColor,
  saveLabel = "Save",
  onCancel,
  onSave,
}: GroupEditorProps): ReactNode => {
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<TabGroupColor | undefined>(initialColor);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useDismissible(true, onCancel);

  const handleSave = (): void => {
    onSave(name, color);
  };

  return (
    <div
      role="dialog"
      aria-label={ariaLabel}
      className={editorClass}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <input
        {...NO_AUTOCORRECT}
        ref={inputRef}
        type="text"
        className={editorInputClass}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            handleSave();
          }
        }}
        placeholder="Group name"
        autoFocus
      />
      <div className={editorControlsClass}>
        <HStack gap="3">
          {TAB_GROUP_COLORS.map((c) => {
            const isSelected = color === c;
            return (
              <button
                key={c}
                type="button"
                className={editorSwatchClass}
                style={{ "--swatch": TAB_GROUP_COLOR_CONFIG[c].dot }}
                aria-label={TAB_GROUP_COLOR_CONFIG[c].label}
                aria-pressed={isSelected}
                onClick={() => setColor(c)}
              />
            );
          })}
        </HStack>
        <Spacer />
        <HStack gap="3">
          <button type="button" className={editorBtnRecipe({ primary: false })} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className={editorBtnRecipe({ primary: true })} onClick={handleSave}>
            {saveLabel}
          </button>
        </HStack>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------- ledger row */

interface SessionLedgerRowProps {
  variant: "band" | "popover";
  tab: PrTab;
  index: number;
  active: boolean;
  selected: boolean;
  selecting: boolean;
  payload: PrActivityPayload | undefined;
  tabChecks: PrChecksPayload | undefined;
  mark: LastSeenMark | undefined;
  /** The strip's login: the tab card's review pill. */
  viewerLogin: string | null | undefined;
  /** Who counts as you on the tab's server (`subjectsFor`): the dot, the "since" line and the tab card's court. */
  you: readonly string[];
  /**
   * The identity the tab acts as; passed only while two or more identities can act
   * (`severalCanAct`): null is an empty slot, absent is no slot.
   */
  actingIdentityKey?: string | null;
  /** That identity's login: named in the row tip, the tab card and the accessible name. */
  actingLogin?: string | null;
  /** That identity's optional user-configured label. */
  actingLabel?: string | null;
  identity: PrIdentity | undefined;
  position: number | undefined;
  indented: boolean;
  railColor: string | undefined;
  tabGroups: readonly TabGroupRecord[];
  isInCustomGroup: boolean;
  showCheckbox: boolean;
  showUpdatedAge: boolean;
  showCloseButton: boolean;
  hoverDelayMs: number;
  group: TabGroup;
  besideOf?: RefObject<HTMLElement | null>;
  onCardOpenChange: (key: string, open: boolean) => void;
  onToggleSelect?: (key: string, shiftKey: boolean) => void;
  onStartDrag: (
    event: ReactPointerEvent<HTMLElement>,
    options: { draggedKey: string; isGroup: boolean; group: TabGroup },
  ) => void;
  onActivate: (tab: PrTab) => void;
  onClose: (tab: PrTab, keyboard: boolean, index: number) => void;
}

/**
 * A row's identity slot, drawn only with two or more identities: the tab's tag from the lazy
 * multi-identity chunk, or an empty slot of the same width for a tab with no identity yet, so the
 * rows stay aligned and nothing shifts when an answer arrives.
 */
const rowIdentitySlotClass = cva({
  base: {
    display: "flex",
    flex: "none",
    minWidth: "[0]",
    overflow: "hidden",
  },
  variants: {
    // The band has room for most of a login; the popover is as narrow as 480 px and keeps its
    // title, so its slot is the tag's narrowest step (mark and dot) and the card names the login.
    variant: { band: { width: "[120px]" }, popover: { width: "[44px]" } },
  },
});

const RowIdentity = ({
  identityKey,
  variant,
}: {
  identityKey: string | null;
  variant: "band" | "popover";
}): ReactNode => {
  const lazyUi = getMultiIdentityLazy();
  return (
    <span className={rowIdentitySlotClass({ variant })} data-session-identity="">
      {identityKey !== null && (
        <IdentityUiBoundary lazyId={lazyUi.id}>
          <lazyUi.IdentityTags
            identityKeys={[identityKey]}
            max={1}
            plain
            markOnly={variant === "popover"}
          />
        </IdentityUiBoundary>
      )}
    </span>
  );
};

const SessionLedgerRow = memo(
  ({
    variant,
    tab,
    index,
    active,
    selected,
    selecting,
    payload,
    tabChecks,
    mark,
    viewerLogin,
    you,
    actingIdentityKey,
    actingLogin,
    actingLabel,
    identity,
    position,
    indented,
    railColor,
    tabGroups,
    isInCustomGroup,
    showCheckbox,
    showUpdatedAge,
    showCloseButton,
    hoverDelayMs,
    group,
    besideOf,
    onCardOpenChange,
    onToggleSelect,
    onStartDrag,
    onActivate,
    onClose,
  }: SessionLedgerRowProps): ReactNode => {
    const key = tab.locator;
    const act = tabActivity(payload, mark, you);
    const { kind } = act;
    const since = sessionSince(payload, mark, you);
    const checks = isTrackedActivity(payload) ? payload?.checksOverall : undefined;
    const tabTitle = (isTrackedActivity(payload) ? payload?.title : undefined) ?? identity?.title;
    const state = sessionRowState(identity, payload, tabChecks);
    const fullRef = prLabel(tab);
    const ariaLabel = sessionAriaLabel(tab, tabTitle, act, state, actingLogin, identity);

    const mainButton = (
      <button
        type="button"
        className={rowMainClass}
        data-sessions-part="row-main"
        data-session-list-row="true"
        aria-current={active ? "true" : undefined}
        aria-label={ariaLabel}
        onDragStart={(event) => event.preventDefault()}
        onClick={() => onActivate(tab)}
      >
        <span
          className={rowDotSlotRecipe({ compactSlot: showCheckbox || indented })}
          aria-hidden="true"
        >
          {kind ? (
            <span className={tabDotRecipe({ kind })} />
          ) : active ? (
            <span className={rowActiveDotClass} />
          ) : null}
        </span>
        {actingIdentityKey !== undefined && (
          <RowIdentity identityKey={actingIdentityKey} variant={variant} />
        )}
        <span
          className={rowRefRecipe({ active })}
          data-session-row-ref={variant === "band" ? "band" : "popover"}
        >
          {prShortLabel(tab)}
        </span>
        <span className={rowTitleWrapClass}>
          {position !== undefined && (
            <span className={layerBadgeClass} aria-label={`Layer ${position}`}>
              {position}
            </span>
          )}
          <span className={rowTitleRecipe({ active })}>{tabTitle ?? fullRef}</span>
          <SessionStateBadge state={state} />
        </span>
        <SessionSinceView since={since} />
        <DiffSizeStat
          additions={identity?.additions}
          deletions={identity?.deletions}
          changedFiles={identity?.changedFiles}
          showFiles={variant === "band"}
        />
        <SessionChecksIcon state={checks} />
        {showUpdatedAge && (
          <span className={updatedClass}>
            {identity?.updatedAt ? shortTime(identity.updatedAt) : ""}
          </span>
        )}
      </button>
    );

    return (
      <div
        role="listitem"
        className={cx(
          rowRecipe({ active, selected, indented }),
          draggingStyleClass,
          dropBeforeStyleClass,
          dropAfterStyleClass,
          rowHoverMenuClass,
          rowHoverCloseClass,
          rowHoverCheckboxClass,
        )}
        style={railColor ? { "--rail": railColor } : undefined}
        data-session-row=""
        {...(active ? { "data-active": "" } : {})}
        {...(indented ? { "data-group-member": "" } : {})}
        {...(selected ? { "data-selected": "" } : {})}
        data-session-key={key}
        data-drag-item={key}
        data-drag-kind="row"
        data-drag-group={group.key}
        data-drag-group-kind={group.kind}
        {...(group.id ? { "data-drag-group-id": group.id } : {})}
        onDragStart={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              'button:not([data-sessions-part="row-main"]), input[type="checkbox"]',
            )
          ) {
            return;
          }
          onStartDrag(event, { draggedKey: key, isGroup: false, group });
        }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            onClose(tab, false, index);
          }
        }}
      >
        {indented && <span className={groupRailClass} aria-hidden="true" />}
        {showCheckbox && (
          <span className={checkboxWrapClass}>
            <input
              type="checkbox"
              data-row-checkbox=""
              className={checkboxRecipe({ selecting })}
              aria-label={`Select ${fullRef}`}
              checked={selected}
              onChange={(e) => {
                const shiftKey = "shiftKey" in e.nativeEvent && Boolean(e.nativeEvent.shiftKey);
                onToggleSelect?.(key, shiftKey);
              }}
            />
          </span>
        )}
        {variant === "popover" ? (
          <Tooltip
            content={
              <TabCard
                tab={tab}
                activity={payload}
                mark={mark}
                viewerLogin={viewerLogin ?? null}
                you={you}
                active={active}
                actingLogin={actingLogin}
                actingLabel={actingLabel}
              />
            }
            width="wide"
            layer="popover"
            hoverDelayMs={hoverDelayMs}
            placement="beside"
            besideOf={besideOf}
            onOpenChange={(open) => onCardOpenChange(key, open)}
          >
            {mainButton}
          </Tooltip>
        ) : (
          <Tooltip
            content={
              <SessionRowTip
                refText={fullRef}
                title={tabTitle}
                act={act}
                actingLogin={actingLogin}
                actingLabel={actingLabel}
                identity={identity}
              />
            }
          >
            {mainButton}
          </Tooltip>
        )}
        <SessionSubmenu
          triggerClassName={rowActionBtnRecipe({ role: "menu" })}
          triggerAriaLabel={`Actions for ${fullRef}`}
          triggerPart="row-menu"
          triggerChildren={ROW_MENU_ICON}
        >
          <SessionRowMenuItems
            tab={tab}
            tabTitle={tabTitle}
            headRefName={identity?.headRefName}
            tabGroups={tabGroups}
            isInCustomGroup={isInCustomGroup}
            onClose={() => onClose(tab, false, index)}
          />
        </SessionSubmenu>
        {showCloseButton && (
          <Tooltip
            content={`Close ${fullRef}`}
            layer="popover"
            placement="beside"
            besideOf={besideOf}
          >
            <button
              type="button"
              className={rowActionBtnRecipe({ role: "close" })}
              data-sessions-part="close"
              aria-label={`Close ${fullRef}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab, event.detail === 0, index);
              }}
            >
              {CLOSE_ICON}
            </button>
          </Tooltip>
        )}
      </div>
    );
  },
);
SessionLedgerRow.displayName = "SessionLedgerRow";

/* ----------------------------------------------------------- SessionLedger */

export interface SessionLedgerSelection {
  selectedKeys: ReadonlySet<string>;
  onToggleSelect: (key: string, shiftKey: boolean) => void;
}

export interface SessionLedgerActions {
  handleKeyDown: (event: KeyboardEvent<HTMLElement>) => boolean;
}

export interface SessionLedgerProps {
  variant: "band" | "popover";
  activePr: PrTab | null;
  commitTabs?: readonly CommitTab[];
  activeCommit?: CommitTab | null;
  selection?: SessionLedgerSelection;
  showUpdatedAge?: boolean;
  showCloseButton?: boolean;
  besideOf?: RefObject<HTMLElement | null>;
  actionsRef?: RefObject<SessionLedgerActions | null>;
  emptyMessage?: ReactNode;
  listClassName?: string;
  onActivatePr: (tab: PrTab, identity: PrIdentity | undefined) => void;
  onActivateCommit?: (commit: CommitTab) => void;
  onAnnounceMove?: (tab: PrTab, toDisplayIndex: number, total: number) => void;
  onAllRowsClosedFocusFallback?: () => void;
}

/**
 * The single grouped session ledger shared by the Browse dashboard (`SessionList`)
 * and the toolbar session popper (`SessionsMenu`). Owns group headers, rails,
 * inline group rename, PR rows, standalone commit rows, drag-and-drop reorder,
 * and display-space keyboard chord reordering (`⌥⇧↑/↓/←/→`).
 */
export const SessionLedger = ({
  variant,
  activePr,
  commitTabs = [],
  activeCommit = null,
  selection,
  showUpdatedAge = false,
  showCloseButton = false,
  besideOf,
  actionsRef,
  emptyMessage,
  listClassName,
  onActivatePr,
  onActivateCommit,
  onAnnounceMove,
  onAllRowsClosedFocusFallback,
}: SessionLedgerProps): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const pr = useUi((state) => state.pr);
  const identities = useUi((state) => state.identities);
  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);
  const lastSeen = useUi((state) => state.lastSeen);
  const viewerLogin = useStripViewerLogin(tabs, pr ? pr.locator : null);
  const accounts = useAccounts();
  // Of several servers' tabs, the strip's login is only that of some.
  const viewerLoginOf = (tab: PrTab): string | null =>
    accounts !== null && accounts.hosts.length > 1
      ? (accountsOn(accounts, tab.host)?.login ?? null)
      : viewerLogin;
  const youIn = (tab: PrTab): readonly string[] =>
    subjectsFor(accountsOn(accounts, tab.host), tab, viewerLoginOf(tab));
  const tabActing = useUi((state) => state.tabActing);
  const multiIdentity = severalCanAct(accounts);
  const storedIdentities = accounts?.identities;
  // Read-only view of the activity poll the window already runs for every open tab.
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activity = useQuery(activityQueryOpts).data;
  const checksMap = useGroupStatusChecks(tabs);
  const sessionsMap = useGroupStatusSessions(tabs);

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const refocusHeaderKeyRef = useRef<string | null>(null);
  const refocusKeyRef = useRef<string | null>(null);
  const focusIndexAfterCloseRef = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const closeEditGroup = useCallback(() => {
    setEditingGroupId((prev) => {
      if (prev !== null) refocusHeaderKeyRef.current = prev;
      return null;
    });
  }, []);

  const groups = useMemo(
    () => groupTabs(tabs, identities, tabGroups, collapsedStackKeys),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );
  const displayTabs = useMemo(
    () => groups.flatMap((group) => (group.collapsed ? [] : group.tabs)),
    [groups],
  );

  const { hoverDelayMs, onCardOpenChange } = useWarmHoverDelay();

  // Restore focus after drag/keyboard reorder, close, or inline group-editor dismissal
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (refocusHeaderKeyRef.current) {
      const headerKey = refocusHeaderKeyRef.current;
      refocusHeaderKeyRef.current = null;
      const headerEl = list.querySelector<HTMLElement>(
        `[data-group-header-key="${headerKey}"], [data-group-header-id="${headerKey}"], [data-stack-group-key="${headerKey}"]`,
      );
      headerEl?.focus();
      return;
    }
    if (refocusKeyRef.current) {
      const key = refocusKeyRef.current;
      refocusKeyRef.current = null;
      const row = list.querySelector<HTMLElement>(`[data-session-key="${key}"]`);
      row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
      return;
    }
    if (focusIndexAfterCloseRef.current !== null) {
      const index = focusIndexAfterCloseRef.current;
      focusIndexAfterCloseRef.current = null;
      const mains = Array.from(
        list.querySelectorAll<HTMLElement>('[data-sessions-part="row-main"]'),
      );
      if (mains.length === 0) {
        onAllRowsClosedFocusFallback?.();
        return;
      }
      mains[Math.min(index, mains.length - 1)]?.focus();
    }
  }, [tabs, commitTabs, editingGroupId, onAllRowsClosedFocusFallback]);

  const { startDrag, isClickSuppressed } = useListDrag({
    containerRef: listRef,
    groups,
    tabs,
    dropBeforeClass: "drop-before",
    dropAfterClass: "drop-after",
    draggingClass: "dragging",
    onAnnounceMove: (draggedKey, toDisplayIndex, total) => {
      if (!onAnnounceMove) return;
      const moved = tabs.find((t) => t.locator === draggedKey);
      if (moved) onAnnounceMove(moved, toDisplayIndex, total);
    },
    onRestoreFocus: (key, isGroup) => {
      if (isGroup) refocusHeaderKeyRef.current = key;
      else refocusKeyRef.current = key;
    },
  });

  const handleActivate = useCallback(
    (tab: PrTab): void => {
      const key = tab.locator;
      if (isClickSuppressed(key)) return;
      onActivatePr(tab, useUi.getState().identities[key]);
    },
    [isClickSuppressed, onActivatePr],
  );

  const handleClose = useCallback((tab: PrTab, keyboard: boolean, index: number): void => {
    if (keyboard) {
      focusIndexAfterCloseRef.current = index;
    }
    closeTab(tab);
  }, []);

  const handleGroupHeaderKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, groupKey: string, isCollapsed?: boolean): void => {
      if (
        matchesShortcut(event, "sessions.moveUp") ||
        matchesShortcut(event, "sessions.moveDown")
      ) {
        event.preventDefault();
        event.stopPropagation();
        refocusHeaderKeyRef.current = groupKey;
        moveGroup(groupKey, matchesShortcut(event, "sessions.moveDown") ? "down" : "up");
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
        if (customGroup) {
          setTabGroupCollapsed(customGroup.id, !customGroup.collapsed);
        } else {
          setStackGroupCollapsed(groupKey, !isCollapsed);
        }
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        if (isCollapsed) {
          const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
          if (customGroup) {
            setTabGroupCollapsed(customGroup.id, false);
          } else {
            setStackGroupCollapsed(groupKey, false);
          }
        } else {
          const group = groups.find((g) => g.key === groupKey || (g.id && g.id === groupKey));
          const firstTab = group?.tabs[0];
          if (firstTab && listRef.current) {
            const row = listRef.current.querySelector<HTMLElement>(
              `[data-session-key="${firstTab.locator}"]`,
            );
            row?.querySelector<HTMLElement>('[data-sessions-part="row-main"]')?.focus();
          }
        }
        return;
      }
      if (event.key === "ArrowLeft" && !isCollapsed) {
        event.preventDefault();
        event.stopPropagation();
        const customGroup = tabGroups.find((g) => g.id === groupKey || g.name === groupKey);
        if (customGroup) {
          setTabGroupCollapsed(customGroup.id, true);
        } else {
          setStackGroupCollapsed(groupKey, true);
        }
      }
    },
    [groups, tabGroups],
  );

  const handleLedgerKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      document.querySelector('[data-surface="menu"]') !== null
    ) {
      return false;
    }

    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (
      matchesShortcut(event, "sessions.removeFromGroup") ||
      matchesShortcut(event, "sessions.joinGroupAbove")
    ) {
      event.preventDefault();
      event.stopPropagation();
      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (!key) return true;

      if (matchesShortcut(event, "sessions.removeFromGroup")) {
        removeTabFromGroup(key);
        refocusKeyRef.current = key;
        return true;
      }
      const groupIdx = groups.findIndex((g) => g.tabs.some((t) => t.locator === key));
      if (groupIdx > 0) {
        const aboveGroup = groups[groupIdx - 1];
        if (aboveGroup?.kind === "custom" && aboveGroup.id) {
          addTabsToGroup(aboveGroup.id, [key]);
          refocusKeyRef.current = key;
        } else if (aboveGroup) {
          createTabGroup([...aboveGroup.tabs.map((ref) => ref.locator), key], "New group");
          refocusKeyRef.current = key;
        }
      }
      return true;
    }

    if (
      event.key === "ArrowLeft" &&
      !event.altKey &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (key) {
        const group = groups.find((g) => g.tabs.some((t) => t.locator === key));
        if (group && (group.kind === "custom" || group.stack !== undefined)) {
          event.preventDefault();
          event.stopPropagation();
          const headerEl = listRef.current?.querySelector<HTMLElement>(
            `[data-group-header-key="${group.key}"], [data-group-header-id="${group.id ?? group.key}"], [data-stack-group-key="${group.key}"]`,
          );
          headerEl?.focus();
          return true;
        }
      }
      return false;
    }

    if (matchesShortcut(event, "sessions.moveDown") || matchesShortcut(event, "sessions.moveUp")) {
      event.preventDefault();
      event.stopPropagation();
      const delta = matchesShortcut(event, "sessions.moveDown") ? 1 : -1;
      const groupHeaderEl = activeEl?.closest<HTMLElement>(
        "[data-group-header-id], [data-group-header-key], [data-stack-group-key]",
      );
      if (groupHeaderEl) {
        const targetKey =
          groupHeaderEl.dataset.groupHeaderKey ??
          groupHeaderEl.dataset.groupHeaderId ??
          groupHeaderEl.dataset.stackGroupKey;
        if (targetKey) {
          refocusHeaderKeyRef.current = targetKey;
          moveGroup(targetKey, delta === 1 ? "down" : "up");
        }
        return true;
      }

      const rowEl = activeEl?.closest<HTMLElement>("[data-session-key]");
      const key = rowEl?.dataset.sessionKey;
      if (!key) return true;
      const index = displayTabs.findIndex((t) => t.locator === key);
      if (index === -1) return true;
      const movedTab = displayTabs[index];

      const group = groups.find((g) => g.tabs.some((t) => t.locator === key));
      if ((group?.kind === "custom" || group?.stack !== undefined) && group.tabs.length > 1) {
        const neighbour = groups[groups.indexOf(group) + delta];
        if (!neighbour) return true;
        const keys = group.tabs.map((ref) => ref.locator);
        const keySet = new Set(keys);
        const anchor = delta === 1 ? neighbour.tabs[neighbour.tabs.length - 1] : neighbour.tabs[0];
        if (!anchor) return true;
        const anchorAt = displayTabs
          .filter((t) => !keySet.has(t.locator))
          .findIndex((t) => t.locator === anchor.locator);
        if (anchorAt === -1) return true;
        refocusKeyRef.current = key;
        const landed = commitSessionDisplayMove({
          keys,
          at: delta === 1 ? anchorAt + 1 : anchorAt,
          moved: movedTab,
          displayTabs,
          tabs,
        });
        if (landed !== null && movedTab) {
          onAnnounceMove?.(movedTab, landed, displayTabs.length);
        }
        return true;
      }

      const target = index + delta;
      if (target < 0 || target >= displayTabs.length) return true;
      const targetKey = displayTabs[target]!.locator;
      const targetAt = displayTabs
        .filter((t) => t.locator !== key)
        .findIndex((t) => t.locator === targetKey);
      if (targetAt === -1) return true;
      refocusKeyRef.current = key;
      const landed = commitSessionDisplayMove({
        keys: [key],
        at: delta === 1 ? targetAt + 1 : targetAt,
        moved: movedTab,
        displayTabs,
        tabs,
      });
      if (landed !== null && movedTab) {
        onAnnounceMove?.(movedTab, landed, displayTabs.length);
      }
      return true;
    }

    if (
      variant === "band" &&
      (matchesShortcut(event, "sessions.nextRow") || matchesShortcut(event, "sessions.prevRow"))
    ) {
      const list = listRef.current;
      if (!list) return false;
      const focusables = Array.from(
        list.querySelectorAll<HTMLElement>(
          '[data-sessions-part="group-header"], [data-sessions-part="row-main"]',
        ),
      );
      if (focusables.length === 0) return false;
      event.preventDefault();
      event.stopPropagation();
      const currentIdx = activeEl ? focusables.indexOf(activeEl) : -1;
      const base = currentIdx === -1 ? 0 : currentIdx;
      const next = matchesShortcut(event, "sessions.nextRow")
        ? (base + 1) % focusables.length
        : (base - 1 + focusables.length) % focusables.length;
      focusables[next]?.focus();
      return true;
    }

    return false;
  };

  if (actionsRef) {
    actionsRef.current = { handleKeyDown: handleLedgerKeyDown };
  }

  const isEmpty = groups.length === 0 && commitTabs.length === 0;
  const showCheckbox = selection !== undefined;
  const isSelecting = Boolean(selection && selection.selectedKeys.size > 0);

  return (
    <div
      className={cx(ledgerListClass, listClassName)}
      ref={listRef}
      role="list"
      data-session-ledger=""
      {...(isSelecting ? { "data-selecting": "" } : {})}
      onKeyDown={handleLedgerKeyDown}
    >
      {isEmpty && emptyMessage !== undefined && (
        <div role="listitem" className={ledgerEmptyClass}>
          {emptyMessage}
        </div>
      )}
      {groups.map((group) => {
        const inGroup = group.kind === "custom" || Boolean(group.stack);
        const railColor = groupRailColor(group);
        const counts = inGroup
          ? computeGroupStatusCounts(group.tabs, identities, checksMap, sessionsMap, activity)
          : null;
        const groupUnseen = inGroup
          ? group.tabs.reduce(
              (acc, tab) =>
                acc +
                tabActivity(activity?.[tab.locator], lastSeen[tab.locator], youIn(tab)).unseenCount,
              0,
            )
          : 0;

        return (
          <Fragment key={group.key}>
            {group.kind === "custom" && counts && (
              <div
                role="listitem"
                className={cx(
                  groupHeaderClass,
                  draggingStyleClass,
                  dropBeforeStyleClass,
                  dropAfterStyleClass,
                )}
                style={{ "--rail": railColor }}
                tabIndex={0}
                data-sessions-part="group-header"
                data-group-header-id={group.id}
                data-group-header-key={group.key}
                data-drag-item={group.id ?? group.key}
                data-drag-kind="header"
                data-drag-group={group.key}
                data-drag-group-kind="custom"
                {...(group.id ? { "data-drag-group-id": group.id } : {})}
                {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                data-testid={`group-header-${group.id}`}
                onPointerDown={(e) => {
                  if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                  startDrag(e, { draggedKey: group.id ?? group.key, isGroup: true, group });
                }}
                onKeyDown={(e) =>
                  handleGroupHeaderKeyDown(e, group.id ?? group.key, group.collapsed)
                }
              >
                <div className={groupHeaderLeftClass}>
                  <button
                    type="button"
                    className={groupCollapseBtnClass}
                    aria-label={group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (group.id) setTabGroupCollapsed(group.id, !group.collapsed);
                    }}
                  >
                    {group.collapsed ? (
                      <ChevronRight size={14} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} aria-hidden="true" />
                    )}
                  </button>
                  <span className={groupMarkClass} aria-hidden="true">
                    <span className={groupColorDotClass} />
                  </span>
                  <span className={groupTitleClass}>{group.name}</span>
                  <span className={groupMetaClass}>
                    {group.tabs.length === 1 ? "1 session" : `${group.tabs.length} sessions`}
                  </span>
                  {groupUnseen > 0 && <span className={groupNewsClass}>{groupUnseen} new</span>}
                  <GroupStatusPills counts={counts} />
                  <GroupRulePills branch={group.branch} title={group.title} />
                </div>
                <SessionSubmenu
                  triggerClassName={rowActionBtnRecipe({ role: "groupMenu" })}
                  triggerAriaLabel={`Actions for group ${group.name}`}
                  triggerPart="group-menu"
                  triggerChildren={ROW_MENU_ICON}
                >
                  <CustomGroupMenuItems
                    group={group}
                    activePr={pr}
                    onEdit={() => setEditingGroupId(group.id ?? null)}
                    onActivateTab={handleActivate}
                  />
                </SessionSubmenu>
              </div>
            )}

            {editingGroupId !== null && editingGroupId === group.id && (
              <div role="listitem" className={groupEditorItemClass} style={{ "--rail": railColor }}>
                <span className={groupRailClass} aria-hidden="true" />
                <GroupEditor
                  key={group.id}
                  ariaLabel="Edit group"
                  initialName={group.name ?? ""}
                  initialColor={group.color}
                  saveLabel="Save"
                  onCancel={closeEditGroup}
                  onSave={(name, color) => {
                    if (group.id) renameTabGroup(group.id, name, color);
                    closeEditGroup();
                  }}
                />
              </div>
            )}

            {group.stack && counts && (
              <div
                role="listitem"
                className={cx(
                  groupHeaderClass,
                  draggingStyleClass,
                  dropBeforeStyleClass,
                  dropAfterStyleClass,
                )}
                style={{ "--rail": railColor }}
                tabIndex={0}
                data-sessions-part="group-header"
                data-stack-group-key={group.key}
                data-drag-item={group.key}
                data-drag-kind="header"
                data-drag-group={group.key}
                data-drag-group-kind="stack"
                {...(group.collapsed ? { "data-drag-collapsed": "" } : {})}
                data-testid={`stack-group-header-${group.key}`}
                onPointerDown={(e) => {
                  if (e.target instanceof Element && e.target.closest("button, a, input")) return;
                  startDrag(e, { draggedKey: group.key, isGroup: true, group });
                }}
                onKeyDown={(e) => handleGroupHeaderKeyDown(e, group.key, group.collapsed)}
              >
                <div className={groupHeaderLeftClass}>
                  <button
                    type="button"
                    className={groupCollapseBtnClass}
                    aria-label={
                      group.collapsed
                        ? `Expand Stack #${group.stack.number}`
                        : `Collapse Stack #${group.stack.number}`
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      setStackGroupCollapsed(group.key, !group.collapsed);
                    }}
                  >
                    {group.collapsed ? (
                      <ChevronRight size={14} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} aria-hidden="true" />
                    )}
                  </button>
                  <span className={groupMarkClass} aria-hidden="true">
                    <Layers2 size={13} className={groupIconClass} />
                  </span>
                  <span className={groupTitleClass}>Stack #{group.stack.number}</span>
                  <span className={groupMetaClass}>
                    {group.collapsed && group.tabs[0]?.repoPath
                      ? `${group.tabs[0].repoPath} · `
                      : ""}
                    {group.tabs.length} of {group.stack.size} open · lands on{" "}
                    {group.stack.baseRefName}
                  </span>
                  {groupUnseen > 0 && <span className={groupNewsClass}>{groupUnseen} new</span>}
                  <GroupStatusPills counts={counts} />
                  {(() => {
                    const stackSize = sumDiffSizes(
                      group.tabs.map((tab) => identities[tab.locator] ?? {}),
                    );
                    return stackSize ? (
                      <DiffSizeStat {...stackSize} showFiles={variant === "band"} />
                    ) : null;
                  })()}
                </div>
                <SessionSubmenu
                  triggerClassName={rowActionBtnRecipe({ role: "groupMenu" })}
                  triggerAriaLabel={`Actions for Stack #${group.stack.number}`}
                  triggerPart="group-menu"
                  triggerChildren={ROW_MENU_ICON}
                >
                  <StackGroupMenuItems groupKey={group.key} />
                </SessionSubmenu>
              </div>
            )}

            {!group.collapsed &&
              group.tabs.map((tab) => {
                const key = tab.locator;
                const index = displayTabs.indexOf(tab);
                const position = inGroup ? identities[key]?.stack?.position : undefined;
                const actingIdentityKey = multiIdentity
                  ? tabActingIdentityKey(tab, tabActing)
                  : undefined;
                const actingStored =
                  actingIdentityKey == null
                    ? undefined
                    : storedIdentities?.find((i) => i.identityKey === actingIdentityKey);
                const actingLogin = actingStored?.shownLogin ?? null;
                const actingLabel = actingStored?.label ?? null;
                return (
                  <SessionLedgerRow
                    key={key}
                    variant={variant}
                    tab={tab}
                    index={index}
                    active={samePrRef(tab, activePr)}
                    selected={Boolean(selection?.selectedKeys.has(key))}
                    selecting={isSelecting}
                    payload={activity?.[key]}
                    tabChecks={checksMap[key]}
                    mark={lastSeen[key]}
                    viewerLogin={viewerLoginOf(tab)}
                    you={youIn(tab)}
                    actingIdentityKey={actingIdentityKey}
                    actingLogin={actingLogin}
                    actingLabel={actingLabel}
                    identity={identities[key]}
                    position={position}
                    indented={inGroup}
                    railColor={inGroup ? railColor : undefined}
                    tabGroups={tabGroups}
                    isInCustomGroup={group.kind === "custom"}
                    showCheckbox={showCheckbox}
                    showUpdatedAge={showUpdatedAge}
                    showCloseButton={showCloseButton}
                    hoverDelayMs={hoverDelayMs}
                    group={group}
                    besideOf={besideOf}
                    onCardOpenChange={onCardOpenChange}
                    onToggleSelect={selection?.onToggleSelect}
                    onStartDrag={startDrag}
                    onActivate={handleActivate}
                    onClose={handleClose}
                  />
                );
              })}
          </Fragment>
        );
      })}
      {commitTabs.map((c, commitIdx) => {
        const isActive = activeCommit?.tab === c.tab;
        const shortOid = c.oid.slice(0, 7);
        const commitLabel = `${c.repoPath} @ ${shortOid}`;
        return (
          <div
            role="listitem"
            key={c.tab}
            className={cx(rowRecipe({ active: isActive, commit: true }), rowHoverCloseClass)}
            data-commit-row=""
            {...(isActive ? { "data-active": "" } : {})}
            data-commit-tab={c.tab}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                closeCommitSession(c);
              }
            }}
          >
            <button
              type="button"
              className={rowMainClass}
              data-sessions-part="row-main"
              aria-current={isActive ? "true" : undefined}
              aria-label={`Commit ${commitLabel}`}
              onClick={() => onActivateCommit?.(c)}
            >
              <span className={rowDotSlotRecipe({ compactSlot: false })} aria-hidden="true">
                <GitCommit size={13} className={commitRowIconClass} />
              </span>
              <span className={commitRowRefClass}>{commitLabel}</span>
              <span className={commitRowBadgeClass}>commit</span>
            </button>
            <Tooltip
              content={`Close commit ${shortOid}`}
              layer="popover"
              placement="beside"
              besideOf={besideOf}
            >
              <button
                type="button"
                className={rowActionBtnRecipe({ role: "close" })}
                data-sessions-part="close"
                aria-label={`Close commit ${shortOid}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.detail === 0) {
                    focusIndexAfterCloseRef.current = displayTabs.length + commitIdx;
                  }
                  closeCommitSession(c);
                }}
              >
                {CLOSE_ICON}
              </button>
            </Tooltip>
          </div>
        );
      })}
    </div>
  );
};
