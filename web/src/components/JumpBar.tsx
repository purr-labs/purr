import { useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, ChevronRight, Columns2, Ellipsis, MessageSquare } from "lucide-react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { css, cva, sva } from "styled-system/css";
import { Menu, Popover, Spacer, Text } from "@/ui";
import { CopyFileMenu } from "./CopyFileMenu.tsx";

import {
  closeBlame,
  openInSplit,
  setReviewed,
  toggleFileHistory,
  toggleFolderView,
  toggleWhitespace,
  toggleWrap,
  openFolderView,
} from "../actions.ts";
import { directoryOf } from "../lib/files.ts";
import { folderViewLabel } from "../lib/folderView.ts";
import { isGoneKey, shownPath } from "../lib/gonePath.ts";
import { useListedFiles } from "../lib/listedFiles.ts";
import { countsForReview } from "../lib/reviewProgress.ts";
import { useIsTruncated } from "../lib/useIsTruncated.ts";
import { cachedSession, fetchBulkDiff, prefetchFullDiff, useSession } from "../queries.ts";
import {
  effectiveContext,
  openFileComposer,
  setActivePanelPath,
  toggleDiffBlameGutter,
  toggleCommentsCollapsed,
  toggleShowRemoved,
  useUi,
} from "../store.ts";
import { readerChose } from "../navTransaction.ts";
import { blamePopoverClass, HistoryPopoverContent } from "./BlamePanel.tsx";
import { ChangedSymbolsMenu } from "./ChangedSymbolsMenu.tsx";
import { CommitIcon, FileIcon, FolderIcon, HistoryIcon } from "./icons.tsx";
import { NothingToReview } from "./NothingToReview.tsx";
import { RebaseCarryOverBanner } from "./RebaseCarryOverBanner.tsx";
import { SinceMarker } from "./SinceMarker.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { withShortcut } from "../lib/shortcuts.ts";

// Built once: the menus render one per row.
const CHECK_MARK = <Check size={12} aria-hidden="true" />;
const CRUMB_SEPARATOR = <ChevronRight size={12} aria-hidden="true" />;
const renameArrowClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});
const RENAME_ARROW = <ArrowRight size={12} className={renameArrowClass} aria-hidden="true" />;

const jumpbarClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingBlock: "0",
  paddingInline: "4.5",
  height: "controlMd",
  minHeight: "controlMd",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "caption",
  background: "bg",
  position: "relative",
  minWidth: "[0]",
  boxSizing: "border-box",
  flex: "none",
  containerType: "inline-size",
  containerName: "[jumpbar]",
});

const jbPathClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  overflowX: "clip",
  paddingBlock: "0",
  paddingInline: "2",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- takes back inline clip-margin padding so focused ring stays visible
  marginBlock: "0",
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInline: "[calc(-1 * {spacing.2})]",
});

const jbCrumbClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flexShrink: "[1000000000000]",
  minWidth: "[58px]",
  overflow: "clip",
  overflowClipMargin: "[4px]",
  "@container jumpbar (max-width: 760px)": {
    display: "none",
  },
});

const jbSegBtnRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    paddingBlock: "0",
    paddingInline: "2",
    borderRadius: "sm",
    height: "[20px]",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    border: "none",
    background: "transparent",
    color: "text",
    fontFamily: "[inherit]",
    fontSize: "caption",
    cursor: "pointer",
    "&:hover, &[data-state='open']": {
      background: "control.bg",
    },
  },
  variants: {
    kind: {
      folder: {
        maxWidth: "[280px]",
        flexShrink: "[1]",
        minWidth: "[0]",
        "& > *": {
          // oxlint-disable-next-line @pandacss/no-margin-properties -- preserves .jb-crumb .jb-seg-btn > * spacing
          marginInline: "1",
        },
      },
      file: {
        flex: "[0 1 auto]",
        minWidth: "[24px]",
        maxWidth: "none",
        fontWeight: "semibold",
      },
    },
  },
});

