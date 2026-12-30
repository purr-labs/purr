// A walkthrough over a diff: every changed line of it, and every file that changed without one, is
// in one stop, whatever was claimed. What no stop has is unplaced, or in The rest by purr's rules.
import type {
  ChangedSinceReviewEntry,
  WalkFile,
  WalkPart,
  WalkPicture,
  WalkPlace,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { claimLines, leftIn, takenIn, type Claim, type Taken } from "./claims.ts";
import { filesWith, seenOf, toldOf } from "./group.ts";
import { cutByNews, type ChangedThen } from "./push.ts";
import { REST_WORDS, type RestRow } from "./rest.ts";
import { settle, type Settled } from "./settle.ts";

/** What is said of a part. Its stops and pictures can be there before its words are. */
export interface PartSaid {
  /** Its number, from 1, which is its place too. */
  part: number;
  title: string | null;
  problem: string;
  pictures: WalkPicture[];
}

export interface LayoutInput {
  /** The diff on screen, as `scopeDiffLoad` answers it: with whitespace hidden, what is left. */
  files: readonly DiffFileInput[];
  /**
   * The same diff with nothing hidden, where `files` is not that. Who has a line is settled on it,
   * so hiding whitespace takes lines out of a stop and never brings any in.
   */
  shown?: readonly DiffFileInput[];
  /** In the order they were saved. */
  claims: readonly Claim[];
  parts: readonly PartSaid[];
  rest: readonly RestRow[];
  /** `ChangedSinceReview.entries`; empty for a view that is not all changes. */
  outstanding: readonly ChangedSinceReviewEntry[];
  /** After a push: what was changed when the walkthrough was written. */
  changedThen?: ReadonlyMap<string, ChangedThen> | null;
  /** The conversation it is in, which what a push brought since is named after. */
  conversation: string;
}

/** The name each file has on both sides, by its path in the walkthrough. */
type Names = ReadonlyMap<string, { before: ReadonlySet<string>; after: ReadonlySet<string> }>;

const namesIn = (files: readonly DiffFileInput[]): Names => {
  const byPath = Map.groupBy(files, ({ displayPath }) => displayPath ?? "");
  const namesOn = (its: readonly DiffFileInput[], side: "oldPath" | "path"): Set<string> =>
    new Set(its.flatMap((file) => file[side] ?? []));
  return new Map(
    [...byPath].map(([path, its]) => [
      path,
      { before: namesOn(its, "oldPath"), after: namesOn(its, "path") },
    ]),
  );
};

/** Whether a line of the place is one of the `lines` a stop has of the file at `path`. */
const isIn = (
  { path: at, side, from, to }: WalkPlace,
  { path, lines }: Pick<WalkFile, "path" | "lines">,
  names: Names,
): boolean =>
  names.get(path)?.[side].has(at) === true &&
  lines[side].some(({ start, end }) => start <= to && from <= end);

/** What the reader sees of a stop: the lines it has that are on screen; null for none. */
const stopOf = (onScreen: Taken, names: Names, settled: Settled): WalkStop | null => {
  const { claim } = settled;
  const { id, title, kind, isNew } = claim;
  const places = seenOf(onScreen, settled.places);
  const its = kind === "story" ? settled.files : filesWith(settled.files, places);
  const placesIn = Map.groupBy(places, ({ path }) => path);
  const files = its.flatMap(({ look, test, hasOnlyLines, ...file }): WalkFile[] => {
    if (hasOnlyLines && onScreen.get(file.path)?.whole !== undefined) return [];
    const got = claimLines(onScreen, { path: file.path, lines: file.lines, by: title });
    if ("problem" in got) return [];
    const one = { ...file, ...got };
    return [
      {
        ...one,
        ...(kind === "story" ? {} : { places: placesIn.get(file.path)?.length ?? 0 }),
        ...(look && isIn(look, one, names) ? { look } : {}),
        // A test is shown beside the change it tests.
        ...(test && isIn(test.change, one, names) ? { test } : {}),
      },
    ];
  });
  if (files.length === 0) return null;
  const news = isNew ? { isNew } : {};
  return { id, title, kind, ...news, ...(kind === "story" ? {} : toldOf(claim, places)), files };
};

/** What is open since the last review, with the files that are in the diff no more after the others. */
const openIn = (taken: Taken, entries: readonly ChangedSinceReviewEntry[]): WalkFile[] => {
  const listed = Map.groupBy(entries, ({ headPath }) => headPath);
  const gone = Map.groupBy(listed.get(null) ?? [], ({ path }) => path);
  // What is open is lines that are gone, or a name: none of these is a line of the diff.
  const fileOf = (path: string, open: ChangedSinceReviewEntry[]): WalkFile => ({
    path,
    lines: { before: [], after: [] },
    open,
  });
  return [...new Set([...taken.keys(), ...gone.keys()])].flatMap((path) => {
    const open = [...(taken.has(path) ? (listed.get(path) ?? []) : []), ...(gone.get(path) ?? [])];
    return open.length > 0 ? [fileOf(path, open)] : [];
  });
};

const partsOf = (said: readonly PartSaid[], stops: ReadonlyMap<number, WalkStop[]>): WalkPart[] => {
  const words = new Map(said.map((one) => [one.part, one]));
  return [...stops]
    .toSorted(([one], [other]) => one - other)
    .map(([part, its]) => ({
      id: `part-${String(part)}`,
      title: words.get(part)?.title ?? its[0]?.title ?? "",
      problem: words.get(part)?.problem ?? "",
      stops: its,
      pictures: words.get(part)?.pictures ?? [],
    }));
};

export const layOut = ({
  files,
  shown = files,
  claims,
  parts,
  rest,
  outstanding,
  changedThen = null,
  conversation,
}: LayoutInput): Pick<Walkthrough, "parts" | "last"> => {
  const onScreen = takenIn(files);
  const names = namesIn(files);
  const stops = new Map<number, WalkStop[]>();
  for (const settled of settle(shown, claims)) {
    const stop = stopOf(onScreen, names, settled);
    const { part } = settled.claim;
    if (stop !== null) stops.set(part, [...(stops.get(part) ?? []), stop]);
  }
  const kinds = new Map(rest.flatMap(({ kind, paths }) => paths.map((path) => [path, kind])));
  const left = Map.groupBy(leftIn(onScreen), ({ path }) => kinds.get(path) ?? "unplaced");
  const cut = (left.get("unplaced") ?? []).map((file) =>
    changedThen === null
      ? { known: [file], added: [] }
      : cutByNews(file, changedThen, onScreen.get(file.path)?.isOne === true),
  );
  const last: WalkStop[] = [
    {
      id: "outstanding",
      kind: "outstanding",
      title: "Still open from your last review",
      files: openIn(onScreen, outstanding),
    },
    {
      // All that came since that wrote its stops: what comes after the next one is another stop.
      id: `new-${conversation}`,
      kind: "new",
      title: "New since this walkthrough",
      files: cut.flatMap(({ added }) => added),
    },
    {
      id: "unplaced",
      kind: "unplaced",
      title: "Unplaced changes",
      files: cut.flatMap(({ known }) => known),
    },
    ...rest.map(({ kind }) => ({
      id: `rest-${kind}`,
      kind: "rest" as const,
      ...REST_WORDS[kind],
      files: left.get(kind) ?? [],
    })),
  ];
  return { parts: partsOf(parts, stops), last: last.filter((stop) => stop.files.length > 0) };
};
