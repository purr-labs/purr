import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, ExternalLink, Link2, MoreHorizontal, Quote, Trash2 } from "lucide-react";
import type { ReviewThreadPayload, SessionPayload } from "@purr/api-types";
import { cx, sva } from "styled-system/css";

import { jumpToChangesSince, jumpToOriginalCommit, jumpToThread } from "../actions.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import {
  deleteCommentKey,
  editCommentKey,
  replyKey,
  resolveKey,
  useInflight,
} from "../lib/inflight.ts";
import { lastTouchingCommit } from "../lib/threadPlacement.ts";
import {
  canCompareSinceOriginalCommit,
  hasOriginalCommitInPr,
  isLocalThread,
  threadAnchorLine,
} from "../lib/threads.ts";
import { saveDraft, toast, useUi } from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Menu } from "../ui/Menu/Menu.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { ActingAs } from "./ActingAs.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { openInBrowser } from "../lib/openInBrowser.ts";
import { isEditableField } from "../lib/editableField.ts";

export const commentControlsRecipe = sva({
  slots: ["controls", "menuLayer", "menu", "threadActions"],
  base: {
    controls: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: "2",
      flex: "[1 0 auto]",
      flexWrap: "nowrap",
    },
    menuLayer: {
      zIndex: "popoverLayer",
    },
    menu: {
      minWidth: "[168px]",
      fontSize: "caption",
    },
    threadActions: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-start",
      gap: "2",
      flexWrap: "wrap",
    },
  },
});

const commentControlsClasses = commentControlsRecipe();

/**
 * Copies a comment's canonical GitHub URL (including synced pending review
 * comments) via `copyToClipboard` (with `execCommand` fallback) and toasts.
 */
export const copyCommentLink = (url: string): void => {
  void copyToClipboard(url).then((copied) => {
    toast(copied ? "Link copied" : "Could not copy link");
  });
};

/**
 * Copies a comment's raw markdown body to the clipboard and toasts.
 */
export const copyCommentMarkdown = (body: string): void => {
  void copyToClipboard(body).then((copied) => {
    toast(copied ? "Comment copied" : "Could not copy comment");
  });
};

/**
 * Formats `body` as a `>` markdown blockquote and appends it into a mounted
 * reply `textarea`, updating its persisted draft and placing the caret below.
 */
export const insertMarkdownQuote = (
  textarea: HTMLTextAreaElement | null,
  draftKey: string,
  body: string,
): void => {
  // A composer locked while it posts keeps the text it sent.
  if (!textarea || !isEditableField(textarea)) return;
  const quoted = body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const formatted = `${quoted}\n\n`;
  const current = textarea.value;
  const prefix =
    current.trim().length === 0
      ? ""
      : current.endsWith("\n\n")
        ? current
        : current.endsWith("\n")
          ? `${current}\n`
          : `${current}\n\n`;
  const next = `${prefix}${formatted}`;
  textarea.value = next;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  saveDraft(draftKey, next);
  textarea.focus();
  textarea.setSelectionRange(next.length, next.length);
};

export interface CommentControlsProps {
  /** Node id (or synthetic id for PR description) — keys `editCommentKey`/`deleteCommentKey`. */
  id: string;
  /** Raw markdown body for "Copy markdown" and "Quote reply". */
  body: string;
  /** Canonical GitHub URL (including synced pending comments); null when unsynced/unavailable. */
  url: string | null;
  /** Hides Edit and the overflow menu while the inline editor is open. */
  editing?: boolean;
  viewerCanUpdate?: boolean;
  editAriaLabel?: string;
  onEdit?: () => void;
  viewerCanDelete?: boolean;
  onDelete?: () => void | Promise<void>;
  /** Optional shortcut hint displayed beside "Copy link" (e.g. `"y"` in the Inbox). */
  copyLinkShortcut?: string;
  /** Quotes `body` into the enclosing thread or conversation reply composer. */
  onQuoteReply?: () => void;
  className?: string;
}

const ICON_LINK = <Link2 size={13} aria-hidden="true" />;
const ICON_COPY = <Copy size={13} aria-hidden="true" />;
const ICON_QUOTE = <Quote size={13} aria-hidden="true" />;
const ICON_EXTERNAL = <ExternalLink size={13} aria-hidden="true" />;
const ICON_DELETE = <Trash2 size={13} aria-hidden="true" />;
const ICON_MORE = <MoreHorizontal size={14} aria-hidden="true" />;

/**
 * Canonical top-right comment action cluster shared across Diff threads, Inbox,
 * Submit Review drawer, Conversation comments, Submitted review bodies, and PR
 * description:
 * - 1-click `Edit` when `viewerCanUpdate`
 * - `⋯` overflow menu for `Copy link`, `Copy markdown`, `Quote reply`,
 *   `Open on GitHub`, and `Delete` (which arms the inline two-step confirm).
 */
