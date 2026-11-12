import { describe, expect, it } from "vitest";
import type { FileView } from "@purr/api-types";

import {
  ancestorDirKeys,
  buildTree,
  filePathsInDir,
  summarizeFiles,
  visibleFilesInTree,
  visibleRows,
  type DirNode,
  type TreeNode,
} from "./tree.ts";
import { aggregateSuffixes } from "./suffix.ts";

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

/** Narrows a node to a directory, failing the test with a useful message if it isn't one. */
const asDir = (node: TreeNode): DirNode => {
  if (node.kind !== "dir")
    throw new Error(`expected a directory node, got a file: ${node.file.path}`);
  return node;
};

describe("buildTree", () => {
  it("nests files under their directories, dirs before files, dirs alphabetical", () => {
    const tree = buildTree([file("README.md"), file("src/a.ts"), file("web/b.ts")]);
    expect(tree.map((node) => (node.kind === "dir" ? node.key : node.file.path))).toEqual([
      "src",
      "web",
      "README.md",
    ]);
  });

  it("compresses a single-child directory chain into one node", () => {
    const tree = buildTree([file("src/lib/utils/helpers.ts")]);
    expect(tree).toHaveLength(1);
    const dir = asDir(tree[0]!);
    expect(dir.kind).toBe("dir");
    expect(dir.label).toBe("src/lib/utils");
    expect(dir.key).toBe("src/lib/utils");
    expect(dir.children).toHaveLength(1);
  });

  it("does not compress past a directory with multiple children", () => {
    const tree = buildTree([file("src/lib/a.ts"), file("src/lib/other/b.ts")]);
    const dir = asDir(tree[0]!);
    expect(dir.label).toBe("src/lib");
    expect(dir.children.map((n) => (n.kind === "dir" ? n.key : n.file.path))).toEqual([
      "src/lib/other",
      "src/lib/a.ts",
    ]);
  });

  it("does not compress a directory that itself has files", () => {
    const tree = buildTree([file("src/a.ts"), file("src/lib/b.ts")]);
    const dir = asDir(tree[0]!);
    expect(dir.label).toBe("src");
    expect(dir.children.map((n) => (n.kind === "dir" ? n.key : n.file.path))).toEqual([
      "src/lib",
      "src/a.ts",
    ]);
  });

  it("aggregates file and reviewed counts recursively", () => {
    const tree = buildTree([
      file("src/lib/a.ts", true),
      file("src/lib/b.ts", false),
      file("src/c.ts", true),
    ]);
    const src = asDir(tree[0]!);
    expect(src.key).toBe("src");
    expect(src.fileCount).toBe(3);
    expect(src.reviewedCount).toBe(2);
    const lib = asDir(src.children[0]!);
    expect(lib.key).toBe("src/lib");
    expect(lib.fileCount).toBe(2);
    expect(lib.reviewedCount).toBe(1);
  });

  it("a folder with one counted reviewed file and one nothingToReview file sums to reviewedCount 1 / fileCount 1 and reads done", () => {
    const tree = buildTree([
      file("src/a.ts", true),
      file("src/b.ts", false, { nothingToReview: true }),
    ]);
    const src = asDir(tree[0]!);
    expect(src.fileCount).toBe(1);
    expect(src.reviewedCount).toBe(1);
    expect(src.fileCount > 0 && src.reviewedCount === src.fileCount).toBe(true);
    expect(filePathsInDir(src)).toEqual(["src/a.ts"]);
  });

  it("aggregates a subtree's churn: hand-written and generated sum, recursively", () => {
    const tree = buildTree([
      file("src/lib/a.ts", false, { additions: 3, deletions: 1 }),
      file("src/lib/pnpm-lock.yaml", false, { additions: 10, deletions: 2, generated: true }),
      file("src/c.ts", false, { additions: 5, deletions: 0 }),
    ]);
    const src = asDir(tree[0]!);
    expect(src.churn.handwritten).toEqual({ additions: 8, deletions: 1 }); // a.ts + c.ts
    expect(src.churn.generated.totalFiles).toBe(1);
    expect(src.churn.generated.additions).toBe(10);
    expect(src.churn.generated.files.map((f) => f.path)).toEqual(["src/lib/pnpm-lock.yaml"]);

    const lib = asDir(src.children[0]!);
    expect(lib.churn.handwritten).toEqual({ additions: 3, deletions: 1 });
    expect(lib.churn.generated.totalFiles).toBe(1);
  });

  it("aggregates a subtree's suffix breakdown from its files, matching a direct aggregateSuffixes call", () => {
    // Same fixture table (path/additions/deletions) as
    // test/review.test.ts's "churnBreakdown splits hand-written from
    // generated files" — mirrored here to cross-check the folder
    // aggregation against a direct `aggregateSuffixes` call over the same
    // flat file list, not just against the server's own computation.
    const files = [
      file("src/app.ts", false, { additions: 1, deletions: 0 }),
      file("src/pnpm-lock.yaml", false, { additions: 2, deletions: 0, generated: true }),
      file("src/override.ts", false, { additions: 1, deletions: 0, generated: true }),
    ];
    const tree = buildTree(files);
    const src = asDir(tree[0]!);
    const expected = aggregateSuffixes(
      files.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    );
    expect(src.churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext))).toEqual(
      expected.toSorted((a, b) => a.ext.localeCompare(b.ext)),
    );
    expect(src.churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext))).toEqual([
      { ext: ".ts", files: 2, additions: 2, deletions: 0 },
      { ext: ".yaml", files: 1, additions: 2, deletions: 0 },
    ]);
  });

  it("recurses the suffix breakdown into subdirectories too", () => {
    const files = [
      file("src/lib/a.ts", false, { additions: 3, deletions: 1 }),
      file("src/lib/README.md", false, { additions: 2, deletions: 0 }),
      file("src/c.ts", false, { additions: 5, deletions: 0 }),
    ];
    const tree = buildTree(files);
    const src = asDir(tree[0]!);
    const lib = asDir(src.children[0]!);
    expect(lib.churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext))).toEqual([
      { ext: ".md", files: 1, additions: 2, deletions: 0 },
      { ext: ".ts", files: 1, additions: 3, deletions: 1 },
    ]);
    // The parent's own breakdown includes src/c.ts too, so ".ts" sums both.
    expect(src.churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext))).toEqual([
      { ext: ".md", files: 1, additions: 2, deletions: 0 },
      { ext: ".ts", files: 2, additions: 8, deletions: 1 },
    ]);
  });

  it("keeps directories alphabetical (default 'path' sort mode)", () => {
    const tree = buildTree([
      file("zzz/small.ts", false, { additions: 1, deletions: 0 }),
      file("aaa/big.ts", false, { additions: 100, deletions: 0 }),
    ]);
    expect(tree.map((node) => asDir(node).key)).toEqual(["aaa", "zzz"]);
  });

  it("orders sibling directories by descending churn total in 'size' sort mode", () => {
    const tree = buildTree(
      [
        file("aaa/small.ts", false, { additions: 1, deletions: 0 }),
        file("zzz/big.ts", false, { additions: 100, deletions: 0 }),
        file("mmm/medium.ts", false, { additions: 10, deletions: 0 }),
      ],
      "size",
    );
    expect(tree.map((node) => asDir(node).key)).toEqual(["zzz", "mmm", "aaa"]);
  });

  it("breaks a churn tie between sibling directories alphabetically in 'size' mode", () => {
    const tree = buildTree(
      [
        file("bbb/x.ts", false, { additions: 5, deletions: 0 }),
        file("aaa/y.ts", false, { additions: 5, deletions: 0 }),
      ],
      "size",
    );
    expect(tree.map((node) => asDir(node).key)).toEqual(["aaa", "bbb"]);
  });

  it("keeps files within a directory in the order they were given (caller pre-sorts by size)", () => {
    // `buildTree` doesn't re-sort files itself — the caller (`sortFiles`/`visibleFiles`)
    // hands it files already in size order, and per-directory order falls out of that
    // because a stable global sort restricted to one directory is still sorted.
    const tree = buildTree(
      [
        file("src/biggest.ts", false, { additions: 100, deletions: 0 }),
        file("src/smallest.ts", false, { additions: 1, deletions: 0 }),
      ],
      "size",
    );
    const src = asDir(tree[0]!);
    expect(src.children.map((n) => (n.kind === "file" ? n.file.path : n.key))).toEqual([
      "src/biggest.ts",
      "src/smallest.ts",
    ]);
  });

  it("reverses sibling directory order in 'path' mode when direction is 'desc'", () => {
    const tree = buildTree([file("aaa/x.ts"), file("zzz/y.ts"), file("mmm/z.ts")], "path", "desc");
    expect(tree.map((node) => asDir(node).key)).toEqual(["zzz", "mmm", "aaa"]);
  });

  it("orders sibling directories ascending by churn total in 'size' mode when direction is 'asc'", () => {
    const tree = buildTree(
      [
        file("aaa/small.ts", false, { additions: 1, deletions: 0 }),
        file("zzz/big.ts", false, { additions: 100, deletions: 0 }),
        file("mmm/medium.ts", false, { additions: 10, deletions: 0 }),
      ],
      "size",
      "asc",
    );
    expect(tree.map((node) => asDir(node).key)).toEqual(["aaa", "mmm", "zzz"]);
  });

  it("omitted direction defaults to 'size' descending / 'path' ascending, matching pre-direction behavior", () => {
    const sizeTree = buildTree(
      [
        file("aaa/small.ts", false, { additions: 1 }),
        file("zzz/big.ts", false, { additions: 100 }),
      ],
      "size",
    );
    expect(sizeTree.map((node) => asDir(node).key)).toEqual(["zzz", "aaa"]);
    const pathTree = buildTree([file("zzz/x.ts"), file("aaa/y.ts")]);
    expect(pathTree.map((node) => asDir(node).key)).toEqual(["aaa", "zzz"]);
  });

  it("orders a folder's generated files by descending churn, across subdirectories", () => {
    const tree = buildTree([
      file("app/dist/small.min.js", false, { additions: 2, deletions: 0, generated: true }),
      file("app/vendor/big.min.js", false, { additions: 500, deletions: 0, generated: true }),
    ]);
    const app = asDir(tree[0]!);
    expect(app.key).toBe("app");
    expect(app.churn.generated.files.map((f) => f.path)).toEqual([
      "app/vendor/big.min.js",
      "app/dist/small.min.js",
    ]);
  });
});

