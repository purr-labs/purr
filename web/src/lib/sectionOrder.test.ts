import { describe, expect, it } from "vitest";

import type { FileFilter, FileSortMode, SortDirection } from "./files.ts";
import {
  EMPTY_FILE_FILTER,
  fileFilter,
  filesInScope,
  flatFileOrder,
  visibleFiles,
} from "./files.ts";
import { filesUnderDir } from "./folderView.ts";
import { sectionOrder } from "./sectionOrder.ts";
import { makeCommit, makeFile, makeSession } from "../test/fixtures.tsx";

describe("sectionOrder", () => {
  const session = makeSession({
    commits: [
      makeCommit({
        oid: "commit1",
        files: [
          makeFile("src/alpha.ts", { additions: 3, deletions: 1 }),
          makeFile("docs/guide.md", { additions: 15, deletions: 2 }),
          makeFile("root.txt", { additions: 1, deletions: 0, reviewed: true }),
        ],
      }),
    ],
    headFiles: [
      makeFile("src/alpha.ts", { additions: 10, deletions: 5 }),
      makeFile("src/nested/beta.ts", { additions: 100, deletions: 20 }),
      makeFile("docs/guide.md", { additions: 2, deletions: 1 }),
      makeFile("docs/api.md", { additions: 50, deletions: 0, reviewed: true }),
      makeFile("root.txt", { additions: 5, deletions: 5 }),
      makeFile("src/gamma.ts", { additions: 20, deletions: 10 }),
      makeFile("other/zeta.ts", { additions: 80, deletions: 40 }),
    ],
  });

  const sortModes: FileSortMode[] = ["path", "size"];
  const sortDirections: SortDirection[] = ["asc", "desc"];
  const groupByDirs: boolean[] = [true, false];
  const dirs: string[] = ["", "src", "docs"];
  const hideReviewedFlags: boolean[] = [false, true];
  const filters: FileFilter[] = [
    EMPTY_FILE_FILTER,
    fileFilter("alpha"),
    fileFilter("doc"),
    fileFilter("\\.md$", { regex: true }),
  ];
  const scopes: string[] = ["head", session.commits[0]!.oid];

  it("matches the legacy inline expression across all sort, group, and filter combinations", () => {
    for (const scope of scopes) {
      for (const fileSort of sortModes) {
        for (const fileSortDirection of sortDirections) {
          for (const groupByDirectory of groupByDirs) {
            for (const dir of dirs) {
              for (const hideReviewed of hideReviewedFlags) {
                for (const filter of filters) {
                  const opts = {
                    scope,
                    filter,
                    hideReviewed,
                    fileSort,
                    fileSortDirection,
                    groupByDirectory,
                    dir,
                  };

                  const expected = filesUnderDir(
                    flatFileOrder(
                      visibleFiles(
                        filesInScope(session, scope),
                        filter,
                        hideReviewed,
                        fileSort,
                        fileSortDirection,
                      ),
                      groupByDirectory,
                    ),
                    dir,
                  );

                  expect(sectionOrder(session, opts), JSON.stringify(opts)).toEqual(expected);
                }
              }
            }
          }
        }
      }
    }
  });

  it("groups by directory under size-sort so section order agrees with flat view and keyboard navigation", () => {
    const grouped = sectionOrder(session, {
      scope: "head",
      filter: EMPTY_FILE_FILTER,
      hideReviewed: false,
      fileSort: "size",
      fileSortDirection: "desc",
      groupByDirectory: true,
      dir: "",
    });

    const ungrouped = sectionOrder(session, {
      scope: "head",
      filter: EMPTY_FILE_FILTER,
      hideReviewed: false,
      fileSort: "size",
      fileSortDirection: "desc",
      groupByDirectory: false,
      dir: "",
    });

    expect(grouped.map((f) => f.path)).not.toEqual(ungrouped.map((f) => f.path));
    // Both should contain the exact same set of files
    expect(new Set(grouped.map((f) => f.path))).toEqual(new Set(ungrouped.map((f) => f.path)));
  });

  it("filters files under a specified subfolder", () => {
    const srcFilesGrouped = sectionOrder(session, {
      scope: "head",
      filter: EMPTY_FILE_FILTER,
      hideReviewed: false,
      fileSort: "path",
      fileSortDirection: "asc",
      groupByDirectory: true,
      dir: "src",
    });

    expect(srcFilesGrouped.map((f) => f.path)).toEqual([
      "src/alpha.ts",
      "src/gamma.ts",
      "src/nested/beta.ts",
    ]);

    const srcFilesUngrouped = sectionOrder(session, {
      scope: "head",
      filter: EMPTY_FILE_FILTER,
      hideReviewed: false,
      fileSort: "path",
      fileSortDirection: "asc",
      groupByDirectory: false,
      dir: "src",
    });

    expect(srcFilesUngrouped.map((f) => f.path)).toEqual([
      "src/alpha.ts",
      "src/nested/beta.ts",
      "src/gamma.ts",
    ]);
  });

  it("shows the files of a stop in its own order, reviewed ones too, as far as the filter goes", () => {
    const stopPaths = ["root.txt", "docs/api.md", "gone.ts", "src/alpha.ts"];
    const of = (filter: FileFilter): string[] =>
      sectionOrder(session, {
        scope: "head",
        filter,
        hideReviewed: true,
        fileSort: "size",
        fileSortDirection: "desc",
        groupByDirectory: true,
        dir: "",
        stopPaths,
      }).map((file) => file.path);
    expect(of(EMPTY_FILE_FILTER)).toEqual(["root.txt", "docs/api.md", "src/alpha.ts"]);
    expect(of(fileFilter("!docs"))).toEqual(["root.txt", "src/alpha.ts"]);
  });
});
