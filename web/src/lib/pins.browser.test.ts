// @vitest-environment node
// What is painted of the pinned opening lines while the pane scrolls (pins.browserHarness.ts).
import { describe, expect, it } from "vitest";

// The block extractor's own answers (test/blocksExtract.test.ts pins them).
import real from "../../../test/fixtures/realBlocks.json";
import { decodeHtmlText } from "./markRanges.ts";
import type { PinBox, Seen, Strip, TestFile } from "./pins.browserEntry.tsx";
import {
  A,
  CODE_X,
  DEEP,
  call,
  evaluate,
  faultsOf,
  fileOf,
  mount,
  oneSided,
  neverRead,
  pinCount,
  pinCounts,
  pinLines,
  screenshot,
  scrollTo,
  send,
  sweep,
  usePinsPage,
} from "./pins.browserHarness.ts";

usePinsPage();

/** Five levels deep, then none, then two. */
const deep = (): TestFile =>
  fileOf(
    A,
    DEEP,
    [
      [10, 45],
      [50, 70],
      [90, 119],
    ],
    [12, 60, 95],
  );

describe.each(["light", "dark"] as const)("the pinned rows in %s", (theme) => {
  it.each(["unified", "split"] as const)("take over from the room in %s view", async (view) => {
    await mount({ files: [deep()], theme, ui: { view }, width: 1100 });
    const [first, , last] = await call<number[]>("hunkStarts");
    for (const [start, count] of [
      [first!, 5],
      [last!, 2],
    ] as const) {
      await scrollTo(start);
      expect(await pinLines()).toHaveLength(view === "split" ? 2 * count : count);
      const pinned = await screenshot();
      await call("showRoom", true);
      const room = await screenshot();
      await call("showRoom", false);
      expect(pinned === room).toBe(true);
      const lines = await pinLines();
      const innermost = lines.slice(view === "split" ? -2 : -1);
      expect(await call("lastPins")).toEqual(innermost);
      expect((await call<string[]>("lastPins", true)).join()).toContain(innermost.join());
      // And nothing before it: the room is then in its own place.
      await scrollTo(start - 1);
      expect(await pinLines()).toEqual([]);
    }
  });

  it.each(["unified", "split"] as const)(
    "take over from the lines themselves in %s view, a pixel after their slots",
    async (view) => {
      // A new file that starts with five openers.
      const lines = DEEP.slice(1);
      await mount({
        files: [fileOf(A, lines, [[1, 118]], [60])],
        theme,
        ui: { view },
        width: 1100,
      });
      // Right at their slots, as they are at the top of a pane with nothing above the hunk.
      const [start] = await call<number[]>("hunkStarts");
      await scrollTo(start!);
      expect(await pinLines()).toEqual([]);
      // Buttons don't come while the pane scrolls.
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (const line of ["RIGHT:1", "RIGHT:2", "RIGHT:3"]) {
        const { x, y } = await call<{ x: number; y: number }>("placeOf", line, A);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await expect.poll(() => call("outOfReach", line, A), { message: line }).toEqual([]);
      }
      const own = new Map<string, { top: number; number: number; code: number }>();
      for (const side of view === "split" ? ["LEFT", "RIGHT"] : ["RIGHT"])
        for (let line = 1; line <= 5; line++) {
          const key = `${side}:${line}`;
          const { number, code } = await call<PinBox>("ownRow", key, A);
          own.set(key, { top: (await call<{ top: number }>("lineAt", key)).top, number, code });
        }
      await scrollTo(start! + 1);
      const pinned = await call<PinBox[]>("pins");
      expect(pinned.map(({ line }) => line).toSorted()).toEqual([...own.keys()].toSorted());
      // Their text is where it was.
      for (const { line, top, number, code } of pinned) {
        const was = own.get(line)!;
        expect(top).toBe(was.top);
        expect(number).toBeCloseTo(was.number, 1);
        expect(code).toBeCloseTo(was.code, 1);
      }
    },
  );

  it.each([
    ["unified", false],
    ["unified", true],
    ["split", false],
    ["split", true],
  ] as const)("let nothing through in %s view, blame open: %s", async (view, blameGutterOpen) => {
    await mount({ files: [deep()], theme, ui: { view, blameGutterOpen }, width: 1100 });
    const [start] = await call<number[]>("hunkStarts");
    // The fourth is pushed up here.
    await scrollTo(start! + 100 + 19 * 20 + 10);
    const shown = await call<PinBox[]>("pins");
    expect(shown.length).toBeGreaterThan(2);
    const clip = {
      x: 0,
      y: Math.min(...shown.map(({ top }) => top)),
      width: 1080,
      height: 20 * new Set(shown.map(({ slot }) => slot)).size - 20,
      scale: 1,
    };
    const shot = async (): Promise<string> =>
      (await send<{ data: string }>("Page.captureScreenshot", { clip })).data;
    expect(await call("lastPins")).toHaveLength(view === "split" ? 2 : 1);
    const before = await shot();
    await call("paintUnder", true);
    const after = await shot();
    const loud = await screenshot();
    await call("paintUnder", false);
    expect(after === before).toBe(true);
    expect(loud === (await screenshot())).toBe(false);
  });
});

