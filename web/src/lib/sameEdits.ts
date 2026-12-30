import type { MarkChange, SameEditPlace, WhitespaceMode } from "@purr/api-types";

/** A mark whose edit may be in other places too: what the server is asked about it. */
export interface MarkedEdit {
  prKey: string;
  /** The view it was made in, and the versions that view had. */
  scope: string;
  snapshotId: string;
  mode: WhitespaceMode;
  path: string;
  /** The lines marked; null for the whole file. */
  lines: readonly MarkChange[] | null;
  /** The review's revision after it: a later mark's offer replaces an earlier one's. */
  at: number;
}

/** Fewer places than this are marked by hand as fast as an offer is read. */
export const MIN_SAME_EDITS = 3;

/** The marks that cover every changed line of `places`, on both sides. */
export const sameEditChanges = (places: readonly SameEditPlace[]): MarkChange[] =>
  places.flatMap(({ path, before, after }) => [
    ...(before ? [{ path, side: "LEFT" as const, ...before, on: true }] : []),
    ...(after ? [{ path, side: "RIGHT" as const, ...after, on: true }] : []),
  ]);

/** `places` by file, both in their order. */
export const placesByFile = (
  places: readonly SameEditPlace[],
): ReadonlyMap<string, readonly SameEditPlace[]> => {
  const byFile = new Map<string, SameEditPlace[]>();
  for (const place of places) {
    const file = byFile.get(place.path);
    if (file) file.push(place);
    else byFile.set(place.path, [place]);
  }
  return byFile;
};
