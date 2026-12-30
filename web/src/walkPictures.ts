// The pictures of a walkthrough over the pages of its stops: where the reader is in them, and where
// a click in one leads. Nothing here marks anything as reviewed.
import type {
  Side,
  WalkFile,
  WalkPicture,
  WalkPlace,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";
import { useMemo } from "react";

import { compilePathFilter, fileInScope, fileInScopeBefore } from "./lib/files.ts";
import { ownerOf, partOfStop, stopById, stopsOf } from "./lib/walkPath.ts";
import {
  marksOf,
  placeNameOf,
  statesOf,
  wordsOf,
  type MarkState,
  type PictureMark,
  type Shown,
  type ShownLines,
  type ShownPlace,
} from "./lib/walkPicture.ts";
import { walkStateIn, type WalkBeside, type WalkEnd, type WalkSeen } from "./lib/walkState.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import { walkNow } from "./shownStop.ts";
import { setActivePanel, useUi } from "./store.ts";
import { showLines, walkViewNow, type WalkView } from "./walk.ts";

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

/** The one of them that is shown. */
export const usePictureOver = (
  { walk, scope }: Pick<WalkView, "walk" | "scope">,
  stop: string,
): WalkPicture | null => {
  const chosen = useUi((state) => walkStateIn(state, scope, walk.conversation)?.picture ?? null);
  return useMemo(() => {
    const all = picturesOver(walk, stop);
    return all.find(({ id }) => id === chosen) ?? all[0] ?? null;
  }, [walk, stop, chosen]);
};

/* ------------------------------------------------------------ where the reader is */

const sideOf = (side: WalkPlace["side"]): Side => (side === "before" ? "LEFT" : "RIGHT");

/** The path a file has now, by the name it has on the side of `place`; null when none changed. */
const pathOf = ({ session, scope }: InScope, { side, path }: WalkPlace): string | null => {
  if (session === undefined) return null;
  const find = side === "before" ? fileInScopeBefore : fileInScope;
  return find(session, scope, path)?.path ?? null;
};

const isSame = (one: Walkthrough["revs"], other: Walkthrough["revs"]): boolean =>
  one.left === other.left && one.right === other.right;

/** Says what of the file at `path` a panel's reader has on screen, now that the page is at rest. */
export const noteSeen = (
  panelId: string,
  path: string,
  lines: Record<WalkPlace["side"], Omit<ShownPlace, "path" | "side"> | null>,
): void => {
  const view = walkViewNow();
  const { panels, walkSeen } = useUi.getState();
  const stop = panels.panels.find(({ id }) => id === panelId)?.stop;
  if (view === null || stop === undefined) return;
  const old = fileInScope(view.session, view.scope, path)?.oldPath ?? path;
  const at = (["before", "after"] as const).flatMap((side): ShownPlace[] => {
    const seen = lines[side];
    return seen === null ? [] : [{ path: side === "before" ? old : path, side, ...seen }];
  });
  if (at.length === 0) return;
  const seen: WalkSeen = { revs: view.walk.revs, stop, file: path, at };
  useUi.setState({ walkSeen: { ...walkSeen, [panelId]: seen } });
};

/** A jump leads somewhere else: what was seen before it says nothing any more. */
export const forgetSeen = (panelId: string): void => {
  const { [panelId]: seen, ...rest } = useUi.getState().walkSeen;
  if (seen !== undefined) useUi.setState({ walkSeen: rest });
};

/**
 * What the reader has before them of the file at `path` in `stop`: what they scrolled to; until
 * then what they went to, what is said to matter most in it, or all of it that changed.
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
    (one.revs === walk.revs || isSame(one.revs, walk.revs))
      ? one.at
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
    const paths = [old, path];
    if (seen !== null) return { paths, lines: [{ at: seen }] };
    const lines: ShownLines[] = [];
    const [side, line] = focused?.split(":") ?? [];
    if (line !== undefined) {
      const [number, isBefore] = [Number(line), side === "LEFT"];
      const isLit =
        light !== null &&
        (light.at.side === "before") === isBefore &&
        number >= light.at.from &&
        number <= light.at.to;
      if (!isLit) {
        const its = isBefore
          ? { path: old, side: "before" as const }
          : { path, side: "after" as const };
        lines.push({ at: [{ ...its, from: number, to: number }] });
      }
    }
    if (light !== null) {
      const mark = light.from?.picture === picture ? light.from?.mark : undefined;
      lines.push({ at: [light.at], mark });
    }
    const file = stop?.files.find((one) => one.path === path);
    if (file?.look !== undefined) lines.push({ at: [file.look] });
    if (file !== undefined) lines.push({ at: changedPlaces(file, old) });
    return { paths, lines };
  }, [session, scope, stop, path, picture, seen, light, focused]);
};

const changedPlaces = ({ path, lines }: WalkFile, old: string): WalkPlace[] => [
  ...lines.after.map(({ start, end }) => ({ path, side: "after" as const, from: start, to: end })),
  ...lines.before.map(({ start, end }) => ({
    path: old,
    side: "before" as const,
    from: start,
    to: end,
  })),
];

/** Which lines on the side of `place` changed, by their number; null when the file did not. */
export const changedLines = (
  view: InScope,
  place: WalkPlace,
): ((line: number) => boolean) | null => {
  const path = pathOf(view, place);
  if (path === null) return null;
  const owns = ownerOf(view.walk, path);
  return (line) => owns(sideOf(place.side), line) !== null;
};

/** Whether every changed line of `place` is reviewed, and there is one. */
const isReviewedIn =
  (view: WalkView) =>
  (place: WalkPlace): boolean => {
    const path = pathOf(view, place);
    const isChanged = changedLines(view, place);
    if (path === null || isChanged === null) return false;
    const lines = [];
    for (let line = place.from; line <= place.to; line++) {
      if (isChanged(line)) lines.push({ start: line, end: line });
    }
    const none = { before: [], after: [] };
    return (
      lines.length > 0 &&
      view.progressOf([{ path, lines: { ...none, [place.side]: lines } }]).isDone
    );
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
  /** It is a test, and the name is of what it checks. */
  readonly isTest: boolean;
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
    const name = placeNameOf(picture, shown);
    if (name !== null) return { name, isTest: false };
    for (const { test } of at?.files ?? []) {
      if (test === undefined || test.asserted.path !== path) continue;
      const of = placeNameOf(picture, {
        paths: [test.change.path],
        lines: [{ at: [test.change] }],
      });
      if (of !== null) return { name: of, isTest: true };
    }
    return { name: null, isTest: false };
  }, [picture, shown, at, path]);
};