describe("the pinned rows", () => {
  it("paint each opener once at every px of scrolling, down and up", async () => {
    await mount({ files: [deep()] });
    const places = await call<Record<string, number>>("rowPlaces");
    const end = await call<number>("scrollEnd");
    const down = await sweep(0, end);
    expect(faultsOf(down, { lines: DEEP, places })).toEqual([]);
    expect([...pinCounts(down)].toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(await neverRead()).toEqual([]);
    const up = await sweep(end, 0);
    expect(up.toReversed()).toEqual(down);
  });

  it("leave the headers and the last lines alone in a folder of short files", async () => {
    const files = [
      fileOf(
        "src/a.ts",
        DEEP,
        [
          [10, 12],
          [28, 33],
          [40, 42],
        ],
        [11],
      ),
      fileOf("src/b.ts", DEEP, [[50, 52]], [51]),
      fileOf(
        "src/c.ts",
        DEEP,
        [
          [8, 30],
          [90, 119],
        ],
        [9],
      ),
      fileOf("src/d.ts", DEEP, [[95, 99]], [96]),
    ];
    await mount({ files, dir: "src", height: 420 });
    // Every file has been near the pane once, so has the height it keeps.
    await sweep(0, await call<number>("scrollEnd"), CODE_X, 50);
    await scrollTo(0);
    const end = await call<number>("scrollEnd");
    const seen: Seen[] = [];
    for (let from = 0; from <= end; from += 400) {
      await scrollTo(from);
      const places = await call<Record<string, number>>("rowPlaces");
      const part = await sweep(from, Math.min(end, from + 399));
      expect(faultsOf(part, { lines: DEEP, places })).toEqual([]);
      seen.push(...part);
    }
    expect(Math.max(...pinCounts(seen))).toBe(5);
    expect(await neverRead()).toEqual([]);
  });

  it("stay under the next file when the browser scrolls ahead of them", async () => {
    await mount({
      files: [
        fileOf("src/a.ts", DEEP, [[8, 30]], [9]),
        fileOf("src/b.ts", DEEP, [[50, 80]], [51]),
        fileOf("src/c.ts", DEEP, [[90, 119]], [95]),
      ],
      dir: "src",
      height: 420,
    });
    const marked = (): Promise<string[]> =>
      evaluate(
        `[...document.querySelectorAll("[data-pins-in]")].map((file) => file.dataset.sectionPath)`,
      );
    const startOf = (path: string): Promise<number> =>
      evaluate(
        `document.querySelector('[data-section-path="${path}"]').getBoundingClientRect().top - purrPinsTest.pane().getBoundingClientRect().top + purrPinsTest.pane().scrollTop`,
      );
    const next = await startOf("src/b.ts");
    await scrollTo(next - 170);
    expect(await pinLines()).toHaveLength(5);
    expect(await marked()).toEqual(["src/a.ts"]);
    // Its header is then where the last of them are.
    expect(await call("coveredAhead", next - 90, CODE_X)).toEqual([]);
    await scrollTo((await startOf("src/c.ts")) + 100);
    expect(await pinLines()).toHaveLength(2);
    expect(await marked()).toEqual(["src/c.ts"]);
    await call("setUi", { pinOpeningLines: false });
    expect(await marked()).toEqual([]);
  });

  it("keep to their own side in split view", async () => {
    const { file, old, now } = oneSided();
    await mount({ files: [file], width: 1100, ui: { view: "split" } });
    const right = await call<Record<string, number>>("rowPlaces");
    const left = Object.fromEntries(
      await evaluate<[string, number][]>(
        `[...document.querySelectorAll("tr[data-left-key]")].map((row) => ["${A} " + row.dataset.leftKey, row.getBoundingClientRect().top + purrPinsTest.pane().scrollTop])`,
      ),
    );
    const end = await call<number>("scrollEnd");
    const seen = await sweep(0, end, [200, 750]);
    const [onLeft, onRight] = [200, 750].map((x) => seen.filter((each) => each.x === x));
    expect(faultsOf(onLeft!, { lines: old, places: left })).toEqual([]);
    expect(faultsOf(onRight!, { lines: now, places: right })).toEqual([]);
    expect(Math.max(...pinCounts(onLeft!))).toBeLessThan(Math.max(...pinCounts(onRight!)));
    // Each side ends where its own last one does.
    await scrollTo(200);
    const shown = await pinLines();
    const lastOf = (side: string) => shown.findLast((line) => line.startsWith(side))!;
    expect(shown.filter((line) => line.startsWith("LEFT"))).toHaveLength(1);
    expect(await call("lastPins")).toEqual([lastOf("LEFT"), lastOf("RIGHT")]);
  });

  it("cover no more than was scrolled away of a side with less room than rows", async () => {
    const { file, old } = oneSided("LEFT");
    const [hunk] = file.file.hunks;
    // It starts inside three blocks on the left, and one on the right.
    const lines = hunk!.lines.slice(10);
    const { oldNumber, newNumber } = lines[0]!;
    file.file.hunks = [{ ...hunk!, oldStart: oldNumber!, newStart: newNumber!, lines }];
    await mount({ files: [file], width: 1100, ui: { view: "split" }, failed: "LEFT" });
    const rooms = (): Promise<number> =>
      evaluate("document.querySelectorAll('tr[data-pin-room]').length");
    expect(await rooms()).toBe(1);
    await call("answerBlocks");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await rooms()).toBe(1);
    // Only the room was scrolled away.
    await scrollTo(40);
    expect(await call("readLine", "LEFT")).toMatchObject({ line: `LEFT:${oldNumber}` });
    const places = Object.fromEntries(
      await evaluate<[string, number][]>(
        `[...document.querySelectorAll("tr[data-left-key]")].map((row) => ["${A} " + row.dataset.leftKey, row.getBoundingClientRect().top + purrPinsTest.pane().scrollTop])`,
      ),
    );
    const seen = await sweep(0, 300, 200);
    expect(faultsOf(seen, { lines: old, places, late: true })).toEqual([]);
    expect(Math.max(...pinCounts(seen))).toBe(3);
    for (const each of seen) expect(pinCount(each)).toBeLessThanOrEqual(each.top / 20);
  });

  describe("of blocks that come late", () => {
    it("stay away from a file that fits in the pane", async () => {
      await mount({ files: [fileOf(A, DEEP, [[20, 24]], [22])], late: true });
      const places = await call("rowPlaces");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await pinLines()).toEqual([]);
      expect(await call("rowPlaces")).toEqual(places);
    });

    it("leave every line readable, and move none", async () => {
      await mount({
        files: [
          fileOf(
            A,
            DEEP,
            [
              [8, 30],
              [90, 119],
            ],
            [22],
          ),
        ],
        late: true,
      });
      await scrollTo(60);
      const places = await call<Record<string, number>>("rowPlaces");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await evaluate("purrPinsTest.pane().scrollTop")).toBe(60);
      expect(await pinLines()).not.toEqual([]);
      const after = await call<Record<string, number>>("rowPlaces");
      const mine = Object.keys(places).filter((line) => Number(line.split(":")[1]) < 40);
      for (const line of mine) expect(after[line]).toBe(places[line]);
      const seen = await sweep(0, await call<number>("scrollEnd"));
      expect(faultsOf(seen, { lines: DEEP, places: after, late: true })).toEqual([]);
      expect(await neverRead()).toEqual([]);
      // As many as were scrolled past.
      for (const each of seen.slice(0, 80))
        expect(pinCount(each)).toBeLessThanOrEqual(each.top / 20);
    });

    it("leave a selection and a comment being written alone", async () => {
      await mount({
        files: [
          fileOf(
            A,
            DEEP,
            [
              [8, 30],
              [50, 119],
            ],
            [22],
          ),
        ],
        late: true,
        ui: { composer: { path: A, side: "RIGHT", line: 24 } },
      });
      await scrollTo(200);
      await evaluate(`(() => {
        const field = document.querySelector("textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(field, "not sent yet");
        field.dispatchEvent(new Event("input", { bubbles: true }));
        const row = (line) => document.querySelector('tr[data-right-key="RIGHT:' + line + '"] [data-code-cell]');
        getSelection().setBaseAndExtent(row(20), 0, row(21), 1);
      })()`);
      const state = (): Promise<unknown> =>
        evaluate(
          `({ top: purrPinsTest.pane().scrollTop, selected: String(getSelection()), draft: document.querySelector("textarea").value })`,
        );
      const before = await state();
      expect(before).toMatchObject({ top: 200, draft: "not sent yet" });
      expect(JSON.stringify(before)).toContain("step(13)");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await pinLines()).not.toEqual([]);
      expect(await state()).toEqual(before);
    });
  });

  it("come and go where a wrapped opener and a comment really are", async () => {
    const lines = DEEP.with(3, `    if (item.ready && ${"more(item) && ".repeat(8)}true) {`);
    await mount({
      files: [fileOf(A, lines, [[1, 119]], [60])],
      width: 520,
      threads: [4, 12],
    });
    const places = await call<Record<string, number>>("rowPlaces");
    expect(places[`${A} RIGHT:5`]! - places[`${A} RIGHT:4`]!).toBeGreaterThan(100);
    const seen = await sweep(0, 1400);
    expect(faultsOf(seen, { lines, places })).toEqual([]);
    expect(Math.max(...pinCounts(seen))).toBe(5);
  });

  it("are two at most in a short pane, and five once it is taller", async () => {
    await mount({
      files: [
        fileOf(
          A,
          DEEP,
          [
            [10, 45],
            [90, 119],
          ],
          [12],
        ),
      ],
      height: 330,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const seen = await sweep(0, await call<number>("scrollEnd"));
    expect(Math.max(...pinCounts(seen))).toBe(2);
    expect(faultsOf(seen, { lines: DEEP, places, most: 1 })).toEqual([]);
    await scrollTo(200);
    await call("resize", 900, 700);
    expect(await pinLines()).toHaveLength(5);
  });

  it("are for the hunk whose header is stuck, past rendered files too", async () => {
    const markdown = ["# Title", "", ...Array.from({ length: 60 }, (_, i) => `Line ${i} of text.`)];
    const mermaid = ["graph TD", ...Array.from({ length: 40 }, (_, i) => `  n${i} --> n${i + 1}`)];
    const files = [
      fileOf(
        "src/a.ts",
        DEEP,
        [
          [8, 30],
          [90, 119],
        ],
        [12],
      ),
      fileOf(
        "src/b.md",
        markdown,
        [
          [1, 30],
          [40, 60],
        ],
        [5],
      ),
      fileOf(
        "src/c.mmd",
        mermaid,
        [
          [1, 15],
          [25, 40],
        ],
        [5],
      ),
      fileOf(
        "src/d.ts",
        DEEP,
        [
          [8, 45],
          [90, 119],
        ],
        [12],
      ),
    ];
    await mount({
      files,
      dir: "src",
      ui: {
        markdownDiffMode: "raw",
        mermaidDiffMode: "rendered",
        // The diagram's source is under it while it has a selected line.
        lineSelection: { path: "src/c.mmd", side: "RIGHT", anchor: 3, head: 3 },
      },
    });
    await sweep(0, await call<number>("scrollEnd"), CODE_X, 50);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const end = await call<number>("scrollEnd");
    const down = Array.from({ length: Math.ceil(end / 600) + 1 }, (_, i) => Math.min(end, i * 600));
    const { stuck, wrong } = await call<{ stuck: Record<string, number>; wrong: unknown[] }>(
      "compareGeometry",
      [...down, ...down.toReversed()],
      7,
    );
    expect(wrong).toEqual([]);
    for (const { file } of files) expect(stuck[file.displayPath!]).toBeGreaterThan(200);
  });
});

