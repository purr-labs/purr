// What a picture of a walkthrough is made of, and where its marks go. Everything here works from
// the picture alone: nothing on the page is measured. The routes of a flow are in walkFlow.ts.
import type {
  WalkArrow,
  WalkDrawing,
  WalkMark,
  WalkPicture,
  WalkPlace,
  WalkSpan,
  WalkWhen,
} from "@purr/api-types";

/** What can be drawn, and opened, in a picture. */
export type PictureMark = WalkMark | WalkArrow;

/**
 * Where the reader is, for one mark: `here` is the mark of the lines on screen, `tested` that of
 * what the test on screen checks, `inFile` another one of the same file, `done` one whose lines are
 * all reviewed.
 */
export type MarkState = "here" | "tested" | "inFile" | "done" | "none";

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

/** `picture` as it is drawn, with nothing in it that opens code. */
export const withoutPlaces = (picture: WalkPicture): WalkPicture => {
  const flat = <Mark extends PictureMark>(mark: Mark): Mark => ({ ...mark, at: undefined });
  const { drawing } = picture;
  switch (drawing.kind) {
    case "timeline":
      return { ...picture, drawing: { ...drawing, spans: drawing.spans.map(flat) } };
    case "table":
      return {
        ...picture,
        drawing: { ...drawing, rows: drawing.rows.map((row) => row.map(flat)) },
      };
    case "flow": {
      const [boxes, arrows] = [drawing.boxes.map(flat), drawing.arrows.map(flat)];
      return { ...picture, drawing: { ...drawing, boxes, arrows } };
    }
    default: {
      const strips = drawing.strips.map((strip) => ({ ...strip, cells: strip.cells.map(flat) }));
      return { ...picture, drawing: { ...drawing, strips } };
    }
  }
};

/* ------------------------------------------------------------- where the reader is */

/** Lines on screen; `middle` is the one in the middle of it, where that is not theirs. */
export interface ShownPlace extends WalkPlace {
  middle?: number;
}

/** Something that says where the reader is; with the key of the mark they came from, if by one. */
export interface ShownLines {
  at: readonly ShownPlace[];
  mark?: string | undefined;
}

/** What the reader has before them in one file. */
export interface Shown {
  /** Its names, before the change and after it. */
  paths: readonly string[];
  /**
   * What says where in it they are, the surest first: the next one counts where that has no mark.
   * All of it is on screen. None while that is not known.
   */
  lines: readonly ShownLines[];
  /** What it checks, where it is a test. */
  checks?: readonly WalkPlace[] | undefined;
}

/** How far `place` is from the middle of `shown`, or null when they have no line in common. */
const apart = (place: WalkPlace, shown: ShownPlace): number | null => {
  const isOnScreen =
    place.path === shown.path &&
    place.side === shown.side &&
    place.from <= shown.to &&
    shown.from <= place.to;
  if (!isOnScreen) return null;
  // The very lines, as when a mark was clicked.
  if (place.from === shown.from && place.to === shown.to) return -1;
  const middle = shown.middle ?? (shown.from + shown.to) / 2;
  return Math.max(0, place.from - middle, middle - place.to);
};

const linesOf = (mark: PictureMark): number =>
  (mark.at ?? []).reduce((sum, { from, to }) => sum + to - from + 1, 0);

/**
 * The mark of the lines on screen: the one the reader came from, else the one closest to the
 * middle, and of several there the one with the fewest lines, which says more about where they are.
 */
const markOf = (picture: WalkPicture, { at, mark: from }: ShownLines): PictureMark | null => {
  const marks = marksOf(picture).flatMap(({ key, mark }) => {
    const near = (mark.at ?? []).flatMap((place) =>
      at.flatMap((shown) => apart(place, shown) ?? []),
    );
    return near.length > 0
      ? [{ mark, isFrom: key === from, distance: Math.min(...near), lines: linesOf(mark) }]
      : [];
  });
  return (
    marks.find(({ isFrom }) => isFrom)?.mark ??
    marks.toSorted((one, other) => one.distance - other.distance || one.lines - other.lines)[0]
      ?.mark ??
    null
  );
};

const markHere = (picture: WalkPicture, { lines }: Shown): PictureMark | null => {
  for (const each of lines) {
    const mark = markOf(picture, each);
    if (mark !== null) return mark;
  }
  return null;
};

