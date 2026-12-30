// @vitest-environment node
// The picture over the code of a stop, in a real browser: what it does above the lines a reader has
// before them moves none of these, each step has its place in it, and each click shows its lines.
import { dehydrate, QueryClient, type DehydratedState } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DiffLine, WalkFile, WalkPicture, WalkPlace, Walkthrough } from "@purr/api-types";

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
import type { PictureNow, Place } from "../WalkStop.browserEntry.tsx";

// Each test opens the page anew in Chrome, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const REVS = { left: "base-sha", right: "head-sha" };
const [QUEUE, TEST, A, B] = ["src/queue.ts", "test/queue.test.ts", "a.ts", "b.ts"];

/** What of a file changed, and in which stop; the marks of the pictures lie all over it. */
const STRETCH: [run: string, stop?: string][] = [[" 9"], ["+6", "one"], [" 14"], ["+8", "two"]];
const RUNS = Array.from({ length: 90 }, () => STRETCH).flat();
const LONG = fileRows(RUNS.map(([run]) => run));
const ROWS: Record<string, DiffLine[]> = {
  [QUEUE]: LONG,
  [TEST]: fileRows([" 3", "+2", " 3"]),
  [A]: LONG,
  [B]: LONG,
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

const seeded = (walk: Walkthrough): DehydratedState => {
  const client = new QueryClient();
  const session = makeSession({
    snapshotId: "snap-1",
    headFiles: Object.keys(ROWS).map((path) => makeFile(path, { additions: 100 })),
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "snap-1"), emptyNotes);
  client.setQueryData(marksKey(fixtureRef, "snap-1", "head", "shown"), {
    ...emptyMarks,
    base: REVS.left,
    head: REVS.right,
  });
  client.setQueryData(
    aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
    walkPayload(walk),
  );
  for (const [path, rows] of Object.entries(ROWS)) {
    for (const context of [3, FULL_CONTEXT]) {
      client.setQueryData(
        diffKey(fixtureRef, "snap-1", "head", path, context, false),
        diffOf(path, hunksAt(rows, context)),
      );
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

let page: StopPage;
const call = <T,>(name: string, ...args: unknown[]): Promise<T> => page.call<T>(name, ...args);
const now = (): Promise<PictureNow> => call("pictureNow");

const open = async (
  walk: Walkthrough,
  { width = 1360, height = 900 }: { width?: number; height?: number } = {},
): Promise<void> => {
  await page.resize(width, height);
  await page.load();
  await call("mountWalk", seeded(walk), UI);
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

  it("stays where it is when what the change did comes late", async () => {
    for (const pictures of [[], [pictureOf("cases")]]) {
      const walk = world(pictures);
      await open(walk);
      await call("drawnInScroll", 1800, 6);
      const { share } = await now();
      const drift = await driftOf(() => call("arrive", seeded({ ...walk, overall: OVERALL })));
      expect((await now()).share).toBeGreaterThan(share);
      expect(drift).toBeLessThanOrEqual(0.5);
      // The picture that was there stays.
      expect((await now()).name).toBe(pictures[0]?.name ?? OVERALL.name);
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

describe("a picture that takes most of the page", () => {
  it("starts folded, with where the reader is in its place, and opens when asked", async () => {
    const drawing: WalkPicture["drawing"] = {
      kind: "table",
      columns: ["Now"],
      rows: Array.from({ length: 30 }, (_, row) => [
        { text: `Case ${String(row + 1)}`, at: [at(QUEUE, 10 + row * 37, 15 + row * 37)] },
      ]),
    };
    await open(world([{ id: "tall", name: "Tall", drawing }]));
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
