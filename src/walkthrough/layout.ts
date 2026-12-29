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
import { editsIn, provenGroup, type EditsAt } from "./group.ts";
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

interface Diff {
  /** With nothing hidden. */
  taken: Taken;
  onScreen: Taken;
  names: Names;
  editsAt: EditsAt;
}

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

/** `saved` with the lines it gets, without the files it gets nothing of; null when that is all. */
const stopOf = ({ taken, onScreen, names, editsAt }: Diff, saved: Claim): WalkStop | null => {
  const claim = withFilesOnce(saved);
  const { id, title, kind } = claim;
  const proven = kind === "story" ? { files: claim.files } : provenGroup(taken, editsAt, claim);
  const files = proven.files.flatMap(({ look, ...file }): WalkFile[] => {
    const wanted = { path: file.path, by: title };
    const all = claimLines(taken, { ...wanted, lines: file.lines });
    if ("problem" in all) return [];
    const got = claimLines(onScreen, { ...wanted, lines: all.lines });
    if ("problem" in got) return [];
    const its = { ...file, ...got };
    return [look && isIn(look, its, names) ? { ...its, look } : its];
  });
  return files.length > 0 ? { id, title, kind, ...proven, files } : null;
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
  const diff = {
    taken: takenIn(shown),
    onScreen,
    names: namesIn(files),
    editsAt: editsIn(shown, onScreen),
  };
  const stops = new Map<number, WalkStop[]>();
  for (const claim of claims) {
    const stop = stopOf(diff, claim);
    if (stop !== null) stops.set(claim.part, [...(stops.get(claim.part) ?? []), stop]);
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
