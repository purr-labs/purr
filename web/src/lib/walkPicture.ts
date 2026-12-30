// What a picture of a walkthrough is made of, and where its marks go. Everything here works from
// the picture alone: nothing on the page is measured. The routes of a flow are in walkFlow.ts.
import type {
  WalkArrow,
  WalkDrawing,
  WalkMark,
  WalkPicture,
  WalkPlace,
  WalkWhen,
} from "@purr/api-types";

/** What can be drawn, and opened, in a picture. */
export type PictureMark = WalkMark | WalkArrow;

/**
 * Where the reader is, for one mark: `here` is the mark of the lines on screen, `inFile` another
 * one of the same file, `done` one whose lines are all reviewed.
 */
export type MarkState = "here" | "inFile" | "done" | "none";

export interface KeyedMark<Mark extends PictureMark = PictureMark> {
  /** The same for the same mark, whenever the picture is drawn. */
  key: string;
  mark: Mark;
}

type DrawingOf<Kind extends WalkDrawing["kind"]> = Extract<WalkDrawing, { kind: Kind }>;
export type TimeDrawing = DrawingOf<"timeline">;
export type TableDrawing = DrawingOf<"table">;
export type FlowDrawing = DrawingOf<"flow">;
export type StripDrawing = DrawingOf<"strips">;

/* ------------------------------------------------------------- reading order */

const WHENS: readonly WalkWhen[] = ["both", "before", "now"];
const byWhen = (one: WalkWhen, other: WalkWhen): number =>
  WHENS.indexOf(one) - WHENS.indexOf(other);

/** The spans as time goes by, and from the top lane down where several start together. */
const spansInOrder = ({ spans }: TimeDrawing) =>
  spans
    .map((mark, index) => ({ key: `span:${String(index)}`, mark }))
    .toSorted(
      ({ mark: one }, { mark: other }) =>
        one.start - other.start || one.lane - other.lane || byWhen(one.when, other.when),
    );

/** Each box from left to right, with the arrows that leave it right after it. */
export const flowInOrder = ({ boxes, arrows }: FlowDrawing) =>
  boxes
    .toSorted((one, other) => one.column - other.column || one.lane - other.lane)
    .map((box) => ({
      key: `box:${box.id}`,
      box,
      arrows: arrows
        .map((arrow, index) => ({ key: `arrow:${String(index)}`, arrow }))
        .filter(({ arrow }) => arrow.from === box.id),
    }));

/** Every mark of `picture`, those that open nothing too, in the order they are read in. */
export const marksOf = ({ drawing }: WalkPicture): KeyedMark[] => {
  switch (drawing.kind) {
    case "timeline":
      return spansInOrder(drawing);
    case "table":
      return drawing.rows.flatMap((row, y) =>
        row.map((mark, x) => ({ key: `cell:${String(y)}:${String(x)}`, mark })),
      );
    case "flow":
      return flowInOrder(drawing).flatMap(({ key, box, arrows }) => [
        { key, mark: box },
        ...arrows.map((it) => ({ key: it.key, mark: it.arrow })),
      ]);
    default:
      return drawing.strips.flatMap(({ cells }, y) =>
        cells.map((mark, x) => ({ key: `cell:${String(y)}:${String(x)}`, mark })),
      );
  }
};

/* ------------------------------------------------------------- where the reader is */

/** How far the middles of two places are apart, or null when they have no line in common. */
const apart = (one: WalkPlace, other: WalkPlace): number | null =>
  one.path === other.path && one.side === other.side && one.from <= other.to && other.from <= one.to
    ? Math.abs(one.from + one.to - other.from - other.to) / 2
    : null;

const linesOf = (mark: PictureMark): number =>
  (mark.at ?? []).reduce((sum, { from, to }) => sum + to - from + 1, 0);

/**
 * The mark of the lines on screen. Of several, the one whose middle is closest to the middle of
 * what is on screen, then the one with the fewest lines: it says more about where the reader is.
 */
