// What a walkthrough of earlier versions says in the versions of now. A line goes with it by the
// rules by which a mark does, so what a reader has reviewed of a stop stays in that stop. All of it
// is what git says: when git does not, there is no walkthrough for now, and never a guess.
import { createHash } from "node:crypto";
import type {
  FileStatus,
  LineMapHunk,
  LineMapPayload,
  LineRange,
  WalkDrawing,
  WalkFile,
  WalkPlace,
} from "@purr/api-types";
import { counterpartOf, pathAfter, placeFile } from "../carryOver.ts";
import * as git from "../git.ts";
import {
  claimedPaths,
  identityRevOf,
  indexRecords,
  recordRelates,
  relationTarget,
  sessionIncarnations,
} from "../incarnations.ts";
import { mapBounded } from "../mapBounded.ts";
import {
  changedLinesOf,
  getBlobLineMapChecked,
  mapLine,
  mapLines,
  scopeDiffLoad,
  setToIntervals,
  unmappedIntervals,
  type DiffFileInput,
} from "../marks.ts";
import { changeIdentityOf, isLineless, sameChange } from "../records.ts";
import type { Session } from "../review.ts";
import { ABSENT_BLOB } from "../state.ts";
import { claimLines, takenIn, type Claim, type ClaimedFile } from "./claims.ts";
import { editsIn, linesAt, placesOf } from "./group.ts";
import type { SavedWalk } from "./saved.ts";
import { settle, withFilesOnce } from "./settle.ts";

export interface Revs {
  left: string;
  right: string;
}

type Side = WalkPlace["side"];

/** Git processes at once. */
const AT_ONCE = 8;

/**
 * The changed lines of a side then, each with its number now; null for one that is gone, or that is
 * no change any more.
 */
type MovedLines = ReadonlyMap<number, number | null>;

/** A file of the diff then, and one that it is in the diff now. */
interface MovedFile {
  /** Its path in the walkthrough now. */
  path: string;
  /** Where its lines are. The diff can have it twice, then or now, removed and added. */
  entries: readonly Record<Side, MovedLines>[];
  /** Whether what of it is no line, such as its mode, is what it was. */
  isSameWhole: boolean;
}

/** What was changed in a file then already, by its numbers of now. */
export interface ChangedThen {
  before: ReadonlySet<number>;
  after: ReadonlySet<number>;
  /** That it was all of the change it is, also what of that is no line. */
  whole: boolean;
}

/** What git says became of each file of a version that is not the same in another, by its path. */
type Changes = ReadonlyMap<string, git.FileChange>;

/** From the versions of a walkthrough to those of now, whatever it says. */
export interface Push {
  /** The files of the diff then, with nothing hidden. */
  filesThen: readonly DiffFileInput[];
  /** By the path in the walkthrough then. */
  files: ReadonlyMap<string, readonly MovedFile[]>;
  /** By the path in the walkthrough now. */
  changedThen: ReadonlyMap<string, ChangedThen>;
  changed: Record<Side, Changes>;
  from: Revs;
  to: Revs;
}

const notSaid = (what: string): Error => new Error(`git did not say ${what} after a push`);

const lineMapOf = async (
  session: Session,
  from: string,
  to: string,
  path: string | null,
): Promise<LineMapPayload> => {
  const map = await getBlobLineMapChecked(session, from, to, path ?? undefined);
  if (map === null) throw notSaid(`where the lines of ${path ?? "a file"} are`);
  return map;
};

const changesIn = async ({ dir }: Session, from: string, to: string): Promise<Changes> => {
  if (from === to) return new Map();
  const files = await git.nameStatus(from, to, dir);
  if (files === null) throw notSaid(`which files changed from ${from} to ${to}`);
  // A new file, or a copy, says nothing of the one that was there.
  const isOfOld = ({ status }: git.FileChange): boolean =>
    status !== "added" && status !== "copied";
  return new Map(files.filter(isOfOld).map((file) => [file.oldPath, file]));
};

