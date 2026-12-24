/**
 * The shown diff every reader of a scope sees: git's, parsed, with misaligned
 * regions repaired (realign.ts). The pane, the review overlay and the
 * moved-code worker all read their files here, so they agree on every row.
 *
 * What stays on git's own diff: the patch a reader copies, the position a
 * commit comment is sent to GitHub with, line maps, and churn counts.
 */

import type { DiffFile } from "@purr/api-types";
import * as git from "./git.ts";
import { mayRealign, realign, type SideText } from "./realign.ts";
import { policyFor } from "./whitespace.ts";

/** The largest side realigned. Fixed per file, so a file's rows never depend on the request. */
const MAX_SIDE_BYTES = 2 * 1024 * 1024;
/** How much text is read, and held, at once. */
const MAX_BATCH_BYTES = 16 * 1024 * 1024;

export interface ShownDiffOptions {
  /** The context `raw` was diffed with. */
  context: number;
  dir?: string;
  signal?: AbortSignal;
}

/**
 * The files of `raw`, a `git diff --full-index` patch. Throws when a file to
 * realign can't be read, rather than showing rows another reader won't have.
 */
export const shownDiffFiles = async (
  raw: string,
  { context, dir, signal }: ShownDiffOptions,
): Promise<DiffFile[]> => {
  const files = git.parseDiff(raw);
  // Where indentation is syntax, a re-indented line is a different line.
  const candidates = files.filter(
    (file) => file.oldBlob && file.newBlob && policyFor(file) === "all" && mayRealign(file),
  );
  const sizes = await git.blobSizes(
    candidates.flatMap((file) => [file.oldBlob!, file.newBlob!]),
    dir,
    signal,
  );
  const batches: DiffFile[][] = [];
  let held = Infinity;
  for (const file of candidates) {
    const [before, after] = [sizes.get(file.oldBlob!)!, sizes.get(file.newBlob!)!];
    if (Math.max(before, after) > MAX_SIDE_BYTES) continue;
    held += before + after;
    if (held > MAX_BATCH_BYTES) {
      batches.push([]);
      held = before + after;
    }
    batches.at(-1)!.push(file);
  }
  const repaired = new Map<DiffFile, DiffFile>();
  for (const batch of batches) {
    const oids = batch.flatMap((file) => [file.oldBlob!, file.newBlob!]);
    const texts = await git.blobTexts(oids, dir, signal);
    const side = (oid: string): SideText => {
      const text = texts.get(oid)!;
      return { lines: git.blobLineArray(text), finalNewline: text.endsWith("\n") };
    };
    for (const file of batch) {
      repaired.set(file, realign(file, side(file.oldBlob!), side(file.newBlob!), context));
      // A scope can hold many files, and the server answers other requests on this thread.
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
  }
  return files.map((file) => repaired.get(file) ?? file);
};
