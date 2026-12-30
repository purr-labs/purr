// The pictures of a walkthrough over the pages of its stops: where the reader is in them, and where
// a click in one leads. Nothing here marks anything as reviewed.
import type { WalkFile, WalkPicture, WalkPlace, WalkStop, Walkthrough } from "@purr/api-types";
import { useMemo } from "react";

import { compilePathFilter, fileInScope } from "./lib/files.ts";
import { ownerOf, partOfStop, stopById, stopsOf } from "./lib/walkPath.ts";
import {
  marksOf,
  relationOf,
  statesOf,
  wordsOf,
  type MarkState,
  type PictureMark,
  type Relation,
  type Shown,
  type ShownLines,
  type ShownPlace,
} from "./lib/walkPicture.ts";
import {
  walkStateIn,
  type BesideSource,
  type WalkBeside,
  type WalkEnd,
  type WalkSeen,
} from "./lib/walkState.ts";
import { pathsAt, sideOf, wayTo, type WayInputs, type WhyNoRow } from "./lib/wayTo.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import type { LinesInSight } from "./lib/linesInSight.ts";
import { walkNow } from "./shownStop.ts";
import { setActivePanel, useUi } from "./store.ts";
import { choosePicture, showLines, walkViewNow, type WalkView } from "./walk.ts";

/** What of a view says which files are in it. */
type InScope = Pick<WalkView, "walk" | "scope"> & { session: SessionWithRanges | undefined };

/* ------------------------------------------------------------ which pictures there are */

/**
 * The pictures over `stop`: those of its part, and over the first stop where the change went. That
 * one is last: it can come later than the others, and takes the place of none.
 */
export const picturesOver = (walk: Walkthrough, stop: string): WalkPicture[] => {
  const isFirst = stopsOf(walk)[0]?.id === stop;
  return [
    ...(partOfStop(walk, stop)?.pictures ?? []),
    ...(isFirst && walk.overall !== null ? [walk.overall] : []),
  ];
};

export interface PicturesOver {
  /** The one that is shown; null while there is none, or none that the reader was offered. */
  readonly picture: WalkPicture | null;
  readonly all: readonly WalkPicture[];
}

/**
 * The pictures over `stop` in a panel. One that comes while the reader is in a step would lie over
 * the lines they read, so it is not shown until they ask for it or are at the next step.
 */
export const usePicturesOver = (
  { walk, scope }: Pick<WalkView, "walk" | "scope">,
  stop: string,
  panelId: string,
): PicturesOver => {
  const chosen = useUi((state) => walkStateIn(state, scope, walk.conversation)?.picture ?? null);
  const offer = useUi(({ walkOffers: { [panelId]: one } }) => (one?.stop === stop ? one : null));
  return useMemo(() => {
    const all = picturesOver(walk, stop);
    const offered = offer === null ? all : all.filter(({ id }) => offer.pictures.includes(id));
    return { all, picture: offered.find(({ id }) => id === chosen) ?? offered[0] ?? null };
  }, [walk, stop, chosen, offer]);
};

const offerPictures = (panelId: string, stop: string, pictures: readonly string[]): void => {
  const { walkOffers } = useUi.getState();
  const old = walkOffers[panelId];
  if (old?.stop === stop && old.pictures.join("\0") === pictures.join("\0")) return;
  useUi.setState({ walkOffers: { ...walkOffers, [panelId]: { stop, pictures } } });
};

/** The reader of a panel came to a step in `stop`: all the pictures there are by now are for it. */
export const offerAll = (walk: Walkthrough, stop: string, panelId: string): void =>
  offerPictures(
    panelId,
    stop,
    picturesOver(walk, stop).map(({ id }) => id),
  );

/** The reader asked for the picture `id`, also for one that came since they are at their step. */
export const showPicture = (
  view: WalkView,
  { stop, panelId }: { stop: string; panelId: string },
  id: string,
): void => {
  const offer = useUi.getState().walkOffers[panelId];
  if (offer?.stop === stop && !offer.pictures.includes(id)) {
    offerPictures(panelId, stop, [...offer.pictures, id]);
  }
  choosePicture(view, id);
};

