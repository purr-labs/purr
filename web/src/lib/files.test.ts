import { describe, expect, it } from "vitest";
import type { FileView } from "@purr/api-types";

import {
  compilePathFilter,
  defaultSortDirection,
  directoryOf,
  EMPTY_FILE_FILTER,
  fileFilter,
  flatFileOrder,
  matchesPathQuery,
  matchPathSpans,
  pathFilterError,
  sliceMatchSpans,
  sortFiles,
  visibleFiles,
  withDirLabels,
} from "./files.ts";

const file = (path: string, reviewed = false, overrides: Partial<FileView> = {}): FileView => ({
  status: "modified",
  oldPath: path,
  path,
  blob: `blob-${path}`,
  reviewed,
  additions: 0,
  deletions: 0,
  generated: false,
  ...overrides,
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

  it("respects caseSensitive in fuzzy mode", () => {
    expect(matchesPathQuery(path, { query: "actions", caseSensitive: true })).toBe(false);
    expect(matchesPathQuery(path, { query: "Actions", caseSensitive: true })).toBe(true);
    expect(matchesPathQuery(path, { query: "s/c/a", caseSensitive: true })).toBe(false);
    expect(matchesPathQuery(path, { query: "s/c/A", caseSensitive: true })).toBe(true);
  });

  describe("words with !", () => {
    const paths = [
      "src/agentHostTerminalManager.ts",
      "src/files.ts",
      "src/files.test.ts",
      "test/e2e/files.ts",
      "src/__snapshots__/files.snap",
    ];
    const shown = (query: string, caseSensitive = false): string[] =>
      paths.filter((one) => matchesPathQuery(one, { query, caseSensitive }));

    it("hide the paths that contain the word, not those that have its letters in order", () => {
      expect(matchesPathQuery("src/agentHostTerminalManager.ts", "test")).toBe(false);
      expect(matchesPathQuery("the/last/one.ts", "test")).toBe(true);
      expect(matchesPathQuery("the/last/one.ts", "!test")).toBe(true);
      expect(shown("!test")).toEqual([
        "src/agentHostTerminalManager.ts",
        "src/files.ts",
        "src/__snapshots__/files.snap",
      ]);
    });

    it("keep their slashes", () => {
      expect(shown("!test/e2e")).toEqual(paths.filter((one) => one !== "test/e2e/files.ts"));
    });

    it("work together with each other and with the words to find", () => {
      expect(shown("files !test !snap")).toEqual(["src/files.ts"]);
      expect(shown("!snap src/files !test")).toEqual(["src/files.ts"]);
    });

    it("follow the case rule of the filter", () => {
      expect(shown("!TERMINAL")).not.toContain("src/agentHostTerminalManager.ts");
      expect(shown("!TERMINAL", true)).toContain("src/agentHostTerminalManager.ts");
      expect(shown("!Terminal", true)).not.toContain("src/agentHostTerminalManager.ts");
    });

    it("are nothing without a word", () => {
      expect(shown("!")).toEqual(paths);
      expect(shown("! files.snap")).toEqual(["src/__snapshots__/files.snap"]);
      expect(compilePathFilter("!").active).toBe(false);
    });

    it("say nothing in a regex", () => {
      expect(matchesPathQuery("src/a.ts", { query: "!test", regex: true })).toBe(false);
      expect(matchesPathQuery("a/!test.ts", { query: "!test", regex: true })).toBe(true);
    });

    it("mark only what was found", () => {
      expect(matchPathSpans("src/files.ts", "files !test")).toEqual([{ start: 4, end: 9 }]);
      expect(matchPathSpans("src/files.ts", "!test")).toEqual([]);
      expect(matchPathSpans("src/test.ts", "src !test")).toEqual([]);
    });
  });

  describe("regex mode", () => {
    it("matches unescaped path slashes and anchors case-insensitively by default", () => {
      expect(matchesPathQuery(path, { query: "^src/common/.*\\.tsx$", regex: true })).toBe(true);
      expect(matchesPathQuery(path, { query: "actions\\.tsx$", regex: true })).toBe(true);
      expect(matchesPathQuery(path, { query: "^web/src/", regex: true })).toBe(false);
    });

    it("supports zero-width negative lookaheads for excluding paths", () => {
      expect(
        matchesPathQuery("src/common/Actions.tsx", {
          query: "^(?!test/)(?!.*\\.test\\.tsx?$)",
          regex: true,
        }),
      ).toBe(true);
      expect(
        matchesPathQuery("src/common/Actions.test.tsx", {
          query: "^(?!test/)(?!.*\\.test\\.tsx?$)",
          regex: true,
        }),
      ).toBe(false);
      expect(
        matchesPathQuery("test/files.test.ts", {
          query: "^(?!test/)(?!.*\\.test\\.tsx?$)",
          regex: true,
        }),
      ).toBe(false);
    });

    it("respects caseSensitive when matching regex patterns", () => {
      const pascalComponent = { query: "/[A-Z][^/]*\\.tsx$", regex: true, caseSensitive: true };
      expect(matchesPathQuery("src/common/Actions.tsx", pascalComponent)).toBe(true);
      expect(matchesPathQuery("src/common/actions.tsx", pascalComponent)).toBe(false);
      expect(
        matchesPathQuery("src/common/actions.tsx", {
          query: "/[A-Z][^/]*\\.tsx$",
          regex: true,
          caseSensitive: false,
        }),
      ).toBe(true);
    });

    it("treats an empty regex query as unfiltered, without trimming literal space patterns", () => {
      expect(matchesPathQuery(path, { query: "", regex: true })).toBe(true);
      expect(matchesPathQuery(path, { query: " ", regex: true })).toBe(false);
      expect(matchesPathQuery("docs/My Notes.md", { query: " ", regex: true })).toBe(true);
    });

    it("returns false and reports a syntax error for invalid regex patterns", () => {
      expect(matchesPathQuery(path, { query: "src/(", regex: true })).toBe(false);
      expect(pathFilterError({ query: "src/(", regex: true })).toBeTruthy();
      expect(pathFilterError({ query: "src/(", regex: false })).toBeNull();
      expect(pathFilterError({ query: "", regex: true })).toBeNull();
      expect(pathFilterError({ query: "^src/", regex: true })).toBeNull();
    });
  });
});

