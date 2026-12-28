// Reviews whose commits a rewrite of the PR took away (`SavedReview`): the versions they were of,
// kept so that they can be compared with any later head, in a clone that never had them.

import { deflateSync, inflateSync } from "node:zlib";
import * as git from "./git.ts";
import { advanceHistoryGeneration } from "./historyGeneration.ts";
import type { Session } from "./review.ts";
import { ALL_CONTEXT } from "@purr/scope";
import { ABSENT_BLOB, type Mark, type SavedReview, type SavedVersion } from "./state.ts";

/** The version `blob` as it is kept; null when git cannot read it. */
export const versionOf = async (blob: string, dir: string): Promise<SavedVersion | null> => {
  const bytes = await git.blobBytesOrNull(blob, dir);
  return bytes && { id: blob, text: deflateSync(bytes).toString("base64") };
};

/** The versions `saved` compares, each once. */
export const blobsOfSaved = (saved: readonly SavedReview[]): string[] => [
  ...new Set(
    saved
      .flatMap(({ after, before, base }) => [after.blob, before.blob, base])
      .filter((blob): blob is string => blob !== null && blob !== ABSENT_BLOB),
  ),
];

/** Those of `versions` that `saved` names. */
export const versionsOf = (
  saved: readonly SavedReview[],
  versions: readonly SavedVersion[] = [],
): SavedVersion[] => {
  const named = new Set(blobsOfSaved(saved));
  return versions.filter(({ id }) => named.has(id));
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: the saved reviews git can read all of, by session
const readable = new WeakMap<Session, readonly SavedReview[]>();

/**
 * Gives git the kept versions the session's clone lacks, as fetching their commits would. Answers
 * the blobs of `saved` that are still not there: nothing can be said of a review that names one.
 */
export const restoreVersions = async (
  session: Session,
  saved: readonly SavedReview[],
): Promise<ReadonlySet<string>> => {
  const { dir, state, clone, owner } = session;
  if (saved.length === 0 || readable.get(session) === saved) return new Set();
  // In a clone that is not Purr's, others may read what is added, and it would stay there.
  if (dir && !clone?.managed) await git.givePrivateObjects(dir, owner.scope);
  const missing = await git.missingObjects(blobsOfSaved(saved), dir);
  const kept = new Map((state.versions ?? []).map(({ id, text }) => [id, text]));
  let isRestored = false;
  for (const blob of missing) {
    const text = kept.get(blob);
    if (text === undefined) continue;
    let bytes: Uint8Array;
    try {
      bytes = inflateSync(Buffer.from(text, "base64"));
    } catch {
      continue;
    }
    if ((await git.writeBlob(bytes, dir)) === blob) {
      missing.delete(blob);
      isRestored = true;
    }
  }
  if (isRestored) advanceHistoryGeneration(session);
  if (missing.size === 0) readable.set(session, saved);
  return missing;
};

/** The records the signal reads `saved` as: one for each run of its lines. */
export const marksOf = (saved: SavedReview): Mark[] => {
  const { id, path, identityAt, markedAt, after, before } = saved;
  const mark = (key: string, lines: Pick<Mark, "newRange" | "oldRange">): Mark => ({
    id: `${id}:${key}`,
    newBlob: after.blob,
    oldBlob: before.blob,
    ...lines,
    markedAt,
    path,
    context: ALL_CONTEXT,
    identityAt,
  });
  return [
    ...after.lines.map((newRange, i) => mark(`R${String(i)}`, { newRange, oldRange: null })),
    ...before.lines.map((oldRange, i) => mark(`L${String(i)}`, { newRange: null, oldRange })),
  ];
};

/**
 * The version `saved` is of, with what the base changed since, `now` being the file in the base of
 * today: what the review would be compared from had its commit been rebased. The version itself when
 * the base of the review is not known, or git merges no such files: what the base brought is then
 * asked for too.
 */
export const replayed = async (
  { after, base }: SavedReview,
  now: string,
  dir: string,
): Promise<string> => {
  if (base === null || after.blob === ABSENT_BLOB || now === ABSENT_BLOB) return after.blob;
  if (now === base || now === after.blob) return after.blob;
  const merged = await git.mergeBlobs(
    { ours: after.blob, base: base === ABSENT_BLOB ? null : base, theirs: now },
    dir,
  );
  return merged ?? after.blob;
};