/* ------------------------------------------------------------ where the reader is */

const isSame = (one: Walkthrough["revs"], other: Walkthrough["revs"]): boolean =>
  one.left === other.left && one.right === other.right;

const isSameSeen = (one: WalkSeen, other: WalkSeen): boolean =>
  one.stop === other.stop &&
  one.file === other.file &&
  one.isLanded === other.isLanded &&
  isSame(one.revs, other.revs) &&
  one.at.length === other.at.length &&
  one.at.every((place, index) => {
    const { path, side, from, to, middle } = other.at[index]!;
    return (
      place.path === path &&
      place.side === side &&
      place.from === from &&
      place.to === to &&
      place.middle === middle
    );
  });

/** Says what of the file at `path` a panel has on screen, now that the page is at rest. */
export const noteSeen = (
  panelId: string,
  path: string,
  lines: Record<WalkPlace["side"], LinesInSight[]>,
  isLanded: boolean,
): void => {
  const view = walkViewNow();
  const { panels, walkSeen } = useUi.getState();
  const stop = panels.panels.find(({ id }) => id === panelId)?.stop;
  if (view === null || stop === undefined) return;
  const old = fileInScope(view.session, view.scope, path)?.oldPath ?? path;
  const at = (["before", "after"] as const).flatMap((side) =>
    lines[side].map((seen): ShownPlace => ({
      path: side === "before" ? old : path,
      side,
      ...seen,
    })),
  );
  const seen: WalkSeen = { revs: view.walk.revs, stop, file: path, at, isLanded };
  const before = walkSeen[panelId];
  if (before !== undefined && isSameSeen(before, seen)) return;
  useUi.setState({ walkSeen: { ...walkSeen, [panelId]: seen } });
};

/** Nothing is known of what a panel has on screen: its file left the page, or nobody asks. */
export const forgetSeen = (panelId: string): void => {
  const { [panelId]: seen, ...rest } = useUi.getState().walkSeen;
  if (seen !== undefined) useUi.setState({ walkSeen: rest });
};

const isInSight = (place: WalkPlace, seen: readonly ShownPlace[]): boolean =>
  seen.some(
    ({ path, side, from, to }) =>
      path === place.path && side === place.side && from <= place.to && place.from <= to,
  );

/**
 * What the reader has before them of the file at `path` in `stop`. Of the lines on screen, those
 * that a mark or a jump led to say the most, for as long as they can be seen.
 */
const useShown = (
  { walk, scope, session }: InScope,
  stop: WalkStop | null,
  path: string | null,
  picture: string | undefined,
  panelId: string,
): Shown => {
  const seen = useUi(({ walkSeen: { [panelId]: one } }) =>
    one !== undefined && one.file === path && one.stop === stop?.id && isSame(one.revs, walk.revs)
      ? one
      : null,
  );
  const light = useUi((state) => {
    const lit = walkStateIn(state, scope, walk.conversation)?.light ?? null;
    return lit !== null && lit.stop === stop?.id && lit.file === path ? lit : null;
  });
  const focused = useUi((state) =>
    state.panels.active === panelId && state.path === path ? state.focusLine : null,
  );
  return useMemo(() => {
    if (path === null) return { paths: [], lines: [] };
    const old = (session && fileInScope(session, scope, path)?.oldPath) ?? path;
    const files = stop?.files ?? [];
    const checks = files.flatMap(({ test }) =>
      test !== undefined && test.asserted.path === path ? [test.change] : [],
    );
    const paths = [old, path];
    if (seen === null) return { paths, lines: [], checks };
    const lines: ShownLines[] = [];
    const add = (at: WalkPlace | null | undefined, mark?: string): void => {
      if (at && isInSight(at, seen.at)) lines.push({ at: [at], mark });
    };
    const [side, line] = focused?.split(":") ?? [];
    const focus: WalkPlace | null =
      line === undefined
        ? null
        : side === "LEFT"
          ? { path: old, side: "before", from: Number(line), to: Number(line) }
          : { path, side: "after", from: Number(line), to: Number(line) };
    if (seen.isLanded && !(focus && light && isInSight(focus, [light.at]))) add(focus);
    const mark = light?.from?.picture === picture ? light?.from?.mark : undefined;
    if (seen.isLanded || mark !== undefined) add(light?.at, mark);
    if (seen.isLanded) add(files.find((one) => one.path === path)?.look);
    lines.push({ at: seen.at });
    return { paths, lines, checks };
  }, [session, scope, stop, path, picture, seen, light, focused]);
};

