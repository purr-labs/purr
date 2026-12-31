// @vitest-environment node
// The picture over the code of a stop, in a real browser: each step has its place in it, and it
// leaves room for the code.
import { describe, expect, it } from "vitest";
import type { MarkChange, WalkFile, WalkPicture, WalkPlace, Walkthrough } from "@purr/api-types";

import { marksOf } from "../../lib/walkPicture.ts";
import { freshWalk } from "../../lib/walkState.ts";
import type { UiState } from "../../store.ts";
import { atStop, walkFile } from "../../test/walkFixtures.ts";
import type { MarkAt, Painted, PeekHead, Place, WordsNow } from "../WalkStop.browserEntry.tsx";
import {
  EDITOR,
  linesFor,
  pictureOf,
  small,
  at,
  seeded,
  world,
  withFirst,
  SIDEBAR,
  call,
  now,
  open,
  withPicturePage,
  resize,
  pressDown,
  LONG_WORDS,
  CASES,
  GUIDE,
  NOTICE,
  QUEUE,
  TEST,
  A,
  B,
} from "../../test/picturePage.ts";

interface RoomNow {
  height: number;
  mark: MarkAt;
}

withPicturePage();

/** A table that is higher than any page, each row with lines of its own. */
const TALL: WalkPicture = {
  id: "tall",
  name: "Tall",
  drawing: {
    kind: "table",
    columns: ["Now"],
    rows: Array.from({ length: 30 }, (_, row) => [
      { text: `Case ${String(row + 1)}`, at: [at(QUEUE, 10 + row * 37, 15 + row * 37)] },
    ]),
  },
};
/** Rows for lines that no row is of: a stop's own ones begin at others. */
const tallAt = (path: string, first: number) => ({
  rows: Array.from({ length: 30 }, (_, row) => [
    { text: `Case ${String(row + 1)}`, at: [at(path, first + row * 37, first + 3 + row * 37)] },
  ]),
});

