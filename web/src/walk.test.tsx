import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { Walkthrough } from "@purr/api-types";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { toggleReviewed } from "./actions.ts";
import { incarnationOf } from "./api.ts";
import { aiWalkthroughKey } from "./queries/keys.ts";
import { diffKey, SNIPPET_CONTEXT } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { diffOf, fileRows, hunksAt } from "./test/diffRows.ts";
import { setFileFilterQuery, setPanelSection, useUi } from "./store.ts";
import { fixtureRef, makeSession } from "./test/fixtures.tsx";
import { makeWalkthrough, walkFile, walkPart, walkStop } from "./test/walkFixtures.ts";
import {
  showWalkPage,
  walkSettled,
  walkWorld,
  whereabouts,
  WALK_REVS,
  type WalkWorld,
} from "./test/walkWorld.tsx";
import { goToStop, goToUndone, registerFollower, setSidebarMode } from "./walk.ts";

const FILES = {
  "src/a.ts": [" 3", "+2", " 10", "+3", " 3"],
  "src/a.test.ts": [" 3", "+2", " 3"],
  "src/b.ts": [" 3", "-1", "+1", " 3"],
  "src/s1.ts": ["-1", "+1", " 3"],
  "src/s2.ts": ["-1", "+1", " 3"],
  "src/s3.ts": ["-1", "+1", " 3"],
  "bin/run.sh": [" 3"],
  "bun.lock": ["+1", " 3"],
};

const swapped = (path: string) => walkFile(path, [[1, 1]], [[1, 1]]);

const ONE = walkStop("one", [
  walkFile("src/a.ts", [[4, 5]], [], {
    sentence: {
      say: "Now **bold** <b>words</b>.",
      at: { path: "src/a.ts", side: "after", from: 4, to: 5 },
    },
    check: { ask: "Is it safe?", at: { path: "src/a.ts", side: "after", from: 5, to: 5 } },
  }),
  walkFile("src/a.test.ts", [[4, 5]]),
]);
const TWO = walkStop("two", [walkFile("src/b.ts", [[4, 4]], [[4, 4]])]);
const THREE = walkStop("three", [walkFile("src/a.ts", [[16, 18]])]);
const SAME = walkStop("same", [swapped("src/s1.ts"), swapped("src/s2.ts"), swapped("src/s3.ts")], {
  kind: "same",
  title: "Every caller",
  places: 3,
  swaps: [{ from: "getUser", to: "fetchUser" }],
});
const UNPLACED = walkStop("unplaced", [walkFile("bin/run.sh", [], [], { isLineless: true })], {
  kind: "unplaced",
  title: "Unplaced changes",
});
const REST = walkStop("rest", [walkFile("bun.lock", [[1, 1]])], {
  kind: "rest",
  title: "Lockfiles",
  rule: "Lockfiles are written by a tool.",
});

const WALK = makeWalkthrough([walkPart("p", [ONE, TWO]), walkPart("q", [THREE, SAME])], {
  revs: WALK_REVS,
  last: [UNPLACED, REST],
});

/** The path, a step in a line: where `r` goes. */
const PATH = [
  "one src/a.ts",
  "one src/a.test.ts",
  "two src/b.ts",
  "three src/a.ts",
  "same src/s1.ts",
  "unplaced bin/run.sh",
  "rest bun.lock",
];

const start = async (
  walk: Walkthrough = WALK,
  files: Record<string, string[]> = FILES,
  over: Parameters<typeof walkWorld>[2] = {},
): Promise<WalkWorld> => {
  const world = walkWorld(walk, files, over);
  showWalkPage(Object.keys(files)[0]!);
  fireEvent.click(screen.getByRole("radio", { name: "Walkthrough" }));
  await walkSettled();
  return world;
};

const list = (): HTMLElement => screen.getByRole("navigation", { name: "Walkthrough" });
const rows = (): string[] =>
  [...list().querySelectorAll<HTMLElement>("[data-walk-row]")].map((row) => {
    const tick = within(row).getByRole<HTMLInputElement>("checkbox");
    const mark = tick.checked ? "x" : tick.indeterminate ? "-" : " ";
    const texts = [...within(row).getByRole("button").children].map((one) => one.textContent);
    return `[${mark}] ${texts.join(" ")}${row.dataset["current"] === undefined ? "" : " <"}`;
  });
