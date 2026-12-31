// Where the boxes and arrows of a flow go. Boxes stand in lanes and columns. Arrows run straight
// along the streets between them, or across a place without a box, and turn at right angles, so
// none passes through a box. The words of an arrow stand on its own line, on nothing else.
//
// Lanes are rows and the flow goes to the right, or, turned, lanes are columns and it goes down.
// Both are one layout: only which of the two directions a lane is in differs.
//
// Lines are numbered in both directions: an odd number is the middle of a column (or lane), an even
// one the street beside it. A route is found on these numbers first; then each street gets the room
// its arrows and words need, and only then does anything have a place in pixels.
import type { WalkArrow, WalkBox } from "@purr/api-types";
import { SMALL_PX, flowInOrder, widthFor, wrapped, type FlowDrawing } from "./walkPicture.ts";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedBox extends Rect {
  key: string;
  box: WalkBox;
  /** The edge "you are here" stands on: one that no arrow ends at, for it would hide the tip. */
  flagAt: "top" | "bottom";
}

export interface PlacedArrow {
  key: string;
  arrow: WalkArrow;
  /** The line, as the `d` of a path. */
  line: string;
  /** The tip at its end, as the `d` of a path. */
  tip: string;
  /** Where its words stand, or the dot that opens it. The lines have a gap here. */
  label: Rect | null;
}

export interface FlowLayout {
  isTurned: boolean;
  /** The room the names of the lanes take: a width before everything else, turned a height above. */
  names: number;
  /** Of everything but the names. */
  width: number;
  height: number;
  /** From where to where each lane goes: down, or turned to the right. */
  lanes: { name: string; start: number; size: number }[];
  boxes: PlacedBox[];
  arrows: PlacedArrow[];
}

/** How wide boxes, and the words of arrows, may get before they wrap, and which way it goes. */
export interface FlowSize {
  box: number;
  label: number;
  isTurned: boolean;
}

const WIDTHS = [
  { box: 176, label: 150 },
  { box: 148, label: 112 },
  { box: 124, label: 88 },
  { box: 104, label: 72 },
  { box: 92, label: 64 },
];
export const FLOW_SIZES: readonly FlowSize[] = [
  ...WIDTHS.map((width) => ({ ...width, isTurned: false })),
  ...WIDTHS.map((width) => ({ ...width, isTurned: true })),
];

/**
 * Which of `FLOW_SIZES` to draw in `room`: the first that fits, else the one that sticks out least,
 * and scrolls. A layout is asked for only when it is needed.
 */
export const flowSizeFor = (room: number, layoutAt: (size: number) => FlowLayout): number => {
  const widthAt = (size: number): number => {
    const { width, names, isTurned } = layoutAt(size);
    return width + (isTurned ? 0 : names);
  };
  let least = 0;
  for (const size of FLOW_SIZES.keys()) {
    if (widthAt(size) <= room) return size;
    if (widthAt(size) < widthAt(least)) least = size;
  }
  return least;
};

/* The room things take, in pixels, as the styles of a mark have it. */
const BOX_PAD_X = 10;
const BOX_PAD_Y = 7;
const WORDS_LINE = 16;
const SMALL_LINE = 13;
const CHIP_PAD_X = 6;
const CHIP_PAD_Y = 2;
const DOT = 18;
/** The words "you are here", which stand on the upper or lower edge of a mark, and out of it. */
const HERE = { width: 80, height: 14, above: 13 };
/** The good or bad sign before the words. */
const SIGN = 17;

const TRACK = 10;
const STREET_PAD_X = 14;
const STREET_PAD_Y = 12;
const TIP = 8;
const CORNER = 6;
const EDGE = 2;

/* ------------------------------------------------------------- routes */

type Turn = 0 | 1 | 2 | 3;
const RIGHT: Turn = 0;
const DOWN: Turn = 1;
const LEFT: Turn = 2;
const UP: Turn = 3;
const STEPS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;

interface Point {
  x: number;
  y: number;
}

/** What a route costs, in about the pixels it is long: a step the way of the flow, or beside it. */
const COST = {
  ahead: 80,
  beside: 35,
  turn: 45,
  shared: 90,
  /** Side by side into one box is easier to read than all around it to another side. */
  sharedEnd: 45,
  crossed: 30,
  side: 25,
  back: 250,
};