const isInFile = (mark: PictureMark, { paths }: Shown): boolean =>
  mark.at?.some(({ path }) => paths.includes(path)) ?? false;

/** What a picture has of what is on screen: the lines there, only their file, or what it checks. */
export interface Relation {
  how: "here" | "file" | "test";
  mark: PictureMark;
}

/** The mark that says the most of `shown`; null when the picture has none for its file. */
export const relationOf = (picture: WalkPicture, shown: Shown): Relation | null => {
  const here = markHere(picture, shown);
  if (here !== null) return { how: "here", mark: here };
  const inFile = marksOf(picture).find(({ mark }) => isInFile(mark, shown))?.mark;
  if (inFile !== undefined) return { how: "file", mark: inFile };
  const checked = markHere(picture, {
    paths: [],
    lines: (shown.checks ?? []).map((at) => ({ at: [at] })),
  });
  return checked && { how: "test", mark: checked };
};

/** The state of each mark that opens code, for what is on screen. */
export const statesOf = (
  picture: WalkPicture,
  shown: Shown,
  isReviewed: (place: WalkPlace) => boolean,
): Map<PictureMark, MarkState> => {
  const relation = relationOf(picture, shown);
  const stateOf = (mark: PictureMark): MarkState => {
    if (mark === relation?.mark && relation.how !== "file") {
      return relation.how === "here" ? "here" : "tested";
    }
    if (mark.at?.every(isReviewed)) return "done";
    return isInFile(mark, shown) ? "inFile" : "none";
  };
  return new Map(
    marksOf(picture).flatMap(({ mark }) => (mark.at === undefined ? [] : [[mark, stateOf(mark)]])),
  );
};

/** The number of a row or column whose name is not its own, or is empty. */
const numberOf = (what: "row" | "column", names: readonly string[], index: number) => {
  const name = names[index] ?? "";
  return name !== "" && names.indexOf(name) === names.lastIndexOf(name)
    ? null
    : `${what} ${String(index + 1)}`;
};

/**
 * What a cell of a table is about, for who does not see its row and column: those with the same
 * words, or with none, are told apart by their number.
 */
export const cellContext = ({ columns, rows }: TableDrawing, y: number, x: number): string => {
  const starts = rows.map(([first]) => first?.text.trim() ?? "");
  const heads = columns.map((column) => column.trim());
  const start = x > 0 ? starts[y] : null;
  return [start, numberOf("row", starts, y), heads[x], numberOf("column", heads, x)]
    .filter(Boolean)
    .join(", ");
};

/** The words of a mark; an arrow without any is named by its two ends, a cell by its place. */
export const wordsOf = (picture: WalkPicture, mark: PictureMark): string => {
  const { drawing } = picture;
  if (!("from" in mark)) {
    if (mark.text !== "" || drawing.kind !== "table") return mark.text;
    const y = drawing.rows.findIndex((row) => row.includes(mark));
    return cellContext(drawing, y, drawing.rows[y]?.indexOf(mark) ?? 0);
  }
  const nameOf = (id: string): string =>
    (drawing.kind === "flow" && drawing.boxes.find((box) => box.id === id)?.text) || id;
  return mark.text ?? `${nameOf(mark.from)} to ${nameOf(mark.to)}`;
};

export const lineWords = ({ from, to }: WalkPlace): string =>
  from === to ? `line ${String(from)}` : `lines ${String(from)} to ${String(to)}`;

/** `place` in words: its file, its lines, and the side they are on where that is not the present. */
export const placeWords = (place: WalkPlace): string =>
  `${place.path}, ${lineWords(place)}${place.side === "before" ? ", before the change" : ""}`;

/** The only place that an arrow opens; null for one with both of its ends, or with none. */
export const onlyPlaceOf = (mark: PictureMark): WalkPlace | null => {
  const [place, other] = mark.at ?? [];
  return "from" in mark && place !== undefined && other === undefined ? place : null;
};

/* ------------------------------------------------------------- room for words */

/** Letters that take their own line break: Chinese, Japanese and Korean ones, emoji and signs. */
const WIDE =
  /[\u1100-\u11ff\u2190-\u2bff\u2e80-\ud7ff\uf900-\ufaff\uff00-\uff60\u{20000}-\u{3fffd}]|\ufe0f|\p{Emoji_Presentation}/u;