/** A diff, with nothing hidden, and its versions. */
interface Version {
  files: readonly DiffFileInput[];
  revs: Revs;
}

interface Pair {
  was: DiffFileInput;
  is: DiffFileInput;
}

const pathOf = (file: DiffFileInput): string => file.path ?? file.oldPath ?? "";

/** Whether the left version of `file` is the one that names it. */
const isRemoval = (file: DiffFileInput & { status?: FileStatus }): boolean =>
  file.status === "removed";

/**
 * Each file of `then` with those that it is in `now`, by where git says its path is. One that became
 * another kind of file is in the diff twice, and is both of them.
 */
const pairsByName = (
  then: Version,
  now: Version,
  isAt: (side: Side, path: string) => string | null,
): Pair[] => {
  const at = Map.groupBy(now.files, pathOf);
  return then.files.flatMap((was) => {
    const path = isAt(isRemoval(was) ? "before" : "after", pathOf(was));
    if (path === null) return [];
    const renamed = placeFile(now.files, path);
    return (at.get(path) ?? (renamed ? [renamed] : [])).map((is) => ({ was, is }));
  });
};

/** Each file of `now` with those of `then` it was, along commits that the change has. */
const pairsAlong = async (session: Session, then: Version, now: Version): Promise<Pair[]> => {
  const incarnations = await sessionIncarnations(session);
  const revsOf = ({ left, right }: Revs) => ({ base: left, head: right });
  const records = then.files.map((file: DiffFileInput & { status: FileStatus }) => ({
    path: pathOf(file),
    markedAt: then.revs.right,
    identityAt: identityRevOf(file, revsOf(then.revs)),
  }));
  const index = indexRecords(incarnations, records);
  const claimed = claimedPaths(now.files);
  return now.files.flatMap((is) => {
    const target = relationTarget(incarnations, is, revsOf(now.revs), claimed);
    return index
      .candidates(target)
      .filter((nth) => recordRelates(incarnations, records[nth]!, target))
      .map((nth) => ({ was: then.files[nth]!, is }));
  });
};

/** Whether `is` is the very change that `was` is. */
const isSameWhole = ({ was, is }: Pair): boolean => {
  const [then, now] = [was, is].map((file) =>
    changeIdentityOf(file, file.oldBlob ?? ABSENT_BLOB, file.blob ?? ABSENT_BLOB),
  );
  return sameChange(then!, now!);
};

const inOrder = (lines: Iterable<number>): number[] => [...lines].toSorted((a, b) => a - b);

/** A pair with where the lines of `was` are in `is`. */
interface Moved extends Pair {
  before: MovedLines;
  after: MovedLines;
  isSameWhole: boolean;
}

const linesMoved = async (session: Session, pairs: readonly Pair[]): Promise<Moved[]> =>
  await mapBounded(pairs, AT_ONCE, async ({ was, is }) => {
    const [linesThen, linesNow] = [changedLinesOf(was), changedLinesOf(is)];
    const linesTo = async (
      side: "del" | "add",
      blobs: readonly [string | null | undefined, string | null | undefined],
      path: string | null,
    ): Promise<MovedLines> => {
      const lines = inOrder(linesThen[side]);
      if (lines.length === 0) return new Map();
      const [old, its] = blobs;
      const map = await lineMapOf(session, old ?? ABSENT_BLOB, its ?? ABSENT_BLOB, path);
      if (map.status === "absent") return new Map(lines.map((line) => [line, null]));
      const isChange = (line: number | null): line is number =>
        line !== null && linesNow[side].has(line);
      return new Map(
        [...mapLines(map.hunks, lines)].map(([line, isAt]) => [line, isChange(isAt) ? isAt : null]),
      );
    };
    const [before, after] = await Promise.all([
      linesTo("del", [was.oldBlob, is.oldBlob], is.oldPath ?? is.path),
      linesTo("add", [was.blob, is.blob], is.path ?? is.oldPath),
    ]);
    return { was, is, before, after, isSameWhole: isSameWhole({ was, is }) };
  });

