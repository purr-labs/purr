// Places in the code, as a model names them: whether they are there, and those an answer's text
// points at.
import type { AiPlace } from "@purr/api-types";

import {
  BlobRangeTooLargeError,
  GitError,
  readBlobRange,
  requireObject,
  treeEntryAt,
} from "../git.ts";
import type { RepoSides } from "./tools/repo.ts";

/** Lines of a file on one side of the change. */
export interface CodePlace {
  side: "before" | "after";
  path: string;
  from: number;
  to: number;
}

/** What is wrong with `place` in `repo`, in words; null when its lines are there. */
export const placeProblem = async (
  repo: RepoSides,
  { side, path, from, to }: CodePlace,
  signal?: AbortSignal,
): Promise<string | null> => {
  const options = { dir: repo.dir, ...(signal ? { signal } : {}) };
  // As git prints a path: any other spelling would name a file the page cannot find.
  const canonical =
    !path.includes("\0") &&
    path.split("/").every((name) => name !== "" && name !== "." && name !== "..");
  const entry = canonical ? await treeEntryAt(repo[side], path, options) : null;
  if (entry === null) return `No file ${path} on the ${side} side.`;
  if (entry.kind !== "file") return `${path} is not a file.`;
  if (from < 1 || to < from) return "The first line is at least 1, and the last not before it.";
  try {
    const { lines } = await readBlobRange(entry.oid, to, to, { ...options, noFetch: true });
    return lines.length > 0 ? null : `${path} has no line ${String(to)} on the ${side} side.`;
  } catch (error) {
    // Too long to read, so there.
    if (error instanceof BlobRangeTooLargeError) return null;
    if (error instanceof GitError) await requireObject(entry.oid, options);
    throw error;
  }
};

/** The most places looked for in one answer, and how long all their names may be. */
const MAX_PLACES = 100;
const MAX_NAMED_CHARS = 10_000;

/** `path:line` or `path:line-line`, alone in a code span. */
const NAMED = /`([^`\n]{1,1000}?):(\d{1,7})(?:-(\d{1,7}))?`/g;

/**
 * The code `text` names that is there: after the change, or else before it. Once `signal` aborts,
 * what was found by then.
 */
export const placesIn = async (
  text: string,
  repo: RepoSides,
  signal: AbortSignal,
): Promise<AiPlace[]> => {
  const named = new Map(
    [...text.matchAll(NAMED)].map(([span, path = "", from, to = from]) => [
      span.slice(1, -1),
      { path, from: Number(from), to: Number(to) },
    ]),
  );
  const places: AiPlace[] = [];
  let chars = 0;
  for (const [span, { path, from, to }] of [...named].slice(0, MAX_PLACES)) {
    chars += span.length;
    if (chars > MAX_NAMED_CHARS) break;
    for (const side of ["after", "before"] as const) {
      try {
        if ((await placeProblem(repo, { side, path, from, to }, signal)) !== null) continue;
      } catch (error) {
        if (signal.aborted) return places;
        throw error;
      }
      places.push({
        text: span,
        path,
        line: from,
        side: side === "after" ? "RIGHT" : "LEFT",
        rev: repo[side],
      });
      break;
    }
  }
  return places;
};