describe("summarizeFiles", () => {
  it("aggregates counted files, touched state, churn, and reviewable paths over an arbitrary file set", () => {
    const summary = summarizeFiles([
      file("src/a.ts", true, { additions: 4, deletions: 1 }),
      file("README.md", false, { additions: 2, deletions: 0, coverage: { covered: 1, total: 2 } }),
      file("pnpm-lock.yaml", false, { additions: 50, deletions: 3, generated: true }),
      file("src/ws.ts", false, { nothingToReview: true }),
    ]);
    expect(summary.fileCount).toBe(3);
    expect(summary.reviewedCount).toBe(1);
    expect(summary.touchedCount).toBe(2);
    expect(summary.paths).toEqual(["src/a.ts", "README.md", "pnpm-lock.yaml"]);
    expect(summary.churn.handwritten).toEqual({ additions: 6, deletions: 1 });
    expect(summary.churn.generated.totalFiles).toBe(1);
    expect(summary.churn.generated.additions).toBe(50);
  });
});

describe("visibleRows", () => {
  const tree = buildTree([file("src/a.ts"), file("src/b.ts"), file("web/c.ts")]);

  it("shows every row when nothing is collapsed", () => {
    const rows = visibleRows(tree, new Set());
    expect(
      rows.map((row) => (row.node.kind === "dir" ? row.node.key : row.node.file.path)),
    ).toEqual(["src", "src/a.ts", "src/b.ts", "web", "web/c.ts"]);
  });

  it("keeps a collapsed directory's own row but skips its descendants", () => {
    const rows = visibleRows(tree, new Set(["src"]));
    expect(
      rows.map((row) => (row.node.kind === "dir" ? row.node.key : row.node.file.path)),
    ).toEqual(["src", "web", "web/c.ts"]);
  });

  it("ignores collapse state when expandAll is set (filtering)", () => {
    const rows = visibleRows(tree, new Set(["src"]), true);
    expect(
      rows.map((row) => (row.node.kind === "dir" ? row.node.key : row.node.file.path)),
    ).toEqual(["src", "src/a.ts", "src/b.ts", "web", "web/c.ts"]);
  });

  it("indents rows by depth", () => {
    const rows = visibleRows(tree, new Set());
    const depths = new Map(
      rows.map((row) => [row.node.kind === "dir" ? row.node.key : row.node.file.path, row.depth]),
    );
    expect(depths.get("src")).toBe(0);
    expect(depths.get("src/a.ts")).toBe(1);
  });
});

