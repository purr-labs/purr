import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChangedSinceReviewEntry,
  DiffResponse,
  FileView,
  MarksPayload,
  MovedSinceReview,
  PrRefPayload,
  RemovalItem,
  SessionPayload,
} from "@purr/api-types";

import { fileFilter } from "./lib/files.ts";
import { goneKey } from "./lib/gonePath.ts";
import { addPending, resetPendingReview } from "./lib/pendingReview.ts";
import { removedLineKey, spotKey } from "./lib/removals.ts";
import { ackRequest, currentNav, resetNav } from "./navTransaction.ts";
import { diffQueryOptions, marksQueryOptions, reviewKey, sessionKey } from "./queries.ts";
import { movedSinceReviewKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { goBack, goForward, jump, navigateUnreviewed } from "./reviewNavigation.ts";
import {
  ensureRangeView,
  goToFileLine,
  jumpToDraft,
  jumpToBlameCommit,
  jumpToDefinition,
  jumpToPendingComment,
  jumpToSearchResult,
  openChangedSince,
  openChangedSinceHead,
  openCommitSession,
  openFolderView,
  openTakenLines,
  openSinceSource,
  resetActionLatches,
  selectFile,
  viewFileAtCommit,
  pickFile,
} from "./actions.ts";
import { activePanelId, paneKey, pinCurrentPlace, registerPane } from "./navRegistry.ts";
import type { Place } from "./lib/visitList.ts";
import { adoptPrDetails, closePanelById, useUi, type UiState } from "./store.ts";
import {
  makeFile,
  makeRangeView,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  testRef,
} from "./test/fixtures.tsx";

const pr: PrRefPayload = testRef(7);

/** A file's diff: `adds` new-side line numbers, each an added line. */
const diffOf = (path: string, adds: number[]): DiffResponse => ({
  revs: { left: "B", right: "H" },
  whitespaceOnly: false,
  files: [
    {
      path,
      oldPath: path,
      oldBlob: "o".repeat(40),
      newBlob: "n".repeat(40),
      status: "modified",
      binary: false,
      displayPath: path,
      additions: adds.length,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: adds[0] ?? 1,
          lines: adds.map((n) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: n,
            text: `l${n}`,
          })),
        },
      ],
    },
  ],
});
const fileView = (path: string, adds: number, over: Partial<FileView> = {}): FileView =>
  makeFile(path, { additions: adds, deletions: 0, ...over });

const setMarks = (coverage: Record<string, number[]>): void => {
  const payload: MarksPayload = {
    base: "B",
    head: "H",
    coverage: Object.fromEntries(
      Object.entries(coverage).map(([path, newLines]) => [path, { newLines, oldLines: [] }]),
    ),
    stamp: { epoch: 1, revision: 1 },
    identity: "m-id",
    complete: true,
    mode: "shown",
  };
  queryClient.setQueryData(marksQueryOptions(pr, "unbound", "head", "shown").queryKey, payload);
};
const cacheDiff = (path: string, adds: number[]): void => {
  queryClient.setQueryData(
    diffQueryOptions(pr, "unbound", "head", path, 3, false).queryKey,
    diffOf(path, adds),
  );
};

/** Stands in for the pane: acknowledges every landing as the real pane would. */
let autoAck = true;
let restoreOk = true;
let unsubscribe: (() => void) | null = null;
const startAutoAck = (): void => {
  unsubscribe = useUi.subscribe((state, prev) => {
    const intent = state.restoreIntent;
    if (autoAck && intent && intent !== prev.restoreIntent) {
      queueMicrotask(() => ackRequest(intent.id, restoreOk));
    }
    const request = state.revealRequest;
    if (!autoAck || !request || request === prev.revealRequest) return;
    // An `expand` only opens a section; a restore's own pane answers it.
    if (request.scroll === "expand") return;
    queueMicrotask(() => ackRequest(request.id, true));
  });
};

/** Fetch routed by URL fragment; unrouted requests 404. */
const fetched: string[] = [];
const routes = new Map<string, () => Promise<unknown>>();
const fetchStub = vi.fn((url: string) => {
  fetched.push(url);
  for (const [fragment, answer] of routes) {
    if (url.includes(fragment)) {
      return answer().then((body) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
      }));
    }
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
});

const seed = (files: FileView[], path: string): void => {
  resetUi({ pr, tabs: [pr], scope: "head", path, booted: true, view: "unified" });
  queryClient.setQueryData(sessionKey(pr), makeSession({ headFiles: files }));
};

beforeEach(() => {
  queryClient.clear();
  resetPendingReview();
  resetNav();
  routes.clear();
  fetched.length = 0;
  autoAck = true;
  restoreOk = true;
  vi.stubGlobal("fetch", fetchStub);
  startAutoAck();
});
afterEach(() => {
  unsubscribe?.();
  vi.unstubAllGlobals();
  resetNav();
  queryClient.clear();
});

const toastText = (): string | null => useUi.getState().toast?.message ?? null;

/** One line taken away since its review, from above head line `line`. */
const gone = (id: string, line: number): RemovalItem => ({
  id,
  version: "v",
  kind: "removed",
  count: 1,
  left: 1,
  done: [],
  firstLine: id,
  placements: [
    {
      key: `RIGHT:${line}`,
      above: null,
      headLine: line,
      owner: null,
      look: [],
      onChanged: false,
      done: [],
      left: 1,
    },
  ],
});
/** `item` with as much left at its place as in all. */
const leftHere = (item: RemovalItem): RemovalItem => ({
  ...item,
  placements: item.placements.map((place) => ({ ...place, left: item.left })),
});
const entryOf = (
  path: string,
  items: RemovalItem[],
  lines = items.length,
): ChangedSinceReviewEntry => ({
  path,
  headPath: path,
  status: "changed",
  lines,
  groups: [],
  fileId: `base:${path}`,
  items,
});
const spotAt = (path: string, line: number): string =>
  spotKey(`base:${path}`, `RIGHT:${line}`, null);