/** `first` and then `second`, from the files that `first` ends with. */
const inTwoSteps = (first: readonly Moved[], second: readonly Moved[]): Moved[] => {
  const byFile = Map.groupBy(second, ({ was }) => was);
  const through = (lines: MovedLines, next: MovedLines): MovedLines =>
    new Map([...lines].map(([line, at]) => [line, at === null ? null : (next.get(at) ?? null)]));
  return first.flatMap((one) =>
    (byFile.get(one.is) ?? []).map((next) => ({
      was: one.was,
      is: next.is,
      before: through(one.before, next.before),
      after: through(one.after, next.after),
      isSameWhole: one.isSameWhole && next.isSameWhole,
    })),
  );
};

/**
 * `changes`, with each file that is `moved` where that says it is: git compares only two versions.
 * One that is in several files now, as when a rename was cut in two, is where git says.
 */
const withMoves = (changes: Changes, moved: readonly Moved[]): Changes => {
  const all = new Map(changes);
  const names = moved.flatMap(({ was, is }) =>
    was.path === null || is.path === null ? [] : [{ oldPath: was.path, path: is.path }],
  );
  for (const [oldPath, its] of Map.groupBy(names, (one) => one.oldPath)) {
    const [path, ...others] = new Set(its.map((one) => one.path));
    if (path === undefined || others.length > 0) continue;
    if (pathAfter(all.get(oldPath), oldPath) === path) continue;
    all.set(oldPath, { status: "renamed", oldPath, path });
  }
  return all;
};

/** The diff of `revs`; null when git did not say all of it. */
const versionAt = async (session: Session, revs: Revs): Promise<Version | null> => {
  const scope = { base: revs.left, head: revs.right };
  const { files, cached } = await scopeDiffLoad(session, scope, "shown");
  return cached ? { files, revs } : null;
};

/**
 * What became of each file of `then`: along the commits while its version is one of them. When that
 * was made again, first to what it is now, and along the commits from there; or straight to the
 * version of now, when it is none of them. Only the two versions count, not what the change was in
 * between: a line that is back is the line it was, also once its mark is gone.
 */
const movedBetween = async (session: Session, then: Version, now: Version): Promise<Moved[]> => {
  const along = async (from: Version): Promise<Moved[]> =>
    await linesMoved(session, await pairsAlong(session, from, now));
  if ((await sessionIncarnations(session)).hasRev(then.revs.right)) return await along(then);

  const { at, tip } = await counterpartOf(session, then.revs.right, now.revs.left);
  const byName = async (to: Version, ...by: readonly string[]): Promise<Moved[]> => {
    const lefts = await changesIn(session, then.revs.left, to.revs.left);
    const rights: Changes[] = [];
    let from = then.revs.right;
    for (const rev of by) {
      rights.push(await changesIn(session, from, rev));
      from = rev;
    }
    const pairs = pairsByName(then, to, (side, path) =>
      (side === "before" ? [lefts] : rights).reduce<string | null>(
        (isAt, changes) => isAt && pathAfter(changes.get(isAt), isAt),
        path,
      ),
    );
    return await linesMoved(session, pairs);
  };
  const { left, right } = now.revs;
  if (at === null) return await byName(now, tip, right);
  if (at === right) return await byName(now, right);
  const middle = await versionAt(session, { left, right: at });
  if (middle === null) throw notSaid(`what changed from ${left} to ${at}`);
  return inTwoSteps(await byName(middle, at), await along(middle));
};

/**
 * What became of the diff of `from` in that of `to`, whose files are `shown`, with nothing hidden.
 * Null when the versions of `from` are not here any more. Rejects when git does not say.
 */
