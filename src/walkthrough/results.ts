// The three things the model can save of a walkthrough, and what is checked of each. What it says
// is never what decides which lines are covered: a stop gets the lines that are changed and free,
// told from the records of the conversation in the same step as it is saved, and is refused, with
// what to do, when that is none. Whatever no stop has stays with purr (`layOut`).
import type { WalkLines, WalkPlace } from "@purr/api-types";
import { z } from "zod";
import { defineResult } from "../ai/features/feature.ts";
import { placeProblem } from "../ai/places.ts";
import type { RepoSides } from "../ai/tools/repo.ts";
import { answered, refused, type ResultRecord, type ToolAnswer } from "../ai/tools/tool.ts";
import { mapBounded } from "../mapBounded.ts";
import { compareEdit, editsOf, MAX_SWAPS, swapList, swapsOf, type Edit } from "../sameEdit.ts";
import { claimLines, freeLines, takenIn, type Claim, type Taken } from "./claims.ts";
import {
  drawingOf,
  meet,
  nameOf,
  openersIn,
  pictureIn,
  pictureProblems,
  placeIn,
} from "./pictures.ts";
import {
  freeIn,
  isShownIn,
  leftText,
  nameOn,
  piecesOf,
  type Piece,
  type PiecedChange,
  type PiecedFile,
} from "./pieces.ts";
import { SAVED, savedIn, type SavedPicture, type SavedStop, type SavedStops } from "./saved.ts";

