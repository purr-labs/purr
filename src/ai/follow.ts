// Lines of one version of a change, found again in another: after a push, or in another view.
import type { AiAskedPlace, AiFollowed, AiLines, LineMapHunk } from "@purr/api-types";

import {
  copiesWithin,
  diffAttrForcesText,
  filesWithin,
  lineMapWithin,
  movesWithin,
  requireTreeOf,
  RevisionMissingError,
  treeEntryAt,
  type WalkOptions,
} from "../git.ts";
import { mapLine } from "../marks.ts";
import { AiRefusedError } from "./refusal.ts";

/** The versions of a view: a commit or tree for each side, by its full id. */
export interface ViewRevs {
  left: string;
  right: string;
}

/** `exact`: all lines as they were, or none. `nearest`: where they are now (`AiPlacesBody.how`). */
export type Follow = "exact" | "nearest";

/** The commit or tree that `rev` names, when a page may ask about it here; null for any other. */
export type KnownRev = (rev: string) => Promise<string | null>;

/** A full object id, or a commit's parent by one. Any other name can move, or be an option. */
const REV = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\^?$/;

const hasLine = ({ fromStart, fromCount }: LineMapHunk, line: number): boolean =>
  line >= fromStart && line < fromStart + fromCount;

/** The lines `from`..`to` where none of them, and nothing between them, changed. */
const exactly = (hunks: readonly LineMapHunk[], { from, to }: AiLines): AiLines | null => {
  const touched = hunks.some(({ fromStart, fromCount }) =>
    fromCount === 0
      ? fromStart >= from && fromStart < to
      : fromStart <= to && fromStart + fromCount > from,
  );
  const start = mapLine(hunks, from);
  return touched || start === null ? null : { from: start, to: start + to - from };
};

/** Where `from`..`to` are now, an edited end standing for the block that took its place. */
const nearest = (hunks: readonly LineMapHunk[], { from, to }: AiLines): AiLines | null => {
  const first = hunks.find((hunk) => hasLine(hunk, from));
  const last = hunks.find((hunk) => hasLine(hunk, to));
  // With nothing in its place, git gives the line before.
  const start = first ? first.toStart + (first.toCount === 0 ? 1 : 0) : mapLine(hunks, from);
  const end = last ? last.toStart + Math.max(0, last.toCount - 1) : mapLine(hunks, to);
  if (start === null || end === null || end < start) return null;
  return { from: start, to: end };
};

interface Found extends AiLines {
  path: string;
}

/**
 * Finds `places` in the versions `to`, each file along the renames between its version and that
 * one. A place without versions has those of `to`. A failure of git is thrown, never taken for a
 * change of the code.
 */
