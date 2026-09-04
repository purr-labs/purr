// The review bar (⌘↵): the pending review's state — count of unsubmitted
// comments, its overall body, and submission as Approve / Comment / Request
// changes — plus discarding the whole pending review.

import { useState, type ReactNode } from "react";
import type { SubmitEvent } from "@purr/api-types";

import { discardReview, jumpToPendingComment, setReviewBody, submitReview } from "../actions.ts";
import { commentSnippet, pendingComments } from "../lib/threads.ts";
import { useReview } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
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

export const ReviewBar = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const query = useReview();
  const review = query.data;
  /** Which event's submission is in flight (Discard rides `discarding`). */
  const [submitting, setSubmitting] = useState<SubmitEvent | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const mention = useMentionAutocomplete();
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
          {pending.map((comment) => {
            const { line } = comment;
            if (line === null) {
              // No resolvable anchor (see threadAnchorLine) — nothing to
              // jump to, but still counted (and shown) so this list never
              // silently disagrees with the header's pending count.
              return (
                <li key={comment.id}>
                  <div className="review-bar-pending-item review-bar-pending-item-unanchored">
                    <span className="review-bar-pending-loc">
                      {comment.path} (no line anchor)
                      {comment.local && <LocalChip />}
                    </span>
                    <span className="review-bar-pending-snippet">
                      {commentSnippet(comment.body)}
                    </span>
                  </div>
                </li>
              );
            }
            return (
              <li key={comment.id}>
                <button
                  type="button"
                  className="review-bar-pending-item"
                  onClick={() => jumpToPendingComment(comment.path, comment.side, line)}
                >
                  <span className="review-bar-pending-loc">
                    {comment.path}:{line}
                    {comment.local && <LocalChip />}
                  </span>
                  <span className="review-bar-pending-snippet">{commentSnippet(comment.body)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <textarea
        placeholder="Overall comment…"
        defaultValue={review.pending?.body ?? ""}
        ref={mention.ref}
        onBlur={(blurEvent) => {
          // `change`-event semantics: only post when the value actually changed.
          if (blurEvent.target.value !== (review.pending?.body ?? "")) {
            void setReviewBody(blurEvent.target.value);
          }
        }}
      />
      {mention.popup}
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