/** Plain words. A little more than the instructions ask for is taken, and more is refused. */
const words = (most: number, what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(most * 20)
    .refine((text) => text.split(/\s+/).length <= most, `At most ${String(most)} words: ${what}.`);

const part = z.int().min(1).max(20);

/** The most files, and pieces, that one stop names. */
const MAX_FILES = 300;
const MAX_PIECES = 1000;

const lineRange = z
  .strictObject({ from: z.int().min(1), to: z.int().min(1) })
  .refine(({ from, to }) => to >= from, "The last line is before the first.");

const fileIn = z.strictObject({
  path: z.string().max(4096),
  pieces: z
    .array(
      z.strictObject({
        piece: z.int().min(1),
        before: lineRange.optional(),
        after: lineRange.optional(),
      }),
    )
    .min(1)
    .max(MAX_PIECES),
  look: placeIn.optional(),
  sentence: z
    .strictObject({ say: words(30, "a sentence"), at: placeIn })
    .optional()
    .describe("at: the lines that show that it is true, in this file or any other."),
  check: z.strictObject({ ask: words(36, "a check"), at: placeIn }).optional(),
  test: z.strictObject({ change: placeIn, asserted: placeIn }).optional(),
});

type FileIn = z.infer<typeof fileIn>;

const name = z.string().trim().min(1).max(200);

const stopIn = z
  .strictObject({
    part,
    title: words(12, "the title of a stop"),
    files: z.array(fileIn).min(1).max(MAX_FILES).optional(),
    swaps: z
      .array(z.strictObject({ from: name, to: name }))
      .min(1)
      .max(MAX_SWAPS)
      .optional()
      .describe("In place of files, for one edit in many places: the old names and the new ones."),
  })
  .refine(({ files, swaps }) => (files === undefined) !== (swaps === undefined), {
    message: "Give either files or swaps.",
  });

/** The most problems told at once; one mistake can be in every file. */
const MAX_PROBLEMS = 10;

const refusedFor = (problems: readonly string[]): ToolAnswer => {
  const all = [...new Set(problems)];
  const more = all.length - MAX_PROBLEMS;
  return refused(
    [
      ...all.slice(0, MAX_PROBLEMS),
      ...(more > 0 ? [`${String(more)} more like these.`] : []),
      "Nothing of it is saved. Correct it and call again.",
    ].join("\n"),
  );
};

/** Git is asked about this many places at once. */
const PLACES_AT_ONCE = 8;

/** What is wrong with `places`, each a question to git. */
const placeProblems = async (
  repo: RepoSides,
  places: readonly (WalkPlace | undefined)[],
  signal: AbortSignal,
): Promise<string[]> => {
  const each = new Map(
    places.flatMap((place) => (place ? [[JSON.stringify(place), place] as const] : [])),
  );
  const problems = await mapBounded([...each.values()], PLACES_AT_ONCE, (place) =>
    placeProblem(repo, place, signal),
  );
  return problems.filter((problem) => problem !== null);
};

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

const isNone = ({ before, after }: WalkLines): boolean => before.length + after.length === 0;

/** What of `ranges` is inside `among`; all of it without one. */
const within = (
  ranges: WalkLines["before"],
  among: { from: number; to: number } | undefined,
): WalkLines["before"] =>
  among === undefined
    ? []
    : ranges.flatMap((range) => {
        const [start, end] = [Math.max(range.start, among.from), Math.min(range.end, among.to)];
        return start <= end ? [{ start, end }] : [];
      });

type PieceIn = FileIn["pieces"][number];

const linesOf = ({ lines }: Piece, { before, after }: PieceIn): WalkLines =>
  before === undefined && after === undefined
    ? lines
    : { before: within(lines.before, before), after: within(lines.after, after) };

/** A file of a stop, with the changed lines it asks for. */
interface WantedFile {
  file: PiecedFile;
  said: FileIn;
  pieces: { number: number; lines: WalkLines }[];
}

/** What a file of a stop asks for, and what is wrong with it whatever was saved before. */
const wantedIn = (
  { pieces, byPath }: PiecedChange,
  said: FileIn,
): { wanted: WantedFile | null; problems: string[] } => {
  const { path, look } = said;
  const file = byPath.get(path);
  if (file === undefined) {
    return {
      wanted: null,
      problems: [`${path} has no changed line. Give its path as in the diff.`],
    };
  }
  const problems: string[] = [];
  const wanted: WantedFile["pieces"] = [];
  for (const one of said.pieces) {
    const { piece: number } = one;
    const piece = pieces[number - 1];
    if (piece === undefined) problems.push(`There is no piece ${String(number)}.`);
    else if (piece.path !== path) {
      problems.push(`Piece ${String(number)} is of ${piece.path}, not ${path}.`);
    } else {
      const lines = linesOf(piece, one);
      if (!isNone(lines)) wanted.push({ number, lines });
      else problems.push(`Nothing in the given lines of piece ${String(number)} is changed.`);
    }
  }
  if (look && !isShownIn(file, look)) {
    problems.push(
      `look: lines ${String(look.from)}-${String(look.to)} of ${look.path} are not in the diff of ${path}. Give lines that are.`,
    );
  }
  return { wanted: { file, said, pieces: wanted }, problems };
};

/** Takes what is free of `wanted`; what is wrong when one of its pieces has nothing left. */
const claimed = (
  taken: Taken,
  { file: { path }, said, pieces }: WantedFile,
  by: string,
): { file: SavedStop["files"][number] } | { problems: string[] } => {
  const lines = {
    before: pieces.flatMap((piece) => piece.lines.before),
    after: pieces.flatMap((piece) => piece.lines.after),
  };
  const free = freeLines(taken, { path, lines });
  if ("problem" in free) return { problems: [free.problem] };
  const gone = pieces.filter((piece) => freeIn(taken, { path, lines: piece.lines }) === null);
  if (gone.length > 0) {
    // A few are told apart: each is looked for in the whole file.
    const problems = gone.slice(0, MAX_PROBLEMS).map((piece) => {
      const why = freeLines(taken, { path, lines: piece.lines });
      return `Piece ${String(piece.number)}: ${"problem" in why ? why.problem : ""}`;
    });
    return { problems };
  }
  claimLines(taken, { path, lines: free.lines, by });
  const { look, sentence, check, test } = said;
  return {
    file: {
      path,
      lines: free.lines,
      ...(look ? { look } : {}),
      ...(sentence ? { sentence } : {}),
      ...(check ? { check } : {}),
      ...(test ? { test } : {}),
    },
  };
};

type Settle = (saved: readonly ResultRecord[]) => ToolAnswer;

interface StopIn {
  part: number;
  title: string;
}

const settleFiles = async (
  { part: of, title }: StopIn,
  files: readonly FileIn[],
  repo: RepoSides,
  signal: AbortSignal,
): Promise<Settle> => {
  if (files.reduce((sum, { pieces }) => sum + pieces.length, 0) > MAX_PIECES) {
    const problem = `More than ${String(MAX_PIECES)} pieces are in this stop. Make it several.`;
    return () => refusedFor([problem]);
  }
  const change = await piecesOf(repo, signal);
  const each = files.map((file) => wantedIn(change, file));
  const isTwice = new Set(files.map(({ path }) => path)).size < files.length;
  const named = files.flatMap(({ look, sentence, check, test }) => [
    look,
    sentence?.at,
    check?.at,
    test?.change,
    test?.asserted,
  ]);
  const wrong = [
    ...(isTwice ? ["A file is in this stop twice. Put its pieces together."] : []),
    ...each.flatMap(({ problems }) => problems),
    ...(await placeProblems(repo, named, signal)),
  ];
  return (saved) => {
    const { claims } = savedIn(saved);
    const taken = takenBy(change, claims);
    const problems = [...wrong];
    const got: SavedStop["files"][number][] = [];
    for (const { wanted } of each) {
      // One without lines has its problem already.
      if (wanted === null || wanted.pieces.length === 0) continue;
      const one = claimed(taken, wanted, title);
      if ("problems" in one) problems.push(...one.problems);
      else got.push(one.file);
    }
    if (problems.length > 0) return refusedFor(problems);
    // The same assertion a second time tells the reader nothing new.
    const paired = new Set(
      claims.flatMap((claim) => claim.files.map(({ test }) => JSON.stringify(test?.asserted))),
    );
    const kept = got.map(({ test, ...file }) => {
      const key = JSON.stringify(test?.asserted);
      const isNew = test !== undefined && !paired.has(key);
      paired.add(key);
      return isNew ? { ...file, test } : file;
    });
    const data: SavedStops = { part: of, stops: [{ title, kind: "story", files: kept }] };
    return { ...answered(leftText(change, taken)), data };
  };
};

/** The title of the places that have the new names, and are not the very same edit. */
const NEAR_TITLE = "Places where the edit is not quite the same";
/** The most places in one stop. */
const MAX_PLACES = 10_000;

/** How long places are compared before other requests get their turn. */
const TURN_MS = 20;

/** Lets other requests have their turn, when it is time, between two steps of a long comparison. */
const createTurns = (signal: AbortSignal): (() => Promise<void>) => {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < TURN_MS) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    since = performance.now();
  };
};

