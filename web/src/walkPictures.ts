// The pictures of a walkthrough over the pages of its stops: where the reader is in them, and where
// a click in one leads. Nothing here marks anything as reviewed.
import type { WalkFile, WalkPicture, WalkPlace, WalkStop, Walkthrough } from "@purr/api-types";
import { useMemo } from "react";

import { compilePathFilter, fileInScope } from "./lib/files.ts";
import { ownerOf, partOfStop, stopById, stopsOf } from "./lib/walkPath.ts";
import {
  marksOf,
  onlyPlaceOf,
  placeWords,
  relationOf,
  statesOf,
  withoutPlaces,
  wordsOf,
  type MarkState,
  type PictureMark,
  type Relation,
  type Shown,
  type ShownLines,
  type ShownPlace,
} from "./lib/walkPicture.ts";
import {
  isSameRevs,
  lightOf,
  walkStateIn,
  type BesideSource,
  type WalkBeside,
  type WalkEnd,
  type OfferedPicture,
  type WalkOffer,
  type WalkSeen,
} from "./lib/walkState.ts";
import { pathsAt, sideOf, wayTo, type WayInputs, type WhyNoRow } from "./lib/wayTo.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import type { LinesInSight } from "./lib/linesInSight.ts";
import { walkNow } from "./shownStop.ts";
import { setActivePanel, useUi, type UiState } from "./store.ts";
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
  /** One that came since: it is shown once the reader asks for it, or is at the next step. */
  readonly waiting: WalkPicture | null;
  /** `picture` is of other versions than those on screen. It is only drawn, and leads nowhere. */
  readonly isOld: boolean;
}

interface StopIn {
  readonly walk: Walkthrough;
  readonly stop: string;
  readonly panelId: string;
}

const offerIn = (
  { walkOffers }: Pick<UiState, "walkOffers">,
  { walk, stop, panelId }: StopIn,
): WalkOffer | null => {
  const offer = walkOffers[panelId];
  return offer?.stop === stop && offer.conversation === walk.conversation ? offer : null;
};

const NO_PICTURES: PicturesOver = { picture: null, waiting: null, isOld: false };

const isSameDrawing = (one: WalkPicture, other: WalkPicture): boolean =>
  one === other || JSON.stringify(one) === JSON.stringify(other);

/**
 * The pictures over `stop` in a panel. One that comes while the reader is in a step, or is drawn
 * anew, would lie over the lines they read, so what is shown stays as it is until they go on.
 */
export const usePicturesOver = (
  view: Pick<WalkView, "walk" | "scope"> | null,
  stop: string | undefined,
  panelId: string,
): PicturesOver => {
  const walk = view?.walk;
  const chosen = useUi((state) =>
    view === null
      ? null
      : (walkStateIn(state, view.scope, view.walk.conversation)?.picture ?? null),
  );
  const offer = useUi((state) => (walk && stop ? offerIn(state, { walk, stop, panelId }) : null));
  return useMemo(() => {
    if (walk === undefined || stop === undefined) return NO_PICTURES;
    const all = picturesOver(walk, stop);
    const first = all[0] ?? null;
    const isChosen = ({ id }: WalkPicture): boolean => id === chosen;
    if (offer === null)
      return { picture: all.find(isChosen) ?? first, waiting: null, isOld: false };
    const offered = offer.pictures.find(({ picture }) => isChosen(picture)) ?? offer.pictures[0];
    const now = all.find(({ id }) => id === offered?.picture.id);
    if (offered === undefined || now === undefined) {
      return { picture: null, waiting: first, isOld: false };
    }
    if (isSameDrawing(offered.picture, now)) return { picture: now, waiting: null, isOld: false };
    const isOld = !isSameRevs(offered.revs, walk.revs);
    const { picture } = offered;
    return { picture: isOld ? withoutPlaces(picture) : picture, waiting: now, isOld };
  }, [walk, stop, chosen, offer]);
};

