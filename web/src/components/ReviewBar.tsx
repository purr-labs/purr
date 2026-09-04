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
import {
  deleteCommentKey,
  discardKey,
  editCommentKey,
  reviewBodyKey,
  submitKey,
  useInflight,
} from "../lib/inflight.ts";
import { commentSnippet, pendingComments, type PendingComment } from "../lib/threads.ts";
import { eventBlockedReason } from "../lib/selfReview.ts";
import { useReview, useSession } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { CommentEditor, DeleteButton } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { ButtonProgress, LoadingLine } from "./Spinner.tsx";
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
 * Save is single-flight through the shared registry (`lib/inflight.ts`) rather
 * than a component-local `busyRef`: `updateComment` itself refuses to issue a
 * second PATCH for the same comment id — which a synchronous local ref could
 * only enforce for THIS row's own button, not for the same comment's editor in
 * the diff view, or a keyboard path, or a re-mounted row. `CommentEditor`'s
 * `busy` prop still disables both editor buttons and relabels Save "Saving…",
 * now driven by the registry's own pending state.
 */
const PendingCommentRow = ({ comment }: { comment: PendingComment }): ReactNode => {
  const [editing, setEditing] = useState(false);
  const saving = useInflight(editCommentKey(comment.id));
  const { line } = comment;
  const jump = (): void => {
    if (line !== null) jumpToPendingComment(comment.path, comment.side, line);
  };
  const save = async (body: string): Promise<void> => {
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    // The editor stays open (showing "Saving…") until the PATCH settles; a
    // duplicate click rides the same promise. Only success closes it — a
    // failed PATCH keeps the revised body in place, same as `ThreadComment`'s
    // own editor for this exact comment (they share `editCommentKey`):
    // `updateComment` used to be void and this closed unconditionally,
    // discarding the user's edit the moment the request failed.
    if (await updateComment(comment.id, body)) setEditing(false);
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
            {comment.viewerCanDelete && (
              <DeleteButton
                onDelete={() => deleteComment(comment.id)}
                busyKey={deleteCommentKey(comment.id)}
              />
            )}
          </span>
        )}
      </div>
    </li>
  );
};

export const ReviewBar = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const pr = useUi((state) => state.pr);
  const query = useReview();
  const review = query.data;
  const session = useSession().data;
  /** WHICH event's submission is in flight — local state, since the registry's
   * per-PR submit key can't say which of the three buttons started it. Whether
   * one is in flight at all comes from the registry (below), which is what also
   * makes a duplicate impossible. */
  const [submitting, setSubmitting] = useState<SubmitEvent | null>(null);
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
          <LoadingLine text="Loading review data…" size="sm" className="loc loading-line-inline" />
        )}
      </div>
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
      <div className="drawer-actions">
        {EVENTS.map((entry) => {
          const eventBusy = submitting === entry.value;
          const blocked = eventBlockedReason(
            session?.viewerLogin,
            session?.pr.author,
            entry.value,
            session?.pr.authorIsBot,
          );
          const button = (
            <button
              key={entry.value}
              className={`btn ${entry.value === "APPROVE" ? "btn-primary" : ""}`}
              disabled={busy || blocked !== null}
              aria-busy={eventBusy || undefined}
              onClick={() => void submit(entry.value)}
            >
              <ButtonProgress busy={eventBusy} idleLabel={entry.label} busyLabel="Submitting…" />
            </button>
          );
          return blocked !== null ? (
            <Tooltip key={entry.value} content={blocked}>
              {button}
            </Tooltip>
          ) : (
            button
          );
        })}
        <button
          className="btn btn-ghost"
          disabled={busy || !hasPending}
          aria-busy={discarding || undefined}
          onClick={() => void discard()}
        >
          <ButtonProgress
            busy={discarding}
            idleLabel="Discard pending review"
            busyLabel="Discarding…"
          />
        </button>
      </div>
    </div>
  );
};
