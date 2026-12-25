// The review bar (⌘↵): the pending review's state — count of unsubmitted
// comments, its overall body, and submission as Approve / Comment / Request
// changes — plus discarding the whole pending review.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { Copy, PenLine, Trash2 } from "lucide-react";
import type { SubmitEvent } from "@purr/api-types";

import { css, cva, cx, sva } from "styled-system/css";
import { button } from "styled-system/recipes";
import {
  adoptOutbox,
  deleteComment,
  discardDraft,
  discardOutbox,
  discardReview,
  jumpToDraft,
  jumpToPendingComment,
  setReviewBody,
  submitReview,
  updateComment,
} from "../actions.ts";
import {
  draftUpkeep,
  flushActiveDrafts,
  parseDraftKey,
  resolveDrafts,
  reviewBodyDraftKey,
  shownReviewBody,
  type ResolvedDraft,
} from "../lib/drafts.ts";
import {
  discardKey,
  editCommentKey,
  isInflight,
  replyKey,
  reviewBodyKey,
  reviewBodyUploadKey,
  runQueued,
  submitKey,
  useInflight,
} from "../lib/inflight.ts";
import { commentSnippet, pendingComments, type PendingComment } from "../lib/threads.ts";
import { eventBlockedReason } from "../lib/selfReview.ts";
import { useReview, useSession } from "../queries.ts";
import { useCapability, useProviderName } from "../queries/session.ts";
import { useActingIdentityKey } from "../queries/acting.ts";
import { useActingLogin } from "../queries/auth.ts";
import {
  clearDrafts,
  recordDraftOwner,
  saveDraft,
  saveDraftFor,
  selectDescribedPr,
  toast,
  useUi,
} from "../store.ts";
import { Button, IconButton } from "../ui/Button/Button.tsx";
import { Chip, Pill } from "../ui/Chip/Chip.tsx";
import { Sheet } from "../ui/Sheet/Sheet.tsx";
import { Text } from "../ui/Text/Text.tsx";
import { CommentControls, copyCommentMarkdown } from "./CommentControls.tsx";
import { CommentEditor, useEditing } from "./DiffPane.tsx";
import { DraftSurfaceEditor } from "./DraftSurfaceEditor.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { PR_LOADING_LABEL } from "../lib/prRef.ts";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { attachmentRejection, filesFromTransfer } from "../lib/attachments.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

