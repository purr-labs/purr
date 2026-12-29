// One edit in many places, checked against the diff itself: such a stop shows the reader one place
// and marks them all, so a place that is not that edit, or not all of one, must not be in it.
import type { LineRange, WalkLines, WalkStop } from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { compareEdit, editsOf, MAX_SWAPS, swapList, swapsOf, type Edit } from "../sameEdit.ts";
import { freeLines, type Claim, type ClaimedFile, type Taken } from "./claims.ts";

/** The edits of a diff by their file, as `DiffFile.displayPath`. */
export type EditsAt = (path: string) => readonly Edit[];

/**
 * The edits of `files`, the diff with nothing hidden, that `onScreen` has a line of. What is hidden
 * can leave a part of an edit that looks like a whole one. Each file's are looked for once, and
 * only when a group names it.
 */
export const editsIn = (files: readonly DiffFileInput[], onScreen: Taken): EditsAt => {
  const byPath = Map.groupBy(files, ({ displayPath }) => displayPath ?? "");
  const found = new Map<string, readonly Edit[]>();
  const isSeen = ({ path, before, after }: Edit): boolean => {
    const file = onScreen.get(path);
    const has = (side: keyof WalkLines, range: LineRange | null): boolean =>
      range !== null && numbersOf(range).some((line) => file?.[side].has(line));
    return has("before", before) || has("after", after);
  };
  return (path) => {
    const edits = found.get(path) ?? (byPath.get(path) ?? []).flatMap(editsOf).filter(isSeen);
    found.set(path, edits);
    return edits;
  };
};

const linesOf = (edits: readonly Edit[]): WalkLines => ({
  before: edits.flatMap(({ before }) => before ?? []),
  after: edits.flatMap(({ after }) => after ?? []),
});

const numbersOf = ({ start, end }: LineRange): number[] =>
  Array.from({ length: end - start + 1 }, (_, index) => start + index);

/** The edits of a file that are in `lines` as a whole, with no line of them in another stop. */
const wholeIn = (taken: Taken, editsAt: EditsAt, { path, lines }: ClaimedFile): Edit[] => {
  const free = freeLines(taken, { path, lines });
  // What is no line of a file is no edit of names, and comes with its lines.
  if ("problem" in free || free.isLineless) return [];
  const before = new Set(free.lines.before.flatMap(numbersOf));
  const after = new Set(free.lines.after.flatMap(numbersOf));
  return editsAt(path).filter(
    (edit) =>
      (!edit.before || numbersOf(edit.before).every((line) => before.has(line))) &&
      (!edit.after || numbersOf(edit.after).every((line) => after.has(line))),
  );
};

/**
 * `swaps` with where each name stands, as those of `found` have them that swap some of these and do
 * nothing else. A name in quotes can be a value, so those count only where there are no others.
 * `found`: the `swapsOf` of each edit.
 */
export const placedSwaps = (
  found: readonly ReturnType<typeof swapsOf>[],
  swaps: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> => {
  const clean = found.flatMap((its) => {
    const isAsked = its && swapList(its).every(({ from, to }) => swaps.get(from) === to);
    return isAsked ? [[...its]] : [];
  });
  const plain = clean.filter((its) => its.every(([from]) => swaps.has(from)));
  return new Map((plain.length > 0 ? plain : clean).flat());
};

/**
 * What of `claim`, a `same` or `near` stop, is true of the diff: its places are of the one kind it
 * says, and no more names are swapped than a reader can keep in mind. It takes nothing.
 */
export const provenGroup = (
  taken: Taken,
  editsAt: EditsAt,
  { kind, files, swaps: said = [] }: Claim,
): Pick<Claim, "files"> & Required<Pick<WalkStop, "swaps" | "places">> => {
  const names = new Map(said.map(({ from, to }) => [from, to]));
  const asked = files.map((file) => ({
    file,
    edits: wholeIn(taken, editsAt, file),
  }));
  const swaps =
    kind === "same"
      ? placedSwaps(
          asked.flatMap(({ edits }) => edits.map(swapsOf)),
          names,
        )
      : names;
  if (swapList(swaps).length > MAX_SWAPS) return { files: [], swaps: [], places: 0 };
  const kept = asked.flatMap(({ file, edits }) => {
    const its = edits.filter((edit) => compareEdit(edit, swaps) === kind);
    return its.length > 0 ? [{ file, edits: its }] : [];
  });
  const places = kept.flatMap(({ edits }) => edits);
  // A place that does more than swap names has no list of them: there, both have to be in it.
  const isThere = (swap: [string, string]): boolean =>
    places.some((edit) => compareEdit(edit, new Map([swap])) !== null);
  const found =
    kind === "same"
      ? places.flatMap((edit) => [...(swapsOf(edit) ?? [])])
      : [...names].filter(isThere);
  return {
    files: kept.map(({ file, edits }) => ({ ...file, lines: linesOf(edits) })),
    swaps: swapList(new Map(found)),
    places: places.length,
  };
};
