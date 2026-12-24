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
  if (candidates.length === 0) return files;
  const texts = await git.blobTexts(
    candidates.flatMap((file) => [file.oldBlob!, file.newBlob!]),
    MAX_SIDE_BYTES,
    dir,
    signal,
  );
  const side = (oid: string): SideText | null => {
    const text = texts.get(oid);
    if (text === undefined || text === null) return null;
    return { lines: git.blobLineArray(text), finalNewline: text.endsWith("\n") };
  };
  const chosen = new Set(candidates);
  return files.map((file) => {
    if (!chosen.has(file)) return file;
    const before = side(file.oldBlob!);
    const after = side(file.newBlob!);
    return before && after ? realign(file, before, after, context) : file;
  });
};
