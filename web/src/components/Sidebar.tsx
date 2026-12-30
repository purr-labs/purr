import { useEffect, useMemo, type CSSProperties, type ReactNode, type RefObject } from "react";
import { css, cva } from "styled-system/css";

import {
  setFileFilterQuery,
  toggleFileFilterCase,
  toggleFileFilterRegex,
  useUi,
} from "../store.ts";
import { pathFilterError } from "../lib/files.ts";
import type { UsePaneResizeResult } from "../lib/usePaneResize.ts";
import { CommitRail } from "./CommitRail.tsx";
import { FileList, FileToolsRow } from "./FilePane.tsx";
import { SearchIcon } from "./icons.tsx";
import { Tooltip } from "@/ui";
import { matchesShortcut, shortcutText, withShortcut } from "../lib/shortcuts.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";
import { useIsWalking, useWalkView } from "../walk.ts";
import { SidebarSwitch, WalkSidebar } from "./walk/WalkSidebar.tsx";

try {
  localStorage.removeItem("purr.railHeight");
} catch {
  // Ignore blocked/unavailable localStorage
}

const sidebarClass = css({
  width: "[var(--sidebar-width, 260px)]",
  flex: "none",
  display: "flex",
  flexDirection: "column",
  borderRightWidth: "1px",
  borderRightStyle: "solid",
  borderRightColor: "hairline",
  background: "bg.sunken",
  minHeight: "[0]",
  boxSizing: "border-box",
  "html[data-shell='desktop'] &": {
    userSelect: "none",
  },
  "&:focus-within [data-sb-row][data-selected='true']": {
    background: "accent",
    color: "accent.fg",
    "& [data-sb-count], & [data-sb-sub], & [data-sb-lead], & [data-sb-cc], & [data-commit-badge], & [data-file-dir-prefix], & [data-file-old-path], & [data-rename-arrow], & [data-reverted-badge], & [data-commit-approximate-note], & [data-sb-status], & [data-nothing-to-review], & [data-churn-widget], & [data-churn-widget] [data-churn-plus], & [data-churn-widget] [data-churn-minus]":
      {
        color: "[color-mix(in srgb, {colors.accent.fg} 82%, transparent)]",
      },
    "& [data-sb-commit-dot]": {
      background: "current",
      opacity: "[0.9]",
    },
    "& [data-sb-name] > [data-draft-marker]": {
      color: "[color-mix(in srgb, {colors.accent.fg} 92%, transparent)]",
    },
    "&[data-reviewed='true'] [data-file-name], &[data-reverted='true'] [data-file-name]": {
      color: "[color-mix(in srgb, {colors.accent.fg} 82%, transparent)]",
    },
    "& mark[data-filter-match]": {
      background: "pillBg",
      color: "accent.fg",
      textDecoration: "underline",
      textUnderlineOffset: "[2px]",
    },
    "& input[type='checkbox']:checked, & input[type='checkbox']:indeterminate, & input[type='checkbox'][data-indeterminate]":
      {
        background: "accent.fg",
        borderColor: "accent.fg",
      },
    "& input[type='checkbox']:checked::after, & input[type='checkbox']:indeterminate::after, & input[type='checkbox'][data-indeterminate]:not(:checked)::after":
      {
        background: "accent",
      },
  },
});

const splitHandleClass = css({
  flex: "none",
  height: "[6px]",
  cursor: "row-resize",
  background: "transparent",
  "&:hover, &:active": {
    background: "accent",
    opacity: "[0.4]",
  },
});

const footClass = css({
  flex: "none",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  paddingBlock: "3",
  paddingInline: "4",
  display: "flex",
  alignItems: "center",
  gap: "3",
  background: "bg.sunken",
  boxSizing: "border-box",
});

const searchBoxClass = css({
  flex: "[1]",
  minWidth: "[0]",
  height: "controlSm",
  paddingBlock: "0",
  paddingInlineStart: "3.5",
  paddingInlineEnd: "1.5",
  gap: "2",
  borderRadius: "md",
  background: "control.bg",
  display: "flex",
  alignItems: "center",
  boxSizing: "border-box",
  "&:has(input:focus-visible)": {
    outline: "[3px solid color-mix(in srgb, {colors.accent} 40%, transparent)]",
    outlineOffset: "px",
  },
  '&[data-invalid="true"]': {
    outline: "[1.5px solid color-mix(in srgb, {colors.red} 65%, transparent)]",
    outlineOffset: "0",
  },
  '&[data-invalid="true"]:has(input:focus-visible)': {
    outline: "[3px solid color-mix(in srgb, {colors.red} 45%, transparent)]",
    outlineOffset: "px",
  },
  "& > svg": {
    flex: "none",
    width: "[13px]",
    height: "[13px]",
    color: "text.muted",
    pointerEvents: "none",
  },
  "& input[type='search']": {
    flex: "[1]",
    minWidth: "[0]",
    width: "full",
    height: "full",
    font: "[inherit]",
    fontSize: "small",
    paddingBlock: "0",
    paddingInline: "1",
    border: "none",
    background: "transparent",
    color: "text",
    boxSizing: "border-box",
    outline: "[none]",
  },
});

const searchTogglesClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: "px",
});

