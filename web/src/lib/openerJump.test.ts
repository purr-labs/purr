import type { DiffFile, DiffHunk } from "@purr/api-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { focusCommitFileLine, selectCommitFile } from "../actions.ts";
import { commitPaneKey, registerPane } from "../navRegistry.ts";
import { resetNav } from "../navTransaction.ts";
import { queryClient } from "../queryClient.ts";
import { goBack, landedOnLine } from "../reviewNavigation.ts";
import { useUi } from "../store.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { nestedFile, nestedHunk, NESTED } from "../test/nestedDiff.ts";
import { decodeHtmlText } from "./markRanges.ts";
import { goToOpener, openerMatches } from "./openerJump.ts";
import { roomFileKey } from "./pinRoom.ts";
import { prReadScope } from "./prRef.ts";
import { COMMIT_MAIN_PANEL_ID, publishReviewModel } from "./reviewModels.ts";
import type { OpenerPiece } from "./threadPlacement.ts";

const PATH = "src/a.ts";
const REVS = { left: "base-sha", right: "head-sha" };
const textOf = (line: number): string => decodeHtmlText(NESTED.RIGHT.lines[line - 1]!);
/** `for (const item of items) {`, above the one hunk. */
const LOOP: OpenerPiece = { side: "RIGHT", line: 4, text: textOf(4) };

let requested: string[];
/** What the server has, by new line; null where it fails. */
let blob: ((line: number) => string) | null;
let held: Promise<void> | null;
let withdraw: (() => void) | null = null;

const show = (
  file: DiffFile = nestedFile(PATH, { hunks: [nestedHunk(19, 23)] }),
  panelId = "main",
): DiffFile => {
  withdraw?.();
  withdraw = publishReviewModel(panelId, {
    path: file.displayPath!,
    revs: REVS,
    hunks: file.hunks,
    coverage: { state: "mismatch" },
    titlesNew: new Map(),
    titlesOld: new Map(),
    source: { response: { files: [file], revs: REVS, whitespaceOnly: false }, file },
  });
  return file;
};
const kept = (file: DiffFile): readonly OpenerPiece[] =>
  useUi.getState().openerPieces[roomFileKey(file)] ?? [];
const COMMIT = {
  repoPath: "octo/purr",
  oid: "c1oid",
  path: PATH,
  tab: "tab-1",
  scope: prReadScope(fixtureRef),
};