export const pushBetween = async (
  session: Session,
  { from, to, shown }: { from: Revs; to: Revs; shown: readonly DiffFileInput[] },
): Promise<Push | null> => {
  const then = await versionAt(session, from);
  if (then === null) {
    const gone = await git.missingObjectsChecked([from.left, from.right], session.dir);
    if (gone !== null && gone.size > 0) return null;
    throw notSaid(`what changed from ${from.left} to ${from.right}`);
  }
  const [moved, lefts, rights] = await Promise.all([
    movedBetween(session, then, { files: shown, revs: to }),
    changesIn(session, from.left, to.left),
    changesIn(session, from.right, to.right),
  ]);
  const entriesAt = Map.groupBy(shown, ({ displayPath }) => displayPath ?? "");
  const byPathNow = Map.groupBy(moved, ({ is }) => is.displayPath ?? "");
  const linesIn = (its: readonly Moved[], side: Side): Set<number> =>
    new Set(its.flatMap((one) => [...one[side].values()].filter((line) => line !== null)));
  /** Whether what of the file at `path` is no line, else all of it, is what one of `its` was. */
  const isWhole = (path: string, its: readonly Moved[]): boolean => {
    const entries = entriesAt.get(path) ?? [];
    const lineless = entries.filter(isLineless);
    const same = new Set(its.filter((one) => one.isSameWhole).map(({ is }) => is));
    return (lineless.length > 0 ? lineless : entries).every((entry) => same.has(entry));
  };
  return {
    filesThen: then.files,
    files: new Map(
      [...Map.groupBy(moved, ({ was }) => was.displayPath ?? "")].map(([was, its]) => [
        was,
        [...Map.groupBy(its, ({ is }) => is.displayPath ?? "")].map(([path, one]) => ({
          path,
          entries: one,
          isSameWhole: isWhole(path, one),
        })),
      ]),
    ),
    changedThen: new Map(
      [...byPathNow].map(([path, its]) => [
        path,
        {
          before: linesIn(its, "before"),
          after: linesIn(its, "after"),
          whole: isWhole(path, its),
        },
      ]),
    ),
    changed: {
      // What the change makes of a file says nothing of where the base has it.
      before: lefts,
      after: withMoves(rights, moved),
    },
    from,
    to,
  };
};

/** Where the lines of a place are now. */
interface PlaceNow {
  place: WalkPlace;
  /** Whether they are all there with nothing between; else `place` is the first of them that are. */
  isWhole: boolean;
}

/** The lines from `from` to `to` as `hunks` move them; null when none is left. */
const rangeNow = (
  hunks: readonly LineMapHunk[],
  from: number,
  to: number,
): { from: number; to: number; isWhole: boolean } | null => {
  let first = from;
  let last = to;
  for (const [start, end] of unmappedIntervals(hunks, [from, to])) {
    if (start <= first) first = Math.max(first, end + 1);
    else last = Math.min(last, start - 1);
  }
  if (first > last) return null;
  // Lines put in between two of them.
  for (const { fromStart, fromCount } of hunks) {
    if (fromCount === 0 && first <= fromStart && fromStart < last) last = fromStart;
  }
  const isWhole = first === from && last === to;
  const start = mapLine(hunks, first)!;
  // It can end anywhere after the last line of its file, but no further than a number is exact.
  const end = Math.min(mapLine(hunks, last)!, Number.MAX_SAFE_INTEGER);
  return start <= end ? { from: start, to: end, isWhole } : null;
};

/** Finds each of `places` in the versions of now; null for one whose lines are gone. */
const placesNow = async (
  session: Session,
  { changed, from, to }: Push,
  places: readonly WalkPlace[],
): Promise<(place: WalkPlace) => PlaceNow | null> => {
  const mapsOn = async (side: Side): Promise<ReadonlyMap<string, LineMapPayload>> => {
    const paths = new Set(places.flatMap((place) => (place.side === side ? [place.path] : [])));
    const files = [...paths].flatMap((path) => {
      const file = changed[side].get(path);
      return file === undefined || file.status === "removed" ? [] : [file];
    });
    if (files.length === 0) return new Map();
    const revOf = (revs: Revs): string => (side === "before" ? revs.left : revs.right);
    // Both reject when git does not say, and neither starts more than a few processes.
    const [was, is] = await Promise.all([
      git.blobsAt(revOf(from), [...new Set(files.map(({ oldPath }) => oldPath))], session.dir),
      git.blobsAt(revOf(to), [...new Set(files.map(({ path }) => path))], session.dir),
    ]);
    return new Map(
      await mapBounded(files, AT_ONCE, async ({ oldPath, path }) => {
        const blobs = [was[oldPath] ?? ABSENT_BLOB, is[path] ?? ABSENT_BLOB] as const;
        return [oldPath, await lineMapOf(session, ...blobs, path)] as const;
      }),
    );
  };
  const [before, after] = await Promise.all([mapsOn("before"), mapsOn("after")]);
  const maps = { before, after };
  return (place) => {
    const { side, path } = place;
    const file = changed[side].get(path);
    if (file === undefined) return { place, isWhole: true };
    const map = maps[side].get(path);
    if (map === undefined || map.status === "absent") return null;
    const now = rangeNow(map.hunks, place.from, place.to);
    if (now === null) return null;
    const { isWhole, ...lines } = now;
    return { place: { side, path: file.path, ...lines }, isWhole };
  };
};