describe("n while whitespace shows and the session was read with it hidden", () => {
  /** `ws.ts` as it was counted then, with a line since shown that only its indentation changes. */
  const counted = async (
    file: FileView,
    mode: "hidden" | "shown" = "hidden",
    removed: ChangedSinceReviewEntry[] = [],
    reviewed: Record<string, number[]> = {},
  ): Promise<void> => {
    seed([file], file.path);
    useUi.setState({ showRemoved: removed.length === 0 });
    const session = makeSession({ headFiles: [file], mode });
    queryClient.setQueryData(sessionKey(pr), {
      ...session,
      summary: { ...session.summary, changedSinceReview: removed },
    });
    cacheDiff(file.path, [3]);
    setMarks(reviewed);
    await navigateUnreviewed(1);
  };

  it.each<[string, Partial<FileView>]>([
    ["reviewed", { reviewed: true }],
    ["with nothing but whitespace changed", { nothingToReview: true }],
  ])("goes by the rows of a file %s", async (_, over) => {
    await counted(fileView("ws.ts", 1, over));
    expect(useUi.getState().focusLine).toBe("RIGHT:3");
    await counted(fileView("ws.ts", 1, over), "shown");
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("goes by the rows of a file whose removed lines, all it had left, are hidden", async () => {
    const file = fileView("ws.ts", 1, { coverage: { covered: 0, total: 0, outstanding: 1 } });
    const removed = [entryOf("ws.ts", [gone("x", 2)])];
    await counted(file, "hidden", removed);
    expect(useUi.getState().focusLine).toBe("RIGHT:3");
    // Those lines reviewed, the hidden ones are what is left.
    await counted(file, "hidden", removed, { "ws.ts": [3] });
    expect(useUi.getState().focusLine).toBeNull();
    expect(toastText()).toBe("1 file left has only lines removed or restored since your review");
  });

  it("says all is reviewed once the rows say so", async () => {
    seed([fileView("ws.ts", 1, { reviewed: true })], "ws.ts");
    queryClient.setQueryData(
      sessionKey(pr),
      makeSession({ headFiles: [fileView("ws.ts", 1, { reviewed: true })], mode: "hidden" }),
    );
    cacheDiff("ws.ts", [3]);
    setMarks({ "ws.ts": [3] });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("Everything in this view is reviewed");
  });

  it("stops at a file that is not loaded, and fetches nothing of it", async () => {
    await counted(fileView("ws.ts", 1, { reviewed: true, generated: true }));
    expect(useUi.getState().navCursor?.target.kind).toBe("file");
    expect(fetched).toEqual([]);
  });

  it("leaves a file without lines as it was counted", async () => {
    await counted(fileView("ws.ts", 0, { reviewed: true, lineless: true }));
    expect(useUi.getState().navCursor).toBeNull();
  });
});

describe("n / p and lines a push removed", () => {
  /** A file of `adds` reviewed lines, and what a push took from it since; `outstanding` in all. */
  const changed = (
    path: string,
    items: RemovalItem[],
    over: Partial<FileView> = {},
    outstanding = items.length,
  ): FileView =>
    fileView(path, 1, {
      coverage: { covered: 1, total: 1, outstanding },
      reviewed: false,
      ...over,
    });
  const seedRemoved = (files: FileView[], removed: Record<string, RemovalItem[]>): void => {
    seed(files, files[0]!.path);
    const session = makeSession({ headFiles: files });
    queryClient.setQueryData(sessionKey(pr), {
      ...session,
      summary: {
        ...session.summary,
        changedSinceReview: Object.entries(removed).map(([path, items]) => entryOf(path, items)),
      },
    });
    for (const { path } of files) cacheDiff(path, [5]);
    setMarks(Object.fromEntries(files.map(({ path }) => [path, [5]])));
  };
  const steps = async (count: number, by: 1 | -1 = 1): Promise<(string | null)[]> => {
    const seen: (string | null)[] = [];
    for (let step = 0; step < count; step++) {
      await navigateUnreviewed(by);
      const { focusLine, navCursor } = useUi.getState();
      seen.push(navCursor?.target.kind === "file" ? `${navCursor.path} itself` : focusLine);
    }
    return seen;
  };

  it("stops at each spot, both ways, and at no file whose rows show all that is left", async () => {
    const a = [gone("x", 2), gone("y", 5), gone("z", 9)];
    const b = [gone("w", 7)];
    seedRemoved([changed("a.ts", a), changed("b.ts", b)], { "a.ts": a, "b.ts": b });
    const order = [spotAt("a.ts", 2), spotAt("a.ts", 5), spotAt("a.ts", 9), spotAt("b.ts", 7)];
    expect(await steps(5)).toEqual([...order, order[0]]);
    expect(await steps(4, -1)).toEqual(order.toReversed());
    expect(useUi.getState()).toMatchObject({ path: "a.ts", flashLine: order[0] });
  });

  it("ends at the file for what no row shows, as a rename since the review", async () => {
    const items = [gone("x", 2)];
    seedRemoved([changed("a.ts", items, {}, 2)], { "a.ts": items });
    expect(await steps(2)).toEqual([spotAt("a.ts", 2), "a.ts itself"]);
  });

  it("stops in a file with no rows of its own", async () => {
    const items = [gone("x", 2)];
    seedRemoved(
      [
        changed("hidden.ts", items, { coverage: { covered: 0, total: 0, outstanding: 1 } }),
        changed("moved.ts", items, { lineless: true }),
      ],
      { "hidden.ts": items, "moved.ts": items },
    );
    queryClient.setQueryData(
      diffQueryOptions(pr, "unbound", "head", "hidden.ts", 3, false).queryKey,
      { revs: { left: "B", right: "H" }, whitespaceOnly: true, files: [] },
    );
    cacheDiff("moved.ts", []);
    expect(await steps(3)).toEqual([
      spotAt("hidden.ts", 2),
      spotAt("moved.ts", 2),
      "moved.ts itself",
    ]);
  });

  /** What was removed as `id` from `from` moved to `line` of `to`, not reviewed there. */
  const moveTo = (to: string, id = "x", from = "a.ts", line = 5): MovedSinceReview => ({
    id: `${id} to ${to}`,
    reviewedAt: "r",
    comparison: { base: "r", head: "H" },
    source: { path: from, startLine: 2, endLine: 2 },
    reviewed: [[2, 2]],
    target: { path: to, startLine: line, endLine: line },
    changed: [[line, line]],
    changedHidden: [[line, line]],
    allChanges: { base: "B", head: "H" },
    anchorLine: line,
    items: [{ fileId: `base:${from}`, id, version: "v", done: [] }],
  });
  const answerMoves = (...moves: MovedSinceReview[]): void => {
    queryClient.setQueryData(movedSinceReviewKey(pr, "unbound"), {
      moves,
      pending: false,
      incomplete: false,
    });
  };
  const movedTo = (...move: Parameters<typeof moveTo>): void => answerMoves(moveTo(...move));

  it.each<[string, Partial<UiState>]>([
    ["filter", { filter: fileFilter("src/a") }],
    ["folder", { dir: "src/a" }],
    ["filter in an open folder", { dir: "src", filter: fileFilter("src/a") }],
  ])("says when what is left moved out of the %s, and goes there", async (_, over) => {
    const items = [gone("x", 2)];
    const [from, to] = ["src/a/one.ts", "src/b/two.ts"];
    seedRemoved([changed(from, items), fileView(to, 1)], { [from]: items });
    setMarks({ [from]: [5] });
    movedTo(to, "x", from);
    useUi.setState(over);
    await navigateUnreviewed(1);
    expect(toastText()).toBe("1 file left has only lines that moved out of this view");
    useUi.getState().toast!.action!.run();
    await vi.waitFor(() => expect(useUi.getState().path).toBe(to));
    // The folder's document has no section for it.
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:5", dir: null });
  });

  describe("what moved out of the view, by the time it is asked for", () => {
    const items = [gone("x", 2)];
    beforeEach(async () => {
      const files = ["b.ts", "c.ts", "d.ts"].map((path) => fileView(path, 1));
      seedRemoved([changed("a.ts", items), ...files], { "a.ts": items });
      setMarks({ "a.ts": [5] });
      movedTo("c.ts");
      useUi.setState({ filter: fileFilter("a.ts") });
      await navigateUnreviewed(1);
      expect(toastText()).toBe("1 file left has only lines that moved out of this view");
    });

    it("is where a push has put it since", async () => {
      movedTo("c.ts", "x", "a.ts", 8);
      useUi.getState().toast!.action!.run();
      await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
      expect(useUi.getState().focusLine).toBe("RIGHT:8");
    });

    it("is where the code is by then, when a push moved it again", async () => {
      movedTo("d.ts");
      useUi.getState().toast!.action!.run();
      await vi.waitFor(() => expect(useUi.getState().path).toBe("d.ts"));
    });

    it("is gone to when the filter no longer leaves it out", async () => {
      useUi.setState({ filter: fileFilter("") });
      useUi.getState().toast!.action!.run();
      await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
      expect(useUi.getState().focusLine).toBe("RIGHT:5");
    });

    it("is asked for at its old place when a push undid the move", async () => {
      answerMoves();
      useUi.getState().toast!.action!.run();
      await vi.waitFor(() => expect(useUi.getState().focusLine).toBe(spotAt("a.ts", 2)));
      expect(useUi.getState().path).toBe("a.ts");
    });
  });

  it("goes to where what is still to review moved, not to where the rest did", async () => {
    const items = [{ ...gone("x", 2), left: 0 }, gone("y", 9)];
    seedRemoved([changed("a.ts", items, {}, 1), fileView("b.ts", 1), fileView("c.ts", 1)], {
      "a.ts": items,
    });
    setMarks({ "a.ts": [5] });
    answerMoves(moveTo("b.ts", "x"), moveTo("c.ts", "y"));
    openTakenLines(entryOf("a.ts", items));
    await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
    useUi.setState({ path: "a.ts", focusLine: null, filter: fileFilter("a.ts") });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("1 file left has only lines that moved out of this view");
    useUi.getState().toast!.action!.run();
    await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
  });

  it.each<[string, Partial<UiState>, string | null]>([
    ["stays in the open folder", { dir: "src" }, "src"],
    [
      "leaves the open folder when its filter leaves the file out",
      { dir: "src", filter: fileFilter("one") },
      null,
    ],
  ])("%s to show what was removed", async (_, over, dir) => {
    const items = [gone("x", 2)];
    seedRemoved([fileView("src/one.ts", 1), changed("src/two.ts", items)], { "src/two.ts": items });
    useUi.setState(over);
    openTakenLines(entryOf("src/two.ts", items));
    await vi.waitFor(() => expect(useUi.getState().path).toBe("src/two.ts"));
    expect(useUi.getState().dir).toBe(dir);
  });

  it("goes from a removal that moved to its new place, and to one that did not first", async () => {
    const items = [gone("x", 2), gone("y", 9)];
    seedRemoved([changed("a.ts", items), fileView("b.ts", 1)], { "a.ts": items });
    setMarks({ "a.ts": [5] });
    movedTo("b.ts");
    openTakenLines(entryOf("a.ts", items));
    await vi.waitFor(() =>
      expect(useUi.getState().focusLine).toBe(removedLineKey("y", "RIGHT:9", 1)),
    );
    seedRemoved([changed("a.ts", [items[0]!]), fileView("b.ts", 1)], { "a.ts": [items[0]!] });
    setMarks({ "a.ts": [5] });
    movedTo("b.ts");
    openTakenLines(entryOf("a.ts", [items[0]!]));
    await vi.waitFor(() => expect(useUi.getState().path).toBe("b.ts"));
    expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:5", removalsRevealedFor: null });
  });

  it("asks for moved code at its new place alone, until that is reviewed", async () => {
    const items = [gone("x", 2)];
    const to = fileView("b.ts", 1);
    seedRemoved([changed("a.ts", items), to], { "a.ts": items });
    movedTo("b.ts");
    setMarks({ "a.ts": [5] });
    expect(await steps(2)).toEqual(["RIGHT:5", "RIGHT:5"]);
    expect(useUi.getState().path).toBe("b.ts");
    setMarks({ "a.ts": [5], "b.ts": [5] });
    queryClient.setQueryData<SessionPayload>(sessionKey(pr), (session) => ({
      ...session!,
      headFiles: [session!.headFiles[0]!, { ...to, reviewed: true }],
    }));
    expect(await steps(1)).toEqual([spotAt("a.ts", 2)]);
  });

  describe("a file All changes has no more", () => {
    const legacy = { ...entryOf("b.ts", [gone("x", 1), gone("y", 4)]), headPath: null };
    const key = goneKey(legacy);
    const spots = [1, 4].map((line) => spotKey(legacy.fileId, `RIGHT:${line}`, null));
    /** Between two files with nothing left; nothing answers for its diff. */
    const seedGone = (): void => {
      const reviewed = { coverage: { covered: 1, total: 1 }, reviewed: true };
      seedRemoved([fileView("a.ts", 1, reviewed), fileView("c.ts", 1, reviewed)], {});
      queryClient.setQueryData<SessionPayload>(sessionKey(pr), (session) => ({
        ...session!,
        // Those of the marks.
        base: "B",
        head: "H",
        summary: { ...session!.summary, changedSinceReview: [legacy] },
      }));
    };

    it("is one stop, at the first of its lines, and gone back to", async () => {
      seedGone();
      expect(await steps(2)).toEqual([spots[0], spots[0]]);
      expect(useUi.getState()).toMatchObject({ path: key, scope: "head" });
      jumpToPendingComment("c.ts", "RIGHT", 5);
      await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
      await goBack();
      expect(useUi.getState().path).toBe(key);
      expect(fetched).toEqual([]);
    });

    it("is stopped in at its lines however many they are", async () => {
      seedGone();
      const [first] = legacy.items;
      queryClient.setQueryData<SessionPayload>(sessionKey(pr), (session) => ({
        ...session!,
        summary: {
          ...session!.summary,
          changedSinceReview: [{ ...legacy, items: [{ ...first!, count: 6000, left: 6000 }] }],
        },
      }));
      expect(await steps(1)).toEqual([spots[0]]);
    });

    it("is still said to be left when the filter leaves out where all of it moved to", async () => {
      seedGone();
      const only = { ...legacy, items: [legacy.items[0]!] };
      queryClient.setQueryData<SessionPayload>(sessionKey(pr), (session) => ({
        ...session!,
        headFiles: [fileView("c.ts", 1)],
        summary: { ...session!.summary, changedSinceReview: [only] },
      }));
      setMarks({});
      movedTo("c.ts", "x", "b.ts");
      useUi.setState({ filter: fileFilter("b.ts") });
      await navigateUnreviewed(1);
      expect(toastText()).toBe("1 file left has only lines that moved out of this view");
    });

    it("is counted while removed lines are hidden, and shown on request", async () => {
      seedGone();
      useUi.setState({ showRemoved: false });
      await navigateUnreviewed(1);
      expect(toastText()).toBe("1 file left has only lines removed or restored since your review");
      useUi.getState().toast!.action!.run();
      await vi.waitFor(() =>
        expect(useUi.getState().focusLine).toBe(removedLineKey("x", "RIGHT:1", 1)),
      );
      expect(useUi.getState()).toMatchObject({ path: key, showRemoved: false });
    });
  });

  it("follows a push and a tick: what a file had is not what it has", async () => {
    const items = [gone("x", 2), gone("y", 9)];
    const file = changed("a.ts", items);
    seedRemoved([file], { "a.ts": items });
    expect(await steps(1)).toEqual([spotAt("a.ts", 2)]);
    const revs = { base: "base-sha", head: "head-sha" };
    addPending(pr, {
      scope: "head",
      revs,
      headRevs: revs,
      change: {
        kind: "lines",
        changes: [],
        marks: { ...revs, mode: "shown" },
        items: [{ fileId: "base:a.ts", id: "x", version: "v", done: [] }],
      },
    });
    expect(await steps(2)).toEqual([spotAt("a.ts", 9), spotAt("a.ts", 9)]);
    expect(toastText()).toBe("This is the only unreviewed change");
  });

  it("goes on from a removal ticked where the reader stands, not from the top of the pane", async () => {
    const left = [gone("y", 2), gone("z", 9)];
    seedRemoved([changed("a.ts", left)], { "a.ts": left });
    let onScreen = [spotAt("a.ts", 2), "RIGHT:5"];
    const unregister = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedSectionPath: null,
        focusedInView: false,
        anchors: onScreen.map((key) => ({
          key,
          sectionPath: "a.ts",
          offsetTop: 0,
        })),
      }),
    });
    try {
      useUi.setState({ focusLine: spotAt("a.ts", 5) });
      expect(await steps(1)).toEqual([spotAt("a.ts", 9)]);
      // Scrolled away from it since: from what is on screen.
      onScreen = [spotAt("a.ts", 2)];
      useUi.setState({ focusLine: spotAt("a.ts", 5), navCursor: null });
      expect(await steps(1)).toEqual([spotAt("a.ts", 2)]);
    } finally {
      unregister();
    }
  });

  it("says which files have only hidden ones left, and showing them goes to the first", async () => {
    const items = [gone("x", 2)];
    const files = [changed("a.ts", items), changed("b.ts", items)];
    seedRemoved([...files, fileView("c.ts", 1)], { "a.ts": items, "b.ts": items });
    setMarks({ "a.ts": [5], "b.ts": [5] });
    useUi.setState({ showRemoved: false });
    expect(await steps(1)).toEqual(["RIGHT:5"]);
    expect(useUi.getState().path).toBe("c.ts");

    const half = changed("a.ts", items, { coverage: { covered: 0, total: 1, outstanding: 1 } });
    seedRemoved([half], { "a.ts": items });
    setMarks({});
    useUi.setState({ showRemoved: false });
    expect(await steps(1)).toEqual(["RIGHT:5"]);

    seedRemoved(files, { "a.ts": items, "b.ts": items });
    useUi.setState({ showRemoved: false });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("2 files left have only lines removed or restored since your review");
    const { action } = useUi.getState().toast!;
    expect(action?.label).toBe("Show removed lines");
    action!.run();
    await vi.waitFor(() =>
      expect(useUi.getState().focusLine).toBe(removedLineKey("x", "RIGHT:2", 1)),
    );
    // All of them, so that the next step finds the ones after it.
    expect(useUi.getState()).toMatchObject({ showRemoved: false, path: "a.ts" });
    expect(await steps(2)).toEqual([spotAt("a.ts", 2), spotAt("b.ts", 2)]);
    expect(useUi.getState().showRemoved).toBe(false);
    // For this pull request only: another one has the setting as it was.
    useUi.setState({ pr: { ...pr, locator: "elsewhere" } });
    expect(useUi.getState().removalsRevealedFor).toBeNull();
    useUi.setState({ pr });

    seedRemoved([files[0]!], { "a.ts": items });
    useUi.setState({ showRemoved: false });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("1 file left has only lines removed or restored since your review");
  });

  it("only All changes and a view of the source have them", async () => {
    const items = [gone("x", 2)];
    seedRemoved([changed("a.md", items)], { "a.md": items });
    useUi.setState({ markdownDiffMode: "rendered" });
    routes.set("/blob", () => Promise.resolve({ lines: ["l"], tooLarge: false }));
    expect(await steps(1)).toEqual(["a.md itself"]);
    useUi.setState({ markdownDiffMode: "raw", navCursor: null });
    expect(await steps(1)).toEqual([spotAt("a.md", 2)]);

    const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr))!;
    const [commit] = session.commits;
    queryClient.setQueryData(sessionKey(pr), {
      ...session,
      commits: [{ ...commit!, files: [fileView("a.md", 1)] }],
    });
    const scope = commit!.oid;
    useUi.setState({ scope, navCursor: null, focusLine: null });
    queryClient.setQueryData(
      diffQueryOptions(pr, "unbound", scope, "a.md", 3, false).queryKey,
      diffOf("a.md", [5]),
    );
    queryClient.setQueryData(marksQueryOptions(pr, "unbound", scope, "shown").queryKey, {
      ...queryClient.getQueryData<MarksPayload>(
        marksQueryOptions(pr, "unbound", "head", "shown").queryKey,
      )!,
      coverage: {},
    });
    expect(await steps(1)).toEqual(["RIGHT:5"]);
  });
});

