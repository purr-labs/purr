import { describe, expect, it } from "vitest";
import { buildTree } from "./tree.ts";
import { makeCommit, makeFile, makeLastReview, makeSession } from "../test/fixtures.tsx";
import {
  axesLabel,
  folderOf,
  MODES,
  pathMenuEntries,
  revisionMenuEntries,
  queryProblemText,
  searchStatus,
  summaryText,
} from "./searchSheet.ts";

describe("MODES", () => {
  it("exports diff, context, repo in order", () => {
    expect(MODES).toEqual(["diff", "context", "repo"]);
  });
});

describe("folderOf", () => {
  it("returns empty string for null", () => {
    expect(folderOf(null)).toBe("");
  });

  it("returns empty string for a root file", () => {
    expect(folderOf("x.ts")).toBe("");
  });

  it("returns parent folder for a nested file", () => {
    expect(folderOf("src/app/x.ts")).toBe("src/app");
  });

  it("returns itself without trailing slash for a folder", () => {
    expect(folderOf("src/app/")).toBe("src/app");
  });
});

describe("pathMenuEntries", () => {
  it("lists ancestors, null ('All files'), and subfolders for a nested path", () => {
    const tree = buildTree([
      makeFile("src/app/x.ts"),
      makeFile("src/app/deep/y.ts"),
      makeFile("src/other/z.ts"),
    ]);
    expect(pathMenuEntries(tree, "src/app/")).toEqual(["src/", null, "src/app/deep/"]);
  });

  it("lists top-level folders with no path", () => {
    const tree = buildTree([
      makeFile("src/app/x.ts"),
      makeFile("src/app/deep/y.ts"),
      makeFile("src/other/z.ts"),
    ]);
    expect(pathMenuEntries(tree, null)).toEqual(["src/"]);
  });

  it("handles compressed chains at root and from parent", () => {
    const tree = buildTree([makeFile("src/app/x.ts"), makeFile("src/app/y.ts")]);
    expect(pathMenuEntries(tree, null)).toEqual(["src/app/"]);
    expect(pathMenuEntries(tree, "src/")).toEqual([null, "src/app/"]);
  });
});

describe("revisionMenuEntries", () => {
  const session = makeSession({
    commits: [
      makeCommit({ oid: "c1oid", subject: "commit one" }),
      makeCommit({ oid: "c2oid", subject: "commit two" }),
    ],
    lastReview: makeLastReview({
      status: "changes",
      reviewedOid: "rev1",
      reviewedShort: "rev1",
    }),
  });

  it("handles head view", () => {
    expect(revisionMenuEntries(session, "head")).toEqual(["head", "since:rev1", "c1oid", "c2oid"]);
  });

  it("puts a range view first", () => {
    expect(revisionMenuEntries(session, "a1..b2")).toEqual([
      "a1..b2",
      "head",
      "since:rev1",
      "c1oid",
      "c2oid",
    ]);
  });

  it("puts a since-scope other than the last review first", () => {
    expect(revisionMenuEntries(session, "since:otheroid")).toEqual([
      "since:otheroid",
      "head",
      "since:rev1",
      "c1oid",
      "c2oid",
    ]);
  });

  it("does not duplicate the last review's since-scope", () => {
    expect(revisionMenuEntries(session, "since:rev1")).toEqual([
      "head",
      "since:rev1",
      "c1oid",
      "c2oid",
    ]);
  });

  it("does not duplicate a commit view", () => {
    expect(revisionMenuEntries(session, "c1oid")).toEqual(["head", "since:rev1", "c1oid", "c2oid"]);
  });
});

describe("axesLabel", () => {
  it("formats with context and path", () => {
    expect(axesLabel("context", 3, "All changes", "src/app/")).toBe(
      "+ context ±3 · All changes · src/app/",
    );
  });

  it("formats without context and with path", () => {
    expect(axesLabel("diff", 0, "All changes", "src/app/")).toBe(
      "changed lines · All changes · src/app/",
    );
  });

  it("formats without context and without path", () => {
    expect(axesLabel("diff", 0, "All changes", null)).toBe("changed lines · All changes");
  });

  it("formats repo mode without path", () => {
    expect(axesLabel("repo", 0, "1 · c1", null)).toBe("whole tree · 1 · c1");
  });
});

