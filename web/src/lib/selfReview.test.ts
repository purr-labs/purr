import { describe, expect, it } from "vitest";
import { eventBlockedReason } from "./selfReview.ts";

describe("eventBlockedReason", () => {
  it("never blocks COMMENT even when viewer is the author", () => {
    expect(eventBlockedReason("alice", "alice", "COMMENT")).toBeNull();
  });

  it("blocks APPROVE and REQUEST_CHANGES when viewer is author", () => {
    expect(eventBlockedReason("alice", "alice", "APPROVE")).toBe(
      "GitHub does not allow approving your own pull request. Leave a comment review instead.",
    );
    expect(eventBlockedReason("alice", "alice", "REQUEST_CHANGES")).toBe(
      "GitHub does not allow requesting changes on your own pull request. Leave a comment review instead.",
    );
  });

  it("matches logins case-insensitively", () => {
    expect(eventBlockedReason("Alice", "alice", "APPROVE")).toBe(
      "GitHub does not allow approving your own pull request. Leave a comment review instead.",
    );
    expect(eventBlockedReason("alice", "ALICE", "REQUEST_CHANGES")).toBe(
      "GitHub does not allow requesting changes on your own pull request. Leave a comment review instead.",
    );
  });

  it("allows all events when viewer is different from author", () => {
    expect(eventBlockedReason("bob", "alice", "APPROVE")).toBeNull();
    expect(eventBlockedReason("bob", "alice", "REQUEST_CHANGES")).toBeNull();
    expect(eventBlockedReason("bob", "alice", "COMMENT")).toBeNull();
  });

  it("allows all events when viewer is unknown (offline session)", () => {
    expect(eventBlockedReason(null, "alice", "APPROVE")).toBeNull();
    expect(eventBlockedReason(undefined, "alice", "REQUEST_CHANGES")).toBeNull();
  });

  it("allows all events when author is unknown", () => {
    expect(eventBlockedReason("alice", undefined, "APPROVE")).toBeNull();
  });

  it("never blocks when author is a bot even if logins match", () => {
    expect(eventBlockedReason("dependabot", "dependabot", "APPROVE", true)).toBeNull();
    expect(eventBlockedReason("dependabot", "dependabot", "REQUEST_CHANGES", true)).toBeNull();
  });
});
