// A change cut into numbered pieces, one for each hunk, as the model is shown it and names it. The
// numbers are the order of the diff between two revisions, so they are the same whenever it is read
// again. They stay between purr and the model: what is saved are lines.
import type { DiffFile, LineRange, WalkLines, WalkPlace } from "@purr/api-types";
import { z } from "zod";
import { diffLineText } from "../ai/tools/change.ts";
import { hasRoom, lineBytes, MAX_LINE_CHARS, type RepoSides } from "../ai/tools/repo.ts";
import { answered, defineTool, refused, type Tool, type ToolAnswer } from "../ai/tools/tool.ts";
import { createCache, createDisposerScope } from "../cache.ts";
import { OutputTooLongError, rawDiffWithin } from "../git.ts";
import { changedLinesOf, setToIntervals } from "../marks.ts";
import { BadRequest } from "../scope.ts";
import { shownDiffFiles } from "../shownDiff.ts";
import { untilAborted } from "../untilAborted.ts";
import { claimLines, takenIn, type Claim, type Taken } from "./claims.ts";
import { REST_WORDS, restOf } from "./rest.ts";
import { savedIn } from "./saved.ts";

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

const cut = async ({ dir, before, after, isWhole }: RepoSides): Promise<PiecedChange> => {
  const asked = { base: before, head: after, paths: [], renames: true, context: CONTEXT };
  let raw;
  try {
    raw = await rawDiffWithin(asked, MAX_DIFF_BYTES, { dir });
  } catch (error) {
    if (!(error instanceof OutputTooLongError)) throw error;
    throw new BadRequest("The change is too large to walk through.");
  }
  const files = await shownDiffFiles(raw, { context: CONTEXT, dir });
  // Within a change, the attributes before a commit can be the author's own, and those before the
  // change are not known here. So none are followed: a file too many is gone through, never skipped.
  const rows = await restOf({ base: isWhole ? before : null, dir }, files);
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
  ({ dir, before, after, isWhole }) => [dir, before, after, String(isWhole)].join("\0"),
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

/** The lines of `change` with those the saved stops have, each with the first that claimed it. */
export const takenBy = (
  { files }: PiecedChange,
  claims: readonly Pick<Claim, "title" | "files">[],
): Taken => {
  const taken = takenIn(files);
  for (const { title, files: its } of claims) {
    for (const { path, lines } of its) claimLines(taken, { path, lines, by: title });
  }
  return taken;
};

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

const rangesText = (ranges: readonly LineRange[]): string =>
  ranges
    .map(({ start, end }) => (start === end ? String(start) : `${String(start)}-${String(end)}`))
    .join(", ");

/** The most characters of the diff in a prompt, with all that is said of its pieces. */
const MAX_DIFF_CHARS = 160_000;
/** The most characters of each list beside it. */
const MAX_LIST_CHARS = 10_000;
/** The most ranges in one line of a text. */
const MAX_RANGES = 20;

/** The first of `lines` that fit in `most` characters, and how many are left. */
const listed = (lines: readonly string[], most: number): string => {
  let room = most;
  const end = lines.findIndex((line) => (room -= line.length + 1) < 0);
  if (end === -1) return lines.join("\n");
  return [...lines.slice(0, end), `[${String(lines.length - end)} more]`].join("\n");
};

/** `pieces` by file, a line each: `src/a.ts (pieces 3-5, 9: 120 changed lines)`. */
const inShort = (pieces: readonly Piece[], note: (path: string) => string = () => ""): string => {
  const lines = [...Map.groupBy(pieces, ({ path }) => path)].map(([path, its]) => {
    const numbers = rangesOf(its.map(({ number }) => number));
    const more = numbers.length - MAX_RANGES;
    const named = `${rangesText(numbers.slice(0, MAX_RANGES))}${more > 0 ? `, and ${String(more)} more` : ""}`;
    const size = its.reduce((sum, piece) => sum + piece.size, 0);
    const word = its.length === 1 ? "piece" : "pieces";
    return `${shownPath(path)} (${word} ${named}: ${String(size)} changed lines)${note(path)}`;
  });
  return listed(lines, MAX_LIST_CHARS);
};

/** The least that a line has beside its text: a sign, a tab and its end. */
const LINE_HEAD_CHARS = 3;

/** The least characters `rows` take. A long piece is not written out to find that it is too long. */
const leastChars = ({ rows }: Piece): number =>
  rows.reduce((sum, { text }) => sum + Math.min(text.length, MAX_LINE_CHARS) + LINE_HEAD_CHARS, 0);

const headOf = ({ path, oldPath }: PiecedFile): string =>
  oldPath === null
    ? `== ${shownPath(path)}`
    : `== ${shownPath(path)} (its name before the change: ${shownPath(oldPath)})`;

/** Which changed lines of `piece` are free, for its head; "" when all are. */
const freeText = (taken: Taken, piece: Piece): string => {
  const free = freeIn(taken, piece);
  if (free === null || countOf(free) === piece.size) return "";
  const texts = (["before", "after"] as const).flatMap((side) => {
    const ranges = free[side];
    if (ranges.length === 0) return [];
    const more = ranges.length - MAX_RANGES;
    const rest = more > 0 ? ` and ${String(more)} more, which list_unplaced has` : "";
    return [`${side} ${rangesText(ranges.slice(0, MAX_RANGES))}${rest}`];
  });
  return `, of which are free: ${texts.join("; ")}`;
};

/** A part of a prompt, and what of the diff is in it. */
export interface Shown {
  texts: string[];
  /** Whether it quotes any piece that is to be placed. */
  hasDiff: boolean;
  /** Whether it only names some of them. */
  isCut: boolean;
  /** Whether it names pieces that purr sets aside, which a stop can have too. */
  hasAside: boolean;
  /** Whether a changed line that it quotes is too long to be shown whole. */
  hasCutLine: boolean;
}

/**
 * `piece` without the changed lines that a stop has: one that is there now is a line around the
 * others, and one that is gone is not there.
 */
const withFreeRows = (taken: Taken, { rows, ...piece }: Piece): Piece => {
  const file = taken.get(piece.path);
  return {
    ...piece,
    rows: rows.flatMap((row) => {
      if (row.type === "context") return [row];
      const isAdded = row.type === "add";
      const line = isAdded ? row.newNumber : row.oldNumber;
      if (line === null || file?.[isAdded ? "after" : "before"].get(line) === null) return [row];
      return isAdded ? [{ ...row, type: "context" as const }] : [];
    }),
  };
};

/** The pieces to place that have a line no stop has, as many as there is room for. */
export const unplacedText = (change: PiecedChange, taken: Taken): Shown => {
  const shown: string[] = [];
  const unshown: Piece[] = [];
  let room = MAX_DIFF_CHARS;
  let last: string | null = null;
  let hasCutLine = false;
  for (const whole of unplacedIn(change, taken)) {
    const piece = withFreeRows(taken, whole);
    const file = change.byPath.get(piece.path);
    const lines =
      leastChars(piece) > room
        ? null
        : [
            ...(file !== undefined && piece.path !== last ? [headOf(file)] : []),
            `[piece ${String(piece.number)}${freeText(taken, piece)}]`,
            ...piece.rows.map(diffLineText),
          ].join("\n");
    if (lines === null || lines.length >= room) {
      unshown.push(piece);
      continue;
    }
    room -= lines.length + 1;
    last = piece.path;
    shown.push(lines);
    hasCutLine ||= piece.rows.some(
      ({ type, text }) => type !== "context" && text.length > MAX_LINE_CHARS,
    );
  }
  const texts = [
    ...(shown.length > 0
      ? [
          `The diff, in numbered pieces. A line is + or - or a space, its number (old for removed lines, new for all others), a tab, its text:\n<diff>\n${shown.join("\n")}\n</diff>`,
        ]
      : []),
    ...(unshown.length > 0
      ? [
          `Not shown for want of room. Read these with read_pieces before you place them; list_unplaced has all that are left, each with its free lines:\n${inShort(unshown)}`,
        ]
      : []),
  ];
  return {
    texts,
    hasDiff: shown.length > 0,
    isCut: unshown.length > 0,
    hasAside: false,
    hasCutLine,
  };
};

/** What of a change is not in `taken`, for a prompt: with what purr places by itself. */
export const wholeChange = (change: PiecedChange, taken: Taken = takenIn(change.files)): Shown => {
  const { pieces, byPath } = change;
  // One that became another kind of file can have a piece too, and is all in the stop that takes it.
  const lineless = change.lineless.filter((path) => !byPath.has(path));
  const ruleOf = ({ path }: Piece): string | null => byPath.get(path)?.setAside ?? null;
  const aside = pieces.filter((piece) => ruleOf(piece) !== null && freeIn(taken, piece) !== null);
  const toPlace = unplacedText(change, taken);
  return {
    ...toPlace,
    hasAside: aside.length > 0,
    texts: [
      ...toPlace.texts,
      ...(aside.length > 0
        ? [
            `Set aside by purr as mechanical, each with its rule. Take one into a stop only if the change is about it, and read it with read_pieces first:\n${inShort(aside, (path) => `: ${byPath.get(path)?.setAside ?? ""}`)}`,
          ]
        : []),
      ...(lineless.length > 0
        ? [
            `Files that changed without lines (renamed, binary, mode), which purr adds by itself. Those changes have no piece, so no stop can have them:\n${listed(lineless.map(shownPath), MAX_LIST_CHARS)}`,
          ]
        : []),
    ],
  };
};

const countOf = ({ before, after }: WalkLines): number =>
  [...before, ...after].reduce((sum, { start, end }) => sum + end - start + 1, 0);

/** The most numbers of pieces in one answer. */
const MAX_NAMED = 80;

/** For the model, once a stop is saved: what is still to be placed. */
export const leftText = (change: PiecedChange, taken: Taken): string => {
  const left = unplacedIn(change, taken).map(({ number }) => number);
  if (left.length === 0) return "Nothing is left to place.";
  const more = left.length - MAX_NAMED;
  const rest = more > 0 ? `, and ${String(more)} more, which list_unplaced has` : "";
  return `Not placed yet: pieces ${left.slice(0, MAX_NAMED).join(", ")}${rest}.`;
};

const from = z
  .int()
  .min(1)
  .optional()
  .describe("The first line of the answer to show, from 1. Without it, from the start.");

/**
 * `lines` from line `start` on, as many as an answer of `most` bytes has room for, and at least
 * one. Only those that are shown are written out.
 */
const paged = (lines: Iterable<() => string>, start: number, most: number): ToolAnswer => {
  const shown: string[] = [];
  let number = 0;
  let size = 0;
  for (const line of lines) {
    number += 1;
    if (number < start) continue;
    const text = line();
    size += lineBytes(text);
    if (shown.length > 0 && !hasRoom(size, most)) {
      shown.push(`[More follows. Read on with the same input and from: ${String(number)}.]`);
      return answered(shown.join("\n"));
    }
    shown.push(text);
  }
  return answered(shown.length > 0 ? shown.join("\n") : `[It ends before line ${String(start)}.]`);
};

/** Reads the pieces that a prompt had no room for, of any number of files. */
const readPieces = (repo: RepoSides): Tool =>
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
      from,
    }),
    label: ({ first, last = first }) =>
      last === first ? String(first) : `${String(first)}-${String(last)}`,
    run: async ({ first, last = first, from: start = 1 }, signal, most) => {
      const { pieces } = await piecesOf(repo, signal);
      if (last < first) return refused("`last` is before `first`.");
      if (first > pieces.length) return refused(`There are ${String(pieces.length)} pieces.`);
      const lines = function* () {
        for (const { number, path, rows } of pieces.slice(first - 1, last)) {
          yield () => `[piece ${String(number)} of ${shownPath(path)}]`;
          for (const row of rows) yield () => diffLineText(row);
        }
      };
      return paged(lines(), start, most);
    },
  });