const markedPathSpans = (path: string, query: Parameters<typeof matchPathSpans>[1]): string[] =>
  matchPathSpans(path, query).map((s) => `${s.start}:${path.slice(s.start, s.end)}`);

describe("matchPathSpans", () => {
  it("returns empty spans when unfiltered or invalid", () => {
    expect(matchPathSpans("src/common/Actions.tsx", "")).toEqual([]);
    expect(matchPathSpans("src/common/Actions.tsx", "   ")).toEqual([]);
    expect(matchPathSpans("src/common/Actions.tsx", { query: "", regex: true })).toEqual([]);
    expect(matchPathSpans("src/common/Actions.tsx", { query: "(", regex: true })).toEqual([]);
  });

  it("prefers filename substring, then path substring, then filename subsequence, then path subsequence", () => {
    // Filename contiguous substring wins over earlier directory letters:
    expect(markedPathSpans("src/board/foobar.ts", "bar")).toEqual(["13:bar"]);
    expect(markedPathSpans("src/components/Button.ts", "ts")).toEqual(["22:ts"]);
    // Path contiguous substring when filename doesn't contain it:
    expect(markedPathSpans("src/common/Actions.tsx", "common")).toEqual(["4:common"]);
    // Filename subsequence wins over scattering across directory + filename:
    expect(markedPathSpans("src/ab/Button.ts", "btn")).toEqual(["7:B", "9:t", "12:n"]);
    // Full-path subsequence coalesces adjacent characters:
    expect(markedPathSpans("src/common/Actions.tsx", "scact")).toEqual(["0:s", "2:c", "11:Act"]);
  });

  it("aligns multi-shard queries across path segments in order", () => {
    expect(markedPathSpans("src/common/Actions.tsx", "s/c/a")).toEqual(["0:s", "4:c", "11:A"]);
    expect(markedPathSpans("src/common/Actions.tsx", "s/comm/ac")).toEqual([
      "0:s",
      "4:comm",
      "11:Ac",
    ]);
    // Same-segment multi-shard fallback:
    expect(markedPathSpans("src/common/Actions.tsx", "actions tsx")).toEqual([
      "11:Actions",
      "19:tsx",
    ]);
    expect(markedPathSpans("src/common/Actions.tsx", "src src")).toEqual(["0:src"]);
  });

  it("highlights all non-empty regex matches and skips zero-width lookahead matches", () => {
    expect(
      markedPathSpans("web/src/components/Sidebar.tsx", { query: "Sidebar|tsx", regex: true }),
    ).toEqual(["19:Sidebar", "27:tsx"]);
    expect(
      markedPathSpans("web/src/components/Sidebar.tsx", {
        query: "^(?!test/)",
        regex: true,
      }),
    ).toEqual([]);
  });

  it("slices path spans cleanly into directory and basename coordinates", () => {
    const spans = matchPathSpans("src/widget.ts", { query: "src/wid", regex: true });
    expect(sliceMatchSpans(spans, 0, 4)).toEqual([{ start: 0, end: 4 }]);
    expect(sliceMatchSpans(spans, 4, 13)).toEqual([{ start: 0, end: 3 }]);
  });
});

