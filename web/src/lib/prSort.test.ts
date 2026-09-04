import { describe, expect, it } from "vitest";
import type { BrowsePrRow } from "@purr/api-types";

import { isSortDirection } from "./files.ts";
import { isSortField, sortRows } from "./prSort.ts";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: "x",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

describe("sortRows", () => {
  it("sorts by updatedAt, ascending or descending", () => {
    const rows = [
      row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      row({ number: 2, updatedAt: "2026-08-30T00:00:00Z" }),
      row({ number: 3, updatedAt: "2026-08-15T00:00:00Z" }),
    ];
    expect(sortRows(rows, "updated", "asc", null).map((r) => r.number)).toEqual([1, 3, 2]);
    expect(sortRows(rows, "updated", "desc", null).map((r) => r.number)).toEqual([2, 3, 1]);
  });

  it("sorts by createdAt independently of updatedAt", () => {
    const rows = [
      row({ number: 1, createdAt: "2026-08-10T00:00:00Z" }),
      row({ number: 2, createdAt: "2026-08-01T00:00:00Z" }),
    ];
    expect(sortRows(rows, "created", "asc", null).map((r) => r.number)).toEqual([2, 1]);
  });

  it("never mutates the input array", () => {
    const rows = [row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }), row({ number: 2 })];
    const original = [...rows];
    sortRows(rows, "updated", "desc", null);
    expect(rows).toEqual(original);
  });

  it("checks: failing first, unknown last, regardless of direction's OTHER meaning", () => {
    const rows = [
      row({ number: 1, checks: "SUCCESS" }),
      row({ number: 2, checks: "FAILURE" }),
      row({ number: 3, checks: null }),
      row({ number: 4, checks: "PENDING" }),
    ];
    expect(sortRows(rows, "checks", "asc", null).map((r) => r.number)).toEqual([2, 4, 1, 3]);
    // "desc" is the same comparator reversed, not a second hand-written order.
    expect(sortRows(rows, "checks", "desc", null).map((r) => r.number)).toEqual([3, 1, 4, 2]);
  });

  it("court: yours first, then whoever ELSE's court it is, ties by updatedAt", () => {
    // Under the real `deriveCourt` model (adopted via `browseCourtAdapter`),
    // an ordinary OPEN PR is always "author" or "reviewers" court — there is
    // no third "uninvolved" side; "yours" is the orthogonal flag that says
    // whether the viewer happens to BE that side. A bystander and an
    // already-acted reviewer can therefore land on the SAME side (both
    // "author", here) and tie-break by date, which is exactly what this
    // pins.
    const rows = [
      // author-side, not yours: no reviewers requested/reviewed at all (R11).
      row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      // yours: author facing changes-requested (R4).
      row({
        number: 2,
        author: "viewer",
        latestReviews: [
          { author: "alice", state: "CHANGES_REQUESTED", submittedAt: "2026-08-09T00:00:00Z" },
        ],
        updatedAt: "2026-08-10T00:00:00Z",
      }),
      // author-side, not yours: viewer reviewed (APPROVED), head hasn't
      // moved since — ready to merge (R9), but it's someone ELSE's PR.
      row({
        number: 3,
        author: "someone",
        latestReviews: [
          { author: "viewer", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" },
        ],
        updatedAt: "2026-08-05T00:00:00Z",
      }),
    ];
    // Row 2 ranks first (yours). Rows 1 and 3 tie on side ("author") and
    // break by updatedAt ascending: row 1 (08-01) before row 3 (08-05).
    expect(sortRows(rows, "court", "asc", "viewer").map((r) => r.number)).toEqual([2, 1, 3]);
  });

  it("court ties break by updatedAt, most-recent-first stays consistent under the flip", () => {
    const rows = [
      row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      row({ number: 2, updatedAt: "2026-08-20T00:00:00Z" }),
    ];
    // Both "none" for this viewer — the tiebreak is updatedAt ascending, then
    // reversed for desc, exactly like the plain "updated" sort would.
    expect(sortRows(rows, "court", "asc", "nobody").map((r) => r.number)).toEqual([1, 2]);
    expect(sortRows(rows, "court", "desc", "nobody").map((r) => r.number)).toEqual([2, 1]);
  });
});

describe("param guards", () => {
  it("isSortField accepts only the known values", () => {
    expect(isSortField("updated")).toBe(true);
    expect(isSortField("created")).toBe(true);
    expect(isSortField("court")).toBe(true);
    expect(isSortField("checks")).toBe(true);
    expect(isSortField("bogus")).toBe(false);
  });

  it("isSortDirection (shared with the file pane) accepts asc/desc", () => {
    expect(isSortDirection("asc")).toBe(true);
    expect(isSortDirection("desc")).toBe(true);
    expect(isSortDirection("bogus")).toBe(false);
  });
});