const tickOf = (name: string): HTMLInputElement =>
  within(list()).getByRole<HTMLInputElement>("checkbox", { name: new RegExp(`^Mark ${name} as`) });
const open = (name: string): void => {
  fireEvent.click(within(list()).getByRole("button", { name: new RegExp(`^${name}`) }));
};
const bar = (): HTMLElement => screen.getByRole("group", { name: "Walkthrough" });
const barText = (): string => bar().textContent;
const press = async (name: string | RegExp): Promise<void> => {
  fireEvent.click(within(bar()).getByRole("button", { name }));
  await walkSettled();
};
const page = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the list of a walkthrough", () => {
  it("has the parts, the stops of the one the reader is in, and the files of a stop with more", async () => {
    await start();
    expect(rows()).toEqual([
      "[ ] Part p 6",
      "[ ] Stop one 4",
      "[ ] a.ts 2 <",
      "[ ] a.test.ts 2",
      "[ ] Stop two 2",
      "[ ] Part q 9",
      "[ ] Unplaced changes",
      "[ ] Lockfiles 1",
    ]);
    expect(screen.getByText("0 of 16 changed lines reviewed")).toBeDefined();
  });

  it("has the stops and no word of parts when there is one", async () => {
    await start(makeWalkthrough([walkPart("p", [ONE, TWO])], { revs: WALK_REVS }));
    expect(rows()).toEqual(["[ ] Stop one 4", "[ ] a.ts 2 <", "[ ] a.test.ts 2", "[ ] Stop two 2"]);
    expect(barText()).not.toContain("part");
  });

  it("marks a part in one write, that one undo takes back", async () => {
    const world = await start();
    fireEvent.click(tickOf("Part q"));
    fireEvent.click(await screen.findByRole("button", { name: "Mark 4 files reviewed" }));
    await walkSettled();
    // The lines another part has of a.ts are not its own.
    expect(world.writes()).toEqual([
      { on: ["src/s1.ts", "src/s2.ts", "src/s3.ts", "src/a.ts"], off: [] },
    ]);
    expect(world.marked()["src/a.ts"]).toEqual({ oldLines: [], newLines: [16, 17, 18] });
    expect(rows()[5]).toBe("[x] Part q 9");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(useUi.getState().toast).toMatchObject({
      message: "Marked 4 files reviewed",
      action: { label: "Undo" },
    });
  });

  it("shows what is reviewed in part, and takes back a whole stop", async () => {
    const world = await start();
    fireEvent.click(tickOf("src/a.test.ts"));
    await walkSettled();
    expect(rows().slice(0, 4)).toEqual([
      "[-] Part p 6",
      "[-] Stop one 4",
      "[ ] a.ts 2 <",
      "[x] a.test.ts 2",
    ]);
    expect(whereabouts()).toBe("one src/a.ts");
    fireEvent.click(tickOf("Stop one"));
    await walkSettled();
    expect(rows()[1]).toBe("[x] Stop one 4");
    fireEvent.click(tickOf("Stop one"));
    await walkSettled();
    expect(rows()[1]).toBe("[ ] Stop one 4");
    expect(world.marked()).toEqual({});
  });

  it("says how many files the filter hides, and that they are not reviewed", async () => {
    await start();
    act(() => setFileFilterQuery("!src/s"));
    expect(screen.getByText("3 more are hidden by the filter, and not reviewed")).toBeDefined();
    expect(rows().some((row) => row.includes("Every caller"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    expect(useUi.getState().filter.query).toBe("");
  });

  it("names what was skipped until it is reviewed", async () => {
    await start();
    await press("Skip for now");
    expect(whereabouts()).toBe("one src/a.test.ts");
    expect(rows()[2]).toBe("[ ] a.ts skipped 2");
    fireEvent.click(tickOf("src/a.ts"));
    await walkSettled();
    expect(rows()[2]).toBe("[x] a.ts 2");
  });

  it("is there with the files of the pull request, at the same line", async () => {
    await start();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    expect(whereabouts()).toBe("files src/a.ts");
    expect(document.querySelector("[data-file-tree]")).not.toBeNull();
    expect(barText()).toBe("All filesBack to the walkthrough");
    await press("Back to the walkthrough");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(barText()).toContain("1 of 7");
  });

  it("is not there without a walkthrough", () => {
    walkWorld(WALK, FILES);
    const session = makeSession({ snapshotId: "snap-1" });
    queryClient.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
      { revs: WALK_REVS, walkthrough: null },
    );
    showWalkPage("src/a.ts");
    expect(screen.queryByRole("radio", { name: "Walkthrough" })).toBeNull();
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
  });
});

