// @vitest-environment node
// The pinned opening lines as the layout, the files and the reader's place change under them
// (pins.browserHarness.ts). A file of its own to run beside pins.browser.test.ts.
import { afterEach, describe, expect, it } from "vitest";

import type { PinBox, Seen, Strip, TestPage } from "./pins.browserEntry.tsx";
import {
  A,
  CODE_X,
  DEEP,
  MANY,
  WRAPPED,
  call,
  evaluate,
  expectRight,
  faultsOf,
  fileOf,
  mount,
  oneSided,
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

describe("the pinned rows", () => {
  afterEach(() => send("Emulation.clearDeviceMetricsOverride"));

  describe("line up with the rows below", () => {
    const LONG = DEEP.map((text, index) =>
      index === 19 ? `${text} // ${"long ".repeat(80)}` : text,
    );
    const matrix = (["unified", "split"] as const).flatMap((view) =>
      [false, true].flatMap((blame) => [false, true].map((wrap) => [view, blame, wrap] as const)),
    );
    const expectAligned = async (): Promise<void> => {
      const shown = await call<PinBox[]>("pins");
      expect(shown.length).toBeGreaterThan(3);
      for (const pin of shown) {
        const own = await call<{ number: number; code: number; cells: number[] }>(
          "ownRow",
          pin.line,
          A,
        );
        expect(Math.abs(pin.number - own.number), `number of ${pin.line}`).toBeLessThan(1);
        expect(Math.abs(pin.code - own.code), `code of ${pin.line}`).toBeLessThan(1);
        expect(pin.cells).toHaveLength(own.cells.length);
        for (const [index, left] of pin.cells.entries())
          expect(Math.abs(left - own.cells[index]!), `cell ${index}`).toBeLessThan(1);
        expect(pin.height).toBe(20);
      }
    };

    /** They go sideways with the rows below, all but the numbers. */
    const expectSideways = async (view: string, blame: boolean): Promise<void> => {
      const before = await call<PinBox[]>("pins");
      await evaluate(
        view === "split"
          ? `document.querySelectorAll("[data-split-scrollbar]").forEach((bar) => { bar.scrollLeft = 20; })`
          : `purrPinsTest.pane().scrollLeft = 20`,
      );
      await call("frames", 4);
      await expectAligned();
      const after = await call<PinBox[]>("pins");
      for (const [index, pin] of after.entries()) {
        expect(pin.code).toBeCloseTo(before[index]!.code - 20, 1);
        // Beside the blame, the numbers start further right than where they stay.
        if (!blame) expect(pin.number).toBeCloseTo(before[index]!.number, 1);
      }
    };

    it.each(matrix)("in %s view, blame open: %s, wrap: %s", async (view, blameGutterOpen, wrap) => {
      await mount({
        files: [fileOf(A, LONG, [[1, 119]], [20])],
        width: 1000,
        ui: { view, blameGutterOpen, wrap },
      });
      await scrollTo(300);
      await expectAligned();
      if (wrap) return;
      await expectSideways(view, blameGutterOpen);
      if (view === "split") return;
      // As far as the longest line goes.
      await evaluate("purrPinsTest.pane().scrollLeft = 1e6");
      await call("frames", 4);
      await expectAligned();
    });

    it("in a folder, and after the view, blame or wrapping change", async () => {
      await mount({
        files: [fileOf(A, LONG, [[1, 119]], [20]), fileOf("src/b.ts", DEEP, [[1, 20]], [2])],
        dir: "src",
        width: 1000,
      });
      for (const ui of [{}, { view: "split" }, { blameGutterOpen: true }, { wrap: false }]) {
        await call("setUi", ui);
        await scrollTo(300);
        await expectAligned();
      }
    });

    it.each(["unified", "split"])("in a folder scrolled sideways in %s view", async (view) => {
      await mount({
        files: [fileOf(A, LONG, [[1, 119]], [20]), fileOf("src/b.ts", DEEP, [[1, 20]], [2])],
        dir: "src",
        width: 1000,
        ui: { view: view === "split" ? "split" : "unified", wrap: false },
      });
      await scrollTo(300);
      await expectAligned();
      await expectSideways(view, false);
    });

    it.each([true, false])(
      "while the split divider is dragged, and after, wrap: %s",
      async (wrap) => {
        await mount({
          files: [fileOf(A, DEEP, [[1, 119]], [20])],
          width: 1000,
          ui: { view: "split", wrap },
        });
        await scrollTo(300);
        const before = await call<PinBox[]>("pins");
        const drag = (type: string, target: string, x: number): Promise<unknown> =>
          evaluate(
            `${target}.dispatchEvent(new PointerEvent("${type}", { bubbles: true, button: 0, pointerId: 1, clientX: ${x} }))`,
          );
        await drag("pointerdown", `document.querySelector('[role="separator"]')`, 500);
        await drag("pointermove", "document", 400);
        await call("frames", 3);
        await expectAligned();
        const during = await call<PinBox[]>("pins");
        expect(during[1]!.cells.at(-1)).toBeLessThan(before[1]!.cells.at(-1)! - 50);
        await drag("pointerup", "document", 400);
        await call("frames", 6);
        await expectAligned();
      },
    );
  });

  it("are the same on a page that isn't at its usual size", async () => {
    for (const deviceScaleFactor of [1.1, 1.25, 1.5]) {
      await send("Emulation.setDeviceMetricsOverride", {
        width: 1000,
        height: 700,
        deviceScaleFactor,
        mobile: false,
      });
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
        height: 500,
      });
      const places = await call<Record<string, number>>("rowPlaces");
      const seen = await sweep(0, 900);
      expect(faultsOf(seen, { lines: DEEP, places })).toEqual([]);
      expect(Math.max(...pinCounts(seen))).toBe(5);
      const [start] = await call<number[]>("hunkStarts");
      await scrollTo(start!);
      const pinned = await screenshot();
      await call("showRoom", true);
      // A letter's lowest edge can be between two px, and then depends on what is drawn first.
      expect(await call("difference", pinned, await screenshot())).toBeLessThan(8);
    }
  });

  it("are drawn without React, and written to only where they change", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const commits = await call("reactCommits");
    const rows = await evaluate<number>(
      `(globalThis.pinRows = [...document.querySelectorAll("[data-pin-overlay] tr")]).length`,
    );
    expect(rows).toBe(5);
    const same = await call<number[]>("writesDuring", [301, 302, 310, 330, 340, 350]);
    expect(same).toEqual([0, 0, 0, 0, 0, 0]);
    // Each px of a push is one row's.
    const [, ...pushed] = await call<number[]>("writesDuring", [560, 561, 562]);
    for (const count of pushed) expect(count).toBeLessThanOrEqual(2);
    await scrollTo(800);
    await scrollTo(300);
    expect(await call("reactCommits")).toBe(commits);
    expect(
      await evaluate(
        `[...document.querySelectorAll("[data-pin-overlay] tr")].every((tr, at) => tr === pinRows[at])`,
      ),
    ).toBe(true);
  });

  it("mark the bracket of the block the pointer is in", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])], ui: { showCurrentBlock: true } });
    await scrollTo(300);
    const move = async (line: number): Promise<void> => {
      const { x, y } = await call<{ x: number; y: number }>("placeOf", `RIGHT:${line}`, A);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    await move(25);
    expect(await call("markedPins")).toEqual(["{ while (busy(item)) {"]);
    await move(34);
    expect(await call("markedPins")).toEqual([]);
    await move(41);
    expect(await call("markedPins")).toEqual([]);
    // Its own opener is in view; once that is scrolled past, the pinned one has the mark.
    await scrollTo(0);
    await move(12);
    expect(await call("markedPins")).toEqual([]);
    await scrollTo(200);
    expect(await call("markedPins")).toEqual(["{ while (busy(item)) {"]);
  });

  it.each([0, 150])("say how far down a line is clear of them, wanted at %s", async (wanted) => {
    await mount({
      files: [
        fileOf(
          A,
          DEEP,
          [
            [10, 45],
            [50, 70],
            [88, 119],
          ],
          [12],
        ),
      ],
      threads: [20],
      height: 420,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const end = await call<number>("scrollEnd");
    for (const line of [10, 12, 20, 21, 31, 32, 37, 44, 50, 70, 88, 100]) {
      const key = `RIGHT:${line}`;
      await scrollTo(Math.max(0, places[`${A} ${key}`]! - 200));
      const top = await call<number>("clearTop", key, A, wanted);
      expect(top).toBeGreaterThanOrEqual(wanted);
      const at = places[`${A} ${key}`]! - top;
      if (at < 0 || at > end) continue;
      await scrollTo(at);
      const strips = await call<Strip[]>("strips", CODE_X, 400);
      const own = strips.find((strip) => strip.kind === "row" && strip.line === key);
      expect(own, `line ${line}, at ${top}`).toBeDefined();
      expect(Math.abs(own!.rowTop! - top), `line ${line}`).toBeLessThan(1);
      expect(own!.top, `line ${line}`).toBeLessThanOrEqual(Math.ceil(top));
      // A scroll position between two px is painted at one of them.
      expect(own!.height, `line ${line}`).toBeGreaterThanOrEqual(Number.isInteger(at) ? 20 : 19);
    }
  });

  it("say what is clear of both sides' where those differ", async () => {
    await mount({ files: [oneSided().file], width: 1100, ui: { view: "split" } });
    const places = await call<Record<string, number>>("rowPlaces");
    const tops = new Set<number>();
    // In the blocks that only the right has, after them, and where the left has one too.
    for (const line of [8, 20, 24, 26, 28, 40]) {
      const key = `RIGHT:${line}`;
      await scrollTo(Math.max(0, places[`${A} ${key}`]! - 200));
      const top = await call<number>("clearTop", key, A, 0);
      tops.add(top);
      await scrollTo(places[`${A} ${key}`]! - top);
      const pins = await call<PinBox[]>("pins");
      const bottom = Math.max(...pins.map((pin) => pin.top + 20));
      expect(top, `line ${line}`).toBeGreaterThanOrEqual(bottom - 1);
      expect(await call("lineAt", key), `line ${line}`).toMatchObject({ painted: 20 });
      const ends = ["LEFT", "RIGHT"].map(
        (side) => pins.filter((pin) => pin.line.startsWith(side)).length,
      );
      if (line === 20) expect(ends[0]).toBeLessThan(ends[1]!);
    }
    expect(tops.size).toBeGreaterThan(1);
  });

  it("say the same of a comment, wherever its line is", async () => {
    await mount({
      files: [fileOf(A, DEEP, [[10, 45]], [12])],
      threads: [20],
      height: 420,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const top = await call<number>("clearTopOfComment", "RIGHT:20", A, 0);
    await scrollTo(places[`${A} RIGHT:20`]! + 20 - top);
    const pins = await call<PinBox[]>("pins");
    expect(top).toBe(pins.at(-1)!.top + 20);
  });

  it("are right again when rows change under them", async () => {
    const lines = DEEP.with(3, `    if (item.ready && ${"more(item) && ".repeat(8)}true) {`);
    await mount({ files: [fileOf(A, lines, [[1, 119]], [60])], width: 1400 });
    await scrollTo(120);
    // Its composer opens below what is pinned, and the long line above is wrapped.
    await call("setUi", { composer: { path: A, side: "RIGHT", line: 24 } });
    await expectRight(lines);
    await call("resize", 520, 600);
    await expectRight(lines);
  });

  it("are right once rows take the place of a placeholder as high as they are", async () => {
    await mount({ files: [fileOf(A, MANY, [[1, MANY.length]], [3])], width: 700 });
    const end = await call<number>("scrollEnd");
    for (let at = 0; at <= end; at += 1000) await scrollTo(at);
    await scrollTo(0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const middle = Math.round(end / 2);
    await scrollTo(middle);
    expect(
      await evaluate("document.querySelectorAll('[data-place-placeholder]').length"),
    ).toBeGreaterThan(0);
    await call("frames", 20);
    const places = await call<Record<string, number>>("rowPlaces");
    const seen = await sweep(middle - 400, middle + 400, CODE_X, 3);
    expect(faultsOf(seen, { lines: MANY, places })).toEqual([]);
  });

  it("are right in every frame while the reader's place is kept", async () => {
    await mount({ files: [fileOf(A, MANY, [[1, MANY.length]], [3])], width: 700 });
    await scrollTo(9300);
    for (const ui of [{ view: "split" }, { view: "unified" }, { wrap: false }, { wrap: true }]) {
      const seen = await call<Seen[]>("framesDuring", ui, CODE_X + 60, 40);
      expect(faultsOf(seen, { lines: MANY, places: {} }), JSON.stringify(ui)).toEqual([]);
      expect(Math.max(...pinCounts(seen))).toBeGreaterThan(0);
    }
  });

  it("stay while other rows are fetched for the same file", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    const before = await pinLines();
    expect(before).toHaveLength(5);
    // Nothing answers it.
    const seen = await call<Seen[]>("framesDuring", { context: 25 }, CODE_X, 20);
    expect(pinCounts(seen)).toEqual(new Set([5]));
    expect(await pinLines()).toEqual(before);
  });

  it("go when the setting is turned off, with their room", async () => {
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
    });
    await scrollTo(250);
    expect(await pinLines()).toHaveLength(5);
    await call("setUi", { pinOpeningLines: false });
    expect(await pinLines()).toEqual([]);
    expect(await evaluate(`document.querySelectorAll("[data-pin-row]").length`)).toBe(0);
    await call("setUi", { pinOpeningLines: true });
    await scrollTo(250);
    expect(await pinLines()).toHaveLength(5);
  });
});