describe("visibleFilesInTree", () => {
  const tree = buildTree([file("src/a.ts"), file("src/b.ts"), file("web/c.ts"), file("web/d.ts")]);

  it("lists files in tree order when nothing is collapsed", () => {
    expect(visibleFilesInTree(tree, new Set()).map((f) => f.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "web/c.ts",
      "web/d.ts",
    ]);
  });

  it("skips files inside a collapsed directory — j/k traversal order", () => {
    expect(visibleFilesInTree(tree, new Set(["src"])).map((f) => f.path)).toEqual([
      "web/c.ts",
      "web/d.ts",
    ]);
  });

  it("includes everything when expandAll is set regardless of collapse state", () => {
    expect(visibleFilesInTree(tree, new Set(["src", "web"]), true).map((f) => f.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "web/c.ts",
      "web/d.ts",
    ]);
  });
});

describe("ancestorDirKeys", () => {
  const tree = buildTree([
    file("src/lib/utils/a.ts"),
    file("src/lib/utils/b.ts"),
    file("web/c.ts"),
  ]);

  it("returns the compressed ancestor keys, root to leaf", () => {
    expect(ancestorDirKeys(tree, "src/lib/utils/a.ts")).toEqual(["src/lib/utils"]);
  });

  it("returns an empty list for a root-level file", () => {
    const rootTree = buildTree([file("README.md")]);
    expect(ancestorDirKeys(rootTree, "README.md")).toEqual([]);
  });

  it("returns null for a path not in the tree", () => {
    expect(ancestorDirKeys(tree, "nope.ts")).toBeNull();
  });
});

