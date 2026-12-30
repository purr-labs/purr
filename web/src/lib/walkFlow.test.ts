import { describe, expect, it } from "vitest";
import type { WalkBox } from "@purr/api-types";
import { placeIn, walkPictures } from "../test/walkPictures.ts";
import { FLOW_SIZES, flowLayout, flowSizeFor, type FlowLayout, type Rect } from "./walkFlow.ts";
import type { FlowDrawing } from "./walkPicture.ts";

/** The points a line goes through, its corners as if they were sharp. */
const pointsOf = (line: string): [number, number][] =>
  [...line.matchAll(/([MLQ])([\d.-]+) ([\d.-]+)/g)].map(([, , x, y]) => [Number(x), Number(y)]);

const touch = (one: Rect, other: Rect): boolean =>
  one.x < other.x + other.width &&
  other.x < one.x + one.width &&
  one.y < other.y + other.height &&
  other.y < one.y + one.height;

/** Where a line is drawn, a little wider than it is. */
const partsOf = (line: string): Rect[] => {
  const points = pointsOf(line);
  return points.slice(1).map(([x, y], index) => {
    const [fromX, fromY] = points[index]!;
    return {
      x: Math.min(x, fromX) - 1,
      y: Math.min(y, fromY) - 1,
      width: Math.abs(x - fromX) + 2,
      height: Math.abs(y - fromY) + 2,
    };
  });
};

/** "You are here" on a box, or over the words of an arrow, as it is drawn at most. */
const flagOn = ({ x, y, width, height }: Rect, at: "top" | "bottom", isOnArrow: boolean): Rect => ({
  x: isOnArrow ? x + width / 2 - 40 : x + width - 80,
  y: at === "top" ? y - 13 : y + height - 1,
  width: 80,
  height: 14,
});

/** Around the points of a tip. */
const tipOf = (tip: string): Rect => {
  const points = pointsOf(tip);
  const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
};

/** What is wrong with a layout, in words. */
const flawsOf = (layout: FlowLayout): string[] => {
  const { boxes, arrows, width, height } = layout;
  const flaws: string[] = [];
  const labels = arrows.flatMap(({ key, label }) => (label ? [{ key, ...label }] : []));
  for (const { key, ...rect } of [...boxes, ...labels]) {
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > width || rect.y + rect.height > height)
      flaws.push(`${key} is out of the picture`);
  }
  const all = [...boxes, ...labels];
  for (const [index, one] of all.entries()) {
    for (const other of all.slice(index + 1)) {
      if (touch(one, other)) flaws.push(`${one.key} is on ${other.key}`);
    }
  }
  const flags = [
    ...boxes.map((box) => ({ key: box.key, ...flagOn(box, box.flagAt, false) })),
    ...arrows.flatMap(({ key, arrow, label }) =>
      label && arrow.at
        ? [{ key, ...(arrow.text === undefined ? label : flagOn(label, "top", true)) }]
        : [],
    ),
  ];
  for (const { key, tip } of arrows) {
    for (const flag of flags)
      if (touch(flag, tipOf(tip))) flaws.push(`the flag of ${flag.key} hides the tip of ${key}`);
  }
  for (const { key, line, arrow, label } of arrows) {
    if ((arrow.text !== undefined || arrow.at) && !label) flaws.push(`${key} has lost its words`);
    const points = pointsOf(line);
    for (const [index, [x, y]] of points.entries()) {
      const next = points[index + 1];
      if (!next) continue;
      if (Math.abs(next[0] - x) > 0.01 && Math.abs(next[1] - y) > 0.01)
        flaws.push(`${key} is not straight`);
      const cover = {
        x: Math.min(x, next[0]) + 0.5,
        y: Math.min(y, next[1]) + 0.5,
        width: Math.max(0, Math.abs(next[0] - x) - 1),
        height: Math.max(0, Math.abs(next[1] - y) - 1),
      };
      for (const box of boxes) if (touch(cover, box)) flaws.push(`${key} goes through ${box.key}`);
    }
    const [first] = points;
    const from = boxes.find(({ box }) => box.id === arrow.from)!;
    if (!first || !touch({ x: first[0] - 1, y: first[1] - 1, width: 2, height: 2 }, from))
      flaws.push(`${key} does not start at its box`);
  }
  return flaws;
};

const flows = walkPictures.flatMap(({ id, drawing }) =>
  drawing.kind === "flow" ? [{ id, drawing }] : [],
);

/** The same numbers in every run. */
const numbers = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
};

const WORDS = [
  "a",
  "polls",
  "gives it back now",
  "waits until the other one lets go",
  "acknowledgeEverythingReceivedSoFar",
];
const SAYS = [undefined, "asks", "asks for the next one", "thirtyMessagesAtATimes", undefined];

