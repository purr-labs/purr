import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SUFFIX_CAP,
  NO_EXTENSION,
  OTHER_SUFFIX,
  aggregateSuffixes,
  fileSuffix,
} from "../src/suffix.ts";

// This fixture table is mirrored byte-for-byte in
// web/src/lib/suffix.test.ts, so both implementations of `fileSuffix` are
// held to the exact same expectations. Keep the two files in sync.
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

void test("fileSuffix: lowercase final suffix, compound-suffix and no-extension handling", () => {
  for (const [path, expected] of FILE_SUFFIX_CASES) {
    assert.equal(fileSuffix(path), expected, `fileSuffix(${path})`);
  }
});

void test("aggregateSuffixes: groups by suffix, summing files and churn", () => {
  const files = [
    { path: "src/a.ts", additions: 10, deletions: 2 },
    { path: "src/b.ts", additions: 5, deletions: 1 },
    { path: "README.md", additions: 3, deletions: 0 },
  ];
  const result = aggregateSuffixes(files);
  assert.deepEqual(result, [
    { ext: ".ts", files: 2, additions: 15, deletions: 3 },
    { ext: ".md", files: 1, additions: 3, deletions: 0 },
  ]);
});

void test("aggregateSuffixes: sorts by total churn descending, ties by extension name", () => {
  const files = [
    { path: "a.md", additions: 1, deletions: 0 },
    { path: "b.ts", additions: 1, deletions: 0 },
    { path: "c.go", additions: 100, deletions: 0 },
  ];
  const result = aggregateSuffixes(files);
  assert.deepEqual(
    result.map((entry) => entry.ext),
    [".go", ".md", ".ts"],
  );
});

void test("aggregateSuffixes: caps distinct suffixes and rolls the remainder into 'other'", () => {
  // 15 distinct single-file extensions, decreasing churn so ordering is
  // deterministic; the default cap of 12 keeps the top 12 and rolls up the
  // last 3 into one "other" entry.
  const files = Array.from({ length: 15 }, (_, i) => ({
    path: `file${i}.ext${i}`,
    additions: 15 - i,
    deletions: 0,
  }));
  const result = aggregateSuffixes(files, DEFAULT_SUFFIX_CAP);
  assert.equal(result.length, DEFAULT_SUFFIX_CAP + 1);
  const other = result[result.length - 1];
  assert.equal(other?.ext, OTHER_SUFFIX);
  assert.equal(other?.files, 3);
  // additions for the rolled-up 3 lowest-churn files: file12(3) + file13(2) + file14(1)
  assert.equal(other?.additions, 3 + 2 + 1);
  assert.equal(other?.deletions, 0);
});

void test("aggregateSuffixes: no 'other' entry when suffix count is within the cap", () => {
  const files = [
    { path: "a.ts", additions: 1, deletions: 0 },
    { path: "b.md", additions: 1, deletions: 0 },
  ];
  const result = aggregateSuffixes(files, DEFAULT_SUFFIX_CAP);
  assert.equal(result.length, 2);
  assert.ok(result.every((entry) => entry.ext !== OTHER_SUFFIX));
});
