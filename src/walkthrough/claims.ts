// Who has each changed line of a diff. The first that claims a line keeps it, so whatever is
// claimed, and in whatever order, no line is ever in two stops, and what is left is known.
import type { WalkFile, WalkLines, WalkStop } from "@purr/api-types";
import { changedLinesOf, mergeIntervals, setToIntervals, type DiffFileInput } from "../marks.ts";

/** A file of a claim: lines it may not get, and what is said beside it. */
export type ClaimedFile = Omit<WalkFile, "isLineless" | "open">;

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
  /** The last changed line on each side; 0 for none. */
  last: { before: number; after: number };
  /** Who has the change of it that is no line, such as its mode; undefined when there is none. */
  whole: Owner | undefined;
}

/** By path, in the order of the diff: each changed line, and each file that changed without one. */
export type Taken = ReadonlyMap<string, TakenFile>;

/** The changes of `files`, those of `scopeDiffLoad`, with nothing taken yet. */
export const takenIn = (files: readonly DiffFileInput[]): Taken => {
  const taken = new Map<string, TakenFile>();
  for (const file of files) {
    // Hidden whitespace is all it changed: there is nothing to go through.
    if (file.suppressed) continue;
    const path = file.displayPath ?? "";
    // A file that became a link is there twice, removed and added, and each can be without lines.
    const one: TakenFile = taken.get(path) ?? {
      before: new Map(),
      after: new Map(),
      last: { before: 0, after: 0 },
      whole: undefined,
    };
    const { add, del } = changedLinesOf(file);
    if (add.size + del.size === 0) one.whole = null;
    for (const [side, lines] of [
      ["before", del],
      ["after", add],
    ] as const) {
      for (const line of lines) {
        one[side].set(line, null);
        one.last[side] = Math.max(one.last[side], line);
      }
    }
    taken.set(path, one);
  }
  return taken;
};

/** The changed lines of one side of `file` that are in `ranges`, which can reach far past its end. */
const inside = (file: TakenFile, side: keyof WalkLines, ranges: WalkLines["before"]): number[] =>
  mergeIntervals(ranges.map(({ start, end }) => [start, Math.min(end, file.last[side])])).flatMap(
    ([start, end]) => {
      const lines: number[] = [];
      for (let line = start; line <= end; line++) if (file[side].has(line)) lines.push(line);
      return lines;
    },
  );

const rangesOf = (lines: Iterable<number>): WalkLines["before"] =>
  setToIntervals(lines).map(([start, end]) => ({ start, end }));

interface Wanted {
  path: string;
  /** What is no line of it goes with whoever names the file first. */
  lines: WalkLines;
}

/** What someone gets of a file. */
type Got = Pick<WalkFile, "lines" | "isLineless">;

/** What of `wanted` nobody has yet; for whoever wants it, why that is nothing. Takes nothing. */
export const freeLines = (taken: Taken, { path, lines }: Wanted): Got | { problem: string } => {
  const file = taken.get(path);
  if (file === undefined) return { problem: `${path} is not in the diff.` };
  const before = inside(file, "before", lines.before);
  const after = inside(file, "after", lines.after);
  const free = {
    before: rangesOf(before.filter((line) => file.before.get(line) === null)),
    after: rangesOf(after.filter((line) => file.after.get(line) === null)),
  };
  if (file.whole === null) return { lines: free, isLineless: true };
  if (free.before.length + free.after.length > 0) return { lines: free };
  const owner =
    file.before.get(before[0] ?? 0) ??
    file.after.get(after[0] ?? 0) ??
    (file.before.size + file.after.size === 0 ? file.whole : undefined);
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
  if (free.isLineless) file.whole = by;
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
    if (file.whole === null) return [{ path, lines, isLineless: true }];
    return lines.before.length + lines.after.length > 0 ? [{ path, lines }] : [];
  });
