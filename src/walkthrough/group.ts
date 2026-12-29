// One edit in many places, checked against the diff itself: such a stop shows the reader one place
// and marks them all, so a place that is not that edit, or not all of one, must not be in it.
import type { LineRange, NameSwap, WalkLines, WalkStop } from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { compareEdit, editsOf, swapList, swapsOf, type Edit } from "../sameEdit.ts";
import { freeLines, type Claim, type ClaimedFile, type Taken } from "./claims.ts";

/** The edits of a diff by their file, as `DiffFile.displayPath`. */
export type EditsAt = (path: string) => readonly Edit[];

/** Each file's are looked for once, and only when a group names it. */
export const editsIn = (files: readonly DiffFileInput[]): EditsAt => {
  const byPath = Map.groupBy(files, ({ displayPath }) => displayPath ?? "");
  const found = new Map<string, readonly Edit[]>();
  return (path) => {
    const edits = found.get(path) ?? (byPath.get(path) ?? []).flatMap(editsOf);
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
 * `swaps` with where each name stands, as the edits have them that swap some of these and do
 * nothing else. A name in quotes can be a value, so those count only where there are no others.
 */
const placedSwaps = (
  edits: readonly Edit[],
  swaps: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> => {
  const clean = edits.flatMap((edit) => {
    const its = swapsOf(edit);
    const isAsked = its && swapList(its).every(({ from, to }) => swaps.get(from) === to);
    return isAsked ? [[...its]] : [];
  });
  const plain = clean.filter((its) => its.every(([from]) => swaps.has(from)));
  return new Map((plain.length > 0 ? plain : clean).flat());
};

/** What of `claim`, a `same` or `near` stop, is true of the diff; it takes nothing. */
export const provenGroup = (
  taken: Taken,
  editsAt: EditsAt,
  claim: Claim,
): Pick<Claim, "files"> & Required<Pick<WalkStop, "swaps" | "places">> => {
  const names = new Map(claim.swaps?.map(({ from, to }) => [from, to]));
  const asked = claim.files.map((file) => ({
    file,
    edits: wholeIn(taken, editsAt, file),
  }));
  const swaps =
    claim.kind === "same"
      ? placedSwaps(
          asked.flatMap(({ edits }) => edits),
          names,
        )
      : names;
  const kept = asked.map(({ file, edits }) => ({
    file,
    edits: edits.filter((edit) => {
      const kind = compareEdit(edit, swaps);
      return claim.kind === "same" ? kind === "same" : kind !== null;
    }),
  }));
  const places = kept.flatMap(({ edits }) => edits);
  const isThere = ([from, to]: [string, string]): boolean =>
    places.some((edit) => compareEdit(edit, new Map([[from, to]])) !== null);
  return {
    files: kept.flatMap(({ file, edits }) =>
      edits.length === 0 ? [] : [{ ...file, lines: linesOf(edits) }],
    ),
    swaps: [...names].filter(isThere).map(([from, to]): NameSwap => ({ from, to })),
    places: places.length,
  };
};
