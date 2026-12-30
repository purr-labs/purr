// Where the boxes and arrows of a flow go. Boxes stand in lanes and columns. Arrows run straight
// along the streets between them, or across a place without a box, and turn at right angles, so
// none passes through a box. The words of an arrow stand on its own line, on nothing else.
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
  /** The room the names of the lanes take, before everything else. */
  namesWidth: number;
  width: number;
  height: number;
  lanes: { name: string; y: number; height: number }[];
  boxes: PlacedBox[];
  arrows: PlacedArrow[];
}

/** How wide boxes, and the words of arrows, may get before they wrap. */
export interface FlowSize {
  box: number;
  label: number;
}

/** From the widest to the narrowest: the first that fits its room is the one to draw. */
export const FLOW_SIZES: readonly FlowSize[] = [
  { box: 176, label: 150 },
  { box: 148, label: 112 },
  { box: 124, label: 88 },
  { box: 104, label: 72 },
  { box: 92, label: 64 },
];

/* The room things take, in pixels, as the styles of a mark have it. */
const BOX_PAD_X = 10;
const BOX_PAD_Y = 7;
const WORDS_LINE = 16;
const SMALL_LINE = 13;
const CHIP_PAD_X = 6;
const CHIP_PAD_Y = 2;
const DOT = 18;
/** The words "you are here", which stand on the upper edge of a mark. */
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

/** What a route costs, in about the pixels it is long. */
const COST = {
  across: 80,
  down: 35,
  turn: 45,
  outside: 15,
  shared: 28,
  crossed: 30,
  side: 25,
  back: 130,
};