const isAcrossOf = (turn: Turn): boolean => turn === RIGHT || turn === LEFT;

/** How much an arrow would rather not leave a box, or reach one, in this direction. */
const sideCost = (turn: Turn, from: Point, to: Point, isTurned: boolean): number => {
  const across = to.x === from.x ? null : to.x > from.x ? RIGHT : LEFT;
  const down = to.y === from.y ? null : to.y > from.y ? DOWN : UP;
  const [ahead, beside] = isTurned ? [down, across] : [across, down];
  if (ahead === null) return turn === beside ? 0 : COST.side * 2;
  if (turn === ahead) return 0;
  return isAcrossOf(turn) === isTurned ? COST.side : COST.back;
};

/** A step of a route, with those before it. */
interface Way {
  at: Point;
  turn: Turn;
  cost: number;
  previous: Way | null;
}

const TURNS: readonly Turn[] = [RIGHT, DOWN, LEFT, UP];

class Streets {
  /** How many arrows run along a step between two crossings, and straight over a crossing. */
  private readonly used = new Map<string, number>();
  /** The boxes arrows end at from above, or from below, and which of these. */
  private readonly ends = new Map<string, Turn>();
  private readonly width: number;
  private readonly height: number;
  private readonly boxes: ReadonlySet<string>;

  constructor(
    across: number,
    down: number,
    boxes: readonly Point[],
    private readonly isTurned: boolean,
  ) {
    this.width = across * 2 + 1;
    this.height = down * 2 + 1;
    this.boxes = new Set(boxes.map(({ x, y }) => `${String(x)} ${String(y)}`));
  }

  isBox(x: number, y: number): boolean {
    return this.boxes.has(`${String(x)} ${String(y)}`);
  }

  private count(key: string): number {
    return this.used.get(key) ?? 0;
  }

  private static step(at: Point, turn: Turn): string {
    const [dx, dy] = STEPS[turn];
    const isAcross = dy === 0;
    return `${isAcross ? "across" : "down"} ${String(isAcross ? Math.min(at.x, at.x + dx) : at.x)} ${String(isAcross ? at.y : Math.min(at.y, at.y + dy))}`;
  }

  private static over(at: Point, turn: Turn): string {
    return `over ${turn % 2 === 0 ? "across" : "down"} ${String(at.x)} ${String(at.y)}`;
  }

  /** The cheapest way from box to box, as the points it goes through. Uses it up for the next. */
  route(from: Point, to: Point): Point[] {
    const open: Way[] = [];
    const done = new Set<string>();
    const go = (at: Point, turn: Turn, cost: number, previous: Way | null): void => {
      const [dx, dy] = STEPS[turn];
      const next = { x: at.x + dx, y: at.y + dy };
      if (next.x < 0 || next.y < 0 || next.x >= this.width || next.y >= this.height) return;
      const isEnd = next.x === to.x && next.y === to.y;
      if (this.isBox(next.x, next.y) && !isEnd) return;
      // Never at both the top and the bottom of a box: one is for "you are here". Its other sides
      // can always be reached.
      if (isEnd && this.ends.get(`${String(to.x)} ${String(to.y)}`) === (turn + 2) % 4) return;
      open.push({
        at: next,
        turn,
        previous,
        cost:
          cost +
          (isAcrossOf(turn) === this.isTurned ? COST.beside : COST.ahead) +
          (isEnd ? sideCost(turn, from, to, this.isTurned) : 0) +
          this.count(Streets.step(at, turn)) * (isEnd ? COST.sharedEnd : COST.shared),
      });
    };
    for (const turn of TURNS) go(from, turn, sideCost(turn, from, to, this.isTurned), null);
    while (open.length > 0) {
      const way = open.reduce((best, other) => (other.cost < best.cost ? other : best));
      open.splice(open.indexOf(way), 1);
      const { at, turn } = way;
      if (at.x === to.x && at.y === to.y) return this.use(from, way);
      const key = `${String(at.x)} ${String(at.y)} ${String(turn)}`;
      if (done.has(key)) continue;
      done.add(key);
      for (const next of TURNS) {
        if ((next + 2) % 4 === turn) continue;
        const isStraight = next === turn;
        const crossed = isStraight
          ? this.count(Streets.over(at, turn % 2 === 0 ? DOWN : RIGHT)) * COST.crossed
          : COST.turn;
        go(at, next, way.cost + crossed, way);
      }
    }
    // Never reached: the streets go all around, so there is always a way.
    return [from, to];
  }