const searchToggleRecipe = cva({
  base: {
    font: "[inherit]",
    fontSize: "small",
    fontWeight: "medium",
    lineHeight: "[1]",
    height: "[18px]",
    minWidth: "[20px]",
    paddingBlock: "0",
    paddingInline: "2",
    border: "none",
    borderRadius: "sm",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    userSelect: "none",
    "&:hover": {
      color: "text",
      background: "control.hover",
    },
    "&:focus-visible": {
      outline: "[2px solid color-mix(in srgb, {colors.accent} 55%, transparent)]",
      outlineOffset: "0",
    },
  },
  variants: {
    mono: {
      true: {
        fontFamily: "mono",
        letterSpacing: "[-0.02em]",
      },
      false: {},
    },
    active: {
      true: {
        background: "control.raised",
        color: "accent",
        boxShadow: "segActive",
        fontWeight: "semibold",
        "&:hover": {
          background: "control.raised",
          color: "accent",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    mono: false,
    active: false,
  },
});

const filterHelpClass = css({
  flex: "none",
  width: "[20px]",
  height: "[20px]",
  padding: "0",
  font: "[inherit]",
  fontSize: "small",
  fontWeight: "medium",
  lineHeight: "[1]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "full",
  background: "transparent",
  color: "text.muted",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  userSelect: "none",
  "&:hover": {
    color: "text",
    background: "control.hover",
  },
  "&:focus-visible": {
    outline: "[2px solid color-mix(in srgb, {colors.accent} 55%, transparent)]",
    outlineOffset: "px",
  },
});

export interface SidebarProps {
  sidebarRef?: RefObject<HTMLElement | null>;
  style?: CSSProperties;
  splitHandleProps?: UsePaneResizeResult["handleProps"];
}

const filterSyntaxHelp = (): string =>
  `Fuzzy by default: spaces and / split into path segments matched in order (s/c/a matches src/common/Actions.tsx), and a single term matches anywhere in the path. A word with ! in front hides every path that contains it (!test). Toggle .* (${shortcutText("filter.regex")}) for a JavaScript regex (slashes unescaped, e.g. ^web/src/.*\\.tsx$) and Aa (${shortcutText("filter.matchCase")}) to match case.`;

/** The files, or the walkthrough of them when there is one and the reader is in it. */
const SidebarList = (): ReactNode => {
  const walk = useWalkView();
  const isWalking = useIsWalking();
  const isWalk = walk !== null && isWalking;
  return (
    <>
      {walk !== null && <SidebarSwitch mode={isWalk ? "walk" : "files"} />}
      {isWalk ? (
        <WalkSidebar view={walk.view} isCurrent={walk.isCurrent} />
      ) : (
        <>
          <FileToolsRow />
          <FileList />
        </>
      )}
    </>
  );
};

export const Sidebar = ({ sidebarRef, style, splitHandleProps }: SidebarProps): ReactNode => {
  const filter = useUi((state) => state.filter);
  const filterError = useMemo(() => pathFilterError(filter), [filter]);

  useEffect(() => {
    try {
      localStorage.removeItem("purr.railHeight");
    } catch {
      // Ignore blocked/unavailable localStorage
    }
  }, []);

  return (
    <aside data-sidebar="" className={sidebarClass} ref={sidebarRef} style={style}>
      <CommitRail />
      {splitHandleProps && (
        <div
          data-resize-handle="sidebar-split"
          className={splitHandleClass}
          aria-label="Resize the commit list"
          title="Drag to resize (double-click to reset)"
          {...splitHandleProps}
        />
      )}
      <SidebarList />
      <div data-sb-foot="" className={footClass}>
        <span className={searchBoxClass} data-invalid={filterError !== null ? "true" : undefined}>
          <SearchIcon />
          <input
            {...NO_AUTOCORRECT}
            id="file-filter"
            type="search"
            placeholder={filter.regex ? "Filter files (regex)" : "Filter files (s/c/a)"}
            aria-label="Filter files"
            aria-invalid={filterError !== null}
            title={filterError ? `Invalid regex: ${filterError}` : undefined}
            value={filter.query}
            onChange={(event) => setFileFilterQuery(event.target.value)}
            onKeyDown={(event) => {
              if (matchesShortcut(event, "filter.matchCase")) {
                event.preventDefault();
                toggleFileFilterCase();
              } else if (matchesShortcut(event, "filter.regex")) {
                event.preventDefault();
                toggleFileFilterRegex();
              }
            }}
          />
          <span className={searchTogglesClass} role="group" aria-label="Filter options">
            <Tooltip
              content={
                filter.caseSensitive
                  ? `Match case (on) — ${shortcutText("filter.matchCase")}`
                  : withShortcut("Match case", "filter.matchCase")
              }
            >
              <button
                type="button"
                className={searchToggleRecipe({ active: filter.caseSensitive })}
                aria-label="Match case"
                aria-pressed={filter.caseSensitive}
                onMouseDown={(event) => event.preventDefault()}
                onClick={toggleFileFilterCase}
              >
                Aa
              </button>
            </Tooltip>
            <Tooltip
              content={
                filter.regex
                  ? `Use regular expression (on) — ${shortcutText("filter.regex")}`
                  : withShortcut("Use regular expression", "filter.regex")
              }
            >
              <button
                type="button"
                className={searchToggleRecipe({ mono: true, active: filter.regex })}
                aria-label="Use regular expression"
                aria-pressed={filter.regex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={toggleFileFilterRegex}
              >
                .*
              </button>
            </Tooltip>
          </span>
        </span>
        <Tooltip content={filterSyntaxHelp()}>
          <button type="button" className={filterHelpClass} aria-label="Filter syntax help">
            ?
          </button>
        </Tooltip>
      </div>
    </aside>
  );
};
