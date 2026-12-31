// What is on the page of a group stop: of the same edit in many places one place, until the reader
// asks for the others, and of a row of The rest nothing but the row, until they look.
import type { WalkFile, WalkStop } from "@purr/api-types";

import { isGroup } from "./walkPath.ts";

/** How many places `file` has, as the server counted them. */
const placesIn = ({ places = 1 }: WalkFile): number => places;

/** The file that stands for a group of the same edit: with the fewest places, the first of these. */
const exampleOf = (files: readonly WalkFile[]): WalkFile | null =>
  files.reduce<WalkFile | null>(
    (best, file) => (best === null || placesIn(file) < placesIn(best) ? file : best),
    null,
  );

/**
 * Of `files`, those of `stop` that the filter shows, the ones on the page. The example stays first
 * when the others open below it, so nothing moves.
 */
export const filesOnPage = (
  stop: WalkStop,
  files: readonly WalkFile[],
  isOpened: boolean,
): readonly WalkFile[] => {
  if (!isGroup(stop)) return files;
  if (stop.kind === "rest") return isOpened ? files : [];
  const example = exampleOf(files);
  if (example === null) return [];
  return isOpened ? [example, ...files.filter((file) => file !== example)] : [example];
};

/** Of the same edit: in how many places and files it is, and how many of them the page begins with. */
export const placesOf = (
  stop: WalkStop,
  files: readonly WalkFile[],
): { places: number; files: number; here: number } => {
  const isWhole = files.length === stop.files.length;
  const counted = files.reduce((sum, file) => sum + placesIn(file), 0);
  const example = exampleOf(files);
  return {
    places: isWhole ? (stop.places ?? counted) : counted,
    files: files.length,
    here: example === null ? 0 : placesIn(example),
  };
};