/** Names every line that is still to be placed, however many a prompt had no room for. */
const listUnplaced = (repo: RepoSides): Tool =>
  defineTool({
    name: "list_unplaced",
    description:
      "List every piece that has changed lines in no stop yet, with those lines (before: old " +
      "numbers of removed ones, after: new numbers of added ones). A long answer comes in parts; " +
      "use from for the next. Each stop saved in between makes the list shorter: start again then. " +
      "What purr set aside as mechanical is not in it.",
    input: z.strictObject({ from }),
    run: async ({ from: start = 1 }, signal, most) => {
      const change = await piecesOf(repo, signal);
      return {
        ...answered(""),
        settle: (saved) => {
          const taken = takenBy(change, savedIn(saved).claims);
          const left = unplacedIn(change, taken);
          if (left.length === 0) return answered("Nothing is left to place.");
          const lines = function* () {
            for (const piece of left) {
              const free = freeIn(taken, piece);
              for (const side of ["before", "after"] as const) {
                const ranges = free?.[side] ?? [];
                for (let index = 0; index < ranges.length; index += MAX_RANGES) {
                  const some = ranges.slice(index, index + MAX_RANGES);
                  yield () =>
                    `piece ${String(piece.number)} of ${shownPath(piece.path)}: ${side} ${rangesText(some)}`;
                }
              }
            }
          };
          return paged(lines(), start, most);
        },
      };
    },
  });

/** What the model reads of a change that is cut into pieces. */
export const pieceTools = (repo: RepoSides): Tool[] => [readPieces(repo), listUnplaced(repo)];
