// A change cut into numbered pieces, one for each hunk, as the model is shown it and names it. The
// numbers are the order of the diff between two revisions, so they are the same whenever it is read
// again. They stay between purr and the model: what is saved are lines.
import type { DiffFile, LineRange, WalkLines, WalkPlace } from "@purr/api-types";
import { z } from "zod";
import { diffLineText } from "../ai/tools/change.ts";
import { hasRoom, lineBytes, MAX_LINE_CHARS, type RepoSides } from "../ai/tools/repo.ts";
import { answered, defineTool, refused, type Tool } from "../ai/tools/tool.ts";
import { createCache, createDisposerScope } from "../cache.ts";
import { OutputTooLongError, rawDiffWithin } from "../git.ts";
import { changedLinesOf, setToIntervals } from "../marks.ts";
import { BadRequest } from "../scope.ts";
import { shownDiffFiles } from "../shownDiff.ts";
import { untilAborted } from "../untilAborted.ts";
import type { Taken } from "./claims.ts";
import { REST_WORDS, restOf } from "./rest.ts";

/** The lines around a change that the model sees; which lines are changed does not depend on it. */
const CONTEXT = 3;
/** The longest diff walked through. */
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
export interface Piece {
  /** From 1, in the order of the diff. */
  number: number;
  /** As `DiffFile.displayPath`. */
  path: string;
  rows: DiffFile["hunks"][number]["lines"];
  /** The changed lines in it. */
  lines: WalkLines;
  /** How many those are. */
  size: number;
}

/** A file with changed lines. */
export interface PiecedFile {
  path: string;
  /** Its name on the before side, where that is another. */
  oldPath: string | null;
  pieces: Piece[];
  /** By which rule purr sets it aside as mechanical; null for a file that is to be placed. */
  setAside: string | null;
}

export interface PiecedChange {
  /** The files of the diff, as the marks read them. */
  files: readonly DiffFile[];
  pieces: readonly Piece[];
  byPath: ReadonlyMap<string, PiecedFile>;
  /** Files that changed without a line. */
  lineless: readonly string[];
}

const rangesOf = (lines: Iterable<number>): LineRange[] =>
  setToIntervals(lines).map(([start, end]) => ({ start, end }));

const cut = async ({ dir, before, after }: RepoSides): Promise<PiecedChange> => {
  const asked = { base: before, head: after, paths: [], renames: true, context: CONTEXT };
  let raw;
  try {
    raw = await rawDiffWithin(asked, MAX_DIFF_BYTES, { dir });
  } catch (error) {
    if (!(error instanceof OutputTooLongError)) throw error;
    throw new BadRequest("The change is too large to walk through.");
  }
  const files = await shownDiffFiles(raw, { context: CONTEXT, dir });
  // For one commit, attributes are read before that commit, where the reader's are of the whole
  // change. What only these say is mechanical is unplaced then, so it is still gone through.
  const rows = await restOf({ base: before, dir }, files);
  const rules = new Map(
    rows.flatMap(({ kind, paths }) => paths.map((path) => [path, REST_WORDS[kind].title])),
  );
  const pieces: Piece[] = [];
  const byPath = new Map<string, PiecedFile>();
  const lineless: string[] = [];
  for (const file of files) {
    const path = file.displayPath ?? "";
    const first = pieces.length;
    for (const hunk of file.hunks) {
      const { add, del } = changedLinesOf({ ...file, hunks: [hunk] });
      const size = add.size + del.size;
      if (size === 0) continue;
      const lines = { before: rangesOf(del), after: rangesOf(add) };
      pieces.push({ number: pieces.length + 1, path, rows: hunk.lines, lines, size });
    }
    const its = pieces.slice(first);
    if (its.length === 0) {
      lineless.push(path);
      continue;
    }
    // A file that became a link is there twice, removed and added.
    const known = byPath.get(path);
    if (known !== undefined) known.pieces = [...known.pieces, ...its];
    else {
      const oldPath = file.oldPath === path ? null : file.oldPath;
      byPath.set(path, { path, oldPath, pieces: its, setAside: rules.get(path) ?? null });
    }
  }
  return { files, pieces, byPath, lineless };
};

const cache = createCache<RepoSides, PiecedChange>(
  {
    name: "walkthrough-pieces",
    invalidation: { on: "never", why: "a function of revisions, which never change" },
    okTtlMs: Infinity,
    failureTtlMs: 0,
    // As many as answers can run at once.
    maxEntries: 4,
  },
  { scope: createDisposerScope() },
  ({ dir, before, after }) => [dir, before, after].join("\0"),
);

/** The change between `repo`'s two sides. Every call of a tool asks for it, so it is kept. */
export const piecesOf = async (repo: RepoSides, signal?: AbortSignal): Promise<PiecedChange> => {
  // Not stopped with one that waits: another can wait for the same.
  const load = cache.get(repo, async () => ({ kind: "ok", value: await cut(repo) }));
  return (await untilAborted(load, signal)).value;
};