const setOffer = ({ walk, stop, panelId }: StopIn, pictures: readonly OfferedPicture[]): void => {
  const { conversation } = walk;
  useUi.setState(({ walkOffers }) => ({
    walkOffers: { ...walkOffers, [panelId]: { conversation, stop, pictures } },
  }));
};

/** The reader of a panel came to a step in `stop`: all the pictures there are by now are for it. */
export const offerAll = (at: StopIn): void =>
  setOffer(
    at,
    picturesOver(at.walk, at.stop).map((picture) => ({ picture, revs: at.walk.revs })),
  );

/** Whether a panel was offered pictures for `stop`: its reader is in a step there. */
export const isOffered = (at: StopIn): boolean => offerIn(useUi.getState(), at) !== null;

/** Offers the picture `id` as it is drawn in `walk`, also while the reader is in their step. */
export const offerNow = (at: StopIn, id: string): void => {
  const { walk, stop } = at;
  const picture = picturesOver(walk, stop).find((one) => one.id === id);
  const offer = offerIn(useUi.getState(), at);
  if (picture === undefined || offer === null) return;
  const now = { picture, revs: walk.revs };
  const isKnown = offer.pictures.some((one) => one.picture.id === id);
  setOffer(
    at,
    isKnown
      ? offer.pictures.map((one) => (one.picture.id === id ? now : one))
      : [...offer.pictures, now],
  );
};

/** The reader asked for the picture `id`: `isOpened` by the button that shows it, however tall. */
export const showPicture = (
  view: WalkView,
  at: { stop: string; panelId: string },
  id: string,
  isOpened = false,
): void => {
  offerNow({ walk: view.walk, ...at }, id);
  choosePicture(view, id, isOpened);
};

/* ------------------------------------------------------------ where the reader is */

const isSameSeen = (one: WalkSeen, other: WalkSeen): boolean =>
  one.stop === other.stop &&
  one.file === other.file &&
  one.isLanded === other.isLanded &&
  isSameRevs(one.revs, other.revs) &&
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
    one !== undefined &&
    one.file === path &&
    one.stop === stop?.id &&
    isSameRevs(one.revs, walk.revs)
      ? one
      : null,
  );
  const light = useUi((state) => {
    const lit = lightOf(state, scope, walk);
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
    const isOverall = picture.id === view.walk.overall?.id;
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
  // Nothing says which row of where the change went is the same one: purr draws it anew each time.
  const picture = walk.parts
    .flatMap(({ pictures }) => pictures)
    .find((one) => one.id === from.picture);
  const mark = picture && marksOf(picture).find(({ key }) => key === from.mark)?.mark;
  return mark && wordsOf(picture, mark) === from.words ? endsOf(picture, mark) : [];
};

/** What is over the page, with its lines and its title as a walkthrough has them. */
export type BesideNow = WalkBeside & { readonly title: string };

/** What `ends` are: in words, or by the one place where nobody has a word for it. */
const titleOf = (from: BesideSource, [end, other]: readonly WalkEnd[]): string =>
  from.kind === "test"
    ? "The change, and what its test checks"
    : from.isWordless && end !== undefined && other === undefined
      ? placeWords(end.at)
      : from.words;

/** `beside` as `walk` has it; null when other versions have no place for it. */
export const besideIn = (walk: Walkthrough, beside: WalkBeside): BesideNow | null => {
  const isSame = isSameRevs(walk.revs, beside.revs);
  const ends = isSame ? beside.ends : endsIn(walk, beside.from);
  if (ends.length === 0) return null;
  return { ...beside, revs: walk.revs, ends, title: titleOf(beside.from, ends) };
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
  const isWordless = onlyPlaceOf(mark) !== null && mark.text === undefined;
  const from = { kind: "mark", picture: picture.id, mark: key, words, isWordless } as const;
  openBeside({ panelId, revs: view.walk.revs, from, ends });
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
  openBeside({ panelId, revs: walk.revs, from, ends });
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
