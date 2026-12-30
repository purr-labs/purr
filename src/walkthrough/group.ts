// One edit in many places, checked against the diff itself: such a stop shows the reader one place
// and marks them all, so a place that is not that edit, or not all of one, must not be in it.
import type { LineRange, WalkLines, WalkStop } from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { compareEdit, editsOf, MAX_SWAPS, swapList, swapsOf, type Edit } from "../sameEdit.ts";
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
  if ("problem" in free) return [];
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

/** The names a `same` or `near` stop is about, as it says. */
const namesOf = ({ swaps = [] }: Pick<Claim, "swaps">): Map<string, string> =>
  new Map(swaps.map(({ from, to }) => [from, to]));

/**
 * The places that `claim`, a `same` or `near` stop, has in the diff with nothing hidden: those of
 * the one kind it says. None when more names are swapped than a reader can keep in mind. It takes
 * nothing.
 */
export const placesOf = (taken: Taken, editsAt: EditsAt, claim: Claim): Edit[] => {
  const asked = claim.files.flatMap((file) => wholeIn(taken, editsAt, file));
  const names = namesOf(claim);
  const swaps = claim.kind === "same" ? placedSwaps(asked.map(swapsOf), names) : names;
  if (swapList(swaps).length > MAX_SWAPS) return [];
  return asked.filter((edit) => compareEdit(edit, swaps) === claim.kind);
};

/** The lines that `places` have of each file; null for none. */
export const linesAt = (places: readonly Edit[]): ((path: string) => WalkLines | null) => {
  const byPath = Map.groupBy(places, ({ path }) => path);
  return (path) => {
    const its = byPath.get(path);
    return its ? linesOf(its) : null;
  };
};

/** `files` with the lines of `places`, without those that have none. */
export const filesWith = (
  files: readonly ClaimedFile[],
  places: readonly Edit[],
): ClaimedFile[] => {
  const linesIn = linesAt(places);
  return files.flatMap((file) => {
    const lines = linesIn(file.path);
    return lines ? [{ ...file, lines }] : [];
  });
};

/** Those of `places` that `onScreen` has a line of. */
export const seenOf = (onScreen: Taken, places: readonly Edit[]): Edit[] =>
  places.filter(({ path, before, after }) => {
    const file = onScreen.get(path);
    const has = (side: keyof WalkLines, range: LineRange | null): boolean =>
      range !== null && numbersOf(range).some((line) => file?.[side].has(line));
    return has("before", before) || has("after", after);
  });

/** What a reader is told of the `places` of `claim`. */
export const toldOf = (
  claim: Claim,
  places: readonly Edit[],
): Required<Pick<WalkStop, "swaps" | "places">> => {
  // A place that does more than swap names has no list of them: there, both have to be in it.
  const isThere = (swap: [string, string]): boolean =>
    places.some((edit) => compareEdit(edit, new Map([swap])) !== null);
  const found =
    claim.kind === "same"
      ? places.flatMap((edit) => [...(swapsOf(edit) ?? [])])
      : [...namesOf(claim)].filter(isThere);
  return { swaps: swapList(new Map(found)), places: places.length };
};
