import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type {
  DiffFile,
  SessionPayload,
  WalkMark,
  WalkPicture,
  WalkPlace,
  Walkthrough,
} from "@purr/api-types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toggleCurrentHunkReviewed, toggleReviewed } from "./actions.ts";
import { incarnationOf } from "./api.ts";
import { QUIET_MS } from "./components/walk/usePathFollower.ts";
import * as sight from "./lib/linesInSight.ts";
import { readGlobal } from "./lib/uiState.ts";
import { diffKey, marksKey, sessionKey } from "./queries.ts";
import { aiWalkthroughKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { setFileFilterQuery, setShowWalkPicture, useUi } from "./store.ts";
import { emptyMarks, fixtureRef, makeSession, seedSession } from "./test/fixtures.tsx";
import { makeWalkthrough, walkFile, walkPart, walkStop } from "./test/walkFixtures.ts";
import {
  bootWalkApp,
  walkSettled,
  whereabouts,
  WALK_REVS,
  type WalkWorld,
} from "./test/walkWorld.tsx";
import { goToStop, isWalking } from "./walk.ts";

// All of the app is drawn in each: on a busy machine that is slow.
vi.setConfig({ testTimeout: 30_000 });

const FILES = {
  "src/a.ts": [" 3", "+2", " 30", "+3", " 3"],
  "src/a.test.ts": [" 3", "+2", " 3"],
  "src/b.ts": [" 3", "-1", "+1", " 3"],
  "src/c.ts": ["+2", " 3"],
};
const after = (path: string, from: number, to = from): WalkPlace => ({
  path,
  side: "after",
  from,
  to,
});

const table = (id: string, name: string, marks: WalkMark[]): WalkPicture => ({
  id,
  name,
  drawing: { kind: "table", columns: ["Now"], rows: marks.map((mark) => [mark]) },
});

const TABLE = table("cases", "Case by case", [
  { text: "reads it", at: [after("src/a.ts", 4, 5)] },
  { text: "reads it too", at: [after("src/a.ts", 4, 5)] },
  { text: "drops it", at: [after("src/b.ts", 4)] },
  { text: "was dropped", at: [{ ...after("src/b.ts", 4), side: "before" }] },
  { text: "counts", at: [after("src/a.ts", 36, 38)] },
  { text: "as it was", at: [after("src/a.ts", 20, 21)] },
  { text: "in another file", at: [after("lib/far.ts", 7, 8)] },
  { text: "<b>stores</b> it", isOutside: true, at: [after("lib/uses.ts", 2)] },
  { text: "nobody knows" },
]);
const FLOW: WalkPicture = {
  id: "way",
  name: "Where it goes",
  drawing: {
    kind: "flow",
    lanes: ["Worker"],
    boxes: [
      { id: "1", text: "Sender", lane: 0, column: 0, when: "both" },
      { id: "2", text: "Reader", lane: 0, column: 1, when: "both" },
    ],
    arrows: [
      { from: "1", to: "2", text: "asks", at: [after("src/a.ts", 4), after("src/b.ts", 4)] },
    ],
  },
};
const OVERALL = table("where-it-went", "Where the change went", [
  { text: "One pile", at: [after("src/a.ts", 4, 5)] },
]);

const TEST = { change: after("src/a.ts", 4, 5), asserted: after("src/a.test.ts", 4) };
const WALK = makeWalkthrough(
  [
    {
      ...walkPart("p", [
        walkStop("one", [
          walkFile("src/a.ts", [[4, 5]], [], { look: after("src/a.ts", 4, 5), test: TEST }),
          walkFile("src/a.test.ts", [[4, 5]]),
        ]),
        walkStop("two", [walkFile("src/b.ts", [[4, 4]], [[4, 4]]), walkFile("src/c.ts", [[1, 2]])]),
      ]),
      pictures: [TABLE, FLOW],
    },
    walkPart("q", [walkStop("three", [walkFile("src/a.ts", [[36, 38]])])]),
  ],
  { revs: WALK_REVS },
);

const linesAt = (path: string, rev: string): string[] =>
  Array.from({ length: 60 }, (_, at) => `${rev} ${path} <i>${String(at + 1)}</i>`);

const start = (
  walk: Walkthrough = WALK,
  world: Parameters<typeof bootWalkApp>[2] = { linesAt },
): Promise<WalkWorld> => bootWalkApp(walk, FILES, world);

const picture = (name = "Case by case"): HTMLElement => screen.getByRole("group", { name });
const marks = (): string[] =>
  [...picture().querySelectorAll("button")].map((one) => one.getAttribute("aria-label")!);
const here = (): string[] => marks().filter((name) => name.includes("you are here"));
const click = async (name: string | RegExp, inside = picture()): Promise<void> => {
  fireEvent.click(within(inside).getByRole("button", { name }));
  await walkSettled();
};
const press = async (key: string): Promise<void> => {
  fireEvent.keyDown(document.body, { key });
  await walkSettled();
};
const words = (path: string): string =>
  document
    .querySelector(`[data-section-path="${path}"] [data-in-picture]`)!
    .textContent.replaceAll("\n", " ");
const over = (): HTMLElement | null => document.querySelector("[data-walk-beside]");
const peeks = (): string[] =>
  [...over()!.querySelectorAll("[data-walk-peek] > header")].map((head) => head.textContent);
const lit = (): string[] =>
  [...over()!.querySelectorAll("[data-excerpt-anchor]")].map((row) => row.textContent);
/** The lines that the next `r` marks, as they are sent. */
const markedBy = async (world: WalkWorld): Promise<string[]> => {
  const before = world.bodies().length;
  await press("r");
  return world
    .bodies()
    .slice(before)
    .flatMap(({ changes }) =>
      changes.map((one) => `${one.path} ${one.side} ${String(one.start)}-${String(one.end)}`),
    );
};
const openFile = async (end = 0): Promise<void> => {
  const peek = over()!.querySelectorAll<HTMLElement>("[data-walk-peek]")[end]!;
  fireEvent.click(within(peek).getByRole("button", { name: "Open the file" }));
  await walkSettled();
};
/** What the active panel has open, where that is a file at a version. */
const blob = (): string | null => {
  const { panels } = useUi.getState();
  const panel = panels.panels.find(({ id }) => id === panels.active);
  const visit = panel?.kind === "blob" ? panel : undefined;
  return visit === undefined ? null : `${String(visit.rev)} ${String(visit.path)}`;
};
/** The page after a push, before `answer` gives the walkthrough of its versions. */
const push = async (): Promise<{ answer: (walk: Walkthrough) => Promise<void> }> => {
  const revs = { ...WALK_REVS, right: "pushed-sha" };
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
  const pushed = makeSession({ ...session, snapshotId: "snap-2", head: revs.right });
  act(() => {
    // The files are as they were.
    const queryKey = diffKey(fixtureRef, "snap-1", "head", "", 3, false).slice(0, 4);
    for (const [key, diff] of queryClient.getQueriesData<DiffFile>({ queryKey })) {
      queryClient.setQueryData(key.with(3, "snap-2"), diff && { ...diff, revs });
    }
    queryClient.setQueryData(marksKey(fixtureRef, "snap-2", "head", "shown"), {
      ...emptyMarks,
      base: revs.left,
      head: revs.right,
    });
    seedSession(queryClient, fixtureRef, pushed);
  });
  await walkSettled();
  return {
    answer: async (walk) => {
      act(() => {
        queryClient.setQueryData(
          aiWalkthroughKey(fixtureRef, incarnationOf(pushed), "snap-2", "head", "shown", WALK.id),
          { revs, walkthrough: { ...walk, revs } },
        );
      });
      await walkSettled();
    },
  };
};
/** `WALK` with `marks` in place of those of the table. */
const withTable = (...cells: WalkMark[]): Walkthrough => ({
  ...WALK,
  parts: WALK.parts.map((part) =>
    part.id === "p" ? { ...part, pictures: [table("cases", "Case by case", cells)] } : part,
  ),
});
const arrowOf = (...at: WalkPlace[]): Walkthrough => ({
  ...WALK,
  parts: WALK.parts.map((part) =>
    part.id === "p" && FLOW.drawing.kind === "flow"
      ? {
          ...part,
          pictures: [
            {
              ...FLOW,
              drawing: { ...FLOW.drawing, arrows: [{ from: "1", to: "2", text: "asks", at }] },
            },
          ],
        }
      : part,
  ),
});
/** `arrowOf`, with no word on it. */
const mute = (...at: WalkPlace[]): Walkthrough => {
  const walk = arrowOf(...at);
  const silent = (one: WalkPicture): WalkPicture =>
    one.drawing.kind === "flow"
      ? {
          ...one,
          drawing: {
            ...one.drawing,
            arrows: one.drawing.arrows.map((arrow) => ({ ...arrow, text: undefined })),
          },
        }
      : one;
  const parts = walk.parts.map((part) => ({ ...part, pictures: part.pictures.map(silent) }));
  return { ...walk, parts };
};
const bar = (): HTMLElement => screen.getByRole("group", { name: "Walkthrough" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the picture over the code of a stop", () => {
  it("shows the reader where they are in it, at every step", async () => {
    await start();
    expect(here()).toEqual(["Now: reads it, you are here"]);
    expect(words("src/a.ts")).toBe("In the picture: reads it");
    // A test is where what it checks is.
    expect(words("src/a.test.ts")).toBe("Belongs to: reads it");
    act(() => goToStop(1));
    await walkSettled();
    expect(here()).toEqual(["Now: drops it, you are here"]);
    expect(words("src/c.ts")).toBe("Not in the picture");
  });

  it("has its other pictures behind their names", async () => {
    await start();
    fireEvent.click(screen.getByRole("radio", { name: "Where it goes" }));
    expect(picture("Where it goes")).toBeDefined();
    // Of the whole part: the next stop shows the same one.
    act(() => goToStop(1));
    await walkSettled();
    expect(picture("Where it goes")).toBeDefined();
  });

  it("is hidden for every walkthrough until it is shown again", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Hide picture" }));
    expect(screen.queryByRole("group", { name: "Case by case" })).toBeNull();
    expect(readGlobal().showWalkPicture).toBe(false);
    // What it calls each file stays by its name.
    expect(words("src/a.ts")).toBe("In the picture: reads it");
    act(() => goToStop(1));
    await walkSettled();
    expect(words("src/b.ts")).toBe("In the picture: drops it");
    fireEvent.click(screen.getByRole("button", { name: "Show picture" }));
    expect(picture()).toBeDefined();
    expect(readGlobal().showWalkPicture).toBe(true);
  });

  it("says where the change went over the first stop only, and comes late in no one's place", async () => {
    await start();
    act(() => {
      queryClient.setQueryData(
        aiWalkthroughKey(
          fixtureRef,
          incarnationOf(makeSession({ snapshotId: "snap-1" })),
          "snap-1",
          "head",
          "shown",
          WALK.id,
        ),
        { revs: WALK_REVS, walkthrough: { ...WALK, overall: OVERALL } },
      );
    });
    await walkSettled();
    expect(picture()).toBeDefined();
    fireEvent.click(screen.getByRole("radio", { name: "Where the change went" }));
    expect(picture("Where the change went")).toBeDefined();
    act(() => goToStop(1));
    await walkSettled();
    expect(screen.queryByRole("radio", { name: "Where the change went" })).toBeNull();
  });

  it("can be shown in the step it came late in, too, where pictures are hidden", async () => {
    const parts = WALK.parts.map((part) => ({ ...part, pictures: [] }));
    await start({ ...WALK, parts });
    act(() => setShowWalkPicture(false));
    expect(screen.queryByRole("button", { name: "Show picture" })).toBeNull();
    act(() => {
      const session = makeSession({ snapshotId: "snap-1" });
      queryClient.setQueryData(
        aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown", WALK.id),
        { revs: WALK_REVS, walkthrough: { ...WALK, parts, overall: OVERALL } },
      );
    });
    await walkSettled();
    expect(screen.queryByRole("group", { name: "Where the change went" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show picture" }));
    await walkSettled();
    expect(picture("Where the change went")).toBeDefined();
  });

  it("ticks what is reviewed, but not where the change went", async () => {
    await start({ ...WALK, overall: OVERALL });
    await press("r");
    await press("j");
    expect(marks().filter((name) => name.includes("reviewed"))).toEqual([
      "Now: reads it, reviewed",
      "Now: reads it too, reviewed",
    ]);
    await press("k");
    fireEvent.click(screen.getByRole("radio", { name: "Where the change went" }));
    act(() => useUi.setState({ path: "src/a.test.ts" }));
    expect(
      within(picture("Where the change went")).queryByRole("button", { name: /reviewed/ }),
    ).toBeNull();
  });
});

describe("what is on screen", () => {
  /** Scrolls the page, and waits until it is at rest. */
  const scroll = async (): Promise<void> => {
    fireEvent.scroll(document.querySelector("[data-diff-root]")!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2 * QUIET_MS));
    });
  };

  it("is noted once, and again only when it is something else", async () => {
    await start();
    await scroll();
    const { walkSeen } = useUi.getState();
    expect(Object.values(walkSeen)).toMatchObject([{ stop: "one", file: "src/a.ts" }]);
    await scroll();
    expect(useUi.getState().walkSeen).toBe(walkSeen);
  });

  it("is not read where there is no picture to say it in", async () => {
    await start({ ...WALK, parts: WALK.parts.map((part) => ({ ...part, pictures: [] })) });
    const read = vi.spyOn(sight, "linesInSight");
    await scroll();
    expect(read).not.toHaveBeenCalled();
    expect(useUi.getState().walkSeen).toEqual({});
  });
});

