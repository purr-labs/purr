// The one step after purr publishes something GitHub records as a submitted
// review: a review submit, a single comment, or a reply that posted
// immediately (GitHub makes each of those a review of its own). Any of them
// can become the viewer's last review, where "since my review" anchors, and
// purr's own posts never light the refresh badge. So the last review is
// re-read here, and when it moved the client is told by `last-review-changed`
// (the client refetches; the event carries no state).
//
// Re-read on the session SERVED for the PR, not the one the route took: a
// refresh may have swapped in a new session while the post was in flight,
// and that is the one the client reads next. A rebuild still in flight keeps
// a newer last review itself (`sessions.rebuild`).

import type { PurrEventPayloadMap } from "./events.ts";
import type { Session } from "./review.ts";
import type { PrRef } from "./sessions.ts";

export interface ReviewPublisherDeps {
  /** The session served for `ref` now, if any. */
  served: (ref: PrRef) => Session | undefined;
  /** Re-reads a session's last review; answers whether it moved. */
  reread: (session: Session) => Promise<boolean>;
  publish: (event: PurrEventPayloadMap["last-review-changed"]) => void;
}

/** Best-effort: the post itself already succeeded, so nothing here fails it. */
export const createReviewPublisher =
  ({ served, reread, publish }: ReviewPublisherDeps) =>
  async (ref: PrRef, session: Session): Promise<void> => {
    try {
      let target = served(ref) ?? session;
      let moved = await reread(target);
      const swapped = served(ref);
      if (swapped && swapped !== target) {
        moved = (await reread(swapped)) || moved;
        target = swapped;
      }
      if (moved) {
        publish({
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
          anchor: target.lastReview?.anchor ?? null,
        });
      }
    } catch {
      // The next refresh re-reads the last review anyway.
    }
  };
