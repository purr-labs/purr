import type {
  ChangedSinceReviewEntry,
  FileView,
  RemovalItem,
  SessionPayload,
} from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeFile, makeSession } from "../test/fixtures.tsx";
import {
  directoryOf,
  fileFilter,
  fileInScope,
  flatFileOrder,
  visibleFiles,
  withDirLabels,
} from "./files.ts";
import { filesUnderDir, underDir } from "./folderView.ts";
import { goneEntry, listedFiles } from "./goneFiles.ts";
import { goneFileId, goneKey, isGoneKey, shownPath } from "./gonePath.ts";
import { buildTree, summarizeFiles, visibleFilesInTree } from "./tree.ts";

const item = (id: string, left: number): RemovalItem => ({
  id,
  version: "v1",
  kind: "removed",
  count: left,
  left,
  done: [],
  firstLine: "gone()",
  placements: [],
});

const entry = (
  path: string,
  overrides: Partial<ChangedSinceReviewEntry> = {},
): ChangedSinceReviewEntry => ({
  path,
  headPath: null,
  status: "removed",
  lines: 3,
  groups: [],
  fileId: `id:${path}`,
  items: [item(`${path}#1`, 2), item(`${path}#2`, 1)],
  ...overrides,
});

const sessionWith = (
  paths: string[],
  changedSinceReview: ChangedSinceReviewEntry[],
): SessionPayload => {
  const base = makeSession({ headFiles: paths.map((path) => makeFile(path)) });
  return { ...base, summary: { ...base.summary, changedSinceReview } };
};

const listed = (
  session: SessionPayload,
  scope: string,
  showsRemovals: (path: string) => boolean,
): FileView[] => listedFiles(session, scope, session.summary.changedSinceReview, showsRemovals);

const always = (): boolean => true;
const never = (): boolean => false;
const shown = (files: readonly { path: string }[]): string[] =>
  files.map(({ path }) => shownPath(path));

describe("a gone file's key", () => {
  it("names the file and its path, and is no path git can have", () => {
    const key = goneKey({ fileId: "a/b c", path: "src/lib/legacy.ts" });
    expect(key.startsWith("/")).toBe(true);
    expect(isGoneKey(key)).toBe(true);
    expect(shownPath(key)).toBe("src/lib/legacy.ts");
    expect(goneFileId(key)).toBe("a/b c");
  });

  it("is in the folder the file was in", () => {
    const key = goneKey({ fileId: "a/b c", path: "src/lib/legacy.ts" });
    expect(directoryOf(key)).toBe("src/lib");
    expect(underDir(key, "src/lib")).toBe(true);
    expect(underDir(key, "gone")).toBe(false);
  });

  it("leaves a path as it is", () => {
    expect(isGoneKey("src/a.ts")).toBe(false);
    expect(shownPath("src/a.ts")).toBe("src/a.ts");
    expect(goneFileId("src/a.ts")).toBeNull();
  });
});

describe("listedFiles", () => {
  it("lists a file All changes no longer has at its place in path order", () => {
    const session = sessionWith(["src/a.ts", "src/z.ts"], [entry("src/legacy.ts")]);
    const files = listed(session, "head", always);
    expect(shown(files)).toEqual(["src/a.ts", "src/legacy.ts", "src/z.ts"]);
    expect(files[1]).toMatchObject({
      path: goneKey({ fileId: "id:src/legacy.ts", path: "src/legacy.ts" }),
      status: "removed",
      reviewed: false,
      additions: 0,
      deletions: 3,
      coverage: { covered: 0, total: 0, outstanding: 3 },
    });
  });

  it("lists nothing more while removed lines are hidden, in another scope, or for a listed file", () => {
    const session = sessionWith(
      ["src/a.ts"],
      [entry("src/legacy.ts"), entry("src/a.ts", { headPath: "src/a.ts" })],
    );
    expect(listed(session, "head", never)).toBe(session.headFiles);
    expect(shown(listed(session, "head", always))).toEqual(["src/a.ts", "src/legacy.ts"]);
    expect(listed(session, "abc", always)).toEqual([]);
  });

  it("asks for each file by its key", () => {
    const session = sessionWith(["m.ts"], [entry("a.ts"), entry("b.ts")]);
    const only = goneKey({ fileId: "id:b.ts", path: "b.ts" });
    expect(shown(listed(session, "head", (path) => path === only))).toEqual(["b.ts", "m.ts"]);
  });

  it("answers the same list for the same session", () => {
    const session = sessionWith(["m.ts"], [entry("a.ts")]);
    expect(listed(session, "head", always)).toBe(listed(session, "head", always));
  });

  it("keeps two files of one name apart, after the one that has the name now", () => {
    const old = entry("src/a.ts", { fileId: "one" });
    const older = entry("src/a.ts", { fileId: "two", items: [item("x", 7)] });
    const session = sessionWith(["src/a.ts", "src/b.ts"], [old, older]);
    const files = listed(session, "head", always);
    expect(files.map(({ path }) => path)).toEqual([
      "src/a.ts",
      goneKey(old),
      goneKey(older),
      "src/b.ts",
    ]);
    expect(goneEntry(session, goneKey(older))).toBe(older);
    expect(goneEntry(session, "src/a.ts")).toBeNull();
    expect(fileInScope(session, "head", goneKey(old))).toBeNull();
  });
});

describe("the lists drawn from it", () => {
  const session = sessionWith(["src/a.ts", "web/b.ts"], [entry("src/legacy.ts")]);
  const files = listed(session, "head", always);

  it("filters by the path it had", () => {
    expect(shown(visibleFiles(files, fileFilter("legacy"), false))).toEqual(["src/legacy.ts"]);
    expect(visibleFiles(files, fileFilter("gone"), false)).toEqual([]);
  });

  it("groups it with its folder", () => {
    expect(withDirLabels(files).filter(({ kind }) => kind === "dir")).toEqual([
      { kind: "dir", dir: "src" },
      { kind: "dir", dir: "web" },
    ]);
    expect(shown(flatFileOrder(files))).toEqual(["src/a.ts", "src/legacy.ts", "web/b.ts"]);
    expect(shown(filesUnderDir(files, "src"))).toEqual(["src/a.ts", "src/legacy.ts"]);
    const tree = buildTree(files);
    expect(tree.map((node) => (node.kind === "dir" ? node.key : node.file.path))).toEqual([
      "src",
      "web",
    ]);
    expect(shown(visibleFilesInTree(tree, new Set()))).toEqual([
      "src/a.ts",
      "src/legacy.ts",
      "web/b.ts",
    ]);
  });

  it("has the lines known to be gone as deletions, and more to review when some could not be compared", () => {
    const unread = { ...item("u", 1), kind: "unread" as const };
    const gone = entry("src/b.ts", { lines: 4, items: [unread, ...entry("src/b.ts").items] });
    const [file] = listedFiles(sessionWith([], [gone]), "head", [gone], () => true);
    expect([file!.deletions, file!.coverage!.outstanding]).toEqual([3, 4]);
  });

  it("is one more file of its folder to review, and none of its lines are the folder's changes", () => {
    const { fileCount, touchedCount, churn } = summarizeFiles(filesUnderDir(files, "src"));
    const without = summarizeFiles(session.headFiles.slice(0, 1));
    expect(fileCount).toBe(2);
    expect(touchedCount).toBe(1);
    expect(churn).toEqual(without.churn);
  });
});