describe("the page of a walkthrough", () => {
  const header = (): string => document.querySelector("[data-walk-header]")?.textContent ?? "";

  it("begins with how many things the pull request does", async () => {
    await start();
    expect(header()).toBe(
      "This pull request does 2 separate things. First: Part pProblem pStop one",
    );
    act(() => goToStop(1));
    act(() => goToStop(1));
    await walkSettled();
    expect(whereabouts()).toBe("three src/a.ts");
    expect(header()).toBe("Part qProblem qStop three");
  });

  it("does not count one thing", async () => {
    await start(makeWalkthrough([walkPart("p", [ONE])], { revs: WALK_REVS }));
    expect(header()).toBe("Part pProblem pStop one");
  });

  it("has the title of the stop once, by the header, that stays when the page scrolls", async () => {
    await start();
    expect(screen.getAllByRole("heading", { name: "Stop one" })).toHaveLength(1);
    expect(within(page()).queryByRole("heading", { name: "Stop one" })).toBeNull();
  });

  it("has the sentence and the check of a file as plain text", async () => {
    await start();
    const words = page().querySelector<HTMLElement>("[data-walk-words]")!;
    expect(words.textContent).toBe("Now **bold** <b>words</b>.Check: Is it safe?");
    expect([...words.querySelectorAll("b, strong, a")].map((one) => one.textContent)).toEqual([
      "Check:",
    ]);
  });

  it("shows one place of the same edit, how many there are, and the others when asked", async () => {
    const world = await start();
    open("Part q");
    await walkSettled();
    open("Every caller");
    await walkSettled();
    const shown = (): (string | undefined)[] =>
      [...page().querySelectorAll<HTMLElement>("[data-section-path]")].map(
        (one) => one.dataset["sectionPath"],
      );
    expect(shown()).toEqual(["src/s1.ts"]);
    expect(page().textContent).toContain("getUser → fetchUser");
    expect(page().textContent).toContain(
      "The same edit is in 3 places in 3 files. Purr compared every one: nothing else changes there.",
    );
    fireEvent.click(within(page()).getByRole("button", { name: "Show the other 2" }));
    await walkSettled();
    expect(shown()).toEqual(["src/s1.ts", "src/s2.ts", "src/s3.ts"]);
    expect(barText()).toContain("Mark all 3 places reviewed");
    act(() => toggleReviewed());
    await walkSettled();
    expect(world.writes()).toEqual([{ on: ["src/s1.ts", "src/s2.ts", "src/s3.ts"], off: [] }]);
  });

  it("says by what rule the rest was put aside, and shows its files when asked", async () => {
    await start();
    open("Lockfiles");
    await walkSettled();
    expect(header()).toBe("LockfilesLockfiles are written by a tool.");
    expect(page().querySelector("[data-section-path]")).toBeNull();
    fireEvent.click(within(page()).getByRole("button", { name: "Look" }));
    await walkSettled();
    expect(page().querySelector("[data-section-path]")).not.toBeNull();
  });
});

const AGAIN = makeWalkthrough(
  [
    walkPart("p", [ONE, TWO]),
    walkPart("q", [THREE, { ...SAME, places: 4, files: [...SAME.files, swapped("src/s4.ts")] }]),
  ],
  { revs: WALK_REVS, last: [UNPLACED, REST] },
);
const FILES_AGAIN = { ...FILES, "src/s4.ts": ["-1", "+1", " 3"] };
/** The answer about the same pull request is another one now; the page is still to be drawn. */
const replaceWalk = (walk: Walkthrough): void => {
  const session = makeSession({ snapshotId: "snap-1" });
  queryClient.setQueryData(
    aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
    { revs: walk.revs, walkthrough: walk },
  );
};

