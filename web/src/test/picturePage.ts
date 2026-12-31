// The page of a stop with a picture over it, in a real browser: what its tests open and ask.
import { dehydrate, QueryClient, type DehydratedState } from "@tanstack/react-query";
import { afterAll, beforeAll, vi } from "vitest";
import type {
  DiffLine,
  MovesResponse,
  WalkFile,
  WalkPicture,
  WalkPlace,
  Walkthrough,
} from "@purr/api-types";

import { incarnationOf } from "../api.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { diffKey, marksKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { aiWalkthroughKey, blobKey, movesKey } from "../queries/keys.ts";
import type { UiState } from "../store.ts";
import { diffOf, fileRows, hunksAt } from "./diffRows.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
} from "./fixtures.tsx";
import { openStopPage, type StopPage } from "./stopPage.ts";
import {
  atStop,
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "./walkFixtures.ts";
import { walkPictures } from "./walkPictures.ts";
import type { PictureNow } from "../components/WalkStop.browserEntry.tsx";

// Each test opens the page anew in Chrome, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

export const REVS = { left: "base-sha", right: "head-sha" };
export const [QUEUE, TEST, A, B] = ["src/queue.ts", "test/queue.test.ts", "a.ts", "b.ts"];
/** A file that ends a stop, and is as long as part of a page. */
export const LAST = "test/last.test.ts";
/** A file with its old path and folders before its name, all of which that name goes before. */
export const EDITOR = "assets/js/hooks/cell_editor/live_editor.js";

/** A file with a name that has no room beside anything in a narrow panel. */
export const NOTICE = "src/components/ChangedSinceNotice.tsx";
/** One with the choice of Rendered or Raw over its lines. */
export const GUIDE = "docs/guide.md";
/** A name that has none in a wide one either. */
export const CASES = `test/${"every_case_of_a_reader_that_is_slow_".repeat(3)}.test.ts`;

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
  [NOTICE]: LONG,
  [CASES]: LONG,
  // A list, so that each line has a row of its own rendered too.
  [GUIDE]: LONG.map((row) => ({ ...row, text: `- ${row.text}` })),
};

export const linesFor = (...stops: string[]): [number, number][] => {
  const lines: [number, number][] = [];
  let next = 1;
  for (const [run, stop] of RUNS) {
    const start = next;
    next += Number(run.slice(1));
    if (stop !== undefined && stops.includes(stop)) lines.push([start, next - 1]);
  }
  return lines;
};

export const pictureOf = (id: string): WalkPicture => walkPictures.find((one) => one.id === id)!;
/** One mark for each stop, and one place for lines of no stop. */
export const small = (id: string, places: Record<string, WalkPlace>): WalkPicture => ({
  id,
  name: `Picture ${id}`,
  drawing: {
    kind: "table",
    columns: ["Now"],
    rows: Object.entries(places).map(([text, at]) => [{ text, at: [at] }]),
  },
});
export const at = (path: string, from: number, to = from): WalkPlace => ({
  path,
  side: "after",
  from,
  to,
});

export const world = (
  pictures: readonly WalkPicture[],
  over: Partial<Walkthrough> = {},
): Walkthrough => {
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
export const withFirst = (walk: Walkthrough, files: WalkFile[]): Walkthrough => {
  const [part, ...parts] = walk.parts;
  const [stop, ...stops] = part!.stops;
  return { ...walk, parts: [{ ...part!, stops: [{ ...stop!, files }, ...stops] }, ...parts] };
};

/** What the page asks for, with `words` at the end of each line of code. */
export const seeded = (walk: Walkthrough, words = ""): DehydratedState => {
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
  // As the one the server picks, and by its name for a reader who is in it.
  for (const of of [null, walk.id]) {
    client.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown", of),
      walkPayload(walk),
    );
  }
  for (const [path, own] of Object.entries(ROWS)) {
    const rows = own.map((row) => ({ ...row, text: `${row.text} ${words}`.trimEnd() }));
    for (const context of [3, FULL_CONTEXT]) {
      client.setQueryData(diffKey(fixtureRef, "snap-1", "head", path, context, false), {
        ...diffOf(path, hunksAt(rows, context)),
        revs: walk.revs,
      });
    }
  }
  for (const [rev, side] of [
    [walk.revs.left, "oldNumber"],
    [walk.revs.right, "newNumber"],
  ] as const) {
    const lines = ROWS[GUIDE]!.filter((row) => row[side] !== null).map(({ text }) => text);
    client.setQueryData(blobKey(fixtureRef, "snap-1", GUIDE, rev), { lines });
  }
  return dehydrate(client);
};

/** What the page knows once moved code was looked for, or could not be. */
export const movesRead = (over: Partial<MovesResponse> = {}): DehydratedState => {
  const client = new QueryClient();
  client.setQueryData(movesKey(fixtureRef, "snap-1", "head", "shown"), {
    base: REVS.left,
    head: REVS.right,
    moves: [],
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
    ...over,
  });
  return dehydrate(client);
};

export const UI: Partial<UiState> = {
  pr: fixtureRef,
  scope: "head",
  booted: true,
  routeSettled: true,
  path: QUEUE,
  dir: "",
  panels: { active: "main", panels: [{ id: "main", path: QUEUE, dir: "", stop: atStop("one") }] },
  hideWhitespace: false,
  view: "unified",
  wrap: false,
  context: 3,
};

/** What the list beside the page takes of the window. */
export const SIDEBAR = 260;

let page: StopPage;
export const call = <T>(name: string, ...args: unknown[]): Promise<T> =>
  page.call<T>(name, ...args);
export const now = (): Promise<PictureNow> => call("pictureNow");

export const open = async (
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

/** Opens the page for the tests of a file, and closes it after them. */
export const withPicturePage = (): void => {
  beforeAll(async () => {
    page = await openStopPage();
  }, 240_000);
  afterAll(() => page?.close());
};

export const resize = async (width: number, height: number): Promise<void> => {
  await page.resize(width, height);
};

/** Presses the arrow down as a reader does, and waits until what it scrolls is at rest. */
export const pressDown = async (): Promise<void> => {
  const key = { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  await call("frames", 30);
};

export const OVERALL = small("overall", { "One pile": at(QUEUE, 10) });

/** More words than any line has room for. */
export const LONG_WORDS =
  "The reader can wait for ever, and what was still in the queue is lost with nothing said of it";