describe("n / p", () => {
  it("steps through a file's unreviewed lines, then into the next file's", async () => {
    seed([fileView("a.ts", 2), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    cacheDiff("b.ts", [5]);
    setMarks({});
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:1" });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
    await navigateUnreviewed(-1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
  });

  it("fetches a candidate's diff without opening it, then passes it when nothing in it is shown", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1), fileView("c.ts", 1)],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("c.ts", [9]);
    setMarks({ "a.ts": [1] });
    // Hide-whitespace hid every change b.ts has.
    routes.set("path=b.ts", () =>
      Promise.resolve({ revs: { left: "B", right: "H" }, whitespaceOnly: true, files: [] }),
    );
    const paths: (string | null)[] = [];
    const stop = useUi.subscribe((s) => paths.push(s.path));
    await navigateUnreviewed(1);
    stop();
    expect(fetched.filter((u) => u.includes("/diff"))).toHaveLength(1);
    expect(useUi.getState()).toMatchObject({ path: "c.ts", focusLine: "RIGHT:9" });
    expect(paths.filter((p) => p === "b.ts")).toHaveLength(0);
  });

  it("lands on the start of a file whose rows are all covered but whose verdict says otherwise", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [4]);
    setMarks({ "a.ts": [1], "b.ts": [4] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: null });
    expect(useUi.getState().navCursor?.target).toEqual({ kind: "file" });
  });

  it("skips a nothingToReview file entirely and lands on the next unreviewed file", async () => {
    seed(
      [
        fileView("a.ts", 1, { reviewed: true }),
        fileView("ws.ts", 0, { nothingToReview: true }),
        fileView("b.ts", 1),
      ],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [5]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
  });

  it("standing on a nothingToReview file, n moves to the next file after it, not back to the top", async () => {
    seed(
      [fileView("a.ts", 1), fileView("ws.ts", 0, { nothingToReview: true }), fileView("b.ts", 1)],
      "ws.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("ws.ts", []);
    cacheDiff("b.ts", [5]);
    setMarks({});
    const unregister = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: "RIGHT:1",
        focusedOffsetTop: 0,
        focusedSectionPath: "ws.ts",
        focusedInView: true,
        anchors: [{ key: "RIGHT:1", sectionPath: "ws.ts", offsetTop: 0 }],
      }),
    });
    try {
      await navigateUnreviewed(1);
      expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
    } finally {
      unregister();
    }
  });

  it("n from the end of a file, all under the headers, goes on from there, not from the first file", async () => {
    seed(
      [fileView("a.ts", 1), fileView("b.ts", 2, { reviewed: true }), fileView("c.ts", 1)],
      "b.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [5, 9]);
    cacheDiff("c.ts", [7]);
    setMarks({ "b.ts": [5, 9] });
    const unregister = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedSectionPath: null,
        focusedInView: false,
        visibleSectionPath: "c.ts",
        sectionOffsetTop: 30,
        anchors: [],
        covered: { key: "RIGHT:9", sectionPath: "b.ts", offsetTop: 10 },
      }),
    });
    try {
      await navigateUnreviewed(1);
      expect(useUi.getState()).toMatchObject({ path: "c.ts", focusLine: "RIGHT:7" });
    } finally {
      unregister();
    }
  });

  it("treats a lineless file as a file stop from server flag even with non-zero churn", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 10, { lineless: true })],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: null });
    expect(useUi.getState().navCursor?.target).toEqual({ kind: "file" });
  });

  it("finds a line a pending write unmarked in a file the server still calls reviewed", async () => {
    seed([fileView("a.ts", 2, { reviewed: true })], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({ "a.ts": [1, 2] });
    addPending(pr, {
      scope: "head",
      revs: { base: "B", head: "H" },
      headRevs: { base: "B", head: "H" },
      change: {
        kind: "lines",
        changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: false }],
        marks: { base: "B", head: "H", mode: "shown" },
      },
    });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
  });

  it("says when everything in the view is reviewed, and moves nothing", async () => {
    seed([fileView("a.ts", 1, { reviewed: true })], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("Everything in this view is reviewed");
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("wraps once, and says so", async () => {
    seed([fileView("a.ts", 2)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({});
    await navigateUnreviewed(1);
    await navigateUnreviewed(1);
    await navigateUnreviewed(1);
    expect(useUi.getState().focusLine).toBe("RIGHT:1");
    expect(toastText()).toBe("Wrapped to the first unreviewed change");
  });

  it("queues one press behind a running step and runs it after the step lands", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1), fileView("c.ts", 1)],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("c.ts", [7]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const first = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    void navigateUnreviewed(1);
    void navigateUnreviewed(1); // the queue holds one: this one drops
    void navigateUnreviewed(1, { repeat: true });
    release();
    await first;
    await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
    expect(useUi.getState().focusLine).toBe("RIGHT:7");
  });

  it("is cancelled by a scope switch while it waits, and lands nowhere", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    useUi.setState({ scope: "c1oid" });
    release();
    await step;
    expect(useUi.getState().focusLine).toBeNull();
    expect(currentNav()).toBeNull();
  });

  it("records a landed step, and a failed landing records nothing nor runs its queue", async () => {
    seed([fileView("a.ts", 2)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({});
    await navigateUnreviewed(1);
    expect(useUi.getState().visits.stack.length).toBeGreaterThan(0);
    const before = useUi.getState().visits;

    autoAck = false;
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(useUi.getState().revealRequest).not.toBeNull());
    void navigateUnreviewed(1); // queued
    const request = useUi.getState().revealRequest!;
    ackRequest(request.id, false);
    await step;
    expect(useUi.getState().visits).toBe(before);
    expect(currentNav()).toBeNull();
  });

  it("picking the file that is open ends an n still on its way, and the next n starts from the reader", async () => {
    seed([fileView("a.ts", 3)], "a.ts");
    cacheDiff("a.ts", [1, 2, 3]);
    setMarks({});
    autoAck = false;
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(useUi.getState().revealRequest).not.toBeNull());
    pickFile("a.ts");
    await step;
    expect(currentNav()).toBeNull();
    expect(useUi.getState()).toMatchObject({ path: "a.ts", revealRequest: null, navCursor: null });
  });
});