describe("a press", () => {
  const main = (name: RegExp): HTMLElement => within(bar()).getByRole("button", { name });
  const goToSame = async (): Promise<WalkWorld> => {
    const world = await start(WALK, FILES_AGAIN);
    open("Part q");
    await walkSettled();
    open("Every caller");
    await walkSettled();
    return world;
  };

  it("marks nothing when the reader has scrolled on to another file, that r is about", async () => {
    const world = await start();
    const button = main(/^Mark a\.ts reviewed/);
    onTestFinished(registerFollower("main", () => setPanelSection("main", "src/a.test.ts")));
    fireEvent.click(button);
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(barText()).toContain("Mark a.test.ts reviewed");
    act(() => toggleReviewed());
    await walkSettled();
    expect(world.marked()).toEqual({ "src/a.test.ts": { oldLines: [], newLines: [4, 5] } });
  });

  it.each([
    ["the main button", () => main(/^Mark all 3 places/)],
    ["the tick of a stop", () => tickOf("Every caller")],
    ["the tick of a file", () => within(page()).getByRole("checkbox", { name: "Reviewed" })],
  ])("on %s marks nothing once the walkthrough is another one", async (_, control) => {
    const world = await goToSame();
    replaceWalk(AGAIN);
    fireEvent.click(control());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(barText()).toContain("Mark all 4 places");
  });

  it.each([
    ["the main button", () => main(/^Mark all \d places/)],
    ["the tick of a stop", () => tickOf("Every caller")],
    ["the tick of a file", () => within(page()).getByRole("checkbox", { name: "Reviewed" })],
  ])(
    "on %s that began before it was drawn again is not for what it says now",
    async (_, control) => {
      const world = await goToSame();
      fireEvent.pointerDown(control());
      act(() => replaceWalk(AGAIN));
      await walkSettled();
      expect(barText()).toContain("Mark all 4 places");
      fireEvent.click(control());
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      fireEvent.pointerDown(control());
      fireEvent.click(control());
      await walkSettled();
      expect(world.bodies()).toHaveLength(1);
    },
  );
});