/** The room of a letter, in parts of the font's size: a little more than wide system fonts need. */
const letterRoom = (letter: string): number => {
  if (/[ijl.,:;'|! ]/.test(letter)) return 0.36;
  if (/[frtI()[\]{}\-/\\"`]/.test(letter)) return 0.47;
  if (/[mwMW@%]/.test(letter)) return 1;
  if (/[A-Z&<>=+~#]/.test(letter)) return 0.8;
  // What needs two units of a string: emoji and rare letters, some wider than they are high.
  if (letter.length > 1) return 1.4;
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

/** Letters as they are read: a letter with its accents, a joined emoji, a flag. */
const LETTERS = new Intl.Segmenter("en", { granularity: "grapheme" });
/** No line ends with these, nor starts with those: they belong to the letter beside them. */
const OPENING = /^[（［｛「『【〈《〔]/u;
const CLOSING =
  /^[）］｝」』】〉》〕、。，．：；！？・ー々ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ]/u;

/**
 * `text` cut wherever it may go on in a new line but for its spaces, as it is measured and drawn:
 * after each name of a path, and between letters that take their own break.
 */
export const breaksIn = (text: string): string[] => {
  const pieces = [""];
  let mayBreak = false;
  for (const { segment } of LETTERS.segment(text)) {
    if (mayBreak && !CLOSING.test(segment)) pieces.push(segment);
    else pieces[pieces.length - 1] += segment;
    mayBreak = segment === "/" || (WIDE.test(segment) && !OPENING.test(segment));
  }
  return pieces;
};

/** What stays together when a text is wrapped: words, and the names in a path. */
const piecesOf = (text: string): string[] =>
  text
    .split(/\s+/)
    .flatMap(breaksIn)
    .filter((word) => word !== "");

export interface TextRoom {
  width: number;
  lines: number;
}

/** The room of `words`, each as wide as it says, when wrapped at `width`. */
const wrappedWords = (words: readonly number[], width: number, fontPx: number): TextRoom => {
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

const wordRooms = (text: string, fontPx: number): number[] =>
  piecesOf(text).map((word) => roomOf(word, fontPx));

/** The room `text` takes when wrapped at `width`, never less than its longest word. */
export const wrapped = (text: string, width: number, fontPx = WORDS_PX): TextRoom =>
  wrappedWords(wordRooms(text, fontPx), width, fontPx);

/** The least width at which `text` takes at most `lines` lines. */
export const widthFor = (text: string, lines: number, fontPx = WORDS_PX): number => {
  const words = wordRooms(text, fontPx);
  let { width } = wrappedWords(words, 0, fontPx);
  while (wrappedWords(words, width, fontPx).lines > lines) width += 4;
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
  /** What its place says on screen, for who cannot see that: its lane or strip, and when it is so. */
  context: string;
  /** What stands under its words: the size of a cell. */
  note?: string;
}

/** Marks in rows over columns they share, so that what starts together stands together. */
export interface RowsLayout {
  /** How much of the whole each column is. */
  columns: number[];
  rows: PictureRow[];
  marks: RowMark[];
}

/**
 * When `span` ends. The server lets it reach a hair into the next one of its row, as sums of
 * fractions do: they touch, so it ends where that one starts.
 */
const endOf = (span: WalkSpan, spans: readonly WalkSpan[]): number =>
  Math.min(
    span.end,
    ...spans
      .filter(
        ({ lane, when, start }) =>
          lane === span.lane &&
          (when === span.when || when === "both" || span.when === "both") &&
          start > span.start,
      )
      .map(({ start }) => start),
  );

export const timeLayout = (drawing: TimeDrawing): RowsLayout => {
  const { lanes, spans } = drawing;
  const ends = new Map(spans.map((span) => [span, endOf(span, spans)]));
  const edges = [...new Set([0, 8, ...spans.map(({ start }) => start), ...ends.values()])].toSorted(
    (one, other) => one - other,
  );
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
    columns: edges.slice(1).map((edge, index) => (edge - edges[index]!) / 8),
    rows,
    marks: spansInOrder(drawing).map(({ key, mark }) => {
      const first = firstRow[mark.lane]!;
      const isDouble = rows[first + 1]?.lane === mark.lane;
      const [from, to] = [edges.indexOf(mark.start), edges.indexOf(ends.get(mark)!)];
      const when = mark.when !== "both" ? mark.when : isDouble ? "before and now" : null;
      // Everything that starts or ends has a number, so that what overlaps can be heard.
      const time = `time ${String(from + 1)} to ${String(to + 1)}`;
      return {
        key,
        mark,
        row: first + (isDouble && mark.when === "now" ? 1 : 0),
        rows: isDouble && mark.when === "both" ? 2 : 1,
        from,
        to,
        context: [lanes[mark.lane], when, time].filter(Boolean).join(", "),
      };
    }),
  };
};

/** The digits of `size`, without the zeros around them, and the power of ten of the first one. */
const digitsOf = (size: number): { digits: string; power: number } => {
  const [digits = "", power] = size.toExponential().split("e");
  return { digits: digits.replace(".", ""), power: Number(power) };
};

/** A size with all of its digits, so that no two that differ read the same. */
const countOf = (size: number): string =>
  size.toLocaleString("en-US", {
    maximumSignificantDigits: digitsOf(size).digits.length,
    notation: size > 0 && size < 1e-6 ? "scientific" : "standard",
  });

/** Of one. Any other unit stays as it was given: an s at its end can be a second. */
const ONE = new Map([
  ["bytes", "byte"],
  ["bits", "bit"],
  ["lines", "line"],
  ["items", "item"],
]);

const sizeOf = (size: number, unit: string): string =>
  `${countOf(size)} ${(size === 1 ? ONE.get(unit) : undefined) ?? unit}`;

/** `sizes` as whole numbers of 10^-`places`: these add up exactly, as fractions do not. */
const wholesOf = (sizes: readonly number[]): { wholes: bigint[]; places: number } => {
  const parts = sizes.map((size) => {
    const { digits, power } = digitsOf(size);
    return { digits: BigInt(digits), places: digits.length - 1 - power };
  });
  const places = Math.max(0, ...parts.map((part) => part.places));
  return { places, wholes: parts.map((part) => part.digits * 10n ** BigInt(places - part.places)) };
};

export interface StripsLayout extends RowsLayout {
  /** Where each column starts, in the unit, and last where it ends. Null where one of these has
   * more digits than a number keeps: the sizes in the cells say it then. */
  counts: string[] | null;
}

/** Any number with this many digits is kept as it is. */
const KEPT_DIGITS = 15;

export const stripLayout = ({ strips, unit }: StripDrawing): StripsLayout => {
  const { wholes, places } = wholesOf(strips.flatMap(({ cells }) => cells.map(({ size }) => size)));
  const rest = wholes.values();
  const placed = strips.map(({ cells }) => {
    let end = 0n;
    return cells.map((mark) => {
      const start = end;
      end += rest.next().value ?? 0n;
      return { mark, start, end };
    });
  });
  const edges = [...new Set([0n, ...placed.flat().map(({ end }) => end)])].toSorted((one, other) =>
    one < other ? -1 : 1,
  );
  const isKept = edges.every((edge) => String(edge).replace(/0+$/, "").length <= KEPT_DIGITS);
  const PARTS = 1_000_000n;
  return {
    counts: isKept
      ? edges.map((edge) => countOf(Number(`${String(edge)}e-${String(places)}`)))
      : null,
    columns: edges
      .slice(1)
      .map(
        (edge, index) => Number(((edge - edges[index]!) * PARTS) / edges.at(-1)!) / Number(PARTS),
      ),
    rows: strips.map(({ name, when }, lane) => ({
      name,
      when: when === "both" ? null : when,
      lane,
    })),
    marks: placed.flatMap((cells, row) =>
      cells.map(({ mark, start, end }, index) => {
        const { name, when } = strips[row]!;
        const note = sizeOf(mark.size, unit);
        return {
          key: `cell:${String(row)}:${String(index)}`,
          mark,
          row,
          rows: 1,
          from: edges.indexOf(start),
          to: edges.indexOf(end),
          context: [name, when === "both" ? null : when, note].filter(Boolean).join(", "),
          note,
        };
      }),
    ),
  };
};
