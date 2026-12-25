import type { DiffLine, DiffResponse } from "@purr/api-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryClient } from "../queryClient.ts";
import { diffKey } from "../queries.ts";
import { openSearch, useUi } from "../store.ts";
import { fixtureRef, makeFile, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import { publishReviewModel } from "./reviewModels.ts";
import { publishCollapsedSections } from "./collapsedSections.ts";
import {
  findFilesOf,
  matchExists,
  readFindSources,
  sameSources,
  activeFindPanelId,
  COMMIT_MAIN_PANEL_ID,
  getFindSurface,
  registerFindSurface,
  notifyFindSurface,
  subscribeFindSurfaces,
  type FindSources,
} from "./findSources.ts";

const path = "src/a.ts";
const line = (n: number, text = "needle") => ({
  type: "add" as const,
  text,
  oldNumber: null,
  newNumber: n,
});
const diff = (p = path, lines: DiffLine[] = [line(1)]): DiffResponse => ({
  revs: { left: "base", right: "head" },
  whitespaceOnly: false,
  files: [
    {
      path: p,
      displayPath: p,
      oldPath: p,
      oldBlob: "b",
      newBlob: "h",
      status: "modified",
      binary: false,
      additions: lines.length,
      deletions: 0,
      hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
    },
  ],
});
const setup = (extra = {}) => {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    context: 3,
    hideWhitespace: false,
    path,
    dir: null,
    view: "unified",
    panels: { active: "main", panels: [{ id: "main", path, dir: null }] },
    ...extra,
  });
  seedSession(
    queryClient,
    fixtureRef,
    makeSession({ headFiles: [makeFile(path, { additions: 1 })] }),
  );
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff());
};
const model = (response: ReturnType<typeof diff>, lines: ReturnType<typeof line>[]) => ({
  path,
  revs: response.revs,
  hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
  coverage: { state: "mismatch" as const },
  titlesNew: new Map(),
  titlesOld: new Map(),
  source: { response, file: response.files[0]! },
});

beforeEach(() => queryClient.clear());
afterEach(() => queryClient.clear());

describe("readFindSources", () => {
  it("counts a cached but gated generated file as not loaded", () => {
    setup();
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({ headFiles: [makeFile(path, { generated: true, additions: 1 })] }),
    );
    const s = readFindSources("main");
    expect(s.files[0]!.eligibility).toBe("gated");
    expect(findFilesOf(s).notLoaded).toBe(1);
  });
  it("uses an accepted model's spliced hunks", () => {
    setup();
    const cached = queryClient.getQueryData<DiffResponse>(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
    )!;
    const off = publishReviewModel("main", model(cached, [line(1), line(2)]));
    expect(findFilesOf(readFindSources("main")).files[0]!.hunks[0]!.lines).toHaveLength(2);
    off();
  });
  it("rejects a model whose response is no longer the cached one (stale model rejected)", () => {
    setup();
    const old = queryClient.getQueryData<DiffResponse>(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
    )!;
    const off = publishReviewModel("main", model(old, [line(1), line(2), line(3)]));
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), {
      ...diff(),
      revs: { left: "base", right: "head2" },
    });
    expect(findFilesOf(readFindSources("main")).files[0]!.hunks[0]!.lines).toHaveLength(1);
    off();
  });
  it("excludes manually collapsed folder sections", () => {
    setup({ dir: "", panels: { active: "main", panels: [{ id: "main", path, dir: "" }] } });
    const off = publishCollapsedSections("main", new Set([path]));
    const s = readFindSources("main");
    expect(s.files[0]!.eligibility).toBe("collapsed");
    expect(findFilesOf(s).notLoaded).toBe(1);
    off();
  });
  it("sameSources ignores a coverage-only republication", () => {
    setup();
    const cached = queryClient.getQueryData<DiffResponse>(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
    )!;
    const m = model(cached, [line(1)]);
    const off1 = publishReviewModel("main", m);
    const a = readFindSources("main");
    const off2 = publishReviewModel("main", { ...m, coverage: { state: "mismatch" as const } });
    expect(sameSources(a, readFindSources("main"))).toBe(true);
    off2();
    off1();
  });
  it("matchExists follows the row's text, not just its file", () => {
    setup();
    const target = { section: path, side: "RIGHT" as const, line: 1, start: 0 };
    expect(matchExists(readFindSources("main"), target, "needle")).toBe(true);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
      diff(path, [line(1, "gone")]),
    );
    expect(matchExists(readFindSources("main"), target, "needle")).toBe(false);
  });
  it("matchExists follows the view's cells: a LEFT context cell exists only in split", () => {
    setup({ view: "split" });
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
      diff(path, [{ type: "context" as const, text: "needle", oldNumber: 1, newNumber: 1 }]),
    );
    const target = { section: path, side: "LEFT" as const, line: 1, start: 0 };
    expect(matchExists(readFindSources("main"), target, "needle")).toBe(true);
    useUi.setState({ view: "unified" });
    expect(matchExists(readFindSources("main"), target, "needle")).toBe(false);
  });
  it("a view change is a source change", () => {
    setup();
    const a = readFindSources("main");
    useUi.setState({ view: "split" });
    expect(sameSources(a, readFindSources("main"))).toBe(false);
  });

  it("uses renderedFind in sameSources and matchExists so rendered text offsets validate pending reveals", () => {
    const mdPath = "docs/guide.md";
    setup({
      path: mdPath,
      panels: { active: "main", panels: [{ id: "main", path: mdPath, dir: null }] },
    });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({ headFiles: [makeFile(mdPath, { additions: 1 })] }),
    );
    const mdDiff = diff(mdPath, [line(1, "**bold text**")]);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", mdDiff.files[0]!.path!, 3, false),
      mdDiff,
    );

    const renderedCells = [[{ side: "RIGHT" as const, line: 1, text: "bold text" }]];
    const renderedKeys = new Map([["RIGHT:1", 0]]);
    const renderedFind = {
      unified: { cells: renderedCells, keys: renderedKeys },
      split: { cells: renderedCells, keys: renderedKeys },
    };

    const off = publishReviewModel("main", {
      ...model(mdDiff, [line(1, "**bold text**")]),
      path: mdPath,
      renderedFind,
    });

    const renderedSources = readFindSources("main");
    // Rendered text starts "bold text" at offset 0 (raw text has "**" so it starts at 2)
    expect(
      matchExists(
        renderedSources,
        { section: mdPath, side: "RIGHT", line: 1, start: 0 },
        "bold text",
      ),
    ).toBe(true);
    expect(
      matchExists(
        renderedSources,
        { section: mdPath, side: "RIGHT", line: 1, start: 2 },
        "bold text",
      ),
    ).toBe(false);

    // Toggling to Raw changes sources and validates raw offset 2
    useUi.setState({ markdownDiffMode: "raw" });
    const rawSources = readFindSources("main");
    expect(sameSources(renderedSources, rawSources)).toBe(false);
    expect(
      matchExists(rawSources, { section: mdPath, side: "RIGHT", line: 1, start: 2 }, "bold text"),
    ).toBe(true);
    off();
  });

  it("rejects line-break queries in matchExists on rendered multiline paragraph text", () => {
    const mdPath = "docs/guide.md";
    setup({
      path: mdPath,
      panels: { active: "main", panels: [{ id: "main", path: mdPath, dir: null }] },
    });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({ headFiles: [makeFile(mdPath, { additions: 2 })] }),
    );
    const mdDiff = diff(mdPath, [line(1, "**foo**"), line(2, "bar")]);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", mdDiff.files[0]!.path!, 3, false),
      mdDiff,
    );

    const renderedCells = [[{ side: "RIGHT" as const, line: 1, text: "foo\nbar" }]];
    const renderedKeys = new Map([
      ["RIGHT:1", 0],
      ["RIGHT:2", 0],
    ]);
    const off = publishReviewModel("main", {
      ...model(mdDiff, [line(1, "**foo**"), line(2, "bar")]),
      path: mdPath,
      renderedFind: {
        unified: { cells: renderedCells, keys: renderedKeys },
        split: { cells: renderedCells, keys: renderedKeys },
      },
    });

    const sources = readFindSources("main");
    expect(
      matchExists(sources, { section: mdPath, side: "RIGHT", line: 1, start: 0 }, "/foo\\nbar/"),
    ).toBe(false);
    expect(
      matchExists(sources, { section: mdPath, side: "RIGHT", line: 1, start: 0 }, "foo\nbar"),
    ).toBe(false);
    expect(
      matchExists(sources, { section: mdPath, side: "RIGHT", line: 1, start: 0 }, "/foo\\s+bar/"),
    ).toBe(true);
    off();
  });
});

