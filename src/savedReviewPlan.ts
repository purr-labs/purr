// What a rewrite of the PR's commits leaves of its reviews once the marks are carried
// (`carryOver.ts`): the lines no mark speaks for go on as saved reviews, less those whose going, or
// coming back, was reviewed on the commits of before.

import { randomUUID } from "node:crypto";
import type { Mark } from "@purr/api-types";
import { ALL_CONTEXT } from "@purr/scope";
import {
  namesakesFor,
  partOf,
  pathAtHead,
  sessionOn,
  settledOn,
  type OldChain,
  type SettledLines,
} from "./changedSinceReview.ts";
import * as git from "./git.ts";
import {
  firstNameOf,
  isLost,
  lostIdentity,
  recordIdentity,
  sessionIncarnations,
  type RelatableRecord,
} from "./incarnations.ts";
import { mapBounded } from "./mapBounded.ts";
import { linesOfRanges, mergeIntervals, setToIntervals } from "./marks.ts";
import type { Session } from "./review.ts";
import { blobsOfSaved, versionOf } from "./savedReviews.ts";
import {
  ABSENT_BLOB,
  carryOversNow,
  type ReturnedFile,
  type SavedReview,
  type SavedVersion,
} from "./state.ts";

/** The lines of a stranded mark that were carried nowhere, by the side of its own blobs. */
export interface LeftLines {
  mark: Mark;
  added: number[];
  deleted: number[];
}

export interface SavedPlan {
  /** All the PR's saved reviews from now on, and the versions they name. */
  saved: SavedReview[];
  versions: SavedVersion[];
  /** Marks whose version git could not read: they stay as they are, and are tried again. */
  unread: ReadonlySet<string>;
  /** Git failed for something: planned again by a later session build. */
  incomplete: boolean;
}

export interface SavedPlanDeps {
  /** The old chains git can read that have the commit `rev`: first the one to go by. */
  chainsOf: (rev: string) => readonly OldChain[];
  /** Whether git can read the commit `rev`. */
  canRead: (rev: string) => boolean;
  /** Where `path` at `from` is at `to`: null when `to` has no such file, undefined when git failed. */
  follow: (path: string, from: string, to: string) => Promise<string | null | undefined>;
}

/** Records whose files are looked up, or versions read, at a time. */
const GIT_CONCURRENCY = 8;

type LineRange = [number, number];

const NOTHING: SavedReview["before"] = { blob: ABSENT_BLOB, lines: [] };

/** Where a record's file is now (`SavedReview.path`). */
type Place = Pick<SavedReview, "path" | "identityAt" | "markedAt">;