describe("a picture that takes most of the page", () => {
  const withLongWords = (walk: Walkthrough): Walkthrough => ({
    ...walk,
    parts: walk.parts.map((part) => ({ ...part, title: LONG_WORDS, problem: LONG_WORDS })),
  });

  // On the lower one the code leaves it less than it would have.
  it.each([
    [900, 199],
    [600, 180],
  ])("has room for its marks once it is opened, at %d px", async (height, least) => {
    for (const picture of [TALL, pictureOf("path")]) {
      await open(withLongWords(world([picture])), { width: 700, height });
      expect((await now()).name).toBeNull();
      await call("pressButton", "Show picture");
      const { mark } = marksOf(picture).find((one) => one.mark.at !== undefined)!;
      const { height: room, mark: seen } = await call<RoomNow>("roomNow", mark.text);
      expect(room).toBeGreaterThanOrEqual(least);
      expect(seen.isReached).toBe(true);
    }
  });

  describe("on a small page", () => {
    const walk = withLongWords(world([pictureOf("path")]));
    const title = "How a slow reader is told of the end";
    const parts = walk.parts.map((part) => ({
      ...part,
      stops: part.stops.map((stop) => ({ ...stop, title })),
    }));
    const own = { ...walk, parts };

    it.each([380 + SIDEBAR, 1360])(
      "leaves three whole rows of code under the heads, wherever it is scrolled to, at %d px",
      async (width) => {
        // The lowest window that has room for the picture, and one with room to spare.
        await open(own, { width, height: 420 });
        for (let height = 440; (await now()).name === null; height += 20) {
          await resize(width, height);
          await call("frames", 10);
          // One that was asked for opens by itself once there is room.
          if ((await call("toggleWords")) === "Show picture") {
            await call("pressButton", "Show picture");
          }
          expect(height).toBeLessThanOrEqual(600);
        }
        expect(await call("inSight")).toMatchObject({ title });
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
        await resize(width, 640);
        await call("frames", 20);
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
      },
    );

    // Of rows that wrap there are fewer: what is left for them is the height of three that do not.
    it("leaves as much for rows that wrap, which are higher", async () => {
      await open(own, { width: 380 + SIDEBAR, height: 600, words: LONG_WORDS, ui: { wrap: true } });
      await call("pressButton", "Show picture");
      expect((await now()).name).toBe("Where it goes");
      expect(await call("leastAlong", "codeSeen")).toBeGreaterThanOrEqual(60);
    });

    it("keeps the picture folded where that leaves nothing of use, and says why when asked", async () => {
      const folded = { name: null, line: "This file is not in the picture." };
      await open(own, { width: 380 + SIDEBAR, height: 450 });
      expect(await now()).toMatchObject(folded);
      expect(await call("toastNow")).toBeNull();
      await call("pressButton", "Show picture");
      expect(await now()).toMatchObject(folded);
      expect(await call("toastNow")).toContain("no room for the picture");
      expect(await call("toggleWords")).toBe("Show picture");
      expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
      await resize(380 + SIDEBAR, 600);
      await call("frames", 20);
      expect((await now()).name).toBe("Where it goes");
    });
  });

  describe("over a file of which more is said than of others", () => {
    const CHECK = "What happens to the items that are still in the queue when the reader stops?";
    const spoken = (path: string): WalkFile =>
      walkFile(path, linesFor("one"), [], {
        sentence: { say: LONG_WORDS, at: at(path, 10) },
        check: { ask: CHECK, at: at(path, 10) },
      });
    const walk = world([pictureOf("path")]);
    const plain = walkFile(NOTICE, linesFor("one"));
    /** At the file that is the first of the stop, as code. */
    const atNotice: Partial<UiState> = {
      path: NOTICE,
      panels: {
        active: "main",
        panels: [{ id: "main", path: NOTICE, dir: "", stop: atStop("one") }],
      },
      markdownDiffMode: "raw",
    };

    it.each([
      // Lines of another stop are folded away in the first.
      [380, 560, QUEUE],
      [1100, 500, QUEUE],
    ])(
      "leaves three whole rows of code for one who scrolls into it, in %d x %d px, %s",
      async (panel, height, path) => {
        await open(withFirst(walk, [plain, spoken(path)]), { panel, height, ui: atNotice });
        if ((await now()).name === null) await call("pressButton", "Show picture");
        expect((await now()).name).toBe("Where it goes");
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
        await call("scrollAsReader", { path, key: "RIGHT:10" });
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
        const words = await call<WordsNow>("wordsOf", path);
        expect(words).toMatchObject({ isRead: true, isKeyed: true });
        expect(words.hidden).toBeGreaterThan(0);
      },
    );

    it("leaves them under the choice of Rendered or Raw, which hides nothing of the head", async () => {
      const files = [walkFile(GUIDE, linesFor("one"), [], { look: at(GUIDE, 306) })];
      const panels = {
        active: "main",
        panels: [{ id: "main", path: GUIDE, dir: "", stop: atStop("one") }],
      };
      const ui: Partial<UiState> = { path: GUIDE, panels, markdownDiffMode: "raw" };
      await open(withFirst(walk, files), { panel: 380, height: 560, ui });
      if ((await now()).name === null) await call("pressButton", "Show picture");
      expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
      expect(await call("isLinkWhole", GUIDE)).toBe(true);
    });

    it("folds the picture where a group has too many names over its code, until these are gone", async () => {
      const names = ["reader", "writer", "queue"].map((one) => ({
        from: `the_${one}_that_everyone_had_before_this_change`,
        to: `the_${one}_that_everyone_has_from_now_on_instead`,
      }));
      const { parts } = withFirst(walk, [plain]);
      const [part, ...others] = parts;
      const [first, ...stops] = part!.stops;
      const group = { ...first!, kind: "same" as const, places: 1, swaps: names };
      const grouped = { ...walk, parts: [{ ...part!, stops: [group, ...stops] }, ...others] };
      await open(grouped, { panel: 380, height: 660, ui: atNotice });
      expect(await now()).toMatchObject({ name: null, top: 0 });
      expect(await call("wholeRows")).toBeGreaterThanOrEqual(3);
      await call("goInto", null, 600);
      await call("pressButton", "Show picture");
      expect((await now()).name).toBe("Where it goes");
      expect(await call("wholeRows")).toBeGreaterThanOrEqual(3);
    });

    describe("with the choice of Rendered or Raw", () => {
      const panels = {
        active: "main",
        panels: [{ id: "main", path: GUIDE, dir: "", stop: atStop("one") }],
      };
      const openGuide = async (
        walked: Walkthrough,
        panel: number,
        height: number,
        markdownDiffMode: UiState["markdownDiffMode"],
      ): Promise<void> => {
        await open(walked, { panel, height, ui: { path: GUIDE, panels, markdownDiffMode } });
        if ((await now()).name === null) await call("pressButton", "Show picture");
        // It can have moved the page under the lines, which stay where they are.
        await call("goInto", null, 0);
      };
      const chosen = ["Rendered", "Raw"].map((name) => ({
        name,
        isReached: true,
        isSeenFocused: true,
      }));

      it.each([
        [380, 560, "raw"],
        [1100, 500, "raw"],
        [380, 560, "rendered"],
        [1100, 500, "rendered"],
      ] as const)(
        "leaves three whole rows before the first scroll and after, in %d x %d px, %s",
        async (panel, height, mode) => {
          await openGuide(withFirst(walk, [spoken(GUIDE), plain]), panel, height, mode);
          expect((await now()).name).toBe("Where it goes");
          expect((await now()).top).toBe(0);
          expect(await call("wordsOf", GUIDE)).toMatchObject({ isRead: true });
          expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
          // What is said of the next one stays, over the same rows.
          await call("scrollAsReader", { path: NOTICE, key: "RIGHT:10" });
          expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
        },
      );

      it.each([
        [380, 560, "raw"],
        [1100, 500, "raw"],
        [380, 560, "rendered"],
        [1100, 500, "rendered"],
      ] as const)(
        "has both in reach wherever it is scrolled to, in %d x %d px, %s",
        async (panel, height, mode) => {
          for (const file of [spoken(GUIDE), walkFile(GUIDE, linesFor("one"))]) {
            await openGuide(withFirst(walk, [file]), panel, height, mode);
            for (const top of [0, 90, 200]) {
              expect(await call("choiceAt", top), String(top)).toEqual(chosen);
            }
          }
        },
      );

      it("shows its main lines under both when a reader asks for them", async () => {
        const line = { path: GUIDE, key: "RIGHT:306" };
        const file = { ...spoken(GUIDE), look: at(GUIDE, 306) };
        await openGuide(withFirst(walk, [file]), 380, 560, "raw");
        for (const from of [0, 90, 9000]) {
          await call("goInto", null, from);
          await call("pressLink", GUIDE);
          expect(await call("isRowSeen", line), String(from)).toBe(true);
        }
      });
    });

    it("leaves them where the picture is folded, under the title of the stop and the button", async () => {
      const said = world([pictureOf("path")]);
      await open(withFirst(withLongWords(said), [spoken(QUEUE)]), { panel: 380, height: 450 });
      expect((await now()).name).toBeNull();
      const asItIs = async (): Promise<void> => {
        expect(await call("inSight")).toMatchObject({ title: "Stop one" });
        expect(await call("isToggleSeen")).toBe(true);
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
      };
      await asItIs();
      // Hidden, there is no line for where the reader is either.
      await open(withFirst(withLongWords(said), [spoken(QUEUE)]), {
        panel: 380,
        height: 450,
        ui: { showWalkPicture: false },
      });
      await asItIs();
    });

    it("has all that is said of it where there is room, and else scrolls it by the keyboard", async () => {
      const own = withFirst(walk, [spoken(QUEUE)]);
      await open(own, { height: 900 });
      expect(await call("wordsOf", QUEUE)).toMatchObject({ hidden: 0, isKeyed: false });
      await open(own, { panel: 380, height: 450 });
      const { hidden, isKeyed } = await call<WordsNow>("wordsOf", QUEUE);
      expect(isKeyed).toBe(true);
      await call("focusWords", QUEUE);
      let scrolled = 0;
      for (let turn = 0; turn < 6 && scrolled < hidden - 1; turn++) {
        await pressDown();
        ({ scrolled } = await call<WordsNow>("wordsOf", QUEUE));
      }
      expect(scrolled).toBeGreaterThanOrEqual(hidden - 1);
      expect((await now()).top).toBe(0);
    });
  });

  it("shows all of the mark of the reader with its flag, up the page as down", async () => {
    const drawing = { ...TALL.drawing, rows: tallAt(QUEUE, 10).rows.slice(0, 10) };
    await open(world([{ ...TALL, drawing }]), { width: 1360, height: 560 });
    await call("pressButton", "Show picture");
    for (const row of [1, 8, 1, 7, 2, 10, 3]) {
      await call("scrollAsReader", { path: QUEUE, key: `RIGHT:${String(10 + (row - 1) * 37)}` });
      const words = `Case ${String(row)},`;
      expect((await now()).here?.words).toContain(words);
      expect((await call<RoomNow>("roomNow", words)).mark, words).toEqual({
        isWhole: true,
        isReached: true,
      });
    }
  });

  it("keeps the mark of the reader in sight, or that of the keyboard, in a lower window", async () => {
    await open(world([TALL]));
    await call("pressButton", "Show picture");
    await call("clickMark", "Case 14");
    for (const height of [600, 500]) {
      await resize(1360, height);
      await call("frames", 6);
      expect((await call<RoomNow>("roomNow", "Case 14")).mark).toEqual({
        isWhole: true,
        isReached: true,
      });
    }
    await resize(1360, 900);
    await call("focusMark", "Case 25");
    for (const height of [600, 500]) {
      await resize(1360, height);
      await call("frames", 6);
      expect((await call<RoomNow>("roomNow", "Case 25")).mark).toEqual({
        isWhole: true,
        isReached: true,
      });
    }
  });

  it("starts folded, with where the reader is in its place, and opens when asked", async () => {
    await open(world([TALL]));
    const folded = await now();
    expect(folded).toMatchObject({ name: null, top: 0 });
    expect(folded.line).toMatch(/^You are here: Case \d$/);
    expect(folded.share).toBeLessThan(0.3);
    await call("pressButton", "Show picture");
    const opened = await now();
    expect(opened).toMatchObject({ name: "Tall", line: null });
    expect(opened.share).toBeLessThanOrEqual(0.58);
    // Its mark comes into sight in the picture alone.
    await call("walkTo", "two");
    await call("walkTo", "one");
    await call("drawnInScroll", 3600, 12);
    const { here, top } = await now();
    expect(here?.words).toMatch(/Case (1\d|2\d)/);
    expect(here?.inSight).toBe(true);
    expect(top).toBeGreaterThan(3000);
  });
});

