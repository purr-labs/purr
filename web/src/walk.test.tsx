import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type {
  ChangedSinceReviewEntry,
  SessionPayload,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { toggleReviewed } from "./actions.ts";
import { incarnationOf } from "./api.ts";
import { aiWalkthroughKey } from "./queries/keys.ts";
import { diffKey, sessionKey, SNIPPET_CONTEXT } from "./queries.ts";
import { EMPTY_FILE_FILTER } from "./lib/files.ts";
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

  it("tells files with the same name apart by a folder, in the list and in the bar", async () => {
    const files = ["versions.tf", "examples/a/versions.tf", "examples/b/versions.tf"];
    const stop = walkStop(
      "one",
      files.map((path) => walkFile(path, [[2, 3]])),
    );
    await start(
      makeWalkthrough([walkPart("p", [stop])], { revs: WALK_REVS }),
      Object.fromEntries(files.map((path) => [path, FILES["src/a.test.ts"]])),
    );
    expect(rows().slice(1)).toEqual([
      "[ ] versions.tf 2 <",
      "[ ] a/versions.tf 2",
      "[ ] b/versions.tf 2",
    ]);
    expect(barText()).toContain("Next: a/versions.tf");
    open("a/versions.tf");
    await walkSettled();
    expect(barText()).toContain("Mark a/versions.tf reviewed");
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

  it("is not there without a walkthrough, and says how to get one", async () => {
    walkWorld(WALK, FILES);
    const session = makeSession({ snapshotId: "snap-1" });
    queryClient.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
      { revs: WALK_REVS, walkthrough: null },
    );
    showWalkPage("src/a.ts");
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Walkthrough" }));
    await walkSettled();
    expect(screen.queryByRole("navigation", { name: "Walkthrough" })).toBeNull();
    // Nothing of it is on the path of `r`, and the page is what it was.
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    expect(whereabouts()).toBe("files src/a.ts");
  });

  it("is not offered by a page that may not ask", () => {
    walkWorld(WALK, FILES);
    localStorage.clear();
    queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[4] === "walkthrough" });
    showWalkPage("src/a.ts");
    expect(screen.queryByRole("radio", { name: "Walkthrough" })).toBeNull();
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

  it("leads to the main lines of a file that begins with others, however few", async () => {
    const lookAt = (path: string, from: number, to: number) => ({
      look: { path, side: "after" as const, from, to },
    });
    const stop = walkStop("look", [
      walkFile(
        "src/a.ts",
        [
          [4, 5],
          [16, 18],
        ],
        [],
        lookAt("src/a.ts", 16, 18),
      ),
      walkFile("src/a.test.ts", [[4, 5]], [], lookAt("src/a.test.ts", 4, 5)),
      walkFile("src/b.ts", [[4, 4]], [[4, 4]], lookAt("src/b.ts", 4, 4)),
      walkFile("bun.lock", [[1, 1]], [], lookAt("bun.lock", 1, 1)),
    ]);
    await start(makeWalkthrough([walkPart("p", [stop])], { revs: WALK_REVS }));
    const links = (): string[] =>
      within(page())
        .queryAllByRole("button", { name: /^Go to the main lines/ })
        .map((one) => one.getAttribute("aria-label")!);
    // Only the last has them as its first rows; the second has nothing but context before them.
    expect(links()).toEqual([
      "Go to the main lines, 16",
      "Go to the main lines, 4",
      "Go to the main lines, 4",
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
    onTestFinished(
      registerFollower("main", () => {
        setPanelSection("main", "src/a.test.ts");
        return false;
      }),
    );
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

describe("a tick that is turned round while it is pressed", () => {
  const inList = (): HTMLElement => tickOf("Stop two");
  const onPage = (): HTMLElement => within(page()).getByRole("checkbox", { name: "Reviewed" });

  it.each([
    ["of the list", "marks", true, inList],
    ["of the list", "takes back", false, inList],
    ["of the file", "marks", true, onPage],
    ["of the file", "takes back", false, onPage],
  ])("%s that %s does not do the other", async (_, __, isMark, tick) => {
    const world = await start();
    act(() => goToStop(1));
    if (!isMark) act(() => world.checkElsewhere(["src/b.ts"], true));
    await walkSettled();
    // Drawn again in the middle of a press.
    fireEvent.pointerDown(tick());
    act(() => world.checkElsewhere(["src/b.ts"], isMark));
    await walkSettled();
    fireEvent.click(tick());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    // Not drawn again yet.
    act(() => world.checkElsewhere(["src/b.ts"], !isMark));
    await walkSettled();
    const drawn = tick();
    world.checkElsewhere(["src/b.ts"], isMark);
    fireEvent.click(drawn);
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    // The next press is for what the tick says by then.
    fireEvent.pointerDown(tick());
    fireEvent.click(tick());
    await walkSettled();
    expect(world.writes()).toEqual([
      isMark ? { on: [], off: ["src/b.ts"] } : { on: ["src/b.ts"], off: [] },
    ]);
  });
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

  it("says them where the reader waits for the next stop, though the panel is at this one", async () => {
    const world = await start(
      makeWalkthrough([walkPart("q", [SAME])], { revs: WALK_REVS, isWriting: true }),
    );
    act(() => setFileFilterQuery("s1.ts"));
    await walkSettled();
    expect(barText()).toContain("Mark s1.ts reviewed");
    await press("Skip for now");
    act(() => setFileFilterQuery(""));
    await walkSettled();
    expect(document.querySelector("[data-walk-end]")).not.toBeNull();
    expect(whereabouts()).toBe("same src/s1.ts");
    expect(screen.queryByText("getUser → fetchUser")).toBeNull();

    fireEvent.click(tickOf("Part q"));
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(ask()!.textContent).toBe(
      "The same edit is in 3 places in 3 files:getUser → fetchUserMark all 3 placesNot now",
    );
    fireEvent.click(within(ask()!).getByRole("button", { name: "Mark all 3 places" }));
    await walkSettled();
    expect(world.writes()).toEqual([{ on: ["src/s1.ts", "src/s2.ts", "src/s3.ts"], off: [] }]);
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it.each([
    ["a part of it", "!s3.ts", () => tickOf("Part q"), "3 places in 2 files", ["s1", "s2"]],
    ["one place", "s1.ts", () => tickOf("Part q"), "1 place in 1 file", ["s1"]],
  ])("counts only the places that it marks: %s", async (_, filter, tick, told, names) => {
    const two = { ...swapped("src/s2.ts"), places: 2 };
    const files = [swapped("src/s1.ts"), two, swapped("src/s3.ts")];
    const world = await start(
      makeWalkthrough([walkPart("q", [{ ...SAME, files, places: 4 }])], {
        revs: WALK_REVS,
        isWriting: true,
      }),
    );
    await press("Skip for now");
    act(() => setFileFilterQuery(filter));
    await walkSettled();
    expect(document.querySelector("[data-walk-end]")).not.toBeNull();
    fireEvent.click(tick());
    await walkSettled();
    const words = names.length === 1 ? "Mark this place reviewed" : "Mark all 3 places";
    expect(ask()!.textContent).toBe(
      `The same edit is in ${told}:getUser → fetchUser${words}Not now`,
    );
    expect(world.bodies()).toEqual([]);
    fireEvent.click(within(ask()!).getByRole("button", { name: words }));
    await walkSettled();
    expect(world.writes()).toEqual([{ on: names.map((name) => `src/${name}.ts`), off: [] }]);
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

  it("does not ask again by itself once the filter has shown all of them again", async () => {
    await start();
    fireEvent.click(tickOf("Part q"));
    expect(ask()).not.toBeNull();
    act(() => setFileFilterQuery("!s1.ts"));
    expect(ask()).toBeNull();
    act(() => setFileFilterQuery(""));
    await walkSettled();
    expect(ask()).toBeNull();
  });

  it("is closed by Escape", async () => {
    await start();
    fireEvent.click(tickOf("Part q"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(ask()).toBeNull();
  });
});

describe("the page and the list of a group", () => {
  const names = Array.from(
    { length: 130 },
    (_, index) => `gen/f${String(index).padStart(3, "0")}.ts`,
  );
  const many = (kind: "same" | "rest"): Walkthrough =>
    makeWalkthrough([walkPart("p", [TWO])], {
      revs: WALK_REVS,
      last: [
        walkStop(
          "many",
          names.map((path) => ({ ...swapped(path), places: path === names[3] ? 1 : 2 })),
          {
            kind,
            title: "Many files",
            ...(kind === "same"
              ? { places: 259, swaps: [{ from: "a", to: "b" }] }
              : { rule: "Why." }),
          },
        ),
      ],
    });
  const files = {
    ...FILES,
    ...Object.fromEntries(names.map((path) => [path, ["-1", "+1", " 3"]])),
  };
  const current = (): (string | undefined)[] =>
    rows()
      .filter((row) => row.endsWith("<"))
      .map((row) => row.slice(4, -2));
  const shown = (): (string | undefined)[] =>
    [...page().querySelectorAll<HTMLElement>("[data-section-path]")].map(
      (one) => one.dataset["sectionPath"],
    );
  const goToMany = async (kind: "same" | "rest"): Promise<WalkWorld> => {
    const world = await start(many(kind), files);
    open("Many files");
    await walkSettled();
    return world;
  };

  it("shows the whole first file, and says how many of the places are in it", async () => {
    await goToMany("same");
    // The one with the fewest places stands for them all.
    expect(shown()).toEqual([names[3]]);
    expect(page().textContent).toContain("1 of the 259 places is in this file.");
    act(() => useUi.setState({ filter: { ...EMPTY_FILE_FILTER, query: "f00", regex: true } }));
    expect(page().textContent).toContain("1 of the 19 places is in this file.");
    act(() => useUi.setState({ filter: { ...EMPTY_FILE_FILTER, query: "f01", regex: true } }));
    await walkSettled();
    expect(page().textContent).toContain("2 of the 20 places are in this file.");
    // The one the reader was at is hidden: the list, the page and the keys are of the new one.
    expect(shown()).toEqual([names[10]]);
    expect(whereabouts()).toBe(`many ${names[10]!}`);
    expect(current()).toEqual(["f010.ts 2"]);
  });

  it("has the file the reader is at in the list, wherever it is", async () => {
    await goToMany("same");
    expect(rows().filter((row) => row.includes("] f"))).toHaveLength(100);
    fireEvent.click(within(page()).getByRole("button", { name: "Show the other 258" }));
    await walkSettled();
    act(() => setPanelSection("main", names[120]!));
    expect(current()).toEqual(["f120.ts 2"]);
    expect(rows().filter((row) => row.includes("] f"))).toHaveLength(101);
    fireEvent.click(within(page()).getByRole("button", { name: "Hide the other 258" }));
    await walkSettled();
    expect(whereabouts()).toBe(`many ${names[3]!}`);
    expect(current()).toEqual(["f003.ts 2"]);
    // All of its files are drawn, twice: on a busy machine that is slow.
  }, 30_000);

  it("is at the stop while its files are not shown, and shows them for any one of them", async () => {
    await goToMany("rest");
    expect(shown()).toEqual([]);
    expect(current()).toEqual(["Many files 260"]);
    open("f000.ts");
    await walkSettled();
    expect(shown()).toHaveLength(130);
    expect(current()).toEqual(["f000.ts 2"]);
  });

  it("goes to the start of a file that has no line", async () => {
    const walk = makeWalkthrough([walkPart("p", [TWO])], {
      revs: WALK_REVS,
      last: [
        walkStop(
          "rest",
          [swapped("src/s1.ts"), walkFile("bin/run.sh", [], [], { isLineless: true })],
          {
            kind: "rest",
            title: "Put aside",
          },
        ),
      ],
    });
    await start(walk);
    open("Put aside");
    await walkSettled();
    open("run.sh");
    await walkSettled();
    expect(whereabouts()).toBe("rest bin/run.sh");
    expect(useUi.getState().focusLine).toBeNull();
  });
});

describe("a tick of what changed without lines", () => {
  it("is of some of it once a file among them is reviewed", async () => {
    const mixed = walkStop("mixed", [
      walkFile("bin/run.sh", [], [], { isLineless: true }),
      walkFile("src/b.ts", [[4, 4]], [[4, 4]]),
    ]);
    await start(makeWalkthrough([walkPart("p", [mixed])], { revs: WALK_REVS }));
    fireEvent.click(tickOf("bin/run.sh"));
    await walkSettled();
    expect(rows()[0]).toMatch(/^\[-\] Stop mixed/);
  });
});

describe("what is known of a walkthrough", () => {
  it("is not of the next one on the same pull request", async () => {
    await start();
    open("Lockfiles");
    await walkSettled();
    fireEvent.click(within(page()).getByRole("button", { name: "Look" }));
    await walkSettled();
    expect(page().querySelector("[data-section-path]")).not.toBeNull();
    act(() => replaceWalk({ ...WALK, conversation: "another", id: "another" }));
    await walkSettled();
    expect(page().querySelector("[data-section-path]")).toBeNull();
  });
});

describe("a way out", () => {
  const gone = (walk: Walkthrough | null): void => {
    const session = makeSession({ snapshotId: "snap-1" });
    act(
      () =>
        void queryClient.setQueryData(
          aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
          { revs: WALK_REVS, walkthrough: walk },
        ),
    );
  };

  it("leads to all files when the walkthrough is gone", async () => {
    await start();
    gone(null);
    await walkSettled();
    fireEvent.click(within(page()).getByRole("button", { name: "Show all files" }));
    await walkSettled();
    expect(whereabouts()).toMatch(/^files /);
    expect(page().querySelectorAll("[data-section-path]").length).toBeGreaterThan(3);
  });

  it.each([
    ["is hidden by the filter", "!a.ts", /^files src\/a\.test\.ts$/],
    ["is hidden with all others", "nothing-has-this", /^files $/],
  ])("leads to a file that is shown when the one of the stop %s", async (_, filter, where) => {
    await start();
    act(() => setFileFilterQuery(filter));
    await walkSettled();
    act(() => setSidebarMode("files"));
    await walkSettled();
    expect(whereabouts()).toMatch(where);
    expect(useUi.getState().toast).toBeNull();
  });

  it("leads back to the walkthrough when only the stop is gone", async () => {
    await start();
    gone(makeWalkthrough([walkPart("p", [TWO])], { revs: WALK_REVS }));
    await walkSettled();
    fireEvent.click(within(page()).getByRole("button", { name: "Back to the walkthrough" }));
    await walkSettled();
    expect(whereabouts()).toBe("two src/b.ts");
  });

  it("has no next stop when the filter hides them all", async () => {
    await start();
    act(() => setFileFilterQuery("nothing-has-this"));
    await walkSettled();
    expect(within(page()).queryByRole("button", { name: "Go to the next stop" })).toBeNull();
    expect(within(page()).getByRole("button", { name: "Show all files" })).toBeDefined();
  });

  it("goes on from the last stop when the filter hides it", async () => {
    await start(makeWalkthrough([walkPart("p", [ONE, TWO])], { revs: WALK_REVS }));
    act(() => goToStop(1));
    await walkSettled();
    act(() => setFileFilterQuery("a.ts"));
    await walkSettled();
    fireEvent.click(within(page()).getByRole("button", { name: "Go to the next stop" }));
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.ts");
  });
});

describe("the walkthrough of a commit", () => {
  const oid = "abc123def";
  const revs = { left: "base-sha", right: oid };
  const ofCommit = makeWalkthrough(
    [
      walkPart("p", [walkStop("mode", UNPLACED.files, { title: "It can be run" })]),
      walkPart("q", [walkStop("other", [walkFile("bin/two.sh", [], [], { isLineless: true })])]),
    ],
    { conversation: "c2", id: "c2", revs },
  );
  const atHead: ChangedSinceReviewEntry = {
    path: "bin/run.sh",
    headPath: "bin/run.sh",
    status: "changed",
    lines: 0,
    groups: [],
    modeFrom: "100644",
    headMode: "100755",
  };
  const startIn = async (walk: Walkthrough): Promise<WalkWorld> => {
    const summary = { ...makeSession().summary, changedSinceReview: [atHead] };
    const world = walkWorld(WALK, FILES, { session: { summary }, ofCommit: walk });
    showWalkPage("bin/run.sh", { scope: oid });
    fireEvent.click(screen.getByRole("radio", { name: "Walkthrough" }));
    await walkSettled();
    return world;
  };

  it("says and marks nothing of what is open in all changes", async () => {
    const world = await startIn(ofCommit);
    expect(whereabouts()).toBe("mode bin/run.sh");
    expect(document.querySelector("[data-walk-header]")!.textContent).toContain(
      "This commit does 2 separate things",
    );
    expect(barText()).toContain("Mark run.sh reviewed r");
    expect(barText()).not.toContain("still open");
    expect(page().querySelector("[data-also-open]")).toBeNull();
    expect(page().textContent).not.toContain("still open");
    fireEvent.click(tickOf("Part p"));
    await walkSettled();
    expect(world.bodies()).toMatchObject([{ path: "bin/run.sh", commit: oid, reviewed: true }]);
    expect(rows()[0]).toContain("[x] Part p");
  });

  it.each([
    ["exact", false],
    ["approximate", true],
  ] as const)(
    "says over the code what is shown only when it warns, for %s",
    async (baseline, is) => {
      const [commit] = makeSession().commits;
      const summary = { ...makeSession().summary, changedSinceReview: [] };
      walkWorld(WALK, FILES, {
        session: { summary, commits: [{ ...commit!, oid, baseline }] },
        ofCommit,
      });
      showWalkPage("bin/run.sh", { scope: oid });
      await walkSettled();
      const isSaid = (): boolean => document.querySelector("[data-scope-context-banner]") !== null;
      expect(isSaid()).toBe(true);
      fireEvent.click(screen.getByRole("radio", { name: "Walkthrough" }));
      await walkSettled();
      expect(whereabouts()).toBe("mode bin/run.sh");
      expect(isSaid()).toBe(is);
    },
  );

  it("ends with the changes of the commit", async () => {
    await startIn({ ...ofCommit, parts: ofCommit.parts.slice(0, 1) });
    act(() => toggleReviewed());
    await walkSettled();
    expect(page().textContent).toContain("You have been through every change of this commit.");
    expect(page().textContent).not.toContain("pull request");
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

  it("does not end with a mark that the server refuses", async () => {
    await start(makeWalkthrough([walkPart("p", [TWO])], { revs: WALK_REVS }));
    const answer = fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(Response.json({ error: "No" }, { status: 500 }))
        : answer(url, init),
    );
    act(() => toggleReviewed());
    await walkSettled();
    expect(document.querySelector("[data-walk-end]")).toBeNull();
    expect(whereabouts()).toBe("two src/b.ts");
    expect(barText()).toContain("Mark b.ts reviewed");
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
  type Entry = ChangedSinceReviewEntry;
  type Row = Entry["groups"][number]["viewRows"][number];
  const added = (from: number, to = from): Row => ({ side: "RIGHT", start: from, end: to });
  const group = (
    since: string,
    viewRows: Row[],
    over: Partial<Entry["groups"][number]> = {},
  ): Entry["groups"][number] => ({
    since: `since:${since}`,
    path: "src/a.ts",
    viewPath: "src/a.ts",
    rows: viewRows,
    viewRows,
    ...over,
  });
  const entry = (groups: Entry["groups"], over: Partial<Entry> = {}): Entry => ({
    path: "src/a.ts",
    headPath: "src/a.ts",
    status: "changed",
    lines: groups
      .flatMap(({ viewRows }) => viewRows)
      .reduce((sum, one) => sum + one.end - one.start + 1, 0),
    groups,
    ...over,
  });
  const outstanding = (...paths: string[]) =>
    walkStop(
      "open",
      paths.map((path) => walkFile(path, [], [], { open: [] })),
      { kind: "outstanding", title: "Still open" },
    );
  const TWO_GROUPS = entry([group("aaaa11", [added(4)]), group("bbbb22", [added(16)])]);

  /** The change that a group is about has come. */
  const readSnippets = (entries: readonly Entry[], files: Record<string, string[]>): void => {
    for (const { since, viewPath } of entries.flatMap(({ groups }) => groups)) {
      if (viewPath === null) continue;
      queryClient.setQueryData(
        diffKey(fixtureRef, "snap-1", since, viewPath, SNIPPET_CONTEXT, false),
        diffOf(viewPath, hunksAt(fileRows(files[viewPath]!), 3)),
      );
    }
  };
  const show = async (
    entries: Entry[],
    {
      stops = [TWO],
      last = [outstanding(...entries.map(({ headPath, path }) => headPath ?? path))],
      files = FILES,
      isRead = true,
      isWriting = false,
    }: {
      stops?: WalkStop[];
      last?: WalkStop[];
      files?: Record<string, string[]>;
      isRead?: boolean;
      isWriting?: boolean;
    } = {},
  ): Promise<WalkWorld> => {
    const summary = { ...makeSession().summary, changedSinceReview: entries };
    const walk = makeWalkthrough([walkPart("p", stops)], {
      revs: WALK_REVS,
      last,
      ...(isWriting ? { isWriting } : {}),
    });
    const world = await start(walk, files, { session: { summary } });
    if (isRead) act(() => readSnippets(entries, files));
    act(() => goToStop(1));
    await walkSettled();
    return world;
  };
  const r = async (): Promise<void> => {
    act(() => toggleReviewed());
    await walkSettled();
  };
  const main = (): HTMLButtonElement =>
    within(bar()).getAllByRole<HTMLButtonElement>("button").at(-1)!;

  it("is shown group by group, and r closes one at a time before it goes on", async () => {
    const world = await show([TWO_GROUPS]);
    expect(whereabouts()).toBe("open src/a.ts");
    expect(page().textContent).toContain("Reviewed at aaaa11");
    expect(page().textContent).toContain("Reviewed at bbbb22");
    expect(barText()).toContain("Mark the first of 2 in a.ts reviewed");
    await r();
    expect(whereabouts()).toBe("open src/a.ts");
    expect(barText()).toContain("Mark a.ts reviewed");
    await r();
    expect(world.writes()).toHaveLength(2);
    // The lines of the file in this pull request are as they were: only what a push did is seen.
    expect(world.marked()["src/a.ts"]).toBeUndefined();
    expect(whereabouts()).toBe("two src/b.ts");
  });

  it("is not marked from the list, where it is not shown", async () => {
    await show([TWO_GROUPS]);
    expect(tickOf("Still open").disabled).toBe(true);
  });

  describe("marks the lines that the server names, and none beside them", () => {
    // Four added lines in a row, of which a push changed the second.
    const files = { ...FILES, "src/a.ts": [" 3", "+4", " 10", "+3", " 3"] };
    const second = entry([group("aaaa11", [added(5)])]);
    const exact = [
      {
        scope: "since:aaaa11",
        changes: [{ path: "src/a.ts", side: "RIGHT", start: 5, end: 5, on: true }],
        // They are read whole, whatever the reader's whitespace setting is.
        linesMode: "shown",
      },
    ];

    it.each([
      ["r", () => act(() => toggleReviewed())],
      ["the tick", () => fireEvent.click(within(page()).getByRole("checkbox"))],
      [
        "the button of the lines",
        () => fireEvent.click(within(page()).getByRole("button", { name: "Mark reviewed" })),
      ],
    ])("by %s", async (_, mark) => {
      const world = await show([second], { files });
      mark();
      await walkSettled();
      expect(world.bodies()).toMatchObject(exact);
    });
  });

  it("marks nothing of lines that are not on the page yet", async () => {
    const world = await show([TWO_GROUPS], { isRead: false });
    expect(main().textContent).toContain("Mark ");
    expect(main().disabled).toBe(true);
    expect(within(page()).getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
    await r();
    expect(world.bodies()).toEqual([]);
    expect(whereabouts()).toBe("open src/a.ts");
    act(() => readSnippets([TWO_GROUPS], FILES));
    await walkSettled();
    expect(main().disabled).toBe(false);
  });

  it.each([
    ["the main button", main],
    ["the tick", () => within(page()).getByRole<HTMLInputElement>("checkbox")],
  ])("marks nothing by %s once something else is the first of what is open", async (_, control) => {
    const world = await show([TWO_GROUPS]);
    const now = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
    queryClient.setQueryData(sessionKey(fixtureRef), {
      ...now,
      summary: {
        ...now.summary,
        changedSinceReview: [{ ...TWO_GROUPS, groups: TWO_GROUPS.groups.toReversed() }],
      },
    });
    fireEvent.click(control());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
  });

  describe("a check that would close more than was there to be seen", () => {
    const { groups } = entry([group("aaaa11", [added(4)])]);
    const drawnFirst = entry(groups);
    const LINELESS = walkStop("mode", [walkFile("src/a.ts", [], [], { isLineless: true })], {
      kind: "unplaced",
      title: "Unplaced changes",
    });
    /** What can come: other lines, other lines of another review, a mode, one that no diff shows. */
    const others: [string, Entry][] = [
      ["lines", entry([group("aaaa11", [added(4, 5)])])],
      ["a group", entry([...groups, group("bbbb22", [added(5)])])],
      ["a mode", entry(groups, { modeFrom: "100644", headMode: "100755" })],
      ["a name", entry(groups, { renamedFrom: "src/old.ts" })],
      [
        "gone lines",
        entry([
          ...groups,
          group("bbbb22", [], { viewPath: null, rows: [{ side: "LEFT", start: 7, end: 7 }] }),
        ]),
      ],
    ];
    const tick = (): HTMLElement => within(page()).getByRole("checkbox");
    const controls: [string, () => HTMLElement][] = [
      ["the tick", tick],
      ["the main button", main],
    ];
    /** On the page where only a check of a.ts closes what is open in it. */
    const atCheck = async (stops = [TWO]): Promise<WalkWorld> => {
      const world = await show([drawnFirst], { stops });
      act(() => world.checkElsewhere(["src/a.ts"], stops.length === 1));
      // That check closed it: a push opens it again.
      act(() => world.openElsewhere([drawnFirst]));
      act(() =>
        readSnippets(
          others.map(([, one]) => one),
          FILES,
        ),
      );
      await walkSettled();
      return world;
    };

    it.each(
      controls.flatMap(([control, of]) =>
        others.map(([what, now]) => [control, what, of, now] as const),
      ),
    )("is not made by %s once %s came during the press", async (_, __, control, now) => {
      const world = await atCheck();
      expect(whereabouts()).toBe("open src/a.ts");
      // The page is not drawn again yet.
      const drawn = control();
      fireEvent.pointerDown(drawn);
      world.openElsewhere([now]);
      fireEvent.click(drawn);
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      // It is, in the middle of a press.
      act(() => world.openElsewhere([drawnFirst]));
      await walkSettled();
      fireEvent.pointerDown(control());
      act(() => world.openElsewhere([now]));
      await walkSettled();
      fireEvent.click(control());
      await walkSettled();
      expect(world.bodies()).toEqual([]);
    });

    it("is made by a new press, for all that is on the page by then", async () => {
      const world = await atCheck();
      act(() => world.openElsewhere([others[0]![1]]));
      await walkSettled();
      fireEvent.pointerDown(tick());
      fireEvent.click(tick());
      await walkSettled();
      expect(world.bodies()).toMatchObject([{ path: "src/a.ts", reviewed: true }]);
    });

    it("is not made by r before that is on the page", async () => {
      const world = await atCheck();
      world.openElsewhere([others[0]![1]]);
      toggleReviewed();
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      await r();
      expect(world.bodies()).toMatchObject([{ path: "src/a.ts", reviewed: true }]);
    });

    it.each([
      ["the tick of the file", tick],
      ["the main button", main],
    ])("is not made by %s where it is of the file's own change too", async (_, control) => {
      const world = await atCheck([TWO, LINELESS]);
      expect(whereabouts()).toBe("mode src/a.ts");
      expect(page().textContent).toContain("Reviewed, with what is still open");
      const drawn = control();
      fireEvent.pointerDown(drawn);
      world.openElsewhere([others[0]![1]]);
      fireEvent.click(drawn);
      await walkSettled();
      expect(world.bodies()).toEqual([]);
    });

    it("is not made by the answer to what the list asked", async () => {
      const world = await atCheck([TWO, LINELESS]);
      const ask = (): HTMLElement | null =>
        screen.queryByRole("group", { name: "Before you mark this" });
      fireEvent.click(tickOf("Unplaced changes"));
      const yes = within(ask()!).getByRole("button", { name: /^Mark/ });
      fireEvent.pointerDown(yes);
      world.openElsewhere([others[0]![1]]);
      fireEvent.click(yes);
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      expect(ask()).toBeNull();
    });

    describe("while it waits for another write", () => {
      /** The next write is answered once this is called. */
      const holdNext = (): (() => void) => {
        const answer = fetch;
        const { promise, resolve } = Promise.withResolvers<void>();
        let isHeld = false;
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          if (init?.method === "POST" && !isHeld) {
            isHeld = true;
            await promise;
          }
          return answer(url, init);
        });
        return resolve;
      };
      const letGo = async (release: () => void): Promise<void> => {
        release();
        await walkSettled();
        await walkSettled();
      };

      it.each([
        ["of what is open", () => act(() => toggleReviewed()), "src/a.ts"],
        [
          "of a file in which nothing was",
          () => fireEvent.click(tickOf("Stop three")),
          "src/s1.ts",
        ],
      ])("is not sent %s", async (_, mark, path) => {
        const third = walkStop("third", [swapped("src/s1.ts")], { title: "Stop three" });
        const world = await show([drawnFirst], { stops: [TWO, third] });
        act(() => goToStop(1));
        act(() => world.checkElsewhere(["src/a.ts"], true));
        act(() => world.openElsewhere([drawnFirst]));
        await walkSettled();
        expect(whereabouts()).toBe("open src/a.ts");
        const release = holdNext();
        fireEvent.click(tickOf("Stop two"));
        mark();
        await walkSettled();
        expect(world.bodies()).toEqual([]);
        act(() =>
          world.openElsewhere([
            entry([group("cccc33", [added(5)], { path, viewPath: path })], {
              path,
              headPath: path,
            }),
          ]),
        );
        await letGo(release);
        expect(world.bodies().map((body) => body.path)).toEqual(["src/b.ts"]);
        expect(useUi.getState().toast?.message).toBe(
          "Mark failed: Something else is still open there now. Look at it first",
        );
      });

      it("is sent when less is open by then", async () => {
        const more = entry([group("aaaa11", [added(4, 5)])]);
        const world = await show([more]);
        act(() => world.checkElsewhere(["src/a.ts"], true));
        act(() => world.openElsewhere([more]));
        await walkSettled();
        const release = holdNext();
        fireEvent.click(tickOf("Stop two"));
        act(() => toggleReviewed());
        act(() => world.openElsewhere([drawnFirst]));
        await letGo(release);
        expect(world.bodies().map((body) => body.path)).toEqual(["src/b.ts", "src/a.ts"]);
      });
    });
  });

  describe("whose lines are read again", () => {
    const key = diffKey(fixtureRef, "snap-1", "since:aaaa11", "src/a.ts", SNIPPET_CONTEXT, false);
    const again = async (): Promise<void> => {
      await act(async () => {
        await queryClient.cancelQueries({ queryKey: key });
        await queryClient.refetchQueries({ queryKey: key });
      });
      await walkSettled();
    };
    const failing = (): (() => void) => {
      const answer = fetch;
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url.includes("aaaa11") && init?.method !== "POST"
          ? Promise.resolve(Response.json({ error: "No" }, { status: 400 }))
          : answer(url, init),
      );
      return () => vi.stubGlobal("fetch", answer);
    };
    const long = { ...FILES, "src/a.ts": ["+802"] };
    const rowsShown = (): number => page().querySelectorAll("tr").length;
    const button = (name: string): HTMLButtonElement | null =>
      within(page()).queryByRole<HTMLButtonElement>("button", { name });

    it("keeps them on the page when that fails, and marks only what is there", async () => {
      const world = await show([entry([group("aaaa11", [added(1, 801)])])], { files: long });
      failing();
      await again();
      expect(page().textContent).toContain("Couldn't refresh this");
      expect(button("Retry")).not.toBeNull();
      expect(rowsShown()).toBe(800);
      expect(main().textContent).toBe("Show 2 more lines r");
      await r();
      expect(world.bodies()).toEqual([]);
      expect(rowsShown()).toBe(802);
      expect(page().textContent).toContain("Couldn't refresh this");
      await r();
      expect(world.bodies()).toMatchObject([{ changes: [{ start: 1, end: 801 }] }]);
    });

    const loading = (): void => {
      const answer = fetch;
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url.includes("aaaa11") && init?.method !== "POST"
          ? new Promise<never>(() => {})
          : answer(url, init),
      );
    };
    it.each<[string, string, () => unknown]>([
      ["are being read", "Loading", loading],
      ["could not be read", "Couldn't load this change", () => failing()],
    ])("marks nothing by a key that is faster than lines that %s", async (_, note, stub) => {
      const world = await show([entry([group("aaaa11", [added(4, 4)])])]);
      const diff = queryClient.getQueryData(key);
      stub();
      void queryClient.resetQueries({ queryKey: key });
      await walkSettled();
      expect(page().textContent).toContain(note);
      await act(async () => {
        queryClient.setQueryData(key, diff);
        toggleReviewed();
        expect(page().textContent).toContain(note);
        await Promise.resolve();
      });
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      expect(rowsShown()).toBeGreaterThan(0);
      await r();
      expect(world.bodies()).toMatchObject([{ changes: [{ start: 4, end: 4 }] }]);
    });

    it("leaves them as they are for a tick in the list that is faster than they are drawn", async () => {
      const own = walkFile("src/a.ts", [], [], { isLineless: true });
      const mode = walkStop("mode", [own, swapped("src/s1.ts")], { title: "Two files" });
      const world = await show([entry([group("aaaa11", [added(4, 4)])])], { stops: [TWO, mode] });
      open("Two files");
      await walkSettled();
      const diff = queryClient.getQueryData(key);
      loading();
      void queryClient.resetQueries({ queryKey: key });
      await walkSettled();
      expect(whereabouts()).toBe("mode src/a.ts");
      expect(page().textContent).toContain("Loading");
      queryClient.setQueryData(key, diff);
      fireEvent.click(tickOf("Two files"));
      const ask = screen.getByRole("group", { name: "Before you mark this" });
      expect(ask.textContent).toContain("Look at it first: this file is not marked here.");
      fireEvent.click(within(ask).getByRole("button", { name: /^Mark/ }));
      await walkSettled();
      expect(world.bodies()).toMatchObject([{ path: "src/s1.ts" }]);
      expect(world.bodies()).toHaveLength(1);
    });

    it("offers neither to show nor to mark while they are not there", async () => {
      const world = await show([entry([group("aaaa11", [added(1, 801)])])], {
        files: long,
        isRead: false,
      });
      const stopFailing = failing();
      await again();
      expect(page().textContent).toContain("Couldn't load this change");
      const isOff = async (): Promise<void> => {
        expect(rowsShown()).toBe(0);
        expect(main().textContent).not.toContain("Show");
        expect(main().disabled).toBe(true);
        expect(within(page()).getByRole<HTMLInputElement>("checkbox").disabled).toBe(true);
        expect(button("Mark reviewed")).toBeNull();
        await r();
        await r();
        expect(world.bodies()).toEqual([]);
        expect(Object.values(useUi.getState().walks).flatMap(({ whole }) => whole)).toEqual([]);
      };
      await isOff();
      // Those of other versions are not these.
      const lines = diffOf("src/a.ts", hunksAt(fileRows(long["src/a.ts"]), 3));
      const other = { ...lines, revs: { ...lines.revs, right: "other-head" } };
      act(() => void queryClient.setQueryData(key, other));
      await walkSettled();
      await isOff();
      stopFailing();
      act(() => void queryClient.setQueryData(key, lines));
      await walkSettled();
      expect(rowsShown()).toBe(800);
      expect(main().textContent).toBe("Show 2 more lines r");
    });

    it("says what a mark would do by the lines that came", async () => {
      await show([entry([group("aaaa11", [added(1, 3)])])], {
        files: { ...FILES, "src/a.ts": ["+3"] },
      });
      expect(main().textContent).toContain("Mark a.ts reviewed");
      act(() => void queryClient.setQueryData(key, diffOf("src/a.ts", [])));
      await walkSettled();
      expect(rowsShown()).toBe(0);
      expect(main().disabled).toBe(true);
    });
  });

  describe("in more lines than the page begins with", () => {
    const long = (count: number): Record<string, string[]> => ({
      ...FILES,
      "src/a.ts": [`+${String(count)}`],
    });
    const openLines = (to: number, over: Partial<Entry> = {}): Entry =>
      entry([group("aaaa11", [added(1, to)])], over);
    const tick = (): HTMLInputElement => within(page()).getByRole<HTMLInputElement>("checkbox");
    const markLines = (): HTMLButtonElement =>
      within(page()).getByRole<HTMLButtonElement>("button", { name: "Mark reviewed" });
    const why = "2 more lines of this are not shown yet. Show them first";

    it.each([
      ["r", () => act(() => toggleReviewed())],
      ["the main button", () => fireEvent.click(main())],
    ])("shows the others by %s before it marks any", async (_, go) => {
      const world = await show([openLines(801)], { files: long(802) });
      expect(main().textContent).toBe("Show 2 more lines r");
      expect(tick().disabled).toBe(true);
      expect(tick().closest("label")!.title).toBe(why);
      expect(markLines().disabled).toBe(true);
      expect(markLines().title).toBe(why);
      go();
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      expect(whereabouts()).toBe("open src/a.ts");
      expect(page().textContent).not.toContain("more line");
      expect(main().textContent).toContain("Mark a.ts reviewed");
      expect(tick().disabled).toBe(false);
      expect(markLines().disabled).toBe(false);
      go();
      await walkSettled();
      expect(world.bodies()).toMatchObject([
        {
          scope: "since:aaaa11",
          changes: [{ path: "src/a.ts", side: "RIGHT", start: 1, end: 801, on: true }],
        },
      ]);
      expect(world.bodies()[0]!.changes).toHaveLength(1);
    });

    it("marks at once when only lines are left off that it is not of", async () => {
      const world = await show([openLines(800)], { files: long(802) });
      expect(page().textContent).toContain("Show 2 more lines of this change");
      expect(main().textContent).toContain("Mark a.ts reviewed");
      await r();
      expect(world.bodies()).toHaveLength(1);
    });

    it("shows them before a check of the file closes them with its own change", async () => {
      const both = walkStop("mode", [walkFile("src/a.ts", [], [], { isLineless: true })], {
        kind: "unplaced",
        title: "Unplaced changes",
      });
      const world = await show([openLines(801)], {
        files: long(802),
        stops: [TWO, both],
      });
      expect(whereabouts()).toBe("mode src/a.ts");
      expect(main().textContent).toBe("Show 2 more lines r");
      expect(tick().disabled).toBe(true);
      expect(tickOf("Unplaced changes").disabled).toBe(true);
      await r();
      expect(world.bodies()).toEqual([]);
      expect(tick().disabled).toBe(false);
      expect(tickOf("Unplaced changes").disabled).toBe(false);
      expect(main().textContent).toContain("with what is still open in it");
    });
  });

  it("goes with the reader who scrolls, also when r is faster", async () => {
    const watched = new Map<Element, (entries: IntersectionObserverEntry[]) => void>();
    class Observer {
      constructor(private readonly tell: (entries: IntersectionObserverEntry[]) => void) {}
      observe(one: Element): void {
        watched.set(one, this.tell);
      }
      unobserve(one: Element): void {
        watched.delete(one);
      }
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", Observer);
    const other = entry([group("bbbb22", [added(4)], { path: "src/b.ts", viewPath: "src/b.ts" })], {
      path: "src/b.ts",
      headPath: "src/b.ts",
    });
    const world = await show([other, TWO_GROUPS]);
    expect(whereabouts()).toBe("open src/b.ts");
    /** Into the section of `path`, with no click. */
    const scrollTo = (path: string): void => {
      const target = page().querySelector(`[data-section-path="${path}"]`)!;
      fireEvent.wheel(page());
      const seen = [{ target, isIntersecting: true }];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the page reads of it
      act(() => watched.get(target)!(seen as unknown as IntersectionObserverEntry[]));
      fireEvent.scroll(page());
    };
    scrollTo("src/b.ts");
    scrollTo("src/a.ts");
    expect(main().textContent).toContain("b.ts");
    // The button is for what it says; the key is for where the page stands.
    fireEvent.click(main());
    await walkSettled();
    expect(world.bodies()).toEqual([]);
    expect(whereabouts()).toBe("open src/a.ts");
    act(() => goToStop(-1));
    act(() => goToStop(1));
    await walkSettled();
    expect(whereabouts()).toBe("open src/b.ts");
    scrollTo("src/a.ts");
    await r();
    expect(world.bodies()).toMatchObject([
      { scope: "since:aaaa11", changes: [{ path: "src/a.ts", start: 4, end: 4 }] },
    ]);
  });

  describe("in lines that no diff of today can show", () => {
    const RENAMED = entry(
      [
        group("aaaa11", [], {
          path: "src/old.ts",
          viewPath: null,
          rows: [{ side: "LEFT", start: 7, end: 7 }],
        }),
      ],
      {
        path: "src/old.ts",
        headPath: "src/b.ts",
        lines: 1,
      },
    );

    it("is not done, says why, and leads to the rest of the file, whose check closes it", async () => {
      const world = await show([RENAMED]);
      expect(whereabouts()).toBe("open src/b.ts");
      expect(page().textContent).toContain(
        "The lines you reviewed are gone, and no diff of today shows them",
      );
      expect(page().textContent).toContain(
        "This can be marked once the rest of the file is reviewed",
      );
      expect(barText()).toContain("Go on");
      expect(rows().at(-1)).toBe("[ ] Still open <");
      fireEvent.click(within(page()).getByRole("button", { name: "Go to the rest of b.ts" }));
      await walkSettled();
      expect(whereabouts()).toBe("two src/b.ts");
      await r();
      expect(whereabouts()).toBe("open src/b.ts");
      expect(barText()).toContain("Mark b.ts reviewed");
      await r();
      expect(world.bodies().at(-1)).toMatchObject({ path: "src/b.ts", reviewed: true });
      expect(page().textContent).toContain("Everything is reviewed");
    });

    it("can be opened as it was when it was reviewed", async () => {
      await show([RENAMED]);
      fireEvent.click(
        within(page()).getByRole("button", { name: "Open the file as you reviewed it" }),
      );
      await walkSettled();
      expect(useUi.getState().panels.panels).toContainEqual(
        expect.objectContaining({ kind: "blob", path: "src/old.ts" }),
      );
    });

    it("can be opened as it is now, under its new name, when its lines are back", async () => {
      const back = { side: "RIGHT" as const, start: 7, end: 7 };
      const { groups, ...rest } = RENAMED;
      await show([{ ...rest, groups: [{ ...groups[0]!, rows: [back] }] }]);
      fireEvent.click(within(page()).getByRole("button", { name: "Open the file as it is now" }));
      await walkSettled();
      expect(useUi.getState().panels.panels).toContainEqual(
        expect.objectContaining({ kind: "blob", path: "src/b.ts" }),
      );
    });

    it("does not let the end say that everything is reviewed when the file is gone", async () => {
      const gone = entry(
        [
          group("aaaa11", [], {
            path: "src/gone.ts",
            viewPath: null,
            rows: [{ side: "LEFT", start: 7, end: 7 }],
          }),
        ],
        {
          path: "src/gone.ts",
          headPath: null,
          status: "removed",
          lines: 1,
        },
      );
      const world = await show([gone], { last: [outstanding("src/gone.ts")] });
      act(() => goToStop(-1));
      await walkSettled();
      await r();
      expect(whereabouts()).toBe("open src/gone.ts");
      await r();
      expect(world.writes()).toHaveLength(1);
      const end = document.querySelector<HTMLElement>("[data-walk-end]")!;
      expect(end.textContent).toContain("Everything else is reviewed");
      expect(end.textContent).toContain("gone.ts");
      fireEvent.click(within(end).getByRole("button", { name: "Look at gone.ts" }));
      await walkSettled();
      expect(whereabouts()).toBe("open src/gone.ts");
    });

    const goneFile = (path: string): Entry =>
      entry(
        [group("aaaa11", [], { path, viewPath: null, rows: [{ side: "LEFT", start: 7, end: 7 }] })],
        {
          path,
          headPath: null,
          status: "removed",
          lines: 1,
        },
      );

    it("is passed once for each file, after which what was skipped comes, and the end", async () => {
      const world = await show([goneFile("src/gone.ts"), goneFile("src/removed.ts")], {
        stops: [TWO, THREE],
      });
      act(() => goToStop(-1));
      act(() => goToStop(-1));
      await walkSettled();
      expect(whereabouts()).toBe("two src/b.ts");
      await press("Skip for now");
      const been: string[] = [];
      const next: string[] = [];
      while (document.querySelector("[data-walk-end]") === null && been.length < 9) {
        been.push(whereabouts());
        next.push(/Next: (?:back to )?(.*?)(?:, which|Mark|Go on|$)/.exec(barText())?.[1] ?? "");
        await r();
      }
      expect(been).toEqual([
        "three src/a.ts",
        "open src/gone.ts",
        "open src/removed.ts",
        "two src/b.ts",
      ]);
      // The words lead where the button does.
      expect(next).toEqual(["Still open", "removed.ts", "Stop two", ""]);
      expect(world.writes()).toHaveLength(2);
      const end = document.querySelector<HTMLElement>("[data-walk-end]")!;
      expect(end.textContent).toContain("src/gone.ts");
      expect(end.textContent).toContain("src/removed.ts");
      fireEvent.click(within(end).getByRole("button", { name: "Look at removed.ts" }));
      await walkSettled();
      expect(whereabouts()).toBe("open src/removed.ts");
      await r();
      expect(document.querySelector("[data-walk-end]")).not.toBeNull();
    });

    it("leads to a file that is there when the reader goes to the files", async () => {
      await show([goneFile("src/gone.ts")]);
      expect(whereabouts()).toBe("open src/gone.ts");
      act(() => setSidebarMode("files"));
      await walkSettled();
      expect(whereabouts()).toBe("files src/a.ts");
      expect(useUi.getState().toast).toBeNull();
      await press("Back to the walkthrough");
      expect(whereabouts()).toBe("open src/gone.ts");
    });
  });

  describe("in a file that only a check marks", () => {
    const files = { ...FILES, "bin/run.sh": [" 3"] };
    const renamed = entry([], {
      path: "bin/run.sh",
      headPath: "bin/run.sh",
      lines: 0,
      modeFrom: "100644",
      headMode: "100755",
    });
    const both = { files, stops: [TWO, UNPLACED] };

    it("says and shows both where its change is, and marks both", async () => {
      const world = await show([renamed], both);
      expect(whereabouts()).toBe("unplaced bin/run.sh");
      expect(barText()).toContain("Mark run.sh reviewed, with what is still open in it");
      expect(page().querySelector("[data-also-open]")?.textContent).toContain("Mode changed");
      expect(page().textContent).toContain("Reviewed, with what is still open");
      await r();
      expect(world.bodies()).toMatchObject([{ path: "bin/run.sh", reviewed: true }]);
      expect(rows().at(-1)).toContain("[x] Still open");
    });

    it("stays on the page of a file that is folded, whose tick closes it", async () => {
      await show([renamed], both);
      fireEvent.click(within(page()).getByRole("button", { name: "Collapse bin/run.sh" }));
      expect(page().querySelector("[data-also-open]")?.textContent).toContain("Mode changed");
      expect(page().textContent).toContain("Reviewed, with what is still open");
    });

    it("is left as it is by the tick of a part, that says so", async () => {
      const world = await show([renamed], both);
      fireEvent.click(tickOf("Stop two"));
      await walkSettled();
      act(() => goToStop(-1));
      await walkSettled();
      fireEvent.click(tickOf("Unplaced changes"));
      await walkSettled();
      const ask = screen.getByRole("group", { name: "Before you mark this" });
      expect(ask.textContent).toContain("Something is still open since your review in run.sh");
      expect(within(ask).queryByRole("button", { name: /^Mark/ })).toBeNull();
      expect(world.bodies()).toHaveLength(1);
      fireEvent.click(within(ask).getByRole("button", { name: "Go to run.sh" }));
      await walkSettled();
      expect(whereabouts()).toBe("unplaced bin/run.sh");
    });

    it("is left as it is at the end, though the panel is at the stop of it", async () => {
      const world = await show([renamed], { files, stops: [UNPLACED], last: [], isWriting: true });
      expect(page().querySelector("[data-also-open]")).not.toBeNull();
      await press("Skip for now");
      expect(document.querySelector("[data-walk-end]")).not.toBeNull();
      expect(whereabouts()).toBe("unplaced bin/run.sh");
      fireEvent.click(tickOf("Part p"));
      await walkSettled();
      const ask = screen.getByRole("group", { name: "Before you mark this" });
      expect(ask.textContent).toContain("Something is still open since your review in run.sh");
      expect(within(ask).queryByRole("button", { name: /^Mark/ })).toBeNull();
      expect(world.bodies()).toEqual([]);
    });

    it("says what is open in a group whose files are not shown, before it marks both", async () => {
      const aside = walkStop("aside", UNPLACED.files, { kind: "rest", title: "Only renamed" });
      const world = await show([renamed], {
        files,
        last: [outstanding("bin/run.sh"), aside],
      });
      fireEvent.click(tickOf("Only renamed"));
      await walkSettled();
      expect(world.bodies()).toEqual([]);
      open("Only renamed");
      await walkSettled();
      expect(page().querySelector("[data-section-path]")).toBeNull();
      expect(page().querySelector("[data-also-open]")?.textContent).toContain("Mode changed");
      expect(barText()).toContain("with what is still open in it");
      await r();
      expect(world.bodies()).toMatchObject([{ path: "bin/run.sh", reviewed: true }]);
    });

    it("is marked by itself where it is still open, and leaves the change of the file", async () => {
      const world = await show([renamed], both);
      act(() => goToStop(1));
      await walkSettled();
      expect(whereabouts()).toBe("open bin/run.sh");
      await r();
      expect(world.bodies()).toMatchObject([{ names: [{ path: "bin/run.sh" }] }]);
      expect(rows().find((row) => row.includes("Unplaced"))).toContain("[ ]");
    });

    it("says and shows the change of the file where only the check of it closes this", async () => {
      const unlisted = entry(
        [
          group("aaaa11", [], {
            path: "bin/run.sh",
            viewPath: null,
            rows: [{ side: "LEFT", start: 2, end: 2 }],
          }),
        ],
        {
          path: "bin/run.sh",
          headPath: "bin/run.sh",
          lines: 1,
        },
      );
      const world = await show([unlisted], both);
      act(() => goToStop(1));
      await walkSettled();
      expect(whereabouts()).toBe("open bin/run.sh");
      expect(barText()).toContain("Mark run.sh reviewed, with its change in this pull request");
      expect(page().textContent).toContain("also marks its own change in this pull request");
      await r();
      expect(world.bodies()).toMatchObject([{ path: "bin/run.sh", reviewed: true }]);
    });
  });
});