  private use(from: Point, end: Way): Point[] {
    if (!isAcrossOf(end.turn)) this.ends.set(`${String(end.at.x)} ${String(end.at.y)}`, end.turn);
    const points: Point[] = [];
    for (let way: Way | null = end; way !== null; way = way.previous) {
      const before = way.previous?.at ?? from;
      const add = (key: string): void => void this.used.set(key, this.count(key) + 1);
      add(Streets.step(before, way.turn));
      if (way.previous?.turn === way.turn) add(Streets.over(before, way.turn));
      points.unshift(way.at);
    }
    return [from, ...points];
  }
}

/* ------------------------------------------------------------- tracks */

/** A straight part of an arrow, along line `line`, between two lines the other way. */
interface Run {
  isAcross: boolean;
  line: number;
  from: number;
  to: number;
  previous: Run | null;
  next: Run | null;
  /** How far beside the middle of its line it runs, and the room it needs there. */
  offset: number;
  size: number;
}

const runsOf = (points: readonly Point[]): Run[] => {
  const runs: Run[] = [];
  for (const [index, point] of points.entries()) {
    const before = points[index - 1];
    if (!before) continue;
    const isAcross = before.y === point.y;
    const last = runs.at(-1);
    if (last && last.isAcross === isAcross) {
      last.to = isAcross ? point.x : point.y;
      continue;
    }
    const run: Run = {
      isAcross,
      line: isAcross ? point.y : point.x,
      from: isAcross ? before.x : before.y,
      to: isAcross ? point.x : point.y,
      previous: last ?? null,
      next: null,
      offset: 0,
      size: TRACK,
    };
    if (last) last.next = run;
    runs.push(run);
  }
  return runs;
};

/** Runs that would lie on each other. Two that end at opposite sides of one box do not. */
const doMeet = (one: Run, other: Run, isBox: (at: number) => boolean): boolean => {
  const start = Math.max(Math.min(one.from, one.to), Math.min(other.from, other.to));
  const end = Math.min(Math.max(one.from, one.to), Math.max(other.from, other.to));
  return start < end || (start === end && !isBox(start));
};

/** Puts the runs of one line beside each other, and returns the room they take together. */
const spread = (runs: readonly Run[], isBox: (at: number) => boolean): number => {
  const placed: { run: Run; at: number; group: number }[] = [];
  for (const run of runs) {
    const met = placed.filter((it) => doMeet(it.run, run, isBox));
    const groups = new Set(met.map(({ group }) => group));
    const group = Math.min(placed.length, ...groups);
    for (const it of placed) if (groups.has(it.group)) it.group = group;
    placed.push({
      run,
      group,
      at: Math.max(0, ...met.map((it) => it.at + (it.run.size + run.size) / 2)),
    });
  }
  let most = 0;
  for (const its of Map.groupBy(placed, ({ group }) => group).values()) {
    const start = Math.min(...its.map(({ at, run }) => at - run.size / 2));
    const end = Math.max(...its.map(({ at, run }) => at + run.size / 2));
    for (const { at, run } of its) run.offset = at - (start + end) / 2;
    most = Math.max(most, end - start);
  }
  return most;
};

/* ------------------------------------------------------------- words of arrows */

interface LabelShape {
  width: number;
  height: number;
  /** What must stay free around it as well: "you are here" can stand on it. */
  room: { width: number; above: number };
}

/** The room of what stands on an arrow: its words, in one line where there is room, or a dot. */
const labelShape = ({ text, at }: WalkArrow, most: number, isLong: boolean): LabelShape | null => {
  if (text === undefined) {
    return at ? { width: DOT, height: DOT, room: { width: HERE.width, above: 0 } } : null;
  }
  const words = wrapped(text, isLong ? widthFor(text, 1, SMALL_PX) : most, SMALL_PX);
  const width = Math.max(words.width + 2 * (CHIP_PAD_X + 1), at ? DOT : 0);
  return {
    width,
    height: words.lines * SMALL_LINE + 2 * (CHIP_PAD_Y + 1),
    room: at ? { width: Math.max(width, HERE.width), above: HERE.above } : { width, above: 0 },
  };
};