describe("a click in a picture", () => {
  it("goes to its lines in the stop that has them, off the path, and marks nothing", async () => {
    const world = await start();
    await click("Now: drops it");
    expect(whereabouts()).toBe("two src/b.ts");
    expect(document.querySelector("tr.lit")?.getAttribute("data-right-key")).toBe("RIGHT:4");
    expect(here()).toEqual(["Now: drops it, you are here"]);
    expect(bar().textContent).toContain("You left the path");
    expect(world.writes()).toEqual([]);
    await press("Escape");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("goes to the lines of the mark that was clicked, of two with the same ones", async () => {
    await start();
    await click(/reads it too/);
    expect(here()).toEqual(["Now: reads it too, you are here"]);
  });

  it("opens a stop of another part", async () => {
    await start();
    await click("Now: counts, in this file");
    expect(whereabouts()).toBe("three src/a.ts");
  });

  it("opens lines that did not change over the page, where nothing can be marked", async () => {
    const world = await start();
    await click("Now: as it was, in this file");
    expect(peeks()).toEqual([
      expect.stringMatching(/^src\/a\.tslines 20 to 21not changed in this PR/),
    ]);
    expect(lit().join()).toContain("head-sha src/a.ts <i>20</i>");
    expect(lit()).toHaveLength(2);
    expect(bar().textContent).toContain("as it was");
    for (const key of ["r", "j", "n"]) await press(key);
    expect(over()).not.toBeNull();
    expect(whereabouts()).toBe("one src/a.ts");
    expect(world.writes()).toEqual([]);
    await press("Escape");
    expect(over()).toBeNull();
    expect(bar().textContent).toContain("Mark a.ts reviewed");
    await press("r");
    expect(world.writes()).toHaveLength(1);
  });

  it("covers the swapped names of a stop: a tick in the list asks first, and nothing else marks", async () => {
    const group = walkStop(
      "same",
      ["src/a.ts", "src/b.ts"].map((path) => walkFile(path, [[4, 4]], [[4, 4]])),
      {
        kind: "same",
        title: "Every caller",
        places: 2,
        swaps: [{ from: "getUser", to: "fetchUser" }],
      },
    );
    const world = await bootWalkApp(
      makeWalkthrough(
        [
          {
            ...walkPart("p", [group]),
            pictures: [
              table("cases", "Case by case", [{ text: "as it was", at: [after("src/a.ts", 3)] }]),
            ],
          },
        ],
        { revs: WALK_REVS },
      ),
      { "src/a.ts": [" 3", "-1", "+1", " 3"], "src/b.ts": [" 3", "-1", "+1", " 3"] },
      { linesAt },
    );
    const tick = (): HTMLElement => screen.getByRole("checkbox", { name: /^Mark Every caller as/ });
    const ask = (): HTMLElement | null =>
      screen.queryByRole("group", { name: "Before you mark this" });
    await click(/^Now: as it was/);
    expect(over()).not.toBeNull();

    // As the command palette does, which opens over anything.
    act(() => toggleReviewed());
    await act(() => toggleCurrentHunkReviewed());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(useUi.getState().toast?.message).toContain("not on the page yet");

    fireEvent.click(tick());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(ask()!.textContent).toBe(
      "The same edit is in 2 places in 2 files:getUser → fetchUserMark all 2 placesNot now",
    );
    // Back on the page, the names are read there: the tick needs no question any more.
    await press("Escape");
    if (over() !== null) await press("Escape");
    expect(over()).toBeNull();
    expect(ask()).toBeNull();
    await click(/^Now: as it was/);
    // One file of it is one place.
    fireEvent.click(screen.getByRole("checkbox", { name: /^Mark src\/b\.ts as/ }));
    await walkSettled();
    expect(ask()!.textContent).toBe(
      "The same edit is in 1 place in 1 file:getUser → fetchUserMark this place reviewedNot now",
    );
    fireEvent.click(within(ask()!).getByRole("button", { name: "Not now" }));
    fireEvent.click(tick());
    fireEvent.click(within(ask()!).getByRole("button", { name: "Mark all 2 places" }));
    await walkSettled();
    expect(world.writes()).toEqual([{ on: ["src/a.ts", "src/b.ts"], off: [] }]);
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("opens a file the change does not have, by the repository", async () => {
    await start();
    await click("Now: in another file");
    expect(peeks()[0]).toContain("not changed in this PR");
    expect(lit().join()).toContain("lib/far.ts <i>7</i>");
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => (typeof url === "string" ? url : ""));
    expect(asked.filter((url) => url.includes("/lines?") && url.includes("far.ts"))).toEqual([
      expect.stringContaining("/repo/"),
    ]);
    fireEvent.click(within(over()!).getByRole("button", { name: "Open the file" }));
    await walkSettled();
    expect(over()).toBeNull();
    const { panels } = useUi.getState();
    expect(panels.panels.find(({ id }) => id === panels.active)).toMatchObject({
      kind: "blob",
      path: "lib/far.ts",
    });
  });

  it("opens the line that uses something outside the repository, and says so", async () => {
    await start();
    await click(/stores/);
    expect(over()!.textContent).toContain("outside the repository. These lines use it");
    // Words of the picture and lines of a file are text, whatever is in them.
    expect(bar().textContent).toContain("<b>stores</b> it");
    expect(lit().join()).toContain("<i>2</i>");
    expect(over()!.querySelector("td i")).toBeNull();
  });

  it("opens a file the filter hides, and says that", async () => {
    await start();
    act(() => setFileFilterQuery("a.ts"));
    await click("Now: drops it");
    expect(peeks()[0]).toContain("hidden by your filter");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("says that lines cannot be read, or are not there", async () => {
    await start(WALK, { linesAt: (path) => (path === "lib/far.ts" ? null : ["one line"]) });
    await click("Now: in another file");
    await vi.waitFor(() =>
      expect(within(over()!).getByRole("alert").textContent).toContain("could not be read"),
    );
    // The picture stays over it, and another mark of it takes its place.
    await click("Now: as it was, in this file");
    expect(over()!.textContent).toContain("not in this version of the file");
  });

  it("opens both ends of an arrow, each with its name", async () => {
    await start();
    fireEvent.click(screen.getByRole("radio", { name: "Where it goes" }));
    await click(/asks/, picture("Where it goes"));
    expect(peeks()).toEqual([
      expect.stringMatching(/^Sendersrc\/a\.tsline 4/),
      expect.stringMatching(/^Readersrc\/b\.tsline 4/),
    ]);
    fireEvent.click(
      within(over()!.querySelectorAll<HTMLElement>("[data-walk-peek]")[1]!).getByRole("button", {
        name: "Open the file",
      }),
    );
    await walkSettled();
    expect(over()).toBeNull();
    expect(whereabouts()).toBe("two src/b.ts");
  });
});

describe("a change and its test", () => {
  it("are shown one over the other, and closed to the same page", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "See it with its test" }));
    await walkSettled();
    expect(peeks()).toEqual([
      expect.stringMatching(/^The changesrc\/a\.tslines 4 to 5/),
      expect.stringMatching(/^What the test checkssrc\/a\.test\.tsline 4/),
    ]);
    fireEvent.click(within(bar()).getByRole("button", { name: /Back to your place/ }));
    expect(over()).toBeNull();
    expect(isWalking()).toBe(true);
    expect(whereabouts()).toBe("one src/a.ts");
  });
});

describe("where a place leads", () => {
  const [OWN, OTHER] = [after("src/a.ts", 4, 5), after("src/a.ts", 36, 38)];

  it("is the stop that has its lines, by whichever way, and `r` marks those", async () => {
    const world = await start(arrowOf(OWN, OTHER));
    const arrow = () => click(/asks/, picture("Where it goes"));
    await arrow();
    await openFile(1);
    expect(whereabouts()).toBe("three src/a.ts");
    expect(await markedBy(world)).toEqual(["src/a.ts RIGHT 36-38"]);
    expect(whereabouts()).toBe("one src/a.ts");
    await arrow();
    await openFile(0);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(await markedBy(world)).toEqual(["src/a.ts RIGHT 4-5"]);
  });

  it("is that stop for a mark, and for the lines of a test", async () => {
    const test = { change: OWN, asserted: OTHER };
    const walk = withTable(
      { text: "both", at: [after("src/a.ts", 4, 38)] },
      { text: "counts", at: [OTHER] },
    );
    const files = walk.parts[0]!.stops[0]!.files.map((file) =>
      file.test ? { ...file, test } : file,
    );
    const [part, ...others] = walk.parts;
    const [stop, ...stops] = part!.stops;
    const world = await start({
      ...walk,
      parts: [{ ...part!, stops: [{ ...stop!, files }, ...stops] }, ...others],
    });
    fireEvent.click(screen.getByRole("button", { name: "See it with its test" }));
    await walkSettled();
    await openFile(1);
    expect(whereabouts()).toBe("three src/a.ts");
    expect(await markedBy(world)).toEqual(["src/a.ts RIGHT 36-38"]);
    // The stop on the page has one of these lines.
    await click(/both/);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(await markedBy(world)).toEqual(["src/a.ts RIGHT 4-5"]);
    cleanup();
    const again = await start(walk);
    await click(/counts/);
    expect(whereabouts()).toBe("three src/a.ts");
    expect(await markedBy(again)).toEqual(["src/a.ts RIGHT 36-38"]);
  });

  it("is beside the page for a line of a file that changed without lines, then the file", async () => {
    const world = await start({
      ...withTable({ text: "moves", at: [after("src/c.ts", 2)] }),
      parts: withTable({ text: "moves", at: [after("src/c.ts", 2)] }).parts.map((part) => ({
        ...part,
        stops: part.stops.map((stop) => ({
          ...stop,
          files: stop.files.map((file) =>
            file.path === "src/c.ts" ? { ...walkFile("src/c.ts", [], []), isLineless: true } : file,
          ),
        })),
      })),
    });
    await click(/moves/);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(peeks()[0]).toContain("not changed in this PR");
    expect(lit()).toHaveLength(1);
    await openFile();
    expect(blob()).toBe("head-sha src/c.ts");
    expect(await markedBy(world)).toEqual([]);
  });

  it("does not call lines unchanged while whitespace is hidden", async () => {
    await start();
    act(() => useUi.setState({ hideWhitespace: true }));
    await walkSettled();
    await click(/as it was/);
    expect(peeks()[0]).toContain("not shown while whitespace is hidden");
    // One the change does not have at all did not change, whatever is hidden.
    await click(/in another file/);
    expect(peeks()[0]).toContain("not changed in this PR");
  });

  it("is one line for an arrow with one place, wherever it is", async () => {
    await start(arrowOf(after("src/b.ts", 4)));
    await click(/asks/, picture("Where it goes"));
    expect(over()).toBeNull();
    expect(whereabouts()).toBe("two src/b.ts");
    cleanup();
    await start(arrowOf(after("src/a.ts", 20)));
    const arrow = within(picture("Where it goes")).getByRole("button", { name: /asks/ });
    expect(arrow.getAttribute("aria-label")).toContain("opens src/a.ts, line 20");
    expect(arrow.title).toBe("Opens src/a.ts, line 20");
    await click(/asks/, picture("Where it goes"));
    expect(peeks()).toEqual([expect.stringMatching(/^src\/a\.tsline 20/)]);
    expect(bar().textContent).toContain("asks");
  });

  it("is named by that place for an arrow with one and no words, not by two ends", async () => {
    await start(mute({ ...after("src/a.ts", 20), side: "before" }));
    await click(/opens src\/a\.ts, line 20, before the change/, picture("Where it goes"));
    expect(bar().textContent).toContain("src/a.ts, line 20, before the change");
    expect(bar().textContent).not.toContain("Reader");
  });
});

describe("lines shown over the page, after a push", () => {
  const asItWas = (...at: WalkPlace[]): WalkMark => ({
    text: "as it was",
    ...(at.length === 0 ? {} : { at }),
  });

  it("stay those of their versions, until the same mark has others", async () => {
    // What was read of the versions before is not asked again: the new snapshot has no such lines.
    await start(withTable(asItWas(after("src/a.ts", 20, 21))), {
      linesAt: (path, rev, snapshot) =>
        (snapshot === "snap-1") === (rev === WALK_REVS.right) ? linesAt(path, rev) : null,
    });
    await click(/as it was/);
    const before = lit();
    const { answer } = await push();
    expect(lit()).toEqual(before);
    expect(before.join()).toContain("head-sha src/a.ts <i>20</i>");
    expect(within(over()!).queryByRole("button", { name: "Open the file" })).toBeNull();
    await answer(withTable(asItWas(after("src/a.ts", 24, 25))));
    expect(lit().join()).toContain("pushed-sha src/a.ts <i>24</i>");
    expect(lit()).toHaveLength(2);
    await openFile();
    expect(blob()).toBe("pushed-sha src/a.ts");
  });

  it("have the name of their new place where nobody has a word for them", async () => {
    await start(mute(after("src/a.ts", 20)));
    await click(/opens src\/a\.ts, line 20/, picture("Where it goes"));
    const { answer } = await push();
    for (const line of [20, 24]) {
      if (line === 24) await answer(mute(after("src/a.ts", line)));
      const name = `src/a.ts, line ${String(line)}`;
      expect(peeks()).toEqual([expect.stringContaining(`line ${String(line)}`)]);
      expect(bar().textContent).toContain(name);
      expect(over()!.getAttribute("aria-label")).toBe(name);
    }
  });

  it.each([
    ["the mark has no lines any more", withTable(asItWas())],
    ["another mark is in its place", withTable({ text: "new", at: [after("src/a.ts", 20, 21)] })],
  ])("close, and say so, when %s", async (_why, walk) => {
    await start(withTable(asItWas(after("src/a.ts", 20, 21))));
    await click(/as it was/);
    await (await push()).answer(walk);
    expect(over()).toBeNull();
    expect(useUi.getState().toast?.message).toBe(
      "The code changed, so this place is not known any more.",
    );
    expect(lit).toThrow();
  });

  it("close where purr drew the picture, which has other rows for other versions", async () => {
    const moved = (...at: WalkPlace[]): Walkthrough => ({
      ...WALK,
      overall: table("where-it-went", "Where the change went", [{ text: "moved here", at }]),
    });
    await start(moved(after("src/a.ts", 4), after("src/b.ts", 4)));
    fireEvent.click(screen.getByRole("radio", { name: "Where the change went" }));
    await click(/moved here/, picture("Where the change went"));
    expect(peeks()).toHaveLength(2);
    await (await push()).answer(moved(after("lib/far.ts", 7), after("lib/uses.ts", 2)));
    expect(over()).toBeNull();
    expect(useUi.getState().toast?.message).toBe(
      "The code changed, so this place is not known any more.",
    );
  });

  it("close for a change that has no test any more", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "See it with its test" }));
    await walkSettled();
    const [first, ...others] = WALK.parts;
    const stops = first!.stops.map((stop) => ({
      ...stop,
      files: stop.files.map((file) => ({ ...file, test: undefined })),
    }));
    await (await push()).answer({ ...WALK, parts: [{ ...first!, stops }, ...others] });
    expect(over()).toBeNull();
    expect(useUi.getState().toast?.message).toContain("not known any more");
  });
});

