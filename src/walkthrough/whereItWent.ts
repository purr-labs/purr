// Where a big change went: the changed lines that were moved, that are one edit in many places, or
// that purr sets aside, in piles, and how many are left to read. No model has a say in it.
import type {
  CodeMove,
  LineRange,
  MoveLocation,
  WalkMark,
  WalkPicture,
  WalkPlace,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";
import { changedLinesOf, type DiffFileInput } from "../marks.ts";
import type { ClaimedFile } from "./claims.ts";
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

/** What of a file is in no pile. */
interface LeftOf {
  before: Set<number>;
  after: Set<number>;
  /** Whether it changed without a line, as when it is only renamed. */
  whole: boolean;
}

/** By path. Unlike what a stop claims, a file that became a link can be in two piles. */
type Left = ReadonlyMap<string, LeftOf>;

const changedIn = (files: readonly DiffFileInput[]): Left => {
  // Where hidden whitespace is all that changed, there is nothing to go through.
  const shown = files.filter(({ suppressed }) => !suppressed);
  const byPath = Map.groupBy(shown, ({ displayPath }) => displayPath ?? "");
  return new Map(
    [...byPath].map(([path, its]) => {
      const lines = its.map(changedLinesOf);
      return [
        path,
        {
          before: new Set(lines.flatMap(({ del }) => [...del])),
          after: new Set(lines.flatMap(({ add }) => [...add])),
          whole: lines.some(({ add, del }) => add.size + del.size === 0),
        },
      ];
    }),
  );
};

/** Takes the lines of `ranges` that are in `left`, and says how many those are. */
const takeFrom = (left: Set<number>, ranges: readonly LineRange[]): number => {
  const before = left.size;
  for (const { start, end } of ranges) {
    // A saved range can name more lines than any file has.
    if (end - start < left.size) {
      for (let line = start; line <= end; line++) left.delete(line);
    } else {
      for (const line of left) if (line >= start && line <= end) left.delete(line);
    }
  }
  return before - left.size;
};

const countOf = ({ before, after }: LeftOf): number => before.size + after.size;

const sumOf = (counts: readonly number[]): number => counts.reduce((sum, count) => sum + count, 0);

const plural = (count: number, one: string): string =>
  `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`;

/** `text` in at most `most` letters, without its middle. No letter that needs two units is cut. */
const withoutMiddle = (text: string, most: number): string => {
  if (text.length <= most) return text;
  const head = Math.floor((most - 1) / 3);
  const start = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, "");
  return `${start}…${text.slice(1 + head - most).replace(/^[\uDC00-\uDFFF]/, "")}`;
};