const doTouch = (one: Rect, other: Rect): boolean =>
  one.x < other.x + other.width &&
  other.x < one.x + one.width &&
  one.y < other.y + other.height &&
  other.y < one.y + one.height;

const grown = ({ x, y, width, height }: Rect, by: number, above = by, below = by): Rect => ({
  x: x - by,
  y: y - above,
  width: width + 2 * by,
  height: height + above + below,
});

/* ------------------------------------------------------------- the layout */

/** The room a box takes at `width`. */
const boxHeight = (box: WalkBox, width: number): number => {
  const words = wrapped(box.text, width - 2 * (BOX_PAD_X + 1) - (box.tone ? SIGN : 0));
  const notes = (box.when === "both" ? 0 : 1) + (box.isOld ? 1 : 0);
  return words.lines * WORDS_LINE + notes * SMALL_LINE + 2 * (BOX_PAD_Y + 1);
};

const boxWidth = (box: WalkBox, most: number): number =>
  Math.max(
    most,
    wrapped(box.text, 0).width + 2 * (BOX_PAD_X + 1) + (box.tone ? SIGN : 0),
    box.isOld ? wrapped("changed since", 200, SMALL_PX).width + 2 * (BOX_PAD_X + 1) : 0,
  );

interface Drawn {
  key: string;
  arrow: WalkArrow;
  runs: Run[];
  shape: LabelShape | null;
  /** Its longest run, where its words go if they can. */
  home: Run;
}

/** The middle of each line, and the room of all, from how wide each is. */
const placeLines = (sizes: readonly number[]): { middle: number[]; total: number } => {
  let end = 0;
  const middle = sizes.map((size) => {
    end += size;
    return end - size / 2;
  });
  return { middle, total: end };
};

/** The line with round corners through `points`. */
const lineThrough = (points: readonly Point[]): string =>
  points
    .map((point, index) => {
      const [before, after] = [points[index - 1], points[index + 1]];
      if (!before) return `M${String(point.x)} ${String(point.y)}`;
      if (!after) return `L${String(point.x)} ${String(point.y)}`;
      const near = (to: Point): string => {
        const length = Math.abs(to.x - point.x) + Math.abs(to.y - point.y);
        const by = length === 0 ? 0 : Math.min(CORNER, length / 2) / length;
        return `${String(point.x + (to.x - point.x) * by)} ${String(point.y + (to.y - point.y) * by)}`;
      };
      return `L${near(before)}Q${String(point.x)} ${String(point.y)} ${near(after)}`;
    })
    .join("");

const tipAt = (end: Point, before: Point): string => {
  const dx = Math.sign(end.x - before.x);
  const dy = Math.sign(end.y - before.y);
  const back = { x: end.x - dx * TIP, y: end.y - dy * TIP };
  const side = TIP / 2;
  return `M${String(end.x)} ${String(end.y)}L${String(back.x + dy * side)} ${String(back.y + dx * side)}L${String(back.x - dy * side)} ${String(back.y - dx * side)}Z`;
};

/** Where that tip is. */
const tipRoom = (end: Point, before: Point): Rect => {
  const dx = Math.sign(end.x - before.x);
  const dy = Math.sign(end.y - before.y);
  const middle = { x: end.x - (dx * TIP) / 2, y: end.y - (dy * TIP) / 2 };
  return { x: middle.x - TIP / 2, y: middle.y - TIP / 2, width: TIP, height: TIP };
};

/** How often streets are widened for words that found no place, or only one on another line. */
const ROUNDS = 24;
const ROUNDS_FOR_SHARED = 4;
const MORE = 10;
/** How far apart the places are that are tried for words along a line. */
const STEP = 6;