describe("visibleFiles", () => {
  const files = [file("src/a.ts", true), file("src/b.ts"), file("web/c.ts")];

  it("filters case-insensitively on the whole path", () => {
    expect(visibleFiles(files, fileFilter("SRC"), false).map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
  });

  it("hides reviewed files when asked", () => {
    expect(visibleFiles(files, EMPTY_FILE_FILTER, true).map((entry) => entry.path)).toEqual([
      "src/b.ts",
      "web/c.ts",
    ]);
  });

  it("defaults to path order (the incoming order), unaffected by sort mode omission", () => {
    expect(visibleFiles(files, EMPTY_FILE_FILTER, false).map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "web/c.ts",
    ]);
  });

  it("sorts by diff size descending when asked, filter and hide-reviewed still applying", () => {
    const sized = [
      file("a.ts", false, { additions: 1, deletions: 0 }),
      file("b.ts", true, { additions: 10, deletions: 0 }),
      file("c.ts", false, { additions: 5, deletions: 2 }),
    ];
    expect(
      visibleFiles(sized, EMPTY_FILE_FILTER, false, "size").map((entry) => entry.path),
    ).toEqual(["b.ts", "c.ts", "a.ts"]);
    // hide-reviewed drops b.ts before the sort runs, so c.ts leads.
    expect(visibleFiles(sized, EMPTY_FILE_FILTER, true, "size").map((entry) => entry.path)).toEqual(
      ["c.ts", "a.ts"],
    );
  });
});

describe("sortFiles", () => {
  it("leaves path-mode order untouched", () => {
    const files = [file("z.ts", false, { additions: 1 }), file("a.ts", false, { additions: 9 })];
    expect(sortFiles(files, "path")).toEqual(files);
  });

  it("sorts by additions+deletions descending, breaking ties by keeping the original order", () => {
    const tied = file("tied-first.ts", false, { additions: 3, deletions: 2 });
    const alsoTied = file("tied-second.ts", false, { additions: 4, deletions: 1 });
    const biggest = file("biggest.ts", false, { additions: 10, deletions: 0 });
    const smallest = file("smallest.ts", false, { additions: 0, deletions: 1 });
    const sorted = sortFiles([tied, biggest, alsoTied, smallest], "size");
    expect(sorted.map((entry) => entry.path)).toEqual([
      "biggest.ts",
      "tied-first.ts",
      "tied-second.ts",
      "smallest.ts",
    ]);
  });

  it("defaults size to descending and path to ascending", () => {
    expect(defaultSortDirection("size")).toBe("desc");
    expect(defaultSortDirection("path")).toBe("asc");
  });

  it("reverses path order when direction is 'desc'", () => {
    const files = [file("a.ts"), file("b.ts"), file("c.ts")];
    expect(sortFiles(files, "path", "asc").map((entry) => entry.path)).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
    expect(sortFiles(files, "path", "desc").map((entry) => entry.path)).toEqual([
      "c.ts",
      "b.ts",
      "a.ts",
    ]);
  });

  it("flips size order when direction is 'asc', ties still keeping original relative order", () => {
    const small = file("small.ts", false, { additions: 1 });
    const big = file("big.ts", false, { additions: 10 });
    const tiedA = file("tied-a.ts", false, { additions: 5 });
    const tiedB = file("tied-b.ts", false, { additions: 5 });
    const sorted = sortFiles([tiedA, big, tiedB, small], "size", "asc");
    expect(sorted.map((entry) => entry.path)).toEqual([
      "small.ts",
      "tied-a.ts",
      "tied-b.ts",
      "big.ts",
    ]);
  });

  it("size mode's default (omitted) direction stays descending, matching pre-direction behavior", () => {
    const files = [file("a.ts", false, { additions: 1 }), file("b.ts", false, { additions: 5 })];
    expect(sortFiles(files, "size").map((entry) => entry.path)).toEqual(["b.ts", "a.ts"]);
  });
});

