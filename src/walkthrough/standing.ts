// What a walkthrough of other versions says that still holds in the view: what it says of files
// that are the same there. A line of any other file could be another line by now.
import type { WalkDrawing, WalkPicture, WalkPlace } from "@purr/api-types";
import * as git from "../git.ts";
import { scopeDiffLoad, type DiffFileInput } from "../marks.ts";
import { isLineless } from "../records.ts";
import type { Session } from "../review.ts";
import type { ClaimedFile } from "./claims.ts";
import type { SavedWalk } from "./saved.ts";

interface Revs {
  left: string;
  right: string;
}

/** Whether a file, by its path on one side, is the same in both versions of that side. */
type IsSame = (side: WalkPlace["side"], path: string) => boolean;

/** Null when git does not say, such as for a version that it no longer has. */
const compared = async (dir: string | undefined, from: Revs, to: Revs): Promise<IsSame | null> => {
  const changedIn = async (side: keyof Revs): Promise<ReadonlySet<string> | null> => {
    if (from[side] === to[side]) return new Set();
    const files = await git.nameStatus(from[side], to[side], dir);
    return files && new Set(files.flatMap(({ oldPath, path }) => [oldPath, path]));
  };
  const [before, after] = await Promise.all([changedIn("left"), changedIn("right")]);
  if (before === null || after === null) return null;
  const changed = { before, after };
  return (side, path) => !changed[side].has(path);
};

/** The two names of each file of a diff, by its path in the walkthrough. */
const pairsIn = (files: readonly DiffFileInput[]): ReadonlyMap<string, string> =>
  new Map(
    [...Map.groupBy(files, ({ displayPath }) => displayPath ?? "")].map(([path, its]) => [
      path,
      JSON.stringify(its.map(({ oldPath, path: now }) => [oldPath, now])),
    ]),
  );

const standingFile = (
  { path, lines, look, sentence, check, test }: ClaimedFile,
  shown: readonly DiffFileInput[],
  isSame: IsSame,
): ClaimedFile[] => {
  const isBefore = shown.every(({ oldPath }) => isSame("before", oldPath ?? path));
  const isAfter = shown.every((file) => isSame("after", file.path ?? path));
  if (!isBefore || !isAfter) {
    // Without lines it would be claimed as a whole, which is another change than the one meant.
    if (shown.some(isLineless)) return [];
    if ((isBefore ? lines.before : isAfter ? lines.after : []).length === 0) return [];
  }
  const stands = (at: WalkPlace): boolean => isSame(at.side, at.path);
  return [
    {
      path,
      lines: { before: isBefore ? lines.before : [], after: isAfter ? lines.after : [] },
      ...(look && stands(look) ? { look } : {}),
      ...(sentence && stands(sentence.at) ? { sentence } : {}),
      ...(check && stands(check.at) ? { check } : {}),
      ...(test && stands(test.change) && stands(test.asserted) ? { test } : {}),
    },
  ];
};

/** `picture` where what opens lines that may be others by now says so, and opens nothing. */
const standingPicture = (picture: WalkPicture, isSame: IsSame): WalkPicture => {
  const isLost = ({ at = [] }: { at?: WalkPlace[] }): boolean =>
    !at.every(({ side, path }) => isSame(side, path));
  const mark = <M extends { at?: WalkPlace[] }>(one: M): M =>
    isLost(one) ? { ...one, at: undefined, isOld: true } : one;
  const drawn = (drawing: WalkDrawing): WalkDrawing => {
    switch (drawing.kind) {
      case "timeline":
        return { ...drawing, spans: drawing.spans.map(mark) };
      case "table":
        return { ...drawing, rows: drawing.rows.map((row) => row.map(mark)) };
      case "flow":
        return {
          ...drawing,
          boxes: drawing.boxes.map(mark),
          arrows: drawing.arrows.map((one) => (isLost(one) ? { ...one, at: undefined } : one)),
        };
      case "strips": {
        const strips = drawing.strips.map((strip) => ({ ...strip, cells: strip.cells.map(mark) }));
        return { ...drawing, strips };
      }
      default:
        return drawing satisfies never;
    }
  };
  return { ...picture, drawing: drawn(picture.drawing) };
};

/**
 * What of `saved`, about versions `from`, holds in `to`, whose diff `files` are. `isKnown` is false
 * when git did not say all of it, which it may do the next time.
 */
export const standingIn = async (
  session: Session,
  { claims, parts }: SavedWalk,
  files: readonly DiffFileInput[],
  from: Revs,
  to: Revs,
): Promise<SavedWalk & { isKnown: boolean }> => {
  if (from.left === to.left && from.right === to.right) return { claims, parts, isKnown: true };
  const [known, then] = await Promise.all([
    compared(session.dir, from, to),
    scopeDiffLoad(session, { base: from.left, head: from.right }, "shown"),
  ]);
  const isSame: IsSame = known ?? (() => false);
  const [pairsThen, pairsNow] = [pairsIn(then.files), pairsIn(files)];
  const shown = Map.groupBy(files, ({ displayPath }) => displayPath ?? "");
  return {
    claims: claims.map((claim) => ({
      ...claim,
      // Git can pair a file with another one by now, whose lines are none of these.
      files: claim.files.flatMap((file) =>
        pairsThen.has(file.path) && pairsThen.get(file.path) === pairsNow.get(file.path)
          ? standingFile(file, shown.get(file.path) ?? [], isSame)
          : [],
      ),
    })),
    parts: parts.map((part) => ({
      ...part,
      pictures: part.pictures.map((picture) => standingPicture(picture, isSame)),
    })),
    isKnown: known !== null && then.cached,
  };
};