const jbSegLabelRecipe = cva({
  base: {
    minWidth: "[0]",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  variants: {
    kind: {
      folder: {
        fontFamily: "mono",
        fontSize: "caption",
        flex: "[1 1 auto]",
      },
      file: {},
    },
  },
});

const jbCaretClass = css({
  display: "inline-block",
  width: "[0]",
  height: "[0]",
  borderLeftWidth: "[3px]",
  borderLeftStyle: "solid",
  borderLeftColor: "transparent",
  borderRightWidth: "[3px]",
  borderRightStyle: "solid",
  borderRightColor: "transparent",
  borderTopWidth: "[4px]",
  borderTopStyle: "solid",
  borderTopColor: "text.muted",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- optical caret spacing
  marginInlineStart: "1",
  flex: "none",
});

const jbSepcClass = css({
  color: "text.muted",
  userSelect: "none",
  fontSize: "caption",
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

const jbChipClass = css({
  flexShrink: "[1000000000000000000]",
  minWidth: "[0]",
  padding: "0",
  display: "inline-block",
  lineHeight: "[18px]",
  height: "[18px]",
  background: "control.bg",
  border: "none",
  borderRadius: "full",
  fontSize: "small",
  color: "text.muted",
  boxSizing: "border-box",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const jbChipTextClass = css({
  paddingBlock: "0",
  paddingInline: "3.5",
});

const jbActionsClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  flexWrap: "wrap",
  gap: "4",
  flex: "none",
});

const jbActionBtnRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    height: "[20px]",
    fontFamily: "[inherit]",
    fontSize: "small",
    paddingBlock: "0",
    paddingInline: "3.5",
    borderRadius: "sm",
    border: "none",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    whiteSpace: "nowrap",
    "&:hover:not(:disabled)": {
      background: "control.bg",
      color: "text",
    },
    "&[aria-pressed='true'], &[aria-pressed='true']:hover": {
      background: "control.bg",
      color: "text",
      fontWeight: "medium",
    },
    "&:disabled": {
      opacity: "[0.55]",
      cursor: "default",
    },
  },
  variants: {
    icon: {
      true: {
        flex: "none",
        minWidth: "iconXs",
        paddingInline: "2",
      },
      false: {},
    },
  },
  defaultVariants: {
    icon: false,
  },
});

const jbLongClass = css({
  "@container jumpbar (max-width: 1200px)": {
    display: "none",
  },
});

const jbSecondaryClass = css({
  display: "flex",
  alignItems: "center",
  gap: "4",
  "@container jumpbar (max-width: 960px)": {
    display: "none",
  },
});

const jbMoreClass = css({
  display: "none",
  "@container jumpbar (max-width: 960px)": {
    display: "inline-flex",
  },
});

const jbRuleClass = css({
  width: "[1px]",
  height: "[16px]",
  background: "hairline",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- vertical divider spacing in JumpBar
  marginBlock: "0",
  // oxlint-disable-next-line @pandacss/no-margin-properties
  marginInline: "2",
  flex: "none",
});

const jbContextSegRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      background: "control.bg",
      borderRadius: "md",
      padding: "px",
      // oxlint-disable-next-line @pandacss/no-margin-properties -- 6px leading offset matches .jb-context-seg
      marginInlineStart: "3",
      gap: "px",
      height: "[20px]",
      border: "none",
      boxSizing: "border-box",
    },
    item: {
      background: "transparent",
      border: "none",
      fontFamily: "[inherit]",
      fontSize: "small",
      paddingBlock: "0",
      paddingInline: "3",
      height: "[18px]",
      borderRadius: "sm",
      color: "text.quiet",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      "&:hover": {
        color: "text",
      },
      "&[aria-pressed='true'], &[aria-pressed='true']:hover": {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const jbContextSegClasses = jbContextSegRecipe();

const jbReviewedToggleClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  cursor: "pointer",
  whiteSpace: "nowrap",
  userSelect: "none",
  "& input": {
    cursor: "pointer",
  },
});

const jbMenuPopupClass = css({
  borderRadius: "md",
  padding: "2",
  minWidth: "[220px]",
  maxHeight: "[360px]",
  overflowY: "auto",
  zIndex: "hovercard",
  fontSize: "caption",
  color: "text",
  outline: "[none]",
});

const jbMenuCheckedClass = css({
  fontWeight: "medium",
});

const jbMenuCheckClass = css({
  width: "[14px]",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "small",
  color: "accent",
  flex: "none",
});

