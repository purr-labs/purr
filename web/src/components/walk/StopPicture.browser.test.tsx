// @vitest-environment node
// The picture over the code of a stop, in a real browser: what it does above the lines a reader has
// before them moves none of these, each step has its place in it, and each click shows its lines.
import { dehydrate, QueryClient, type DehydratedState } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  DiffLine,
  MarkChange,
  WalkFile,
  WalkPicture,
  WalkPlace,
  Walkthrough,
} from "@purr/api-types";

import { incarnationOf } from "../../api.ts";
import { FULL_CONTEXT } from "../../lib/diff.ts";
import { marksOf } from "../../lib/walkPicture.ts";
import { diffKey, marksKey, notesKey, reviewKey, sessionKey } from "../../queries.ts";
import { aiWalkthroughKey } from "../../queries/keys.ts";
import type { UiState } from "../../store.ts";
import { diffOf, fileRows, hunksAt } from "../../test/diffRows.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
} from "../../test/fixtures.tsx";
import { openStopPage, type StopPage } from "../../test/stopPage.ts";
import {
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "../../test/walkFixtures.ts";
import { walkPictures } from "../../test/walkPictures.ts";
import type { MarkAt, PeekHead, PictureNow, Place } from "../WalkStop.browserEntry.tsx";

interface RoomNow {
  height: number;
  mark: MarkAt;
}

// Each test opens the page anew in Chrome, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const REVS = { left: "base-sha", right: "head-sha" };
const [QUEUE, TEST, A, B] = ["src/queue.ts", "test/queue.test.ts", "a.ts", "b.ts"];
/** A file that ends a stop, and is as long as part of a page. */
const LAST = "test/last.test.ts";
/** A file with its old path and folders before its name, all of which that name goes before. */
const EDITOR = "assets/js/hooks/cell_editor/live_editor.js";

/** What of a file changed, and in which stop; the marks of the pictures lie all over it. */
const STRETCH: [run: string, stop?: string][] = [[" 9"], ["+6", "one"], [" 14"], ["+8", "two"]];
const RUNS = Array.from({ length: 90 }, () => STRETCH).flat();
const LONG = fileRows(RUNS.map(([run]) => run));
const ROWS: Record<string, DiffLine[]> = {
  [QUEUE]: LONG,
  [TEST]: fileRows([" 3", "+2", " 3"]),
  [LAST]: fileRows([" 3", "+18", " 3"]),
  [A]: LONG,
  [B]: LONG,
  [EDITOR]: LONG,
};

const linesFor = (...stops: string[]): [number, number][] => {
  const lines: [number, number][] = [];
  let next = 1;
  for (const [run, stop] of RUNS) {
    const start = next;
    next += Number(run.slice(1));
    if (stop !== undefined && stops.includes(stop)) lines.push([start, next - 1]);
  }
  return lines;
};

const pictureOf = (id: string): WalkPicture => walkPictures.find((one) => one.id === id)!;
/** One mark for each stop, and one place for lines of no stop. */
const small = (id: string, places: Record<string, WalkPlace>): WalkPicture => ({
  id,
  name: `Picture ${id}`,
  drawing: {
    kind: "table",
    columns: ["Now"],
    rows: Object.entries(places).map(([text, at]) => [{ text, at: [at] }]),
  },
});
const at = (path: string, from: number, to = from): WalkPlace => ({
  path,
  side: "after",
  from,
  to,
});

const world = (pictures: readonly WalkPicture[], over: Partial<Walkthrough> = {}): Walkthrough => {
  const files: Record<string, WalkFile[]> = {
    one: [
      walkFile(QUEUE, linesFor("one"), [], { look: at(QUEUE, 10, 15) }),
      walkFile(TEST, [[4, 5]]),
    ],
    two: [walkFile(QUEUE, linesFor("two")), walkFile(A, linesFor("one", "two"))],
    three: [walkFile(B, linesFor("one", "two"))],
  };
  return makeWalkthrough(
    [
      {
        ...walkPart("p", [walkStop("one", files["one"]!), walkStop("two", files["two"]!)]),
        pictures: [...pictures],
      },
      { ...walkPart("q", [walkStop("three", files["three"]!)]), pictures: [pictureOf("race")] },
    ],
    { revs: REVS, ...over },
  );
};

/** `walk` with `files` in its first stop. */
const withFirst = (walk: Walkthrough, files: WalkFile[]): Walkthrough => {
  const [part, ...parts] = walk.parts;
  const [stop, ...stops] = part!.stops;
  return { ...walk, parts: [{ ...part!, stops: [{ ...stop!, files }, ...stops] }, ...parts] };
};

/** What the page asks for, with `words` at the end of each line of code. */
const seeded = (walk: Walkthrough, words = ""): DehydratedState => {
  const client = new QueryClient();
  const session = makeSession({
    snapshotId: "snap-1",
    headFiles: Object.keys(ROWS).map((path) =>
      makeFile(path, {
        additions: 100,
        ...(path === EDITOR ? { status: "renamed", oldPath: "assets/js/cell/live_editor.js" } : {}),
      }),
    ),
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "snap-1"), emptyNotes);
  client.setQueryData(marksKey(fixtureRef, "snap-1", "head", "shown"), {
    ...emptyMarks,
    base: walk.revs.left,
    head: walk.revs.right,
  });
  client.setQueryData(
    aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
    walkPayload(walk),
  );
  for (const [path, own] of Object.entries(ROWS)) {
    const rows = own.map((row) => ({ ...row, text: `${row.text} ${words}`.trimEnd() }));
    for (const context of [3, FULL_CONTEXT]) {
      client.setQueryData(diffKey(fixtureRef, "snap-1", "head", path, context, false), {
        ...diffOf(path, hunksAt(rows, context)),
        revs: walk.revs,
      });
    }
  }
  return dehydrate(client);
};

const UI: Partial<UiState> = {
  pr: fixtureRef,
  scope: "head",
  booted: true,
  routeSettled: true,
  path: QUEUE,
  dir: "",
  panels: { active: "main", panels: [{ id: "main", path: QUEUE, dir: "", stop: "one" }] },
  hideWhitespace: false,
  view: "unified",
  wrap: false,
  context: 3,
};

/** What the list beside the page takes of the window. */
const SIDEBAR = 260;

let page: StopPage;
const call = <T,>(name: string, ...args: unknown[]): Promise<T> => page.call<T>(name, ...args);
const now = (): Promise<PictureNow> => call("pictureNow");

const open = async (
  walk: Walkthrough,
  {
    width = 1360,
    height = 900,
    panel,
    words,
    ui = {},
  }: {
    width?: number;
    height?: number;
    panel?: number;
    words?: string;
    ui?: Partial<UiState>;
  } = {},
): Promise<void> => {
  await page.resize(width, height);
  await page.load();
  await call("mountWalk", seeded(walk, words), { ...UI, ...ui }, panel);
  // Its rows are there, and it is at rest.
  await call("frames", 20);
};

beforeAll(async () => {
  page = await openStopPage();
}, 240_000);
afterAll(() => page?.close());

const OVERALL = small("overall", { "One pile": at(QUEUE, 10) });

describe("the line a reader has before them", () => {
  /** What `change` does to where the first line on screen is in the window. */
  const driftOf = async (change: () => Promise<unknown>): Promise<number> => {
    const first = await call<Place>("first");
    const before = (await call<number | null>("onScreen", first))!;
    await change();
    return Math.abs((await call<number | null>("onScreen", first))! - before);
  };
  const button = (name: string) => () => call("pressButton", name);
  /** Where in the window `line` is, which can be seen there. */
  const seenAt = async (line: Place, why = ""): Promise<number> => {
    expect(await call("isRowSeen", line), why).toBe(true);
    return call<number>("onScreen", line);
  };

  it("stays where it is when the picture is hidden and shown, and gives way to another", async () => {
    await open(world([pictureOf("cases"), pictureOf("race"), pictureOf("bytes")]));
    await call("drawnInScroll", 1800, 6);
    const drifts: Record<string, number> = {};
    for (const name of [
      "Hide picture",
      "Show picture",
      "What happens when",
      "How it is laid out",
      "Hide picture",
      "Show picture",
      "Case by case",
    ]) {
      const before = await now();
      drifts[name] = Math.max(drifts[name] ?? 0, await driftOf(button(name)));
      expect((await now()).share, name).not.toBe(before.share);
    }
    for (const [name, drift] of Object.entries(drifts))
      expect(drift, name).toBeLessThanOrEqual(0.5);
  });

  it("stays where it is where the heads over it are lower without the picture, too", async () => {
    await open(world([pictureOf("cases")]), { width: 700 + SIDEBAR });
    await call("walkTo", "two", 0);
    for (const line of [
      { path: QUEUE, key: "RIGHT:330" },
      { path: A, key: "RIGHT:330" },
    ]) {
      await call("scrollAsReader", line);
      const before = await seenAt(line);
      const heads: unknown[] = [];
      for (const name of ["Hide picture", "Show picture", "Hide picture", "Show picture"]) {
        await call("pressButton", name);
        expect(Math.abs((await seenAt(line)) - before)).toBeLessThanOrEqual(0.5);
        heads.push(await call("saidOf", line.path));
      }
      expect(heads[0]).toBeNull();
      expect(heads[1]).toMatchObject({ isReadable: true });
    }
  });

  it("is still seen when a picture comes late, which waits for the next step", async () => {
    // Where nothing was yet, over what another picture is over, and further down the page.
    for (const [pictures, scrolled] of [
      [[], 0],
      [[pictureOf("cases")], 0],
      [[pictureOf("cases")], 1800],
    ] as const) {
      const walk = world(pictures);
      await open(walk);
      if (scrolled > 0) await call("drawnInScroll", scrolled, 6);
      const before = await now();
      const line = await call<Place>("first");
      const drift = await driftOf(() => call("arrive", seeded({ ...walk, overall: OVERALL })));
      expect(drift).toBeLessThanOrEqual(0.5);
      expect(await call("isRowSeen", line)).toBe(true);
      expect(await now()).toMatchObject({ share: before.share, name: pictures[0]?.name ?? null });
    }
  });

  it("gives way to a late picture that is asked for, or at the next step", async () => {
    const walk = world([]);
    for (const next of [
      () => call("pressButton", "Picture ready"),
      () => call("walkTo", "one", 1),
      () => call("walkTo", "one", 1).then(() => call("walkTo", "one")),
    ]) {
      await open(walk);
      await call("arrive", seeded({ ...walk, overall: OVERALL }));
      expect((await now()).name).toBeNull();
      await next();
      expect((await now()).name).toBe(OVERALL.name);
    }
    // One who reads on into the next file is in no other step.
    await open(walk);
    await call("arrive", seeded({ ...walk, overall: OVERALL }));
    expect((await call<{ bar: string }>("toEnd")).bar).toContain("queue.test.ts");
    expect((await now()).name).toBeNull();
  });

  /** `rows` rows, the same picture whenever: only its drawing is another one. */
  const redrawn = (rows: number, word: string): WalkPicture =>
    small(
      "same",
      Object.fromEntries(
        Array.from({ length: rows }, (_, row) => [`${word} ${String(row)}`, at(QUEUE, 10, 15)]),
      ),
    );

  it("is still seen when the picture is drawn anew and higher, in the room that it has", async () => {
    const [walk, next] = [world([redrawn(2, "old")]), world([redrawn(8, "new")])];
    for (const scrolled of [0, 1780]) {
      await open(walk);
      if (scrolled > 0) await call("drawnInScroll", scrolled, 6);
      const [before, line] = [await now(), await call<Place>("first")];
      expect(await driftOf(() => call("arrive", seeded(next)))).toBeLessThanOrEqual(0.5);
      expect(await call("isRowSeen", line)).toBe(true);
      expect((await now()).share).toBe(before.share);
      expect(await call("marksInPicture")).toBe(8);
      expect(await call("toggleWords")).toBe("Hide picture");
      await call("walkTo", "one", 1);
      expect((await now()).share).toBeGreaterThan(before.share);
    }
  });

  it("is still seen when a picture that has not all of its room yet is drawn anew and higher", async () => {
    const world3 = (rows: number, word: string): Walkthrough => {
      const walk = world([redrawn(rows, word)]);
      const parts = walk.parts.map((one) => ({ ...one, title: LONG_WORDS, problem: LONG_WORDS }));
      return { ...walk, parts };
    };
    for (const height of [505, 540, 600]) {
      await open(world3(3, "old"), { width: 700 + SIDEBAR, height });
      if ((await now()).name === null) await call("pressButton", "Show picture");
      expect((await now()).name).toBe("Picture same");
      expect(await call("inSight")).toMatchObject({ title: "Stop one" });
      await call("drawnInScroll", 1593, 6);
      const [before, line] = [await now(), await call<Place>("first")];
      expect(await driftOf(() => call("arrive", seeded(world3(10, "new"))))).toBeLessThanOrEqual(
        0.5,
      );
      expect(await call("isRowSeen", line), String(height)).toBe(true);
      expect((await now()).share).toBe(before.share);
      expect(await call("inSight")).toMatchObject({ title: "Stop one" });
      expect(await call("marksInPicture")).toBe(10);
    }
  });

  it("is still seen when a picture goes away and comes back, which is a late one then", async () => {
    for (const width of [1360, 700 + SIDEBAR]) {
      await open(world([pictureOf("cases")]), { width });
      await call("scrollAsReader", { path: QUEUE, key: "RIGHT:345" });
      // The heads of the files have a line less without the picture on a narrow page.
      const line = { path: QUEUE, key: "RIGHT:347" };
      const before = await seenAt(line);
      await call("arrive", seeded(world([])));
      expect(await now()).toMatchObject({ name: null, line: null });
      expect(await call("saidOf", QUEUE)).toBeNull();
      expect(Math.abs((await seenAt(line)) - before)).toBeLessThanOrEqual(0.5);
      const first = await call<Place>("first");
      const { share } = await now();
      await call("arrive", seeded(world([pictureOf("cases")])));
      expect(await now()).toMatchObject({ name: null, share });
      expect(await call("isRowSeen", first)).toBe(true);
      expect(Math.abs((await seenAt(line)) - before)).toBeLessThanOrEqual(0.5);
      await call("pressButton", "Picture ready");
      expect((await now()).name).toBe("Case by case");
    }
  });

  it("stays where it is when a push draws the picture anew, with its new places", async () => {
    await open(world([redrawn(2, "old")]), { width: 700 + SIDEBAR });
    const line = { path: QUEUE, key: "RIGHT:345" };
    await call("scrollAsReader", line);
    const before = await seenAt(line);
    const pushed = { revs: { ...REVS, right: "pushed-sha" } };
    await call("arrive", seeded(world([redrawn(8, "new")], pushed)));
    expect(await call("marksInPicture")).toBe(8);
    expect(await call("saidOf", QUEUE)).toMatchObject({ isReadable: true });
    expect(Math.abs((await seenAt(line)) - before)).toBeLessThanOrEqual(0.5);
  });

  it("is still seen when the picture is drawn anew with no more room, which is there at once", async () => {
    await open(world([redrawn(4, "old")]));
    await call("drawnInScroll", 1780, 6);
    const line = await call<Place>("first");
    for (const rows of [4, 2]) {
      const next = seeded(world([redrawn(rows, `now${String(rows)}`)]));
      expect(await driftOf(() => call("arrive", next))).toBeLessThanOrEqual(0.5);
      expect(await call("isRowSeen", line)).toBe(true);
      expect(await call("marksInPicture")).toBe(rows);
      expect(await call("toggleWords")).toBe("Hide picture");
    }
  });

  it("stays where it is at the end of a stop, too, for as long as it can be seen", async () => {
    const files = [
      walkFile(QUEUE, linesFor("one"), [], { look: at(QUEUE, 10, 15) }),
      walkFile(LAST, [[4, 21]]),
    ];
    for (const width of [1360, 700 + SIDEBAR]) {
      await open(withFirst(world([pictureOf("cases")]), files), { width, height: 900 });
      await call("pressButton", "Hide picture");
      await call("toEnd");
      const line = { path: LAST, key: "RIGHT:15" };
      const before = await seenAt(line);
      for (const name of ["Show picture", "Hide picture", "Show picture"]) {
        await call("pressButton", name);
        expect(Math.abs((await seenAt(line, name)) - before)).toBeLessThanOrEqual(0.5);
      }
      // The end of the page still has code on it.
      expect((await call<{ files: string[] }>("toEnd")).files.at(-1)).toBe(LAST);
      expect(await call("wholeRows")).toBeGreaterThan(0);
    }
  });

  it("stays where it is when the window leaves the picture less room, and gives it back", async () => {
    await open(world([pictureOf("cases")]));
    await call("drawnInScroll", 1800, 6);
    expect((await now()).name).toBe("Case by case");
    expect(await driftOf(() => page.resize(1360, 420).then(() => call("frames", 20)))).toBeLessThan(
      1,
    );
    expect(await now()).toMatchObject({ name: null });
    expect(await driftOf(() => page.resize(1360, 900).then(() => call("frames", 20)))).toBeLessThan(
      1,
    );
    expect(await now()).toMatchObject({ name: "Case by case" });
  });

  it("is the first of a stop that another picture came with", async () => {
    await open(world([pictureOf("cases"), pictureOf("full-table")]));
    for (const [stop, picture] of [
      ["three", "What happens when"],
      ["one", "Case by case"],
    ] as const) {
      await call("drawnInScroll", 1800, 6);
      await call("walkTo", stop);
      expect(await now()).toMatchObject({ name: picture, top: 0 });
    }
  });
});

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
const LONG_WORDS =
  "The reader can wait for ever, and what was still in the queue is lost with nothing said of it";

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
          await page.resize(width, height);
          await call("pressButton", "Show picture");
          await call("frames", 10);
          expect(height).toBeLessThanOrEqual(600);
        }
        expect(await call("inSight")).toMatchObject({ title });
        expect(await call("leastAlong", "wholeRows")).toBeGreaterThanOrEqual(3);
        await page.resize(width, 640);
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
      await page.resize(380 + SIDEBAR, 600);
      await call("frames", 20);
      expect((await now()).name).toBe("Where it goes");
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
      await page.resize(1360, height);
      await call("frames", 6);
      expect((await call<RoomNow>("roomNow", "Case 14")).mark).toEqual({
        isWhole: true,
        isReached: true,
      });
    }
    await page.resize(1360, 900);
    await call("focusMark", "Case 25");
    for (const height of [600, 500]) {
      await page.resize(1360, height);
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
    expect(folded).toMatchObject({ name: null, line: "You are here: Case 1", top: 0 });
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
    expect((await now()).here?.words).toContain("later lines");
    // Where a click leads counts from then on, not what was on screen before it.
    await call("clickMarks", "places", "one", [[`${QUEUE}:10`]]);
    expect((await now()).here?.words).toContain("first lines");
  });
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
    panels: { active: "main", panels: [{ id: "main", path: EDITOR, dir: "", stop: "one" }] },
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
      expect(await call("isHeadCut", EDITOR)).toBe(false);
      expect(await call("saidOf", EDITOR)).toEqual({
        text: `In this file: ${label}`,
        isReadable: true,
      });
      expect(await call("headWords", EDITOR)).toContain(link);
      // Without the picture the link is beside the name, and has what that leaves.
      await call("pressButton", "Hide picture");
      expect(await call("saidOf", EDITOR)).toBeNull();
      expect(await call("isHeadCut", EDITOR)).toBe(false);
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
      await page.resize(width + SIDEBAR, 540);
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

describe("a click on a mark", () => {
  it.each(walkPictures.map((picture) => [picture.id, picture] as const))(
    "shows its lines, for every mark of %s",
    async (_, picture) => {
      await open(world([picture]));
      const marks = marksOf(picture).filter(({ mark }) => mark.at !== undefined);
      const wanted = marks.map(({ mark }) =>
        mark.at!.map(({ path, from }) => `${path}:${String(from)}`),
      );
      const seen = await call<
        { words: string; lit: string[]; isOver: boolean; scrolled: number }[]
      >("clickMarks", picture.id, "one", wanted);
      expect(seen).toHaveLength(marks.length);
      const missed = seen.flatMap(({ words, lit }, index) =>
        wanted[index]!.every((line) => lit.includes(line))
          ? []
          : [{ words, lit, of: wanted[index] }],
      );
      expect(missed).toEqual([]);
      expect(seen.every(({ scrolled }) => scrolled === 0)).toBe(true);
    },
    120_000,
  );
});