/** How much an arrow would rather not leave a box, or reach one, in this direction. */
const sideCost = (turn: Turn, from: Point, to: Point): number => {
  if (to.x === from.x) return turn === (to.y > from.y ? DOWN : UP) ? 0 : COST.side * 2;
  const ahead = to.x > from.x ? RIGHT : LEFT;
  if (turn === ahead) return 0;
  return turn === DOWN || turn === UP ? COST.side : COST.back;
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
  private readonly width: number;
  private readonly height: number;
  private readonly boxes: ReadonlySet<string>;

  constructor(columns: number, lanes: number, boxes: readonly Point[]) {
    this.width = columns * 2 + 1;
    this.height = lanes * 2 + 1;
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
      const isOutside =
        next.x === 0 || next.y === 0 || next.x === this.width - 1 || next.y === this.height - 1;
      open.push({
        at: next,
        turn,
        previous,
        cost:
          cost +
          (dy === 0 ? COST.across : COST.down) +
          (isOutside ? COST.outside : 0) +
          (isEnd ? sideCost(turn, from, to) : 0) +
          this.count(Streets.step(at, turn)) * COST.shared,
      });
    };
    for (const turn of TURNS) go(from, turn, sideCost(turn, from, to), null);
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

/** A place along a run, finer than its lines: the offset of the run it meets there counts too. */
const finely = (line: number, met: Run | null): number => line * 10_000 + (met?.offset ?? 0);
const endsOf = (run: Run): { at: number; side: number }[] => [
  {
    at: finely(run.from, run.previous),
    side: run.previous ? Math.sign(run.previous.from - run.line) : 0,
  },
  { at: finely(run.to, run.next), side: run.next ? Math.sign(run.next.to - run.line) : 0 },
];

/** How often two runs on one line cross when `first` is above, or left of, `second`. */
const crossings = (first: Run, second: Run): number => {
  const firstEnds = endsOf(first);
  const secondEnds = endsOf(second);
  const isIn = (at: number, [one, other]: { at: number }[]): boolean =>
    at > Math.min(one!.at, other!.at) && at < Math.max(one!.at, other!.at);
  return (
    firstEnds.filter(({ at, side }) => side > 0 && isIn(at, secondEnds)).length +
    secondEnds.filter(({ at, side }) => side < 0 && isIn(at, firstEnds)).length
  );
};

/** Runs that would lie on each other. Two that end at opposite sides of one box do not. */
const doMeet = (one: Run, other: Run, isBox: (at: number) => boolean): boolean => {
  const start = Math.max(Math.min(one.from, one.to), Math.min(other.from, other.to));
  const end = Math.min(Math.max(one.from, one.to), Math.max(other.from, other.to));
  return start < end || (start === end && !isBox(start));
};

/** Puts the runs of one line beside each other, and returns the room they take together. */
const spread = (runs: Run[], isBox: (at: number) => boolean): number => {
  for (let pass = 0, isMoved = true; isMoved && pass < runs.length; pass += 1) {
    isMoved = false;
    for (let index = 1; index < runs.length; index += 1) {
      const [one, other] = [runs[index - 1]!, runs[index]!];
      if (crossings(other, one) < crossings(one, other)) {
        runs[index - 1] = other;
        runs[index] = one;
        isMoved = true;
      }
    }
  }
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

/** The ways to write what stands on an arrow, the best first: in one line where the line is long. */
const labelShapes = ({ text, at }: WalkArrow, most: number, isLong: boolean): LabelShape[] => {
  if (text === undefined) {
    return at ? [{ width: DOT, height: DOT, room: { width: HERE.width, above: 0 } }] : [];
  }
  const padX = CHIP_PAD_X + 1;
  const padY = CHIP_PAD_Y + 1;
  const inOne = widthFor(text, 1, SMALL_PX);
  const widths = [isLong ? inOne : most, inOne, widthFor(text, 2, SMALL_PX), most];
  const shapes = widths.map((width) => {
    const room = wrapped(text, width, SMALL_PX);
    const shape = {
      width: Math.max(room.width + 2 * padX, at ? DOT : 0),
      height: room.lines * SMALL_LINE + 2 * padY,
    };
    return {
      ...shape,
      room: {
        width: at ? Math.max(shape.width, HERE.width) : shape.width,
        above: at ? HERE.above : 0,
      },
    };
  });
  return shapes.filter(
    (shape, index) => shapes.findIndex((other) => other.width === shape.width) === index,
  );
};

const doTouch = (one: Rect, other: Rect): boolean =>
  one.x < other.x + other.width &&
  other.x < one.x + one.width &&
  one.y < other.y + other.height &&
  other.y < one.y + one.height;

const grown = ({ x, y, width, height }: Rect, by: number, above = by): Rect => ({
  x: x - by,
  y: y - above,
  width: width + 2 * by,
  height: height + by + above,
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
  shapes: LabelShape[];
  /** The run its words go on, if they can. */
  home: Run | null;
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

/** How often streets are widened for words that found no free place. */
const ROUNDS = 24;

export const flowLayout = (drawing: FlowDrawing, size: FlowSize): FlowLayout => {
  const { lanes } = drawing;
  const inOrder = flowInOrder(drawing);
  const columns = [...new Set(drawing.boxes.map(({ column }) => column))].toSorted(
    (one, other) => one - other,
  );
  const spotOf = (box: WalkBox): Point => ({
    x: columns.indexOf(box.column) * 2 + 1,
    y: box.lane * 2 + 1,
  });
  const spots = new Map(drawing.boxes.map((box) => [box.id, spotOf(box)]));
  const streets = new Streets(columns.length, lanes.length, [...spots.values()]);

  // The shortest arrows choose first: a long one has more ways to go.
  const far = ({ from, to }: WalkArrow): number => {
    const [one, other] = [spots.get(from)!, spots.get(to)!];
    return Math.abs(one.x - other.x) * 2 + Math.abs(one.y - other.y);
  };
  const drawn: Drawn[] = inOrder
    .flatMap(({ arrows }) => arrows)
    .filter(({ arrow }) => spots.has(arrow.to))
    .toSorted((one, other) => far(one.arrow) - far(other.arrow))
    .map(({ key, arrow }) => {
      const runs = runsOf(streets.route(spots.get(arrow.from)!, spots.get(arrow.to)!));
      const length = (run: Run): number =>
        Math.abs(run.to - run.from) * (run.isAcross ? COST.across : COST.down);
      const home = runs.toSorted((one, other) => length(other) - length(one))[0]!;
      const shapes = labelShapes(
        arrow,
        size.label,
        home.isAcross && Math.abs(home.to - home.from) > 2,
      );
      return { key, arrow, runs, shapes, home: shapes.length > 0 ? home : null };
    });
  for (const { home, shapes } of drawn) {
    if (home?.isAcross && shapes[0])
      home.size = Math.max(TRACK, shapes[0].height + shapes[0].room.above + 6);
  }

  const widths = Array.from({ length: columns.length * 2 + 1 }, () => 0);
  const heights = Array.from({ length: lanes.length * 2 + 1 }, () => 0);
  const runs = drawn.flatMap((it) => it.runs);
  const spreadAll = (isAcross: boolean, sizes: number[]): void => {
    for (const line of sizes.keys()) {
      const its = runs.filter((run) => run.isAcross === isAcross && run.line === line);
      sizes[line] = spread(its, (at) =>
        isAcross ? streets.isBox(at, line) : streets.isBox(line, at),
      );
    }
  };
  // Which run goes first on one line depends on where those across it went, and the other way round.
  for (let pass = 0; pass < 3; pass += 1) {
    spreadAll(false, widths);
    spreadAll(true, heights);
  }

  const columnWidths = columns.map((column, index) =>
    Math.max(
      widths[index * 2 + 1]! + 24,
      // Words on an arrow from lane to lane are not wider than the boxes at its ends.
      ...drawn
        .filter(({ home }) => home && !home.isAcross && home.line === index * 2 + 1)
        .map(({ shapes }) => shapes[0]!.room.width),
      ...drawing.boxes.filter((box) => box.column === column).map((box) => boxWidth(box, size.box)),
    ),
  );
  for (const [index, width] of columnWidths.entries()) widths[index * 2 + 1] = width;
  for (const [index, name] of lanes.entries()) {
    const row = index * 2 + 1;
    heights[row] = Math.max(
      heights[row]! + 14,
      laneHeight(name),
      ...drawing.boxes
        .filter(({ lane }) => lane === index)
        .map((box) => boxHeight(box, columnWidths[columns.indexOf(box.column)]!)),
    );
  }
  for (let line = 0; line < widths.length; line += 2) {
    const isOuter = line === 0 || line === widths.length - 1;
    const taken = widths[line]!;
    widths[line] = isOuter && taken === 0 ? EDGE + 4 : Math.max(30, taken + 2 * STREET_PAD_X);
  }
  for (let line = 0; line < heights.length; line += 2) {
    const isOuter = line === 0 || line === heights.length - 1;
    const taken = heights[line]!;
    heights[line] = isOuter && taken === 0 ? 14 : Math.max(26, taken + 2 * STREET_PAD_Y);
  }
  // Words on a line down a street, or between two boxes side by side, need the street that wide.
  for (const { home, shapes } of drawn) {
    if (!home || !shapes[0]) continue;
    const need = shapes[0].room.width;
    if (!home.isAcross && home.line % 2 === 0) {
      widths[home.line] = Math.max(widths[home.line]!, need + 12);
    } else if (home.isAcross && Math.abs(home.to - home.from) === 2) {
      const street = (home.to + home.from) / 2;
      if (street % 2 === 0) widths[street] = Math.max(widths[street]!, need + TIP + 20);
    }
  }

  let best: { layout: FlowLayout; missing: number } | null = null;
  for (let round = 0; round < ROUNDS; round += 1) {
    const { layout, missing } = place(drawing, columns, drawn, widths, heights);
    if (best === null || missing.length < best.missing) best = { layout, missing: missing.length };
    if (missing.length === 0) break;
    // More room beside its lines and along them.
    for (const run of missing.flatMap((it) => it.runs)) {
      const [beside, streetsAlong] = run.isAcross ? [heights, widths] : [widths, heights];
      const [more, moreAlong] = run.isAcross ? [6, 14] : [14, 6];
      beside[run.line]! += more;
      for (let line = Math.min(run.from, run.to); line <= Math.max(run.from, run.to); line += 1) {
        if (line % 2 === 0) streetsAlong[line]! += moreAlong;
      }
    }
  }
  return best!.layout;
};

/** How wide the name of a lane gets before it wraps, and the room beside it. */
const NAME_WIDTH = 84;
const NAME_PAD = 16;
const laneHeight = (name: string): number => wrapped(name, NAME_WIDTH).lines * WORDS_LINE + 8;

/** Puts everything where the sizes of the lines say, and the words where they are free. */
const place = (
  drawing: FlowDrawing,
  columns: readonly number[],
  drawn: readonly Drawn[],
  widths: readonly number[],
  heights: readonly number[],
): { layout: FlowLayout; missing: Drawn[] } => {
  const across = placeLines(widths);
  const down = placeLines(heights);
  const boxAt = (x: number, y: number): Rect => ({
    x: across.middle[x]! - widths[x]! / 2,
    y: down.middle[y]! - heights[y]! / 2,
    width: widths[x]!,
    height: heights[y]!,
  });
  const boxes: PlacedBox[] = drawing.boxes.map((box) => ({
    key: `box:${box.id}`,
    box,
    ...boxAt(columns.indexOf(box.column) * 2 + 1, box.lane * 2 + 1),
  }));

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
          ? { x: start, y: at - 2, width: length, height: 4 }
          : { x: at - 2, y: start, width: 4, height: length };
      }),
    };
  });

  const canvas = { x: EDGE, y: 0, width: across.total - 2 * EDGE, height: down.total };
  const blocked = boxes.map((box) => grown(box, 4, HERE.above + 1));
  const labels = new Map<string, Rect>();
  const rooms: Rect[] = [];
  const missing: Drawn[] = [];

  const placesFor = ({ it, spans }: (typeof lines)[number]) =>
    spans.flatMap(({ run, from, to, at }) => {
      const isLast = run.next === null;
      const isFirst = run.previous === null;
      const forward = Math.sign(to - from) || 1;
      const start = from + forward * (isFirst ? 4 : CORNER + 2);
      const end = to - forward * (isLast ? TIP + 5 : CORNER + 2);
      return it.shapes.flatMap((shape, rank) => {
        const half = (run.isAcross ? shape.width : shape.height) / 2;
        const [low, high] = [Math.min(start, end) + half, Math.max(start, end) - half];
        if (low > high) return [];
        const middle = (low + high) / 2;
        const steps = Math.floor((high - low) / 2 / 6);
        return Array.from({ length: steps * 2 + 1 }, (_, index) => {
          const by = (index % 2 === 0 ? 1 : -1) * Math.ceil(index / 2) * 6;
          const center = run.isAcross ? { x: middle + by, y: at } : { x: at, y: middle + by };
          const label = {
            x: center.x - shape.width / 2,
            y: center.y - shape.height / 2,
            width: shape.width,
            height: shape.height,
          };
          const room = {
            x: center.x - shape.room.width / 2,
            y: label.y - shape.room.above,
            width: shape.room.width,
            height: shape.height + shape.room.above,
          };
          const covered = lines
            .filter((other) => other.it !== it)
            .flatMap(({ covers }) => covers)
            .filter((cover) => doTouch(cover, grown(label, 1))).length;
          return {
            label,
            room,
            cost: covered * 60 + Math.abs(by) * 0.2 + rank * 8 + (run === it.home ? 0 : 20),
          };
        }).filter(
          ({ room }) =>
            room.x >= canvas.x &&
            room.y >= canvas.y &&
            room.x + room.width <= canvas.x + canvas.width &&
            room.y + room.height <= canvas.height &&
            !blocked.some((box) => doTouch(box, room)),
        );
      });
    });
  // Those with the fewest places go first.
  for (const { it, places } of lines
    .filter(({ it: { shapes } }) => shapes.length > 0)
    .map((line) => ({ it: line.it, places: placesFor(line) }))
    .toSorted((one, other) => one.places.length - other.places.length)) {
    const free = places
      .filter(({ room }) => !rooms.some((other) => doTouch(other, grown(room, 3))))
      .toSorted((one, other) => one.cost - other.cost)[0];
    if (free) {
      labels.set(it.key, free.label);
      rooms.push(free.room);
    } else {
      missing.push(it);
      // Better on something else than nowhere, should no round find it a place of its own.
      const { spans } = lines.find((line) => line.it === it)!;
      const home = spans.find(({ run }) => run === it.home) ?? spans[0]!;
      const middle = (home.from + home.to) / 2;
      const { width, height } = it.shapes[0]!;
      const [x, y] = home.run.isAcross ? [middle, home.at] : [home.at, middle];
      labels.set(it.key, { x: x - width / 2, y: y - height / 2, width, height });
    }
  }

  return {
    missing,
    layout: {
      namesWidth:
        Math.max(...drawing.lanes.map((name) => wrapped(name, NAME_WIDTH).width)) + NAME_PAD,
      width: Math.ceil(across.total),
      height: Math.ceil(down.total),
      lanes: drawing.lanes.map((name, index) => {
        const { y, height } = boxAt(0, index * 2 + 1);
        return { name, y: y - 9, height: height + 18 };
      }),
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
