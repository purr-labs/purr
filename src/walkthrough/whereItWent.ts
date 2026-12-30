// Where a big change went: the changed lines that were moved, that are one edit in many places, or
// that purr sets aside, in piles, and how many are left to read. No model has a say in it.
import type {
  CodeMove,
  MoveLocation,
  WalkMark,
  WalkPicture,
  WalkPlace,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { claimLines, leftIn, takenIn, type Taken } from "./claims.ts";
import { MOST } from "./pictures.ts";

/** With less than this, the list of files says as much. */
const LEAST_FILES = 10;
const LEAST_SHARE = 0.5;
const LEAST_PILES = 2;

/** One row under the last two: what the smaller piles have together, and what is left to read. */
const MOST_PILES = MOST.rows - 2;

interface Pile {
  what: string;
  where: string;
  lines: number;
  /** What it opens: a move's two ends, else where it begins. None when it has no line to open. */
  at?: WalkPlace[];
}

type Side = WalkPlace["side"];

/** By the name a file has on a side: its path in the walkthrough. */
type PathsOn = Readonly<Record<Side, ReadonlyMap<string, string>>>;

const pathsIn = (files: readonly DiffFileInput[]): PathsOn => {
  const on = (side: "oldPath" | "path"): Map<string, string> =>
    new Map(files.flatMap((file) => (file[side] ? [[file[side], file.displayPath ?? ""]] : [])));
  return { before: on("oldPath"), after: on("path") };
};

const countOf = ({ lines }: Pick<WalkStop["files"][number], "lines">): number =>
  [...lines.before, ...lines.after].reduce((sum, { start, end }) => sum + end - start + 1, 0);

const sumOf = (counts: readonly number[]): number => counts.reduce((sum, count) => sum + count, 0);

const plural = (count: number, one: string): string =>
  `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`;

/** `path` in at most `most` letters: its folders go first, from the outermost one. */
const shortPath = (path: string, most: number): string => {
  if (path.length <= most) return path;
  const names = path.split("/");
  while (names.length > 1) {
    names.shift();
    const short = `…/${names.join("/")}`;
    if (short.length <= most) return short;
  }
  return `…${path.slice(1 - most).replace(/^[\uDC00-\uDFFF]/, "")}`;
};

const cutOff = (text: string, most: number): string =>
  text.length <= most ? text : `${text.slice(0, most - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

/** The first lines of `stop`, on the side they are on now if there are any. */
const firstOf = (stop: WalkStop, files: readonly DiffFileInput[]): WalkPlace[] | undefined => {
  for (const { path, lines } of stop.files) {
    const side = lines.after.length > 0 ? "after" : "before";
    const [first] = lines[side];
    if (first === undefined) continue;
    const file = files.find(({ displayPath }) => displayPath === path);
    const name = side === "after" ? file?.path : file?.oldPath;
    return [{ path: name ?? path, side, from: first.start, to: first.end }];
  }
  return undefined;
};

/** The piles that are a stop of their own, whose lines are taken from `taken`. */
const pilesOfStops = (
  taken: Taken,
  { parts, last }: Pick<Walkthrough, "parts" | "last">,
  files: readonly DiffFileInput[],
): Pile[] =>
  [...parts.flatMap(({ stops }) => stops), ...last]
    .filter(({ kind }) => kind === "same" || kind === "rest")
    .map((stop) => {
      for (const { path, lines } of stop.files) claimLines(taken, { path, lines, by: stop.title });
      const at = firstOf(stop, files);
      const isSame = stop.kind === "same";
      return {
        what: isSame ? `Same edit in ${plural(stop.places ?? 0, "place")}` : stop.title,
        where: isSame
          ? cutOff(stop.title, MOST.text.cell)
          : plural(new Set(stop.files.map(({ path }) => path)).size, "file"),
        lines: sumOf(stop.files.map(countOf)),
        ...(at && { at }),
      };
    });

const placeOf = ({ path, startLine, endLine }: MoveLocation, side: Side): WalkPlace => ({
  path,
  side,
  from: startLine,
  to: endLine,
});

/**
 * A pile for each two files that code moved between. A block that went to several places, or came
 * from several, is in a move for each: its lines are taken, so counted, by the first.
 */
const pilesOfMoves = (taken: Taken, moves: readonly CodeMove[], paths: PathsOn): Pile[] => {
  const takes = (place: WalkPlace): number => {
    const path = paths[place.side].get(place.path);
    if (path === undefined) return 0;
    const range = [{ start: place.from, end: place.to }];
    const lines = { before: [], after: [], [place.side]: range };
    const got = claimLines(taken, { path, lines, by: "moved" });
    return "problem" in got ? 0 : countOf(got);
  };
  const between = Map.groupBy(moves, ({ source, target }) => `${source.path}\0${target.path}`);
  return [...between.values()].flatMap((its) => {
    const ends = its.map(({ source, target, kind }) => {
      const at = [placeOf(source, "before"), placeOf(target, "after")];
      return { at, isEdited: kind === "edited", lines: sumOf(at.map(takes)) };
    });
    const [most] = ends.toSorted((one, other) => other.lines - one.lines);
    const lines = sumOf(ends.map((end) => end.lines));
    if (most === undefined || lines === 0) return [];
    const [from = "", to = ""] = most.at.map(({ path }) => path);
    const isWithin = paths.before.get(from) === paths.after.get(to);
    const room = Math.floor((MOST.text.cell - " to ".length) / 2);
    return [
      {
        what: ends.some(({ isEdited }) => isEdited) ? "Moved, with edits" : "Moved",
        where: isWithin
          ? `within ${shortPath(to, MOST.text.cell - "within ".length)}`
          : `${shortPath(from, room)} to ${shortPath(to, room)}`,
        lines,
        at: most.at,
      },
    ];
  });
};

const rowOf = ({ what, where, lines, at }: Pile): WalkMark[] => [
  { text: what },
  { text: where, ...(at && { at }) },
  { text: lines.toLocaleString("en-US") },
];

/**
 * The table of where the change of `files` went, those on screen, given the stops laid over them and
 * the `moves` found in it. Null when it would say no more than the list of files does.
 */
export const whereItWent = (
  files: readonly DiffFileInput[],
  walk: Pick<Walkthrough, "parts" | "last">,
  moves: readonly CodeMove[],
): WalkPicture | null => {
  const taken = takenIn(files);
  if (taken.size < LEAST_FILES) return null;
  const all = sumOf(leftIn(taken).map(countOf));
  // The stops first: that is how the reader goes through them, moved or not.
  const piles = [
    ...pilesOfStops(taken, walk, files),
    ...pilesOfMoves(taken, moves, pathsIn(files)),
  ].toSorted((one, other) => other.lines - one.lines);
  const left = leftIn(taken);
  const toRead = sumOf(left.map(countOf));
  if (piles.length < LEAST_PILES || all - toRead < all * LEAST_SHARE) return null;

  // One too many is shown itself, in the row that would say there is one more.
  const shown = piles.length > MOST_PILES + 1 ? piles.slice(0, MOST_PILES) : piles;
  const others = piles.slice(shown.length);
  const rows = [
    ...shown,
    ...(others.length > 0
      ? [
          {
            what: "In smaller piles",
            where: `${String(others.length)} more like these`,
            lines: sumOf(others.map(({ lines }) => lines)),
          },
        ]
      : []),
    { what: "Left to read", where: plural(left.length, "file"), lines: toRead },
  ];
  return {
    id: "where-it-went",
    name: "Where it went",
    drawing: {
      kind: "table",
      columns: ["What it is", "Where", "Changed lines"],
      rows: rows.map(rowOf),
    },
  };
};