export const flowLayout = (drawing: FlowDrawing, size: FlowSize): FlowLayout => {
  const { lanes } = drawing;
  const { isTurned } = size;
  const inOrder = flowInOrder(drawing);
  const columns = [...new Set(drawing.boxes.map(({ column }) => column))].toSorted(
    (one, other) => one - other,
  );
  const spots = new Map(
    drawing.boxes.map((box): [string, Point] => {
      const [ahead, beside] = [columns.indexOf(box.column) * 2 + 1, box.lane * 2 + 1];
      return [box.id, isTurned ? { x: beside, y: ahead } : { x: ahead, y: beside }];
    }),
  );
  const [across, down] = isTurned ? [lanes.length, columns.length] : [columns.length, lanes.length];
  const streets = new Streets(across, down, [...spots.values()], isTurned);

  const drawn: Drawn[] = inOrder
    .flatMap(({ arrows }) => arrows)
    .map(({ key, arrow }) => {
      const runs = runsOf(streets.route(spots.get(arrow.from)!, spots.get(arrow.to)!));
      const length = (run: Run): number =>
        Math.abs(run.to - run.from) * (run.isAcross === isTurned ? COST.beside : COST.ahead);
      const home = runs.toSorted((one, other) => length(other) - length(one))[0]!;
      const isLong = home.isAcross && Math.abs(home.to - home.from) > 2;
      const shape = labelShape(arrow, size.label, isLong);
      if (home.isAcross && shape) home.size = Math.max(TRACK, shape.height + shape.room.above + 6);
      return { key, arrow, runs, shape, home };
    });

  const widths = Array.from({ length: across * 2 + 1 }, () => 0);
  const heights = Array.from({ length: down * 2 + 1 }, () => 0);
  const runs = drawn.flatMap((it) => it.runs);
  for (const line of widths.keys()) {
    widths[line] = spread(
      runs.filter((run) => !run.isAcross && run.line === line),
      (at) => streets.isBox(line, at),
    );
  }
  for (const line of heights.keys()) {
    heights[line] = spread(
      runs.filter((run) => run.isAcross && run.line === line),
      (at) => streets.isBox(at, line),
    );
  }

  for (let line = 1; line < widths.length; line += 2) {
    widths[line] = Math.max(
      widths[line]! + 24,
      isTurned ? nameWidth(lanes[(line - 1) / 2]!) : 0,
      // Words on an arrow from box to box are not wider than the boxes at its ends.
      ...drawn
        .filter(({ home }) => !home.isAcross && home.line === line)
        .map(({ shape }) => shape?.room.width ?? 0),
      ...drawing.boxes
        .filter(({ id }) => spots.get(id)!.x === line)
        .map((box) => boxWidth(box, size.box)),
    );
  }
  for (let line = 1; line < heights.length; line += 2) {
    heights[line] = Math.max(
      heights[line]! + 14,
      isTurned ? 0 : nameHeight(lanes[(line - 1) / 2]!, NAME_WIDTH),
      ...drawing.boxes
        .filter(({ id }) => spots.get(id)!.y === line)
        .map((box) => boxHeight(box, widths[spots.get(box.id)!.x]!)),
    );
  }
  for (let line = 0; line < widths.length; line += 2) {
    const isOuter = line === 0 || line === widths.length - 1;
    const taken = widths[line]!;
    widths[line] = isOuter && taken === 0 ? LANE_PAD : Math.max(30, taken + 2 * STREET_PAD_X);
  }
  for (let line = 0; line < heights.length; line += 2) {
    const isOuter = line === 0 || line === heights.length - 1;
    const taken = heights[line]!;
    heights[line] = isOuter && taken === 0 ? 14 : Math.max(26, taken + 2 * STREET_PAD_Y);
  }
  // Words on a line down a street, or between two boxes, need the street that wide, or high.
  for (const { home, shape } of drawn) {
    if (!shape) continue;
    const { width, above } = shape.room;
    if (!home.isAcross && home.line % 2 === 0)
      widths[home.line] = Math.max(widths[home.line]!, width + 12);
    const street = (home.to + home.from) / 2;
    if (Math.abs(home.to - home.from) !== 2 || street % 2 !== 0) continue;
    if (home.isAcross) widths[street] = Math.max(widths[street]!, width + TIP + 20);
    else heights[street] = Math.max(heights[street]!, shape.height + above + TIP + 14);
  }

  let best: { layout: FlowLayout; flaws: number } | null = null;
  for (let round = 0; round < ROUNDS; round += 1) {
    const { layout, missing, shared } = place(drawing, spots, drawn, widths, heights, isTurned);
    const flaws = missing.length * 100 + shared.length;
    if (best === null || flaws < best.flaws) best = { layout, flaws };
    if (flaws === 0 || (missing.length === 0 && round >= ROUNDS_FOR_SHARED)) break;
    // More room beside its lines and along them.
    for (const run of [...missing, ...shared].flatMap((it) => it.runs)) {
      const [beside, along] = run.isAcross ? [heights, widths] : [widths, heights];
      beside[run.line]! += MORE;
      for (let line = Math.min(run.from, run.to); line <= Math.max(run.from, run.to); line += 1) {
        if (line % 2 === 0) along[line]! += MORE;
      }
    }
  }
  return best!.layout;
};