describe("where the reader is", () => {
  const PLACES = small("places", {
    "first lines": at(QUEUE, 10, 15),
    "later lines": at(QUEUE, 900, 1400),
    "other stop": at(QUEUE, 30, 37),
    "last file": at(B, 10, 15),
  });

  it("is a mark of the picture at every step, or no place in it is said", async () => {
    await open(world([PLACES]));
    const steps: [string, number, string, string | null][] = [
      ["one", 0, QUEUE, "first lines"],
      ["one", 1, TEST, null],
      ["two", 0, QUEUE, "other stop"],
      ["two", 1, A, null],
    ];
    for (const [stop, file, path, name] of steps) {
      await call("walkTo", stop, file);
      const { here, files } = await now();
      expect(here?.words ?? null).toBe(name === null ? null : `Now: ${name}, you are here`);
      expect(files[path]).toBe(name === null ? "Not in the picture" : `In the picture: ${name}`);
    }
  });

  it("goes with the reader once they stop, and is drawn in no frame before", async () => {
    await open(world([PLACES]));
    expect((await now()).here?.words).toContain("first lines");
    const { during, after } = await call<{ during: number; after: number }>(
      "drawnInScroll",
      9000,
      40,
    );
    expect(during).toBe(0);
    expect(after).toBeGreaterThan(0);
    // On a busy machine the rows it has come to can take longer than that to be there.
    await expect
      .poll(async () => (await now()).here?.words, { timeout: 10_000 })
      .toContain("later lines");
    // Where a click leads counts from then on, not what was on screen before it.
    // The page is read once it is at rest, which is after the lines are there.
    await call("clickMarks", "places", "one", [[`${QUEUE}:10`]]);
    await expect
      .poll(async () => (await now()).here?.words, { timeout: 10_000 })
      .toContain("first lines");
  });
});