beforeEach(() => {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: PATH,
    panels: { active: "main", panels: [{ id: "main", path: PATH, dir: null }] },
  });
  queryClient.clear();
  resetNav();
  requested = [];
  blob = textOf;
  held = null;
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input, "http://purr.test");
    if (!url.pathname.endsWith("/lines")) return new Promise(() => undefined);
    const at = (name: string): string => url.searchParams.get(name)!;
    const [from, to] = [Number(at("from")), Number(at("to"))];
    requested.push(`${at("rev")} ${at("path")} ${from}-${to}`);
    const read = blob;
    await held;
    if (!read) return new Response(JSON.stringify({ error: "no" }), { status: 500 });
    const lines = Array.from({ length: to - from + 1 }, (_, i) => read(from + i));
    return new Response(JSON.stringify({ rev: at("rev"), path: at("path"), from, to, lines }));
  });
});
afterEach(() => {
  withdraw?.();
  withdraw = null;
  resetNav();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("openerMatches", () => {
  const hunks: DiffHunk[] = [nestedHunk(5, 9)];
  it("wants the line's number and its text, on its own side", () => {
    expect(openerMatches({ side: "RIGHT", line: 7, text: textOf(7) }, hunks)).toBe(true);
    expect(openerMatches({ side: "LEFT", line: 7, text: "    {" }, hunks)).toBe(true);
    expect(openerMatches({ side: "LEFT", line: 7, text: textOf(7) }, hunks)).toBe(false);
    expect(openerMatches({ side: "RIGHT", line: 8, text: textOf(7) }, hunks)).toBe(false);
    expect(openerMatches({ side: "RIGHT", line: 4, text: textOf(4) }, hunks)).toBe(false);
  });

  it("reads an old line that only whitespace changed as it was", () => {
    const row = { type: "context", oldNumber: 3, newNumber: 5, text: "  if (a) {" } as const;
    const moved = [
      { header: "", oldStart: 3, newStart: 5, lines: [{ ...row, oldText: "if (a) {" }] },
    ];
    expect(openerMatches({ side: "LEFT", line: 3, text: "if (a) {" }, moved)).toBe(true);
    expect(openerMatches({ side: "RIGHT", line: 5, text: "if (a) {" }, moved)).toBe(false);
  });
});

describe("going to an opener", () => {
  it("goes to one the diff shows and asks for nothing", async () => {
    const file = show(nestedFile(PATH));
    await goToOpener(PATH, { side: "RIGHT", line: 8, text: textOf(8) });
    expect(useUi.getState()).toMatchObject({ path: PATH, focusLine: "RIGHT:8" });
    // Another hunk's, as it was before.
    await goToOpener(PATH, { side: "LEFT", line: 14, text: "" });
    expect(useUi.getState().focusLine).toBe("LEFT:14");
    expect(requested).toEqual([]);
    expect(kept(file)).toEqual([]);
  });

  it("asks once for a hidden one, with three lines each side and none in between", async () => {
    const file = show();
    await goToOpener(PATH, LOOP);
    expect(requested).toEqual(["head-sha src/a.ts 1-7"]);
    expect(kept(file)).toEqual([LOOP]);
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
  });

  it("asks for an old one by the file's new path and number", async () => {
    // Two lines were added above it, in a hunk of their own.
    const added = [1, 2].map((newNumber) => ({
      type: "add" as const,
      oldNumber: null,
      newNumber,
      text: "import x;",
    }));
    const below = nestedHunk(19, 23);
    const file = show(
      nestedFile("src/new.ts", {
        oldPath: "src/old.ts",
        hunks: [
          { header: "", oldStart: 0, newStart: 1, lines: added },
          {
            ...below,
            newStart: 21,
            lines: below.lines.map((row) => ({
              ...row,
              newNumber: row.newNumber === null ? null : row.newNumber + 2,
            })),
          },
        ],
      }),
    );
    useUi.setState({ path: "src/new.ts" });
    blob = (line) => textOf(line - 2);
    await goToOpener("src/new.ts", { ...LOOP, side: "LEFT" });
    expect(requested).toEqual(["head-sha src/new.ts 3-9"]);
    expect(kept(file)).toEqual([{ ...LOOP, side: "LEFT" }]);
    expect(useUi.getState().focusLine).toBe("LEFT:4");
  });

  it("doesn't go to a line that isn't the opener, as when a hidden hunk moved it", async () => {
    const file = show();
    blob = (line) => textOf(line - 1 || 1);
    await goToOpener(PATH, { ...LOOP, side: "LEFT" });
    expect(kept(file)).toEqual([{ ...LOOP, side: "LEFT", failed: true }]);
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("can be asked again after a request failed", async () => {
    const file = show();
    blob = null;
    await goToOpener(PATH, LOOP);
    expect(kept(file)).toEqual([{ ...LOOP, failed: true }]);
    expect(useUi.getState().focusLine).toBeNull();
    blob = textOf;
    await goToOpener(PATH, LOOP);
    expect(requested).toHaveLength(2);
    expect(kept(file)).toEqual([LOOP]);
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
  });

  it.each([
    ["the context changed", () => useUi.setState({ context: 25 })],
    ["the reader left the file", () => useUi.setState({ path: "src/b.ts" })],
    [
      "the file had another version",
      () => show(nestedFile(PATH, { hunks: [nestedHunk(19, 23)], newBlob: "newer-blob" })),
    ],
    ["another jump began", () => void goToOpener(PATH, { ...LOOP, line: 21 })],
  ])("lands nowhere once %s while it loads", async (_what, leave) => {
    for (const answer of [textOf, null]) {
      const file = show();
      blob = answer;
      let release!: () => void;
      held = new Promise((resolve) => {
        release = resolve;
      });
      const going = goToOpener(PATH, LOOP);
      await vi.waitFor(() => expect(requested).not.toEqual([]));
      leave();
      const { focusLine, path } = useUi.getState();
      release();
      await going;
      expect(kept(file)).toEqual([]);
      expect(useUi.getState()).toMatchObject({ focusLine, path });
      queryClient.clear();
      useUi.setState({ path: PATH, context: 3, focusLine: null });
      requested = [];
    }
  });
});

describe("in a commit tab", () => {
  let unregister: () => void;
  /** The line the pane has at its top. */
  let reading: string;
  beforeEach(() => {
    useUi.setState({ activeCommit: COMMIT, commitTabs: [COMMIT] });
    show(nestedFile(PATH), COMMIT_MAIN_PANEL_ID);
    reading = "RIGHT:21";
    unregister = registerPane(commitPaneKey(COMMIT), {
      capture: () => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedSectionPath: null,
        focusedInView: false,
        anchors: [{ key: reading, sectionPath: null, offsetTop: 0 }],
      }),
    });
  });
  afterEach(() => unregister());
  const go = (line: number): Promise<void> =>
    goToOpener(PATH, { side: "RIGHT", line, text: textOf(line) });
  const returns = () => useUi.getState().commitReturns;
  /** Back, to a line the pane has. */
  const back = async (): Promise<void> => {
    await goBack();
    const { flashLine } = useUi.getState();
    if (flashLine) landedOnLine(flashLine);
  };

  it("has Back return to each line that was read, then leave the commit", async () => {
    await go(8);
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:8", activeCommit: COMMIT });
    reading = "LEFT:14";
    await go(5);
    expect(returns()).toEqual([
      { side: "RIGHT", line: 21 },
      { side: "LEFT", line: 14 },
    ]);
    await back();
    expect(useUi.getState()).toMatchObject({ focusLine: "LEFT:14", flashLine: "LEFT:14" });
    await back();
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:21", commitReturns: [] });
    expect(useUi.getState().activeCommit).toBe(COMMIT);
    await goBack();
    expect(useUi.getState().activeCommit).toBeNull();
  });

  it("keeps a line Back couldn't get to, and passes it over until the diff can have it", async () => {
    await go(8);
    reading = "LEFT:14";
    await go(5);
    await goBack();
    expect(useUi.getState().focusLine).toBe("LEFT:14");
    expect(returns()).toHaveLength(2);
    useUi.setState({ context: 25 });
    await goBack();
    expect(useUi.getState().focusLine).toBe("LEFT:14");
    // Nothing has changed since.
    await goBack();
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:21", activeCommit: COMMIT });
    await goBack();
    expect(useUi.getState().activeCommit).toBeNull();
  });

  it("isn't returned to by a jump that lands elsewhere", async () => {
    await go(8);
    landedOnLine("RIGHT:8");
    landedOnLine("RIGHT:21");
    expect(returns()).toEqual([{ side: "RIGHT", line: 21 }]);
  });

  it("goes nowhere else once Back was pressed while it loads", async () => {
    await go(8);
    show(undefined, COMMIT_MAIN_PANEL_ID);
    let release!: () => void;
    held = new Promise((resolve) => {
      release = resolve;
    });
    const going = go(4);
    await vi.waitFor(() => expect(requested).not.toEqual([]));
    await back();
    release();
    await going;
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:21", commitReturns: [] });
  });

  it("asks the repository for a hidden one", async () => {
    show(undefined, COMMIT_MAIN_PANEL_ID);
    await go(4);
    expect(requested).toEqual(["head-sha src/a.ts 1-7"]);
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:4", activeCommit: COMMIT });
    expect(returns()).toHaveLength(1);
  });

  it("has nothing to return to where a jump failed", async () => {
    show(undefined, COMMIT_MAIN_PANEL_ID);
    blob = null;
    await go(4);
    expect(returns()).toEqual([]);
  });

  it.each([
    ["another file", () => selectCommitFile("src/b.ts")],
    ["another commit", () => useUi.setState({ activeCommit: { ...COMMIT, oid: "c2oid" } })],
    ["another parent", () => useUi.setState({ activeCommit: { ...COMMIT, parent: "p2" } })],
    ["another tab", () => useUi.setState({ activeCommit: { ...COMMIT, tab: "tab-2" } })],
    ["the review", () => useUi.setState({ activeCommit: null })],
  ])("forgets them for %s", async (_what, leave) => {
    await go(8);
    expect(returns()).toHaveLength(1);
    leave();
    expect(returns()).toEqual([]);
  });

  it("keeps them for another line of the file", async () => {
    await go(8);
    focusCommitFileLine(PATH, 20);
    expect(returns()).toHaveLength(1);
  });
});
