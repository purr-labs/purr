import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PrRefPayload } from "@purr/api-types";
import { epochOf, onOwnerChange, resetReviewOwners, seeEpoch } from "./reviewOwners.ts";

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
    expect(listener).toHaveBeenCalledWith(pr);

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
});
