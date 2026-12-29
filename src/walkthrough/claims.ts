// Who has each changed line of a diff. The first that claims a line keeps it, so whatever is
// claimed, and in whatever order, no line is ever in two stops, and what is left is known.
import type { WalkFile, WalkLines, WalkStop } from "@purr/api-types";
import { changedLinesOf, mergeIntervals, setToIntervals, type DiffFileInput } from "../marks.ts";

/** A file of a claim: lines it may not get, and what is said beside it. */
export type ClaimedFile = Omit<WalkFile, "isLineless" | "linelessSides" | "open">;

/** A stop as it was saved. The diff decides which of its lines it has. */
export interface Claim extends Pick<WalkStop, "id" | "title" | "swaps" | "places"> {
  /** The number of its part, from 1. */
  part: number;
  kind: "story" | "same" | "near";
  files: readonly ClaimedFile[];
}

/** The title of the stop that has it; null while none does. */
type Owner = string | null;

interface TakenFile {
  before: Map<number, Owner>;
  after: Map<number, Owner>;
  /** The changed lines of each side in their order, to find those of a claim in. */
  sorted: Record<keyof WalkLines, readonly number[]>;
  /** The change of it that is no line, such as its mode; null when there is none. */
  whole: ({ owner: Owner } & Pick<WalkFile, "linelessSides">) | null;
}

/** By path, in the order of the diff: each changed line, and each file that changed without one. */
export type Taken = ReadonlyMap<string, TakenFile>;

const inOrder = (lines: readonly number[]): number[] => lines.toSorted((a, b) => a - b);

/** The changes of `files`, those of `scopeDiffLoad`, with nothing taken yet. */
export const takenIn = (files: readonly DiffFileInput[]): Taken => {
  // Where hidden whitespace is all that changed, there is nothing to go through.
  const listed = files.filter(({ suppressed }) => !suppressed);
  const byPath = Map.groupBy(listed, ({ displayPath }) => displayPath ?? "");
  return new Map(
    [...byPath].map(([path, its]): [string, TakenFile] => {
      const lines = its.map(changedLinesOf);
      const before = inOrder(lines.flatMap(({ del }) => [...del]));
      const after = inOrder(lines.flatMap(({ add }) => [...add]));
      const lineless = its.filter((_, at) => lines[at]!.add.size + lines[at]!.del.size === 0);
      // A file that became a link is there twice, removed and added, and each can be without lines.
      const sides = lineless.map((file) => (file.path === null ? "before" : "after"));
      const which = its.length > 1 ? { linelessSides: sides } : {};
      return [
        path,
        {
          before: new Map(before.map((line) => [line, null])),
          after: new Map(after.map((line) => [line, null])),
          sorted: { before, after },
          whole: lineless.length > 0 ? { owner: null, ...which } : null,
        },
      ];
    }),
  );
};

/** Where in `sorted` the first number is that is `least` or more. */
const firstFrom = (sorted: readonly number[], least: number): number => {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle]! < least) low = middle + 1;
    else high = middle;
  }
  return low;
};

/** Those of `sorted` that are in `ranges`: a range can span millions of lines with few changed. */
const inside = (sorted: readonly number[], ranges: WalkLines["before"]): number[] =>
  mergeIntervals(ranges.map(({ start, end }) => [start, end])).flatMap(([start, end]) =>
    sorted.slice(firstFrom(sorted, start), firstFrom(sorted, end + 1)),
  );

const rangesOf = (lines: Iterable<number>): WalkLines["before"] =>
  setToIntervals(lines).map(([start, end]) => ({ start, end }));

interface Wanted {
  path: string;
  /** What is no line of it goes with whoever names the file first. */
  lines: WalkLines;
}

/** What someone gets of a file. */
type Got = Pick<WalkFile, "lines" | "isLineless" | "linelessSides">;

const gotOf = (lines: WalkLines, whole: TakenFile["whole"]): Got => {
  if (whole?.owner !== null) return { lines };
  const { linelessSides } = whole;
  return { lines, isLineless: true, ...(linelessSides ? { linelessSides } : {}) };
};

/** What of `wanted` nobody has yet; for whoever wants it, why that is nothing. Takes nothing. */
export const freeLines = (taken: Taken, { path, lines }: Wanted): Got | { problem: string } => {
  const file = taken.get(path);
  if (file === undefined) return { problem: `${path} is not in the diff.` };
  const before = inside(file.sorted.before, lines.before);
  const after = inside(file.sorted.after, lines.after);
  const free = {
    before: rangesOf(before.filter((line) => file.before.get(line) === null)),
    after: rangesOf(after.filter((line) => file.after.get(line) === null)),
  };
  const got = gotOf(free, file.whole);
  if (got.isLineless || free.before.length + free.after.length > 0) return got;
  const owner =
    file.before.get(before[0] ?? 0) ??
    file.after.get(after[0] ?? 0) ??
    (file.before.size + file.after.size === 0 ? file.whole?.owner : undefined);
  if (owner === undefined) return { problem: `None of these lines of ${path} is changed.` };
  const what = before.length + after.length > 0 ? `These lines of ${path} are` : `${path} is`;
  return { problem: `${what} already in "${owner}".` };
};

/**
 * Takes what is free of `wanted` for the stop titled `by`. Nothing is awaited, so of two calls at
 * once one has it all before the other looks.
 */
export const claimLines = (
  taken: Taken,
  { by, ...wanted }: Wanted & { by: string },
): ReturnType<typeof freeLines> => {
  const free = freeLines(taken, wanted);
  const file = taken.get(wanted.path);
  if ("problem" in free || file === undefined) return free;
  if (free.isLineless && file.whole) file.whole.owner = by;
  for (const side of ["before", "after"] as const) {
    for (const { start, end } of free.lines[side]) {
      for (let line = start; line <= end; line++) file[side].set(line, by);
    }
  }
  return free;
};

/** What nobody took, in the order of the diff. */
export const leftIn = (taken: Taken): WalkFile[] =>
  [...taken].flatMap(([path, file]) => {
    const freeOn = (side: "before" | "after"): WalkLines["before"] =>
      rangesOf([...file[side]].flatMap(([line, owner]) => (owner === null ? [line] : [])));
    const lines = { before: freeOn("before"), after: freeOn("after") };
    const got = gotOf(lines, file.whole);
    return got.isLineless || lines.before.length + lines.after.length > 0 ? [{ path, ...got }] : [];
  });
