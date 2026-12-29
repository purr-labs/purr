import { describe, expect, it } from "vitest";
import type { BrowsePrRow } from "@purr/api-types";

import { isSortDirection } from "./files.ts";
import { isSortField, sortRows } from "./prSort.ts";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  locator: `L${overrides.number ?? 1}`,
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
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
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const yours = (you: string[]) => [{ host: "github.com", you }];

describe("sortRows", () => {
  it("sorts by updatedAt, ascending or descending", () => {
    const rows = [
      row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      row({ number: 2, updatedAt: "2026-08-30T00:00:00Z" }),
      row({ number: 3, updatedAt: "2026-08-15T00:00:00Z" }),
    ];
    expect(sortRows(rows, "updated", "asc", []).map((r) => r.number)).toEqual([1, 3, 2]);
    expect(sortRows(rows, "updated", "desc", []).map((r) => r.number)).toEqual([2, 3, 1]);
  });

  it("sorts by createdAt independently of updatedAt", () => {
    const rows = [
      row({ number: 1, createdAt: "2026-08-10T00:00:00Z" }),
      row({ number: 2, createdAt: "2026-08-01T00:00:00Z" }),
    ];
    expect(sortRows(rows, "created", "asc", []).map((r) => r.number)).toEqual([2, 1]);
  });

  it("never mutates the input array", () => {
    const rows = [row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }), row({ number: 2 })];
    const original = [...rows];
    sortRows(rows, "updated", "desc", []);
    expect(rows).toEqual(original);
  });

  // F3: `checks`/`court` are RANKINGS with a real best/worst end, unlike
  // `updated`/`created`'s plain chronology — the design's own default
  // (`desc`) must show the most-urgent row FIRST (failing before green,
  // yours before nobody's), not have that priority inverted by a blanket
  // array reversal. `unknown` is a genuine outlier: it sorts after every
  // KNOWN state in BOTH directions, never jumping to the top just because
  // the direction flipped.
  it("checks: failing first under the default desc — not green (F3)", () => {
    const rows = [
      row({ number: 1, checks: "SUCCESS" }),
      row({ number: 2, checks: "FAILURE" }),
      row({ number: 3, checks: null }),
      row({ number: 4, checks: "PENDING" }),
    ];
    expect(sortRows(rows, "checks", "desc", []).map((r) => r.number)).toEqual([2, 4, 1, 3]);
    // asc is the mirror image on the KNOWN states — success first, pending,
    // then failing — but unknown STAYS last, not first: direction flips
    // which known state leads, never whether unknown leads.
    expect(sortRows(rows, "checks", "asc", []).map((r) => r.number)).toEqual([1, 4, 2, 3]);
  });

  it("checks: two unknowns tie-break by PR number, in either direction", () => {
    const rows = [row({ number: 5, checks: null }), row({ number: 2, checks: null })];
    expect(sortRows(rows, "checks", "desc", []).map((r) => r.number)).toEqual([2, 5]);
    expect(sortRows(rows, "checks", "asc", []).map((r) => r.number)).toEqual([2, 5]);
  });

  it("court: yours first under the default desc, then author before reviewers before nobody (F3)", () => {
    // Under the real `deriveCourt` model (adopted via `browseCourt.ts`), an
    // ordinary OPEN PR is always "author" or "reviewers" court — there is no
    // third "uninvolved" side; "yours" is the orthogonal flag that says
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
    // Row 2 ranks first (yours) under the default desc. Rows 1 and 3 tie on
    // side ("author") and break by updatedAt most-recent-first: row 3
    // (08-05) before row 1 (08-01).
    expect(sortRows(rows, "court", "desc", yours(["viewer"])).map((r) => r.number)).toEqual([
      2, 3, 1,
    ]);
    // asc is the mirror image: nobody's-then-reviewers'-then-author's court
    // leads, "yours" sorts LAST — never above nobody's just because it's
    // "asc". Ties break oldest-first instead.
    expect(sortRows(rows, "court", "asc", yours(["viewer"])).map((r) => r.number)).toEqual([
      1, 3, 2,
    ]);
  });

  it("court: a request to the second identity ranks with yours", () => {
    const rows = [
      row({
        number: 1,
        author: "carol",
        reviewRequests: [{ login: "dave", asCodeOwner: false }],
        updatedAt: "2026-08-10T00:00:00Z",
      }),
      row({
        number: 2,
        author: "carol",
        reviewRequests: [{ login: "hubot", asCodeOwner: false }],
        updatedAt: "2026-08-01T00:00:00Z",
      }),
    ];
    expect(sortRows(rows, "court", "desc", yours(["octo", "hubot"])).map((r) => r.number)).toEqual([
      2, 1,
    ]);
    expect(sortRows(rows, "court", "desc", yours(["octo"])).map((r) => r.number)).toEqual([1, 2]);
  });

  it("court ties break by updatedAt, most-recent-first under desc, oldest-first under asc", () => {
    const rows = [
      row({ number: 1, updatedAt: "2026-08-01T00:00:00Z" }),
      row({ number: 2, updatedAt: "2026-08-20T00:00:00Z" }),
    ];
    // Both land on the same side ("author", R11 — no reviewers requested) for
    // this viewer, so this is purely the tie-break, exercised both ways.
    expect(sortRows(rows, "court", "asc", yours(["nobody"])).map((r) => r.number)).toEqual([1, 2]);
    expect(sortRows(rows, "court", "desc", yours(["nobody"])).map((r) => r.number)).toEqual([2, 1]);
  });
  it("size sorts largest-first under desc, smallest-first under asc, and keeps unknown last in both", () => {
    const rows = [
      row({ number: 1, additions: 50, deletions: 10, changedFiles: 3 }),
      row({ number: 2 }), // unknown size
      row({ number: 3, additions: 400, deletions: 200, changedFiles: 12 }),
      row({ number: 4, additions: 4, deletions: 1, changedFiles: 1 }),
    ];
    expect(sortRows(rows, "size", "desc", []).map((r) => r.number)).toEqual([3, 1, 4, 2]);
    expect(sortRows(rows, "size", "asc", []).map((r) => r.number)).toEqual([4, 1, 3, 2]);
  });

  it("size ties break by changedFiles in the active direction, keeping unknown changedFiles last in both", () => {
    const rows = [
      row({ number: 1, additions: 10, deletions: 10, changedFiles: 2 }),
      row({ number: 2, additions: 15, deletions: 5, changedFiles: 5 }),
      row({ number: 3, additions: 20, deletions: 0 }), // unknown changedFiles
    ];
    expect(sortRows(rows, "size", "desc", []).map((r) => r.number)).toEqual([2, 1, 3]);
    expect(sortRows(rows, "size", "asc", []).map((r) => r.number)).toEqual([1, 2, 3]);
  });
});

describe("param guards", () => {
  it("isSortField accepts only the known values", () => {
    expect(isSortField("updated")).toBe(true);
    expect(isSortField("created")).toBe(true);
    expect(isSortField("court")).toBe(true);
    expect(isSortField("checks")).toBe(true);
    expect(isSortField("size")).toBe(true);
    expect(isSortField("bogus")).toBe(false);
  });

  it("isSortDirection (shared with the file pane) accepts asc/desc", () => {
    expect(isSortDirection("asc")).toBe(true);
    expect(isSortDirection("desc")).toBe(true);
    expect(isSortDirection("bogus")).toBe(false);
  });
});
