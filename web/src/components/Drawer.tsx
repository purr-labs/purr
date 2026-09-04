import { useRef, useState, type ReactNode } from "react";
import type { SubmitEvent } from "@purr/api-types";

import { deleteDraft, setReviewBody, submitReview } from "../actions.ts";
import { useSession } from "../queries.ts";
import { useUi } from "../store.ts";

const EVENTS: Array<{ value: SubmitEvent; label: string }> = [
  { value: "COMMENT", label: "Comment" },
  { value: "APPROVE", label: "Approve" },
  { value: "REQUEST_CHANGES", label: "Request changes" },
];

const close = (): void => useUi.setState({ drawerOpen: false });

export const Drawer = (): ReactNode => {
  const open = useUi((state) => state.drawerOpen);
  const session = useSession().data;
  const [event, setEvent] = useState<SubmitEvent>("COMMENT");
  const body = useRef<HTMLTextAreaElement>(null);
  if (!open || !session) return null;
  return (
    <div className="drawer">
      <div className="drawer-head">
        <strong>Submit review</strong>
        <button className="btn btn-ghost" onClick={close}>
          Close
        </button>
      </div>
      <textarea
        placeholder="Overall comment…"
        defaultValue={session.reviewBody ?? ""}
        ref={body}
        onBlur={(blurEvent) => {
          // `change`-event semantics: only post when the value actually changed.
          if (blurEvent.target.value !== (session.reviewBody ?? "")) {
            void setReviewBody(blurEvent.target.value);
          }
        }}
      />
      <div className="drafts">
        {session.drafts.length === 0 && <div className="loc">No pending inline comments.</div>}
        {session.drafts.map((draft) => (
          <div className="draft-item" key={draft.id}>
            <div className="loc">
              {draft.path}:{draft.line}
            </div>
            <div className="comment-body">{draft.body}</div>
            <div className="row">
              <button className="btn btn-ghost" onClick={() => void deleteDraft(draft.id)}>
                Discard
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className="drawer-actions">
        {EVENTS.map((entry) => (
          <label key={entry.value}>
            <input
              type="radio"
              name="event"
              value={entry.value}
              checked={event === entry.value}
              onChange={() => setEvent(entry.value)}
            />{" "}
            {entry.label}
          </label>
        ))}
        <button
          className="btn btn-primary"
          onClick={() => void submitReview(event, body.current?.value ?? "")}
        >
          Submit
        </button>
      </div>
    </div>
  );
};
