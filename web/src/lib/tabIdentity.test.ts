// The identity adapters and the newest-wins merge (design §2.1, §5, tests
// 13-16). Pure: every case here is about which source's field survives, which
// is the whole correctness question of the tab-identity layer.

import { describe, expect, it } from "vitest";
import type { BrowsePrRow, PrActivityPayload, PrStack, SearchResultPr } from "@purr/api-types";

import { makeSession } from "../test/fixtures.tsx";
import {
  asPrIdentity,
  identityFromActivity,
  identityFromBrowseRow,
  identityFromSearchHit,
  identityFromSession,
  mergedIntoLabel,
  mergeIdentity,
  overlayLiveActivityOnBrowseRow,
} from "./tabIdentity.ts";

const NOW = Date.parse("2026-09-02T12:00:00Z");

const activityPayload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-02T10:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

const emptyActivity: PrActivityPayload = {
  updatedAt: "",
  headOid: "",
  checksOverall: "none",
  events: [],
};

const browseRow = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
  title: "Rework the gadget rail",
  branch: "feat/gadgets",
  updatedAt: "2026-09-02T09:00:00Z",
  author: "alice",
  isDraft: true,
  source: "search",
  createdAt: "2026-09-01T00:00:00Z",
  headRefName: "feat/gadgets",
  reviewDecision: null,
  checks: null,
  mergeable: "MERGEABLE",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "develop",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

describe("identityFromSession", () => {
  it("maps the session's own PR fields and stamps asOf from the query's fetch time", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        title: "Add widgets to the settings modal",
        author: "alice",
        authorIsBot: false,
        state: "OPEN",
        isDraft: true,
        headRefName: "feat/widgets",
        baseRefName: "main",
      },
    });
    expect(identityFromSession(session, NOW - 60_000)).toEqual({
      title: "Add widgets to the settings modal",
      author: "alice",
      authorIsBot: false,
      state: "OPEN",
      isDraft: true,
      headRefName: "feat/widgets",
      baseRefName: "main",
      additions: 12,
      deletions: 4,
      changedFiles: 2,
      asOf: new Date(NOW - 60_000).toISOString(),
    });
  });

  it("leaves updatedAt absent — a session has no GitHub updatedAt to report", () => {
    expect("updatedAt" in identityFromSession(makeSession(), NOW)).toBe(false);
  });

  it("omits an author the session doesn't know, rather than inventing one", () => {
    const pr = { ...makeSession().pr };
    delete pr.author;
    const identity = identityFromSession(makeSession({ pr }), NOW);
    expect("author" in identity).toBe(false);
    expect("authorIsBot" in identity).toBe(false);
  });
});

describe("identityFromActivity", () => {
  it("is undefined for the untracked (empty) shape — an absence, not an answer", () => {
    expect(identityFromActivity(emptyActivity, NOW)).toBeUndefined();
    expect(identityFromActivity(undefined, NOW)).toBeUndefined();
  });

  it("is undefined for a tracked payload that carries no title", () => {
    expect(identityFromActivity(activityPayload({ prState: "MERGED" }), NOW)).toBeUndefined();
  });

  it("carries title/state/isDraft/updatedAt and NOTHING else the poller can't know", () => {
    expect(
      identityFromActivity(
        activityPayload({ title: "Renamed upstream", prState: "MERGED", isDraft: false }),
        NOW,
      ),
    ).toEqual({
      title: "Renamed upstream",
      state: "MERGED",
      isDraft: false,
      updatedAt: "2026-09-02T10:00:00Z",
      asOf: new Date(NOW).toISOString(),
    });
  });
});

describe("identityFromBrowseRow", () => {
  it("maps title/author/state/isDraft/branch→headRefName/updatedAt", () => {
    expect(identityFromBrowseRow(browseRow(), NOW)).toEqual({
      title: "Rework the gadget rail",
      author: "alice",
      state: "OPEN",
      isDraft: true,
      headRefName: "feat/gadgets",
      baseRefName: "develop",
      updatedAt: "2026-09-02T09:00:00Z",
      asOf: new Date(NOW).toISOString(),
    });
  });

  it("falls back to `branch` for the head ref, and drops an empty base ref", () => {
    const identity = identityFromBrowseRow(
      browseRow({ headRefName: "", branch: "feat/from-branch", baseRefName: "" }),
      NOW,
    );
    expect(identity?.headRefName).toBe("feat/from-branch");
    expect(identity && "baseRefName" in identity).toBe(false);
  });

  it("preserves authorIsBot when present on a browse row", () => {
    const identity = identityFromBrowseRow(
      browseRow({ author: "dependabot", authorIsBot: true }),
      NOW,
    );
    expect(identity?.authorIsBot).toBe(true);
  });

  it("is undefined for a row with no title", () => {
    expect(identityFromBrowseRow(browseRow({ title: "" }), NOW)).toBeUndefined();
  });
});