const randomFlow = (seed: number): FlowDrawing => {
  const next = numbers(seed);
  const lanes = 1 + next(5);
  const spots = new Set<string>();
  const most = Math.min(lanes * 7, 3 + next(12));
  while (spots.size < most) spots.add(`${String(next(lanes))} ${String(next(7))}`);
  const boxes = [...spots].map((id): WalkBox => {
    const [lane, column] = id.split(" ").map(Number);
    return {
      id,
      lane: lane!,
      column: column!,
      text: WORDS[next(WORDS.length)]!,
      when: (["both", "before", "now"] as const)[next(3)]!,
    };
  });
  return {
    kind: "flow",
    lanes: Array.from({ length: lanes }, (_, lane) => (lane % 2 ? "Worker" : "Connection manager")),
    boxes,
    arrows: Array.from({ length: 1 + next(18) }, () => {
      const text = SAYS[next(SAYS.length)];
      return {
        from: boxes[next(boxes.length)]!.id,
        to: boxes[next(boxes.length)]!.id,
        ...(text === undefined ? {} : { text }),
        ...(next(2) === 0 ? {} : { at: [placeIn("a.ts")] }),
      };
    }),
  };
};

describe("flowSizeFor", () => {
  const sizeOf = (id: string, room: number) => {
    const { drawing } = flows.find((flow) => flow.id === id)!;
    const layouts = FLOW_SIZES.map((size) => flowLayout(drawing, size));
    const widths = layouts.map(({ width, names, isTurned }) => width + (isTurned ? 0 : names));
    const size = flowSizeFor(room, (index) => layouts[index]!);
    return { size, widths, isTurned: layouts[size]!.isTurned };
  };

  it("takes the first that fits, across before turned", () => {
    expect(sizeOf("path", 4000).size).toBe(0);
    const { size, widths, isTurned } = sizeOf("path", 700);
    expect(isTurned).toBe(true);
    expect(widths.findIndex((width) => width <= 700)).toBe(size);
  });

  it.each([
    ["path", true],
    ["parallel", true],
    ["crowded", true],
    ["lanes", false],
  ])("takes the narrowest of %s where none fits, names and all", (id, isTurned) => {
    const taken = sizeOf(id, 300);
    expect(taken.widths[taken.size]).toBe(Math.min(...taken.widths));
    expect(taken.isTurned).toBe(isTurned);
  });

  it("takes the first of those that are as narrow", () => {
    const { drawing } = flows[0]!;
    const layout = flowLayout(drawing, FLOW_SIZES[0]!);
    expect(flowSizeFor(1, () => layout)).toBe(0);
  });
});

describe("flowLayout", () => {
  it.each(flows)("draws $id with nothing on anything else, in every size", ({ drawing }) => {
    for (const size of FLOW_SIZES) expect(flawsOf(flowLayout(drawing, size))).toEqual([]);
  });

  it(
    "finds a way past the boxes, and a place for the words, in any flow within the limits",
    { timeout: 30_000 },
    () => {
      const wrong = Array.from({ length: 200 }, (_, seed) => {
        const drawing = randomFlow(seed + 1);
        const size = FLOW_SIZES[seed % FLOW_SIZES.length]!;
        return flawsOf(flowLayout(drawing, size)).map((flaw) => `${String(seed + 1)}: ${flaw}`);
      }).flat();
      expect(wrong).toEqual([]);
    },
  );

  it("gets narrower with each size, for a pane that has less room", () => {
    for (const { drawing } of flows) {
      for (const isTurned of [false, true]) {
        const widths = FLOW_SIZES.filter((size) => size.isTurned === isTurned).map(
          (size) => flowLayout(drawing, size).width,
        );
        expect(widths).toEqual(widths.toSorted((one, other) => other - one));
      }
    }
  });

  it.each(flows.filter(({ id }) => !id.startsWith("full")))(
    "puts no words of $id on the line of another arrow",
    ({ drawing }) => {
      for (const size of FLOW_SIZES) {
        const { arrows } = flowLayout(drawing, size);
        const on = arrows.flatMap(({ key, label }) =>
          arrows.flatMap((other) =>
            label && other.key !== key && partsOf(other.line).some((part) => touch(part, label))
              ? [`${key} on ${other.key}`]
              : [],
          ),
        );
        expect({ size, on }).toEqual({ size, on: [] });
      }
    },
  );

  it.each(flows)("keeps the lanes and the order of $id when it is turned", ({ drawing }) => {
    for (const size of FLOW_SIZES) {
      const { isTurned, lanes, boxes } = flowLayout(drawing, size);
      expect(isTurned).toBe(size.isTurned);
      for (const { box, x, y, width, height } of boxes) {
        const { start, size: room } = lanes[box.lane]!;
        const [from, to] = isTurned ? [x, x + width] : [y, y + height];
        expect(from).toBeGreaterThanOrEqual(start);
        expect(to).toBeLessThanOrEqual(start + room);
      }
      const along = boxes
        .toSorted((one, other) => one.box.column - other.box.column)
        .map(({ x, y }) => (isTurned ? y : x));
      expect(along).toEqual(along.toSorted((one, other) => one - other));
    }
  });

  it("runs straight from a box to the next one", () => {
    const box = (id: string, column: number): WalkBox => ({
      id,
      column,
      lane: 0,
      text: id,
      when: "both",
    });
    const { arrows } = flowLayout(
      {
        kind: "flow",
        lanes: ["Worker"],
        boxes: [box("a", 0), box("b", 2)],
        arrows: [{ from: "a", to: "b", text: "asks" }],
      },
      FLOW_SIZES[0]!,
    );
    expect(pointsOf(arrows[0]!.line)).toHaveLength(2);
  });
});
