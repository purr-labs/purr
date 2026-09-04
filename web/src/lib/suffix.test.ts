import { describe, expect, it } from "vitest";

import {
  DEFAULT_SUFFIX_CAP,
  NO_EXTENSION,
  OTHER_SUFFIX,
  aggregateSuffixes,
  fileSuffix,
} from "./suffix.ts";

// This fixture table is mirrored byte-for-byte in test/suffix.test.ts (the
// server-side implementation), so both are held to the exact same
// expectations. Keep the two files in sync.
const FILE_SUFFIX_CASES: [path: string, expected: string][] = [
  ["src/foo.ts", ".ts"],
  ["README.md", ".md"],
  ["schema.d.ts", ".ts"],
  ["src/widget.test.ts", ".ts"],
  ["src/widget.spec.ts", ".ts"],
  ["archive.tar.gz", ".gz"],
  ["Makefile", NO_EXTENSION],
  [".gitignore", NO_EXTENSION],
  [".env", NO_EXTENSION],
  ["nested/dir/.gitattributes", NO_EXTENSION],
  ["src/Foo.TS", ".ts"],
  ["a/b/c.MD", ".md"],
  ["file.", "."],
  [".env.local", ".local"],
  ["a.b/file", NO_EXTENSION],
];

describe("fileSuffix", () => {
  it("lowercases the final suffix and handles compound suffixes / no-extension files", () => {
    for (const [path, expected] of FILE_SUFFIX_CASES) {
      expect(fileSuffix(path), `fileSuffix(${path})`).toBe(expected);
    }
  });
});

describe("aggregateSuffixes", () => {
  it("groups by suffix, summing files and churn", () => {
    const files = [
      { path: "src/a.ts", additions: 10, deletions: 2 },
      { path: "src/b.ts", additions: 5, deletions: 1 },
      { path: "README.md", additions: 3, deletions: 0 },
    ];
    expect(aggregateSuffixes(files)).toEqual([
      { ext: ".ts", files: 2, additions: 15, deletions: 3 },
      { ext: ".md", files: 1, additions: 3, deletions: 0 },
    ]);
  });

  it("sorts by total churn descending, ties by extension name", () => {
    const files = [
      { path: "a.md", additions: 1, deletions: 0 },
      { path: "b.ts", additions: 1, deletions: 0 },
      { path: "c.go", additions: 100, deletions: 0 },
    ];
    const result = aggregateSuffixes(files);
    expect(result.map((entry) => entry.ext)).toEqual([".go", ".md", ".ts"]);
  });

  it("caps distinct suffixes and rolls the remainder into 'other'", () => {
    const files = Array.from({ length: 15 }, (_, i) => ({
      path: `file${i}.ext${i}`,
      additions: 15 - i,
      deletions: 0,
    }));
    const result = aggregateSuffixes(files, DEFAULT_SUFFIX_CAP);
    expect(result).toHaveLength(DEFAULT_SUFFIX_CAP + 1);
    const other = result[result.length - 1];
    expect(other?.ext).toBe(OTHER_SUFFIX);
    expect(other?.files).toBe(3);
    expect(other?.additions).toBe(3 + 2 + 1);
    expect(other?.deletions).toBe(0);
  });

  it("emits no 'other' entry when suffix count is within the cap", () => {
    const files = [
      { path: "a.ts", additions: 1, deletions: 0 },
      { path: "b.md", additions: 1, deletions: 0 },
    ];
    const result = aggregateSuffixes(files, DEFAULT_SUFFIX_CAP);
    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.ext !== OTHER_SUFFIX)).toBe(true);
  });
});
