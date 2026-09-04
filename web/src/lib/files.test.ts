import { describe, expect, it } from "vitest";
import type { FileView } from "@purr/api-types";

import { directoryOf, matchesPathQuery, visibleFiles, withDirLabels } from "./files.ts";

const file = (path: string, reviewed = false): FileView => ({
  status: "modified",
  oldPath: path,
  path,
  blob: `blob-${path}`,
  reviewed,
  additions: 0,
  deletions: 0,
  generated: false,
});

describe("directoryOf", () => {
  it("returns the empty string for root files", () => {
    expect(directoryOf("README.md")).toBe("");
  });

  it("returns the joined parent directories", () => {
    expect(directoryOf("src/lib/files.ts")).toBe("src/lib");
  });
});

describe("matchesPathQuery", () => {
  const path = "src/common/Actions.tsx";

  it("matches an empty query", () => {
    expect(matchesPathQuery(path, "")).toBe(true);
    expect(matchesPathQuery(path, "   ")).toBe(true);
  });

  it.each(["s c a", "s/c/a", "s/comm/ac"])("matches the user's example %s", (query) => {
    expect(matchesPathQuery(path, query)).toBe(true);
  });

  it("matches a plain substring anywhere in the path, case-insensitively", () => {
    expect(matchesPathQuery(path, "actions")).toBe(true);
    expect(matchesPathQuery(path, "COMMON")).toBe(true);
    expect(matchesPathQuery(path, "Actions.tsx")).toBe(true);
  });

  it("matches a no-separator query loosely (subsequence) across the whole path", () => {
    expect(matchesPathQuery(path, "srccommonactions")).toBe(true);
    expect(matchesPathQuery(path, "scact")).toBe(true);
  });

  it("requires shards to match segments in order, not merely present", () => {
    // "actions" only occurs in the filename, which is after "common" — reversing
    // the shards means the second one has nowhere left (later-or-same depth) to match.
    expect(matchesPathQuery(path, "actions common")).toBe(false);
  });

  it("requires shards to align to non-decreasing segment depth", () => {
    expect(matchesPathQuery("alpha/beta/gamma.ts", "beta alpha")).toBe(false);
    expect(matchesPathQuery("alpha/beta/gamma.ts", "alpha beta")).toBe(true);
  });

  it("allows the last shard to also match the filename via subsequence, not just substring", () => {
    expect(matchesPathQuery(path, "s/c/a")).toBe(true); // "a" is a subsequence of "Actions.tsx"
    expect(matchesPathQuery(path, "common ac")).toBe(true);
  });

  it("allows two shards to align to the same segment depth", () => {
    expect(matchesPathQuery(path, "src src")).toBe(true);
    expect(matchesPathQuery("src/src/foo.ts", "src/src")).toBe(true);
  });

  it("handles a query for the filename alone", () => {
    expect(matchesPathQuery(path, "Actions.tsx")).toBe(true);
    expect(matchesPathQuery(path, "actions.tsx")).toBe(true);
  });

  it("handles deep paths with several segments", () => {
    const deep = "a/b/c/d/Widget.tsx";
    expect(matchesPathQuery(deep, "a b c d w")).toBe(true);
    expect(matchesPathQuery(deep, "a/b/c/d/widget")).toBe(true);
    expect(matchesPathQuery(deep, "d a")).toBe(false);
  });

  it("collapses a trailing slash to its single shard", () => {
    expect(matchesPathQuery(path, "src/")).toBe(true);
    expect(matchesPathQuery(path, "common/")).toBe(true);
  });

  it("treats repeated whitespace or slashes as one separator", () => {
    expect(matchesPathQuery(path, "s//c  a")).toBe(true);
  });

  it("does not match a shard absent from the path", () => {
    expect(matchesPathQuery(path, "s/z")).toBe(false);
    expect(matchesPathQuery(path, "nope")).toBe(false);
  });
});

describe("visibleFiles", () => {
  const files = [file("src/a.ts", true), file("src/b.ts"), file("web/c.ts")];

  it("filters case-insensitively on the whole path", () => {
    expect(visibleFiles(files, "SRC", false).map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("hides reviewed files when asked", () => {
    expect(visibleFiles(files, "", true).map((entry) => entry.path)).toEqual([
      "src/b.ts",
      "web/c.ts",
    ]);
  });
});

describe("withDirLabels", () => {
  it("labels each run of files sharing a directory", () => {
    const rows = withDirLabels([file("src/a.ts"), file("src/b.ts"), file("README.md")]);
    expect(rows.map((row) => (row.kind === "dir" ? `[${row.dir}]` : row.file.path))).toEqual([
      "[src]",
      "src/a.ts",
      "src/b.ts",
      "[]",
      "README.md",
    ]);
  });

  it("repeats a label when a directory reappears after another", () => {
    const rows = withDirLabels([file("a/x.ts"), file("b/y.ts"), file("a/z.ts")]);
    expect(rows.filter((row) => row.kind === "dir")).toHaveLength(3);
  });
});
