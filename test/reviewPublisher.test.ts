// The one step after purr publishes something GitHub records as a submitted
// review (a review, a single comment, a reply that posted immediately): the
// viewer's last review is re-read on the session being SERVED, and the
// client is told only when it moved.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createReviewPublisher } from "../src/reviewPublisher.ts";
import type { Session } from "../src/review.ts";
import type { PurrEventPayloadMap } from "../src/events.ts";

/** A last-review event as the server publishes it (the PR's ref; the broker adds the locator). */
type LastReviewChangedEvent = PurrEventPayloadMap["last-review-changed"];

const ref = { owner: "octo", repo: "purr", number: 7 };

/** A session double: the publisher reads only `lastReview.anchor`. */
const sessionWith = (anchor: string): Session =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  ({ lastReview: { anchor } }) as unknown as Session;

void test("publishes the new anchor when the last review moved", async () => {
  const served = sessionWith("old");
  const events: LastReviewChangedEvent[] = [];
  const publish = createReviewPublisher({
    served: () => served,
    reread: async (session) => {
      session.lastReview = { ...session.lastReview!, anchor: "new" };
      return true;
    },
    publish: (event) => events.push(event),
  });
  await publish(ref, served);
  assert.deepEqual(events, [{ ...ref, anchor: "new" }]);
});

void test("publishes nothing when the last review stayed", async () => {
  const served = sessionWith("same");
  const events: LastReviewChangedEvent[] = [];
  const publish = createReviewPublisher({
    served: () => served,
    reread: async () => false,
    publish: (event) => events.push(event),
  });
  await publish(ref, served);
  assert.deepEqual(events, []);
});

void test("re-reads the session being served, not the one the route took", async () => {
  const taken = sessionWith("old");
  const serving = sessionWith("old");
  const reread: Session[] = [];
  const publish = createReviewPublisher({
    served: () => serving,
    reread: async (session) => {
      reread.push(session);
      return false;
    },
    publish: () => {},
  });
  await publish(ref, taken);
  assert.deepEqual(reread, [serving]);
});

void test("a refresh that swaps the session mid-read gets re-read too", async () => {
  const before = sessionWith("old");
  const after = sessionWith("old");
  let current = before;
  const reread: Session[] = [];
  const events: LastReviewChangedEvent[] = [];
  const publish = createReviewPublisher({
    served: () => current,
    reread: async (session) => {
      reread.push(session);
      if (session === before) current = after;
      session.lastReview = { ...session.lastReview!, anchor: "new" };
      return true;
    },
    publish: (event) => events.push(event),
  });
  await publish(ref, before);
  assert.deepEqual(reread, [before, after]);
  assert.deepEqual(events, [{ ...ref, anchor: "new" }]);
});

void test("a failed re-read never fails the post", async () => {
  const served = sessionWith("old");
  const publish = createReviewPublisher({
    served: () => served,
    reread: async () => {
      throw new Error("gh down");
    },
    publish: () => assert.fail("nothing to publish"),
  });
  await publish(ref, served);
});