/** Which lines on the side of `place` changed, by their number; null when the file did not. */
export const changedLines = (
  view: InScope,
  place: WalkPlace,
): ((line: number) => boolean) | null => {
  const owners = pathsAt(view, place).map((path) => ownerOf(view.walk, path));
  const side = sideOf(place);
  return owners.length === 0 ? null : (line) => owners.some((owns) => owns(side, line) !== null);
};

/** Whether every changed line of `place` is reviewed, and there is one. */
const isReviewedIn =
  (view: WalkView) =>
  (place: WalkPlace): boolean => {
    const files = pathsAt(view, place).flatMap((path): WalkFile[] => {
      const owns = ownerOf(view.walk, path);
      const lines = [];
      for (let line = place.from; line <= place.to; line++) {
        if (owns(sideOf(place), line) !== null) lines.push({ start: line, end: line });
      }
      const none = { before: [], after: [] };
      return lines.length === 0 ? [] : [{ path, lines: { ...none, [place.side]: lines } }];
    });
    return files.length > 0 && view.progressOf(files).isDone;
  };

/** The file a panel is at. */
const useFileOf = (panelId: string): string | null =>
  useUi(({ panels }) => panels.panels.find(({ id }) => id === panelId)?.path ?? null);

/** What each mark of `picture` is to the reader of a panel that shows `stop`. */
export const useMarkStates = (
  view: WalkView,
  picture: WalkPicture,
  stop: string,
  panelId: string,
): ReadonlyMap<PictureMark, MarkState> => {
  const at = useMemo(() => stopById(view.walk, stop), [view.walk, stop]);
  const shown = useShown(view, at, useFileOf(panelId), picture.id, panelId);
  return useMemo(() => {
    // It opens where each of its piles begins, which says nothing of the rest of a pile.
    const isOverall = picture === view.walk.overall;
    return statesOf(picture, shown, isOverall ? () => false : isReviewedIn(view));
  }, [view, picture, shown]);
};

export interface PlaceInPicture {
  /** What the picture calls it; null where it says nothing of it. */
  readonly name: string | null;
  /** What the name is of: the lines on screen, only their file, or what this test checks. */
  readonly how: Relation["how"] | null;
}

/** What `picture` says of the file at `path` in `stop`, or of the lines on screen there. */
export const usePlaceIn = (
  view: InScope,
  picture: WalkPicture | null,
  stop: string,
  path: string | null,
  panelId: string,
): PlaceInPicture | null => {
  const at = useMemo(() => stopById(view.walk, stop), [view.walk, stop]);
  const shown = useShown(view, at, path, picture?.id, panelId);
  return useMemo(() => {
    if (picture === null) return null;
    const relation = relationOf(picture, shown);
    return relation === null
      ? { name: null, how: null }
      : { name: wordsOf(picture, relation.mark), how: relation.how };
  }, [picture, shown]);
};

export const usePlaceNow = (
  view: WalkView,
  picture: WalkPicture | null,
  stop: string,
  panelId: string,
): PlaceInPicture | null => usePlaceIn(view, picture, stop, useFileOf(panelId), panelId);

/* ------------------------------------------------------------ where a click leads */

/** Why lines are shown over the page and not in it; null when a stop on the path has them. */
export type EndNote = WhyNoRow | "hidden" | null;

export const noteOf = (inputs: WayInputs, place: WalkPlace, stop: string): EndNote => {
  const way = wayTo(inputs, place, stop);
  return way.kind === "stop" ? null : way.kind === "hidden" ? "hidden" : way.why;
};

let opened = 0;

const openBeside = (beside: Omit<WalkBeside, "id">): void => {
  opened += 1;
  useUi.setState({ walkBeside: { id: opened, ...beside } });
};

export const closeBeside = (): void => {
  if (useUi.getState().walkBeside !== null) useUi.setState({ walkBeside: null });
};