/* ------------------------------------------------------------ real code */

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON has no literal types
const SOURCES = real as unknown as Record<keyof typeof real, TestFile["sides"]["RIGHT"]>;

/** The openers as they read in a row: over several lines they are joined, without comments. */
const OPENERS = {
  reactionMenu: {
    1: "export const Reactions = ({ subjectId, reactions, }: { subjectId: string; reactions: ReactionGroup[]; }): ReactNode => {",
    14: "{visible.map((group) => (",
    30: "{REACTION_CONTENTS.map((content) => (",
    35: "onClick={() => {",
  },
  nestedProviders: {
    1: "const UnifiedRows = memo(function UnifiedRows({ file, targetAnchor, placeholder, noteGroups, oneSided, moveLane, narrow, }: { file: DiffFile; targetAnchor?: string | null; placeholder: boolean; noteGroups: Map<string, NotePayload[]>; oneSided?: OneSided | null; moveLane: boolean; narrow?: boolean; }): ReactNode {",
    51: "const chunks = useMemo(() => {",
    52: "const built = buildChunks(linesByHunk, (line) => ({",
    56: "for (const chunk of built) {",
    57: "if (chunk.rows[0] === file.hunks[chunk.hunkIndex]?.lines[0]) {",
    141: "{chunks.map((chunk) => (",
    162: "render={() => (",
    167: "{chunk.rows.map((line, lineIndex) =>",
  },
} satisfies Record<keyof typeof real, Record<number, string>>;

