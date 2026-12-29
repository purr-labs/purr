// What a walkthrough of other versions says that still holds in the view: what it says of files
// that are the same there. A line of any other file could be another line by now.
import type { WalkDrawing, WalkPicture, WalkPlace } from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import * as git from "../git.ts";
import type { Session } from "../review.ts";
import type { ClaimedFile } from "./claims.ts";
import type { SavedWalk } from "./saved.ts";

interface Revs {
  left: string;
  right: string;
}

/** Whether a file, by its path on one side, is the same in both versions of that side. */
type IsSame = (side: WalkPlace["side"], path: string) => boolean;

/** Nothing is the same when git does not say, such as for a version that it no longer has. */
const compared = async (dir: string | undefined, from: Revs, to: Revs): Promise<IsSame> => {
  const changedIn = async (side: keyof Revs): Promise<ReadonlySet<string> | null> => {
    if (from[side] === to[side]) return new Set();
    const files = await git.nameStatus(from[side], to[side], dir);
    return files && new Set(files.flatMap(({ oldPath, path }) => [oldPath, path]));
  };
  const [before, after] = await Promise.all([changedIn("left"), changedIn("right")]);
  const changed = { before, after };
  return (side, path) => changed[side]?.has(path) === false;
};

const standingFile = (
  { path, lines, look, sentence, check, test }: ClaimedFile,
  shown: DiffFileInput,
  isSame: IsSame,
): ClaimedFile[] => {
  const isBefore = isSame("before", shown.oldPath ?? path);
  const isAfter = isSame("after", shown.path ?? path);
  const kept = { before: isBefore ? lines.before : [], after: isAfter ? lines.after : [] };
  const hasLines = kept.before.length + kept.after.length > 0;
  if (!hasLines && !(isBefore && isAfter)) return [];
  const stands = (at: WalkPlace): boolean => isSame(at.side, at.path);
  return [
    {
      path,
      lines: kept,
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

/** What of `saved`, about versions `from`, holds in `to`, whose diff `files` are. */
export const standingIn = async (
  { dir }: Pick<Session, "dir">,
  { claims, parts }: SavedWalk,
  files: readonly DiffFileInput[],
  from: Revs,
  to: Revs,
): Promise<SavedWalk> => {
  if (from.left === to.left && from.right === to.right) return { claims, parts };
  const isSame = await compared(dir, from, to);
  const shown = new Map(files.map((file) => [file.displayPath, file]));
  return {
    claims: claims.map((claim) => ({
      ...claim,
      files: claim.files.flatMap((file) => {
        const its = shown.get(file.path);
        return its ? standingFile(file, its, isSame) : [];
      }),
    })),
    parts: parts.map((part) => ({
      ...part,
      pictures: part.pictures.map((picture) => standingPicture(picture, isSame)),
    })),
  };
};
