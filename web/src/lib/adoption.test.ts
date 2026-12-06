import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload } from "@purr/api-types";
import { adopts, SupersededAnswer, type Stamped } from "./adoption.ts";
import { onOwnerChange, resetReviewOwners, seeEpoch } from "./reviewOwners.ts";

describe("adopts truth table", () => {
  const pr: PrRefPayload = {
    locator: "L1",
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
    number: 7,
  };

  beforeEach(() => {
    resetReviewOwners();
  });

  describe("lower epoch never", () => {
    it("never adopts a lower epoch, even with a higher revision", () => {
      seeEpoch(pr, 2);
      const current: Stamped = { stamp: { epoch: 2, revision: 1 } };
      const next: Stamped = { stamp: { epoch: 1, revision: 10 } };
      expect(adopts(pr, current, next)).toBe(false);
    });

    it("never adopts a lower epoch into an empty entry", () => {
      seeEpoch(pr, 2);
      const next: Stamped = { stamp: { epoch: 1, revision: 5 } };
      expect(adopts(pr, undefined, next)).toBe(false);
    });
  });

  describe("higher epoch always and notifies once", () => {
    it("always adopts a higher epoch even with a lower revision, and notifies once", () => {
      seeEpoch(pr, 1);
      const listener = vi.fn();
      onOwnerChange(listener);

      const current: Stamped = { stamp: { epoch: 1, revision: 10 } };
      const next: Stamped = { stamp: { epoch: 2, revision: 1 } };

      expect(adopts(pr, current, next)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(pr, undefined);

      // A second adoption at the same new epoch does not notify again
      const nextAgain: Stamped = { stamp: { epoch: 2, revision: 2 } };
      expect(adopts(pr, next, nextAgain)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  describe("same epoch by revision (equal adopts)", () => {
    it("adopts higher revision in same epoch", () => {
      seeEpoch(pr, 1);
      const current: Stamped = { stamp: { epoch: 1, revision: 5 } };
      const next: Stamped = { stamp: { epoch: 1, revision: 6 } };
      expect(adopts(pr, current, next)).toBe(true);
    });

    it("adopts equal revision in same epoch", () => {
      seeEpoch(pr, 1);
      const current: Stamped = { stamp: { epoch: 1, revision: 5 } };
      const next: Stamped = { stamp: { epoch: 1, revision: 5 } };
      expect(adopts(pr, current, next)).toBe(true);
    });

    it("rejects lower revision in same epoch", () => {
      seeEpoch(pr, 1);
      const current: Stamped = { stamp: { epoch: 1, revision: 5 } };
      const next: Stamped = { stamp: { epoch: 1, revision: 4 } };
      expect(adopts(pr, current, next)).toBe(false);
    });
  });

  describe("complete: false only into an empty entry", () => {
    it("adopts complete: false when current is undefined", () => {
      seeEpoch(pr, 1);
      const next: Stamped = { stamp: { epoch: 1, revision: 1 }, complete: false };
      expect(adopts(pr, undefined, next)).toBe(true);
    });

    it("rejects complete: false when current is defined, even with a higher revision", () => {
      seeEpoch(pr, 1);
      const current: Stamped = { stamp: { epoch: 1, revision: 1 }, complete: true };
      const next: Stamped = { stamp: { epoch: 1, revision: 5 }, complete: false };
      expect(adopts(pr, current, next)).toBe(false);
    });
  });

  describe("empty entry adoption", () => {
    it("adopts into empty entry when epoch is current or higher", () => {
      const next: Stamped = { stamp: { epoch: 1, revision: 1 } };
      expect(adopts(pr, undefined, next)).toBe(true);
    });
  });

  describe("SupersededAnswer", () => {
    it("is an instance of Error with correct name", () => {
      const error = new SupersededAnswer();
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe("SupersededAnswer");
    });
  });
});