export const planSaved = async (
  session: Session & { dir: string },
  lines: readonly LeftLines[],
  stranded: ReadonlySet<string>,
  { chainsOf, canRead, follow }: SavedPlanDeps,
): Promise<SavedPlan> => {
  const { dir, base, head, state } = session;
  let incomplete = false;
  const left = lines.filter(
    ({ mark, added, deleted }) => added.length + deleted.length > 0 && mark.path,
  );
  const kept = state.saved ?? [];
  const strandedSaved = kept.filter(({ markedAt }) => stranded.has(markedAt));

  // One session for each old chain, as what is known of its commits is kept by session.
  const sessions = new Map<OldChain, Session>();
  const prOn = (chain: OldChain): Session => {
    let old = sessions.get(chain);
    if (!old) sessions.set(chain, (old = sessionOn(session, chain)));
    return old;
  };
  /** The PR as it was with its commit `rev`; undefined when git cannot read that. */
  const prWith = (rev: string): Session | undefined => {
    const [chain] = chainsOf(rev);
    return chain && prOn(chain);
  };

  // What was settled on the commits of before, by the rules the signal has for those of now.
  const answers = new Map<Session, ReadonlyMap<string, SettledLines>>();
  const reviewed = [...left.map(({ mark }) => mark), ...strandedSaved];
  for (const old of new Set(reviewed.flatMap(({ markedAt }) => prWith(markedAt) ?? []))) {
    const answer = await settledOn(old);
    if (answer) answers.set(old, answer);
  }
  /**
   * The deletions of `ranges` that were settled by the end of the commits of `record`, with the version
   * of its file there (`SettledLines.undone`). Undefined when there are none.
   */
  const undoneOf = async (
    record: RelatableRecord,
    ids: readonly string[],
    ranges: LineRange[],
    earlier?: SavedReview["settled"],
  ): Promise<SavedReview["settled"]> => {
    const old = prWith(record.markedAt);
    const now = linesOfRanges(ranges).filter((line) =>
      ids.some((id) => isSettledAs(id, "undone", line)),
    );
    if (!old || (now.length === 0 && !earlier)) return undefined;
    const path = pathAtHead(await sessionIncarnations(old), old.head, record);
    const blob = path === null ? null : await blobIn(old.head, path);
    if (!blob) return undefined;
    const known = earlier?.blob === blob ? earlier.lines : [];
    const all = mergeIntervals([...known, ...setToIntervals(now)]);
    return all.length > 0 ? { blob, lines: all } : undefined;
  };
  const hasAnswer = (rev: string): boolean => {
    const old = prWith(rev);
    return old !== undefined && answers.has(old);
  };
  const isSettledAs = (id: string, side: keyof SettledLines, line: number): boolean =>
    [...answers.values()].some((answer) => answer.get(id)?.[side].has(line) === true);
  const identityRev = ({ identityAt, markedAt }: RelatableRecord): string => identityAt ?? markedAt;
  /**
   * Whether it was reviewed that the added `line` of a record is gone. Without the commits of before
   * only a removal reviewed in that very version of that very file says so: other files can have had
   * its name and contents. For a file that was gone already it always does, as those commits may have
   * a new one of its name with the line.
   */
  const isGoneReviewed = (
    record: RelatableRecord & { id: string; newBlob: string },
    line: number,
  ): boolean =>
    isSettledAs(record.id, "gone", line) ||
    ((isLost(record) || !hasAnswer(record.markedAt)) &&
      state.marks.some(
        (m) =>
          m.oldBlob === record.newBlob &&
          m.oldRange !== null &&
          line >= m.oldRange[0] &&
          line <= m.oldRange[1] &&
          m.path === record.path &&
          identityRev(m) === identityRev(record),
      ));

  const blobIn = async (rev: string, path: string): Promise<string | null | undefined> => {
    const blobs = await git.blobsAtChecked(rev, [path], dir);
    if (blobs === null) return undefined;
    const blob = blobs[path] ?? ABSENT_BLOB;
    return blob === ABSENT_BLOB ? null : blob;
  };

  /** Where the file of `record` is now; null when git failed. */
  const placeOf = async (record: RelatableRecord & { path: string }): Promise<Place | null> => {
    const { path, markedAt, identityAt = markedAt } = record;
    if (isLost(record)) return { path, identityAt, markedAt: head };
    const names = async (to: string): Promise<(string | null | undefined)[]> => {
      if (!canRead(identityAt)) return [path];
      const tip = identityAt === markedAt && to === head ? prWith(markedAt)?.head : undefined;
      const atTip = tip === undefined ? null : await follow(path, markedAt, tip);
      const viaTip = atTip == null ? atTip : await follow(atTip, tip!, to);
      return [viaTip, await follow(path, identityAt, to)];
    };
    for (const to of [head, base]) {
      for (const name of await names(to)) {
        if (name === undefined) return null;
        const blob = name === null ? null : await blobIn(to, name);
        if (blob === undefined) return null;
        if (blob !== null) return { path: name!, identityAt: to, markedAt: head };
      }
    }
    const old = prWith(markedAt);
    const own = old ? recordIdentity(await sessionIncarnations(old), record) : null;
    return { path, identityAt: lostIdentity(own ?? `${markedAt}:${path}`), markedAt: head };
  };

  /** The file of `mark` in the base it was reviewed over; null when that is not known. */
  const reviewedBase = async (mark: Mark & { path: string }): Promise<string | null> => {
    if ((mark.context ?? ALL_CONTEXT) === ALL_CONTEXT && !mark.exact) return mark.oldBlob;
    const from = mark.identityAt ?? mark.markedAt;
    const tip = prWith(mark.markedAt)?.head;
    const at = tip === undefined ? undefined : state.bases?.[tip];
    if (at === undefined || !canRead(from)) return null;
    // The PR can have merged its base since.
    const then = await git.mergeBaseOf(mark.markedAt, at, dir);
    if (then === null) return null;
    const path = await follow(mark.path, from, then);
    if (path === undefined) return null;
    return path === null ? ABSENT_BLOB : ((await blobIn(then, path)) ?? ABSENT_BLOB);
  };

  /** The names that the file of `record` had in the commits of before, each as one to look for again. */
  const namesOf = async (record: RelatableRecord): Promise<ReturnedFile[]> => {
    const names = new Map<string, ReturnedFile>();
    for (const old of chainsOf(record.markedAt).map(prOn)) {
      const inc = await sessionIncarnations(old);
      const id = recordIdentity(inc, record);
      if (id === null) continue;
      const identityAt = lostIdentity(id);
      // A merge can have made it another parent's file.
      const ids = [id, inc.continuedAs(id)];
      const held = old.pr.commits.flatMap(({ oid }) => ids.map((each) => inc.pathAt(oid, each)));
      for (const path of [...ids.map(firstNameOf), ...held]) {
        if (path === null) continue;
        names.set(path, { path, identityAt, markedAt: head, settled: NOTHING });
      }
    }
    return [...names.values()];
  };

  /**
   * The other files that may be the one of `each` (`namesakesFor`) where they are now, with what was
   * settled in each on the commits of before, and the names it and they had; null when git failed.
   */
  const returnedOf = async (each: SavedReview): Promise<ReturnedFile[] | null> => {
    const then = prWith(each.markedAt);
    const inc = then && (await sessionIncarnations(then));
    const namesakes = then && inc ? await namesakesFor(then, inc, [each]) : undefined;
    if (namesakes === null || namesakes?.isWhole(each) === false) return null;
    const files = (each.returned ?? []).filter((file) => !namesakes || isLost(file));
    files.push(...(await namesOf(each)));
    for (const file of namesakes?.filesOf(each) ?? []) {
      files.push(...(await namesOf(file)));
      // By the name it had last: by now the other can be that of a new file.
      const last = inc!.pathAt(then!.head, file.id);
      const { path, identityAt } = last === null ? file : { path: last, identityAt: then!.head };
      const part = partOf(each, file);
      const known = file.settled.blob === file.blob ? file.settled.lines : [];
      const now = linesOfRanges(part?.before.lines ?? []).filter((line) =>
        isSettledAs(part!.id, "undone", line),
      );
      files.push({
        ...file,
        path,
        identityAt,
        settled: { blob: file.blob, lines: mergeIntervals([...known, ...setToIntervals(now)]) },
      });
    }
    const found = new Map<string, ReturnedFile>();
    for (const { path, identityAt, markedAt, settled } of files) {
      const place = await placeOf({ path, identityAt, markedAt });
      if (!place) return null;
      if (isLost(place)) {
        // Another of this name is not known to be the one that was looked at.
        if (place.path !== each.reviewedPath)
          found.set(`lost ${place.path}`, { ...place, settled: NOTHING });
        continue;
      }
      const key = `${place.identityAt} ${place.path}`;
      // Without the commits of before all that says it is the same file is the name. And of two that
      // are one by now only one can have been looked at.
      const isSame = canRead(identityAt) && !found.has(key);
      found.set(key, { ...place, settled: isSame ? settled : NOTHING });
    }
    return [...found.values()];
  };

  const known = new Map<string, Promise<SavedVersion | null>>(
    (state.versions ?? []).map((version) => [version.id, Promise.resolve(version)]),
  );
  /** Whether `blob` is kept, from now on if git can read it. */
  const keep = async (blob: string): Promise<boolean> => {
    if (blob === ABSENT_BLOB) return true;
    let version = known.get(blob);
    if (!version) known.set(blob, (version = versionOf(blob, dir)));
    return (await version) !== null;
  };

  const lastHead = state.heads?.at(-1);
  const last = lastHead === undefined ? undefined : carryOversNow(state, lastHead).at(-1);
  /**
   * Whether the carry-over before this one could not place `each` either, and the PR was not opened at
   * another head since, where it can have been compared.
   */
  const wasLeft = ({ markedAt }: SavedReview): boolean =>
    last?.revisions.includes(markedAt) === true;
  const moved = await mapBounded(strandedSaved, GIT_CONCURRENCY, async (each) => {
    const record = { ...each, newBlob: each.after.blob };
    const after = setToIntervals(
      linesOfRanges(each.after.lines).filter((line) => !isGoneReviewed(record, line)),
    );
    const before = each.before.lines;
    if (after.length + before.length === 0) return [];
    const returned = before.length > 0 ? await returnedOf(each) : [];
    const place = returned && (await placeOf(each));
    // Left at its commit it is tried again.
    if (!place) {
      incomplete = true;
      if (wasLeft(each)) return [each];
      // Seen was at most that some of it could not be compared, and now none of it can.
      const { uncomparedSeen: _, ...unseen } = each;
      return [unseen];
    }
    const settled = isLost(each)
      ? undefined
      : await undoneOf(each, [each.id], before, each.settled);
    const { returned: _, settled: __, uncomparedSeen, ...rest } = each;
    const isKept = (await Promise.all(blobsOfSaved([each]).map(keep))).every(Boolean);
    return [
      {
        ...rest,
        ...place,
        ...(settled ? { settled } : {}),
        ...(returned.length > 0 ? { returned } : {}),
        // It can be compared by now: that it could not be says nothing of what is found.
        ...(uncomparedSeen && !isKept ? { uncomparedSeen } : {}),
        after: { ...each.after, lines: after },
      },
    ];
  });

  // One for each version reviewed at a commit, against each it was compared with.
  const groups = new Map<string, LeftLines[]>();
  for (const each of left) {
    const { mark } = each;
    const added = each.added.filter((line) => !isGoneReviewed(mark, line));
    if (added.length + each.deleted.length === 0) continue;
    const key = [mark.markedAt, mark.path, mark.newBlob, mark.oldBlob].join("\0");
    const group = groups.get(key);
    if (group) group.push({ ...each, added });
    else groups.set(key, [{ ...each, added }]);
  }
  const unread = new Set<string>();
  const added = await mapBounded([...groups.values()], GIT_CONCURRENCY, async (group) => {
    const { mark } = group[0]!;
    const record = { ...mark, path: mark.path! };
    const place = await placeOf(record);
    const inBase = await reviewedBase(record);
    const before = { blob: mark.oldBlob, lines: setToIntervals(group.flatMap((g) => g.deleted)) };
    if (!place || !(await keep(mark.newBlob)) || !(await keep(mark.oldBlob))) {
      incomplete = true;
      for (const each of group) unread.add(each.mark.id);
      return null;
    }
    const settled = await undoneOf(
      record,
      group.map((g) => g.mark.id),
      before.lines,
    );
    const names = before.lines.length > 0 ? await namesOf(record) : [];
    const returned = names.filter(({ path }) => path !== record.path);
    return {
      id: randomUUID(),
      reviewedAt: mark.markedAt,
      reviewedPath: record.path,
      ...place,
      before,
      after: { blob: mark.newBlob, lines: setToIntervals(group.flatMap((g) => g.added)) },
      base: inBase !== null && (await keep(inBase)) ? inBase : null,
      ...(settled ? { settled } : {}),
      ...(returned.length > 0 ? { returned } : {}),
    };
  });
  const saved = [
    ...kept.filter((each) => !strandedSaved.includes(each)),
    ...moved.flat(),
    ...added.filter((each) => each !== null),
  ];
  const versions = await Promise.all(blobsOfSaved(saved).flatMap((blob) => known.get(blob) ?? []));
  return {
    saved,
    versions: versions.filter((version) => version !== null),
    unread,
    incomplete,
  };
};