describe("flatFileOrder", () => {
  it("matches the incoming order under path sort, where directories are already contiguous", () => {
    const files = [file("a/x.ts"), file("a/y.ts"), file("b/z.ts")];
    expect(flatFileOrder(files).map((entry) => entry.path)).toEqual(["a/x.ts", "a/y.ts", "b/z.ts"]);
  });

  it("follows the grouped (by-directory) render order, not the raw interleaved sort order", () => {
    const files = [
      file("hot/big.ts", false, { additions: 100 }),
      file("cold/small.ts", false, { additions: 1 }),
      file("hot/also-big.ts", false, { additions: 90 }),
    ];
    // Raw size-sort order interleaves hot/cold/hot; the grouped render (and so j/k) keeps
    // both hot/ files together, ordered by hot's first (best-ranked) appearance.
    expect(flatFileOrder(files).map((entry) => entry.path)).toEqual([
      "hot/big.ts",
      "hot/also-big.ts",
      "cold/small.ts",
    ]);
  });

  it("preserves raw sorted order when groupByDirectory is false", () => {
    const files = [
      file("hot/big.ts", false, { additions: 100 }),
      file("cold/small.ts", false, { additions: 1 }),
      file("hot/also-big.ts", false, { additions: 90 }),
    ];
    expect(flatFileOrder(files, false).map((entry) => entry.path)).toEqual([
      "hot/big.ts",
      "cold/small.ts",
      "hot/also-big.ts",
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

  it("groups a directory's files into ONE section, even when another directory's files interleave between them", () => {
    // Regression: interleaved runs (e.g. under size sort) used to get a header per run,
    // so the same directory could appear more than once.
    const rows = withDirLabels([file("a/x.ts"), file("b/y.ts"), file("a/z.ts")]);
    expect(rows.map((row) => (row.kind === "dir" ? `[${row.dir}]` : row.file.path))).toEqual([
      "[a]",
      "a/x.ts",
      "a/z.ts",
      "[b]",
      "b/y.ts",
    ]);
  });

  it("orders sections by each directory's first appearance, so size-sort's hottest directory still leads", () => {
    const rows = withDirLabels([
      file("hot/big.ts", false, { additions: 100 }),
      file("cold/small.ts", false, { additions: 1 }),
      file("hot/also-big.ts", false, { additions: 90 }),
    ]);
    expect(rows.filter((row) => row.kind === "dir").map((row) => row.dir)).toEqual(["hot", "cold"]);
  });

  it("emits only file rows in incoming order without dir headers when groupByDirectory is false", () => {
    const rows = withDirLabels([file("a/x.ts"), file("b/y.ts"), file("a/z.ts")], false);
    expect(rows.map((row) => (row.kind === "dir" ? `[${row.dir}]` : row.file.path))).toEqual([
      "a/x.ts",
      "b/y.ts",
      "a/z.ts",
    ]);
  });

  it("is a no-op under path order, where a directory's files are already contiguous — pins the pre-fix output exactly", () => {
    const rows = withDirLabels([file("a/x.ts"), file("a/y.ts"), file("b/z.ts"), file("README.md")]);
    expect(rows.map((row) => (row.kind === "dir" ? `[${row.dir}]` : row.file.path))).toEqual([
      "[a]",
      "a/x.ts",
      "a/y.ts",
      "[b]",
      "b/z.ts",
      "[]",
      "README.md",
    ]);
  });
});
