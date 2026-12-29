// Who has each changed line of a diff. The first that claims a line keeps it, so whatever is
// claimed, and in whatever order, no line is ever in two stops, and what is left is known.
import type { WalkFile, WalkLines, WalkStop } from "@purr/api-types";
import { changedLinesOf, mergeIntervals, setToIntervals, type DiffFileInput } from "../marks.ts";

/** A file of a claim: lines it may not get, and what is said beside it. */
export type ClaimedFile = Omit<WalkFile, "isLineless">;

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
  /** Who has a file that changed without a line. */
  whole: Owner;
}

/** By path, in the order of the diff: each changed line, and each file without one. */
export type Taken = ReadonlyMap<string, TakenFile>;

const isLineless = ({ before, after }: TakenFile): boolean => before.size + after.size === 0;

/** The changes of `files`, those of `scopeDiffLoad`, with nothing taken yet. */
export const takenIn = (files: readonly DiffFileInput[]): Taken => {
  const taken = new Map<string, TakenFile>();
  for (const file of files) {
    // Hidden whitespace is all it changed: there is nothing to go through.
    if (file.suppressed) continue;
    const path = file.displayPath ?? "";
    // A file that became a link is there twice, removed and added.
    const one = taken.get(path) ?? { before: new Map(), after: new Map(), whole: null };
    const { add, del } = changedLinesOf(file);
    for (const line of del) one.before.set(line, null);
    for (const line of add) one.after.set(line, null);
    taken.set(path, one);
  }
  return taken;
};

/** Of `lines`, in rising order, those inside `ranges`, which can reach far past the last one. */
const inside = (lines: Iterable<number>, ranges: WalkLines["before"]): number[] => {
  const spans = mergeIntervals(ranges.map(({ start, end }) => [start, end]));
  let next = 0;
  return [...lines].filter((line) => {
    while ((spans[next]?.[1] ?? Infinity) < line) next += 1;
    return (spans[next]?.[0] ?? Infinity) <= line;
  });
};

const rangesOf = (lines: Iterable<number>): WalkLines["before"] =>
  setToIntervals(lines).map(([start, end]) => ({ start, end }));

interface Wanted {
  path: string;
  /** Of a file without a changed line, any will do: it is wanted as a whole. */
  lines: WalkLines;
}

/** What of `wanted` nobody has yet; for whoever wants it, why that is nothing. Takes nothing. */
export const freeLines = (
  taken: Taken,
  { path, lines }: Wanted,
): { lines: WalkLines } | { problem: string } => {
  const file = taken.get(path);
  if (file === undefined) return { problem: `${path} is not in the diff.` };
  if (isLineless(file)) {
    return file.whole === null
      ? { lines: { before: [], after: [] } }
      : { problem: `${path} is already in "${file.whole}".` };
  }
  const before = inside(file.before.keys(), lines.before);
  const after = inside(file.after.keys(), lines.after);
  if (before.length + after.length === 0) {
    return { problem: `None of these lines of ${path} is changed.` };
  }
  const free = {
    before: rangesOf(before.filter((line) => file.before.get(line) === null)),
    after: rangesOf(after.filter((line) => file.after.get(line) === null)),
  };
  if (free.before.length + free.after.length > 0) return { lines: free };
  const owner = file.before.get(before[0] ?? 0) ?? file.after.get(after[0] ?? 0) ?? "";
  return { problem: `These lines of ${path} are already in "${owner}".` };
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
  if (isLineless(file)) file.whole = by;
  for (const side of ["before", "after"] as const) {
    for (const { start, end } of free.lines[side]) {
      for (let line = start; line <= end; line++) file[side].set(line, by);
    }
  }
  return free;
};

/** `path` with `lines` of it, as a stop has it. */
export const walkFile = (taken: Taken, path: string, lines: WalkLines): WalkFile => {
  const file = taken.get(path);
  return { path, lines, ...(file && isLineless(file) ? { isLineless: true } : {}) };
};

/** What nobody took, in the order of the diff. */
export const leftIn = (taken: Taken): WalkFile[] =>
  [...taken].flatMap(([path, file]) => {
    const freeOn = (side: "before" | "after"): WalkLines["before"] =>
      rangesOf([...file[side]].flatMap(([line, owner]) => (owner === null ? [line] : [])));
    const lines = { before: freeOn("before"), after: freeOn("after") };
    const isLeft = isLineless(file)
      ? file.whole === null
      : lines.before.length + lines.after.length > 0;
    return isLeft ? [walkFile(taken, path, lines)] : [];
  });