type Opener = { at?: WalkPlace[] };

/** `drawing` with `change` made to each thing in it. An arrow has no room to say that it is old. */
const withOpeners = (
  drawing: WalkDrawing,
  change: <T extends Opener>(one: T, canBeOld: boolean) => T,
): WalkDrawing => {
  const mark = <T extends Opener>(one: T): T => change(one, true);
  switch (drawing.kind) {
    case "timeline":
      return { ...drawing, spans: drawing.spans.map(mark) };
    case "table":
      return { ...drawing, rows: drawing.rows.map((row) => row.map(mark)) };
    case "flow": {
      const arrows = drawing.arrows.map((arrow) => change(arrow, false));
      return { ...drawing, boxes: drawing.boxes.map(mark), arrows };
    }
    case "strips": {
      const strips = drawing.strips.map((strip) => ({ ...strip, cells: strip.cells.map(mark) }));
      return { ...drawing, strips };
    }
    default:
      return drawing satisfies never;
  }
};

const placesIn = ({ claims, parts }: SavedWalk): WalkPlace[] => {
  const places: WalkPlace[] = claims.flatMap(({ files }) =>
    files.flatMap(({ look, sentence, check, test }) => [
      ...(look ? [look] : []),
      ...(sentence ? [sentence.at] : []),
      ...(check ? [check.at] : []),
      ...(test ? [test.change, test.asserted] : []),
    ]),
  );
  for (const { drawing } of parts.flatMap(({ pictures }) => pictures)) {
    withOpeners(drawing, (one) => {
      places.push(...(one.at ?? []));
      return one;
    });
  }
  return places;
};

const rangesOf = (lines: Iterable<number>): LineRange[] =>
  setToIntervals(lines).map(([start, end]) => ({ start, end }));

const numbersIn = (ranges: readonly LineRange[]): number[] =>
  ranges.flatMap(({ start, end }) =>
    Array.from({ length: end - start + 1 }, (_, nth) => start + nth),
  );

/** What a claim has now of one of its files, `of`, as that was then. */
interface Kept {
  of: ClaimedFile;
  now: ClaimedFile;
}

/**
 * `file`, the lines a claim had then, in each file of now that has some of them. What else is new
 * of such a file, as its mode, is not the claim's.
 */
const movedOf = (
  { files, changedThen }: Push,
  file: ClaimedFile,
  isLinelessNow: (path: string) => boolean,
): Kept[] =>
  (files.get(file.path) ?? []).flatMap(({ path, entries, isSameWhole: isSame }) => {
    const linesOn = (side: Side): LineRange[] =>
      rangesOf(
        numbersIn(file.lines[side]).flatMap((line) =>
          entries.flatMap((one) => one[side].get(line) ?? []),
        ),
      );
    const lines = { before: linesOn("before"), after: linesOn("after") };
    // What is no line of a file goes with a claim on it, so it has to be the change it was.
    const hasOnlyLines = file.hasOnlyLines === true || changedThen.get(path)?.whole !== true;
    const isKept = isLinelessNow(path)
      ? isSame && file.hasOnlyLines !== true
      : lines.before.length + lines.after.length > 0;
    return isKept
      ? [{ of: file, now: { path, lines, ...(hasOnlyLines ? { hasOnlyLines } : {}) } }]
      : [];
  });