const wheel = (deltaY: number): Promise<unknown> =>
  send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 300, y: 150, deltaX: 0, deltaY });
const settled = (ms = 300): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the reader's place under the pinned rows", () => {
  interface Read {
    line: string;
    top: number;
    isUnderPin: boolean;
  }
  /** Changes of the layout, each of which leaves the next what it starts from. */
  const CHANGES: [what: string, change: () => Promise<unknown>][] = [
    ["more context", () => call("setUi", { context: 25 })],
    ["less context", () => call("setUi", { context: 3 })],
    ["wrapping off", () => call("setUi", { wrap: false })],
    ["wrapping on", () => call("setUi", { wrap: true })],
    ["whitespace hidden", () => call("setUi", { hideWhitespace: true })],
    ["whitespace shown", () => call("setUi", { hideWhitespace: false })],
    ["split view", () => call("setUi", { view: "split" })],
    ["a divider drag", () => dragDivider()],
    ["unified view", () => call("setUi", { view: "unified" })],
    ["the scope line off", () => call("setUi", { showCurrentBlock: false })],
    ["the pins off", () => call("setUi", { pinOpeningLines: false })],
    ["the pins on", () => call("setUi", { pinOpeningLines: true })],
  ];
  const dragDivider = async (): Promise<void> => {
    for (const [type, target, x] of [
      ["pointerdown", `document.querySelector('[role="separator"]')`, 450],
      ["pointermove", "document", 380],
      ["pointerup", "document", 380],
    ] as const)
      await evaluate(
        `${target}.dispatchEvent(new PointerEvent("${type}", { bubbles: true, button: 0, pointerId: 1, clientX: ${x} }))`,
      );
    await call("frames", 6);
  };
  const page = (height: number): TestPage => {
    const made = fileOf(
      A,
      WRAPPED,
      [
        [8, 45],
        [50, 70],
        [88, 119],
      ],
      [12, 60, 95],
    );
    return {
      files: [
        {
          ...made,
          wider: fileOf(
            A,
            WRAPPED,
            [
              [2, 72],
              [74, 119],
            ],
            [12, 60, 95],
          ).file,
          withoutWhitespace: fileOf(
            A,
            WRAPPED,
            [
              [8, 45],
              [88, 119],
            ],
            [12, 95],
          ).file,
        },
      ],
      height,
    };
  };

  /** The line is where it was, or right below what would cover it there. */
  const expectKept = async (read: Read, what: string): Promise<boolean> => {
    const now = await call<{ top: number; painted: number }>("lineAt", read.line);
    const said = `${read.line} after ${what}: ${read.top} to ${now.top}`;
    expect(now.painted, said).toBeGreaterThanOrEqual(19);
    if (Math.abs(now.top - read.top) < 1) return false;
    expect(now.top, said).toBeGreaterThan(read.top);
    expect(await call<Read>("readLine"), said).toMatchObject({ line: read.line, isUnderPin: true });
    read.top = now.top;
    return true;
  };

  it.each([800, 240])("is kept by every change of the layout in %s px", async (height) => {
    await mount(page(height));
    let moved = 0;
    for (const top of [330, 500]) {
      await scrollTo(top);
      let read = await call<Read>("readLine");
      for (const [what, change] of CHANGES) {
        await change();
        if (await expectKept(read, what)) moved++;
        if (what !== "the pins off") continue;
        // The reader goes on without them.
        await scrollTo((await evaluate<number>("purrPinsTest.pane().scrollTop")) + 10);
        read = (await call<Read>("readLine"))!;
      }
    }
    // The pins coming back are over the line that was read without them.
    expect(moved).toBeGreaterThan(0);
  });

  it("is kept by a pane that gets room for more of them, or for fewer", async () => {
    await mount(page(380));
    await scrollTo(420);
    const read = await call<Read>("readLine");
    let moved = 0;
    for (const height of [800, 380, 420, 390]) {
      await call("resize", 900, height);
      await settled();
      if (await expectKept(read, `a height of ${height}`)) moved++;
    }
    expect(moved).toBeGreaterThan(0);
  });

  it.each(["LEFT", "RIGHT"] as const)(
    "is a focused line on the %s with fewer of them than the other side",
    async (side) => {
      const { file } = oneSided(side === "LEFT" ? "RIGHT" : "LEFT");
      // The line right below it is long.
      for (const line of file.file.hunks[0]!.lines)
        if (line.text.includes("kept(8)")) line.text += ` // ${"long ".repeat(60)}`;
      for (const { lines } of Object.values(file.sides))
        for (const [at, text] of lines.entries())
          if (text.includes("kept(8)")) lines[at] = `${text} // ${"long ".repeat(60)}`;
      await mount({ files: [file], width: 1100, ui: { view: "split", wrap: false } });
      const focused = `${side}:9`;
      await call("setUi", { focusLine: focused, focusPath: A });
      const putAt = async (wanted: number): Promise<void> => {
        const { top } = await call<{ top: number }>("lineAt", focused);
        await scrollTo((await evaluate<number>("purrPinsTest.pane().scrollTop")) + top - wanted);
        expect(await call("lineAt", focused)).toEqual({ top: wanted, painted: 20 });
      };
      await putAt(58);
      expect(await pinLines()).toHaveLength(4);
      for (const ui of [{ wrap: true }, { wrap: false }, { pinOpeningLines: false }]) {
        await call("setUi", ui);
        expect(await call("lineAt", focused), JSON.stringify(ui)).toEqual({ top: 58, painted: 20 });
      }
      // Under where its own side's will be, which then end at 48.
      await putAt(38);
      await call("setUi", { pinOpeningLines: true });
      expect(await call("lineAt", focused)).toEqual({ top: 48, painted: 20 });
      // It was whole, so it is to be whole under the right's three in unified view.
      await putAt(75);
      await call("setUi", { view: "unified" });
      await settled();
      const shown = side === "LEFT" ? "RIGHT:11" : focused;
      expect(await call("lineAt", shown)).toEqual({
        top: side === "LEFT" ? 88 : 75,
        painted: 20,
      });
    },
  );

  it("stays half under them where it was", async () => {
    await mount(page(600));
    await scrollTo(330);
    const { line } = await call<Read>("readLine");
    await call("setUi", { focusLine: line, focusPath: A });
    await scrollTo(340);
    const before = await call("lineAt", line);
    expect(before).toEqual({ top: 118, painted: 10 });
    for (const ui of [{ context: 25 }, { view: "split" }]) {
      await call("setUi", ui);
      expect(await call("lineAt", line), JSON.stringify(ui)).toEqual(before);
    }
  });

  it("is kept when the pins it waits for come later than the change", async () => {
    await mount({
      ...page(600),
      late: true,
      ui: { pinOpeningLines: false, showCurrentBlock: false },
    });
    await scrollTo(330);
    const read = await call<Read>("readLine");
    await call("setUi", { pinOpeningLines: true });
    expect(await pinLines()).toEqual([]);
    await call("answerBlocks");
    for (const seen of await call<Seen[]>("framesDuring", {}, CODE_X, 30)) {
      const own = seen.strips.find((strip) => strip.kind === "row" && strip.line === read.line);
      expect(own?.height, `${pinCount(seen)} pins at ${seen.top}`).toBeGreaterThanOrEqual(19);
    }
    expect(await pinLines()).toHaveLength(5);
    expect(await expectKept(read, "the blocks came")).toBe(true);
    // Not once the reader has moved on.
    await mount({
      ...page(600),
      late: true,
      ui: { pinOpeningLines: false, showCurrentBlock: false },
    });
    await scrollTo(330);
    await call("setUi", { pinOpeningLines: true });
    await wheel(40);
    await settled();
    const top = await evaluate("purrPinsTest.pane().scrollTop");
    expect(top).toBe(370);
    await call("answerBlocks");
    await settled();
    expect(await pinLines()).toHaveLength(5);
    expect(await evaluate("purrPinsTest.pane().scrollTop")).toBe(top);
  });

  it.each([800, 240])("is clear of them after a jump, a find and Back in %s px", async (height) => {
    // In the short pane the file's own header takes room too.
    await mount({ ...page(height), threads: [25], ...(height < 400 ? { dir: "src" } : {}) });
    const expectLanded = async (line: number, what: string): Promise<void> => {
      const { top, painted } = await call<{ top: number; painted: number }>(
        "lineAt",
        `RIGHT:${line}`,
      );
      expect(painted, `${what} to ${line}, at ${top}`).toBeGreaterThanOrEqual(19);
    };
    // The long ones are more than half of a short pane.
    for (const line of [25, 11, 44, 95, 16, 32, 105, 21, 88]) {
      await call("jumpTo", line, A);
      await expectLanded(line, "a jump");
    }
    await call("find", "long long");
    for (let count = 0; count < 4; count++) {
      const line = await call<number>("foundLine");
      await expectLanded(line, "a match");
      await call("find");
    }
    await scrollTo(470);
    const read = await call<Read>("readLine");
    await call("jumpTo", 100, A);
    await call("back");
    await settled();
    expect(await expectKept(read, "Back")).toBe(false);
  });

  it("has no pins after a jump to where they came late, until the reader scrolls", async () => {
    const { files } = page(600);
    const other = fileOf("src/b.ts", DEEP, [[1, 20]], [2]);
    await mount({ files: [other, ...files], late: true });
    // As it opens the file.
    await call("jumpTo", 32, A);
    await call("answerBlocks");
    await settled(500);
    expect(await pinLines()).toEqual([]);
    await scrollTo(400);
    expect(await pinLines()).toEqual([]);
    await wheel(20);
    await settled();
    expect(await pinLines()).not.toEqual([]);
    // With room they can show at once.
    await mount({ files });
    await call("jumpTo", 32, A);
    expect(await pinLines()).not.toEqual([]);
  });

  /** After a jump into a file whose pins came late. */
  const jumpLate = async (
    to: () => Promise<unknown>,
    height: number,
    ui: TestPage["ui"] = {},
    threads: number[] = [],
  ): Promise<void> => {
    await mount({ ...page(height), late: true, ui, threads });
    await call("answerBlocks");
    await settled(500);
    await to();
    expect(await pinLines()).toEqual([]);
  };

  it("makes no room for pins that are held back", async () => {
    await jumpLate(() => call("find", "step(20)"), 800);
    let read = await call<Read>("readLine");
    await call("setUi", { wrap: false });
    await settled();
    expect(await expectKept(read, "wrapping off")).toBe(false);
    expect(await pinLines()).toEqual([]);
    await jumpLate(() => call("jumpTo", 32, A), 200);
    read = await call<Read>("readLine");
    await call("resize", 900, 800);
    await settled();
    expect(await expectKept(read, "a height of 800")).toBe(false);
    expect(await pinLines()).toEqual([]);
  });

  const click = async (): Promise<void> => {
    for (const type of ["mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        x: 300,
        y: 300,
        button: "left",
        clickCount: 1,
      });
  };
  it.each([
    ["wrapping", false, {}, () => call("setUi", { wrap: false })],
    // Other hunks, which get their room at once.
    ["whitespace", true, {}, () => call("setUi", { hideWhitespace: true })],
    ["a divider drag", false, { view: "split" }, () => dragDivider()],
  ] as const)("stays after a click and then %s, with room: %s", async (_, hasRoom, ui, change) => {
    await jumpLate(() => call("find", "step(20)"), 600, ui);
    await click();
    // The line that was pressed.
    const line = await evaluate<string>(
      `document.querySelector("tr:has([data-code-cell])[class*=focus]").dataset.rightKey`,
    );
    const before = await call("lineAt", line);
    expect(before).toMatchObject({ painted: 20 });
    await change();
    await settled(700);
    expect(await call("lineAt", line)).toEqual(before);
    expect((await pinLines()).length > 0).toBe(hasRoom);
    await wheel(20);
    await settled();
    expect(await pinLines()).not.toEqual([]);
  });

  it("has none after a click and then a comment above it that grows", async () => {
    await jumpLate(() => call("find", "step(20)"), 600, {}, [10]);
    await click();
    const read = await call<Read>("readLine");
    const top = await evaluate<number>("purrPinsTest.pane().scrollTop");
    await evaluate(
      `void (document.querySelector("tr.comment-row").firstElementChild.style.paddingBottom = "100px")`,
    );
    await settled();
    expect(await evaluate("purrPinsTest.pane().scrollTop")).toBeGreaterThan(top + 50);
    expect(await expectKept(read, "the comment grew")).toBe(false);
    expect(await pinLines()).toEqual([]);
  });

  it("has none after Back to where they were held back", async () => {
    await jumpLate(() => call("find", "step(20)"), 600);
    const read = await call<Read>("readLine");
    await call("jumpTo", 105, A);
    await call("back");
    await settled();
    expect(await expectKept(read, "Back")).toBe(false);
    expect(await pinLines()).toEqual([]);
    await wheel(20);
    await settled();
    expect(await pinLines()).not.toEqual([]);
  });

  it("is clear of the pins that the next jump brings back", async () => {
    const file = fileOf(
      A,
      WRAPPED,
      [
        [10, 45],
        [86, 119],
      ],
      [12, 95],
    );
    await mount({ files: [file], late: true, width: 400, height: 240 });
    await call("answerBlocks");
    await settled(500);
    await call("jumpTo", 30, A);
    expect(await pinLines()).toEqual([]);
    // All openers are in this hunk, so its pins aren't late.
    await call("find", "more(17)");
    expect(await call("foundLine")).toBe(105);
    expect(await pinLines()).toHaveLength(2);
    expect(await call("lineAt", "RIGHT:105")).toMatchObject({ painted: 20 });
  });

  it("has the pins it had after a jump and Back", async () => {
    await mount({ ...page(600), late: true });
    await scrollTo(330);
    await call("answerBlocks");
    await settled(500);
    const before = await pinLines();
    expect(before.length).toBeGreaterThan(1);
    const top = await evaluate("purrPinsTest.pane().scrollTop");
    await call("jumpTo", 30, A);
    expect(await pinLines()).toEqual([]);
    await call("back");
    await settled();
    expect(await evaluate("purrPinsTest.pane().scrollTop")).toBe(top);
    expect(await pinLines()).toEqual(before);
  });

  it("is clear of them where its line is centred, as the pane is too short for its old place", async () => {
    await mount({ ...page(800), width: 400 });
    await scrollTo((await call<{ top: number }>("lineAt", "RIGHT:21")).top - 500);
    await call("setUi", { focusLine: "RIGHT:21", focusPath: A });
    await call("resize", 400, 240);
    await settled();
    expect(await pinLines()).toHaveLength(2);
    expect(await call("lineAt", "RIGHT:21")).toMatchObject({ painted: 20 });
  });

  it.each(["first", "last"])("has a match on the %s line of a long row in view", async (at) => {
    const long = `// ${"long ".repeat(50)}`;
    const text = at === "first" ? `/* needle */ step(13); ${long}` : `step(13); ${long} needle`;
    const lines = DEEP.with(19, `          ${text}`);
    await mount({ files: [fileOf(A, lines, [[8, 45]], [12])], width: 320, height: 240 });
    await call("find", "needle");
    const match = await evaluate<{ top: number; bottom: number; row: number }>(`(() => {
      const from = purrPinsTest.pane().getBoundingClientRect().top;
      const mark = document.querySelector('[data-find="current"]');
      const { top, bottom } = mark.getBoundingClientRect();
      return { top: top - from, bottom: bottom - from, row: mark.closest("tr").getBoundingClientRect().height };
    })()`);
    expect(match.row).toBeGreaterThan(160);
    const pins = await call<PinBox[]>("pins");
    expect(pins).toHaveLength(2);
    expect(match.top).toBeGreaterThanOrEqual(pins.at(-1)!.top + 20 - 1);
    expect(match.bottom).toBeLessThanOrEqual(240);
  });
});