const cutOff = (text: string, most: number): string =>
  text.length <= most ? text : `${text.slice(0, most - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;

/** Where two paths part: at which of their names, and after how many of its letters. */
interface Parting {
  name: number;
  letters: number;
}

/** `name`, one of two that part after so many letters, in at most `most` of them. */
const shortName = (name: string, letters: number, most: number): string => {
  if (name.length <= most || letters === 0) return cutOff(name, most);
  return cutOff(`…${name.slice(letters)}`, most);
};

/** `path` in at most `most` letters: the name that tells it from the other one, and its last. */
const shortPath = (path: string, { name: from, letters }: Parting, most: number): string => {
  if (path.length <= most) return path;
  const names = path.split("/").slice(from);
  const lead = from > 0 ? "…/" : "";
  const rest = lead + names.join("/");
  if (rest.length <= most) return rest;
  const [first = "", ...others] = names;
  if (others.length === 0) return lead + shortName(first, letters, most - lead.length);
  const start = `${shortName(first, letters, Math.floor(most / 3))}/${others.length > 1 ? "…/" : ""}`;
  return start + withoutMiddle(others.at(-1) ?? "", most - start.length);
};

/** Where the first thing is that `one` and `other` do not have alike; the last of either at most. */
const partOf = (one: ArrayLike<string>, other: ArrayLike<string>): number => {
  const last = Math.min(one.length, other.length) - 1;
  let at = 0;
  while (at < last && one[at] === other[at]) at += 1;
  return at;
};

const shortPair = (one: string, other: string, most: number): [string, string] => {
  const [names, others] = [one.split("/"), other.split("/")];
  const name = partOf(names, others);
  const mine = names[name] ?? "";
  const alike = mine.slice(0, partOf(mine, others[name] ?? ""));
  // Two letters of two units each can part at the second.
  const parting = { name, letters: alike.replace(/[\uD800-\uDBFF]$/, "").length };
  return [shortPath(one, parting, most), shortPath(other, parting, most)];
};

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

/** The piles that are a stop of their own, whose lines are taken from `left`. */
const pilesOfStops = (
  left: Left,
  { parts, last }: Pick<Walkthrough, "parts" | "last">,
  files: readonly DiffFileInput[],
): Pile[] => {
  const take = ({ path, lines }: Pick<ClaimedFile, "path" | "lines">): number => {
    const file = left.get(path);
    if (file === undefined) return 0;
    file.whole = false;
    return takeFrom(file.before, lines.before) + takeFrom(file.after, lines.after);
  };
  return [...parts.flatMap(({ stops }) => stops), ...last]
    .filter(({ kind }) => kind === "same" || kind === "rest")
    .map((stop) => {
      const at = firstOf(stop, files);
      const isSame = stop.kind === "same";
      return {
        what: isSame ? `Same edit in ${plural(stop.places ?? 0, "place")}` : stop.title,
        where: isSame
          ? cutOff(stop.title, MOST.text.cell)
          : plural(new Set(stop.files.map(({ path }) => path)).size, "file"),
        lines: sumOf(stop.files.map(take)),
        ...(at && { at }),
      };
    });
};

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
const pilesOfMoves = (left: Left, moves: readonly CodeMove[], paths: PathsOn): Pile[] => {
  const take = ({ path, side, from, to }: WalkPlace): number => {
    const file = left.get(paths[side].get(path) ?? "");
    return file ? takeFrom(file[side], [{ start: from, end: to }]) : 0;
  };
  const between = Map.groupBy(moves, ({ source, target }) => `${source.path}\0${target.path}`);
  return [...between.values()].flatMap((its) => {
    const counted = its
      .map(({ source, target, kind }) => {
        const at = [placeOf(source, "before"), placeOf(target, "after")];
        return { at, isEdited: kind === "edited", lines: sumOf(at.map(take)) };
      })
      .filter(({ lines }) => lines > 0)
      .toSorted((one, other) => other.lines - one.lines);
    // What was edited on the way is what there is to see, so it opens that.
    const opened = counted.find(({ isEdited }) => isEdited) ?? counted[0];
    if (opened === undefined) return [];
    const [from = "", to = ""] = opened.at.map(({ path }) => path);
    const isWithin = paths.before.get(from) === paths.after.get(to);
    const room = Math.floor((MOST.text.cell - " to ".length) / 2);
    return [
      {
        what: opened.isEdited ? "Moved, with edits" : "Moved",
        where: isWithin
          ? `within ${shortPath(to, { name: 0, letters: 0 }, MOST.text.cell - "within ".length)}`
          : shortPair(from, to, room).join(" to "),
        lines: sumOf(counted.map(({ lines }) => lines)),
        at: opened.at,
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
  const left = changedIn(files);
  if (left.size < LEAST_FILES) return null;
  const linesLeft = (): number => sumOf([...left.values()].map(countOf));
  const all = linesLeft();
  // The stops first: that is how the reader goes through them, moved or not.
  const piles = [
    ...pilesOfStops(left, walk, files),
    ...pilesOfMoves(left, moves, pathsIn(files)),
  ].toSorted((one, other) => other.lines - one.lines);
  const toRead = linesLeft();
  if (piles.length < LEAST_PILES || all - toRead < all * LEAST_SHARE) return null;
  const filesLeft = [...left.values()].filter((file) => file.whole || countOf(file) > 0);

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
    { what: "Left to read", where: plural(filesLeft.length, "file"), lines: toRead },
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