/** How wide the name of a lane gets before it wraps, and the room beside it. */
const NAME_WIDTH = 84;
const NAME_PAD = 16;
/** How far a lane goes on beyond its boxes. */
const LANE_PAD = 9;
const nameWidth = (name: string): number => wrapped(name, 0).width + NAME_PAD - 2 * LANE_PAD;
const nameHeight = (name: string, width: number): number =>
  wrapped(name, width).lines * WORDS_LINE + 8;

/** Puts everything where the sizes of the lines say, and the words where they are free. */
const place = (
  drawing: FlowDrawing,
  spots: ReadonlyMap<string, Point>,
  drawn: readonly Drawn[],
  widths: readonly number[],
  heights: readonly number[],
  isTurned: boolean,
): { layout: FlowLayout; missing: Drawn[]; shared: Drawn[] } => {
  const across = placeLines(widths);
  const down = placeLines(heights);
  const boxAt = (x: number, y: number): Rect => ({
    x: across.middle[x]! - widths[x]! / 2,
    y: down.middle[y]! - heights[y]! / 2,
    width: widths[x]!,
    height: heights[y]!,
  });
  const endedFromAbove = new Set(
    drawn.flatMap(({ arrow, runs }) => {
      const { isAcross, from, to } = runs.at(-1)!;
      return !isAcross && from < to ? [arrow.to] : [];
    }),
  );
  const boxes: PlacedBox[] = drawing.boxes.map((box) => {
    const { x, y } = spots.get(box.id)!;
    const flagAt = endedFromAbove.has(box.id) ? "bottom" : "top";
    return { key: `box:${box.id}`, box, flagAt, ...boxAt(x, y) };
  });

  const along = (run: Run): number => (run.isAcross ? down : across).middle[run.line]! + run.offset;
  /** Where a run ends: at the run it turns into, or at the side of the box. */
  const endOf = (run: Run, line: number, met: Run | null, other: number): number => {
    if (met) return along(met);
    const { middle } = run.isAcross ? across : down;
    const half = (run.isAcross ? widths : heights)[line]! / 2;
    return middle[line]! + Math.sign(other - line) * half;
  };
  const lines = drawn.map((it) => {
    const spans = it.runs.map((run) => ({
      run,
      from: endOf(run, run.from, run.previous, run.to),
      to: endOf(run, run.to, run.next, run.from),
      at: along(run),
    }));
    const point = (run: Run, at: number): Point =>
      run.isAcross ? { x: at, y: along(run) } : { x: along(run), y: at };
    const [first] = spans;
    return {
      it,
      spans,
      points: [
        point(first!.run, first!.from),
        ...spans.slice(0, -1).map(({ run, to }) => point(run, to)),
        point(spans.at(-1)!.run, spans.at(-1)!.to),
      ],
      covers: spans.map(({ run, from, to, at }): Rect => {
        const [start, length] = [Math.min(from, to), Math.abs(to - from)];
        return run.isAcross
          ? { x: start, y: at - 3, width: length, height: 6 }
          : { x: at - 3, y: start, width: 6, height: length };
      }),
    };
  });

  const flagRoom = HERE.above + 1;
  const blocked = [
    ...boxes.map((box) =>
      box.flagAt === "top" ? grown(box, 4, flagRoom) : grown(box, 4, 4, flagRoom),
    ),
    ...lines.map(({ points }) => tipRoom(points.at(-1)!, points.at(-2)!)),
  ];
  const labels = new Map<string, Rect>();
  const rooms: Rect[] = [];
  /** Those whose words found no place, and those with a place on the line of another. */
  const missing: Drawn[] = [];
  const shared: Drawn[] = [];

  /** The places for its words along its lines, the best first. */
  const placesFor = (
    { it, spans }: (typeof lines)[number],
    { width, height, room }: LabelShape,
  ): { label: Rect; room: Rect; on: number }[] => {
    const covers = lines.flatMap((other) => (other.it === it ? [] : other.covers));
    return spans
      .flatMap(({ run, from, to, at }) => {
        const forward = Math.sign(to - from) || 1;
        const start = from + forward * (run.previous ? CORNER + 2 : 4);
        const end = to - forward * (run.next ? CORNER + 2 : TIP + 5);
        const half = (run.isAcross ? width : height) / 2;
        const [low, high] = [Math.min(start, end) + half, Math.max(start, end) - half];
        if (low > high) return [];
        const middle = (low + high) / 2;
        const steps = Math.floor((high - low) / 2 / STEP);
        return Array.from({ length: steps * 2 + 1 }, (_, index) => {
          const by = (index - steps) * STEP;
          const [x, y] = run.isAcross ? [middle + by, at] : [at, middle + by];
          const top = y - height / 2;
          const label = { x: x - width / 2, y: top, width, height };
          // On the line of another arrow they could be the words of either.
          const on = covers.filter((cover) => doTouch(cover, label)).length;
          return {
            label,
            on,
            room: {
              x: x - room.width / 2,
              y: top - room.above,
              width: room.width,
              height: height + room.above,
            },
            cost: on * 60 + Math.abs(by) * 0.2 + (run === it.home ? 0 : 20),
          };
        });
      })
      .filter(
        ({ room: { x, y, width: wide, height: high } }) =>
          x >= EDGE &&
          y >= 0 &&
          x + wide <= across.total - EDGE &&
          y + high <= down.total &&
          !blocked.some((other) => doTouch(other, { x, y, width: wide, height: high })),
      )
      .toSorted((one, other) => one.cost - other.cost);
  };
  // Those with the fewest places go first.
  const toPlace = lines
    .flatMap((line) => {
      const { shape } = line.it;
      return shape ? [{ ...line, shape, places: placesFor(line, shape) }] : [];
    })
    .toSorted((one, other) => one.places.length - other.places.length);
  for (const { it, shape, spans, places } of toPlace) {
    const free = places.find(({ room }) => !rooms.some((other) => doTouch(other, grown(room, 3))));
    if (free) {
      labels.set(it.key, free.label);
      rooms.push(free.room);
      if (free.on > 0) shared.push(it);
    } else {
      missing.push(it);
      // Better on something else than nowhere, should no round find it a place of its own.
      const { run, from, to, at } = spans.find((span) => span.run === it.home)!;
      const [x, y] = run.isAcross ? [(from + to) / 2, at] : [at, (from + to) / 2];
      const { width, height } = shape;
      labels.set(it.key, { x: x - width / 2, y: y - height / 2, width, height });
    }
  }

  const sizeOf = (lane: number): number =>
    (isTurned ? widths : heights)[lane * 2 + 1]! + 2 * LANE_PAD;
  return {
    missing,
    shared,
    layout: {
      isTurned,
      names: isTurned
        ? Math.max(...drawing.lanes.map((name, lane) => nameHeight(name, sizeOf(lane) - NAME_PAD)))
        : Math.max(...drawing.lanes.map((name) => wrapped(name, NAME_WIDTH).width)) + NAME_PAD,
      width: Math.ceil(across.total),
      height: Math.ceil(down.total),
      lanes: drawing.lanes.map((name, lane) => ({
        name,
        size: sizeOf(lane),
        start: (isTurned ? across : down).middle[lane * 2 + 1]! - sizeOf(lane) / 2,
      })),
      boxes,
      arrows: lines.map(({ it, points }) => {
        const [end, before] = [points.at(-1)!, points.at(-2)!];
        // The line stops where the tip begins, which would be blunt otherwise.
        const stop = {
          x: end.x - Math.sign(end.x - before.x) * TIP,
          y: end.y - Math.sign(end.y - before.y) * TIP,
        };
        return {
          key: it.key,
          arrow: it.arrow,
          line: lineThrough([...points.slice(0, -1), stop]),
          tip: tipAt(end, before),
          label: labels.get(it.key) ?? null,
        };
      }),
    },
  };
};