describe("identityFromSearchHit", () => {
  it("maps what a hit knows, and is undefined without a title", () => {
    const hit: SearchResultPr = {
      locator: "L7",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 7,
      title: "Add widgets",
      branch: "feat/widgets",
      updatedAt: "2026-09-02T08:00:00Z",
      author: "alice",
      isDraft: false,
      source: "search",
    };
    expect(identityFromSearchHit(hit, NOW)).toEqual({
      title: "Add widgets",
      author: "alice",
      isDraft: false,
      headRefName: "feat/widgets",
      updatedAt: "2026-09-02T08:00:00Z",
      asOf: new Date(NOW).toISOString(),
    });
    expect(
      identityFromSearchHit(
        {
          locator: "L7",
          repoPath: "octo/purr",
          repoName: "purr",
          repoOwner: "octo",
          number: 7,
          source: "open",
        },
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe("mergeIdentity", () => {
  const older = {
    title: "Old title",
    author: "alice",
    state: "OPEN" as const,
    asOf: new Date(NOW - 60_000).toISOString(),
  };

  it("a newer `next` overwrites only the fields it carries", () => {
    const merged = mergeIdentity(older, { title: "New title", asOf: new Date(NOW).toISOString() });
    expect(merged).toEqual({
      title: "New title",
      author: "alice",
      state: "OPEN",
      asOf: new Date(NOW).toISOString(),
    });
  });

  it("an OLDER `next` changes nothing, and returns the SAME reference", () => {
    const merged = mergeIdentity(older, {
      title: "Stale title",
      asOf: new Date(NOW - 120_000).toISOString(),
    });
    expect(merged).toBe(older);
  });

  it("a repeat of the same facts at the same asOf is a no-op, by reference", () => {
    // The every-30s-PUT trap: an activity poll reports an unchanged title on
    // every tick, and a new object here would persist the whole map each time.
    expect(mergeIdentity(older, { title: "Old title", asOf: older.asOf })).toBe(older);
  });

  it("a newer asOf alone (same fields) still counts as a confirmation", () => {
    const confirmed = mergeIdentity(older, {
      title: "Old title",
      asOf: new Date(NOW).toISOString(),
    });
    expect(confirmed).not.toBe(older);
    expect(confirmed.asOf).toBe(new Date(NOW).toISOString());
    expect(confirmed.author).toBe("alice");
  });

  it("no existing entry means `next` wins outright", () => {
    const next = { title: "First", asOf: new Date(NOW).toISOString() };
    expect(mergeIdentity(undefined, next)).toBe(next);
  });

  it("a ghost author (null) overwrites a known one, because null is a real answer", () => {
    const merged = mergeIdentity(older, {
      title: "Old title",
      author: null,
      asOf: new Date(NOW).toISOString(),
    });
    expect(merged.author).toBeNull();
  });
});

describe("asPrIdentity", () => {
  it("accepts a full record and round-trips every field", () => {
    const raw = {
      title: "Add widgets",
      author: "alice",
      authorIsBot: false,
      state: "MERGED",
      isDraft: true,
      headRefName: "feat/widgets",
      baseRefName: "main",
      updatedAt: "2026-09-02T09:00:00Z",
      asOf: "2026-09-02T11:00:00Z",
    };
    expect(asPrIdentity(raw)).toEqual(raw);
  });

  it("drops the whole entry without a usable title or asOf", () => {
    expect(asPrIdentity({ asOf: "2026-09-02T11:00:00Z" })).toBeUndefined();
    expect(asPrIdentity({ title: "", asOf: "2026-09-02T11:00:00Z" })).toBeUndefined();
    expect(asPrIdentity({ title: "A", asOf: 12345 })).toBeUndefined();
    expect(asPrIdentity({ title: "A", asOf: "not a date" })).toBeUndefined();
    expect(asPrIdentity("nope")).toBeUndefined();
    expect(asPrIdentity(null)).toBeUndefined();
  });

  it("drops an invalid FIELD, keeping the rest — invalid = absent", () => {
    const identity = asPrIdentity({
      title: "A",
      asOf: "2026-09-02T11:00:00Z",
      state: "OPENED",
      isDraft: "yes",
      author: 7,
      headRefName: "feat/x",
    });
    expect(identity).toEqual({ title: "A", asOf: "2026-09-02T11:00:00Z", headRefName: "feat/x" });
  });

  it("keeps a null author — a ghost account, not a missing field", () => {
    expect(
      asPrIdentity({ title: "A", asOf: "2026-09-02T11:00:00Z", author: null })?.author,
    ).toBeNull();
  });
});

const stack: PrStack = {
  key: "S1",
  number: 131,
  size: 25,
  position: 23,
  baseRefName: "main",
  layers: [
    {
      locator: "L128",
      number: 128,
      position: 23,
      title: "fix(web): open multiline comments",
      state: "OPEN",
      isDraft: true,
      headRefName: "v211/multiline",
    },
  ],
};

describe("identityFromSession", () => {
  it("carries no stack key at all — a session payload does not know", () => {
    expect("stack" in identityFromSession(makeSession(), NOW)).toBe(false);
  });
});

describe("asPrIdentity — stack", () => {
  it("round-trips a full stack object", () => {
    const identity = asPrIdentity({
      title: "fix(web): open multiline comments",
      asOf: "2026-09-15T00:00:00Z",
      stack,
    });
    expect(identity?.stack).toEqual(stack);
  });

  it("keeps an explicit null (not in a stack)", () => {
    const identity = asPrIdentity({
      title: "Solo PR",
      asOf: "2026-09-15T00:00:00Z",
      stack: null,
    });
    expect(identity && "stack" in identity).toBe(true);
    expect(identity?.stack).toBeNull();
  });

  it("drops a malformed stack rather than failing the whole record", () => {
    const identity = asPrIdentity({
      title: "Solo PR",
      asOf: "2026-09-15T00:00:00Z",
      stack: { number: "not-a-number" },
    });
    expect(identity && "stack" in identity).toBe(false);
    expect(identity?.title).toBe("Solo PR");
  });

  it("is absent when the source record has no stack key at all", () => {
    const identity = asPrIdentity({ title: "Solo PR", asOf: "2026-09-15T00:00:00Z" });
    expect(identity && "stack" in identity).toBe(false);
  });
});

describe("mergeIdentity — stack", () => {
  it("a newer answer's stack overwrites an older one, including clearing to null", () => {
    const older = { title: "A", asOf: "2026-09-15T00:00:00Z", stack };
    const merged = mergeIdentity(older, {
      title: "A",
      asOf: "2026-09-15T00:01:00Z",
      stack: null,
    });
    expect(merged.stack).toBeNull();
  });

  it("a next with no stack key leaves the existing stack untouched", () => {
    const older = { title: "A", asOf: "2026-09-15T00:00:00Z", stack };
    const merged = mergeIdentity(older, { title: "A (renamed)", asOf: "2026-09-15T00:01:00Z" });
    expect(merged.stack).toEqual(stack);
  });
});

describe("mergedIntoLabel", () => {
  const merged = {
    merged: { by: "smoke", at: "2026-09-15T00:00:00Z", commitOid: "f".repeat(40), into: "layer-1" },
    closedAt: null,
  };

  it("a stacked PR reports the stack's trunk, not its own base", () => {
    expect(mergedIntoLabel(merged, stack)).toBe(stack.baseRefName);
  });

  it("a non-stacked PR reports lifecycle.merged.into as-is", () => {
    expect(mergedIntoLabel(merged, null)).toBe("layer-1");
    expect(mergedIntoLabel(merged, undefined)).toBe("layer-1");
  });

  it("an unmerged/undefined lifecycle reports null regardless of stack", () => {
    expect(mergedIntoLabel(undefined, stack)).toBeNull();
    expect(mergedIntoLabel({ merged: null, closedAt: null }, stack)).toBeNull();
  });
});

describe("overlayLiveActivityOnBrowseRow", () => {
  it("returns the original row reference when live activity is absent or older than rowsAt", () => {
    const row = browseRow({ checks: "FAILURE", mergeable: "CONFLICTING" });
    expect(overlayLiveActivityOnBrowseRow(row, undefined, NOW)).toBe(row);
    expect(
      overlayLiveActivityOnBrowseRow(
        row,
        activityPayload({ updatedAt: new Date(NOW - 5_000).toISOString(), readyToMerge: true }),
        NOW,
      ),
    ).toBe(row);
  });

  it("promotes fresher readyToMerge activity onto checks and clears stale conflict/queue flags", () => {
    const row = browseRow({
      checks: "FAILURE",
      mergeable: "CONFLICTING",
      inMergeQueue: true,
      autoMergeEnabled: true,
    });
    const next = overlayLiveActivityOnBrowseRow(
      row,
      activityPayload({
        updatedAt: new Date(NOW + 5_000).toISOString(),
        prState: "OPEN",
        isDraft: false,
        checksOverall: "success",
        readyToMerge: true,
      }),
      NOW,
    );
    expect(next.readyToMerge).toBe(true);
    expect(next.checks).toBe("SUCCESS");
    expect(next.mergeable).toBe("MERGEABLE");
    expect(next.inMergeQueue).toBeUndefined();
    expect(next.autoMergeEnabled).toBeUndefined();
  });

  it("resets stale CONFLICTING mergeable and checks when a commit was pushed after rowsAt", () => {
    const row = browseRow({
      checks: "FAILURE",
      mergeable: "CONFLICTING",
      inMergeQueue: true,
    });
    const pushedAt = new Date(NOW + 10_000).toISOString();
    const next = overlayLiveActivityOnBrowseRow(
      row,
      activityPayload({
        updatedAt: pushedAt,
        prState: "OPEN",
        isDraft: false,
        checksOverall: "none",
        events: [{ type: "commits", at: pushedAt, from: "aaa", to: "bbb" }],
      }),
      NOW,
    );
    expect(next.readyToMerge).toBeUndefined();
    expect(next.checks).toBeNull();
    expect(next.mergeable).toBe("UNKNOWN");
    expect(next.inMergeQueue).toBeUndefined();
  });
});
