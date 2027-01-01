// @vitest-environment node
// Pressing the pinned opening lines, with a real mouse and keyboard (pins.browserHarness.ts).
import { describe, expect, it } from "vitest";

import { decodeHtmlText } from "./markRanges.ts";
import { roomFileKey } from "./pinRoom.ts";
import type { Seen } from "./pins.browserEntry.tsx";
import {
  A,
  CODE_X,
  DEEP,
  call,
  evaluate,
  fileOf,
  mount,
  scrollTo,
  send,
  usePinsPage,
} from "./pins.browserHarness.ts";

usePinsPage();

const settled = (ms = 400): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const mouse = (type: string, x: number, y: number): Promise<unknown> =>
  send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 });
const press = async (line: string): Promise<void> => {
  const { x, y } = await call<{ x: number; y: number }>("pinPlace", line);
  await mouse("mouseMoved", x, y);
  await mouse("mousePressed", x, y);
  await mouse("mouseReleased", x, y);
};
const KEYS = { Enter: ["Enter", 13, "\r"], " ": ["Space", 32, " "], Tab: ["Tab", 9] } as const;
const key = async (name: keyof typeof KEYS): Promise<void> => {
  const [code, windowsVirtualKeyCode, text] = KEYS[name];
  const event = { key: name, code, windowsVirtualKeyCode };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text && { text }) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
};
const paneTop = (): Promise<number> => evaluate("purrPinsTest.pane().scrollTop");
const lineAt = (line: string) => call<{ top: number; painted: number }>("lineAt", line);
const isOn = (line: string): Promise<boolean> =>
  evaluate(`document.querySelector('tr[data-right-key="${line}"]')?.className.includes("focus")`);

/** `again` starts at 86 and has its `if` at 87, both left out. */
const HIDDEN = [
  [20, 60],
  [100, 119],
] as const;
const hiddenFile = fileOf(A, DEEP, HIDDEN, [30, 105]);
/** Line 87 as the store has it once it was asked for. */
const pieces = (more: { failed?: true }) => {
  const text = decodeHtmlText(hiddenFile.sides.RIGHT.lines[86]!);
  return {
    openerPieces: {
      [roomFileKey(hiddenFile.file)]: [{ side: "RIGHT", line: 87, text, ...more }],
    },
  };
};
const mountHidden = async (): Promise<void> => {
  await mount({ files: [hiddenFile], height: 300 });
  // The test before left the file somewhere else.
  await scrollTo(0);
};

describe("a pinned line that is pressed", () => {
  it.each(["unified", "split"] as const)(
    "is gone to in %s view, and Back returns",
    async (view) => {
      await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])], ui: { view } });
      await scrollTo(300);
      const read = await call<{ line: string; top: number }>("readLine");
      await press("RIGHT:3");
      await settled();
      expect(await isOn("RIGHT:3")).toBe(true);
      expect((await lineAt("RIGHT:3")).painted).toBeGreaterThanOrEqual(19);
      await call("back");
      await settled();
      expect(Math.abs((await lineAt(read.line)).top - read.top)).toBeLessThan(1);
      expect(await call("askedLines")).toEqual([]);
    },
  );

  it("is added above the line being read, which stays until the pane goes there", async () => {
    await mountHidden();
    // Into the second hunk, whose pins follow the scroll.
    const { top } = await lineAt("RIGHT:104");
    await scrollTo(top - 120);
    const read = await call<{ line: string; top: number }>("readLine");
    const before = await paneTop();
    const [frames] = await Promise.all([
      call<Seen[]>("framesDuring", {}, CODE_X, 60),
      press("RIGHT:87"),
    ]);
    const moved = frames.filter((seen) => {
      const own = seen.strips.find(({ kind, line }) => kind === "row" && line === read.line);
      const target = seen.strips.some(({ kind, line }) => kind === "row" && line === "RIGHT:87");
      return !target && Math.abs((own?.rowTop ?? -999) - read.top) >= 1;
    });
    expect(moved).toEqual([]);
    await settled();
    expect(await call("askedLines")).toEqual(["84-90"]);
    expect(await isOn("RIGHT:87")).toBe(true);
    expect((await lineAt("RIGHT:87")).painted).toBeGreaterThanOrEqual(19);
    await call("back");
    await settled();
    expect(Math.abs((await lineAt(read.line)).top - read.top)).toBeLessThan(1);
    // The piece is still there, above it.
    expect(await paneTop()).toBeGreaterThan(before + 100);
  });

  // Nothing else uses `flashLine` in this pane, so what moves it is what moves a commit tab.
  it("is gone to in a commit tab once its lines are there, and stays in view", async () => {
    await mountHidden();
    await scrollTo((await lineAt("RIGHT:104")).top - 120);
    await call("setUi", { flashLine: "RIGHT:87", ...pieces({}) });
    await settled(800);
    expect((await lineAt("RIGHT:87")).painted).toBeGreaterThanOrEqual(19);
    expect(Math.abs((await lineAt("RIGHT:87")).top - 150)).toBeLessThan(40);
  });

  it("says so in the rows that follow scrolling when it couldn't be shown", async () => {
    await mountHidden();
    await scrollTo((await lineAt("RIGHT:104")).top - 120);
    const said = (): Promise<string> =>
      evaluate(
        `document.querySelector('[data-pin-overlay] [data-pin-cell="code"][data-pin-line="87"]').textContent`,
      );
    expect(await said()).not.toContain("Couldn't show this line");
    await call("setUi", pieces({ failed: true }));
    expect(await said()).toContain("Couldn't show this line");
  });

  it("isn't gone to by selecting code up to it", async () => {
    await mountHidden();
    await scrollTo((await lineAt("RIGHT:104")).top - 120);
    const from = await call<{ x: number; y: number }>("placeOf", "RIGHT:106", "src/a.ts");
    const to = await call<{ x: number; y: number }>("pinPlace", "RIGHT:87");
    await mouse("mouseMoved", from.x, from.y);
    await mouse("mousePressed", from.x, from.y);
    await mouse("mouseMoved", from.x - 60, from.y - 20);
    await mouse("mouseMoved", to.x, to.y);
    await mouse("mouseReleased", to.x, to.y);
    await settled();
    expect(await evaluate("String(getSelection())")).not.toBe("");
    expect(await call("askedLines")).toEqual([]);
  });

  it.each(["Enter", " "] as const)(
    "is gone to by %j, which leaves the focus there",
    async (name) => {
      await mountHidden();
      for (let count = 0; count < 20 && (await call("focusedOn")) !== "RIGHT:6"; count++)
        await key("Tab");
      expect(await call("focusedOn")).toBe("RIGHT:6");
      const shown = await evaluate<string[]>(
        `[getComputedStyle(document.activeElement).outlineStyle, getComputedStyle(document.activeElement).cursor]`,
      );
      expect(shown).toEqual(["solid", "pointer"]);
      await key(name);
      await settled();
      expect(await call("askedLines")).toEqual(["3-9"]);
      expect(await isOn("RIGHT:6")).toBe(true);
      expect(await call("focusedOn")).toBe("the pane");
    },
  );

  it("loses the focus to the pane once scrolling has another line in its place", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    await call("focusPin", "RIGHT:6");
    await scrollTo(320);
    expect(await call("focusedOn")).toBe("RIGHT:6");
    // Past the end of the `while`.
    await scrollTo(600);
    expect(await call("focusedOn")).toBe("the pane");
    expect(await paneTop()).toBe(600);
  });
});