const fileStart = (path: string, scope = "head"): Place => ({
  kind: "file-start",
  scope,
  panelId: "main",
  dir: null,
  path,
});
const anchored = (path: string, right = "H"): Place => ({
  kind: "anchored",
  scope: "head",
  panelId: "main",
  dir: null,
  path,
  revs: { left: "B", right },
  context: {
    focusLine: "RIGHT:1",
    focusedOffsetTop: 40,
    focusedInView: true,
    focusedSectionPath: null,
    anchors: [],
  },
  anchor: { kind: "focus", sectionPath: null, key: "RIGHT:1", offsetTop: 40 },
});

describe("Back / Forward", () => {
  it("records a jump, then goes back to where it left from and forward again", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [1]);
    setMarks({});
    jumpToPendingComment("b.ts", "RIGHT", 1);
    await vi.waitFor(() => expect(useUi.getState().visits.stack.length).toBe(2));
    expect(useUi.getState().path).toBe("b.ts");
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().visits.at).toBe(0);
    await goForward();
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().visits.at).toBe(1);
  });

  it("does nothing at either end", async () => {
    seed([fileView("a.ts", 1)], "a.ts");
    await goBack();
    await goForward();
    expect(useUi.getState().visits.stack).toHaveLength(0);
    expect(toastText()).toBeNull();
  });

  it("drops a place whose view is gone, says so, and goes on to the next one", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    useUi.setState({
      visits: {
        stack: [fileStart("a.ts"), fileStart("a.ts", "f".repeat(40)), fileStart("b.ts")],
        at: 2,
      },
    });
    await goBack();
    expect(toastText()).toBe("That view is no longer in this PR");
    expect(useUi.getState().visits.stack).toHaveLength(2);
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("restores a file start without fetching its diff", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    useUi.setState({ visits: { stack: [fileStart("a.ts"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
    expect(fetched.filter((u) => u.includes("/diff"))).toHaveLength(0);
  });

  it("lands on the file start when the file changed since, and says so", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    useUi.setState({ visits: { stack: [anchored("a.ts", "OLD"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(toastText()).toBe("The file changed since — showing its start");
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: null });
  });

  it("restores a reading position through the pane, and falls back to the file start if it can't", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    useUi.setState({ visits: { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:1" });
    expect(toastText()).toBeNull();

    restoreOk = false;
    useUi.setState({
      visits: { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 },
      path: "b.ts",
    });
    await goBack();
    expect(toastText()).toBe("Couldn't restore the exact spot");
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("a cancelled Back changes nothing more: no fallback, no history change", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    autoAck = false;
    const visits = { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 };
    useUi.setState({ visits });
    const back = goBack();
    await vi.waitFor(() => expect(useUi.getState().restoreIntent).not.toBeNull());
    useUi.setState({ filter: fileFilter("something") }); // the reader moves on
    await back;
    expect(useUi.getState().visits).toEqual(visits);
    expect(useUi.getState().restoreIntent).toBeNull();
    expect(toastText()).toBeNull();
  });

  it("Back during a pending n cancels the n", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    useUi.setState({ visits: { stack: [fileStart("a.ts"), fileStart("a.ts")], at: 1 } });
    void goBack();
    release();
    await step;
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("does not record a jump that only switches the view", () => {
    seed([fileView("a.ts", 1)], "a.ts");
    jumpToBlameCommit("c1oid");
    expect(useUi.getState().visits.stack).toHaveLength(0);
  });

  it("records Go-to-Definition, repo search, and file-at-commit jumps into blob panels, and round-trips Back/Forward", async () => {
    seed([fileView("a.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});

    // 1. Go-to-Definition into an unchanged repo file opens a blob panel and records the visit
    jumpToDefinition(
      { path: "src/unchanged.ts", line: 42, kind: "function", name: "helper", prStatus: "none" },
      { scope: "head", rev: "H", side: "RIGHT" },
    );
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
    const blobPanelId = useUi.getState().panels.active;
    expect(useUi.getState().panels.panels.find((p) => p.id === blobPanelId)?.kind).toBe("blob");
    expect(useUi.getState().visits.stack[1]).toEqual({
      kind: "blob",
      panelId: blobPanelId,
      path: "src/unchanged.ts",
      rev: "H",
      line: 42,
    });

    // Back (`g`) returns to the diff caller panel on a.ts
    await goBack();
    expect(useUi.getState().visits.at).toBe(0);
    expect(
      useUi.getState().panels.panels.find((p) => p.id === useUi.getState().panels.active)?.kind,
    ).not.toBe("blob");
    expect(useUi.getState().path).toBe("a.ts");

    // Forward (`G`) returns to the blob panel — even after the user closed it
    closePanelById(blobPanelId);
    await goForward();
    expect(useUi.getState().visits.at).toBe(1);
    const reopened = useUi
      .getState()
      .panels.panels.find((p) => p.id === useUi.getState().panels.active);
    expect(reopened).toMatchObject({
      kind: "blob",
      path: "src/unchanged.ts",
      rev: "H",
      line: 42,
    });

    // 2. Repo search hit outside the diff also records and round-trips
    await goBack();
    jumpToSearchResult(
      { kind: "repo", path: "docs/guide.md", line: 9, text: "match", inDiff: false },
      { scope: "head", revs: { left: "B", right: "H" } },
    );
    await vi.waitFor(() => expect(useUi.getState().visits.at).toBe(1));
    expect(useUi.getState().visits.stack[1]).toMatchObject({
      kind: "blob",
      path: "docs/guide.md",
      rev: "H",
      line: 9,
    });

    // 3. Blame/History viewFileAtCommit in PR review records, while commit-tab inspection does not
    await goBack();
    viewFileAtCommit("a.ts", "B", 7);
    await vi.waitFor(() => expect(useUi.getState().visits.at).toBe(1));
    expect(useUi.getState().visits.stack[1]).toMatchObject({
      kind: "blob",
      path: "a.ts",
      rev: "B",
      line: 7,
    });

    // 4. Jumping via DefinitionPeek from a BlobPane that stepped to an older blame revision
    // captures that live blame revision as departure and returns there on Back (`g`).
    const activeBlobId = useUi.getState().panels.active;
    const unregBlob = registerPane(paneKey(activeBlobId)!, {
      captureBlob: () => ({ path: "a.ts", rev: "older-blame-rev", line: 3 }),
    });
    try {
      jumpToDefinition(
        { path: "src/target.ts", line: 15, kind: "function", name: "fn", prStatus: "none" },
        { scope: "head", rev: "older-blame-rev", surface: "blob" },
      );
      await vi.waitFor(() => expect(useUi.getState().visits.at).toBe(3));
      expect(useUi.getState().visits.stack[2]).toEqual({
        kind: "blob",
        panelId: activeBlobId,
        path: "a.ts",
        rev: "older-blame-rev",
        line: 3,
      });
      await goBack();
      expect(useUi.getState().visits.at).toBe(2);
      expect(
        useUi.getState().panels.panels.find((p) => p.id === useUi.getState().panels.active),
      ).toMatchObject({
        kind: "blob",
        path: "a.ts",
        rev: "older-blame-rev",
        line: 3,
      });
    } finally {
      unregBlob();
    }
  });

  it("records comment permalink jumps (goToFileLine), changed-since jumps, and moved-since jumps, restoring contextOverride", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    queryClient.setQueryData(
      diffQueryOptions(pr, "unbound", "head", "b.ts", 100000, false).queryKey,
      diffOf("b.ts", [1, 20]),
    );
    setMarks({});

    // Comment link to b.ts#L20 widens contextOverride to full file and records
    goToFileLine("b.ts", 20);
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
    expect(useUi.getState()).toMatchObject({
      path: "b.ts",
      focusLine: "RIGHT:20",
      contextOverride: 100000,
    });

    // Back (`g`) returns to a.ts AND restores contextOverride: null (3-line pref)
    await goBack();
    expect(useUi.getState()).toMatchObject({ path: "a.ts", contextOverride: null });

    // Forward (`G`) restores b.ts AND its transient full-file contextOverride
    await goForward();
    expect(useUi.getState()).toMatchObject({ path: "b.ts", contextOverride: 100000 });

    // Changed-since-review and moved-since-review jumps also record
    const rangePayload = makeRangeView({
      left: "cafe11",
      mode: "shown",
      files: [fileView("a.ts", 1), fileView("b.ts", 1)],
    });
    routes.set("/range", () => Promise.resolve(rangePayload));
    openChangedSince({
      since: "since:cafe11",
      path: "a.ts",
      viewPath: "a.ts",
      rows: [{ side: "LEFT", start: 1, end: 1 }],
      viewRows: [{ side: "LEFT", start: 1, end: 1 }],
    });
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(3));
    expect(useUi.getState().scope).toBe("since:cafe11");

    openChangedSinceHead("b.ts");
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(4));
    expect(useUi.getState()).toMatchObject({ scope: "head", path: "b.ts" });

    await openSinceSource({
      id: "move-1",
      reviewedAt: "cafe11",
      comparison: { base: "cafe11", head: "H" },
      source: { path: "a.ts", startLine: 1, endLine: 1 },
      reviewed: [[1, 1]],
      target: { path: "b.ts", startLine: 1, endLine: 1 },
      changed: [[1, 1]],
      changedHidden: [[1, 1]],
      items: [],
      allChanges: { base: "B", head: "H" },
      anchorLine: 1,
    });
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(5));
    expect(useUi.getState()).toMatchObject({ scope: "since:cafe11", path: "a.ts" });
  });

  it("goes to the first removed line of a file from the popover, showing them there only", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [1, 20]);
    setMarks({});
    useUi.setState({ showRemoved: false });
    openTakenLines(entryOf("b.ts", [{ ...gone("seen", 2), left: 0 }, gone("x", 8)].map(leftHere)));
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
    expect(useUi.getState()).toMatchObject({
      scope: "head",
      path: "b.ts",
      focusLine: removedLineKey("x", "RIGHT:8", 1),
      flashLine: removedLineKey("x", "RIGHT:8", 1),
      showRemoved: false,
      removalsRevealedFor: { prTab: pr.locator, path: "b.ts" },
    });
  });

  it("opens the first of what a push did, whatever it was; the rows say where it shows", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 2)], "a.ts");
    cacheDiff("a.ts", [5]);
    cacheDiff("b.ts", [1, 20]);
    setMarks({});
    const back = { ...gone("x", 8), kind: "back" as const };
    openTakenLines(entryOf("b.ts", [back]));
    await vi.waitFor(() =>
      expect(useUi.getState().focusLine).toBe(removedLineKey("x", "RIGHT:8", 1)),
    );
    const [place] = gone("w", 20).placements;
    const was: RemovalItem = {
      ...gone("w", 20),
      kind: "rewritten",
      placements: [{ ...place!, look: [[20, 20]], onChanged: true }],
    };
    openTakenLines(entryOf("b.ts", [was, back]));
    await vi.waitFor(() =>
      expect(useUi.getState().focusLine).toBe(removedLineKey("w", "RIGHT:20", 1)),
    );
  });

  it("captures the scrolled section in Folder View even when state.path still names the initial section", async () => {
    seed(
      [fileView("src/first.ts", 1), fileView("src/tenth.ts", 2), fileView("README.md", 1)],
      "src/first.ts",
    );
    // Deliberately do NOT cache src/first.ts's diff — only src/tenth.ts (scrolled into view) is loaded.
    cacheDiff("src/tenth.ts", [10, 11]);
    cacheDiff("README.md", [1]);
    setMarks({});
    openFolderView("src");
    expect(useUi.getState()).toMatchObject({ dir: "src", path: "src/first.ts" });

    const unregister = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedSectionPath: null,
        focusedInView: false,
        anchors: [{ key: "RIGHT:10", sectionPath: "src/tenth.ts", offsetTop: 16 }],
      }),
    });
    try {
      jumpToPendingComment("README.md", "RIGHT", 1);
      await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
      const departure = useUi.getState().visits.stack[0]!;
      expect(departure).toMatchObject({
        kind: "anchored",
        dir: "src",
        path: "src/tenth.ts",
      });
      await goBack();
      expect(useUi.getState()).toMatchObject({ dir: "src", path: "src/tenth.ts" });
    } finally {
      unregister();
    }
  });

  it("returns to the last jump target instead of skipping/overwriting it after an unrecorded sidebar file click", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1), fileView("c.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [1]);
    cacheDiff("c.ts", [1]);
    setMarks({});

    jumpToPendingComment("b.ts", "RIGHT", 1);
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
    // Unrecorded sidebar detour to c.ts
    selectFile("c.ts");
    expect(useUi.getState().path).toBe("c.ts");

    // First Back returns from detour c.ts -> b.ts (preserving b.ts!)
    await goBack();
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().visits.at).toBe(1);
    expect(useUi.getState().visits.stack.map((p) => p.path)).toEqual(["a.ts", "b.ts", "c.ts"]);

    // Second Back steps b.ts -> a.ts
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().visits.at).toBe(0);

    // Forward walks a.ts -> b.ts -> c.ts
    await goForward();
    expect(useUi.getState().path).toBe("b.ts");
    await goForward();
    expect(useUi.getState().path).toBe("c.ts");
  });

  it("does not cancel an in-flight jump or clobber its target when a deferred range view arrives", async () => {
    seed([fileView("a.ts", 1), fileView("src/sub/b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    // Remember Folder View in `since:cafe11`'s scope memory so `applyScopeMemory` would restore dir="src/sub"
    useUi.setState({
      locations: {
        "since:cafe11": {
          panels: { [activePanelId()]: { path: "src/sub/b.ts", dir: "src/sub" } },
          active: activePanelId(),
        },
      },
    });
    let resolveRange!: () => void;
    routes.set(
      "/range",
      () =>
        new Promise((r) => {
          resolveRange = () =>
            r(
              makeRangeView({
                left: "cafe11",
                mode: "shown",
                files: [fileView("a.ts", 1), fileView("src/sub/b.ts", 1)],
              }),
            );
        }),
    );
    autoAck = false;
    openChangedSince({
      since: "since:cafe11",
      path: "src/sub/b.ts",
      viewPath: "src/sub/b.ts",
      rows: [{ side: "LEFT", start: 3, end: 3 }],
      viewRows: [{ side: "LEFT", start: 3, end: 3 }],
    });
    ensureRangeView(pr, "since:cafe11");
    expect(currentNav()).not.toBeNull();

    // Asynchronous range-view arrival must NOT cancel the running jump or overwrite single-file target
    resolveRange();
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("/range"))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(currentNav()).not.toBeNull();
    expect(useUi.getState()).toMatchObject({
      scope: "since:cafe11",
      path: "src/sub/b.ts",
      dir: null,
      focusLine: "LEFT:3",
    });
    const req = useUi.getState().revealRequest!;
    ackRequest(req.id, true);
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
  });

  it("lands and records a jump from a restored reply draft when its opening tab takes its details", async () => {
    const opening = { locator: pr.locator };
    resetUi({
      pr: opening,
      tabs: [opening],
      scope: "head",
      path: "a.ts",
      booted: true,
      view: "unified",
      drawerOpen: true,
    });
    queryClient.setQueryData(
      sessionKey(pr),
      makeSession({ headFiles: [fileView("a.ts", 1), fileView("b.ts", 1)] }),
    );
    queryClient.setQueryData(
      reviewKey(pr),
      makeReview({ threads: [makeThread({ id: "T1", path: "b.ts", line: 1 })] }),
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [1]);
    setMarks({});
    autoAck = false;

    jumpToDraft({ kind: "reply", key: "reply|T1", threadId: "T1", text: "Restored reply" });
    expect(currentNav()).not.toBeNull();
    // The session answers: the opening tab takes its details, under the same locator.
    adoptPrDetails(pr);
    expect(useUi.getState().pr).toEqual(pr);
    expect(currentNav()).not.toBeNull();

    await vi.waitFor(() => expect(useUi.getState().revealRequest).not.toBeNull());
    ackRequest(useUi.getState().revealRequest!.id, true);
    await vi.waitFor(() => expect(useUi.getState().visits.stack).toHaveLength(2));
    expect(useUi.getState()).toMatchObject({ path: "b.ts", replyTo: "T1" });
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("cancels an earlier flashLine timer when a second jump flashes the same line key", () => {
    vi.useFakeTimers();
    try {
      seed([fileView("a.ts", 1)], "a.ts");
      void jump(() => ({
        kind: "diff",
        path: "a.ts",
        target: { kind: "line", side: "RIGHT", line: 5 },
      }));
      vi.advanceTimersByTime(1000);
      void jump(() => ({
        kind: "diff",
        path: "a.ts",
        target: { kind: "line", side: "RIGHT", line: 5 },
      }));
      vi.advanceTimersByTime(600); // 1600ms after first flash, 600ms after second
      expect(useUi.getState().flashLine).toBe("RIGHT:5");
      vi.advanceTimersByTime(1000);
      expect(useUi.getState().flashLine).toBeNull();
    } finally {
      resetActionLatches();
      vi.useRealTimers();
    }
  });

  it("a thread jump from a commit tab lands in the PR review, which places threads", () => {
    seed([fileView("a.ts", 1)], "a.ts");
    const ref = useUi.getState().pr;
    openCommitSession(pr.repoPath, "c1oid", "a.ts");
    expect(useUi.getState().activeCommit?.oid).toBe("c1oid");
    void jump(() => ({
      kind: "diff",
      path: "a.ts",
      target: { kind: "thread", id: "T1" },
      thread: "T1",
    }));
    const state = useUi.getState();
    expect(state.activeCommit).toBeNull();
    expect(state.pr).toEqual(ref);
    expect(state.revealRequest).toMatchObject({ scroll: "thread", thread: "T1", path: "a.ts" });
  });

  it("a FILE thread's jump from a commit tab opens its file in the PR review", () => {
    seed([fileView("a.ts", 1)], "a.ts");
    const ref = useUi.getState().pr;
    openCommitSession(pr.repoPath, "c1oid", "a.ts");
    void jump(() => ({ kind: "diff", path: "a.ts", target: { kind: "file-start" }, thread: "F1" }));
    const state = useUi.getState();
    expect(state.activeCommit).toBeNull();
    expect(state.pr).toEqual(ref);
    expect(state.revealRequest).toMatchObject({ scroll: "file-start", path: "a.ts" });
  });

  it("returns via goBack from Folder View file detours and standalone Commit Viewer after pinning a draft place", async () => {
    seed([fileView("src/a.ts", 1), fileView("src/b.ts", 1)], "src/a.ts");
    cacheDiff("src/a.ts", [1, 8]);
    cacheDiff("src/b.ts", [1]);
    setMarks({});
    openFolderView("src");
    useUi.setState({ path: "src/a.ts", focusLine: "RIGHT:8" });
    pinCurrentPlace("line|src/a.ts|RIGHT:8");

    // 1. Detour to src/b.ts inside Folder View -> goBack returns to src/a.ts!
    selectFile("src/b.ts");
    expect(useUi.getState()).toMatchObject({ dir: "src", path: "src/b.ts" });
    const unregB = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedSectionPath: null,
        focusedInView: false,
        anchors: [{ key: "RIGHT:1", sectionPath: "src/b.ts", offsetTop: 0 }],
      }),
      restore: (intent) => ackRequest(intent.id, true),
    });
    try {
      await goBack();
      expect(useUi.getState()).toMatchObject({
        dir: "src",
        path: "src/a.ts",
        focusLine: "RIGHT:8",
      });
    } finally {
      unregB();
    }

    // 2. Open standalone Commit Viewer -> goBack returns to the PR review!
    openCommitSession(pr.repoPath, "c1oid", "src/a.ts");
    expect(useUi.getState().activeCommit?.oid).toBe("c1oid");
    await goBack();
    expect(useUi.getState().activeCommit).toBeNull();
    expect(useUi.getState().pr).toEqual(pr);
  });
});
