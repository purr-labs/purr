// The rule of the dock, over random sequences: a change of the pane's height alone never moves
// the text, except as far as the document's end makes it, and undoing the change returns it.
// Content, scroll, focus, restore and window steps only set the scene: where they leave the text is
// where it is to stay. So no sequence is left out, not even one whose content change leaves no
// line of the place to hold.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { paneApi } from "../navRegistry.ts";
import { useUi } from "../store.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import { useReaderPlace } from "./useReaderPlace.ts";

const ROWS = 30;
const SEQUENCES = 80;
const STEPS = 14;

const KINDS = [
  "dock",
  "dock",
  "drag",
  "context",
  "wrap",
  "block", // grows without an intent, as an image that loads does
  "dock+context",
  "unmount",
  "mount",
  "scroll",
  "focus",
  "restore",
  "window",
  "wait",
  "wait",
] as const;
/** What happens, and two numbers in [0, 1) that say how much of it. */
type Step = readonly [kind: (typeof KINDS)[number], a: number, b: number];

const random = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) / 0x800000;
  };
};

const sequence = (seed: number): Step[] => {
  const next = random(seed);
  return Array.from({ length: STEPS }, () => [
    KINDS[Math.floor(next() * KINDS.length)]!,
    Number(next().toFixed(2)),
    Number(next().toFixed(2)),
  ]);
};

let clock = 0;
let frames: FrameRequestCallback[] = [];
let observed: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  vi.stubGlobal(
    "ResizeObserver",
    class implements ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observed.push(() => callback([], this));
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useUi.setState({ focusLine: null });
});

