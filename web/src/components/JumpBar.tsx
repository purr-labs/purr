import { useRef, useState, type ReactNode } from "react";
import { Menu } from "@base-ui/react";
import { Copy } from "lucide-react";
import { Popover } from "../ui/Popover/Popover.tsx";

import {
  closeBlame,
  openInSplit,
  setReviewed,
  switchScope,
  toggleFileHistory,
  toggleFolderView,
  toggleWhitespace,
  toggleWrap,
  openFolderView,
} from "../actions.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { filesInScope } from "../lib/files.ts";
import { folderViewLabel } from "../lib/folderView.ts";
import { reviewedKey, useInflight } from "../lib/inflight.ts";
import { rangeViewOf, scopeChipLabel, sinceScopeOf } from "../lib/scope.ts";
import { useIsTruncated } from "../lib/useIsTruncated.ts";
import { fetchBulkDiff, prefetchFullDiff, useSession } from "../queries.ts";
import {
  effectiveContext,
  openFileComposer,
  setActivePanelPath,
  toggleBlameGutter,
  toast,
  toggleCommentsCollapsed,
  useUi,
} from "../store.ts";
import { HistoryPopoverContent } from "./BlamePanel.tsx";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { CommitIcon, FileIcon, FolderIcon, HistoryIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { cx } from "../lib/cx.ts";
import styles from "./JumpBar.module.css";

const setDiffContext = (lines: number): void => {
  useUi.setState({ context: lines, contextOverride: null });
  const state = useUi.getState();
  if (state.pr) {
    if (state.dir !== null) {
      if (lines < 100000) {
        void fetchBulkDiff(state.pr, state.scope, lines, state.hideWhitespace);
      }
    } else if (state.path && lines < 100000) {
      prefetchFullDiff(state.pr, state.scope, state.path, state.hideWhitespace);
    }
  }
};

export const JumpBar = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const dir = useUi((state) => state.dir);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const commentsCollapsed = useUi((state) => state.commentsMode === "collapsed");
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const blameTarget = useUi((state) => state.blameTarget);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const activeRef = useUi((state) => state.pr);

  const historyButtonRef = useRef<HTMLButtonElement | null>(null);

  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);

  // Keyed by the file, so this checkbox and the file pane's row for the same file
  // go inert together — and the second of two rapid toggles is swallowed rather
  // than racing the first to decide the verdict.
  const marking = useInflight(activeRef && path ? reviewedKey(activeRef, path) : null);

  const [commitRef, commitTruncated] = useIsTruncated();
  const [folderRef, folderTruncated] = useIsTruncated();

  if ((dir === null && !path) || !session) return <div className="jumpbar" />;

  const files = filesInScope(session, scope);
  const file = files.find((entry) => entry.path === path) ?? null;
  const spanLabel = scopeChipLabel(session.commits, scope);
  const rangeChurn = rangeViewOf(session, scope)?.churn ?? null;
  const scopeLabel =
    scope === "head"
      ? "cumulative"
      : (spanLabel ??
        `commit ${session.commits.find((commit) => commit.oid === scope)?.short ?? scope}`);

  // Derived commit segment label
  const commitSegmentLabel = (): string => {
    if (scope === "head") return "All changes";
    if (scope.startsWith("since:")) {
      // The selected scope's own commit: the last review's abbreviation only
      // when that review is what this scope names ("Compare with HEAD" and
      // another reviewer's link are since scopes too).
      const oid = scope.slice("since:".length);
      const last = session.lastReview;
      // Which review an abbreviated link names is the server's answer, on
      // the loaded view; never a prefix match here.
      const names = (reviewed: string): boolean =>
        oid === reviewed || rangeViewOf(session, scope)?.reviewed === reviewed;
      const short =
        last && names(last.reviewedOid)
          ? last.reviewedShort
          : (session.commits.find((commit) => commit.oid === oid)?.short ?? oid.slice(0, 7));
      return `Since my review · ${short}`;
    }
    if (scope.includes("..")) {
      return scope;
    }
    const index = session.commits.findIndex((c) => c.oid === scope);
    if (index !== -1) {
      const commit = session.commits[index]!;
      return `${index + 1} · ${commit.subject}`;
    }
    return scope;
  };

  // Folder label & sibling folders
  const currentFolder =
    dir !== null
      ? folderViewLabel(dir)
      : path
        ? path.includes("/")
          ? path.slice(0, path.lastIndexOf("/"))
          : "/"
        : "/";

  const allFolders = Array.from(
    new Set(
      files
        .map((f) => {
          const slash = f.path.lastIndexOf("/");
          return slash !== -1 ? f.path.slice(0, slash) : "";
        })
        .filter((d) => d !== ""),
    ),
  ).toSorted();

  const fileLabel =
    dir !== null
      ? path
        ? (path.split("/").pop() ?? path)
        : "All files"
      : path
        ? (path.split("/").pop() ?? path)
        : "Select a file";

  const commitLabelText = commitSegmentLabel();
  const folderLabelText = currentFolder;
  const sinceScopeKey = sinceScopeOf(session);

  return (
    <div className={cx("jumpbar", styles["jumpbar"])}>
      <div className={cx("path", styles["jb-path"])}>
        {/* Commit segment, and its separator: they give way as one */}
        <span className={styles["jb-crumb"]}>
          <Menu.Root open={commitMenuOpen} onOpenChange={setCommitMenuOpen}>
            {commitTruncated ? (
              <Tooltip content={commitLabelText}>
                <Menu.Trigger
                  className={cx(
                    "btn btn-quiet jb-seg-btn jb-commit-btn",
                    styles["jb-seg-btn"],
                    styles["jb-commit-btn"],
                  )}
                  aria-label="Commit scope"
                >
                  <CommitIcon />
                  <span
                    ref={commitRef}
                    className={cx("jb-seg-label content-path", styles["jb-seg-label"])}
                  >
                    {commitLabelText}
                  </span>
                  <span className={styles["jb-caret"]} />
                </Menu.Trigger>
              </Tooltip>
            ) : (
              <Menu.Trigger
                className={cx(
                  "btn btn-quiet jb-seg-btn jb-commit-btn",
                  styles["jb-seg-btn"],
                  styles["jb-commit-btn"],
                )}
                aria-label="Commit scope"
              >
                <CommitIcon />
                <span
                  ref={commitRef}
                  className={cx("jb-seg-label content-path", styles["jb-seg-label"])}
                >
                  {commitLabelText}
                </span>
                <span className={styles["jb-caret"]} />
              </Menu.Trigger>
            )}
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start" sideOffset={4}>
                <Menu.Popup className={styles["jb-menu"]} role="menu">
                  <div className={styles["jb-menu-lbl"]}>Scope</div>
                  <Menu.Item
                    className={cx(styles["jb-menu-item"], scope === "head" && styles["checked"])}
                    onClick={() => switchScope("head")}
                  >
                    <span className={styles["jb-menu-check"]}>{scope === "head" ? "✓" : ""}</span>
                    <span>All changes</span>
                    <span className={styles["jb-menu-count"]}>
                      {session.headFiles.filter((f) => f.reviewed).length}/
                      {session.headFiles.length}
                    </span>
                  </Menu.Item>
                  {sinceScopeKey && (
                    <Menu.Item
                      className={cx(
                        styles["jb-menu-item"],
                        scope === sinceScopeKey && styles["checked"],
                      )}
                      onClick={() => switchScope(sinceScopeKey)}
                    >
                      <span className={styles["jb-menu-check"]}>
                        {scope === sinceScopeKey ? "✓" : ""}
                      </span>
                      <span>
                        Since my review{" "}
                        <span className="muted mono">{sinceScopeKey.slice(6, 13)}</span>
                      </span>
                    </Menu.Item>
                  )}
                  {session.commits.length > 0 && (
                    <Menu.Separator className={styles["jb-menu-sep"]} />
                  )}
                  {session.commits.map((c, i) => (
                    <Menu.Item
                      key={c.oid}
                      className={cx(styles["jb-menu-item"], scope === c.oid && styles["checked"])}
                      onClick={() => switchScope(c.oid)}
                    >
                      <span className={styles["jb-menu-check"]}>{scope === c.oid ? "✓" : ""}</span>
                      <span className={styles["jb-menu-subject"]}>
                        {i + 1} · {c.subject}
                      </span>
                      <span className="muted mono" style={{ marginLeft: "auto" }}>
                        {c.short}
                      </span>
                    </Menu.Item>
                  ))}
                  <Menu.Separator className={styles["jb-menu-sep"]} />
                  <div className={styles["jb-menu-hint"]}>
                    ⇧-click commits in the sidebar for a range
                  </div>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <span className={cx("sepc", styles["jb-sepc"])}>›</span>
        </span>

        {/* Folder segment, and its separator */}
        <span className={styles["jb-crumb"]}>
          <Menu.Root open={folderMenuOpen} onOpenChange={setFolderMenuOpen}>
            {folderTruncated ? (
              <Tooltip content={folderLabelText}>
                <Menu.Trigger
                  className={cx(
                    "btn btn-quiet jb-seg-btn jb-folder-btn",
                    styles["jb-seg-btn"],
                    styles["jb-folder-btn"],
                  )}
                  aria-label="Folder"
                >
                  <FolderIcon />
                  <span
                    ref={folderRef}
                    className={cx("jb-seg-label content-path", styles["jb-seg-label"])}
                  >
                    {folderLabelText}
                  </span>
                  <span className={styles["jb-caret"]} />
                </Menu.Trigger>
              </Tooltip>
            ) : (
              <Menu.Trigger
                className={cx(
                  "btn btn-quiet jb-seg-btn jb-folder-btn",
                  styles["jb-seg-btn"],
                  styles["jb-folder-btn"],
                )}
                aria-label="Folder"
              >
                <FolderIcon />
                <span
                  ref={folderRef}
                  className={cx("jb-seg-label content-path", styles["jb-seg-label"])}
                >
                  {folderLabelText}
                </span>
                <span className={styles["jb-caret"]} />
              </Menu.Trigger>
            )}
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start" sideOffset={4}>
                <Menu.Popup className={styles["jb-menu"]} role="menu">
                  <div className={styles["jb-menu-lbl"]}>Folder</div>
                  <Menu.Item className={styles["jb-menu-item"]} onClick={toggleFolderView}>
                    <FolderIcon />
                    <span>
                      {dir !== null ? "Back to single file" : "View this file's folder as document"}
                    </span>
                  </Menu.Item>
                  {allFolders.length > 0 && <Menu.Separator className={styles["jb-menu-sep"]} />}
                  {allFolders.map((fld) => (
                    <Menu.Item
                      key={fld}
                      className={cx(
                        styles["jb-menu-item"],
                        (dir ?? currentFolder) === fld && styles["checked"],
                      )}
                      onClick={() => openFolderView(fld)}
                    >
                      <span className={styles["jb-menu-check"]}>
                        {(dir ?? currentFolder) === fld ? "✓" : ""}
                      </span>
                      <span>{fld}</span>
                    </Menu.Item>
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>

          <span className={cx("sepc", styles["jb-sepc"])}>›</span>
        </span>

        {/* File segment (the last part of the path to give way) */}
        <Menu.Root open={fileMenuOpen} onOpenChange={setFileMenuOpen}>
          <Menu.Trigger
            className={cx(
              "btn btn-quiet jb-seg-btn jb-file-btn",
              styles["jb-seg-btn"],
              styles["jb-file-btn"],
            )}
            aria-label="File"
            title={
              dir === null &&
              file?.status === "renamed" &&
              Boolean(file.oldPath) &&
              file.oldPath !== file.path
                ? `Renamed from ${file.oldPath} to ${file.path}`
                : (path ?? fileLabel)
            }
          >
            <FileIcon />
            <span className={cx("jb-seg-label jb-file-label", styles["jb-seg-label"])}>
              {dir === null &&
              file?.status === "renamed" &&
              Boolean(file.oldPath) &&
              file.oldPath !== file.path ? (
                <>
                  <span className="muted">{file.oldPath.split("/").pop()}</span>
                  <span> → </span>
                  <span>{file.path.split("/").pop()}</span>
                </>
              ) : (
                fileLabel
              )}
            </span>
            <span className={styles["jb-caret"]} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="start" sideOffset={4}>
              <Menu.Popup className={styles["jb-menu"]} role="menu">
                <div className={styles["jb-menu-lbl"]}>Files in scope</div>
                {files.map((entry) => (
                  <Menu.Item
                    key={entry.path}
                    className={cx(styles["jb-menu-item"], entry.path === path && styles["checked"])}
                    onClick={() => setActivePanelPath(entry.path)}
                  >
                    <span className={styles["jb-menu-check"]}>
                      {entry.path === path ? "✓" : ""}
                    </span>
                    <span>{entry.path.split("/").pop()}</span>
                    <span className="muted mono" style={{ marginLeft: "auto", fontSize: "11px" }}>
                      {entry.path}
                    </span>
                  </Menu.Item>
                ))}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
        {path && (
          <Tooltip content="Copy file path">
            <button
              type="button"
              className={cx("btn btn-quiet", styles["jb-copy"])}
              aria-label="Copy file path"
              onClick={() => {
                void copyToClipboard(path).then((copied) =>
                  toast(copied ? "Path copied" : "Could not copy path"),
                );
              }}
            >
              <Copy size={12} aria-hidden="true" />
            </button>
          </Tooltip>
        )}

        <span className={cx("chip", styles["jb-chip"])}>
          <span className={styles["jb-chip-text"]}>{scopeLabel}</span>
        </span>
        {rangeChurn !== null && (
          <ChurnWidget
            additions={rangeChurn.handwritten.additions + rangeChurn.generated.additions}
            deletions={rangeChurn.handwritten.deletions + rangeChurn.generated.deletions}
            breakdown={rangeChurn}
          />
        )}
        {dir === null && file?.status === "renamed" && (
          <span className={cx("chip", styles["jb-chip"])}>
            <span className={styles["jb-chip-text"]}>from {file.oldPath}</span>
          </span>
        )}
      </div>

      <div className={cx("jb-spacer", "sp", styles["jb-spacer"])} />

      <div className={cx("content-actions", styles["jb-actions"])}>
        {(() => {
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
                  className={`btn btn-icon-btn btn-toggle${historyOpen ? " on" : ""}`}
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
                    >
                      <Popover.Popup className="blame-popover" role="dialog" aria-label="History">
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
          content={
            dir !== null
              ? "Back to one file at a time (f)"
              : "View this file's folder as one document (f)"
          }
        >
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={dir !== null}
            aria-label="Folder view"
            onClick={toggleFolderView}
          >
            Folder<span className={styles["jb-long"]}>{" view"}</span>
          </button>
        </Tooltip>
        <Tooltip content={path ? "Toggle commit heatmap gutter (b)" : "Open a file first"}>
          <button
            type="button"
            className={`btn btn-icon-btn btn-toggle${blameGutterOpen ? " on" : ""}`}
            aria-pressed={blameGutterOpen}
            aria-label="Blame gutter"
            disabled={!path}
            onClick={toggleBlameGutter}
          >
            <CommitIcon />
          </button>
        </Tooltip>
        {path && (
          <Tooltip content="Open this file in a new split panel (ctrl/⌘-click a file for the same)">
            <button
              type="button"
              className="btn"
              aria-label="Split panel"
              onClick={() => openInSplit(path)}
            >
              Split<span className={styles["jb-long"]}>{" panel"}</span>
            </button>
          </Tooltip>
        )}
        {path && dir === null && (
          <Tooltip content="Add a comment on the whole file">
            <button
              type="button"
              className="btn"
              aria-label="Add file comment"
              onClick={() => openFileComposer(path)}
            >
              💬<span className={styles["jb-long"]}>{" File comment"}</span>
            </button>
          </Tooltip>
        )}
        {/* The display toggles and the reviewed checkbox: inline on a wide
            bar; in the ⋯ menu below on a narrow one (see the CSS), where the
            file name needs the room. Both always render: the switch is a
            container query, never a render on resize. */}
        <div className={styles["jb-secondary"]}>
          <span className={cx("rule jb-rule", styles["jb-rule"])} />
          <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
            <button
              type="button"
              className={`btn btn-toggle${wrap ? " on" : ""}`}
              aria-pressed={wrap}
              onClick={toggleWrap}
            >
              Wrap
            </button>
          </Tooltip>
          <Tooltip content="Hide whitespace-only changes (w)">
            <button
              type="button"
              className={`btn btn-toggle${hideWhitespace ? " on" : ""}`}
              aria-pressed={hideWhitespace}
              onClick={toggleWhitespace}
            >
              Whitespace
            </button>
          </Tooltip>
          <Tooltip
            content={
              commentsCollapsed
                ? "Expand the unresolved comment threads; resolved ones stay folded (h)"
                : "Collapse every comment thread to one line (h)"
            }
          >
            <button
              type="button"
              className="btn"
              aria-label={commentsCollapsed ? "Expand unresolved" : "Collapse comments"}
              onClick={toggleCommentsCollapsed}
            >
              {commentsCollapsed ? "Expand" : "Collapse"}
              <span className={styles["jb-long"]}>
                {commentsCollapsed ? " unresolved" : " comments"}
              </span>
            </button>
          </Tooltip>
          <Tooltip content="Cycle diff context (x)">
            <span className="seg mini jb-context-seg" role="group" aria-label="Diff context">
              <button
                type="button"
                className={context === 3 ? "on" : ""}
                aria-pressed={context === 3}
                aria-label="3 lines"
                onClick={() => setDiffContext(3)}
              >
                3<span className={styles["jb-long"]}>{" lines"}</span>
              </button>
              <button
                type="button"
                className={context === 12 ? "on" : ""}
                aria-pressed={context === 12}
                onClick={() => setDiffContext(12)}
              >
                12
              </button>
              <button
                type="button"
                className={context >= 100000 ? "on" : ""}
                aria-pressed={context >= 100000}
                onClick={() => setDiffContext(100000)}
                onMouseEnter={() => {
                  if (dir === null) {
                    prefetchFullDiff(activeRef, scope, path, hideWhitespace);
                  }
                }}
              >
                Full
              </button>
            </span>
          </Tooltip>
          {path && dir === null && (
            <label className="reviewed-toggle toggle-hide jb-reviewed-toggle">
              <input
                type="checkbox"
                checked={file?.reviewed ?? false}
                disabled={marking}
                onChange={(event) =>
                  void setReviewed(path, event.target.checked, { advance: true })
                }
              />
              Reviewed
            </label>
          )}
        </div>
        <span className={styles["jb-more"]}>
          <Menu.Root>
            <Menu.Trigger className="btn btn-icon-btn" aria-label="More actions">
              ⋯
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="end" sideOffset={4}>
                <Menu.Popup className={styles["jb-menu"]}>
                  <Menu.CheckboxItem
                    className={styles["jb-menu-item"]}
                    checked={wrap}
                    onCheckedChange={toggleWrap}
                  >
                    <span className={styles["jb-menu-check"]}>{wrap ? "✓" : ""}</span>
                    Wrap long lines
                  </Menu.CheckboxItem>
                  <Menu.CheckboxItem
                    className={styles["jb-menu-item"]}
                    checked={hideWhitespace}
                    onCheckedChange={toggleWhitespace}
                  >
                    <span className={styles["jb-menu-check"]}>{hideWhitespace ? "✓" : ""}</span>
                    Hide whitespace
                  </Menu.CheckboxItem>
                  <Menu.Item className={styles["jb-menu-item"]} onClick={toggleCommentsCollapsed}>
                    <span className={styles["jb-menu-check"]} />
                    {commentsCollapsed ? "Expand unresolved" : "Collapse comments"}
                  </Menu.Item>
                  <div className={styles["jb-menu-sep"]} />
                  <div className={styles["jb-menu-lbl"]}>Context</div>
                  <Menu.RadioGroup
                    value={context >= 100000 ? 100000 : context}
                    onValueChange={(value: number) => setDiffContext(value)}
                  >
                    {[
                      [3, "3 lines"],
                      [12, "12 lines"],
                      [100000, "Full file"],
                    ].map(([value, label]) => (
                      <Menu.RadioItem key={value} className={styles["jb-menu-item"]} value={value}>
                        <span className={styles["jb-menu-check"]}>
                          {(context >= 100000 ? 100000 : context) === value ? "✓" : ""}
                        </span>
                        {label}
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                  {path && dir === null && (
                    <>
                      <div className={styles["jb-menu-sep"]} />
                      <Menu.CheckboxItem
                        className={styles["jb-menu-item"]}
                        checked={file?.reviewed ?? false}
                        disabled={marking}
                        onCheckedChange={(checked) =>
                          void setReviewed(path, checked, { advance: true })
                        }
                      >
                        <span className={styles["jb-menu-check"]}>{file?.reviewed ? "✓" : ""}</span>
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
  );
};