const jbMenuIndicatorAccentClass = css({
  "& [data-menu-part='indicator']": {
    color: "accent",
  },
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

const jbMutedClass = css({
  color: "text.muted",
});

const setDiffContext = (lines: number, client: QueryClient): void => {
  useUi.setState({ context: lines, contextOverride: null });
  const state = useUi.getState();
  if (state.pr) {
    const session = cachedSession(client, state.pr);
    const snapshotId = session?.snapshotId ?? "unbound";
    if (state.dir !== null) {
      if (lines < 100000) {
        void fetchBulkDiff(state.pr, snapshotId, state.scope, lines, state.hideWhitespace);
      }
    } else if (state.path && lines < 100000) {
      prefetchFullDiff(state.pr, snapshotId, state.scope, state.path, state.hideWhitespace);
    }
  }
};

export const JumpBar = (): ReactNode => {
  const queryClient = useQueryClient();
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const dir = useUi((state) => state.dir);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const showRemoved = useUi((state) => state.showRemoved);
  const commentsCollapsed = useUi((state) => state.commentsMode === "collapsed");
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const blameTarget = useUi((state) => state.blameTarget);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const activeRef = useUi((state) => state.pr);

  const historyButtonRef = useRef<HTMLButtonElement | null>(null);
  const fileTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);

  const [folderRef, folderTruncated] = useIsTruncated();

  const files = useListedFiles(session, scope);

  if ((dir === null && !path) || !session) {
    return (
      <>
        <RebaseCarryOverBanner />
        <div className={jumpbarClass} />
      </>
    );
  }

  const file = files.find((entry) => entry.path === path) ?? null;

  const name = path && shownPath(path);
  // Listed only while it has lines to review and they show: its path is no file of the PR.
  const isGone = path !== null && isGoneKey(path);
  const hasReview = path !== null && dir === null && (file !== null || !isGone);

  // Folder label & sibling folders
  const currentFolder =
    dir !== null
      ? folderViewLabel(dir)
      : name
        ? name.includes("/")
          ? name.slice(0, name.lastIndexOf("/"))
          : "/"
        : "/";

  const allFolders = Array.from(
    new Set(files.map((f) => directoryOf(f.path)).filter((d) => d !== "")),
  ).toSorted();

  const fileLabel =
    dir !== null
      ? name
        ? (name.split("/").pop() ?? name)
        : "All files"
      : name
        ? (name.split("/").pop() ?? name)
        : "Select a file";

  const folderLabelText = currentFolder;

  return (
    <>
      <RebaseCarryOverBanner />
      <div className={jumpbarClass}>
        <div className={jbPathClass}>
          {/* Folder segment, and its separator */}
          <span className={jbCrumbClass}>
            <Menu.Root open={folderMenuOpen} onOpenChange={setFolderMenuOpen}>
              {folderTruncated ? (
                <Tooltip content={folderLabelText}>
                  <Menu.Trigger className={jbSegBtnRecipe({ kind: "folder" })} aria-label="Folder">
                    <FolderIcon />
                    <span
                      ref={folderRef}
                      data-folder-label=""
                      className={jbSegLabelRecipe({ kind: "folder" })}
                    >
                      {folderLabelText}
                    </span>
                    <span className={jbCaretClass} />
                  </Menu.Trigger>
                </Tooltip>
              ) : (
                <Menu.Trigger className={jbSegBtnRecipe({ kind: "folder" })} aria-label="Folder">
                  <FolderIcon />
                  <span
                    ref={folderRef}
                    data-folder-label=""
                    className={jbSegLabelRecipe({ kind: "folder" })}
                  >
                    {folderLabelText}
                  </span>
                  <span className={jbCaretClass} />
                </Menu.Trigger>
              )}
              <Menu.Portal>
                <Menu.Positioner
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  className={popoverLayerClass}
                >
                  <Menu.Popup className={jbMenuPopupClass} role="menu">
                    <Menu.Group>
                      <Menu.GroupLabel>Folder</Menu.GroupLabel>
                      <Menu.Item icon={<FolderIcon />} onClick={toggleFolderView}>
                        {dir !== null
                          ? "Back to single file"
                          : "View this file's folder as document"}
                      </Menu.Item>
                    </Menu.Group>
                    {allFolders.length > 0 && <Menu.Separator />}
                    {allFolders.map((fld) => (
                      <Menu.Item
                        key={fld}
                        className={(dir ?? currentFolder) === fld ? jbMenuCheckedClass : undefined}
                        onClick={() => openFolderView(fld)}
                      >
                        <span className={jbMenuCheckClass}>
                          {(dir ?? currentFolder) === fld ? CHECK_MARK : null}
                        </span>
                        <span>{fld}</span>
                      </Menu.Item>
                    ))}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>

            <span className={jbSepcClass} aria-hidden="true">
              {CRUMB_SEPARATOR}
            </span>
          </span>

          {/* File segment (the last part of the path to give way) */}
          <Menu.Root open={fileMenuOpen} onOpenChange={setFileMenuOpen}>
            <Menu.Trigger
              ref={fileTriggerRef}
              className={jbSegBtnRecipe({ kind: "file" })}
              aria-label="File"
              title={
                dir === null &&
                file?.status === "renamed" &&
                Boolean(file.oldPath) &&
                file.oldPath !== file.path
                  ? `Renamed from ${file.oldPath} to ${file.path}`
                  : (name ?? fileLabel)
              }
            >
              <FileIcon />
              <span className={jbSegLabelRecipe({ kind: "file" })}>
                {dir === null &&
                file?.status === "renamed" &&
                Boolean(file.oldPath) &&
                file.oldPath !== file.path ? (
                  <>
                    <span className={jbMutedClass}>{file.oldPath.split("/").pop()}</span>
                    <span> {RENAME_ARROW} </span>
                    <span>{file.path.split("/").pop()}</span>
                  </>
                ) : (
                  fileLabel
                )}
              </span>
              <span className={jbCaretClass} />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner
                side="bottom"
                align="start"
                sideOffset={4}
                className={popoverLayerClass}
              >
                <Menu.Popup className={jbMenuPopupClass} role="menu">
                  <Menu.Group>
                    <Menu.GroupLabel>Files in scope</Menu.GroupLabel>
                    {files.map((entry) => (
                      <Menu.Item
                        key={entry.path}
                        className={entry.path === path ? jbMenuCheckedClass : undefined}
                        onClick={() => {
                          readerChose();
                          setActivePanelPath(entry.path);
                        }}
                      >
                        <span className={jbMenuCheckClass}>
                          {entry.path === path ? CHECK_MARK : null}
                        </span>
                        <span>{shownPath(entry.path).split("/").pop()}</span>
                        <Spacer />
                        <Text size="small" tone="muted" mono>
                          {shownPath(entry.path)}
                        </Text>
                      </Menu.Item>
                    ))}
                  </Menu.Group>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          {path && <CopyFileMenu file={file} path={path} />}
          {path && (
            <ChangedSymbolsMenu path={path} file={file} fallbackAnchorRef={fileTriggerRef} />
          )}
          {dir === null && file?.status === "renamed" && (
            <span className={jbChipClass}>
              <span className={jbChipTextClass}>from {file.oldPath}</span>
            </span>
          )}
        </div>

        <Spacer />

        <div className={jbActionsClass}>
          {(() => {
            if (isGone) return null;
            const historyOpen =
              blamePanelOpen && blameTarget?.line === null && blameTarget?.path === path;
            return (
              <>
                <Tooltip
                  content={
                    path
                      ? "This file's history (or click a line's B gutter icon for its blame)"
                      : "Open a file first"
                  }
                >
                  <button
                    ref={historyButtonRef}
                    type="button"
                    className={jbActionBtnRecipe({ icon: true })}
                    aria-pressed={historyOpen}
                    aria-label="History"
                    disabled={!path}
                    onClick={() => {
                      if (path) toggleFileHistory(path);
                    }}
                  >
                    <HistoryIcon />
                  </button>
                </Tooltip>
                {path && historyOpen && (
                  <Popover.Root
                    open={historyOpen}
                    onOpenChange={(next) => {
                      if (!next) closeBlame();
                    }}
                  >
                    <Popover.Portal>
                      <Popover.Positioner
                        anchor={historyButtonRef}
                        side="bottom"
                        align="end"
                        sideOffset={6}
                        className={popoverLayerClass}
                      >
                        <Popover.Popup
                          className={blamePopoverClass}
                          data-blame-popover=""
                          role="dialog"
                          aria-label="History"
                          initialFocus={false}
                        >
                          <HistoryPopoverContent path={path} onClose={closeBlame} />
                        </Popover.Popup>
                      </Popover.Positioner>
                    </Popover.Portal>
                  </Popover.Root>
                )}
              </>
            );
          })()}
          <Tooltip
            content={withShortcut(
              dir !== null
                ? "Back to one file at a time"
                : "View this file's folder as one document",
              "pr.toggleFolderView",
            )}
          >
            <button
              type="button"
              className={jbActionBtnRecipe()}
              aria-pressed={dir !== null}
              aria-label="Folder view"
              onClick={toggleFolderView}
            >
              Folder<span className={jbLongClass}>{" view"}</span>
            </button>
          </Tooltip>
          <Tooltip
            content={
              path
                ? withShortcut("Toggle commit heatmap gutter", "pr.toggleBlameGutter")
                : "Open a file first"
            }
          >
            <button
              type="button"
              className={jbActionBtnRecipe({ icon: true })}
              aria-pressed={blameGutterOpen}
              aria-label="Blame gutter"
              disabled={!path}
              onClick={toggleDiffBlameGutter}
            >
              <CommitIcon />
            </button>
          </Tooltip>
          {path && (
            <Tooltip content="Open this file in a new split panel (ctrl/⌘-click a file for the same)">
              <button
                type="button"
                className={jbActionBtnRecipe()}
                aria-label="Split panel"
                onClick={() => openInSplit(path)}
              >
                <Columns2 size={14} aria-hidden="true" />
                <span className={jbLongClass}>Split panel</span>
              </button>
            </Tooltip>
          )}
          {path && dir === null && !isGone && (
            <Tooltip content="Add a comment on the whole file">
              <button
                type="button"
                className={jbActionBtnRecipe()}
                aria-label="Add file comment"
                onClick={() => openFileComposer(path)}
              >
                <MessageSquare size={14} aria-hidden="true" />
                <span className={jbLongClass}>File comment</span>
              </button>
            </Tooltip>
          )}
          {/* The display toggles and the reviewed checkbox: inline on a wide
            bar; in the ⋯ menu below on a narrow one (see the CSS), where the
            file name needs the room. Both always render: the switch is a
            container query, never a render on resize. */}
          <div className={jbSecondaryClass}>
            <span className={jbRuleClass} />
            <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
              <button
                type="button"
                className={jbActionBtnRecipe()}
                aria-pressed={wrap}
                onClick={toggleWrap}
              >
                Wrap
              </button>
            </Tooltip>
            <Tooltip content="Hide whitespace-only changes">
              <button
                type="button"
                className={jbActionBtnRecipe()}
                aria-pressed={hideWhitespace}
                onClick={toggleWhitespace}
              >
                Whitespace
              </button>
            </Tooltip>
            {scope === "head" && (
              <Tooltip content="Show lines you reviewed that were removed later">
                <button
                  type="button"
                  className={jbActionBtnRecipe()}
                  aria-pressed={showRemoved}
                  onClick={toggleShowRemoved}
                >
                  Removed
                </button>
              </Tooltip>
            )}
            <Tooltip
              content={withShortcut(
                commentsCollapsed
                  ? "Expand the unresolved comment threads; resolved ones stay folded"
                  : "Collapse every comment thread to one line",
                "pr.toggleCommentsCollapsed",
              )}
            >
              <button
                type="button"
                className={jbActionBtnRecipe()}
                aria-label={commentsCollapsed ? "Expand unresolved" : "Collapse comments"}
                onClick={toggleCommentsCollapsed}
              >
                {commentsCollapsed ? "Expand" : "Collapse"}
                <span className={jbLongClass}>
                  {commentsCollapsed ? " unresolved" : " comments"}
                </span>
              </button>
            </Tooltip>
            <Tooltip content={withShortcut("Cycle diff context", "pr.cycleContext")}>
              <span className={jbContextSegClasses.root} role="group" aria-label="Diff context">
                <button
                  type="button"
                  className={jbContextSegClasses.item}
                  aria-pressed={context === 3}
                  aria-label="3 lines"
                  onClick={() => setDiffContext(3, queryClient)}
                >
                  3<span className={jbLongClass}>{" lines"}</span>
                </button>
                <button
                  type="button"
                  className={jbContextSegClasses.item}
                  aria-pressed={context === 12}
                  onClick={() => setDiffContext(12, queryClient)}
                >
                  12
                </button>
                <button
                  type="button"
                  className={jbContextSegClasses.item}
                  aria-pressed={context >= 100000}
                  onClick={() => setDiffContext(100000, queryClient)}
                  onMouseEnter={() => {
                    if (dir === null) {
                      prefetchFullDiff(
                        activeRef,
                        session?.snapshotId ?? "unbound",
                        scope,
                        path,
                        hideWhitespace,
                      );
                    }
                  }}
                >
                  Full
                </button>
              </span>
            </Tooltip>
            {hasReview && (
              <>
                <SinceMarker path={path} outstanding={file?.coverage?.outstanding ?? 0} />
                {file && !countsForReview(file) ? (
                  <NothingToReview />
                ) : (
                  <Tooltip content={withShortcut("Toggle reviewed", "pr.toggleReviewed")}>
                    <label className={jbReviewedToggleClass}>
                      <input
                        type="checkbox"
                        checked={file?.reviewed ?? false}
                        onChange={(event) =>
                          void setReviewed(path, event.target.checked, { advance: true })
                        }
                      />
                      Reviewed
                    </label>
                  </Tooltip>
                )}
              </>
            )}
          </div>
          <span className={jbMoreClass}>
            <Menu.Root>
              <Menu.Trigger className={jbActionBtnRecipe({ icon: true })} aria-label="More actions">
                <Ellipsis size={16} aria-hidden="true" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner
                  side="bottom"
                  align="end"
                  sideOffset={4}
                  className={popoverLayerClass}
                >
                  <Menu.Popup className={jbMenuPopupClass}>
                    <Menu.CheckboxItem
                      className={jbMenuIndicatorAccentClass}
                      checked={wrap}
                      onCheckedChange={toggleWrap}
                    >
                      Wrap long lines
                    </Menu.CheckboxItem>
                    <Menu.CheckboxItem
                      className={jbMenuIndicatorAccentClass}
                      checked={hideWhitespace}
                      onCheckedChange={toggleWhitespace}
                    >
                      Hide whitespace
                    </Menu.CheckboxItem>
                    {scope === "head" && (
                      <Menu.CheckboxItem
                        className={jbMenuIndicatorAccentClass}
                        checked={showRemoved}
                        onCheckedChange={toggleShowRemoved}
                      >
                        Show removed lines
                      </Menu.CheckboxItem>
                    )}
                    <Menu.Item onClick={toggleCommentsCollapsed}>
                      <span className={jbMenuCheckClass} />
                      {commentsCollapsed ? "Expand unresolved" : "Collapse comments"}
                    </Menu.Item>
                    <Menu.Separator />
                    <Menu.Group>
                      <Menu.GroupLabel>Context</Menu.GroupLabel>
                      <Menu.RadioGroup
                        value={context >= 100000 ? 100000 : context}
                        onValueChange={(value: number) => setDiffContext(value, queryClient)}
                      >
                        {[
                          [3, "3 lines"],
                          [12, "12 lines"],
                          [100000, "Full file"],
                        ].map(([value, label]) => (
                          <Menu.RadioItem
                            key={value}
                            className={jbMenuIndicatorAccentClass}
                            value={value}
                          >
                            {label}
                          </Menu.RadioItem>
                        ))}
                      </Menu.RadioGroup>
                    </Menu.Group>
                    {hasReview && (!file || countsForReview(file)) && (
                      <>
                        <Menu.Separator />
                        <Menu.CheckboxItem
                          className={jbMenuIndicatorAccentClass}
                          checked={file?.reviewed ?? false}
                          onCheckedChange={(checked) =>
                            void setReviewed(path, checked, { advance: true })
                          }
                        >
                          Reviewed
                        </Menu.CheckboxItem>
                      </>
                    )}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </span>
        </div>
      </div>
    </>
  );
};