/** Runs the steps in a fresh pane; answers the first broken rule, or null. */
const broken = (steps: readonly Step[], folder: boolean): string | null => {
  clock = 1000;
  frames = [];
  observed = [];
  useUi.setState({ focusLine: null });

  const view = { top: 0, height: 500 };
  let block = 0;
  const rows = Array.from({ length: ROWS }, (_, line) => ({
    line,
    height: 100,
    el: document.createElement("tr"),
  }));
  let shown = rows;
  const total = (): number =>
    Math.max(
      shown.reduce((sum, row) => sum + row.height, block),
      1,
    );
  const clamp = (top: number): number => Math.max(0, Math.min(top, total() - view.height));
  const node = document.createElement("div");
  Object.defineProperties(node, {
    scrollHeight: { get: () => Math.max(total(), view.height) },
    clientHeight: { get: () => view.height },
    scrollTop: {
      get: () => view.top,
      set: (top: number) => {
        view.top = clamp(top);
      },
    },
  });
  node.getBoundingClientRect = () => new DOMRect(0, 0, 100, view.height);
  const section = document.createElement("div");
  if (folder) section.setAttribute("data-section-path", "a.ts");
  const body = document.createElement("table").createTBody();
  section.append(body.parentElement!);
  node.append(section);
  const place = (el: HTMLElement, y: () => number, height: () => number): void => {
    el.getBoundingClientRect = () => new DOMRect(0, y() - view.top, 100, height());
    el.scrollIntoView = () => {
      node.scrollTop = y() + height() / 2 - view.height / 2;
    };
  };
  place(section, () => 0, total);
  for (const row of rows) {
    row.el.setAttribute("data-right-key", `RIGHT:${row.line}`);
    const above = (): number => {
      let y = block;
      for (const other of shown) {
        if (other === row) break;
        y += other.height;
      }
      return y;
    };
    place(row.el, above, () => row.height);
    body.append(row.el);
  }

  const memoryKey = "sequence";
  const { result, rerender, unmount } = renderHook(
    ({ focusLine }: { focusLine: string | null }) =>
      useReaderPlace({
        container: { current: node },
        active: true,
        focusLine,
        focusSectionPath: folder ? "a.ts" : null,
        memoryKey,
        scrollSlot: "slot",
        hasContent: true,
        documentKey: "document",
      }),
    { initialProps: { focusLine: null as string | null } },
  );
  const reader = result.current;

  let toldTop = 0;
  /** One frame, in the browser's order: scroll event, animation frame, layout, observer. */
  const paint = (): void => {
    if (view.top !== toldTop) {
      toldTop = view.top;
      result.current.onScroll(toldTop);
    }
    const due = frames;
    frames = [];
    for (const callback of due) callback(clock);
    view.top = clamp(view.top);
    for (const callback of observed) callback();
  };
  /** Longer than any session. */
  const wait = (): void => {
    for (let i = 0; i < 6; i++) paint();
    clock += 10_000;
    vi.advanceTimersByTime(10_000);
    paint();
    paint();
  };
  /** React commits other content, then the intent follows from a layout effect. */
  const change = (commit: () => void): void => {
    commit();
    view.top = clamp(view.top);
    reader.hold(LAYOUT_CORRECTION_MS);
  };
  const setContext = (a: number): void => {
    const kept = Math.floor(a * 10) + 1;
    shown = rows.filter(({ line }) => line % 10 < kept);
    body.replaceChildren(...shown.map(({ el }) => el));
  };
  const heightOf = (a: number): number => 200 + Math.round(a * 60) * 10;

  /** Where the text is, whatever the document's end takes from it. */
  let text = 0;
  /** Content changed and its frames have not all run: it may still be aligned. */
  let settling = false;
  const run = ([kind, a, b]: Step): boolean => {
    const height = heightOf(a);
    switch (kind) {
      case "dock":
        reader.begin(LAYOUT_CORRECTION_MS);
        view.height = height;
        paint();
        settling = false;
        return view.top === clamp(text);
      case "drag": {
        const hold = reader.begin(LAYOUT_CORRECTION_MS);
        settling = false;
        for (const to of [height, heightOf(b), view.height]) {
          hold.extend();
          view.height = to;
          paint();
          if (view.top !== clamp(text)) return false;
        }
        return true;
      }
      case "wait": {
        const before = view.top;
        wait();
        if (settling) text = view.top;
        const stayed = settling || view.top === before;
        settling = false;
        return stayed;
      }
      case "window": {
        const before = view.top;
        const short = (): boolean => total() <= view.height;
        const wasShort = short();
        wait();
        view.height = height;
        paint();
        paint();
        // Nothing holds this one: what the end takes now is gone.
        if (settling || view.top !== before || wasShort || short()) text = view.top;
        settling = false;
        return true;
      }
      case "context":
        change(() => setContext(a));
        break;
      case "wrap":
        change(() => {
          for (const row of rows) row.height = row.line % 3 === 0 ? 100 + Math.round(a * 200) : 100;
        });
        break;
      case "block":
        block = Math.round(a * 600);
        break;
      case "dock+context":
        reader.begin(LAYOUT_CORRECTION_MS);
        view.height = height;
        change(() => setContext(b));
        break;
      case "unmount":
      case "mount":
        change(() => {
          const from = Math.floor(a * ROWS);
          for (const { el, line } of rows) {
            const out = kind === "unmount" && line >= from && line < from + b * ROWS;
            el.toggleAttribute("data-place-placeholder", out);
            if (out) el.removeAttribute("data-right-key");
            else el.setAttribute("data-right-key", `RIGHT:${line}`);
          }
        });
        break;
      case "scroll":
        reader.gesture();
        node.scrollTop = Math.round(a * total());
        break;
      case "focus": {
        reader.gesture();
        const focusLine = `RIGHT:${Math.floor(a * ROWS)}`;
        useUi.setState({ focusLine });
        rerender({ focusLine });
        break;
      }
      case "restore": {
        const key = `RIGHT:${Math.floor(a * ROWS)}`;
        const offsetTop = Math.round(b * 600);
        paneApi(memoryKey)?.restore?.({
          prTab: "tab",
          panelId: "p",
          token: {},
          id: {},
          place: {
            kind: "anchored",
            scope: "s",
            panelId: "p",
            dir: null,
            path: "a.ts",
            revs: { left: "a", right: "b" },
            context: {
              focusLine: null,
              focusedSectionPath: null,
              focusedOffsetTop: null,
              focusedInView: false,
              anchors: [],
              visibleSectionPath: null,
              sectionOffsetTop: null,
            },
            anchor: { kind: "row", sectionPath: null, key, offsetTop },
          },
        });
        wait();
        break;
      }
    }
    paint();
    text = view.top;
    settling = true;
    return true;
  };

  let failure: string | null = null;
  act(() => {
    paint();
    for (const [index, step] of steps.entries()) {
      if (run(step)) continue;
      failure = `step ${index} (${step[0]}) moved the pane to ${view.top}; its text is at ${text}`;
      break;
    }
  });
  unmount();
  return failure;
};

/** The fewest steps that still break the rule. */
const shortened = (steps: readonly Step[], folder: boolean): readonly Step[] => {
  for (let i = steps.length - 1; i >= 0; i--) {
    const without = steps.toSpliced(i, 1);
    if (broken(without, folder) !== null) return shortened(without, folder);
  }
  return steps;
};

it(
  "a change of height alone never moves the text, and undoing it returns the text",
  { timeout: 20_000 },
  () => {
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const steps = sequence(seed);
      const folder = seed % 2 === 0;
      if (broken(steps, folder) === null) continue;
      const least = shortened(steps, folder);
      expect.fail(
        `seed ${seed}, ${folder ? "folder" : "file"}: ${broken(least, folder)}\n${JSON.stringify(least)}`,
      );
    }
  },
);