export const followPlaces = async (
  dir: string,
  places: readonly AiAskedPlace[],
  to: ViewRevs,
  how: Follow,
  isKnown: KnownRev,
  signal?: AbortSignal,
): Promise<AiFollowed[]> => {
  const options: WalkOptions = { dir, ...(signal ? { signal } : {}) };
  const once = <T>(read: (from: string, to: string) => Promise<T>) => {
    const reads = new Map<string, Promise<T>>();
    return (from: string, until: string): Promise<T> => {
      const key = JSON.stringify([from, until]);
      const known = reads.get(key) ?? read(from, until);
      reads.set(key, known);
      return known;
    };
  };
  const filesOf = once((left, right) => filesWithin(left, right, options));
  const movesOf = once((from, until) => movesWithin(from, until, options));
  const copiesOf = once((from, until) => copiesWithin(from, until, options));
  const fileAt = once(async (rev, path) => {
    const entry = await treeEntryAt(rev, path, options);
    return entry?.kind === "file" ? entry.oid : null;
  });

  /** The commit or tree of `rev`; those of the view need no check. */
  const resolved = async (rev: string): Promise<string | null> => {
    if (rev === to.left || rev === to.right) return rev;
    return REV.test(rev) ? await isKnown(rev) : null;
  };

  /**
   * What `path` of version `from` is called in version `until`, if it is there. Null when an exact
   * answer is asked for and there is none: a file of its name and a new one are both like it, so
   * that either could be the one that was asked about.
   */
  const nameIn = async (from: string, until: string, path: string): Promise<string | null> => {
    if (from === until) return path;
    const files = (await movesOf(from, until)).filter(({ oldPath }) => oldPath === path);
    const moved = files.find(({ status }) => status === "renamed" || status === "copied");
    if (moved) return moved.path;
    if (how === "nearest" || files.length === 0) return path;
    const copies = await copiesOf(from, until);
    const isDoubtful = copies.some(
      ({ oldPath, status }) => oldPath === path && status === "copied",
    );
    return isDoubtful ? null : path;
  };

  /** Where `lines` of a file are in `until`, and what the file is called there. */
  const followSide = async (
    from: string,
    until: string,
    path: string,
    lines: AiLines,
  ): Promise<Found | null> => {
    const name = await nameIn(from, until, path);
    if (name === null) return null;
    const [before, now] = [await fileAt(from, path), await fileAt(until, name)];
    if (before === null || now === null) return null;
    const forcedText =
      (await diffAttrForcesText(path, dir)) || (await diffAttrForcesText(name, dir));
    const { status, hunks } = await lineMapWithin(before, now, forcedText, options);
    if (status === "absent") return null;
    const found = (how === "exact" ? exactly : nearest)(hunks, lines);
    return found && { path: name, ...found };
  };

  const follow = async ({ path, left, right, revs }: AiAskedPlace): Promise<AiFollowed> => {
    const inView = { left: to.left, right: to.right };
    if (revs === undefined || (revs.left === to.left && revs.right === to.right)) {
      const lines = { ...(left ? { left } : {}), ...(right ? { right } : {}) };
      return { place: { path, ...lines, revs: inView } };
    }
    const rightRev = await resolved(revs.right);
    if (rightRev === null) return { lost: "unknown" };
    let before: Found | null = null;
    if (left) {
      const leftRev = await resolved(revs.left);
      if (leftRev === null) return { lost: "unknown" };
      const listed = (await filesOf(leftRev, rightRev)).find((file) => file.path === path);
      before = await followSide(leftRev, to.left, listed?.oldPath ?? path, left);
    }
    const after = right ? await followSide(rightRev, to.right, path, right) : null;
    const isWhole = (!left || before !== null) && (!right || after !== null);
    if (how === "exact" && !isWhole) return { lost: "changed" };

    // The file by its name in the view, which is one file there whichever side is asked about.
    const files = await filesOf(to.left, to.right);
    const linesOf = ({ from, to: end }: Found): AiLines => ({ from, to: end });
    if (after === null) {
      if (before === null) return { lost: "changed" };
      const { path: oldPath } = before;
      const file = files.find((one) => one.oldPath === oldPath);
      return { place: { path: file?.path ?? oldPath, left: linesOf(before), revs: inView } };
    }
    const listed = files.find((one) => one.path === after.path);
    const isOneFile = before?.path === (listed?.oldPath ?? after.path);
    if (before !== null && !isOneFile && how === "exact") return { lost: "changed" };
    return {
      place: {
        path: after.path,
        ...(before !== null && isOneFile ? { left: linesOf(before) } : {}),
        right: linesOf(after),
        revs: inView,
      },
    };
  };

  const followed: AiFollowed[] = [];
  for (const place of places) {
    try {
      followed.push(await follow(place));
    } catch (error) {
      if (!(error instanceof RevisionMissingError)) throw error;
      // It is not the view that git lost.
      await requireTreeOf(to.left, options);
      await requireTreeOf(to.right, options);
      followed.push({ lost: "unknown" });
    }
  }
  return followed;
};

/**
 * What `path` of version `until` was called in the earlier `from`; null when it was not there, or
 * when more than one file could be the one it was.
 */
export const nameBefore = async (
  from: string,
  until: string,
  path: string,
  options: WalkOptions,
): Promise<string | null> => {
  if (from === until) return path;
  const file = (await movesWithin(from, until, options)).find((one) => one.path === path);
  if (file === undefined || file.status === "modified") return path;
  return file.status === "renamed" ? file.oldPath : null;
};

/** The places `followed` found; refused when one of them was not. */
export const allFound = (followed: readonly AiFollowed[]): AiAskedPlace[] =>
  followed.map((one) => {
    if ("lost" in one) throw new AiRefusedError("ai-lines-moved");
    return one.place;
  });
