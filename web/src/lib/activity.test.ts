import { describe, expect, it } from "vitest";
import type { PrActivityEvent, PrActivityPayload } from "@purr/api-types";

import {
  dotKind,
  eventLine,
  hasUnseenActivity,
  tabActivity,
  tabTooltip,
  unseenEvents,
  type LastSeenMark,
} from "./activity.ts";

const payload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

const mark = (overrides: Partial<LastSeenMark> = {}): LastSeenMark => ({
  seenAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  ...overrides,
});

const commitsEvent = (at: string): PrActivityEvent => ({
  type: "commits",
  at,
  from: "aaa",
  to: "bbb",
});

describe("unseenEvents", () => {
  it("is empty with no mark at all (never seen)", () => {
    const p = payload({ events: [commitsEvent("2026-09-01T01:00:00Z")] });
    expect(unseenEvents(p, undefined)).toEqual([]);
  });

  it("keeps only events strictly after seenAt", () => {
    const before = commitsEvent("2026-08-31T00:00:00Z");
    const after = commitsEvent("2026-09-01T02:00:00Z");
    const p = payload({ events: [after, before] });
    expect(unseenEvents(p, mark({ seenAt: "2026-09-01T00:00:00Z" }))).toEqual([after]);
  });
});

describe("hasUnseenActivity", () => {
  it("is false for a tab never seen (no mark)", () => {
    const p = payload({ events: [commitsEvent("2026-09-01T01:00:00Z")] });
    expect(hasUnseenActivity(p, undefined)).toBe(false);
  });

  it("is true when an event's `at` is after the watermark's seenAt", () => {
    const p = payload({ events: [commitsEvent("2026-09-01T01:00:00Z")] });
    expect(hasUnseenActivity(p, mark({ seenAt: "2026-09-01T00:00:00Z" }))).toBe(true);
  });

  it("is false when every event is at or before the watermark's seenAt", () => {
    const p = payload({ events: [commitsEvent("2026-09-01T00:00:00Z")] });
    expect(hasUnseenActivity(p, mark({ seenAt: "2026-09-01T00:00:00Z" }))).toBe(false);
  });

  it("falls back to updatedAt when the event ring is empty (restarted server)", () => {
    const p = payload({ events: [], updatedAt: "2026-09-01T02:00:00Z" });
    expect(hasUnseenActivity(p, mark({ updatedAt: "2026-09-01T00:00:00Z" }))).toBe(true);
  });

  it("falls back to headOid when the event ring is empty (restarted server)", () => {
    const p = payload({ events: [], headOid: "ccc" });
    expect(hasUnseenActivity(p, mark({ headOid: "aaa" }))).toBe(true);
  });

  it("is false when the fallback fields also match the watermark exactly", () => {
    const p = payload({ events: [] });
    expect(hasUnseenActivity(p, mark())).toBe(false);
  });

  it("an empty headOid (the poller has never observed this PR) is 'no information', never a change", () => {
    // A fresh server restart, or a restored tab whose PR-scoped routes
    // haven't fired since boot: `GET /api/lists/activity` answers an untracked
    // ref with headOid "" (see Poller.activity's empty shape). A mark left
    // over from before the restart carries a real, non-empty headOid — the
    // bug this guards: every such mark used to read as "changed" until the
    // tab was visited once.
    const p = payload({ headOid: "", updatedAt: "", events: [] });
    expect(
      hasUnseenActivity(p, mark({ headOid: "abc123", updatedAt: "2026-09-01T00:00:00Z" })),
    ).toBe(false);
  });

  it("a REAL head move (a non-empty, genuinely different headOid) still counts as unseen", () => {
    // Once the poller actually observes the PR again (the tab was visited,
    // or its own PR-scoped routes fired), a real head move must still light
    // the dot — the empty-headOid guard only suppresses the "no information
    // yet" case, never a genuine change.
    const p = payload({ headOid: "def456", updatedAt: "2026-09-02T00:00:00Z", events: [] });
    expect(
      hasUnseenActivity(p, mark({ headOid: "abc123", updatedAt: "2026-09-01T00:00:00Z" })),
    ).toBe(true);
  });
});

