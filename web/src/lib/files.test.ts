import { describe, expect, it } from "vitest";
import type { FileView } from "@purr/api-types";

import { directoryOf, visibleFiles, withDirLabels } from "./files.ts";

const file = (path: string, reviewed = false): FileView => ({
  status: "modified",
  oldPath: path,
  path,
  blob: `blob-${path}`,
  reviewed,
});

describe("directoryOf", () => {
  it("returns the empty string for root files", () => {
    expect(directoryOf("README.md")).toBe("");
  });

  it("returns the joined parent directories", () => {
    expect(directoryOf("src/lib/files.ts")).toBe("src/lib");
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