it("compares blob sources by identity and validates RIGHT cells from their lines", () => {
  const blob = {
    owner: "octo",
    repo: "purr",
    rev: "abc",
    oid: "blob",
    path: "a.ts",
    content: "needle",
    lines: ["needle"],
    totalLines: 1,
    binary: false,
    size: 6,
  };
  const sources: FindSources = {
    view: "split",
    files: [
      {
        path: "a.ts",
        blob,
        eligibility: "loaded",
        response: null,
        file: null,
        hunks: null,
        whitespace: undefined,
      },
    ],
  };
  expect(findFilesOf(sources).files[0]!.lines).toBe(blob.lines);
  expect(findFilesOf(sources).notLoaded).toBe(0);
  expect(
    matchExists(sources, { section: "a.ts", side: "RIGHT", line: 1, start: 0 }, "needle"),
  ).toBe(true);
  expect(matchExists(sources, { section: "a.ts", side: "LEFT", line: 1, start: 0 }, "needle")).toBe(
    false,
  );
  expect(
    sameSources(sources, { ...sources, files: [{ ...sources.files[0]!, blob: { ...blob } }] }),
  ).toBe(false);
});

it("routes commit and blob surfaces and withdraws only the matching registration", () => {
  resetUi({ pr: null, activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "commit" } });
  let changes = 0;
  const unsub = subscribeFindSurfaces(() => {
    changes++;
  });
  const surface = {
    docId: () => "commit",
    activePath: () => "a.ts",
    readSources: (): FindSources => ({ view: "unified", files: [] }),
  };
  const offCommit = registerFindSurface(COMMIT_MAIN_PANEL_ID, surface);
  const oldBlob = registerFindSurface("blob", surface);
  const offBlob = registerFindSurface("blob", { ...surface });
  try {
    expect(activeFindPanelId(useUi.getState())).toBe(COMMIT_MAIN_PANEL_ID);
    useUi.setState({ commitBlobPanelId: "blob", commitActiveSurface: "blob" });
    expect(activeFindPanelId(useUi.getState())).toBe("blob");
    useUi.setState({ commitActiveSurface: "diff" });
    expect(activeFindPanelId(useUi.getState())).toBe(COMMIT_MAIN_PANEL_ID);
    oldBlob();
    expect(getFindSurface("blob")).toBeDefined();
    notifyFindSurface("blob");
    expect(changes).toBe(4);
    openSearch();
    expect(activeFindPanelId(useUi.getState())).toBe(COMMIT_MAIN_PANEL_ID);
    useUi.setState({ activeModal: "settings" });
    expect(activeFindPanelId(useUi.getState())).toBeNull();
  } finally {
    offCommit();
    offBlob();
    unsub();
  }
});