describe("dotKind priority", () => {
  const AT = "2026-09-01T01:00:00Z";

  it("ranks a state event above everything else", () => {
    const events: PrActivityEvent[] = [
      { type: "state", at: AT, from: "OPEN", to: "MERGED" },
      { type: "review", at: AT, login: "carol", state: "CHANGES_REQUESTED" },
    ];
    expect(dotKind(events)).toBe("state");
  });

  it("ranks changes-requested above approved", () => {
    const events: PrActivityEvent[] = [
      { type: "review", at: AT, login: "alice", state: "APPROVED" },
      { type: "review", at: AT, login: "carol", state: "CHANGES_REQUESTED" },
    ];
    expect(dotKind(events)).toBe("changes-requested");
  });

  it("ranks approved above a viewer-targeted review request", () => {
    const events: PrActivityEvent[] = [
      { type: "review_requested", at: AT, login: "me" },
      { type: "review", at: AT, login: "alice", state: "APPROVED" },
    ];
    expect(dotKind(events, "me")).toBe("approved");
  });

  it("only ranks review_requested for the viewer's own login", () => {
    const events: PrActivityEvent[] = [{ type: "review_requested", at: AT, login: "someone-else" }];
    expect(dotKind(events, "me")).toBe("activity");
    expect(dotKind(events, "someone-else")).toBe("review-requested");
  });

  const SEEN_BEFORE = { seenAt: "2000-01-01T00:00:00Z", updatedAt: AT, headOid: "aaa" };

  it("activity dot: review_requested for the second identity, compared case-insensitively", () => {
    const events: PrActivityEvent[] = [{ type: "review_requested", at: AT, login: "HuBot" }];
    expect(dotKind(events, ["octocat", "hubot"])).toBe("review-requested");
    expect(dotKind(events, ["octocat"])).toBe("activity");
    expect(dotKind(events, [])).toBe("activity");
    // The tab's whole dot reads the set too.
    expect(
      tabActivity({ updatedAt: AT, headOid: "aaa", checksOverall: "none", events }, SEEN_BEFORE, [
        "octocat",
        "hubot",
      ]).kind,
    ).toBe("review-requested");
  });

  it("ranks a review_requested above a failing checks run", () => {
    const events: PrActivityEvent[] = [
      { type: "checks", at: AT, from: "running", to: "failure" },
      { type: "review_requested", at: AT, login: "me" },
    ];
    expect(dotKind(events, "me")).toBe("review-requested");
  });

  it("ranks checks failure above commits", () => {
    const events: PrActivityEvent[] = [
      { type: "commits", at: AT, from: "aaa", to: "bbb" },
      { type: "checks", at: AT, from: "running", to: "failure" },
    ];
    expect(dotKind(events)).toBe("checks-failure");
  });

  it("ranks commits above a passing checks run", () => {
    const events: PrActivityEvent[] = [
      { type: "checks", at: AT, from: "running", to: "success" },
      { type: "commits", at: AT, from: "aaa", to: "bbb" },
    ];
    expect(dotKind(events)).toBe("commits");
  });

  it("ranks checks success above a commented review", () => {
    const events: PrActivityEvent[] = [
      { type: "review", at: AT, login: "dave", state: "COMMENTED" },
      { type: "checks", at: AT, from: "running", to: "success" },
    ];
    expect(dotKind(events)).toBe("checks-success");
  });

  it("ranks a commented review above the generic activity bucket", () => {
    const events: PrActivityEvent[] = [
      { type: "activity", at: AT },
      { type: "review", at: AT, login: "dave", state: "COMMENTED" },
    ];
    expect(dotKind(events)).toBe("commented");
  });

  it("a dismissed review falls into the generic activity bucket", () => {
    const events: PrActivityEvent[] = [
      { type: "review", at: AT, login: "carol", state: "DISMISSED" },
    ];
    expect(dotKind(events)).toBe("activity");
  });

  it("returns null for no events", () => {
    expect(dotKind([])).toBeNull();
  });

  it("a retarget event falls into the generic activity bucket", () => {
    expect(
      dotKind([{ type: "retarget", at: "2026-09-01T00:00:00Z", from: "layer-1", to: "main" }]),
    ).toBe("activity");
  });
});

