// A walkthrough over a diff: every changed line of it, and every file that changed without one, is
// in one stop, whatever was claimed. What no stop has is unplaced, or in The rest by purr's rules.
import type { WalkFile, WalkPart, WalkPicture, WalkStop, Walkthrough } from "@purr/api-types";
import type { DiffFileInput } from "../marks.ts";
import { claimLines, leftIn, takenIn, walkFile, type Claim, type Taken } from "./claims.ts";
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
  /** In the order they were saved. */
  claims: readonly Claim[];
  parts: readonly PartSaid[];
  rest: readonly RestRow[];
  /** `ChangedSinceReview.outstanding`; empty for a view that is not all changes. */
  outstanding: ReadonlyMap<string, number>;
}

/** `claim` with the lines it gets, without the files it gets nothing of; null when that is all. */
const stopOf = (taken: Taken, { part: _part, files: wanted, ...claim }: Claim): WalkStop | null => {
  // One file of a stop is one step for the reader, however often the stop names it.
  const files = [...Map.groupBy(wanted, ({ path }) => path)].flatMap(([path, all]): WalkFile[] => {
    const lines = {
      before: all.flatMap((file) => file.lines.before),
      after: all.flatMap((file) => file.lines.after),
    };
    const got = claimLines(taken, { path, lines, by: claim.title });
    if ("problem" in got) return [];
    const said = all.reduceRight((later, earlier) => ({ ...later, ...earlier }));
    return [{ ...said, ...walkFile(taken, path, got.lines) }];
  });
  return files.length > 0 ? { ...claim, files } : null;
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
  claims,
  parts,
  rest,
  outstanding,
}: LayoutInput): Pick<Walkthrough, "parts" | "last"> => {
  const taken = takenIn(files);
  const stops = new Map<number, WalkStop[]>();
  for (const claim of claims) {
    const stop = stopOf(taken, claim);
    if (stop !== null) stops.set(claim.part, [...(stops.get(claim.part) ?? []), stop]);
  }
  const kinds = new Map(rest.flatMap(({ kind, paths }) => paths.map((path) => [path, kind])));
  const left = Map.groupBy(leftIn(taken), ({ path }) => kinds.get(path) ?? "unplaced");
  const open = [...taken.keys()]
    .filter((path) => (outstanding.get(path) ?? 0) > 0)
    // What is open is lines that are gone, or a name: none of these is a line of the diff.
    .map((path) => ({ path, lines: { before: [], after: [] } }));
  const last: WalkStop[] = [
    {
      id: "outstanding",
      kind: "outstanding",
      title: "Still open from your last review",
      files: open,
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