describe("a stop that loses the file the reader is at", () => {
  const PLACES = { "The queue": at(QUEUE, 10), "Its test": at(TEST, 4) };
  const only = (...paths: string[]): Walkthrough =>
    withFirst(
      world([small("p", PLACES)]),
      paths.map((path) => walkFile(path, path === TEST ? [[4, 5]] : linesFor("one"))),
    );
  const ofTest = { path: TEST, key: "RIGHT:4" };

  it.each([
    ["at its start", [QUEUE, TEST], 10],
    ["far down in it", [QUEUE, TEST], 600],
    ["with another one before it", [NOTICE, QUEUE, TEST], 10],
  ])(
    "goes on with the page, the bar and the picture to the one there, %s",
    async (_, files, line) => {
      await open(only(...files));
      await call("scrollAsReader", { path: QUEUE, key: `RIGHT:${String(line)}` });
      expect(await call("bar")).toMatchObject({ path: QUEUE });
      const left = only(...files.filter((path) => path !== QUEUE));
      const painted = await call<Painted[]>("paintedWhile", seeded(left), ofTest);
      const after = painted.filter((one) => !one.files.includes(QUEUE));
      expect(after.length).toBeGreaterThan(0);
      // In no frame is one of them behind the others.
      for (const one of after) {
        expect(one.path).toBe(TEST);
        expect(one.bar).toContain("Mark queue.test.ts reviewed");
        expect(one.here ?? "Its test").toContain("Its test");
      }
      expect(after.at(-1)!.here).toContain("Its test");
      // Nor does the page move once it is drawn.
      const tops = new Set(after.flatMap(({ top }) => top ?? []));
      expect(tops.size).toBe(1);
      await call("markIt");
      expect(await call("checked")).toEqual([TEST]);
      expect(await call("marked")).toEqual([]);
    },
  );

  it.each(["story", "rest"] as const)(
    "leaves the lines of the one before where they are, that are over it: %s",
    async (kind) => {
      const all = only(NOTICE, QUEUE, TEST);
      const of = (walk: Walkthrough): Walkthrough => {
        const [part, ...parts] = walk.parts;
        const [stop, ...stops] = part!.stops;
        return { ...walk, parts: [{ ...part!, stops: [{ ...stop!, kind }, ...stops] }, ...parts] };
      };
      // All of its files are shown, also of what was put aside.
      await open(of(all), { ui: { walks: { head: { ...freshWalk(all.id), opened: ["one"] } } } });
      await call("scrollAsReader", { path: QUEUE, key: "RIGHT:10" });
      await call("drawnInScroll", -150, 4);
      const line = await call<Place>("firstSeen");
      expect(line.path).toBe(NOTICE);
      const top = await call<number>("topOf", line);
      expect(await call("bar")).toMatchObject({ path: QUEUE });
      const painted = await call<Painted[]>("paintedWhile", seeded(of(only(NOTICE, TEST))), line);
      expect(new Set(painted.map((one) => one.top))).toEqual(new Set([top]));
      expect(await call("bar")).toMatchObject({ path: TEST });
    },
  );
});