export const usePlaceNow = (
  view: WalkView,
  picture: WalkPicture | null,
  stop: string,
  panelId: string,
): PlaceInPicture | null => usePlaceIn(view, picture, stop, useFileOf(panelId), panelId);

/* ------------------------------------------------------------ where a click leads */

/** Why lines are shown over the page and not in it; null when a stop on the path has them. */
export type EndNote = "unchanged" | "hidden" | null;

export const noteOf = (
  view: InScope,
  place: WalkPlace,
  isShown: (path: string) => boolean,
): EndNote => {
  const path = pathOf(view, place);
  const isLineChanged = changedLines(view, place);
  if (path === null || isLineChanged === null) return "unchanged";
  // One that changed without lines, as when it is only renamed, is in a stop as a whole.
  let isChanged = stopsOf(view.walk).some(({ files }) =>
    files.some((file) => file.path === path && file.isLineless),
  );
  for (let line = place.from; line <= place.to && !isChanged; line++) {
    isChanged = isLineChanged(line);
  }
  return !isChanged ? "unchanged" : isShown(path) ? null : "hidden";
};

/** The stop that has changed lines of `place`: the one on the page if it has any. */
const stopWith = (view: WalkView, place: WalkPlace, onPage: string): string => {
  const path = pathOf(view, place);
  const owns = path === null ? null : ownerOf(view.walk, path);
  let first: string | undefined;
  for (let line = place.from; line <= place.to; line++) {
    const id = owns?.(sideOf(place.side), line)?.id;
    if (id === onPage) return onPage;
    first ??= id;
  }
  return first ?? onPage;
};

const openBeside = (beside: WalkBeside): void => useUi.setState({ walkBeside: beside });

export const closeBeside = (): void => {
  if (useUi.getState().walkBeside !== null) useUi.setState({ walkBeside: null });
};

const boxNames = ({ drawing }: WalkPicture, mark: PictureMark): [string, string] | null => {
  if (!("from" in mark) || drawing.kind !== "flow") return null;
  const nameOf = (id: string): string => drawing.boxes.find((box) => box.id === id)?.text ?? id;
  return [nameOf(mark.from), nameOf(mark.to)];
};

/**
 * Opens the lines of a mark: in the stop that has them, which leaves the path; both ends of
 * something one over the other; and what is in no stop on the page over it, with why.
 */
export const openMark = (
  view: WalkView,
  picture: WalkPicture,
  { stop, panelId }: { stop: string; panelId: string },
  places: readonly WalkPlace[],
  mark: PictureMark,
): void => {
  const [place, other] = places;
  if (place === undefined) return;
  if (useUi.getState().panels.active !== panelId) setActivePanel(panelId);
  const title = wordsOf(picture, mark);
  const isOutside = "isOutside" in mark && mark.isOutside === true;
  if (other !== undefined) {
    const names = boxNames(picture, mark) ?? [null, null];
    const ends = [place, other].map((at, end): WalkEnd => ({
      name: names[end] ?? null,
      at,
      isOutside,
    }));
    openBeside({ panelId, title, ends });
    return;
  }
  const { test } = compilePathFilter(useUi.getState().filter);
  // Lines of a walkthrough from before a push are not where a jump would go.
  if (walkNow() === view.walk && noteOf(view, place, test) === null) {
    closeBeside();
    const key = marksOf(picture).find((one) => one.mark === mark)?.key;
    const from = key === undefined ? undefined : { picture: picture.id, mark: key };
    showLines(stopWith(view, place, stop), place, from);
    return;
  }
  openBeside({ panelId, title, ends: [{ name: null, at: place, isOutside }] });
};

/** A change and the lines of its test that check it, over the page. */
export const openWithTest = (
  { change, asserted }: NonNullable<WalkFile["test"]>,
  panelId: string,
): void =>
  openBeside({
    panelId,
    title: "The change, and what its test checks",
    ends: [
      { name: "The change", at: change },
      { name: "What the test checks", at: asserted },
    ],
  });

/** What is over the page of a panel, while its reader is in that panel. */
export const useBeside = (panelId?: string): WalkBeside | null =>
  useUi(({ walkBeside, panels }) =>
    walkBeside !== null &&
    walkBeside.panelId === panels.active &&
    walkBeside.panelId === (panelId ?? panels.active)
      ? walkBeside
      : null,
  );
