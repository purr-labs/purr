// The review bar (⌘↵): the pending review's state — count of unsubmitted
// comments, its overall body, and submission as Approve / Comment / Request
// changes — plus discarding the whole pending review.

import { useRef, useState, type ReactNode } from "react";
import type { SubmitEvent } from "@purr/api-types";

import {
  deleteComment,
  discardReview,
  jumpToPendingComment,
  setReviewBody,
  submitReview,
  updateComment,
} from "../actions.ts";
import { commentSnippet, pendingComments, type PendingComment } from "../lib/threads.ts";
import { useReview } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { CommentEditor, DeleteButton } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { Tooltip } from "./Tooltip.tsx";

const EVENTS: Array<{ value: SubmitEvent; label: string }> = [
  { value: "APPROVE", label: "Approve" },
  { value: "COMMENT", label: "Comment" },
  { value: "REQUEST_CHANGES", label: "Request changes" },
];

const close = (): void => useUi.setState({ drawerOpen: false });

/** Marks an offline-outbox comment awaiting sync in the pending list. */
const LocalChip = (): ReactNode => (
  <Tooltip content="Saved locally — will sync when back online">
    <span className="chip local-chip">
      <CloudOffIcon /> pending sync
    </span>
  </Tooltip>
);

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
 * Save is single-flight the same way `DeleteButton` is: a `busyRef` guard
 * checked and set synchronously (a double-click can otherwise fire the PATCH
 * twice before React's disabled-attribute update actually lands), and
 * `CommentEditor`'s `busy` prop disables both editor buttons and relabels
 * Save "Saving…" for the duration.
 */
const PendingCommentRow = ({ comment }: { comment: PendingComment }): ReactNode => {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const { line } = comment;
  const jump = (): void => {
    if (line !== null) jumpToPendingComment(comment.path, comment.side, line);
  };
  const save = (body: string): void => {
    if (savingRef.current) return;
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    void updateComment(comment.id, body).finally(() => {
      savingRef.current = false;
      setSaving(false);
      setEditing(false);
    });
  };
  const hasActions = comment.viewerCanUpdate || comment.viewerCanDelete;
  return (
    <li>
      <div
        className={`review-bar-pending-item ${line === null ? "review-bar-pending-item-unanchored" : ""}`}
        role={line === null || editing ? undefined : "button"}
        tabIndex={line === null || editing ? undefined : 0}
        onClick={line === null || editing ? undefined : jump}
        onKeyDown={
          line === null || editing
            ? undefined
            : (event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  jump();
                }
              }
        }
      >
        <span className="review-bar-pending-loc">
          {line === null ? `${comment.path} (no line anchor)` : `${comment.path}:${line}`}
          {comment.local && <LocalChip />}
        </span>
        {editing ? (
          <CommentEditor
            initial={comment.body}
            busy={saving}
            onCancel={() => setEditing(false)}
            onSave={save}
          />
        ) : (
          <span className="review-bar-pending-snippet">{commentSnippet(comment.body)}</span>
        )}
        {!editing && hasActions && (
          <span
            className="row review-bar-pending-actions"
            onClick={(event) => event.stopPropagation()}
          >
            {comment.viewerCanUpdate && (
              <button type="button" className="btn btn-ghost" onClick={() => setEditing(true)}>
                Edit
              </button>
            )}
            {comment.viewerCanDelete && <DeleteButton onDelete={() => deleteComment(comment.id)} />}
          </span>
        )}
      </div>
    </li>
  );
};

export const ReviewBar = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const query = useReview();
  const review = query.data;
  /** Which event's submission is in flight (Discard rides `discarding`). */
  const [submitting, setSubmitting] = useState<SubmitEvent | null>(null);
  const [discarding, setDiscarding] = useState(false);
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
  if (!open) return null;

  // Review data failed to load: pending state is UNKNOWN. Submitting here
  // could silently create (and send) a fresh review while a real pending one
  // exists — show the failure and keep every action disabled instead.
  if (query.isError || !review) {
    return (
      <div className="drawer review-bar">
        <div className="drawer-head">
          <strong>Submit review</strong>
          <button className="btn btn-ghost" onClick={close}>
            Close
          </button>
        </div>
        {query.isError ? (
          <div className="review-error">
            Couldn't load review data from GitHub
            {query.error instanceof Error ? ` — ${query.error.message}` : ""}. Submitting is
            disabled until it loads.
            <button className="btn" onClick={() => void query.refetch()}>
              Retry
            </button>
          </div>
        ) : (
          <div className="loc">Loading review data…</div>
        )}
      </div>
    );
  }

  const pending = pendingComments(review.threads);
  const pendingCount = pending.length;
  const hasPending = review.pending !== null || pendingCount > 0;
  const busy = submitting !== null || discarding;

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
    setDiscarding(true);
    try {
      await discardReview();
      if (mention.textareaRef.current) mention.textareaRef.current.value = "";
    } catch (error) {
      toast(`Discard failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setDiscarding(false);
    }
  };

  return (
    <div className="drawer review-bar">
      <div className="drawer-head">
        <strong>
          Submit review
          {pendingCount > 0 && (
            <Tooltip content="Unsubmitted review comments">
              <span className="pill">{pendingCount}</span>
            </Tooltip>
          )}
        </strong>
        <button className="btn btn-ghost" onClick={close}>
          Close
        </button>
      </div>
      {!hasPending && (
        <div className="loc">No pending review — comments in the diff start one.</div>
      )}
      {pending.length > 0 && (
        <ul className="review-bar-pending" aria-label="Pending comments">
          {pending.map((comment) => (
            <PendingCommentRow key={comment.id} comment={comment} />
          ))}
        </ul>
      )}
      <MarkdownEditor
        placeholder="Overall comment…"
        defaultValue={review.pending?.body ?? ""}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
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
      <div className="drawer-actions">
        {EVENTS.map((entry) => (
          <button
            key={entry.value}
            className={`btn ${entry.value === "APPROVE" ? "btn-primary" : ""}`}
            disabled={busy}
            onClick={() => void submit(entry.value)}
          >
            {submitting === entry.value ? "Submitting…" : entry.label}
          </button>
        ))}
        <button
          className="btn btn-ghost"
          disabled={busy || !hasPending}
          onClick={() => void discard()}
        >
          {discarding ? "Discarding…" : "Discard pending review"}
        </button>
      </div>
    </div>
  );
};
