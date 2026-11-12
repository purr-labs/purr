import { describe, expect, it } from "vitest";

import { makeFile, makeSession } from "../test/fixtures.tsx";
import { EMPTY_FILE_FILTER, fileFilter, filesInScope, visibleFiles } from "./files.ts";
import { filesUnderDir, folderViewLabel, underDir } from "./folderView.ts";

describe("underDir", () => {
  it("treats the root as containing everything", () => {
    expect(underDir("README.md", "")).toBe(true);
    expect(underDir("src/a.ts", "")).toBe(true);
  });

  it("matches only real path-segment prefixes", () => {
    expect(underDir("src/a.ts", "src")).toBe(true);
    expect(underDir("src/lib/a.ts", "src")).toBe(true);
    expect(underDir("src/lib/a.ts", "src/lib")).toBe(true);
    expect(underDir("srcfoo/a.ts", "src")).toBe(false);
    expect(underDir("other/src/a.ts", "src")).toBe(false);
  });
});

describe("filesUnderDir", () => {
  const files = [
    makeFile("src/a.ts"),
    makeFile("src/lib/b.ts"),
    makeFile("web/c.ts"),
    makeFile("README.md"),
  ];

  it("keeps the given order and filters by folder", () => {
    expect(filesUnderDir(files, "src").map((file) => file.path)).toEqual([
      "src/a.ts",
      "src/lib/b.ts",
    ]);
    expect(filesUnderDir(files, "").map((file) => file.path)).toEqual(files.map((f) => f.path));
    expect(filesUnderDir(files, "nope")).toEqual([]);
  });

  it("composes with scope + filter + hide-reviewed exactly like the file pane", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true }),
        makeFile("src/lib/b.ts"),
        makeFile("src/lib/match.ts"),
        makeFile("web/match.ts"),
      ],
    });
    const visible = visibleFiles(filesInScope(session, "head"), fileFilter("match"), true);
    // Filter kept only the two "match" files; hide-reviewed dropped a.ts;
    // the folder narrows to src/**.
    expect(filesUnderDir(visible, "src").map((file) => file.path)).toEqual(["src/lib/match.ts"]);
  });

  it("respects a commit scope's own file list", () => {
    const session = makeSession(); // commit c1oid carries only src/widget.ts
    const visible = visibleFiles(filesInScope(session, "c1oid"), EMPTY_FILE_FILTER, false);
    expect(filesUnderDir(visible, "src").map((file) => file.path)).toEqual(["src/widget.ts"]);
    expect(filesUnderDir(visible, "web")).toEqual([]);
  });
});

describe("folderViewLabel", () => {
  it("names the root 'All files' and folders by their path", () => {
    expect(folderViewLabel("")).toBe("All files");
    expect(folderViewLabel("src/lib")).toBe("src/lib");
  });
});