/**
 * A line, what it says, and the lines that open what it is in. Elements, `&&` and what is passed to
 * a call open nothing here, nor does a callback that ends on its line.
 */
const PLACES = {
  reactionMenu: [
    [15, "<ReactionChip", [1, 14]],
    [25, "{pickerOpen ? REACTION_CLOSE_ICON", [1]],
    [37, "void toggleReaction(", [1, 30, 35]],
  ],
  nestedProviders: [
    [53, "left: line.oldNumber", [1, 51, 52]],
    [58, "chunk.head = ", [1, 51, 56, 57]],
    [170, "chunk.hunkIndex,", [1, 141, 162, 167]],
  ],
} as const;

const textsOf = (name: keyof typeof real, lines: readonly number[]): string[] => {
  const openers: Record<number, string> = OPENERS[name];
  return lines.map((line) => `${line} ${openers[line]}`);
};

const fileAt = (
  name: keyof typeof real,
  ranges?: readonly (readonly [from: number, to: number])[],
): TestFile => {
  const side = SOURCES[name];
  const lines = side.lines.map(decodeHtmlText);
  return fileOf(`src/${name}.tsx`, lines, ranges ?? [[1, lines.length]], [], side);
};

/** The number and text of each pinned row that `rows` selects, by the hunk or overlay it is in. */
const textsIn = (rows: string): Promise<string[][]> =>
  evaluate(`Object.values(Object.groupBy(
    [...document.querySelectorAll('${rows}')].filter((row) => row.getClientRects().length > 0),
    (row) => [...document.querySelectorAll("tbody")].indexOf(row.closest("tbody")),
  )).map((rows) => rows.map((row) =>
    row.querySelector("[data-pin-line]").dataset.pinLine + " " +
    row.querySelector("[data-pin-code]").textContent.trim()))`);