export const reviewBarRecipe = sva({
  slots: [
    "sheet",
    "drawerHead",
    "drawerTitle",
    "drawerTitleText",
    "drawerActions",
    "drawerSubmitRow",
    "drawerDiscardRow",
    "pendingList",
    "pendingHead",
    "pendingLoc",
    "pendingSnippet",
    "pendingActions",
    "reviewError",
    "localChipWrap",
    "heldOutbox",
    "heldOutboxItem",
    "heldOutboxText",
    "heldOutboxActions",
    "unsentDrafts",
    "unsentDraftsHead",
    "unsentDraftsList",
    "unsentDraftItem",
    "unsentDraftJump",
    "unsentDraftLoc",
    "unsentDraftSnippet",
    "unsentDraftActions",
  ],
  base: {
    sheet: {
      padding: "5",
      gap: "4",
      "& textarea": {
        width: "full",
        minHeight: "[80px]",
        font: "[inherit]",
        borderRadius: "control",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "border",
        background: "bg",
        color: "text",
        padding: "4",
        resize: "vertical",
      },
      "& [data-md-editor-preview]": {
        minHeight: "[80px]",
      },
    },
    drawerHead: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
    },
    drawerTitle: {
      display: "inline-flex",
      alignItems: "center",
      gap: "3",
      minWidth: "[0]",
    },
    drawerTitleText: {
      minWidth: "[0]",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    drawerActions: {
      paddingTop: "1",
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    drawerSubmitRow: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: "4",
      flexWrap: "wrap",
    },
    drawerDiscardRow: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-start",
    },
    pendingList: {
      padding: "0",
      display: "flex",
      flexDirection: "column",
      gap: "2",
      maxHeight: "[320px]",
      overflowY: "auto",
      overflowX: "hidden",
    },
    pendingHead: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "2",
      width: "full",
      minWidth: "[0]",
    },
    pendingLoc: {
      minWidth: "[0]",
      overflowWrap: "anywhere",
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
    },
    pendingSnippet: {
      fontSize: "caption",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      maxWidth: "full",
    },
    pendingActions: {
      flex: "none",
      alignSelf: "flex-start",
    },
    reviewError: {
      display: "flex",
      alignItems: "center",
      gap: "4.5",
      paddingBlock: "4",
      paddingInline: "4.5",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "red",
      borderRadius: "control",
      color: "red",
      fontSize: "caption",
    },
    localChipWrap: {
      display: "inline-flex",
      verticalAlign: "middle",
      paddingInlineStart: "2",
    },
    heldOutbox: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    heldOutboxItem: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
      padding: "4",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "control",
      background: "bg.sunken",
      fontSize: "small",
    },
    heldOutboxText: {
      color: "text",
    },
    heldOutboxActions: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      flexWrap: "wrap",
      gap: "2",
    },
    unsentDrafts: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    unsentDraftsHead: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "2",
      fontSize: "small",
      fontWeight: "medium",
      color: "yellow",
    },
    unsentDraftsList: {
      padding: "0",
      display: "flex",
      flexDirection: "column",
      gap: "2",
      maxHeight: "[360px]",
      overflowY: "auto",
      overflowX: "hidden",
    },
    unsentDraftItem: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      borderWidth: "1px",
      borderStyle: "dashed",
      borderColor: "[color-mix(in srgb, {colors.yellow} 65%, {colors.border})]",
      borderRadius: "control",
      background: "[color-mix(in srgb, {colors.yellow} 5%, {colors.bg})]",
      paddingBlock: "1",
      paddingInline: "2",
    },
    unsentDraftJump: {
      flex: "[1 1 auto]",
      minWidth: "[0]",
      display: "flex",
      flexDirection: "column",
      alignItems: "flex-start",
      gap: "1",
      borderWidth: "0",
      borderRadius: "sm",
      background: "transparent",
      color: "inherit",
      font: "[inherit]",
      paddingBlock: "2",
      paddingInline: "3",
      textAlign: "left",
      // A posted comment's refused edit renders as a span: nothing to jump to.
      "&:is(button)": {
        cursor: "pointer",
      },
      "&:is(button):hover": {
        background: "control.bg",
      },
    },
    unsentDraftLoc: {
      minWidth: "[0]",
      overflowWrap: "anywhere",
      display: "inline-flex",
      alignItems: "center",
      gap: "2",
      fontFamily: "mono",
      fontSize: "small",
      color: "yellow",
    },
    unsentDraftSnippet: {
      fontSize: "caption",
      color: "text",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      maxWidth: "full",
    },
    unsentDraftActions: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      flexWrap: "wrap",
      gap: "2",
      flex: "none",
    },
  },
});

const pendingItemRecipe = cva({
  base: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "1",
    width: "full",
    textAlign: "left",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "control",
    paddingBlock: "3",
    paddingInline: "4",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    "&:hover": {
      background: "bg.sunken",
    },
    "& textarea": {
      width: "full",
    },
  },
  variants: {
    state: {
      default: {},
      editing: {
        alignItems: "stretch",
        cursor: "default",
        "&:hover": {
          background: "transparent",
        },
      },
      unanchored: {
        cursor: "default",
        opacity: "[0.7]",
        "&:hover": {
          background: "transparent",
        },
      },
    },
  },
  defaultVariants: {
    state: "default",
  },
});

const unsentDraftDiscardClass = css({
  "&:hover:not(:disabled)": {
    color: "red",
  },
});

const reviewBarClasses = reviewBarRecipe();

const EVENTS: Array<{ value: SubmitEvent; label: string }> = [
  { value: "APPROVE", label: "Approve" },
  { value: "COMMENT", label: "Comment" },
  { value: "REQUEST_CHANGES", label: "Request changes" },
];

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const close = (): void => useUi.setState({ drawerOpen: false });