export const CommentControls = ({
  id,
  body,
  url,
  editing = false,
  viewerCanUpdate = false,
  editAriaLabel,
  onEdit,
  viewerCanDelete = false,
  onDelete,
  copyLinkShortcut,
  onQuoteReply,
  className,
}: CommentControlsProps): ReactNode => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const suppressReturnFocusRef = useRef(false);
  const saving = useInflight(editCommentKey(id));
  const deleting = useInflight(deleteCommentKey(id));

  useEffect(() => {
    if (!menuOpen) return undefined;
    return pushDismissible(() => setMenuOpen(false));
  }, [menuOpen]);

  useEffect(() => {
    if (!confirmingDelete) return undefined;
    return pushDismissible(() => setConfirmingDelete(false));
  }, [confirmingDelete]);

  const canEdit = Boolean(viewerCanUpdate && onEdit);
  const canDelete = Boolean(viewerCanDelete && onDelete);
  const hasBody = body.trim().length > 0;
  const hasUrl = Boolean(url);
  const hasNonDeleteItems = hasUrl || hasBody;
  const hasMenuItems = hasNonDeleteItems || canDelete;

  if (canDelete && (confirmingDelete || deleting)) {
    return (
      <span className={cx(commentControlsClasses.controls, className)}>
        {confirmingDelete && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setConfirmingDelete(false)}
            disabled={deleting}
          >
            Cancel
          </Button>
        )}
        <Button
          variant="danger"
          size="sm"
          disabled={deleting}
          aria-busy={deleting || undefined}
          onClick={() => {
            void Promise.resolve(onDelete!()).finally(() => setConfirmingDelete(false));
          }}
        >
          <ButtonProgress busy={deleting} idleLabel="Delete" busyLabel="Deleting…" />
        </Button>
      </span>
    );
  }

  if (editing || (!canEdit && !hasMenuItems)) {
    return null;
  }

  return (
    <span className={cx(commentControlsClasses.controls, className)}>
      {canEdit && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={editAriaLabel}
          disabled={saving}
          aria-busy={saving || undefined}
          onClick={onEdit}
        >
          <ButtonProgress busy={saving} idleLabel="Edit" busyLabel="Saving…" />
        </Button>
      )}
      {hasMenuItems && (
        <Menu.Root
          open={menuOpen}
          modal={false}
          onOpenChange={(nextOpen) => {
            if (nextOpen) suppressReturnFocusRef.current = false;
            setMenuOpen(nextOpen);
          }}
        >
          <Tooltip content="Comment actions">
            <Menu.Trigger
              render={<Button variant="ghost" size="sm" icon />}
              aria-label="Comment actions"
            >
              {ICON_MORE}
            </Menu.Trigger>
          </Tooltip>
          <Menu.Portal>
            <Menu.Positioner
              side="bottom"
              align="end"
              sideOffset={4}
              className={commentControlsClasses.menuLayer}
            >
              <Menu.Popup
                role="menu"
                aria-label="Comment actions"
                className={commentControlsClasses.menu}
                finalFocus={() => !suppressReturnFocusRef.current}
              >
                {url && (
                  <Menu.Item
                    icon={ICON_LINK}
                    label="Copy link"
                    shortcut={copyLinkShortcut}
                    onClick={() => copyCommentLink(url)}
                  />
                )}
                {hasBody && (
                  <Menu.Item
                    icon={ICON_COPY}
                    label="Copy markdown"
                    onClick={() => copyCommentMarkdown(body)}
                  />
                )}
                {hasBody && onQuoteReply && (
                  <Menu.Item
                    icon={ICON_QUOTE}
                    label="Quote reply"
                    onClick={() => {
                      suppressReturnFocusRef.current = true;
                      onQuoteReply();
                    }}
                  />
                )}
                {url && (
                  <Menu.Item
                    icon={ICON_EXTERNAL}
                    label="Open on GitHub"
                    onClick={() => openInBrowser(url)}
                  />
                )}
                {canDelete && hasNonDeleteItems && <Menu.Separator />}
                {canDelete && (
                  <Menu.Item
                    icon={ICON_DELETE}
                    label="Delete"
                    tone="danger"
                    onClick={() => {
                      suppressReturnFocusRef.current = true;
                      setConfirmingDelete(true);
                    }}
                  />
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      )}
    </span>
  );
};

export interface ThreadActionsProps {
  thread: ReviewThreadPayload;
  session: SessionPayload | undefined;
  onOpenReply: () => void;
  onDone: () => void;
  onResolve: () => void;
  onUnresolve: () => void;
  resolveTooltip?: string;
  /** Shows `Changes since <sha>` and `View commit <sha>` when the thread is outdated on a known commit. */
  showOutdatedNavigation?: boolean;
  /** Shows Inbox's `Jump to diff` button when outdated-commit navigation doesn't apply. */
  showJumpToDiff?: boolean;
}

/**
 * Canonical thread-level action bar shared by Diff `ThreadCard` and Inbox `ThreadDetail`:
 * `Reply`, `Done` ("Reply 'Done' and resolve"), `Resolve` / `Unresolve`, plus
 * outdated-commit navigation (`Changes since`, `View commit`) and Inbox's `Jump to diff`.
 */