describe("filePathsInDir", () => {
  it("collects every file directly under the directory", () => {
    const tree = buildTree([file("src/a.ts"), file("src/b.ts"), file("web/c.ts")]);
    const src = asDir(tree[0]!);
    expect(src.key).toBe("src");
    expect(filePathsInDir(src)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("recurses into nested subdirectories, matching the node's own fileCount", () => {
    const tree = buildTree([
      file("src/a.ts"),
      file("src/lib/b.ts"),
      file("src/lib/deep/c.ts"),
      file("web/d.ts"),
    ]);
    const src = asDir(tree[0]!);
    expect(src.key).toBe("src");
    const paths = filePathsInDir(src);
    expect(paths).toHaveLength(src.fileCount);
    expect(paths).toEqual(
      expect.arrayContaining(["src/a.ts", "src/lib/b.ts", "src/lib/deep/c.ts"]),
    );
    expect(paths).not.toContain("web/d.ts");
  });

  it("returns an empty list for a directory with no files (defensive — buildTree never emits one)", () => {
    const emptyDir: DirNode = {
      kind: "dir",
      key: "empty",
      label: "empty",
      children: [],
      fileCount: 0,
      reviewedCount: 0,
      touchedCount: 0,
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    };
    expect(filePathsInDir(emptyDir)).toEqual([]);
  });
});
