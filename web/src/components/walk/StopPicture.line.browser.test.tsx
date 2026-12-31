// @vitest-environment node
// The picture over the code of a stop, in a real browser: what it does above the lines a reader has
// before them moves none of these.
import { describe, expect, it } from "vitest";
import type { WalkPicture, Walkthrough } from "@purr/api-types";

import { walkFile } from "../../test/walkFixtures.ts";
import type { Place, WordsNow } from "../WalkStop.browserEntry.tsx";

import {
  LAST,
  linesFor,
  pictureOf,
  small,
  at,
  world,
  withFirst,
  seeded,
  SIDEBAR,
  call,
  now,
  open,
  withPicturePage,
  resize,
  OVERALL,
  LONG_WORDS,
  movesRead,
  NOTICE,
  QUEUE,
  REVS,
  A,
} from "../../test/picturePage.ts";

withPicturePage();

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

  it("stays where it is while moved code is looked for, and once it was", async () => {
    // With less room or more beside them, at least one of these has another number of lines.
    const titles = [150, 155, 160, 165, 170, 175].map((count) => "a ".repeat(count).trim());
    const titled = (title: string): Walkthrough => {
      const own = world([]);
      const [part, ...parts] = own.parts;
      const [stop, ...stops] = part!.stops;
      return { ...own, parts: [{ ...part!, stops: [{ ...stop!, title }, ...stops] }, ...parts] };
    };
    for (const title of ["Stop one", ...titles]) {
      await open(titled(title), { panel: 380 });
      const line = { path: QUEUE, key: "RIGHT:10" };
      const looking = await call<number>("onScreen", line);
      const { share } = await now();
      expect(await call("moveMark")).toBe("Checking for moved code…");
      expect((await now()).top).toBe(0);
      await call("arrive", movesRead());
      expect(await call("moveMark")).toBeNull();
      expect(await call("onScreen", line)).toBe(looking);
      expect((await now()).share).toBe(share);
      await call("arrive", movesRead({ limited: true, skippedFiles: 2, skippedPaths: ["x.ts"] }));
      expect(await call("moveMark")).toBe("Some moved code may be missing");
      expect(await call("onScreen", line)).toBe(looking);
      expect((await now()).share).toBe(share);
      expect(await call("openMoveMark")).toContain("x.ts");
      expect(await call("onScreen", line)).toBe(looking);
      expect((await now()).share).toBe(share);
    }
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

  /** The first part as it is before it has words of its own: it is called what its stop is. */
  const untitled = (walk: Walkthrough): Walkthrough => {
    const [part, ...parts] = walk.parts;
    return { ...walk, parts: [{ ...part!, title: "Stop one", problem: "" }, ...parts] };
  };
  const titled = (walk: Walkthrough): Walkthrough => {
    const [part, ...parts] = walk.parts;
    return { ...walk, parts: [{ ...part!, title: LONG_WORDS, problem: LONG_WORDS }, ...parts] };
  };

  it.each([
    ["no picture", [], true],
    ["no picture, once all is written", [], false],
    ["a folded picture", [redrawn(10, "row")], true],
  ] as const)(
    "is still seen when the words of the part come late, under the title of the stop, with %s",
    async (_name, pictures, isWriting) => {
      const walk = world(pictures, isWriting ? { isWriting } : {});
      await open(untitled(walk), { width: 700 + SIDEBAR, height: 700 });
      expect((await now()).name).toBeNull();
      const titles = (): Promise<{ text: string; isSeen: boolean }[]> => call("titlesNow");
      expect((await titles()).at(-1)).toEqual({ text: "Stop one", isSeen: true });
      const [before, line] = [await now(), await call<Place>("first")];
      const drift = await driftOf(() => call("arrive", seeded(titled(walk))));
      expect(drift).toBeLessThanOrEqual(0.5);
      expect(await call("isRowSeen", line)).toBe(true);
      expect((await now()).share).toBe(before.share);
      const [late, last] = await titles();
      expect(late!.text).toContain(LONG_WORDS);
      expect(last).toEqual({ text: "Stop one", isSeen: true });
      expect(await call("isWordCut")).toBe(true);
      // All that there is to say has its room at the next step.
      await call("walkTo", "one", 1);
      expect((await now()).share).toBeGreaterThan(before.share);
      expect(await call("inSight")).toMatchObject({ title: "Stop one" });
    },
  );

  it("stays where it is when there is less room for what is said of its file, or more", async () => {
    const say = { sentence: { say: `${LONG_WORDS}. ${LONG_WORDS}`, at: at(QUEUE, 10) } };
    const files = [
      walkFile(QUEUE, linesFor("one"), [], say),
      walkFile(NOTICE, linesFor("one"), [], say),
    ];
    await open(withFirst(world([pictureOf("path")]), files), { panel: 380, height: 640 });
    if ((await now()).name === null) await call("pressButton", "Show picture");
    await call("pressButton", "Hide picture");
    for (const line of [
      { path: QUEUE, key: "RIGHT:345" },
      { path: NOTICE, key: "RIGHT:345" },
    ]) {
      await call("scrollAsReader", line);
      await call("scrollTo", line, 330);
      const before = await seenAt(line);
      const hidden: number[] = [];
      for (const name of ["Show picture", "Hide picture", "Show picture", "Hide picture"]) {
        await call("pressButton", name);
        expect(Math.abs((await seenAt(line, name)) - before), name).toBeLessThanOrEqual(0.5);
        hidden.push((await call<WordsNow>("wordsOf", line.path)).hidden);
      }
      expect(hidden[0]).toBeGreaterThan(hidden[1]!);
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
    expect(await driftOf(() => resize(1360, 420).then(() => call("frames", 20)))).toBeLessThan(1);
    expect(await now()).toMatchObject({ name: null });
    expect(await driftOf(() => resize(1360, 900).then(() => call("frames", 20)))).toBeLessThan(1);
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