describe("a tick of the same edit in many places, whose names are not on the screen", () => {
  const ask = (): HTMLElement | null =>
    screen.queryByRole("group", { name: "Before you mark this" });

  it("says them first, and where they are, and marks when told to", async () => {
    const world = await start();
    open("Part q");
    await walkSettled();
    fireEvent.click(tickOf("Every caller"));
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(ask()!.textContent).toBe(
      "The same edit is in 3 places in 3 files:getUser → fetchUserMark all 3 placesNot now",
    );
    fireEvent.click(within(ask()!).getByRole("button", { name: "Not now" }));
    expect(ask()).toBeNull();
    expect(tickOf("Every caller").checked).toBe(false);

    fireEvent.click(tickOf("Every caller"));
    fireEvent.click(within(ask()!).getByRole("button", { name: "Mark all 3 places" }));
    await walkSettled();
    expect(world.writes()).toEqual([{ on: ["src/s1.ts", "src/s2.ts", "src/s3.ts"], off: [] }]);
    expect(ask()).toBeNull();
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("says them for a part that is closed", async () => {
    const world = await start();
    fireEvent.click(tickOf("Part q"));
    await walkSettled();
    expect(ask()!.textContent).toContain("getUser → fetchUser");
    expect(world.bodies()).toEqual([]);
  });

  it("does not ask on the page of the stop, or to take it back", async () => {
    const world = await start();
    open("Part q");
    await walkSettled();
    open("Every caller");
    await walkSettled();
    fireEvent.click(tickOf("Every caller"));
    await walkSettled();
    expect(world.writes()).toHaveLength(1);
    act(() => goToStop(-1));
    await walkSettled();
    fireEvent.click(tickOf("Every caller"));
    await walkSettled();
    expect(world.writes()).toHaveLength(2);
    expect(world.marked()).toEqual({});
  });

  it("asks no more once it would be of other places", async () => {
    const world = await start(WALK, FILES_AGAIN);
    fireEvent.click(tickOf("Part q"));
    const mark = within(ask()!).getByRole("button", { name: "Mark 4 files reviewed" });
    replaceWalk(AGAIN);
    fireEvent.click(mark);
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(ask()).toBeNull();
  });

  it("is closed by Escape", async () => {
    await start();
    fireEvent.click(tickOf("Part q"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(ask()).toBeNull();
  });
});

describe("the bar of a walkthrough", () => {
  it("says where the reader is, what it marks and where that leads", async () => {
    await start();
    expect(barText()).toBe("Back1 of 7Skip for nowNext: a.test.tsMark a.ts reviewed r");
    expect(within(bar()).getByRole<HTMLButtonElement>("button", { name: "Back" }).disabled).toBe(
      true,
    );
    act(() => goToStop(1));
    await walkSettled();
    expect(barText()).toBe("Back3 of 7Skip for nowNext: part 2: Part qMark b.ts reviewed r");
  });

  it("goes back a step and only goes on from one that is reviewed", async () => {
    const world = await start();
    await press(/^Mark a\.ts/);
    expect(whereabouts()).toBe("one src/a.test.ts");
    await press("Back");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(barText()).toBe("Back1 of 7Next: a.test.tsGo on r");
    act(() => toggleReviewed());
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.test.ts");
    expect(world.writes()).toHaveLength(1);
  });

  it("goes back to what was skipped when nothing else is left", async () => {
    await start(makeWalkthrough([walkPart("p", [ONE])], { revs: WALK_REVS }));
    await press("Skip for now");
    expect(barText()).toContain("Next: a.ts, which you skipped");
    act(() => toggleReviewed());
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.ts");
    expect(barText()).toBe("Back1 of 2Mark a.ts reviewed r");
  });

  it("marks nothing while other lines are read", async () => {
    const world = await start();
    act(() => useUi.setState({ hideWhitespace: true }));
    const session = makeSession({ snapshotId: "snap-1" });
    act(() => {
      queryClient.removeQueries({
        queryKey: aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "hidden"),
      });
    });
    act(() => useUi.setState({ hideWhitespace: false }));
    act(() => useUi.setState({ hideWhitespace: true }));
    const main = within(bar()).getByRole<HTMLButtonElement>("button", { name: /^Mark a\.ts/ });
    expect(main.disabled).toBe(true);
    expect(tickOf("Part p").disabled).toBe(true);
    act(() => toggleReviewed());
    await walkSettled();
    expect(world.writes()).toEqual([]);
  });

  it("says that the filter hides the file, and goes on to one it shows", async () => {
    await start();
    act(() => setFileFilterQuery("!a.ts"));
    expect(barText()).toBe("The filter hides this fileGo on r");
    act(() => toggleReviewed());
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.test.ts");
  });
});

describe("the path of a walkthrough", () => {
  it("goes over everything with r alone, in its order, and marks what All changes would", async () => {
    const world = await start();
    const been: string[] = [];
    while (document.querySelector("[data-walk-end]") === null && been.length < 20) {
      been.push(whereabouts());
      act(() => toggleReviewed());
      await walkSettled();
    }
    expect(been).toEqual(PATH);
    expect(screen.getByRole("heading", { name: "Everything is reviewed" })).toBeDefined();
    const byPath = world.marked();
    cleanup();

    const all = walkWorld(WALK, FILES);
    showWalkPage("src/a.ts");
    fireEvent.click(document.querySelector('[data-file-tree] input[type="checkbox"]')!);
    await walkSettled();
    expect(Object.keys(byPath)).toHaveLength(7);
    expect(byPath).toEqual(all.marked());
  });

  it("ends with what the filter hides, that it goes to when asked", async () => {
    await start();
    act(() => setFileFilterQuery("!src/s"));
    for (let step = 0; step < 6; step++) {
      act(() => toggleReviewed());
      await walkSettled();
    }
    expect(screen.getByRole("heading", { name: "Everything shown is reviewed" })).toBeDefined();
    expect(page().textContent).toContain("3 files are hidden by your filter, and not reviewed.");
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    fireEvent.click(within(page()).getByRole("button", { name: "Show them" }));
    await walkSettled();
    expect(whereabouts()).toBe("same src/s1.ts");
  });

  it("opens the review from its end", async () => {
    await start(makeWalkthrough([walkPart("p", [TWO])], { revs: WALK_REVS }));
    act(() => toggleReviewed());
    await walkSettled();
    fireEvent.click(within(page()).getByRole("button", { name: "Submit review" }));
    expect(useUi.getState().drawerOpen).toBe(true);
  });

  it("keeps the place of a reader who goes elsewhere by the list", async () => {
    const world = await start();
    open("Part q");
    await walkSettled();
    expect(whereabouts()).toBe("three src/a.ts");
    expect(barText()).toBe(
      "You left the pathBack to your place escthen back to a.tsMark a.ts reviewed r",
    );
    expect(bar().dataset["offPath"]).toBe("");
    // A second jump does not move it.
    open("Lockfiles");
    await walkSettled();
    act(() => toggleReviewed());
    await walkSettled();
    expect(world.writes()).toEqual([{ on: ["bun.lock"], off: [] }]);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(barText()).toContain("1 of 7");
  });

  it("goes to where marks were taken back, by their line or by what is open again", async () => {
    await start();
    act(() => toggleReviewed());
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.test.ts");
    act(() => void goToUndone("src/a.ts", null));
    await walkSettled();
    expect(whereabouts()).toBe("three src/a.ts");
    act(() => void goToUndone("src/a.ts", { side: "RIGHT", line: 4 }));
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.ts");
    expect(goToUndone("src/none.ts", null)).toBe(false);
  });

  it("marks the files of the whole pull request as ever while the reader is in Files", async () => {
    const world = await start();
    act(() => setSidebarMode("files"));
    await walkSettled();
    act(() => toggleReviewed());
    await walkSettled();
    // All of the file, and on to the next in the list.
    expect(world.marked()["src/a.ts"]).toEqual({ oldLines: [], newLines: [4, 5, 16, 17, 18] });
    expect(whereabouts()).not.toContain("src/a.ts");
    expect(whereabouts()).toContain("files");
  });
});

describe("what is still open since the last review", () => {
  const group = (since: string, line: number) => ({
    since: `since:${since}`,
    path: "src/a.ts",
    viewPath: "src/a.ts",
    rows: [{ side: "RIGHT" as const, start: line, end: line }],
    viewRows: [{ side: "RIGHT" as const, start: line, end: line }],
  });
  const OPEN = walkStop("open", [walkFile("src/a.ts", [], [], { open: [] })], {
    kind: "outstanding",
    title: "Still open",
  });
  const show = async (): Promise<WalkWorld> => {
    const summary = {
      ...makeSession().summary,
      changedSinceReview: [
        {
          path: "src/a.ts",
          headPath: "src/a.ts",
          status: "changed" as const,
          lines: 2,
          groups: [group("aaaa11", 4), group("bbbb22", 16)],
        },
      ],
    };
    const walk = makeWalkthrough([walkPart("p", [TWO])], { revs: WALK_REVS, last: [OPEN] });
    const world = await start(walk, FILES, { session: { summary } });
    for (const { since } of summary.changedSinceReview[0]!.groups) {
      queryClient.setQueryData(
        diffKey(fixtureRef, "snap-1", since, "src/a.ts", SNIPPET_CONTEXT, false),
        diffOf("src/a.ts", hunksAt(fileRows(FILES["src/a.ts"]), 3)),
      );
    }
    act(() => goToStop(1));
    await walkSettled();
    return world;
  };

  it("is shown group by group, and r closes one at a time before it goes on", async () => {
    const world = await show();
    expect(whereabouts()).toBe("open src/a.ts");
    expect(page().textContent).toContain("Reviewed at aaaa11");
    expect(page().textContent).toContain("Reviewed at bbbb22");
    expect(barText()).toContain("Mark the first of 2 in a.ts reviewed");
    act(() => toggleReviewed());
    await walkSettled();
    expect(whereabouts()).toBe("open src/a.ts");
    expect(barText()).toContain("Mark a.ts reviewed");
    act(() => toggleReviewed());
    await walkSettled();
    expect(world.writes()).toHaveLength(2);
    // The lines of the file in this pull request are as they were: only what a push did is seen.
    expect(world.marked()["src/a.ts"]).toBeUndefined();
    expect(whereabouts()).toBe("two src/b.ts");
  });

  it("is not marked from the list, where it is not shown", async () => {
    await show();
    expect(tickOf("Still open").disabled).toBe(true);
  });
});