describe("summaryText", () => {
  const axes = "changed lines · All changes";

  it("formats 1 match singular", () => {
    expect(summaryText(1, 1, axes)).toBe("1 match · changed lines · All changes");
  });

  it("formats 3 matches plural", () => {
    expect(summaryText(3, 3, axes)).toBe("3 matches · changed lines · All changes");
  });

  it("formats capped matches with the full count", () => {
    expect(summaryText(50, 1234, axes)).toBe(
      "1234 matches — showing the first 50 · changed lines · All changes · narrow it with a folder or a /regex/",
    );
  });

  it("says a search that ran out of time counts only what it found", () => {
    expect(summaryText(50, 1234, axes, true)).toBe(
      "1234 matches before the regex took too long, so the search stopped — showing the first 50 · changed lines · All changes · a simpler regex or a folder may let it finish",
    );
    expect(summaryText(1, 1, axes, true)).toBe(
      "1 match before the regex took too long, so the search stopped · changed lines · All changes · a simpler regex or a folder may let it finish",
    );
  });
});

describe("queryProblemText", () => {
  it("names the line-by-line rule for a line break, with what to do instead", () => {
    expect(queryProblemText({ kind: "line-break" }, "Search")).toEqual({
      label: "Can't match \\n",
      sentence: "Search matches one line at a time, so \\n never matches.",
      hint: "Search for text within a single line.",
    });
    expect(queryProblemText({ kind: "line-break" }, "Find").sentence).toBe(
      "Find matches one line at a time, so \\n never matches.",
    );
  });

  it("gives an invalid regex's reason", () => {
    expect(
      queryProblemText({ kind: "invalid-regex", reason: "Unterminated group" }, "Search"),
    ).toEqual({
      label: "Invalid regex",
      sentence: "Invalid regex: Unterminated group",
    });
  });
});

describe("searchStatus", () => {
  it("returns unsearchable for a query that can't run, whatever the request did", () => {
    expect(
      searchStatus({
        query: "/a\\nb/",
        unsearchable: true,
        isError: true,
        isPending: true,
        stale: false,
        resultCount: 0,
      }),
    ).toBe("unsearchable");
  });

  it("returns idle when query is empty", () => {
    expect(
      searchStatus({
        query: "",
        unsearchable: false,
        isError: false,
        isPending: false,
        stale: false,
        resultCount: 0,
      }),
    ).toBe("idle");
  });

  it("returns failed on error", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: true,
        isPending: false,
        stale: false,
        resultCount: 0,
      }),
    ).toBe("failed");
  });

  it("returns searching when isPending is true", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: false,
        isPending: true,
        stale: false,
        resultCount: 0,
      }),
    ).toBe("searching");
  });

  it("returns searching when stale is true", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: false,
        isPending: false,
        stale: true,
        resultCount: 3,
      }),
    ).toBe("searching");
  });

  it("returns empty when query has zero results", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: false,
        isPending: false,
        stale: false,
        resultCount: 0,
      }),
    ).toBe("empty");
  });

  it("returns results when results exist and not pending/stale", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: false,
        isPending: false,
        stale: false,
        resultCount: 5,
      }),
    ).toBe("results");
  });

  it("returns searching when stale with zero results", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: false,
        isPending: false,
        stale: true,
        resultCount: 0,
      }),
    ).toBe("searching");
  });

  it("returns failed on error even when stale is false and results exist", () => {
    expect(
      searchStatus({
        query: "foo",
        unsearchable: false,
        isError: true,
        isPending: false,
        stale: false,
        resultCount: 3,
      }),
    ).toBe("failed");
  });
});
