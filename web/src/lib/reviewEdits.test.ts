import { describe, expect, it } from "vitest";
import {
  makeComment,
  makeConversationComment,
  makeReview,
  makeThread,
  makeTimelineReview,
} from "../test/fixtures.tsx";
import {
  applyPendingReviewEdits,
  isReviewEditConfirmed,
  type PendingReviewEdit,
} from "./reviewEdits.ts";

const base = makeReview({
  stamp: { epoch: 1, revision: 4 },
  threads: [
    makeThread({ id: "t", isResolved: false, comments: [makeComment({ id: "c", reactions: [] })] }),
  ],
});
const reaction: PendingReviewEdit = {
  edit: { kind: "reaction", subjectId: "c", content: "HEART", active: true },
};
const resolve: PendingReviewEdit = { edit: { kind: "resolve", threadId: "t", resolved: true } };

describe("pending review edits", () => {
  it("marks a body a comment change replaced as unconfirmed, wherever it shows", () => {
    const review = {
      ...base,
      conversation: [makeConversationComment({ id: "c" })],
      timeline: [makeTimelineReview({ id: "c" })],
    };
    const shown = applyPendingReviewEdits(review, [
      { edit: { kind: "comment-change", id: "c", body: "new" } },
    ]);
    expect(shown.conversation[0]?.bodyUnconfirmed).toBe(true);
    expect(shown.threads[0]?.comments[0]?.bodyUnconfirmed).toBe(true);
    const event = shown.timeline[0];
    expect(event?.type === "review" && event.bodyUnconfirmed).toBe(true);
    // Untouched content stays as GitHub has it.
    expect(applyPendingReviewEdits(review, []).conversation[0]?.bodyUnconfirmed).toBeUndefined();
  });

  it("keeps independent edits when another edit is removed", () => {
    const both = applyPendingReviewEdits(base, [reaction, resolve]);
    expect(both.threads[0]?.isResolved).toBe(true);
    expect(both.threads[0]?.comments[0]?.reactions[0]?.viewerHasReacted).toBe(true);
    const afterFailure = applyPendingReviewEdits(base, [resolve]);
    expect(afterFailure.threads[0]?.isResolved).toBe(true);
    expect(afterFailure.threads[0]?.comments[0]?.reactions).toEqual([]);
  });

  it("keeps acknowledgements until the answer includes them, and retires across epochs", () => {
    const acknowledged = { ...resolve, ack: { epoch: 1, revision: 6 } };
    expect(applyPendingReviewEdits(base, [acknowledged]).threads[0]?.isResolved).toBe(true);
    expect(
      applyPendingReviewEdits({ ...base, stamp: { epoch: 1, revision: 6 } }, [acknowledged])
        .threads[0]?.isResolved,
    ).toBe(false);
    expect(
      applyPendingReviewEdits({ ...base, stamp: { epoch: 2, revision: 1 } }, [acknowledged])
        .threads[0]?.isResolved,
    ).toBe(false);
  });

  it("keeps a reaction over an older outbox answer", () => {
    const queued = makeConversationComment({ id: "local:one", body: "queued" });
    const server = { ...base, conversation: [queued] };
    const acknowledged = { ...reaction, ack: { epoch: 1, revision: 6 } };
    const displayed = applyPendingReviewEdits(server, [acknowledged]);
    expect(displayed.conversation).toHaveLength(1);
    expect(displayed.threads[0]?.comments[0]?.reactions[0]?.viewerHasReacted).toBe(true);
    expect(isReviewEditConfirmed(server, acknowledged)).toBe(false);
    expect(
      isReviewEditConfirmed({ ...server, stamp: { epoch: 1, revision: 6 } }, acknowledged),
    ).toBe(true);
  });

  it("does not toggle an already observed reaction back off", () => {
    const alreadyApplied = applyPendingReviewEdits(base, [reaction]);
    expect(
      applyPendingReviewEdits(alreadyApplied, [reaction]).threads[0]?.comments[0]?.reactions[0]
        ?.count,
    ).toBe(1);
  });
});