describe("the lines on screen", () => {
  it("are not those of a fold between them", async () => {
    const [seen, folded] = [at(QUEUE, 10, 15), at(QUEUE, 30, 37)];
    await open(world([small("places", { seen, folded })]));
    await call("drawnInScroll", 60, 2);
    expect((await now()).here?.words).toContain("seen");
    await call("scrollTo", { path: QUEUE, key: "RIGHT:44" }, 140);
    await call("frames", 30);
    const { here, files } = await now();
    expect(here).toBeNull();
    expect(files[QUEUE]).toBe("In this file: seen");
  });

  it("are said to be only of the file where a picture is folded, too", async () => {
    await open(world([{ ...TALL, drawing: { ...TALL.drawing, ...tallAt(QUEUE, 30) } }]));
    expect((await now()).line).toBe("In this file: Case 1");
    await call("walkTo", "one", 1);
    expect((await now()).line).toBe("This file is not in the picture.");
  });

  it("are said beside the name of the file, which stays there on a narrow page", async () => {
    const long = small("places", { [LONG_WORDS]: at(QUEUE, 10, 15) });
    await open(world([long]), { width: 380 + SIDEBAR, height: 900 });
    expect(await call("isHeadCut", QUEUE)).toBe(false);
  });

  /** The first stop with the editor in it, what the picture calls that, and where its main lines are. */
  const editorWith = (label: string): Walkthrough =>
    withFirst(world([small("places", { [label]: at(EDITOR, 900) })]), [
      walkFile(EDITOR, linesFor("one"), [], { look: at(EDITOR, 299) }),
    ]);
  const EDITOR_AT: Partial<UiState> = {
    path: EDITOR,
    panels: {
      active: "main",
      panels: [{ id: "main", path: EDITOR, dir: "", stop: atStop("one") }],
    },
  };

  it.each([
    [380, "Line 299"],
    [768, "Line 299"],
    [940, "Line 299"],
    [960, "Go to the main lines, 299"],
  ])(
    "leave the name of the file whole in a panel of %d px, as the link does",
    async (panel, link) => {
      const label = "Open editor to Highlighted range";
      await open(editorWith(label), { panel, ui: EDITOR_AT });
      const isWhole = async (): Promise<void> => {
        expect(await call("isHeadCut", EDITOR)).toBe(false);
        expect(await call("saidOf", EDITOR)).toEqual({
          text: `In this file: ${label}`,
          isReadable: true,
        });
        expect(await call("headWords", EDITOR)).toContain(link);
        expect(await call("isLinkWhole", EDITOR)).toBe(true);
      };
      await isWhole();
      await call("pressButton", "Hide picture");
      await isWhole();
    },
  );

  it.each([
    [380, NOTICE],
    [945, CASES],
  ])(
    "leave the link whole beside a long name in a panel of %d px, with the picture and without",
    async (panel, path) => {
      const look = { look: at(path, 306) };
      const files = [walkFile(path, linesFor("one"), [], look)];
      const walk = withFirst(world([small("places", { [LONG_WORDS]: at(path, 900) })]), files);
      const panels = {
        ...EDITOR_AT.panels!,
        panels: [{ ...EDITOR_AT.panels!.panels[0]!, path }],
      };
      await open(walk, { panel, ui: { path, panels } });
      const width = await call<number>("nameWidth", path);
      for (const button of [null, "Hide picture", "Show picture"]) {
        if (button !== null) await call("pressButton", button);
        expect(await call("isLinkWhole", path), String(button)).toBe(true);
        expect(await call("nameWidth", path), String(button)).toBeGreaterThanOrEqual(width);
        expect(Math.abs(await call<number>("gapUnderHead", path))).toBeLessThanOrEqual(1);
      }
    },
  );

  it("are cut before the name of the file is, where there is one line for both", async () => {
    await open(editorWith(LONG_WORDS), { panel: 945, ui: EDITOR_AT });
    expect(await call("isHeadCut", EDITOR)).toBe(false);
    expect(await call("saidOf", EDITOR)).toMatchObject({ isReadable: false });
    expect(await call("isLinkWhole", EDITOR)).toBe(true);
    expect(await call("headWords", EDITOR)).toContain("Go to the main lines, 299");
  });

  it.each([
    ["narrow", 380 + SIDEBAR],
    ["wide", 1360],
  ])("are said beside that name in a narrow panel of a %s window", async (_name, width) => {
    const look = { look: at(QUEUE, 47, 52) };
    const files = [walkFile(QUEUE, linesFor("one"), [], look)];
    await open(withFirst(world([pictureOf("cases")]), files), { width, panel: 380 });
    await call("walkTo", "one");
    await call("drawnInScroll", 700, 4);
    expect(await call("headWords", QUEUE)).toContain("Line 47");
    const said = await call<{ text: string; isReadable: boolean }>("saidOf", QUEUE);
    expect(said.text).not.toBe("");
    expect(said.isReadable).toBe(true);
    expect(await call("isHeadCut", QUEUE)).toBe(false);
    // What sticks under the head goes by the height it has here.
    expect(Math.abs(await call<number>("gapUnderHead", QUEUE))).toBeLessThanOrEqual(1);
  });

  it.each([380, 700])(
    "say what a test belongs to where %d px are there, and show it",
    async (width) => {
      const drawing = {
        ...TALL.drawing,
        rows: Array.from({ length: 10 }, (_, row) => [
          {
            text: `Result ${String(row + 1)}`,
            at: [row === 7 ? at(QUEUE, 10, 15) : at(A, 10 + row * 37)],
          },
        ]),
      };
      const files = [
        walkFile(QUEUE, linesFor("one"), [], {
          look: at(QUEUE, 10, 15),
          test: { change: at(QUEUE, 10, 15), asserted: at(TEST, 4, 5) },
        }),
        walkFile(TEST, [[4, 5]]),
      ];
      const walk = withFirst(world([{ ...TALL, drawing }]), files);
      await open(walk, { width: width + SIDEBAR, height: 560 });
      await call("pressButton", "Show picture");
      expect(await call("saidOf", QUEUE)).toEqual({
        text: "In the picture: Result 8",
        isReadable: true,
      });
      // From lines that are in no mark: nothing of the picture is scrolled to yet.
      await open(walk, { width: width + SIDEBAR, height: 560 });
      await call("drawnInScroll", 1700, 6);
      await call("pressButton", "Show picture");
      expect((await call<RoomNow>("roomNow", "Result 8")).mark.isReached).toBe(false);
      await call("walkTo", "one", 1);
      expect(await call("saidOf", TEST)).toEqual({
        text: "Belongs to: Result 8",
        isReadable: true,
      });
      expect((await call<RoomNow>("roomNow", "Result 8")).mark.isReached).toBe(true);
      // Not while the keyboard is at another one.
      await call("focusMark", "Result 1");
      await call("walkTo", "one");
      await call("walkTo", "one", 1);
      await call("focusMark", "Result 1");
      await resize(width + SIDEBAR, 540);
      await call("frames", 10);
      expect((await call<RoomNow>("roomNow", "Result 1")).mark.isReached).toBe(true);
    },
  );

  it("are gone with a file that the filter takes off the page", async () => {
    await open(world([small("places", { drops: at(A, 10, 15) })]));
    await call("clickMark", "drops");
    expect((await now()).here?.words).toContain("drops");
    await call("filterTo", "queue");
    expect((await now()).here).toBeNull();
  });

  it("are known again once the reader is back at their place", async () => {
    const places = small("places", {
      First: at(QUEUE, 10, 15),
      Second: at(QUEUE, 47, 52),
      Far: at(QUEUE, 1009, 1014),
      elsewhere: at(A, 10, 15),
    });
    // In another stop, far down in the same one, and at lines that are partly in sight.
    for (const mark of ["elsewhere", "Far", "First"]) {
      await open(world([places]));
      await call("drawnInScroll", 100, 2);
      const [before, line] = [await now(), await call<Place>("first")];
      expect(before.here?.words).toContain("Second");
      await call("clickMark", mark);
      expect((await now()).here?.words).toContain(mark);
      await call("comeBack");
      const after = await now();
      expect(await call<Place>("first")).toEqual(line);
      expect([after.here?.words, after.files[QUEUE]], mark).toEqual([
        before.here?.words,
        before.files[QUEUE],
      ]);
    }
  });
});