const markHere = (picture: WalkPicture, onScreen: readonly WalkPlace[]): PictureMark | null =>
  marksOf(picture)
    .flatMap(({ mark }) => {
      const near = (mark.at ?? []).flatMap((place) =>
        onScreen.flatMap((shown) => apart(place, shown) ?? []),
      );
      return near.length > 0 ? [{ mark, distance: Math.min(...near), lines: linesOf(mark) }] : [];
    })
    .toSorted((one, other) => one.distance - other.distance || one.lines - other.lines)[0]?.mark ??
  null;

const isInFiles = (mark: PictureMark, places: readonly WalkPlace[]): boolean =>
  mark.at?.some(({ path }) => places.some((shown) => shown.path === path)) ?? false;

/** The state of each mark that opens code, given the lines on screen. */
export const statesOf = (
  picture: WalkPicture,
  onScreen: readonly WalkPlace[],
  isReviewed: (place: WalkPlace) => boolean,
): Map<PictureMark, MarkState> => {
  const here = markHere(picture, onScreen);
  return new Map(
    marksOf(picture)
      .filter(({ mark }) => mark.at !== undefined)
      .map(({ mark }) => [
        mark,
        mark === here
          ? "here"
          : mark.at?.every(isReviewed)
            ? "done"
            : isInFiles(mark, onScreen)
              ? "inFile"
              : "none",
      ]),
  );
};

/** The words of a mark; an arrow without any is named by its two ends. */
export const wordsOf = (picture: WalkPicture, mark: PictureMark): string => {
  if (!("from" in mark)) return mark.text;
  const { drawing } = picture;
  const nameOf = (id: string): string =>
    (drawing.kind === "flow" && drawing.boxes.find((box) => box.id === id)?.text) || id;
  return mark.text ?? `${nameOf(mark.from)} to ${nameOf(mark.to)}`;
};

/**
 * What the picture calls the lines on screen, else the first thing it says of their file. Null when
 * the file has no place in it.
 */
export const placeNameOf = (
  picture: WalkPicture,
  onScreen: readonly WalkPlace[],
): string | null => {
  const mark =
    markHere(picture, onScreen) ??
    marksOf(picture).find((it) => isInFiles(it.mark, onScreen))?.mark;
  return mark ? wordsOf(picture, mark) : null;
};

/* ------------------------------------------------------------- room for words */

/** Letters that take their own line break, as wide as they are high. */
const WIDE = /[\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\uff00-\uff60]/u;

