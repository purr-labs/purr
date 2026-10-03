import { describe, expect, test } from "vitest";

import { contextLabel, provenanceTitle } from "./viewContext.ts";

const c0 = "0".repeat(40);
const c1 = "1".repeat(40);
const c2 = "2".repeat(40);
const commits = [{ oid: c1 }, { oid: c2 }];

describe("contextLabel", () => {
  test("labels contexts", () => {
    expect(contextLabel("all", commits, c0)).toBe("All changes");
    expect(contextLabel(`pair:${c0}..${c1}`, commits, c0)).toBe("commit 1111111");
    expect(contextLabel(`pair:${c1}..${c2}`, commits, c0)).toBe("commit 2222222");
    expect(contextLabel(`pair:${c0}..${c2}`, commits, c0)).toBe("range 0000000..2222222");
    expect(contextLabel(`since:${c0}`, commits, c0)).toBe("changes since review at 0000000");
  });

  test("an unparseable or context-less key reads as an earlier view", () => {
    expect(contextLabel("", commits, c0)).toBe("an earlier view");
    expect(contextLabel("pair:x..y", commits, c0)).toBe("an earlier view");
  });

  test("a merge commit's own context is its commit: its first parent, not the list's previous", () => {
    const c3 = "3".repeat(40);
    // c3 merges c2 into a line whose first parent is c1 (its list neighbour
    // is c2): the server keys its commit view c1..c3.
    const withMerge = [
      { oid: c1, parents: [c0] },
      { oid: c2, parents: [c0] },
      { oid: c3, parents: [c1, c2] },
    ];
    expect(contextLabel(`pair:${c1}..${c3}`, withMerge, c0)).toBe("commit 3333333");
    expect(contextLabel(`pair:${c2}..${c3}`, withMerge, c0)).toBe("range 2222222..3333333");
    expect(contextLabel(`pair:${c0}..${c2}`, withMerge, c0)).toBe("commit 2222222");
  });

  test("a pair whose after is no longer a PR commit is a range no longer in this PR", () => {
    // A record carried across a rewrite keeps the context it was made in
    // (rebase carry-over spec §4.3); its commit is not in the rail.
    const gone = "9".repeat(40);
    expect(contextLabel(`pair:${c1}..${gone}`, commits, c0)).toBe(
      "range 1111111..9999999 (no longer in this PR)",
    );
    expect(contextLabel(`pair:${gone}..${gone.replace(/9/g, "8")}`, commits, c0)).toBe(
      "range 9999999..8888888 (no longer in this PR)",
    );
  });

  test("a pair whose after is a PR commit carries no suffix, even when its before is gone", () => {
    const gone = "9".repeat(40);
    expect(contextLabel(`pair:${gone}..${c2}`, commits, c0)).toBe("range 9999999..2222222");
  });
});

describe("provenanceTitle", () => {
  test("names every owning view, in the order given", () => {
    expect(provenanceTitle(["all", `pair:${c0}..${c1}`], commits, c0)).toBe(
      "Reviewed in All changes and in commit 1111111",
    );
    expect(provenanceTitle([`since:${c0}`], commits, c0)).toBe(
      "Reviewed in changes since review at 0000000",
    );
  });

  test("says nothing it doesn't know: no owners is no title, repeated labels collapse", () => {
    expect(provenanceTitle(undefined, commits, c0)).toBeUndefined();
    expect(provenanceTitle([], commits, c0)).toBeUndefined();
    expect(provenanceTitle(["", "pair:x..y"], commits, c0)).toBe("Reviewed in an earlier view");
  });
});