/** An edit, and the names it swaps when it does nothing else. */
interface Compared {
  edit: Edit;
  swaps: ReadonlyMap<string, string> | null;
}

/** The edits of what is to be placed that have one of `names` before. */
const editsWith = async (
  { files, byPath }: PiecedChange,
  names: readonly string[],
  turn: () => Promise<void>,
): Promise<Compared[]> => {
  const found: Compared[] = [];
  for (const file of files) {
    await turn();
    if (byPath.get(file.displayPath ?? "")?.setAside !== null) continue;
    for (const edit of editsOf(file)) {
      if (!edit.removed.some((line) => names.some((one) => line.includes(one)))) continue;
      found.push({ edit, swaps: swapsOf(edit) });
      await turn();
    }
  }
  return found;
};

/**
 * The swaps to compare places by, as those of `compared` have them that do nothing else: only so
 * are they known to be of names. One in quotes can be a value, so it counts only where all are.
 */
const swapsIn = (
  compared: readonly Compared[],
  asked: readonly { from: string; to: string }[],
): ReadonlyMap<string, string> | null => {
  const wanted = new Map(asked.map(({ from, to }) => [from, to]));
  const clean = compared.flatMap(({ swaps }) =>
    swaps !== null && swapList(swaps).every(({ from, to }) => wanted.get(from) === to)
      ? [[...swaps]]
      : [],
  );
  const plain = clean.filter((swaps) => swaps.every(([from]) => wanted.has(from)));
  const swaps = new Map((plain.length > 0 ? plain : clean).flat());
  return swaps.size > 0 ? swaps : null;
};

/** Whether no stop has a line of `edit`. */
const isFree = (taken: Taken, { path, before, after }: Edit): boolean => {
  const file = taken.get(path);
  const areFree = (owners: ReadonlyMap<number, unknown> | undefined, range: Edit["before"]) => {
    for (let line = range?.start ?? 1; line <= (range?.end ?? 0); line++) {
      if (owners?.get(line) !== null) return false;
    }
    return true;
  };
  return areFree(file?.before, before) && areFree(file?.after, after);
};

/** `edits` as a stop, which takes their lines. */
const stopOf = (
  taken: Taken,
  edits: readonly Edit[],
  stop: Pick<SavedStop, "title" | "kind" | "swaps">,
): SavedStop => {
  const files = [...Map.groupBy(edits, ({ path }) => path)].map(([path, its]) => {
    const lines = {
      before: its.flatMap(({ before }) => before ?? []),
      after: its.flatMap(({ after }) => after ?? []),
    };
    claimLines(taken, { path, lines, by: stop.title });
    return { path, lines };
  });
  return { ...stop, files, places: edits.length };
};

