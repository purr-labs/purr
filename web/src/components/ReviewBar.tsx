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
  type ReactNode,
} from "react";
import { Copy, PenLine, Trash2 } from "lucide-react";
import type { SubmitEvent } from "@purr/api-types";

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
import { cx } from "../lib/cx.ts";
import {
  flushActiveDrafts,
  orphanedDraftKeys,
  parseDraftKey,
  resolveDrafts,
  type ResolvedDraft,
} from "../lib/drafts.ts";
import {
  discardKey,
  editCommentKey,
  isInflight,
  replyKey,
  reviewBodyKey,
  submitKey,
  useInflight,
} from "../lib/inflight.ts";
import { commentSnippet, pendingComments, type PendingComment } from "../lib/threads.ts";
import { eventBlockedReason } from "../lib/selfReview.ts";
import { useReview, useSession } from "../queries.ts";
import { clearDrafts, toast, useUi } from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Chip, Pill } from "../ui/Chip/Chip.tsx";
import { Sheet } from "../ui/Sheet/Sheet.tsx";
import { CommentControls, copyCommentMarkdown } from "./CommentControls.tsx";
import { CommentEditor, useEditing } from "./DiffPane.tsx";
import { DraftSurfaceEditor } from "./DraftSurfaceEditor.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./ReviewBar.module.css";

const EVENTS: Array<{ value: SubmitEvent; label: string }> = [
  { value: "APPROVE", label: "Approve" },
  { value: "COMMENT", label: "Comment" },
  { value: "REQUEST_CHANGES", label: "Request changes" },
];

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const close = (): void => useUi.setState({ drawerOpen: false });

/** Marks an offline-outbox comment awaiting sync in the pending list. */
const LocalChip = (): ReactNode => (
  <Tooltip content="Saved locally — will sync when back online">
    <Chip className={styles["local-chip"]}>
      <CloudOffIcon /> pending sync
    </Chip>
  </Tooltip>
);

const UnsentDraftRow = ({
  draft,
  onEditingChange,
}: {
  draft: ResolvedDraft;
  onEditingChange: (id: string, editing: boolean) => void;
}): ReactNode => {
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    onEditingChange(draft.key, editing);
    return () => onEditingChange(draft.key, false);
  }, [draft.key, editing, onEditingChange]);
  if (editing) {
    return (
      <li className={styles["unsent-draft-item-editing"]}>
        <DraftSurfaceEditor resolved={draft} onClose={() => setEditing(false)} />
      </li>
    );
  }
  return (
    <li className={styles["unsent-draft-item"]}>
      <button
        type="button"
        className={styles["unsent-draft-jump"]}
        onClick={() => jumpToDraft(draft)}
      >
        <span className={styles["unsent-draft-loc"]}>
          <PenLine size={11} aria-hidden="true" />
          {draft.locationLabel}
        </span>
        <span className={styles["unsent-draft-snippet"]}>{draft.snippet}</span>
      </button>
      <span className={cx("btn-row btn-row-tight", styles["unsent-draft-actions"])}>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-label={`Edit draft on ${draft.locationLabel}`}
          onClick={() => setEditing(true)}
        >
          Edit
        </button>
        <Tooltip content="Copy markdown">
          <button
            type="button"
            className={cx("btn btn-ghost btn-icon-btn", styles["unsent-draft-action"])}
            aria-label={`Copy draft on ${draft.locationLabel}`}
            onClick={() => copyCommentMarkdown(draft.entry.text)}
          >
            <Copy size={13} aria-hidden="true" />
          </button>
        </Tooltip>
        <Tooltip content="Discard draft">
          <button
            type="button"
            className={cx("btn btn-ghost btn-icon-btn", styles["unsent-draft-discard"])}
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
  onEditingChange,
}: {
  comment: PendingComment;
  onEditingChange: (id: string, editing: boolean) => void;
}): ReactNode => {
  const [editing, setEditing] = useEditing(comment.id);
  const showEditor = editing && comment.viewerCanUpdate;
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
        className={cx(
          styles["review-bar-pending-item"],
          line === null && styles["review-bar-pending-item-unanchored"],
          showEditor && styles["review-bar-pending-item-editing"],
        )}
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
        <div className={styles["review-bar-pending-head"]}>
          <span className={styles["review-bar-pending-loc"]}>
            {line === null ? `${comment.path} (no line anchor)` : `${comment.path}:${line}`}
            {comment.local && <LocalChip />}
          </span>
          {!showEditor && (
            <span
              className={styles["review-bar-pending-actions"]}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <CommentControls
                id={comment.id}
                body={comment.body}
                url={comment.url}
                editing={showEditor}
                viewerCanUpdate={comment.viewerCanUpdate}
                onEdit={() => setEditing(true)}
                viewerCanDelete={comment.viewerCanDelete}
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
          <span className={styles["review-bar-pending-snippet"]}>
            {commentSnippet(comment.body)}
          </span>
        )}
      </div>
    </li>
  );
};

