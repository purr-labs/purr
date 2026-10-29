import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PrRefPayload } from "@purr/api-types";
import { handleReviewPublished } from "./events.ts";
import { enqueue, resetReviewQueue } from "./reviewQueue.ts";
import { epochOf, onOwnerChange, resetReviewOwners, seeEpoch } from "./reviewOwners.ts";
import { closeTab } from "../queries.ts";

describe("reviewOwners", () => {
  const pr: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };

  beforeEach(() => {
    resetReviewOwners();
  });

  it("reports epoch 0 initially", () => {
    expect(epochOf(pr)).toBe(0);
  });

  it("records a higher epoch, notifies onOwnerChange once, and returns 'higher'", () => {
    const listener = vi.fn();
    const unsubscribe = onOwnerChange(listener);

    expect(seeEpoch(pr, 1)).toBe("higher");
    expect(epochOf(pr)).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(pr, undefined);

    // Same epoch does not notify again and returns 'same'
    expect(seeEpoch(pr, 1)).toBe("same");
    expect(epochOf(pr)).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("returns 'lower' for an epoch below current, without recording or notifying", () => {
    seeEpoch(pr, 2);
    const listener = vi.fn();
    onOwnerChange(listener);

    expect(seeEpoch(pr, 1)).toBe("lower");
    expect(epochOf(pr)).toBe(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple owner increases notifying each time", () => {
    const listener = vi.fn();
    onOwnerChange(listener);

    expect(seeEpoch(pr, 1)).toBe("higher");
    expect(seeEpoch(pr, 2)).toBe("higher");
    expect(epochOf(pr)).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("unsubscribe stops listener from being called", () => {
    const listener = vi.fn();
    const unsubscribe = onOwnerChange(listener);
    unsubscribe();

    seeEpoch(pr, 1);
    expect(listener).not.toHaveBeenCalled();
  });

  it("treats owner and repo case-insensitively", () => {
    const prUpper: PrRefPayload = { owner: "OCTO", repo: "Purr", number: 7 };
    seeEpoch(pr, 3);
    expect(epochOf(prUpper)).toBe(3);
    expect(seeEpoch(prUpper, 3)).toBe("same");
  });

  it("resetReviewOwners clears all recorded epochs and listeners", () => {
    const listener = vi.fn();
    onOwnerChange(listener);
    seeEpoch(pr, 5);
    expect(listener).toHaveBeenCalledTimes(1);

    resetReviewOwners();

    expect(epochOf(pr)).toBe(0);
    seeEpoch(pr, 1);
    // listener should not have been called again after resetReviewOwners
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("drops recorded epoch when tab closes", () => {
    seeEpoch(pr, 3);
    expect(epochOf(pr)).toBe(3);
    closeTab("octo/purr#7");
    expect(epochOf(pr)).toBe(0);
  });

  it("a queued write uses the owner epoch observed by production SSE", async () => {
    resetReviewOwners();
    resetReviewQueue();
    expect(handleReviewPublished(JSON.stringify({ ...pr, stamp: { epoch: 7, revision: 3 } }))).toBe(
      true,
    );
    expect(epochOf(pr)).toBe(7);
    let sent = -1;
    await enqueue(pr, {
      intent: {
        scope: "head",
        revs: { base: "base", head: "head" },
        headRevs: { base: "base", head: "head" },
        change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
        seq: 1,
      },
      send: async (_op, epoch) => {
        sent = epoch;
        return {};
      },
      landed: () => {},
    });
    expect(sent).toBe(7);
  });
});
