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
import type { Edit } from "../sameEdit.ts";
import { claimLines, leftIn, takenIn, type Claim, type ClaimedFile, type Taken } from "./claims.ts";
import { editsIn, filesWith, placesOf, seenOf, toldOf } from "./group.ts";
import { REST_WORDS, type RestRow } from "./rest.ts";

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

/** Whether a line of `look` is one of the `lines` a stop has of the file at `path`. */
const isIn = (
  { path: at, side, from, to }: WalkPlace,
  { path, lines }: Pick<WalkFile, "path" | "lines">,
  names: Names,
): boolean =>
  names.get(path)?.[side].has(at) === true &&
  lines[side].some(({ start, end }) => start <= to && from <= end);

/** `claim` with each of its files once: that is one step for the reader. */
const withFilesOnce = (claim: Claim): Claim => ({
  ...claim,
  files: [...Map.groupBy(claim.files, ({ path }) => path).values()].map((all) => ({
    ...all.reduceRight((later, earlier) => ({ ...later, ...earlier })),
    lines: {
      before: all.flatMap(({ lines }) => lines.before),
      after: all.flatMap(({ lines }) => lines.after),
    },
  })),
});

/** What a claim has of the diff with nothing hidden. */
interface Settled {
  claim: Claim;
  /** With the lines it has, without those it has nothing of. */
  files: ClaimedFile[];
  /** Of a `same` or `near` stop. */
  places: Edit[];
}

/**
 * Who has what, in the order the claims were saved. This is worked out before anything is hidden:
 * what hidden whitespace leaves of an edit can look like another one.
 */
const settle = (shown: readonly DiffFileInput[], claims: readonly Claim[]): Settled[] => {
  const taken = takenIn(shown);
  const editsAt = editsIn(shown);
  return claims.map((saved) => {
    const claim = withFilesOnce(saved);
    const places = claim.kind === "story" ? [] : placesOf(taken, editsAt, claim);
    const wanted = claim.kind === "story" ? claim.files : filesWith(claim.files, places);
    const files = wanted.flatMap((file) => {
      const got = claimLines(taken, { path: file.path, lines: file.lines, by: claim.title });
      return "problem" in got ? [] : [{ ...file, lines: got.lines }];
    });
    return { claim, files, places };
  });
};

/** What the reader sees of a stop: the lines it has that are on screen; null for none. */
const stopOf = (onScreen: Taken, names: Names, settled: Settled): WalkStop | null => {
  const { claim } = settled;
  const { id, title, kind } = claim;
  const places = seenOf(onScreen, settled.places);
  const its = kind === "story" ? settled.files : filesWith(settled.files, places);
  const files = its.flatMap(({ look, ...file }): WalkFile[] => {
    const got = claimLines(onScreen, { path: file.path, lines: file.lines, by: title });
    if ("problem" in got) return [];
    const one = { ...file, ...got };
    return [look && isIn(look, one, names) ? { ...one, look } : one];
  });
  if (files.length === 0) return null;
  return { id, title, kind, ...(kind === "story" ? {} : toldOf(claim, places)), files };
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
  const last: WalkStop[] = [
    {
      id: "outstanding",
      kind: "outstanding",
      title: "Still open from your last review",
      files: openIn(onScreen, outstanding),
    },
    {
      id: "unplaced",
      kind: "unplaced",
      title: "Unplaced changes",
      files: left.get("unplaced") ?? [],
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
