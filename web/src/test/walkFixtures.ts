// Walkthroughs for tests: parts of stops of files, each named by its lines.
import type { StopRef } from "../lib/panels.ts";
import type {
  WalkFile,
  WalkPart,
  WalkStop,
  Walkthrough,
  WalkthroughPayload,
} from "@purr/api-types";

type Lines = [from: number, to: number][];

/** `path` with its changed lines: `after` by their new numbers, `before` by their old. */
export const walkFile = (
  path: string,
  after: Lines = [[1, 1]],
  before: Lines = [],
  over: Partial<WalkFile> = {},
): WalkFile => ({
  path,
  lines: {
    after: after.map(([start, end]) => ({ start, end })),
    before: before.map(([start, end]) => ({ start, end })),
  },
  ...over,
});

export const walkStop = (
  id: string,
  files: WalkFile[],
  over: Partial<WalkStop> = {},
): WalkStop => ({ id, kind: "story", title: `Stop ${id}`, files, ...over });

export const walkPart = (id: string, stops: WalkStop[]): WalkPart => ({
  id,
  title: `Part ${id}`,
  problem: `Problem ${id}`,
  stops,
  pictures: [],
});

export const makeWalkthrough = (
  parts: WalkPart[],
  over: Partial<Walkthrough> = {},
): Walkthrough => ({
  conversation: "c1",
  id: "c1",
  revs: { left: "a".repeat(40), right: "b".repeat(40) },
  parts,
  last: [],
  overall: null,
  push: null,
  ...over,
});

/** The stop `id` as a panel or a place names it, in the walkthrough `makeWalkthrough` makes. */
export const atStop = (id: string, walk = "c1"): StopRef => ({ walk, id });

export const walkPayload = (walkthrough: Walkthrough): WalkthroughPayload => ({
  revs: walkthrough.revs,
  walkthrough,
});
