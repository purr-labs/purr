// What the pinned rows do with the page's own elements, over made-up rectangles (jsdom has no
// layout). Where they are painted is pins.browser.test.ts's.
import { act, cleanup, render } from "@testing-library/react";
import { createRef, Profiler, useLayoutEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { blockTable } from "../lib/blockTable.ts";
import { hunkPins } from "../lib/hunkPins.ts";
import { pinContents, type PinnedHunk } from "../lib/pinRoom.ts";
import { NESTED, nestedHunk } from "../test/nestedDiff.ts";
import { PinnedOverlay, type PinnedRows } from "./PinnedOverlay.tsx";

const HEAD = 28;
const hunk = nestedHunk(1, NESTED.RIGHT.lines.length);
const ROWS = hunk.lines.length;
const tables = { left: null, right: blockTable(NESTED.RIGHT.blocks) };
const lines = { left: NESTED.LEFT.lines, right: NESTED.RIGHT.lines };
const pinned: PinnedHunk = {
  hunkCount: 1,
  left: null,
  right: hunkPins(hunk, tables, null),
  content: pinContents([hunk], tables, lines, []),
  room: 0,
  columns: { view: "unified", blame: false, moveLane: false },
};

let rowHeight: number;
let pins: PinnedHunk | null;
let commits: number;
let measure: MockInstance<Element["getBoundingClientRect"]>;
let rerender: ReturnType<typeof render>["rerender"];
const handle = createRef<PinnedRows>();

/** What a parent hears of the pinned rows in the commit that brings them. */
let bottomAtCommit: number | undefined;

const Page = ({ capacity = 5 }: { capacity?: number }): ReactNode => {
  useLayoutEffect(() => {
    bottomAtCommit = handle.current?.bottom();
  }, [capacity]);
  return (
    <Profiler id="page" onRender={() => void commits++}>
      <div data-testid="pane" data-diff-root="">
        <PinnedOverlay ref={handle} capacity={capacity} hasPins={hasPins} pinsOf={pinsOf} />
        <div data-testid="wrap">
          <table data-path="src/a.ts" className="diff-table">
            <colgroup>
              <col style={{ width: 50 }} />
            </colgroup>
            <tbody data-chunk-hunk={0} data-chunk-from={0} data-chunk-rows={ROWS}>
              <tr data-hunk-head="" style={{ top: 0 }} />
              {hunk.lines.map((_, row) => (
                <tr key={row} data-row={row}>
                  <td data-code-cell="" />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </Profiler>
  );
};
const pinsOf = (): PinnedHunk | null => pins;
const hasPins = (): boolean => pins !== null;

const pane = (): HTMLElement => document.querySelector('[data-testid="pane"]')!;
const overlay = (): HTMLElement => document.querySelector("[data-pin-overlay]")!;
const rows = (): HTMLTableRowElement[] => [...overlay().querySelectorAll("tr")];
const shown = (): (string | null)[] =>
  rows()
    .filter((row) => !row.hidden)
    .map((row) => row.querySelector("[data-pin-line]")!.getAttribute("data-pin-line"));
const frame = (): Promise<void> => act(async () => void (await new Promise(requestAnimationFrame)));
const scrollTo = (top: number): void => {
  pane().scrollTop = top;
  pane().dispatchEvent(new Event("scroll"));
};
/** A row whose line is this deep in blocks that opened above it. */
const deepRow = (depth: number): number =>
  hunk.lines.findIndex(
    (_, row) =>
      pinned.right!.pathAtRow(row).filter(({ openRow }) => openRow !== row).length >= depth,
  );

beforeEach(async () => {
  rowHeight = 20;
  pins = pinned;
  commits = 0;
  measure = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    const at = pane().scrollTop;
    const all = HEAD + ROWS * rowHeight;
    const row = this.getAttribute("data-row");
    if (row !== null) return new DOMRect(0, HEAD + Number(row) * rowHeight - at, 800, rowHeight);
    if (this.hasAttribute("data-hunk-head")) return new DOMRect(0, 0, 800, HEAD);
    return this === pane() ? new DOMRect(0, 0, 800, 600) : new DOMRect(0, -at, 800, all);
  });
  ({ rerender } = render(<Page />));
  await frame();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the pinned rows", () => {
  it("follow scrolling in the same elements, without React", () => {
    scrollTo(deepRow(3) * 20);
    const before = { commits, rows: rows() };
    expect(before.rows).toHaveLength(5);
    const seen = new Set<string>();
    for (let top = 0; top < ROWS * 20; top += 7) {
      scrollTo(top);
      seen.add(shown().join());
    }
    expect(seen.size).toBeGreaterThan(5);
    expect(commits).toBe(before.commits);
    scrollTo(deepRow(3) * 20);
    expect(rows().every((row, slot) => row === before.rows[slot])).toBe(true);
  });

  it("are written to only when a row or the push changed", () => {
    scrollTo(deepRow(3) * 20);
    expect(shown().length).toBeGreaterThan(1);
    const observer = new MutationObserver(() => undefined);
    observer.observe(overlay(), {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    scrollTo(pane().scrollTop);
    expect(observer.takeRecords()).toEqual([]);
    scrollTo(0);
    expect(observer.takeRecords()).not.toEqual([]);
    observer.disconnect();
  });

  it("read the layout once, and again only after it changed", async () => {
    scrollTo(deepRow(3) * 20);
    const before = shown();
    const { calls: reads } = measure.mock;
    const count = reads.length;
    for (let top = 0; top < 200; top++) scrollTo(top);
    expect(reads).toHaveLength(count);

    rowHeight = 40;
    scrollTo(deepRow(3) * 20);
    expect(shown()).toEqual(before);
    act(() => handle.current!.laidOut());
    const after = shown();
    expect(after).not.toEqual(before);
    rowHeight = 20;
    handle.current!.layoutChanged();
    expect(shown()).toEqual(after);
    await frame();
    expect(shown()).toEqual(before);
  });

  it("read no layout while no file has blocks", () => {
    pins = null;
    const { calls: reads } = measure.mock;
    const count = reads.length;
    handle.current!.laidOut();
    scrollTo(40);
    expect(reads).toHaveLength(count);
  });

  it("aren't shown for hunks other than the page's", () => {
    const top = deepRow(3) * 20;
    scrollTo(top);
    expect(shown()).not.toEqual([]);
    const other = hunkPins(nestedHunk(1, 10), tables, null);
    for (const wrong of [null, { ...pinned, hunkCount: 2 }, { ...pinned, right: other }]) {
      pins = wrong;
      scrollTo(top);
      expect(shown()).toEqual([]);
      pins = pinned;
      scrollTo(top);
      expect(shown()).not.toEqual([]);
    }
  });

  it("have the columns and the sideways scrolling of the file below", async () => {
    scrollTo(deepRow(3) * 20);
    const table = document.querySelector<HTMLElement>("table[data-path]")!;
    const own = overlay().querySelector("table")!;
    expect(own.querySelector("colgroup")!.innerHTML).toBe(
      table.querySelector("colgroup")!.innerHTML,
    );
    table.querySelector("col")!.style.width = "70px";
    await frame();
    expect(own.querySelector("col")!.style.width).toBe("70px");
    table.classList.add("split");
    table.parentElement!.style.setProperty("--split-scroll-left", "12px");
    await frame();
    expect(own.className).toBe("diff-table split");
    expect(overlay().style.getPropertyValue("--split-scroll-left")).toBe("12px");
  });

  it("are in the place of the room's only while they are shown for its hunk", () => {
    const isCovered = (): boolean =>
      document.querySelector("tbody[data-chunk-rows]")!.hasAttribute("data-pins-over-room");
    scrollTo(20);
    expect(isCovered()).toBe(true);
    pins = null;
    handle.current!.laidOut();
    expect(isCovered()).toBe(false);
    pins = pinned;
    scrollTo(21);
    expect(isCovered()).toBe(true);
    scrollTo(HEAD + ROWS * 20 + 1);
    expect(isCovered()).toBe(false);
  });

  it("are held after a jump they weren't there for, until the reader scrolls", () => {
    const top = deepRow(3) * 20;
    scrollTo(top);
    const before = shown();
    handle.current!.holdUntilScroll();
    expect(shown()).toEqual(before);
    pins = null;
    handle.current!.holdUntilScroll();
    pins = pinned;
    handle.current!.laidOut();
    expect(shown()).toEqual([]);
    expect(handle.current!.bottom()).toBe(0);
    // The pane's own scroll, not the reader's.
    scrollTo(top + 1);
    expect(shown()).toEqual([]);
    handle.current!.scrolled();
    expect(shown()).toEqual([]);
    handle.current!.gesture();
    // A press, and then a scroll of the pane's own.
    scrollTo(top);
    expect(shown()).toEqual([]);
    handle.current!.scrolled();
    expect(shown()).toEqual(before);
    expect(handle.current!.bottom()).toBe(HEAD + before.length * 20);
  });

  it("are still held once there is room for another number of them", async () => {
    const top = deepRow(5) * 20;
    pins = null;
    scrollTo(top);
    handle.current!.holdUntilScroll();
    pins = pinned;
    rerender(<Page capacity={2} />);
    await frame();
    expect(shown()).toEqual([]);
    handle.current!.gesture();
    handle.current!.scrolled();
    expect(shown()).toHaveLength(2);
  });

  it("aren't held any longer where a change gave their hunk room", () => {
    const top = deepRow(3) * 20;
    pins = null;
    scrollTo(top);
    handle.current!.holdUntilScroll();
    pins = pinned;
    handle.current!.laidOut();
    expect(shown()).toEqual([]);
    pins = { ...pinned, room: 20 };
    handle.current!.laidOut();
    expect(shown()).not.toEqual([]);
    expect(handle.current!.bottom()).toBeGreaterThan(HEAD);
  });

  it("are held, and not in the room's place, where their hunk has less room than they need", () => {
    const right = { ...pinned.right!, hiddenCount: 3 };
    const isCovered = (): boolean => document.querySelector("[data-pins-over-room]") !== null;
    const at = (top: number, room: number): (string | null)[] => {
      pins = { ...pinned, right, room };
      handle.current!.laidOut();
      scrollTo(top);
      return shown();
    };
    const top = deepRow(3) * 20;
    expect(at(1, 60)).toHaveLength(1);
    expect(isCovered()).toBe(true);
    expect(at(1, 20)).toEqual([]);
    expect(isCovered()).toBe(false);
    expect(at(top, 20).length).toBeGreaterThan(0);
    handle.current!.holdUntilScroll();
    expect(shown()).toEqual([]);
    expect(handle.current!.bottom()).toBe(0);
    expect(at(top, 60)).not.toEqual([]);
  });

  it("are as many as there is room for without a scroll", async () => {
    scrollTo(deepRow(5) * 20);
    expect(shown()).toHaveLength(5);
    rerender(<Page capacity={2} />);
    await frame();
    expect(shown()).toHaveLength(2);
  });

  it("are there for what moves the pane in the same commit", () => {
    scrollTo(deepRow(5) * 20);
    rerender(<Page capacity={2} />);
    expect(bottomAtCommit).toBe(HEAD + 40);
  });

  it("are looked up by the layout as it is, before they hear that it changed", () => {
    const row = document.querySelector(`[data-row="${deepRow(3)}"]`)!;
    rowHeight = 32;
    const before = handle.current!.over(row, 30);
    handle.current!.laidOut();
    expect(before).toEqual(handle.current!.over(row, 30));
  });

  it("aren't read as another table", () => {
    scrollTo(deepRow(3) * 20);
    expect(overlay().querySelector("table")!.getAttribute("role")).toBe("presentation");
  });
});

describe("a focused one", () => {
  /** Focuses the innermost of three, and says what it leads to. */
  const focusLast = (): string => {
    scrollTo(deepRow(3) * 20);
    const button = [...overlay().querySelectorAll("button")].at(-1)!;
    button.focus();
    expect(document.activeElement).toBe(button);
    return button.getAttribute("aria-label")!;
  };

  it("keeps the focus while it leads to the same line", () => {
    const label = focusLast();
    scrollTo(pane().scrollTop + 1);
    act(() => handle.current!.laidOut());
    expect(document.activeElement!.getAttribute("aria-label")).toBe(label);
  });

  it("gives it to the pane, without a scroll, once its place has another line or none", () => {
    for (const top of [ROWS * 20, 0]) {
      const label = focusLast();
      const focused = vi.spyOn(HTMLElement.prototype, "focus");
      let now = pane().scrollTop;
      const way = Math.sign(top - now);
      while (now !== top && document.activeElement !== pane()) {
        scrollTo((now += way));
        if (document.activeElement !== pane())
          expect(document.activeElement!.getAttribute("aria-label")).toBe(label);
      }
      expect(document.activeElement).toBe(pane());
      expect(focused.mock.calls).toEqual([[{ preventScroll: true }]]);
      focused.mockRestore();
      pane().blur();
      expect(pane().hasAttribute("tabindex")).toBe(false);
    }
  });

  it("gives it to the pane when new data takes its line away", () => {
    focusLast();
    pins = null;
    handle.current!.laidOut();
    expect(document.activeElement).toBe(pane());
    pins = pinned;
    focusLast();
    rerender(<Page capacity={2} />);
    expect(document.activeElement).toBe(pane());
  });

  it("gives it to the pane when new data changes what its line says", () => {
    focusLast();
    const changed = { ...lines, right: lines.right.map((html) => `${html} changed`) };
    pins = { ...pinned, content: pinContents([hunk], tables, changed, []) };
    handle.current!.laidOut();
    expect(document.activeElement).toBe(pane());
  });
});