export const ReviewBar = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const pr = useUi((state) => state.pr);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const query = useReview();
  const review = query.data;
  const session = useSession().data;

  useLayoutEffect(() => {
    if (open) flushActiveDrafts();
  }, [open]);

  useEffect(() => {
    const orphans = orphanedDraftKeys(drafts, review).filter((key) => {
      const parsed = parseDraftKey(key);
      if (parsed?.kind === "reply") return !isInflight(replyKey(parsed.threadId));
      if (parsed?.kind === "edit") return !isInflight(editCommentKey(parsed.commentId));
      return false;
    });
    if (orphans.length > 0) clearDrafts(orphans);
  }, [drafts, review]);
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

  /**
   * The PR this drawer's body belongs to, pinned when an upload starts rather
   * than resolved when it settles: `setReviewBody` would otherwise call
   * `activePr()` late and write the body onto whichever PR happens to be
   * active by then.
   */
  const bodyPr = useUi((state) => state.pr);
  /**
   * The last body we persisted, so the settle replay below can skip a
   * write that would be a no-op.
   */
  const savedBody = useRef<string | null>(null);
  // This composer persists on blur, so a blur skipped because an upload was in
  // flight has to be replayed when that upload settles — including when the
  // drawer has since closed and unmounted the textarea. `onSettled` fires on
  // every settle for exactly this reason.
  const attach = useAttachmentPaste(mention.textareaRef, {
    onSettled: (value) => {
      if (!bodyPr || savedBody.current === value) return;
      savedBody.current = value;
      void setReviewBody(value, bodyPr);
    },
  });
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
        className={styles["review-bar"]}
      >
        <div className={styles["drawer-head"]}>
          <strong>Submit review</strong>
          <Button variant="ghost" onClick={close}>
            Close
          </Button>
        </div>
        {query.isError ? (
          <div className={styles["review-error"]}>
            Couldn't load review data from GitHub
            {query.error instanceof Error ? ` — ${query.error.message}` : ""}. Submitting is
            disabled until it loads.
            <Button onClick={() => void query.refetch()}>Retry</Button>
          </div>
        ) : (
          <LoadingLine text="Loading review data…" size="sm" className="loc loading-line-inline" />
        )}
      </Sheet>
    );
  }

  const pending = pendingComments(review.threads);
  const pendingCount = pending.length;
  const hasPending = review.pending !== null || pendingCount > 0;
  // Any of the three in flight (or a discard, or the body still saving) freezes
  // the whole action row: they all write the same pending review. An in-flight
  // image upload counts too — the blur-persist deliberately skips a body holding
  // an `![Uploading …]()` placeholder, so submitting now would send the STALE
  // body the server still has (the upload's own `onSettled` saves the real one).
  const busy = submitBusy || discarding || savingBody || attach.uploading;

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
      await discardReview();
      if (mention.textareaRef.current) mention.textareaRef.current.value = "";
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
      className={styles["review-bar"]}
    >
      <div className={styles["drawer-head"]}>
        <strong>
          Submit review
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
          <div className="loc">No pending review — comments in the diff start one.</div>
        )}
      {review.heldOutbox && review.heldOutbox.length > 0 && (
        <div className={styles["held-outbox"]} aria-label="Held outbox comments">
          {review.heldOutbox.map((group, idx) => {
            const isLegacy = group.owner === null;
            const text = isLegacy
              ? `${plural(group.count, "comment was", "comments were")} queued before purr's update — post ${group.count === 1 ? "it" : "them"} as @${session?.viewerLogin ?? "me"}, or discard`
              : `${plural(group.count, "comment", "comments")} queued as @${group.owner?.login} — sign in as @${group.owner?.login} to send ${group.count === 1 ? "it" : "them"}, or discard`;
            return (
              <div key={idx} className={styles["held-outbox-item"]}>
                <div className={styles["held-outbox-text"]}>{text}</div>
                <div className={cx("btn-row btn-row-tight", styles["held-outbox-actions"])}>
                  {isLegacy && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void adoptOutbox(group.entryIds, pr ?? undefined)}
                    >
                      Post as @{session?.viewerLogin ?? "me"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void discardOutbox(group.entryIds, pr ?? undefined)}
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
        <div className={styles["unsent-drafts"]} role="region" aria-label="Unsent drafts">
          <div className={styles["unsent-drafts-head"]}>
            <span>
              {plural(unsentDrafts.length, "unsent draft", "unsent drafts")} — post or discard
              before submitting
            </span>
          </div>
          <ul className={styles["unsent-drafts-list"]} aria-label="Unsent draft list">
            {unsentDrafts.map((draft) => (
              <UnsentDraftRow key={draft.key} draft={draft} onEditingChange={handleEditingChange} />
            ))}
          </ul>
        </div>
      )}
      {pending.length > 0 && (
        <ul className={styles["review-bar-pending"]} aria-label="Pending comments">
          {pending.map((comment) => (
            <PendingCommentRow
              key={comment.id}
              comment={comment}
              onEditingChange={handleEditingChange}
            />
          ))}
        </ul>
      )}
      <MarkdownEditor
        placeholder="Overall comment…"
        defaultValue={review.pending?.body ?? ""}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onBlur={(blurEvent) => {
          const value = blurEvent.target.value;
          // Never persist an in-flight `![Uploading …]()` placeholder. Hand the
          // value to the hook first: if the drawer closes before the upload
          // settles, this is the only record of what the skipped save should
          // have written, and `onSettled` replays it from there.
          if (attach.uploading) {
            attach.noteValue(value);
            return;
          }
          // `change`-event semantics: only post when the value actually changed.
          if (value !== (review.pending?.body ?? "")) {
            savedBody.current = value;
            void setReviewBody(value, bodyPr ?? undefined);
          }
        }}
      />
      {/* The body saves on blur, so there is no button to put the pending state
          on — but submitting before that write lands would send a stale body,
          which is why `busy` includes it. */}
      {savingBody && (
        <LoadingLine
          text="Saving the overall comment…"
          size="sm"
          className="loc loading-line-inline"
        />
      )}
      <div className={styles["drawer-actions"]}>
        <div className={styles["drawer-submit-row"]}>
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
            const button = (
              <Button
                key={entry.value}
                variant="default"
                disabled={busy || editingComment || hasUnsentDrafts || blocked !== null}
                aria-busy={eventBusy || undefined}
                onClick={() => void submit(entry.value)}
              >
                <ButtonProgress busy={eventBusy} idleLabel={entry.label} busyLabel="Submitting…" />
              </Button>
            );
            return disabledTooltip !== null ? (
              <Tooltip key={entry.value} content={disabledTooltip}>
                {button}
              </Tooltip>
            ) : (
              button
            );
          })}
        </div>
        <div className={styles["drawer-discard-row"]}>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !hasPending}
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