describe("the end of a stop", () => {
  it("has its last file at the top of the page, with a picture and without", async () => {
    await open(world([pictureOf("cases")]));
    for (const button of [null, "Hide picture", "Show picture"]) {
      if (button !== null) await call("pressButton", button);
      // As it is after the toggle, and for one who scrolls on from there.
      for (const name of ["atEnd", "toEnd"]) {
        if (button === null && name === "atEnd") continue;
        const { files, bar } = await call<{ files: string[]; bar: string }>(name);
        expect(files.at(-1), `${String(button)} ${name}`).toBe(TEST);
        expect(bar).toContain("Mark queue.test.ts reviewed");
      }
    }
    await call("walkTo", "one", 1);
    expect(await call<Place & { top: number }>("first")).toMatchObject({ path: TEST });
  });
});

describe("what is shown over the page", () => {
  const LABELS = ["Send the pending change to review", "Reviewer checks the named change"];
  const arrow = (id: string, ...ends: WalkPlace[]): WalkPicture => ({
    id,
    name: `Picture ${id}`,
    drawing: {
      kind: "flow",
      lanes: ["Worker"],
      boxes: LABELS.map((text, column) => ({
        id: String(column),
        text,
        lane: 0,
        column,
        when: "both" as const,
      })),
      arrows: [
        { from: "0", to: "1", text: "asks", at: ends },
        { from: "1", to: "0", text: "tells", at: ends.toReversed() },
      ],
    },
  });

  it("leads to the stop that has the lines, and only those are marked", async () => {
    const ends = [at(QUEUE, 10, 15), at(QUEUE, 30, 37)];
    for (const [index, stop, own] of [
      [1, "two", linesFor("two")],
      [0, "one", linesFor("one")],
    ] as const) {
      await open(world([arrow("way", ...ends)]));
      await call("clickMark", "asks");
      await call("openPeek", index);
      const line = `RIGHT:${String(ends[index]!.from)}`;
      expect(await call("isRowSeen", { path: QUEUE, key: line })).toBe(true);
      expect((await now()).files).toHaveProperty([stop === "one" ? TEST : A]);
      await call("markIt");
      // A run goes on over lines that did not change, which are no part of any mark.
      const runs = await call<MarkChange[]>("marked");
      expect(runs.every(({ path }) => path === QUEUE)).toBe(true);
      const isMarked = ([from]: [number, number]): boolean =>
        runs.some(({ start, end }) => start <= from && from <= end);
      expect(linesFor("one", "two").filter(isMarked)).toEqual(own);
    }
  });

  it("starts at its own lines, right after another that was scrolled", async () => {
    const far = (from: number): WalkPlace => at("lib/far.ts", from, from + 90);
    await open(world([small("long", { one: far(100), other: far(500) })]));
    await call("clickMark", "one");
    expect(await call("scrollPeeks")).toBeGreaterThan(300);
    await call("clickMark", "other");
    expect(await call("peekStarts")).toEqual([{ line: "500", isSeen: true }]);
    // The same one again, too.
    await call("scrollPeeks");
    await call("clickMark", "other");
    expect(await call("peekStarts")).toEqual([{ line: "500", isSeen: true }]);

    await open(world([arrow("way", far(100), far(500))]));
    await call("clickMark", "asks");
    expect(await call("scrollPeeks")).toBeGreaterThan(300);
    await call("clickMark", "tells");
    expect(await call("peekStarts")).toEqual([
      { line: "500", isSeen: true },
      { line: "100", isSeen: true },
    ]);
  });

  it.each([380, 700])("says which files it has, and leads there, in %d px", async (width) => {
    const long = "packages/workspace/src/review/pendingChange.ts";
    // One before the change, and one in a file that the filter hides.
    const ends: WalkPlace[] = [{ ...at(long, 120, 150), side: "before" }, at(B, 121, 126)];
    await open(world([arrow("way", ...ends)]), { width: width + SIDEBAR, height: 900 });
    await call("filterTo", "queue");
    await call("clickMark", "asks");
    const heads = await call<PeekHead[]>("peekHeads");
    expect(heads.map(({ path }) => path)).toEqual(ends.map(({ path }) => path));
    // Of each its first line, however little room it has.
    expect(await call("peekStarts")).toEqual([
      { line: "120", isSeen: true },
      { line: "121", isSeen: true },
    ]);
    for (const head of heads) {
      expect(head).toMatchObject({ isInside: true, canOpen: true });
      expect(head.shown).toBeGreaterThanOrEqual(Math.min(200, Math.floor(head.needed)));
    }
  });
});
