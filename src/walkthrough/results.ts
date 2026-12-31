// The three things the model can save of a walkthrough, and what is checked of each. What it says
// is never what decides which lines are covered: a stop gets the lines that are changed and free,
// told from the records of the conversation in the same step as it is saved, and is refused, with
// what to do, when that is none. Whatever no stop has stays with purr (`layOut`).
import type { WalkLines, WalkPlace } from "@purr/api-types";
import { z } from "zod";
import { defineResult } from "../ai/features/feature.ts";
import { placeProblem } from "../ai/places.ts";
import type { RepoSides } from "../ai/tools/repo.ts";
import {
  answered,
  isCarried,
  refused,
  type ResultRecord,
  type ToolAnswer,
} from "../ai/tools/tool.ts";
import { mapBounded } from "../mapBounded.ts";
import { mergeIntervals } from "../marks.ts";
import { compareEdit, editsOf, MAX_SWAPS, swapList, swapsOf, type Edit } from "../sameEdit.ts";
import { claimLines, firstFrom, freeLines, type Claim, type Taken } from "./claims.ts";
import { placedSwaps } from "./group.ts";
import {
  drawingOf,
  keyOf,
  meet,
  nameOf,
  openersIn,
  pictureIn,
  pictureProblems,
  placeIn,
  plainText,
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
import { settledIn } from "./settle.ts";

/** Plain words. A little more than the instructions ask for is taken, and more is refused. */
const words = (most: number, what: string) =>
  plainText
    .min(1)
    .max(most * 20)
    .refine((text) => text.split(/\s+/).length <= most, `At most ${String(most)} words: ${what}.`);

const MOST_PARTS = 20;
const part = z.int().min(1).max(MOST_PARTS);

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

/** What of `ranges`, which are in order, is inside `among`; each of both is looked at once. */
const within = (
  ranges: WalkLines["before"],
  among: readonly { from: number; to: number }[],
): WalkLines["before"] => {
  const merged = mergeIntervals(among.map(({ from, to }) => [from, to]));
  let first = 0;
  return ranges.flatMap((range) => {
    while ((merged[first]?.[1] ?? Infinity) < range.start) first += 1;
    const inside: WalkLines["before"] = [];
    for (let index = first; (merged[index]?.[0] ?? Infinity) <= range.end; index++) {
      const [from, to] = merged[index]!;
      inside.push({ start: Math.max(range.start, from), end: Math.min(range.end, to) });
    }
    return inside;
  });
};

/** The changed lines of `piece` that `asked` names, all that a stop says of that piece. */
const linesOf = ({ lines }: Pick<Piece, "lines">, asked: FileIn["pieces"]): WalkLines =>
  asked.some(({ before, after }) => before === undefined && after === undefined)
    ? lines
    : {
        before: within(
          lines.before,
          asked.flatMap(({ before }) => before ?? []),
        ),
        after: within(
          lines.after,
          asked.flatMap(({ after }) => after ?? []),
        ),
      };

/** Tells whether what is asked of a piece has one of `lines`, without going through them. */
const asksIn = ({ before, after }: WalkLines): ((asked: FileIn["pieces"][number]) => boolean) => {
  const hasOf = (ranges: WalkLines["before"]) => {
    const ends = ranges.map(({ end }) => end);
    return (asked: { from: number; to: number } | undefined): boolean =>
      asked !== undefined && (ranges[firstFrom(ends, asked.from)]?.start ?? Infinity) <= asked.to;
  };
  const [hasBefore, hasAfter] = [hasOf(before), hasOf(after)];
  return (asked) =>
    asked.before === undefined && asked.after === undefined
      ? before.length + after.length > 0
      : hasBefore(asked.before) || hasAfter(asked.after);
};

/** A file of a stop, with the changed lines it asks for. */
interface WantedFile {
  file: PiecedFile;
  said: FileIn;
  /** Each piece once, with all that is asked of it and the lines that are in that. */
  pieces: { number: number; asked: FileIn["pieces"]; lines: WalkLines }[];
}

/** What a file of a stop asks for, and what is wrong with it whatever was saved before. */
export const wantedIn = (
  { pieces, byPath }: PiecedChange,
  said: FileIn,
): { wanted: WantedFile | null; problems: string[] } => {
  const { path, look, test } = said;
  const file = byPath.get(path);
  if (file === undefined) {
    return {
      wanted: null,
      problems: [`${path} has no changed line. Give its path as in the diff.`],
    };
  }
  const problems: string[] = [];
  const wanted: WantedFile["pieces"] = [];
  for (const [number, asked] of Map.groupBy(said.pieces, ({ piece }) => piece)) {
    const piece = pieces[number - 1];
    if (piece === undefined) problems.push(`There is no piece ${String(number)}.`);
    else if (piece.path !== path) {
      problems.push(`Piece ${String(number)} is of ${piece.path}, not ${path}.`);
    } else {
      // Each is to have a line: one that has none is a mistake, whatever the others have.
      if (asked.every(asksIn(piece.lines)))
        wanted.push({ number, asked, lines: linesOf(piece, asked) });
      else problems.push(`Nothing in the given lines of piece ${String(number)} is changed.`);
    }
  }
  if (look && !isShownIn(file, look)) {
    problems.push(
      `look: lines ${String(look.from)}-${String(look.to)} of ${look.path} are not in the diff of ${path}. Give lines that are.`,
    );
  }
  if (test && keyOf([test.change]) === keyOf([test.asserted])) {
    problems.push("test: the change and the assertion are the same lines. Give both, or no test.");
  }
  return { wanted: { file, said, pieces: wanted }, problems };
};

/** Takes what is free of `wanted`; what is wrong when something it asks for has nothing left. */
export const claimed = (
  taken: Taken,
  { file, said, pieces }: WantedFile,
  by: string,
): { file: SavedStop["files"][number] } | { problems: string[] } => {
  const { path } = file;
  const lines = {
    before: pieces.flatMap((piece) => piece.lines.before),
    after: pieces.flatMap((piece) => piece.lines.after),
  };
  const free = freeLines(taken, { path, lines });
  if ("problem" in free) return { problems: [free.problem] };
  const gone = pieces.flatMap((piece) => {
    const has = asksIn(freeIn(taken, { path, lines: piece.lines }) ?? { before: [], after: [] });
    return piece.asked.flatMap((one) => (has(one) ? [] : [{ piece, one }]));
  });
  if (gone.length > 0) {
    // A few are told apart: each is looked for in the whole file.
    const problems = gone.slice(0, MAX_PROBLEMS).map(({ piece, one }) => {
      const why = freeLines(taken, { path, lines: linesOf(piece, [one]) });
      return `Piece ${String(piece.number)}: ${"problem" in why ? why.problem : "These lines are in a stop already."}`;
    });
    return { problems };
  }
  const { look, sentence, check, test } = said;
  if (test && !placesOf(file, free.lines).some((place) => meet(place, test.change))) {
    const problem = `test: lines ${String(test.change.from)}-${String(test.change.to)} of ${test.change.path} are not among the changed lines this stop gets of ${path}. Give some that are, or no test.`;
    return { problems: [problem] };
  }
  claimLines(taken, { path, lines: free.lines, by });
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

/** `lines` of `file` as places. */
const placesOf = (file: PiecedFile, lines: WalkLines): WalkPlace[] =>
  (["before", "after"] as const).flatMap((side) =>
    lines[side].map(({ start, end }) => ({
      path: nameOn(side, file),
      side,
      from: start,
      to: end,
    })),
  );

/**
 * The most characters of one saved stop. A turn that has no room for it is stopped, so it is far
 * less than a turn may add: the next one always gets further. It also keeps the places of an edit
 * in one stop fewer than one write can mark (`MAX_SAME_EDITS`).
 */
const MAX_STOP_CHARS = 200_000;

type Settle = (saved: readonly ResultRecord[]) => ToolAnswer;

/** What there was before a push, when a walkthrough is gone on with. */
const partsBefore = (saved: readonly ResultRecord[]) => {
  const { claims, parts } = savedIn(saved.filter(isCarried));
  const numbers = new Set(claims.map((claim) => claim.part));
  return { numbers, last: Math.max(0, ...numbers), parts };
};

/**
 * What is wrong with adding to part `of`: the reader has begun with the parts there were, so none
 * comes before or between them.
 */
const partProblem = (saved: readonly ResultRecord[], of: number): string | null => {
  const { numbers, last } = partsBefore(saved);
  if (of > last || numbers.has(of)) return null;
  const free =
    last < MOST_PARTS
      ? `a number after ${String(last)} for a new one`
      : "the one it fits best, as there is no number left for a new one";
  return `There is no part ${String(of)}, and it would come before parts the reader has. Use the number of a part there is, or ${free}.`;
};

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
  // Then each changed line is looked at once, whatever the stop names.
  if (new Set(files.map(({ path }) => path)).size < files.length) {
    return () => refusedFor(["A file is in this stop twice. Put its pieces together."]);
  }
  const change = await piecesOf(repo, signal);
  const each = files.map((file) => wantedIn(change, file));
  const named = files.flatMap(({ look, sentence, check, test }) => [
    look,
    sentence?.at,
    check?.at,
    test?.change,
    test?.asserted,
  ]);
  const wrong = [
    ...each.flatMap(({ problems }) => problems),
    ...(await placeProblems(repo, named, signal)),
  ];
  return (saved) => {
    const { claims, taken } = settledIn(change.files, saved);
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
    if (JSON.stringify(data).length > MAX_STOP_CHARS) {
      return refusedFor([
        "This is too much for one stop. Make it several, with fewer files or only some lines of a piece.",
      ]);
    }
    return { ...answered(leftText(change, taken)), data };
  };
};

/** The title of the places that have the new names, and are not the very same edit. */
const NEAR_TITLE = "Places where the edit is not quite the same";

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

/** What each of `edits` adds to the characters of a stop that has those before it. */
const sizesOf = (edits: readonly Edit[]): number[] => {
  const paths = new Set<string>();
  return edits.map(({ path, before, after }) => {
    const isNew = !paths.has(path);
    paths.add(path);
    const file = isNew ? JSON.stringify({ path, lines: { before: [], after: [] } }).length + 1 : 0;
    return file + JSON.stringify([before, after]).length;
  });
};

const charsOf = (edits: readonly Edit[]): number =>
  sizesOf(edits).reduce((sum, size) => sum + size, 0);

/** The first of `edits` that fit in `room` characters. */
const fitting = (edits: readonly Edit[], room: number): readonly Edit[] => {
  let left = room;
  const end = sizesOf(edits).findIndex((size) => (left -= size) < 0);
  return end === -1 ? edits : edits.slice(0, end);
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

/** The fewest places that are one edit in many. */
const LEAST_SAME = 2;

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
  const swaps = placedSwaps(
    compared.map((one) => one.swaps),
    new Map(asked.map(({ from, to }) => [from, to])),
  );
  const found = { same: [] as Edit[], near: [] as Edit[] };
  for (const { edit } of compared) {
    await turn();
    const kind = compareEdit(edit, swaps);
    if (kind !== null) found[kind].push(edit);
  }
  const list = swapList(swaps);
  return (saved) => {
    const { claims, taken } = settledIn(change.files, saved);
    const freeOf = (all: readonly Edit[]): Edit[] => all.filter((edit) => isFree(taken, edit));
    const [allSame, allNear] = [freeOf(found.same), freeOf(found.near)];
    if (allSame.length < LEAST_SAME) {
      return refusedFor([
        `${allSame.length === 0 ? "No place" : "Only one place"} that is not in a stop swaps these names and nothing else. Give the pieces as files.`,
      ]);
    }
    // The reader is to see every place that does more before others are marked in one go: so they
    // stay in one part, whichever call has them.
    const nearBy = Map.groupBy(
      list.flatMap(({ from, to }) => {
        const before = claims.find(
          ({ kind, swaps: its = [] }) =>
            kind === "near" && its.some((one) => one.from === from && one.to === to),
        );
        return before === undefined ? [] : [{ from, part: before.part }];
      }),
      (one) => one.part,
    );
    const [first, ...others] = nearBy.keys();
    if (others.length > 0) {
      const each = [...nearBy].map(
        ([number, its]) => `${its.map(({ from }) => from).join(", ")} for part ${String(number)}`,
      );
      return refusedFor([
        `The places that do more than swap these names are in more than one part. Give the swaps of each part by themselves: ${each.join("; ")}.`,
      ]);
    }
    if (first !== undefined && first !== of) {
      return refusedFor([
        `The places that do more than swap these names are in part ${String(first)}. Give the same swaps again for that part.`,
      ]);
    }
    const near = fitting(allNear, MAX_STOP_CHARS);
    const room = near.length < allNear.length ? 0 : MAX_STOP_CHARS - charsOf(near);
    const fits = fitting(allSame, room);
    const same = fits.length < LEAST_SAME ? [] : fits;
    const stops = [
      ...(near.length > 0
        ? [stopOf(taken, near, { title: NEAR_TITLE, kind: "near", swaps: list })]
        : []),
      ...(same.length > 0 ? [stopOf(taken, same, { title, kind: "same", swaps: list })] : []),
    ];
    const sameLeft = allSame.length - same.length;
    const over = sameLeft + allNear.length - near.length;
    const told = [
      ...(same.length > 0
        ? [`${String(same.length)} places swap these names and nothing else.`]
        : []),
      ...(near.length > 0
        ? [
            `${String(near.length)} ${near.length === 1 ? "place does" : "places do"} more than swap these names, in a stop that comes first.`,
          ]
        : []),
      ...(over > 0
        ? [
            `${String(over)} more did not fit and ${over === 1 ? "is" : "are"} in no stop yet: ${
              sameLeft >= LEAST_SAME
                ? `give the same swaps again for part ${String(of)}.`
                : "find what is left with list_unplaced and give it as files."
            }`,
          ]
        : []),
      leftText(change, taken),
    ].join(" ");
    const data: SavedStops = { part: of, stops };
    return { ...answered(told), data };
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
  settle: async (data) => (saved) => {
    const problem = partProblem(saved, data.part);
    if (problem !== null) return refusedFor([problem]);
    // The reader has read them, and may have gone through its stops.
    return partsBefore(saved).parts.some(
      ({ part: of, title }) => of === data.part && title !== null,
    )
      ? refusedFor([
          `Part ${String(data.part)} was there before the push, and keeps its title and problem. Add stops to it as it is, or use a number that no part has.`,
        ])
      : { ...answered(""), data };
  },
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
  settle: async ({ files, swaps, ...stop }, repo, signal) => {
    const settle =
      swaps === undefined
        ? await settleFiles(stop, files ?? [], repo, signal)
        : await settleSwaps(stop, swaps, repo, signal);
    return (saved) => {
      const problem = partProblem(saved, stop.part);
      return problem === null ? settle(saved) : refusedFor([problem]);
    };
  },
});

const addPicture = defineResult({
  type: "add_picture",
  version: SAVED.add_picture.version,
  description:
    "Add the picture of a part, when it has one. One of the same kind replaces the part's earlier " +
    "one, unless that is from before a push: the reader knows it, so it stays.",
  data: z.strictObject({ part, picture: pictureIn }),
  settle: async ({ part: of, picture }, repo, signal) => {
    const change = await piecesOf(repo, signal);
    const opened = openersIn(picture).flatMap(({ at = [] }) => at);
    const wrong = [...pictureProblems(picture), ...(await placeProblems(repo, opened, signal))];
    return (saved) => {
      const stops = settledIn(change.files, saved).claims.filter((claim) => claim.part === of);
      const [first] = stops;
      if (first === undefined) {
        return refusedFor([`Part ${String(of)} has no stop yet. Save its stops first.`]);
      }
      const isKnown = partsBefore(saved).parts.some(
        ({ part: number, pictures }) =>
          number === of && pictures.some((one) => one.name === nameOf(picture)),
      );
      if (isKnown) {
        return refusedFor([
          `Part ${String(of)} had this picture before the push, and keeps it. Go on without another.`,
        ]);
      }
      const problems = [...wrong];
      const isIn = (stop: Claim): boolean =>
        stop.files.some(({ path, lines }) => {
          const file = change.byPath.get(path);
          const places = file === undefined ? [] : placesOf(file, lines);
          return places.some((place) => opened.some((one) => meet(one, place)));
        });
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