/** `file`'s name on `side`. */
export const nameOn = (side: WalkPlace["side"], { path, oldPath }: PiecedFile): string =>
  side === "before" ? (oldPath ?? path) : path;

/** Whether some line of `place` is shown in `file`'s pieces, changed or beside a change. */
export const isShownIn = (file: PiecedFile, { path, side, from, to }: WalkPlace): boolean =>
  nameOn(side, file) === path &&
  file.pieces.some(({ rows }) =>
    rows.some((row) => {
      const line = side === "before" ? row.oldNumber : row.newNumber;
      return line !== null && line >= from && line <= to;
    }),
  );

/** Which of these changed lines of a file no stop has; null for none. */
export const freeIn = (
  taken: Taken,
  { path, lines }: Pick<Piece, "path" | "lines">,
): WalkLines | null => {
  const freeOn = (side: "before" | "after"): LineRange[] => {
    const owners = taken.get(path)?.[side];
    const free: number[] = [];
    for (const { start, end } of lines[side]) {
      for (let line = start; line <= end; line++) if (owners?.get(line) === null) free.push(line);
    }
    return rangesOf(free);
  };
  const free = { before: freeOn("before"), after: freeOn("after") };
  return free.before.length + free.after.length > 0 ? free : null;
};

/** The pieces to place that have a line no stop has. What purr sets aside may stay where it is. */
export const unplacedIn = ({ pieces, byPath }: PiecedChange, taken: Taken): Piece[] =>
  pieces.filter(
    (piece) => byPath.get(piece.path)?.setAside === null && freeIn(taken, piece) !== null,
  );

/** `path` in a prompt: it can have a line end in it, which would end the line it is in. */
const shownPath = (path: string): string =>
  // oxlint-disable-next-line no-control-regex -- these are what must not reach a prompt
  path.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?");

const lineText = ({ start, end }: LineRange): string =>
  start === end ? String(start) : `${String(start)}-${String(end)}`;

/** The first of `lines` that fit in `most` characters, and how many are left. */
const listed = (lines: readonly string[], most: number): string => {
  let room = most;
  const end = lines.findIndex((line) => (room -= line.length + 1) < 0);
  if (end === -1) return lines.join("\n");
  return [...lines.slice(0, end), `[${String(lines.length - end)} more]`].join("\n");
};

/** `pieces` by file, a line each: `src/a.ts (pieces 3-5, 9: 120 changed lines)`. */
const inShort = (
  pieces: readonly Piece[],
  most: number,
  note: (path: string) => string = () => "",
): string => {
  const lines = [...Map.groupBy(pieces, ({ path }) => path)].map(([path, its]) => {
    const numbers = rangesOf(its.map(({ number }) => number));
    const shown = numbers.slice(0, 20).map(lineText).join(", ");
    const size = its.reduce((sum, piece) => sum + piece.size, 0);
    const named = `${shown}${numbers.length > 20 ? ", …" : ""}`;
    const word = its.length === 1 ? "piece" : "pieces";
    return `${shownPath(path)} (${word} ${named}: ${String(size)} changed lines)${note(path)}`;
  });
  return listed(lines, most);
};

/** The most characters of the diff in a prompt, and of each list beside it. */
const MAX_DIFF_CHARS = 160_000;
const MAX_LIST_CHARS = 10_000;
/** What a line has beside its text: a sign, its number, a tab and its end. */
const LINE_HEAD_CHARS = 10;

const charsOf = ({ rows }: Piece): number =>
  rows.reduce((sum, { text }) => sum + Math.min(text.length, MAX_LINE_CHARS) + LINE_HEAD_CHARS, 0);

const headOf = ({ path, oldPath }: PiecedFile): string =>
  oldPath === null
    ? `== ${shownPath(path)}`
    : `== ${shownPath(path)} (its name before the change: ${shownPath(oldPath)})`;

/**
 * The diff of `pieces` for a prompt, as many as there is room for, with the names of the others.
 * `freeOf` gives the lines that are free of one that is placed in part.
 */
const quoted = (
  { byPath }: PiecedChange,
  pieces: readonly Piece[],
  freeOf: (piece: Piece) => WalkLines | null = () => null,
): string[] => {
  const shown: string[] = [];
  const unshown: Piece[] = [];
  let room = MAX_DIFF_CHARS;
  let last: string | null = null;
  for (const piece of pieces) {
    const chars = charsOf(piece);
    if (chars > room) {
      unshown.push(piece);
      continue;
    }
    room -= chars;
    const file = byPath.get(piece.path);
    if (file !== undefined && piece.path !== last) shown.push(headOf(file));
    last = piece.path;
    const free = freeOf(piece);
    const told = free === null ? "" : `, of which are free: ${freeText(free)}`;
    shown.push(`[piece ${String(piece.number)}${told}]`, ...piece.rows.map(diffLineText));
  }
  return [
    ...(shown.length > 0
      ? [
          `The diff, in numbered pieces. A line is + or - or a space, its number (old for removed lines, new for all others), a tab, its text:\n<diff>\n${shown.join("\n")}\n</diff>`,
        ]
      : []),
    ...(unshown.length > 0
      ? [
          `Not shown for its length, read these with read_pieces:\n${inShort(unshown, MAX_LIST_CHARS)}`,
        ]
      : []),
  ];
};