const boxNames = ({ drawing }: WalkPicture, mark: PictureMark): [string, string] | null => {
  if (!("from" in mark) || drawing.kind !== "flow") return null;
  const nameOf = (id: string): string => drawing.boxes.find((box) => box.id === id)?.text ?? id;
  return [nameOf(mark.from), nameOf(mark.to)];
};

/** What a mark opens: only of two places are they the ends of something, with a name each. */
const endsOf = (picture: WalkPicture, mark: PictureMark): WalkEnd[] => {
  const isOutside = "isOutside" in mark && mark.isOutside === true;
  const places = mark.at ?? [];
  const names = places.length > 1 ? boxNames(picture, mark) : null;
  return places.map((at, end) => ({ name: names?.[end] ?? null, at, isOutside }));
};

const endsOfTest = ({ change, asserted }: NonNullable<WalkFile["test"]>): WalkEnd[] => [
  { name: "The change", at: change },
  { name: "What the test checks", at: asserted },
];

/** What `from` names in `walk`: none once it says nothing of it any more. */
const endsIn = (walk: Walkthrough, from: BesideSource): WalkEnd[] => {
  if (from.kind === "test") {
    const file = stopById(walk, from.stop)?.files.find(({ path }) => path === from.path);
    return file?.test === undefined ? [] : endsOfTest(file.test);
  }
  const picture = [...walk.parts.flatMap(({ pictures }) => pictures), walk.overall].find(
    (one) => one?.id === from.picture,
  );
  const mark = picture && marksOf(picture).find(({ key }) => key === from.mark)?.mark;
  return mark && wordsOf(picture, mark) === from.words ? endsOf(picture, mark) : [];
};

/** `beside` with its lines as `walk` has them; null when other versions have no place for it. */
export const besideIn = (walk: Walkthrough, beside: WalkBeside): WalkBeside | null => {
  if (isSame(walk.revs, beside.revs)) return beside;
  const ends = endsIn(walk, beside.from);
  return ends.length === 0 ? null : { ...beside, revs: walk.revs, ends };
};

/**
 * Opens the lines of a mark: in the stop that has them, which leaves the path; both ends of
 * something one over the other; and what is in no stop on the page over it, with why.
 */
export const openMark = (
  view: WalkView,
  picture: WalkPicture,
  { stop, panelId }: { stop: string; panelId: string },
  mark: PictureMark,
): void => {
  const ends = endsOf(picture, mark);
  const key = marksOf(picture).find((one) => one.mark === mark)?.key;
  const [end, other] = ends;
  if (end === undefined || key === undefined) return;
  const ui = useUi.getState();
  if (ui.panels.active !== panelId) setActivePanel(panelId);
  // Lines of a walkthrough from before a push are not where a jump would go.
  if (other === undefined && walkNow() === view.walk) {
    const isShown = compilePathFilter(ui.filter).test;
    if (noteOf({ ...view, ws: modeOf(ui), isShown }, end.at, stop) === null) {
      closeBeside();
      showLines(view.walk, stop, end.at, { picture: picture.id, mark: key });
      return;
    }
  }
  const words = wordsOf(picture, mark);
  const from = { kind: "mark", picture: picture.id, mark: key, words } as const;
  openBeside({ panelId, title: words, revs: view.walk.revs, from, ends });
};

/** The change in the file at `path` and the lines of its test that check it, over the page. */
export const openWithTest = (
  { walk, stop }: { walk: Walkthrough; stop: WalkStop },
  path: string,
  panelId: string,
): void => {
  const from = { kind: "test", stop: stop.id, path } as const;
  const ends = endsIn(walk, from);
  if (ends.length === 0) return;
  const title = "The change, and what its test checks";
  openBeside({ panelId, title, revs: walk.revs, from, ends });
};

/** What is over the page of a panel, while its reader is in that panel. */
export const useBeside = (panelId?: string): WalkBeside | null =>
  useUi(({ walkBeside, panels }) =>
    walkBeside !== null &&
    walkBeside.panelId === panels.active &&
    walkBeside.panelId === (panelId ?? panels.active)
      ? walkBeside
      : null,
  );