/**
 * A name for what a push cuts from a group: the same while the first file of it is, and that of no
 * other stop, whatever is cut from the group later or in a conversation that goes on with it.
 */
const cutName = (conversation: string, [first]: readonly Kept[]): string =>
  createHash("sha256")
    .update(`${conversation}\0${first?.of.path ?? ""}`)
    .digest("hex")
    .slice(0, 12);

/** Whether a line that `file` had then is in none of the files it is now. */
const isEditedIn = ({ files }: Push, { path, lines }: ClaimedFile): boolean => {
  const its = (files.get(path) ?? []).flatMap(({ entries }) => entries);
  return (["before", "after"] as const).some((side) =>
    numbersIn(lines[side]).some((line) =>
      its.every((one) => (one[side].get(line) ?? null) === null),
    ),
  );
};

/**
 * `saved` in the versions of now, whose diff is `shown` with nothing hidden, with how many
 * explanations are gone from it, and how many are of before the push. Those are of the versions
 * alone: what is hidden is not gone. `conversation` is the one that saved it.
 */
export const pushed = async (
  session: Session,
  push: Push,
  saved: SavedWalk,
  shown: readonly DiffFileInput[],
  conversation: string,
): Promise<SavedWalk & { gone: number; old: number }> => {
  const placeNow = await placesNow(session, push, placesIn(saved));
  const taken = takenIn(shown);
  const editsAt = editsIn(shown);
  const linelessNow = new Set(shown.filter(isLineless).map(({ displayPath }) => displayPath ?? ""));
  let old = 0;
  /** What is said from before the push, of what was changed since. */
  const aged = new Set<unknown>();

  /** What is said of `file`, about what is there still. */
  const saidOf = (file: ClaimedFile): Partial<ClaimedFile> => {
    const { look, sentence, check, test } = file;
    const isEdited = isEditedIn(push, file);
    const said = <T extends { at: WalkPlace }>(one: T | undefined): T | undefined => {
      const now = one && placeNow(one.at);
      if (!now) return undefined;
      if (now.isWhole && !isEdited) return { ...one, at: now.place };
      const its = { ...one, at: now.place, isOld: true as const };
      aged.add(its);
      return its;
    };
    // These have no words to say that they are old, so they stay only while nothing changed.
    const [looked, change, asserted] = [look, test?.change, test?.asserted].map((place) => {
      const now = isEdited ? null : place && placeNow(place);
      return now?.isWhole ? now.place : undefined;
    });
    const [sentenceNow, checkNow] = [said(sentence), said(check)];
    return {
      ...(looked ? { look: looked } : {}),
      ...(sentenceNow ? { sentence: sentenceNow } : {}),
      ...(checkNow ? { check: checkNow } : {}),
      ...(change && asserted ? { test: { change, asserted } } : {}),
    };
  };

  /** Those of `kept` that nobody has yet, which they have from then on. */
  const take = (kept: readonly Kept[], title: string): Kept[] =>
    kept.flatMap(({ of, now }) => {
      const got = claimLines(taken, { ...now, by: title });
      return "problem" in got ? [] : [{ of, now: { ...now, lines: got.lines } }];
    });

  /** `kept`, each with what is said of the file it was, once. */
  const told = (kept: readonly Kept[]): Map<Kept, ClaimedFile> =>
    new Map(
      [...Map.groupBy(kept, ({ of }) => of)].flatMap(([file, its]) => {
        // It can be two by now, removed under one name and added under another.
        const teller = its.find(({ now }) => now.lines.after.length > 0) ?? its[0];
        return its.map((one) => [one, one === teller ? { ...one.now, ...saidOf(file) } : one.now]);
      }),
    );

  const { settled } = settle(push.filesThen, saved.claims);
  const claims = settled.flatMap(({ claim, files: had }): Claim[] => {
    const moved = had.flatMap((file) => movedOf(push, file, (path) => linelessNow.has(path)));
    if (claim.kind === "story") {
      return [withFilesOnce({ ...claim, files: [...told(take(moved, claim.title)).values()] })];
    }
    // The places that are still that edit and nothing more. The others are marked by themselves.
    const candidates = moved.map(({ now }) => now);
    const places = placesOf(taken, editsAt, { ...claim, files: candidates });
    const linesOf = linesAt(places);
    const grouped = take(
      moved.flatMap(({ of, now }) => {
        const lines = linesOf(now.path);
        return lines ? [{ of, now: { ...now, lines } }] : [];
      }),
      claim.title,
    );
    const others = take(moved, claim.title);
    const said = told([...grouped, ...others]);
    const filesOf = (its: readonly Kept[]): ClaimedFile[] => its.flatMap((one) => said.get(one)!);
    const { swaps: _, places: __, ...plain } = claim;
    const story = withFilesOnce({ ...plain, kind: "story", files: filesOf(others) });
    if (grouped.length === 0) return [story];
    return [
      withFilesOnce({ ...claim, files: filesOf(grouped) }),
      {
        ...story,
        id: `${claim.id}.edited-${cutName(conversation, others)}`,
        title: `${claim.title}, edited since`,
      },
    ];
  });

  // Two files can have become one, which has room for what was said of one of them.
  const explanationsIn = (its: readonly Pick<Claim, "files">[]) =>
    its.flatMap(({ files: all }) =>
      all.flatMap(({ sentence, check }) => [sentence ?? [], check ?? []].flat()),
    );
  const stillSaid = explanationsIn(claims);
  const gone = explanationsIn(settled).length - stillSaid.length;
  old += stillSaid.filter((one) => aged.has(one)).length;

  const partsLeft = new Set(
    claims.flatMap((claim) => (claim.files.length > 0 ? [claim.part] : [])),
  );
  const parts = saved.parts.map((part) => ({
    ...part,
    pictures: part.pictures.map((picture) => ({
      ...picture,
      drawing: withOpeners(picture.drawing, (one, canBeOld) => {
        if (one.at === undefined) return one;
        const places = one.at.map(placeNow);
        const at = places.flatMap((now) => now?.place ?? []);
        if (places.every((now) => now?.isWhole)) return { ...one, at };
        // An arrow opens the lines it goes between, so it needs them all.
        if (!canBeOld) return { ...one, at: undefined };
        if (partsLeft.has(part.part)) old += 1;
        return { ...one, at: at.length > 0 ? at : undefined, isOld: true };
      }),
    })),
  }));
  return { claims, parts, gone, old };
};