describe.each(["reactionMenu", "nestedProviders"] as const)("the pinned rows over %s", (name) => {
  const path = `src/${name}.tsx`;
  // So that the last lines before it can be scrolled to the top too.
  const after = fileOf("src/z.ts", DEEP, [[1, 119]], [60]);

  it("are the openers around the line under them", async () => {
    await mount({ files: [fileAt(name), after], dir: "src", width: 1100 });
    for (const [line, text, openers] of PLACES[name]) {
      await call("jumpTo", line, path);
      const [first] = await call<PinBox[]>("pins");
      const { top } = await call<{ top: number }>("lineAt", `RIGHT:${line}`, path);
      const at = await evaluate<number>("purrPinsTest.pane().scrollTop");
      // Right under as many rows as it is to have, and 1 px for the last of them to be past its slot.
      await scrollTo(at + top - first!.top - 20 * openers.length + 1);

      expect(
        decodeHtmlText(SOURCES[name].lines[line - 1]!)
          .trim()
          .startsWith(text),
      ).toBe(true);
      const strips = await call<Strip[]>("strips", CODE_X);
      const painted = strips.filter(({ kind }) => kind === "pin");
      const under = strips[strips.indexOf(painted.at(-1)!) + 1];
      expect(under).toMatchObject({ kind: "row", line: `RIGHT:${line}` });
      expect(painted.map((strip) => [strip.line, strip.height])).toEqual(
        openers.map((opener) => [`RIGHT:${opener}`, 20]),
      );
      expect(await textsIn("[data-pin-overlay] tr")).toEqual([textsOf(name, openers)]);
    }
  });

  it("are the same over a hunk that starts at the line", async () => {
    const ranges = PLACES[name].map(([line]) => [line, line + 1] as const);
    await mount({ files: [fileAt(name, ranges), after], dir: "src", width: 1100 });
    const expected = PLACES[name].map(([, , openers]) => textsOf(name, openers));
    expect(await textsIn("tr[data-pin-room]")).toEqual(expected);
    const [start] = await call<number[]>("hunkStarts");
    await scrollTo(start!);
    expect(await pinLines()).toEqual(PLACES[name][0][2].map((opener) => `RIGHT:${opener}`));
  });
});
