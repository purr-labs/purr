// The path through a walkthrough: every file of every stop in the order of the parts, where the
// reader goes next on it, and which stop a changed line belongs to.
import type {
  MarksPayload,
  Side,
  WalkFile,
  WalkPart,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";

import { baseName, namesApart } from "./fileName.ts";
import { fileCoverage, symbolProgress } from "./reviewProgress.ts";

import type { StopRef } from "./panels.ts";

/** What one press of the main button marks: a file of a stop, or all of a group. */
export interface WalkStep {
  id: string;
  /** With only the files that are shown. */
  stop: WalkStop;
  /** Null for purr's own stops, after the parts. */
  part: WalkPart | null;
  /** Null for a group. */
  path: string | null;
}

/** How far `files` are reviewed, in changed lines and in all. */
export interface WalkProgress {
  readonly changed: number;
  readonly left: number;
  readonly isDone: boolean;
  /** Some of it is reviewed, and not all: also of files that changed without a line. */
  readonly isSome: boolean;
}

/** What is reviewed: `marks` of the view, and which files are, lines or none. */
export interface WalkCoverage {
  marks: MarksPayload | undefined;
  isReviewed: (path: string) => boolean;
  /** Whether something in the file at `path` is still open since the last review. */
  isStillOpen: (path: string) => boolean;
}

/** Whether `stop` is marked in one go, whatever files are in it. */
export const isGroup = (stop: WalkStop): boolean => stop.kind === "same" || stop.kind === "rest";

/**
 * Whether the stop `id` stands for changes that no stop has yet. Purr's own stops come after all
 * that is written, and what is in them changes until then.
 */
export const isYetToBePlaced = ({ isWriting, last }: Walkthrough, id: string): boolean =>
  isWriting === true && last.some((stop) => stop.id === id);

/** The stops in their order, each with its part. */
const placedStops = (walk: Walkthrough): { stop: WalkStop; part: WalkPart | null }[] => [
  ...walk.parts.flatMap((part) => part.stops.map((stop) => ({ stop, part }))),
  ...walk.last.map((stop) => ({ stop, part: null })),
];

export const stopsOf = (walk: Walkthrough): WalkStop[] => placedStops(walk).map(({ stop }) => stop);

export const stopById = (walk: Walkthrough, id: string): WalkStop | null =>
  placedStops(walk).find(({ stop }) => stop.id === id)?.stop ?? null;

/** The name of `stop` outside of its walkthrough. */
export const refOf = (walk: Pick<Walkthrough, "id">, { id }: Pick<WalkStop, "id">): StopRef => ({
  walk: walk.id,
  id,
});

/**
 * The stop that `at` names in `walk`, for whoever goes back to one: null when it is of another
 * walkthrough, which can have a stop of the same name, or is there no more.
 */
export const stopAt = (walk: Walkthrough | null, at: StopRef | undefined): WalkStop | null =>
  walk === null || at === undefined || at.walk !== walk.id ? null : stopById(walk, at.id);

/** The part `id` is a stop of; null for purr's own stops, which are of none. */
export const partOfStop = (walk: Walkthrough, id: string): WalkPart | null =>
  placedStops(walk).find(({ stop }) => stop.id === id)?.part ?? null;

/** What a reader calls a stop: its place among all of them, from 1. Null for one not there. */
export const stopNumber = (walk: Walkthrough, id: string): number | null => {
  const at = placedStops(walk).findIndex(({ stop }) => stop.id === id);
  return at === -1 ? null : at + 1;
};

/** The step of `path` in `stop`: of the whole group when the stop is one. */
export const stepId = (stop: WalkStop, path: string): string =>
  isGroup(stop) ? stop.id : `${stop.id}\0${path}`;

/** How many places `file` has, as the server counted them. */
export const placesIn = ({ places = 1 }: WalkFile): number => places;

/** `stop` with only `files` of it, and the number of places that are in those. */
export const withOnly = (stop: WalkStop, files: readonly WalkFile[]): WalkStop => {
  if (files.length === stop.files.length) return stop;
  const only = { ...stop, files: [...files] };
  if (stop.places === undefined) return only;
  return { ...only, places: files.reduce((sum, file) => sum + placesIn(file), 0) };
};

export const stepsOf = (walk: Walkthrough, isShown: (path: string) => boolean): WalkStep[] =>
  placedStops(walk).flatMap(({ stop: whole, part }): WalkStep[] => {
    if (isYetToBePlaced(walk, whole.id)) return [];
    const files = whole.files.filter(({ path }) => isShown(path));
    if (files.length === 0) return [];
    const stop = withOnly(whole, files);
    if (isGroup(stop)) return [{ id: stop.id, stop, part, path: null }];
    return files.map(({ path }) => ({ id: stepId(stop, path), stop, part, path }));
  });

const tuples = (ranges: WalkFile["lines"]["after"]): [number, number][] =>
  ranges.map(({ start, end }) => [start, end]);

/**
 * Lines changed and still to review, over all of `files`. One that changed in more than its lines
 * (its mode, or it has none) is done only once the file is too, and one with something open once
 * that is not any more.
 */
export const filesProgress = (
  files: readonly WalkFile[],
  { marks, isReviewed, isStillOpen }: WalkCoverage,
): WalkProgress => {
  let changed = 0;
  let left = 0;
  let isDone = true;
  let hasDone = false;
  for (const { path, lines, isLineless = false, open } of files) {
    if (open !== undefined) {
      if (isStillOpen(path)) isDone = false;
      else hasDone = true;
      continue;
    }
    const own = symbolProgress(
      { changedOld: tuples(lines.before), changedNew: tuples(lines.after) },
      fileCoverage(marks, [path], isReviewed(path)),
    );
    changed += own.changed;
    // A check of the whole file is known at once, the lines it covers only when marks are read.
    if (isReviewed(path)) {
      hasDone = true;
      continue;
    }
    left += own.left;
    if (own.left < own.changed) hasDone = true;
    if (own.left > 0 || isLineless || own.changed === 0) isDone = false;
  }
  return { changed, left, isDone, isSome: hasDone && !isDone };
};

const filesOf = ({ stop, path }: WalkStep): WalkFile[] =>
  path === null ? stop.files : stop.files.filter((file) => file.path === path);

export const progressOf = (step: WalkStep, coverage: WalkCoverage): WalkProgress =>
  filesProgress(filesOf(step), coverage);

/**
 * Where to go from the step `at`: forward to the next open one, then to those passed over, last to
 * those in `skipped`, going round these. Null once every step is done.
 */
export const nextStep = (
  steps: readonly WalkStep[],
  at: string | null,
  isDone: (step: WalkStep) => boolean,
  skipped: ReadonlySet<string>,
): WalkStep | null => {
  const from = steps.findIndex(({ id }) => id === at) + 1;
  const open = [...steps.slice(from), ...steps.slice(0, from)].filter((step) => !isDone(step));
  return open.find(({ id }) => !skipped.has(id)) ?? open[0] ?? null;
};

const NAMES = new WeakMap<Walkthrough, ReadonlyMap<string, string>>();

/** What `path` is called in `walk`: with a folder when another file of it has the same name. */
export const nameIn = (walk: Walkthrough, path: string): string => {
  let names = NAMES.get(walk);
  if (names === undefined) {
    names = namesApart(
      placedStops(walk).flatMap(({ stop }) => stop.files.map((file) => file.path)),
    );
    NAMES.set(walk, names);
  }
  return names.get(path) ?? baseName(path);
};

/** Where the path leads from a step: to another one, to what is still to be written, or to the end. */
export type Onward = WalkStep | "wait" | "end";

/**
 * The one answer to what comes next, for the words of the guide, for whoever goes on, and for the end
 * page. While more is written, `skipped` work is not offered again: what comes then is new.
 */
export const onwardFrom = (
  { isWriting }: Pick<Walkthrough, "isWriting">,
  steps: readonly WalkStep[],
  at: string | null,
  isDone: (step: WalkStep) => boolean,
  skipped: ReadonlySet<string>,
): Onward => {
  const next = nextStep(steps, at, isDone, skipped);
  if (isWriting === true && (next === null || skipped.has(next.id))) return "wait";
  return next ?? "end";
};

const markText = ({ stop, path }: WalkStep, walk: Walkthrough): string => {
  if (path !== null) return `Mark ${nameIn(walk, path)} reviewed`;
  // A filter hides files: what is marked then is not all of them.
  const isWhole = stopById(walk, stop.id)?.files.length === stop.files.length;
  if (stop.places !== undefined && stop.places > 1 && isWhole) {
    return `Mark all ${String(stop.places)} places reviewed`;
  }
  const [only] = stop.files;
  return stop.files.length === 1 && only !== undefined
    ? `Mark ${nameIn(walk, only.path)} reviewed`
    : `Mark ${String(stop.files.length)} files reviewed`;
};

const nameFrom = (step: WalkStep, at: WalkStep, walk: Walkthrough): string => {
  if (step.stop.id === at.stop.id && step.path !== null) return nameIn(walk, step.path);
  if (step.part === null || step.part.id === at.part?.id || walk.parts.length === 1) {
    return step.stop.title;
  }
  const number = walk.parts.findIndex(({ id }) => id === step.part?.id) + 1;
  return `part ${String(number)}: ${step.part.title}`;
};

/** The words of the bar at the bottom of a walkthrough. */
export interface WalkGuide {
  position: string;
  /** What the main button does; null when the step is reviewed already. */
  mark: string | null;
  /** Where it leads; null when nothing is left after this step. */
  next: string | null;
}

export const guideOf = (
  walk: Walkthrough,
  steps: readonly WalkStep[],
  at: WalkStep,
  isDone: (step: WalkStep) => boolean,
  skipped: ReadonlySet<string>,
): WalkGuide => {
  const index = steps.findIndex(({ id }) => id === at.id);
  const next = onwardFrom(walk, steps, at.id, (step) => step.id === at.id || isDone(step), skipped);
  let leads: string | null = next === "wait" ? "Next: the stop that is being written" : null;
  if (typeof next === "object") {
    const name = nameFrom(next, at, walk);
    if (skipped.has(next.id)) leads = `Next: ${name}, which you skipped`;
    else if (steps.indexOf(next) < index) leads = `Next: back to ${name}`;
    else leads = `Next: ${name}`;
  }
  return {
    position: `${String(index + 1)} of ${String(steps.length)}${walk.isWriting === true ? " so far" : ""}`,
    mark: isDone(at) ? null : markText(at, walk),
    next: leads,
  };
};

export type OwnerOf = (side: Side, line: number) => WalkStop | null;

const OWNERS = new WeakMap<Walkthrough, Map<string, Record<Side, Map<number, WalkStop>>>>();
const NO_OWNER: OwnerOf = () => null;

const ownersIn = (walk: Walkthrough): Map<string, Record<Side, Map<number, WalkStop>>> => {
  const known = OWNERS.get(walk);
  if (known !== undefined) return known;
  const owners = new Map<string, Record<Side, Map<number, WalkStop>>>();
  for (const { stop } of placedStops(walk)) {
    for (const { path, lines } of stop.files) {
      let of = owners.get(path);
      if (of === undefined) {
        of = { LEFT: new Map(), RIGHT: new Map() };
        owners.set(path, of);
      }
      for (const [side, ranges] of [
        ["LEFT", lines.before],
        ["RIGHT", lines.after],
      ] as const) {
        for (const { start, end } of ranges) {
          for (let line = start; line <= end; line++) of[side].set(line, stop);
        }
      }
    }
  }
  OWNERS.set(walk, owners);
  return owners;
};

/** Which stop a changed line of `path` is in: a removed one by its old number, an added by its new. */
export const ownerOf = (walk: Walkthrough, path: string): OwnerOf => {
  const of = ownersIn(walk).get(path);
  return of === undefined ? NO_OWNER : (side, line) => of[side].get(line) ?? null;
};