const linesWhere = (ranges: readonly LineRange[], isIn: (line: number) => boolean): LineRange[] =>
  rangesOf(numbersIn(ranges).filter(isIn));

/**
 * `file`, what nobody has of it, in two: what was changed then too, and what is new since. With
 * `isOne` it is not cut: any news in it is all of it.
 */
export const cutByNews = (
  file: WalkFile,
  changedThen: ReadonlyMap<string, ChangedThen>,
  isOne: boolean,
): { known: WalkFile[]; added: WalkFile[] } => {
  const was = changedThen.get(file.path);
  const lines = (isKnown: boolean): WalkFile["lines"] => ({
    before: linesWhere(file.lines.before, (line) => (was?.before.has(line) ?? false) === isKnown),
    after: linesWhere(file.lines.after, (line) => (was?.after.has(line) ?? false) === isKnown),
  });
  const added = lines(false);
  const hasAdded = added.before.length + added.after.length > 0;
  if (isOne || file.isLineless) {
    const isNew = hasAdded || (file.isLineless === true && was?.whole !== true);
    return isNew ? { known: [], added: [file] } : { known: [file], added: [] };
  }
  const known = lines(true);
  return {
    known: known.before.length + known.after.length > 0 ? [{ ...file, lines: known }] : [],
    added: hasAdded ? [{ ...file, lines: added }] : [],
  };
};