const freeText = ({ before, after }: WalkLines): string => {
  const some = (side: string, ranges: readonly LineRange[]): string[] =>
    ranges.length === 0 ? [] : [`${side} ${ranges.slice(0, 20).map(lineText).join(", ")}`];
  return [...some("before", before), ...some("after", after)].join("; ");
};

/** The whole change for a prompt: what is to be placed, and what purr places by itself. */
export const wholeChange = (change: PiecedChange): string[] => {
  const { pieces, byPath, lineless } = change;
  const ruleOf = ({ path }: Piece): string | null => byPath.get(path)?.setAside ?? null;
  const aside = pieces.filter((piece) => ruleOf(piece) !== null);
  return [
    ...quoted(
      change,
      pieces.filter((piece) => ruleOf(piece) === null),
    ),
    ...(aside.length > 0
      ? [
          `Set aside by purr as mechanical, each with its rule. Take one into a stop only if the change is about it, and read it with read_pieces first:\n${inShort(aside, MAX_LIST_CHARS, (path) => `: ${byPath.get(path)?.setAside ?? ""}`)}`,
        ]
      : []),
    ...(lineless.length > 0
      ? [
          `Files that changed without lines (renamed, binary, mode), which purr adds by itself:\n${listed(lineless.map(shownPath), MAX_LIST_CHARS)}`,
        ]
      : []),
  ];
};

/** What of the change is not placed, for a prompt. */
export const restOfChange = (change: PiecedChange, taken: Taken): string[] =>
  quoted(change, unplacedIn(change, taken), (piece) => {
    const free = freeIn(taken, piece);
    const isPart = countOf(free) < piece.size;
    return isPart ? free : null;
  });

const countOf = (lines: WalkLines | null): number =>
  [...(lines?.before ?? []), ...(lines?.after ?? [])].reduce(
    (sum, { start, end }) => sum + end - start + 1,
    0,
  );

/** The most numbers of pieces in one answer. */
const MAX_NAMED = 80;

/** For the model, once a stop is saved: what is still to be placed. */
export const leftText = (change: PiecedChange, taken: Taken): string => {
  const left = unplacedIn(change, taken).map(({ number }) => number);
  if (left.length === 0) return "Every changed line is placed.";
  const more = left.length > MAX_NAMED ? `, and ${String(left.length - MAX_NAMED)} more` : "";
  return `Not placed yet: pieces ${left.slice(0, MAX_NAMED).join(", ")}${more}.`;
};

/** Reads the pieces that a prompt had no room for, of any number of files. */
export const readPieces = (repo: RepoSides): Tool =>
  defineTool({
    name: "read_pieces",
    description:
      "Read numbered pieces of the diff, those not shown in the question, one after another, of " +
      "several files if they follow each other. A long answer comes in parts; use from for the next.",
    input: z.strictObject({
      first: z.int().min(1).describe("The number of the first piece."),
      last: z
        .int()
        .min(1)
        .optional()
        .describe("The last one, included. Without it, only the first."),
      from: z.int().min(1).optional().describe("The first line of the answer to show, from 1."),
    }),
    label: ({ first, last = first }) =>
      last === first ? String(first) : `${String(first)}-${String(last)}`,
    run: async ({ first, last = first, from = 1 }, signal, most) => {
      const change = await piecesOf(repo, signal);
      if (last < first) return refused("`last` is before `first`.");
      if (first > change.pieces.length) {
        return refused(`There are ${String(change.pieces.length)} pieces.`);
      }
      const shown: string[] = [];
      let skip = from - 1;
      let size = 0;
      for (const { number, path, rows } of change.pieces.slice(first - 1, last)) {
        // Its head, then its rows: only those that are shown are written out.
        for (let at = skip; at <= rows.length; at++) {
          const row = rows[at - 1];
          const text =
            row === undefined
              ? `[piece ${String(number)} of ${shownPath(path)}]`
              : diffLineText(row);
          size += lineBytes(text);
          if (shown.length > 0 && !hasRoom(size, most)) {
            const next = String(from + shown.length);
            return answered(
              [...shown, `[More follows. Read on with the same input and from: ${next}.]`].join(
                "\n",
              ),
            );
          }
          shown.push(text);
        }
        skip = Math.max(0, skip - rows.length - 1);
      }
      return answered(
        shown.length > 0 ? shown.join("\n") : `[They end before line ${String(from)}.]`,
      );
    },
  });