describe("the page of a stop, after a push", () => {
  const litRows = (): (string | null)[] =>
    [...document.querySelectorAll("tr.lit")].map((row) => row.getAttribute("data-right-key"));

  it("has no lines lit that a click led to before it", async () => {
    await start();
    await click("Now: counts, in this file");
    expect(litRows()).toEqual(["RIGHT:36", "RIGHT:37", "RIGHT:38"]);
    const { answer } = await push();
    await answer(WALK);
    expect(whereabouts()).toBe("three src/a.ts");
    expect(litRows()).toEqual([]);
  });

  it("has the picture as it is drawn now, where it was, with its new places", async () => {
    await start(withTable({ text: "reads it too", at: [after("src/a.ts", 4, 5)] }));
    const { answer } = await push();
    await answer(
      withTable({ text: "reads it now", at: [after("src/a.ts", 4, 5)] }, { text: "and more" }),
    );
    await vi.waitFor(() => expect(here()).toEqual(["Now: reads it now, you are here"]));
    expect(words("src/a.ts")).toBe("In the picture: reads it now");
    expect(screen.getByRole("button", { name: "Hide picture" })).toBeDefined();
  });

  it("has the new picture for the next step", async () => {
    await start();
    const { answer } = await push();
    await answer(withTable({ text: "drops it now", at: [after("src/b.ts", 4)] }));
    act(() => goToStop(1));
    await walkSettled();
    expect(here()).toEqual(["Now: drops it now, you are here"]);
  });
});

describe("a test, and where the change went", () => {
  it("has the mark of what it checks, in the drawing as in its header", async () => {
    await start();
    act(() =>
      useUi.setState((state) => ({
        path: "src/a.test.ts",
        panels: {
          ...state.panels,
          panels: state.panels.panels.map((panel) => ({ ...panel, path: "src/a.test.ts" })),
        },
      })),
    );
    await vi.waitFor(() => expect(words("src/a.test.ts")).toBe("Belongs to: reads it"));
    expect(marks()).toContain("Now: reads it, checked by this test");
    expect(here()).toEqual([]);
  });

  it("says in the header what the drawing marks", async () => {
    await start({ ...WALK, overall: OVERALL });
    fireEvent.click(screen.getByRole("radio", { name: "Where the change went" }));
    const drawn = within(picture("Where the change went"));
    expect(drawn.getByRole("button", { name: /One pile, you are here/ })).toBeDefined();
    expect(words("src/a.ts")).toBe("In the picture: One pile");
  });
});