const settleSwaps = async (
  { part: of, title }: StopIn,
  asked: readonly { from: string; to: string }[],
  repo: RepoSides,
  signal: AbortSignal,
): Promise<Settle> => {
  const change = await piecesOf(repo, signal);
  const turn = createTurns(signal);
  const names = asked.map(({ from }) => from);
  const compared = await editsWith(change, names, turn);
  const swaps = swapsIn(compared, asked);
  const found = { same: [] as Edit[], near: [] as Edit[] };
  for (const { edit } of swaps === null ? [] : compared) {
    await turn();
    const kind = swaps && compareEdit(edit, swaps);
    if (kind !== null && found[kind].length < MAX_PLACES) found[kind].push(edit);
  }
  return (saved) => {
    const taken = takenBy(change, savedIn(saved).claims);
    const freeOf = (all: readonly Edit[]): Edit[] => all.filter((edit) => isFree(taken, edit));
    const [same, near] = [freeOf(found.same), freeOf(found.near)];
    if (swaps === null || same.length < 2) {
      return refusedFor([
        `${same.length === 0 ? "No place" : "Only one place"} that is not in a stop swaps these names and nothing else. Give the pieces as files.`,
      ]);
    }
    const list = swapList(swaps);
    const stops = [
      ...(near.length > 0
        ? [stopOf(taken, near, { title: NEAR_TITLE, kind: "near", swaps: list })]
        : []),
      stopOf(taken, same, { title, kind: "same", swaps: list }),
    ];
    const others =
      near.length === 0
        ? ""
        : near.length === 1
          ? " 1 other is not quite the same edit, and is in a stop before them."
          : ` ${String(near.length)} others are not quite the same edit, and are in a stop before them.`;
    const told = `${String(same.length)} places swap these names and nothing else.${others}`;
    const data: SavedStops = { part: of, stops };
    return { ...answered(`${told} ${leftText(change, taken)}`), data };
  };
};

const addPart = defineResult({
  type: "add_part",
  version: SAVED.add_part.version,
  description:
    "Add a part: one story of the change, with the problem it solves. Most changes have one. " +
    "Given again for the same number, it replaces the earlier words.",
  data: z.strictObject({
    part: part.describe("Its number, from 1, in reading order."),
    title: words(12, "the title of a part"),
    problem: words(45, "the problem"),
  }),
});

const addStop = defineResult({
  type: "add_stop",
  version: SAVED.add_stop.version,
  description:
    "Add the next stop of a part. Its pieces are the changed lines the reader goes through there; " +
    "each changed line is in one stop only. When names were only swapped for others in many " +
    "places, give swaps in place of files: purr finds every place that no stop has yet, compares " +
    "each, and puts those that are not quite the same edit in a stop of their own.",
  data: stopIn,
  settle: async ({ files, swaps, ...stop }, repo, signal) =>
    swaps === undefined
      ? await settleFiles(stop, files ?? [], repo, signal)
      : await settleSwaps(stop, swaps, repo, signal),
});

/** The lines `claim` has, as places. */
const placesOf = ({ byPath }: PiecedChange, { files }: Claim): WalkPlace[] =>
  files.flatMap(({ path, lines }) => {
    const file = byPath.get(path);
    if (file === undefined) return [];
    return (["before", "after"] as const).flatMap((side) =>
      lines[side].map(({ start, end }) => ({
        path: nameOn(side, file),
        side,
        from: start,
        to: end,
      })),
    );
  });

const addPicture = defineResult({
  type: "add_picture",
  version: SAVED.add_picture.version,
  description:
    "Add the picture of a part, when it has one. One of the same kind replaces the part's earlier one.",
  data: z.strictObject({ part, picture: pictureIn }),
  settle: async ({ part: of, picture }, repo, signal) => {
    const change = await piecesOf(repo, signal);
    const opened = openersIn(picture).flatMap(({ at = [] }) => at);
    const wrong = [...pictureProblems(picture), ...(await placeProblems(repo, opened, signal))];
    return (saved) => {
      const stops = savedIn(saved).claims.filter((claim) => claim.part === of);
      const [first] = stops;
      if (first === undefined) {
        return refusedFor([`Part ${String(of)} has no stop yet. Save its stops first.`]);
      }
      const problems = [...wrong];
      const isIn = (stop: Claim): boolean =>
        placesOf(change, stop).some((place) => opened.some((one) => meet(one, place)));
      if (!isIn(first)) {
        problems.push(
          `Nothing in it opens changed lines of the first stop, "${first.title}", so the reader would not find themselves in it. Give that stop its place in the picture, or leave the picture out.`,
        );
      }
      const count = stops.filter(isIn).length;
      const needed = Math.min(3, Math.ceil(stops.length / 2));
      if (count < needed) {
        problems.push(
          `Only ${String(count)} of the part's ${String(stops.length)} stops have a place in it. It needs ${String(needed)}, or leave the picture out.`,
        );
      }
      if (problems.length > 0) return refusedFor(problems);
      const data: SavedPicture = {
        part: of,
        name: nameOf(picture),
        drawing: drawingOf(picture),
      };
      return { ...answered(""), data };
    };
  },
});

export const walkthroughResults = [addPart, addStop, addPicture];