describe("eventLine", () => {
  const now = Date.parse("2026-09-01T01:00:00Z");

  it("formats a commits event with abbreviated oids", () => {
    const line = eventLine(
      { type: "commits", at: "2026-09-01T00:00:00Z", from: "aaaaaaa1234", to: "bbbbbbb5678" },
      now,
    );
    expect(line.mark).toBe("commits");
    expect(line.text).toMatch(/^new commits aaaaaaa → bbbbbbb · /);
  });

  it("formats a changes-requested review", () => {
    const line = eventLine(
      { type: "review", at: "2026-09-01T00:00:00Z", login: "carol", state: "CHANGES_REQUESTED" },
      now,
    );
    expect(line.mark).toBe("changes_requested");
    expect(line.text).toMatch(/^carol requested changes · /);
  });

  it("formats an approved review", () => {
    const line = eventLine(
      { type: "review", at: "2026-09-01T00:00:00Z", login: "alice", state: "APPROVED" },
      now,
    );
    expect(line.mark).toBe("approved");
    expect(line.text).toMatch(/^alice approved · /);
  });

  it("formats an anonymous review with 'someone'", () => {
    const line = eventLine(
      { type: "review", at: "2026-09-01T00:00:00Z", login: null, state: "APPROVED" },
      now,
    );
    expect(line.mark).toBe("approved");
    expect(line.text).toMatch(/^someone approved · /);
  });

  it("formats a checks-failing event", () => {
    const line = eventLine(
      { type: "checks", at: "2026-09-01T00:00:00Z", from: "running", to: "failure" },
      now,
    );
    expect(line.mark).toBe("checks_failure");
    expect(line.text).toMatch(/^checks failing · /);
  });

  it("formats a merged state event", () => {
    const line = eventLine(
      { type: "state", at: "2026-09-01T00:00:00Z", from: "OPEN", to: "MERGED" },
      now,
    );
    expect(line.mark).toBeNull();
    expect(line.text).toMatch(/^merged · /);
  });

  it("formats the generic activity event", () => {
    const line = eventLine({ type: "activity", at: "2026-09-01T00:00:00Z" }, now);
    expect(line.mark).toBe("updated");
    expect(line.text).toMatch(/^updated \(comments or edits\) · /);
  });

  it("formats a retarget event", () => {
    const line = eventLine(
      { type: "retarget", at: "2026-09-01T00:00:00Z", from: "layer-1", to: "main" },
      now,
    );
    expect(line.mark).toBeNull();
    expect(line.text).toMatch(/^retargeted layer-1 → main · /);
  });
});

describe("tabTooltip", () => {
  it("lists unseen events newest-first, capped at 5, with a +N more count", () => {
    const events: PrActivityEvent[] = Array.from({ length: 7 }, (_, i) => ({
      type: "commits" as const,
      at: `2026-09-01T0${i + 1}:00:00Z`,
      from: "aaa",
      to: `head${i}`,
    })).toReversed(); // newest first, matches the poller's own ring order
    const p = payload({ events });
    const { lines, more } = tabTooltip(p, mark({ seenAt: "2026-09-01T00:00:00Z" }));
    expect(lines).toHaveLength(5);
    expect(more).toBe(2);
  });

  it("is empty for a tab with no unseen events", () => {
    const p = payload({ events: [commitsEvent("2026-09-01T00:00:00Z")] });
    const { lines, more } = tabTooltip(p, mark({ seenAt: "2026-09-01T00:00:00Z" }));
    expect(lines).toEqual([]);
    expect(more).toBe(0);
  });
});

describe("queue events (async-merge §3.10)", () => {
  const at = "2026-10-05T12:00:00Z";
  const now = Date.parse(at);
  const base = { queued: false, position: null, autoMerge: false, state: null, entryId: null };
  it("names entering, leaving, position and auto-merge changes", () => {
    // Mark and words together: `queue_in`/`queue_out` render as arrow icons.
    const line = (from: typeof base | object, to: object): string => {
      const queueLine = eventLine(
        { type: "queue", at, from: { ...base, ...from }, to: { ...base, ...to } },
        now,
      );
      return `${queueLine.mark ?? "none"}: ${queueLine.text}`;
    };
    expect(line({}, { queued: true, position: 3 })).toMatch(/^queue_in: added to the merge queue/);
    expect(line({ queued: true, position: 1 }, {})).toMatch(/^queue_out: left the merge queue/);
    expect(line({ queued: true, position: 3 }, { queued: true, position: 2 })).toMatch(
      /^queue_in: merge queue position 2/,
    );
    expect(line({ autoMerge: true }, {})).toMatch(/^none: auto-merge disabled/);
    const queued = { queued: true, position: 1, state: "QUEUED", entryId: "E1" };
    expect(line(queued, { ...queued, state: "MERGEABLE" })).toMatch(
      /^queue_in: merge queue: mergeable/,
    );
    expect(line(queued, { ...queued, entryId: "E2" })).toMatch(
      /^queue_in: re-added to the merge queue/,
    );
  });
});