export const ThreadActions = ({
  thread,
  session,
  onOpenReply,
  onDone,
  onResolve,
  onUnresolve,
  resolveTooltip,
  showOutdatedNavigation = true,
  showJumpToDiff = false,
}: ThreadActionsProps): ReactNode => {
  const pr = useUi((state) => state.pr);
  const local = isLocalThread(thread);
  const sendingReply = useInflight(replyKey(thread.id));
  const resolving = useInflight(resolveKey(thread.id));
  // Resolve is optimistic (the flag flips before the request lands), so while
  // in flight the button on screen is the opposite direction's.
  const resolvingLabel = thread.isResolved ? "Resolving…" : "Unresolving…";

  const commitShort =
    session?.commits.find((c) => c.oid === thread.originalCommit)?.short ??
    thread.originalCommit?.slice(0, 7);
  const touchingCommit = lastTouchingCommit(session, thread.originalCommit, thread.path);
  const viewCommitShort = touchingCommit?.short ?? commitShort;
  const canCompareSince = canCompareSinceOriginalCommit(thread, session);
  const canViewCommit = hasOriginalCommitInPr(thread, session);

  const resolveBtn = (
    <Button
      variant="ghost"
      size="sm"
      disabled={resolving}
      aria-busy={resolving || undefined}
      onClick={onResolve}
    >
      <ButtonProgress busy={resolving} idleLabel="Resolve" busyLabel={resolvingLabel} />
    </Button>
  );

  return (
    <div data-thread-actions="" className={commentControlsClasses.threadActions}>
      {!local && (
        <Button
          variant="ghost"
          size="sm"
          disabled={sendingReply}
          aria-busy={sendingReply || undefined}
          onClick={onOpenReply}
        >
          <ButtonProgress busy={sendingReply} idleLabel="Reply" busyLabel="Replying…" />
        </Button>
      )}
      {!local && !thread.isResolved && thread.viewerCanResolve && (
        <>
          <Tooltip content={'Reply "Done" and resolve'}>
            <Button
              variant="ghost"
              size="sm"
              disabled={sendingReply}
              aria-busy={sendingReply || undefined}
              onClick={onDone}
            >
              <ButtonProgress busy={sendingReply} idleLabel="Done" busyLabel="Sending…" />
            </Button>
          </Tooltip>
          {resolveTooltip ? <Tooltip content={resolveTooltip}>{resolveBtn}</Tooltip> : resolveBtn}
        </>
      )}
      {!local && thread.isResolved && thread.viewerCanUnresolve && (
        <Button
          variant="ghost"
          size="sm"
          disabled={resolving}
          aria-busy={resolving || undefined}
          onClick={onUnresolve}
        >
          <ButtonProgress busy={resolving} idleLabel="Unresolve" busyLabel={resolvingLabel} />
        </Button>
      )}
      {showOutdatedNavigation && canCompareSince ? (
        <>
          <Tooltip
            content={
              canViewCommit
                ? `Show changes since ${commitShort} to HEAD — ⌘-click splits`
                : `Show changes since ${commitShort} (rewritten) to HEAD — ⌘-click splits`
            }
          >
            <Button
              variant="ghost"
              size="sm"
              onClick={(event) =>
                jumpToChangesSince(thread, { split: event.metaKey || event.ctrlKey })
              }
            >
              Changes since {commitShort}
            </Button>
          </Tooltip>
          {canViewCommit && (
            <Tooltip
              content={
                touchingCommit && touchingCommit.oid !== thread.originalCommit
                  ? `View the file as of commit ${touchingCommit.short} (last modified before ${commitShort}) — ⌘-click splits`
                  : `View the file as of commit ${commitShort} — ⌘-click splits`
              }
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={(event) =>
                  jumpToOriginalCommit(thread, { split: event.metaKey || event.ctrlKey })
                }
              >
                View commit {viewCommitShort}
              </Button>
            </Tooltip>
          )}
        </>
      ) : (
        showJumpToDiff &&
        (threadAnchorLine(thread) !== null ||
          thread.subjectType === "FILE" ||
          thread.isOutdated) && (
          <Tooltip
            content={
              thread.subjectType === "FILE"
                ? `${withShortcut("Open this file in the diff", "inbox.open")} — ⌘-click splits`
                : thread.isOutdated
                  ? `${withShortcut("Open this file in the diff", "inbox.open")} — the thread is listed under “not in this view”`
                  : `${withShortcut("Open this line in the diff", "inbox.open")} — ⌘-click splits`
            }
          >
            <Button
              variant="ghost"
              size="sm"
              onClick={(event) => jumpToThread(thread, { split: event.metaKey || event.ctrlKey })}
            >
              Jump to diff
            </Button>
          </Tooltip>
        )
      )}
      {!local && <ActingAs pr={pr} />}
    </div>
  );
};