/** The room of a letter, in parts of the font's size: a little more than wide system fonts need. */
const letterRoom = (letter: string): number => {
  if (/[ijl.,:;'|! ]/.test(letter)) return 0.36;
  if (/[frtI()[\]{}\-/\\"`]/.test(letter)) return 0.47;
  if (/[mwMW@%]/.test(letter)) return 1;
  if (/[A-Z&<>=+~#]/.test(letter)) return 0.8;
  if (letter > "\uffff") return 1.4;
  return WIDE.test(letter) ? 1.05 : 0.65;
};

/** The font sizes of a picture's words, in pixels. */
export const WORDS_PX = 12;
export const SMALL_PX = 11;

const roomOf = (text: string, fontPx: number): number => {
  let room = 0;
  for (const letter of text) room += letterRoom(letter);
  return room * fontPx;
};

/** What stays together when a text is wrapped: words, and the names in a path. */
const piecesOf = (text: string): string[] =>
  text
    .split(/\s+/)
    .flatMap((word) => word.split(/(?<=[/\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\uff00-\uff60])/u))
    .filter((word) => word !== "");

export interface TextRoom {
  width: number;
  lines: number;
}

/** The room `text` takes when wrapped at `width`, never less than its longest word. */
export const wrapped = (text: string, width: number, fontPx = WORDS_PX): TextRoom => {
  const words = piecesOf(text).map((word) => roomOf(word, fontPx));
  const most = Math.max(width, ...words);
  const space = letterRoom(" ") * fontPx;
  let lines = 1;
  let line = 0;
  let widest = 0;
  for (const word of words) {
    if (line > 0 && line + space + word > most) {
      lines += 1;
      line = word;
    } else line += (line > 0 ? space : 0) + word;
    widest = Math.max(widest, line);
  }
  return { width: Math.ceil(widest), lines };
};

/** The least width at which `text` takes at most `lines` lines. */
export const widthFor = (text: string, lines: number, fontPx = WORDS_PX): number => {
  let width = wrapped(text, 0, fontPx).width;
  while (wrapped(text, width, fontPx).lines > lines) width += 4;
  return width;
};

/* ------------------------------------------------------------- time and strips */

export interface PictureRow {
  /** What stands before the row; empty in the second row of a lane. */
  name: string;
  /** Set where the row is not true both before the change and now. */
  when: "before" | "now" | null;
  /** The lane or strip it belongs to. */
  lane: number;
}

export interface RowMark extends KeyedMark<WalkMark> {
  row: number;
  /** 2 in a lane with a row for before and one for now, when it is so in both. */
  rows: number;
  /** The columns it goes from and to. */
  from: number;
  to: number;
  /** What stands beside it on screen, for who cannot see that: its lane, or its strip and size. */
  context: string;
  when: WalkWhen;
}

/** Marks in rows over columns they share, so that what starts together stands together. */
export interface RowsLayout {
  /** Where a column starts, on the picture's own scale, and last where it ends. */
  edges: number[];
  rows: PictureRow[];
  marks: RowMark[];
}

/** Edges closer than this part of the whole are one: fractions add up a little off. */
const SAME_EDGE = 1e-13;

const edgesOf = (values: readonly number[]): number[] => {
  const sorted = values.toSorted((one, other) => one - other);
  const near = (sorted.at(-1) ?? 0) * SAME_EDGE;
  return sorted.filter((value, index) => index === 0 || value - sorted[index - 1]! > near);
};

const edgeAt = (edges: readonly number[], value: number): number =>
  edges.reduce(
    (best, edge, index) => (Math.abs(edge - value) < Math.abs(edges[best]! - value) ? index : best),
    0,
  );

export const timeLayout = (drawing: TimeDrawing): RowsLayout => {
  const { lanes, spans } = drawing;
  const edges = edgesOf([0, 8, ...spans.flatMap(({ start, end }) => [start, end])]);
  const firstRow: number[] = [];
  const rows: PictureRow[] = [];
  for (const [lane, name] of lanes.entries()) {
    const whens = new Set(spans.filter((span) => span.lane === lane).map((span) => span.when));
    firstRow.push(rows.length);
    // What is so in only one of them gets both rows as well when the rest of its lane is so in
    // both: the empty place in the other row is what changed.
    if (whens.size > 1) {
      rows.push({ name, when: "before", lane }, { name: "", when: "now", lane });
    } else {
      const [only] = whens;
      rows.push({ name, when: only === "before" || only === "now" ? only : null, lane });
    }
  }
  return {
    edges,
    rows,
    marks: spansInOrder(drawing).map(({ key, mark }) => {
      const first = firstRow[mark.lane]!;
      const isDouble = rows[first + 1]?.lane === mark.lane;
      return {
        key,
        mark,
        row: first + (isDouble && mark.when === "now" ? 1 : 0),
        rows: isDouble && mark.when === "both" ? 2 : 1,
        from: edgeAt(edges, mark.start),
        to: edgeAt(edges, mark.end),
        context: lanes[mark.lane]!,
        when: mark.when,
      };
    }),
  };
};

/** A size, with at most two digits after the point. */
export const countOf = (size: number): string =>
  size.toLocaleString("en-US", { maximumFractionDigits: 2 });

export const stripLayout = ({ strips, unit }: StripDrawing): RowsLayout => {
  const placed = strips.map(({ cells }) => {
    let end = 0;
    return cells.map((mark) => {
      const start = end;
      end += mark.size;
      return { mark, start, end };
    });
  });
  const edges = edgesOf([0, ...placed.flat().map(({ end }) => end)]);
  return {
    edges,
    rows: strips.map(({ name, when }, lane) => ({
      name,
      when: when === "both" ? null : when,
      lane,
    })),
    marks: placed.flatMap((cells, row) =>
      cells.map(({ mark, start, end }, index) => ({
        key: `cell:${String(row)}:${String(index)}`,
        mark,
        row,
        rows: 1,
        from: edgeAt(edges, start),
        to: edgeAt(edges, end),
        context: `${strips[row]!.name}, ${countOf(mark.size)} ${unit}`,
        when: strips[row]!.when,
      })),
    ),
  };
};