/** Marks an offline-outbox comment awaiting sync in the pending list. */
const LocalChip = (): ReactNode => (
  <span className={reviewBarClasses.localChipWrap}>
    <Tooltip content="Saved locally — will sync when back online">
      <Chip tone="warning" data-local-chip="">
        <CloudOffIcon /> pending sync
      </Chip>
    </Tooltip>
  </span>
);

const UnsentDraftRow = ({
  draft,
  copyRef,
  onEditingChange,
}: {
  draft: ResolvedDraft;
  /** Its Copy button, for the row the drawer was opened on. */
  copyRef: RefObject<HTMLButtonElement | null> | undefined;
  onEditingChange: (id: string, editing: boolean) => void;
}): ReactNode => {
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    onEditingChange(draft.key, editing);
    return () => onEditingChange(draft.key, false);
  }, [draft.key, editing, onEditingChange]);
  if (editing) {
    return (
      <li>
        <DraftSurfaceEditor resolved={draft} onClose={() => setEditing(false)} />
      </li>
    );
  }
  const label = (
    <>
      <span className={reviewBarClasses.unsentDraftLoc}>
        <PenLine size={11} aria-hidden="true" />
        {draft.locationLabel}
      </span>
      <span className={reviewBarClasses.unsentDraftSnippet}>{draft.snippet}</span>
    </>
  );
  // An edit refused while its comment was being posted is made on the comment itself: it opens
  // there while the comment is queued, and once posted only Copy and Discard are left.
  const refusedEdit = draft.entry.kind === "posting-edit";
  return (
    <li className={reviewBarClasses.unsentDraftItem}>
      {draft.posted ? (
        <span className={reviewBarClasses.unsentDraftJump}>{label}</span>
      ) : (
        <button
          type="button"
          className={reviewBarClasses.unsentDraftJump}
          onClick={() => jumpToDraft(draft)}
        >
          {label}
        </button>
      )}
      <span className={reviewBarClasses.unsentDraftActions}>
        {!refusedEdit && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Edit draft on ${draft.locationLabel}`}
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )}
        <Tooltip content="Copy markdown">
          <IconButton
            ref={copyRef}
            variant="ghost"
            icon={<Copy size={13} aria-hidden="true" />}
            aria-label={`Copy draft on ${draft.locationLabel}`}
            onClick={() => copyCommentMarkdown(draft.entry.text)}
          />
        </Tooltip>
        <Tooltip content="Discard draft">
          <button
            type="button"
            data-variant="ghost"
            className={cx(button({ variant: "ghost", icon: true }), unsentDraftDiscardClass)}
            aria-label={`Discard draft on ${draft.locationLabel}`}
            onClick={() => discardDraft(draft.key)}
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
    </li>
  );
};

/**
 * One pending-comment row: path:line (or the anchor-less fallback) plus a
 * snippet, click-to-jump like before, now with Edit/Delete reusing the same
 * `CommentEditor`/`DeleteButton` the diff view's `ThreadComment` uses — same
 * origin-PR-keyed `updateComment`/`deleteComment` actions, so a local
 * (offline-outbox) comment's id routes through unchanged.
 *
 * Edit/Delete sit alongside the jump target rather than inside it (no
 * button nests inside another), but the row itself still carries the jump
 * `onClick` for a full-width click target — so both stop propagation, or a
 * click on either would also fire the jump underneath it.
 *
 * Save is single-flight through the shared registry (`lib/inflight.ts`) rather
 * than a component-local `busyRef`: `updateComment` itself refuses to issue a
 * second PATCH for the same comment id — which a synchronous local ref could
 * only enforce for THIS row's own button, not for the same comment's editor in
 * the diff view, or a keyboard path, or a re-mounted row. `CommentEditor`'s
 * `busy` prop still disables both editor buttons and relabels Save "Saving…",
 * now driven by the registry's own pending state.
 */
const PendingCommentRow = ({
  comment,
  writable,
  onEditingChange,
}: {
  comment: PendingComment;
  /** False while the tab is still opening: nothing here edits or deletes until it is described. */
  writable: boolean;
  onEditingChange: (id: string, editing: boolean) => void;
}): ReactNode => {
  const [editing, setEditing] = useEditing(comment.id);
  const showEditor = editing && comment.viewerCanUpdate && writable;
  const saving = useInflight(editCommentKey(comment.id));
  const { line } = comment;
  useEffect(() => {
    onEditingChange(comment.id, showEditor);
    return () => onEditingChange(comment.id, false);
  }, [comment.id, showEditor, onEditingChange]);
  const jump = (): void => {
    if (line !== null) jumpToPendingComment(comment.path, comment.side, line);
  };
  const save = async (body: string): Promise<boolean> => {
    if (!body || body === comment.body) {
      setEditing(false);
      return true;
    }
    // The editor stays open (showing "Saving…") until the PATCH settles; a
    // duplicate click rides the same promise. Only success closes it — a
    // failed PATCH keeps the revised body in place, same as `ThreadComment`'s
    // own editor for this exact comment (they share `editCommentKey`):
    // `updateComment` used to be void and this closed unconditionally,
    // discarding the user's edit the moment the request failed.
    const saved = await updateComment(comment.id, body);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <li>
      <div
        data-pending-item=""
        className={pendingItemRecipe({
          state: showEditor ? "editing" : line === null ? "unanchored" : "default",
        })}
        role={line === null || showEditor ? undefined : "button"}
        tabIndex={line === null || showEditor ? undefined : 0}
        onClick={line === null || showEditor ? undefined : jump}
        onKeyDown={
          line === null || showEditor
            ? undefined
            : (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  jump();
                }
              }
        }
      >
        <div className={reviewBarClasses.pendingHead}>
          <span className={reviewBarClasses.pendingLoc}>
            {line === null ? `${comment.path} (no line anchor)` : `${comment.path}:${line}`}
            {comment.local && <LocalChip />}
          </span>
          {!showEditor && (
            <span
              className={reviewBarClasses.pendingActions}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <CommentControls
                id={comment.id}
                body={comment.body}
                url={comment.url}
                editing={showEditor}
                viewerCanUpdate={comment.viewerCanUpdate && writable}
                onEdit={() => setEditing(true)}
                viewerCanDelete={comment.viewerCanDelete && writable}
                onDelete={() => deleteComment(comment.id)}
              />
            </span>
          )}
        </div>
        {showEditor ? (
          <CommentEditor
            commentId={comment.id}
            initial={comment.body}
            busy={saving}
            onCancel={() => setEditing(false)}
            onSave={save}
          />
        ) : (
          <span data-pending-snippet="" className={reviewBarClasses.pendingSnippet}>
            {commentSnippet(comment.body)}
          </span>
        )}
      </div>
    </li>
  );
};

/**
 * The review bar submits a pending review: absent where the PR's provider has none. Each PR has
 * its own: its editors hold their text themselves, and draft keys repeat between PRs.
 */
export const ReviewBar = (): ReactNode => {
  const locator = useUi((state) => state.pr?.locator);
  return useCapability("batchedReview") ? <ReviewSheet key={locator} /> : null;
};

const ReviewSheet = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const target = useUi((state) => state.drawerTarget);
  const targetDraft = target === "review-body" ? null : (target?.draft ?? null);
  const targetCopyRef = useRef<HTMLButtonElement | null>(null);
  const pr = useUi((state) => state.pr);
  // What this drawer writes to. While the tab is still opening every field and action that
  // writes to the PR is read-only or disabled, so no edit made meanwhile can be lost.
  const describedPr = useUi(selectDescribedPr);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const query = useReview();
  const providerName = useProviderName();
  const review = query.data;
  const session = useSession().data;
  const actingLogin = useActingLogin(pr);

  useLayoutEffect(() => {
    if (open) flushActiveDrafts();
  }, [open]);

  useEffect(() => {
    // The next opening starts at the top again.
    if (!open) useUi.setState({ drawerTarget: null });
  }, [open]);

  // The review shown is read under the acting answer's revision, so it is the
  // acting identity's view: drafts are judged against it as that identity only.
  const actingIdentityKey = useActingIdentityKey(pr);
  useEffect(() => {
    const { orphaned, unowned } = draftUpkeep(drafts, draftMeta, review, actingIdentityKey);
    if (actingIdentityKey !== null) recordDraftOwner(unowned, actingIdentityKey);
    const orphans = orphaned.filter((key) => {
      const parsed = parseDraftKey(key);
      if (parsed?.kind === "reply") return !isInflight(replyKey(parsed.threadId));
      if (parsed?.kind === "edit") return !isInflight(editCommentKey(parsed.commentId));
      return false;
    });
    if (orphans.length > 0) clearDrafts(orphans);
  }, [drafts, draftMeta, review, actingIdentityKey]);
  /** WHICH event's submission is in flight — local state, since the registry's
   * per-PR submit key can't say which of the three buttons started it. Whether
   * one is in flight at all comes from the registry (below), which is what also
   * makes a duplicate impossible. */
  const [submitting, setSubmitting] = useState<SubmitEvent | null>(null);
  const [editingIds, setEditingIds] = useState<ReadonlySet<string>>(() => new Set());
  const handleEditingChange = useCallback((id: string, isEditing: boolean): void => {
    setEditingIds((prev) => {
      if (prev.has(id) === isEditing) return prev;
      const next = new Set(prev);
      if (isEditing) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const submitBusy = useInflight(pr ? submitKey(pr) : null);
  const discarding = useInflight(pr ? discardKey(pr) : null);
  const savingBody = useInflight(pr ? reviewBodyKey(pr) : null);
  const mention = useMentionAutocomplete();

  /** The text the box was last given or last saved: what it holds then is no new text. */
  const handedOver = useRef<string | null>(null);
  // The attachments uploading from this sheet's box, and whether that box has closed since. The
  // registry holds them for every sheet of the PR: going to another PR and back mounts a new one.
  const uploads = useRef({
    out: 0,
    owner: actingIdentityKey,
    boxClosed: false,
    release: () => {},
  });
  /** The box a file was last put in. Its uploads settle there, also when another has opened. */
  const uploadBox = useRef<HTMLTextAreaElement | null>(null);
  const uploadOut = useInflight(pr ? reviewBodyUploadKey(pr) : null);
  const [leftUploading, setLeftUploading] = useState(uploadOut);
  const left = uploadOut && (leftUploading || !open);
  if (left !== leftUploading) setLeftUploading(left);
  /** A closed box's upload will still write this text: until it has, there is nothing to edit. */
  const waiting = leftUploading && uploadOut;
  const trackUploads = (files: Iterable<File>): void => {
    uploadBox.current = mention.textareaRef.current;
    const accepted = Array.from(files).filter((file) => attachmentRejection(file) === null).length;
    if (accepted === 0 || pr === null) return;
    if (uploads.current.out === 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      uploads.current = {
        out: 0,
        owner: actingIdentityKey,
        boxClosed: false,
        release: resolve,
      };
      void runQueued(reviewBodyUploadKey(pr), () => promise);
    }
    uploads.current.out += accepted;
  };

  // This composer persists on blur, so a blur skipped because an upload was in
  // flight has to be replayed when that upload settles — including when the
  // drawer has since closed and unmounted the textarea. `onSettled` fires on
  // every settle for exactly this reason. The replay goes under the binding the
  // file was pasted under: once the PR is bound otherwise, the body is kept as
  // that user's unsaved body instead of being written as the new binding.
  const attach = useAttachmentPaste(uploadBox, {
    onSettled: (value, origin) => {
      uploads.current.out -= 1;
      const { out, owner, boxClosed, release } = uploads.current;
      try {
        if (origin.pr === null) return;
        if (boxClosed) {
          const writer = origin.binding ? origin.binding.identityKey : owner;
          saveDraftFor(origin.pr, reviewBodyDraftKey(writer), value);
        }
        // Until the last one, the text holds another's placeholder.
        if (out === 0) {
          if (!boxClosed) handedOver.current = value;
          void setReviewBody(value, origin.pr, origin.binding ?? undefined);
        }
      } finally {
        if (out === 0) release();
      }
    },
  });
  const { attachFiles } = attach;
  const attachHandlers: Pick<
    ComponentProps<typeof MarkdownEditor>,
    "onPaste" | "onDrop" | "onDragOver" | "attachFiles"
  > = attachFiles
    ? {
        ...attach.handlers,
        onPaste: (event) => {
          trackUploads(filesFromTransfer(event.clipboardData));
          attach.handlers.onPaste(event);
        },
        onDrop: (event) => {
          trackUploads(filesFromTransfer(event.dataTransfer));
          attach.handlers.onDrop(event);
        },
        attachFiles: (files) => {
          trackUploads(files);
          attachFiles(files);
        },
      }
    : attach.handlers;
  // Leaving the PR with the drawer open ends the overall comment's box without a blur: text no
  // blur has handed over yet is kept as the unsaved body of the PR it was typed in. With an upload
  // out, closing the drawer does too: the box opened next shows it while it waits, and it is kept
  // again as the upload settles.
  const keepBody = (): void => {
    const { out, owner } = uploads.current;
    if (out > 0) {
      if (pr === null || !uploadBox.current) return;
      uploads.current.boxClosed = true;
      saveDraftFor(pr, reviewBodyDraftKey(owner), uploadBox.current.value);
      return;
    }
    const box = mention.textareaRef.current;
    if (!box || pr === null || box.value === (handedOver.current ?? box.defaultValue)) return;
    saveDraftFor(pr, reviewBodyDraftKey(actingIdentityKey), box.value);
  };
  const keepBodyRef = useRef(keepBody);
  useLayoutEffect(() => {
    keepBodyRef.current = keepBody;
  });
  useLayoutEffect(() => {
    if (!open) return undefined;
    handedOver.current = null;
    return () => {
      if (uploads.current.out > 0) keepBodyRef.current();
    };
  }, [open]);
  useLayoutEffect(() => () => keepBodyRef.current(), []);
  const shownBody = shownReviewBody(drafts, actingIdentityKey, review ?? undefined);
  const shownText = shownBody?.text ?? "";
  // While it waits, and as the wait ends, the box shows what the upload saved or kept.
  const waited = useRef(waiting);
  const { textareaRef: bodyRef } = mention;
  useLayoutEffect(() => {
    const follows = waiting || waited.current;
    waited.current = waiting;
    const box = bodyRef.current;
    if (!open || !follows || !box) return;
    if (box.value !== shownText) box.value = shownText;
    handedOver.current = shownText;
  }, [open, waiting, shownText, bodyRef]);
  const resolvedDrafts = useMemo(
    () => resolveDrafts(drafts, review ?? undefined, session ?? undefined, scope, draftMeta),
    [drafts, draftMeta, review, session, scope],
  );
  const unsentDrafts = useMemo(
    () =>
      resolvedDrafts.filter((d) => !(d.entry.kind === "edit" && editingIds.has(d.entry.commentId))),
    [resolvedDrafts, editingIds],
  );

  if (!open) return null;

  // Review data failed to load: pending state is UNKNOWN. Submitting here
  // could silently create (and send) a fresh review while a real pending one
  // exists — show the failure and keep every action disabled instead.
  if (query.isError || !review) {
    return (
      <Sheet
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) close();
        }}
        variant="review"
        backdrop
        trap="manual"
        aria-label="Review"
        className={reviewBarClasses.sheet}
      >
        <div className={reviewBarClasses.drawerHead}>
          <strong>Submit review</strong>
          <Button variant="ghost" onClick={close}>
            Close
          </Button>
        </div>
        {query.isError ? (
          <div className={reviewBarClasses.reviewError}>
            Couldn't load review data{providerName === null ? "" : ` from ${providerName}`}
            {query.error instanceof Error ? ` — ${query.error.message}` : ""}. Submitting is
            disabled until it loads.
            <Button onClick={() => void query.refetch()}>Retry</Button>
          </div>
        ) : (
          <LoadingLine text="Loading review data…" size="sm" inline />
        )}
      </Sheet>
    );
  }

  const savedPendingBody = review.pending?.body ?? "";
  const pending = pendingComments(review.threads);
  const pendingCount = pending.length;
  const hasPending = review.pending !== null || pendingCount > 0;
  // Any of the three in flight (or a discard, or the body still saving) freezes
  // the whole action row: they all write the same pending review. An in-flight
  // image upload counts too — the blur-persist deliberately skips a body holding
  // an `![Uploading …]()` placeholder, so submitting now would send the STALE
  // body the server still has (the upload's own `onSettled` saves the real one).
  const busy = submitBusy || discarding || savingBody || uploadOut || attach.uploading;

  const submit = async (event: SubmitEvent): Promise<void> => {
    setSubmitting(event);
    try {
      await submitReview(event, mention.textareaRef.current?.value ?? "");
    } catch (error) {
      toast(`Submit failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSubmitting(null);
    }
  };

  const discard = async (): Promise<void> => {
    try {
      const shown = mention.textareaRef.current?.value ?? "";
      await discardReview(shown);
      // Cleared only while it still shows what was discarded.
      if (mention.textareaRef.current?.value === shown) mention.textareaRef.current.value = "";
    } catch (error) {
      toast(`Discard failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
      variant="review"
      backdrop
      trap="manual"
      aria-label="Review"
      className={reviewBarClasses.sheet}
      initialFocus={
        target === "review-body" ? mention.textareaRef : targetDraft === null ? null : targetCopyRef
      }
    >
      <div className={reviewBarClasses.drawerHead}>
        <strong className={reviewBarClasses.drawerTitle}>
          <span
            className={reviewBarClasses.drawerTitleText}
            title={actingLogin === null ? undefined : `@${actingLogin}`}
          >
            {actingLogin === null ? "Submit review" : `Submit review as @${actingLogin}`}
          </span>
          {pendingCount > 0 && (
            <Tooltip content="Unsubmitted review comments">
              <Pill>{pendingCount}</Pill>
            </Tooltip>
          )}
        </strong>
        <Button variant="ghost" onClick={close}>
          Close
        </Button>
      </div>
      {!hasPending &&
        unsentDrafts.length === 0 &&
        (!review.heldOutbox || review.heldOutbox.length === 0) && (
          <Text as="div">No pending review — comments in the diff start one.</Text>
        )}
      {review.heldOutbox && review.heldOutbox.length > 0 && (
        <div className={reviewBarClasses.heldOutbox} aria-label="Held outbox comments">
          {review.heldOutbox.map((group, idx) => {
            const isLegacy = group.owner === null;
            const adoptLogin = actingLogin ?? session?.viewerLogin ?? "me";
            const text = isLegacy
              ? `${plural(group.count, "comment was", "comments were")} queued before purr's update — post ${group.count === 1 ? "it" : "them"} as @${adoptLogin}, or discard`
              : `${plural(group.count, "comment", "comments")} queued as @${group.owner?.login} — sign in as @${group.owner?.login} to send ${group.count === 1 ? "it" : "them"}, or discard`;
            return (
              <div key={idx} className={reviewBarClasses.heldOutboxItem}>
                <div className={reviewBarClasses.heldOutboxText}>{text}</div>
                <div className={reviewBarClasses.heldOutboxActions}>
                  {isLegacy && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={describedPr === null}
                      onClick={() => {
                        if (describedPr !== null) void adoptOutbox(group.entryIds, describedPr);
                      }}
                    >
                      Post as @{adoptLogin}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={describedPr === null}
                    onClick={() => {
                      if (describedPr !== null) void discardOutbox(group.entryIds, describedPr);
                    }}
                  >
                    Discard
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {unsentDrafts.length > 0 && (
        <div className={reviewBarClasses.unsentDrafts} role="region" aria-label="Unsent drafts">
          <div className={reviewBarClasses.unsentDraftsHead}>
            <span>
              {plural(unsentDrafts.length, "unsent draft", "unsent drafts")} — post or discard
              before submitting
            </span>
          </div>
          <ul className={reviewBarClasses.unsentDraftsList} aria-label="Unsent draft list">
            {unsentDrafts.map((draft) => (
              <UnsentDraftRow
                key={draft.key}
                draft={draft}
                copyRef={draft.key === targetDraft ? targetCopyRef : undefined}
                onEditingChange={handleEditingChange}
              />
            ))}
          </ul>
        </div>
      )}
      {pending.length > 0 && (
        <ul className={reviewBarClasses.pendingList} aria-label="Pending comments">
          {pending.map((comment) => (
            <PendingCommentRow
              key={comment.id}
              comment={comment}
              writable={describedPr !== null}
              onEditingChange={handleEditingChange}
            />
          ))}
        </ul>
      )}
      <MarkdownEditor
        placeholder="Overall comment…"
        readOnly={describedPr === null || waiting}
        {...(describedPr === null
          ? { "aria-label": `Overall comment (${PR_LOADING_LABEL})` }
          : waiting
            ? { "aria-label": "Overall comment (an upload is finishing)" }
            : {})}
        defaultValue={shownText}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attachHandlers}
        onBlur={(blurEvent) => {
          if (waiting) return;
          const value = blurEvent.target.value;
          // Never persist an in-flight `![Uploading …]()` placeholder. Hand the
          // value to the hook first: if the drawer closes before the upload
          // settles, this is the only record of what the skipped save should
          // have written, and `onSettled` replays it from there.
          if (attach.uploading) {
            attach.noteValue(value);
            return;
          }
          handedOver.current = value;
          // `change`-event semantics: only post when the value differs from
          // the saved body. Back to the saved body, an unsaved one is moot.
          if (value !== savedPendingBody) {
            if (describedPr === null) return;
            void setReviewBody(value, describedPr);
          } else if (shownBody?.saved === false) {
            saveDraft(reviewBodyDraftKey(actingIdentityKey), "");
          }
        }}
      />
      {/* The body saves on blur, so there is no button to put the pending state
          on — but submitting before that write lands would send a stale body,
          which is why `busy` includes it. */}
      {waiting && (
        <LoadingLine
          text="An upload is finishing. You can edit the overall comment once it's done."
          size="sm"
          inline
        />
      )}
      {savingBody && <LoadingLine text="Saving the overall comment…" size="sm" inline />}
      <div className={reviewBarClasses.drawerActions}>
        <div className={reviewBarClasses.drawerSubmitRow}>
          {EVENTS.map((entry) => {
            const eventBusy = submitting === entry.value;
            const editingComment = editingIds.size > 0;
            const hasUnsentDrafts = unsentDrafts.length > 0;
            const blocked = eventBlockedReason(
              session?.viewerLogin,
              session?.pr.author,
              entry.value,
              session?.pr.authorIsBot,
            );
            const unsentDraftReason = hasUnsentDrafts
              ? `Post or discard your ${
                  unsentDrafts.length === 1
                    ? "unsent draft"
                    : `${unsentDrafts.length} unsent drafts`
                } before submitting`
              : null;
            const disabledTooltip =
              blocked ??
              (editingComment ? "Save or cancel your open comment edit before submitting" : null) ??
              unsentDraftReason;
            const submitBtn = (
              <Button
                key={entry.value}
                variant="default"
                disabled={
                  busy ||
                  editingComment ||
                  hasUnsentDrafts ||
                  blocked !== null ||
                  describedPr === null
                }
                aria-busy={eventBusy || undefined}
                onClick={() => void submit(entry.value)}
              >
                <ButtonProgress busy={eventBusy} idleLabel={entry.label} busyLabel="Submitting…" />
              </Button>
            );
            return disabledTooltip !== null ? (
              <Tooltip key={entry.value} content={disabledTooltip}>
                {submitBtn}
              </Tooltip>
            ) : (
              submitBtn
            );
          })}
        </div>
        <div className={reviewBarClasses.drawerDiscardRow}>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !hasPending || describedPr === null}
            aria-busy={discarding || undefined}
            onClick={() => void discard()}
          >
            <ButtonProgress
              busy={discarding}
              idleLabel="Discard pending review"
              busyLabel="Discarding…"
            />
          </Button>
        </div>
      </div>
    </Sheet>
  );
};
