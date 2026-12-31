// Walking through a pull request: which step the reader is at, what its button marks, and where
// that leads. The server says what is in the walkthrough and the marks what is reviewed; here is
// only the way through it. What is on the page of a stop is `shownStop.ts`'s.
import type {
  MarksPayload,
  Side,
  WalkFile,
  WalkPlace,
  WalkStop,
  Walkthrough,
  WhitespaceMode,
} from "@purr/api-types";
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

import {
  hasRowsOf,
  isLinelessIn,
  markOpen,
  markOpenLines,
  openDiffNow,
  openFolderView,
  sayNotOnPage,
  setReviewed,
  setStopFilesReviewed,
  viewFileAtCommit,
  type StopFiles,
} from "./actions.ts";
import { baseName } from "./lib/fileName.ts";
import {
  compilePathFilter,
  EMPTY_FILE_FILTER,
  fileInScope,
  type ActiveFileFilter,
} from "./lib/files.ts";
import { activePanelStopRef, type PanelLayout } from "./lib/panels.ts";
import { countsForReview } from "./lib/reviewProgress.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import {
  closingOf,
  excerptsOf,
  isAmong,
  isStillOpenIn,
  openEntries,
  openNextIn,
  type Excerpt,
  type OpenNext,
  type SinceGroup,
} from "./lib/stillOpen.ts";
import { subscribeReviewModels } from "./lib/reviewModels.ts";
import {
  filesProgress,
  guideOf,
  nameIn,
  nextStep,
  onwardFrom,
  ownerOf,
  refOf,
  stepsOf,
  stopAt,
  stopsOf,
  withOnly,
  type WalkCoverage,
  type WalkGuide,
  type WalkProgress,
  type WalkStep,
} from "./lib/walkPath.ts";
import { freshWalk, walkStateIn, type WalkLight, type WalkState } from "./lib/walkState.ts";
import { isOfRevs, type ShownStop } from "./lib/walkPart.ts";
import type { Place } from "./lib/visitList.ts";
import { sideOf, wayTo, type Way } from "./lib/wayTo.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import { cachedSession, composedMarks, useConsumerSession, useMarks } from "./queries.ts";
import { useSnippetsRead } from "./queries/diff.ts";
import { idNow, useShownWalk } from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import {
  firstUnreviewed,
  isLineDrawn,
  jump,
  returnTo,
  type JumpDestination,
} from "./reviewNavigation.ts";
import {
  isOfSession,
  isOnStop,
  isPageCovered,
  isStopOpened,
  isStopStillShown,
  pathsOnPage,
  stopNow,
  stopOfPanel,
  walkNow,
} from "./shownStop.ts";
import {
  dismissToast,
  patchWalk,
  setActivePanel,
  setActivePanelLocation,
  toast,
  useUi,
  type ToastAction,
  type UiState,
} from "./store.ts";
import { capturePlace } from "./navRegistry.ts";
import { leavingFrom, noteJump } from "./walkPlace.ts";

/** A walkthrough with what is reviewed of it, as far as the filter shows it. */
export interface WalkView {
  readonly walk: Walkthrough;
  readonly scope: string;
  readonly session: SessionWithRanges;
  /** The path: what `r` goes along. */
  readonly steps: readonly WalkStep[];
  /** Whether the filter shows the file at `path`. */
  readonly isShown: (path: string) => boolean;
  readonly progressOf: (files: readonly WalkFile[]) => WalkProgress;
  readonly isDone: (step: WalkStep) => boolean;
  /** Of the files the filter takes out: how many there are, and how many are not reviewed. */
  readonly hidden: { readonly files: number; readonly left: number };
}

const filesOfStep = ({ stop, path }: WalkStep): readonly WalkFile[] =>
  path === null ? stop.files : stop.files.filter((file) => file.path === path);

const pathsOf = (step: WalkStep): string[] => filesOfStep(step).map(({ path }) => path);

interface ViewInputs {
  walk: Walkthrough;
  scope: string;
  session: SessionWithRanges;
  marks: MarksPayload | undefined;
  filter: ActiveFileFilter;
}

const makeView = ({ walk, scope, session, marks, filter }: ViewInputs): WalkView => {
  const coverage: WalkCoverage = {
    marks,
    isReviewed: (path) => {
      const file = fileInScope(session, scope, path);
      return file !== null && (file.reviewed || !countsForReview(file));
    },
    isStillOpen: (path) => isStillOpenIn(session, path, scope),
  };
  const compiled = compilePathFilter(filter);
  const steps = stepsOf(walk, compiled.test);
  const known = new Map<string, boolean>();
  const isDone = (step: WalkStep): boolean => {
    let done = known.get(step.id);
    if (done === undefined) {
      done = filesProgress(filesOfStep(step), coverage).isDone;
      known.set(step.id, done);
    }
    return done;
  };
  const hidden = new Map<string, WalkFile[]>();
  for (const { files } of stopsOf(walk)) {
    for (const file of files) {
      if (!compiled.test(file.path)) {
        hidden.set(file.path, [...(hidden.get(file.path) ?? []), file]);
      }
    }
  }
  return {
    walk,
    scope,
    session,
    steps,
    isShown: compiled.test,
    progressOf: (files) => filesProgress(files, coverage),
    isDone,
    hidden: {
      files: hidden.size,
      left: [...hidden.values()].filter((files) => !filesProgress(files, coverage).isDone).length,
    },
  };
};

let latest: { inputs: ViewInputs; view: WalkView } | null = null;

/** The view of `inputs`: the sidebar, the bar and the keys all ask the same question. */
const viewOf = (inputs: ViewInputs): WalkView => {
  const before = latest?.inputs;
  if (
    latest === null ||
    before?.walk !== inputs.walk ||
    before.scope !== inputs.scope ||
    before.session !== inputs.session ||
    before.marks !== inputs.marks ||
    before.filter !== inputs.filter
  ) {
    latest = { inputs, view: makeView(inputs) };
  }
  return latest.view;
};

/** The walkthrough of what is on screen; null while its lines are not those on screen. */
export const walkViewNow = (): WalkView | null => {
  const { pr, scope, filter, booted } = useUi.getState();
  const walk = walkNow();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  // Until a tab has booted, the file it opens at is still to be picked, over whatever is shown.
  if (pr === null || !booted || walk === null || session === undefined) return null;
  return viewOf({ walk, scope, session, marks: composedMarks(pr, scope), filter });
};

/** Where the reader is: on a step or off the path, and what they come back to. */
export interface WalkSpot {
  readonly state: WalkState;
  /** The step they are at; null in no stop, or in a file the filter hides. */
  readonly step: WalkStep | null;
  /** Whether the active panel shows a stop. */
  readonly isOnStop: boolean;
  /** They went past the last step there was, or past the last new one while a place is kept. */
  readonly isAtEnd: boolean;
  /** They jumped to another stop, or out of all of them. */
  readonly isOffPath: boolean;
}

const spotIn = (
  view: WalkView,
  known: WalkState | null,
  { panels, path }: { panels: PanelLayout; path: string | null },
): WalkSpot => {
  const state = known ?? freshWalk(view.walk.id);
  const at = activePanelStopRef(panels);
  const step =
    (at?.walk === view.walk.id
      ? view.steps.find(
          ({ stop, path: its }) => stop.id === at.id && (its === null || its === path),
        )
      : undefined) ?? null;
  const from = view.steps.find((one) => one.id === state.place?.step);
  const left = view.steps.find((one) => one.id === state.path);
  return {
    state,
    step,
    isOnStop: at !== undefined,
    // Also once something else opens: that is said there, and the reader goes when they like. Not
    // when the step they went on from is open after all, as its mark did not hold.
    isAtEnd:
      state.isAtEnd &&
      at !== undefined &&
      (state.place !== null ||
        left === undefined ||
        state.skipped.includes(left.id) ||
        isOver(view, state, left)),
    isOffPath:
      at === undefined ||
      (state.place !== null &&
        (step === null || from === undefined || from.stop.id !== step.stop.id)),
  };
};

export const walkSpotNow = (view: WalkView): WalkSpot =>
  spotIn(view, walkStateIn(useUi.getState(), view.scope, view.walk.id), useUi.getState());

/** What is known of the walkthrough on screen, or was: `id` is undefined while it is read. */
const stateOnScreen = (
  { walks, scope }: UiState,
  id: string | null | undefined,
): WalkState | null => {
  if (id === undefined) return walks[scope] ?? null;
  return id === null ? null : walkStateIn({ walks }, scope, id);
};

/** Whether the sidebar is the walkthrough's: on a stop, or away from one. */
const isWalkMode = (ui: UiState, id: string | null | undefined): boolean =>
  activePanelStopRef(ui.panels) !== undefined || stateOnScreen(ui, id)?.mode === "walk";

/** Whether `r` goes along the path: off it, there is one to come back to. */
export const isWalking = (): boolean =>
  isOnStop() || (isWalkMode(useUi.getState(), idNow()) && walkNow() !== null);

export const useIsWalking = (): boolean => {
  const { id } = useShownWalk();
  return useUi((state) => isWalkMode(state, id));
};

/** `isCurrent`: false while another version or whitespace setting of it is read. */
interface PageWalk {
  readonly view: WalkView;
  readonly isCurrent: boolean;
}

/** The walkthrough of what is on screen, for the page; provided once, as `ShownWalkContext` is. */
export const WalkViewContext = createContext<PageWalk | null>(null);

/** While it is not current it can be looked at, and nothing of it marked. */
export const useWalkView = (): PageWalk | null => useContext(WalkViewContext);

/** What `WalkViewContext` provides. */
export const useReadWalkView = (): PageWalk | null => {
  const { walk: shown, isPlaceholder } = useShownWalk();
  const booted = useUi((state) => state.booted);
  const walk = booted ? shown : null;
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const session = useConsumerSession() ?? undefined;
  const marks = useMarks(scope, { enabled: walk !== null }).data;
  return useMemo(
    () =>
      walk === null || session === undefined
        ? null
        : {
            view: viewOf({ walk, scope, session, marks, filter }),
            isCurrent: !isPlaceholder && isOfSession(walk, session, scope),
          },
    [walk, scope, session, marks, filter, isPlaceholder],
  );
};

export const useWalkSpot = (view: WalkView): WalkSpot => {
  const known = useUi((state) => walkStateIn(state, view.scope, view.walk.id));
  const panels = useUi((state) => state.panels);
  const path = useUi((state) => state.path);
  return useMemo(() => spotIn(view, known, { panels, path }), [view, known, panels, path]);
};

const onScreenIn = (
  view: WalkView,
  { isAtEnd }: WalkSpot,
  ui: Pick<UiState, "panels" | "walkBeside">,
): string | null => {
  const at = activePanelStopRef(ui.panels);
  return at?.walk === view.walk.id && !isAtEnd && !isPageCovered(ui) ? at.id : null;
};

/**
 * The stop whose page the reader has before them; null at the end of the walkthrough, which takes
 * its place, and under what a picture opened over it. Only of this one are the names that are
 * swapped, and what is still open, on the screen.
 */
export const stopOnScreen = (view: WalkView): string | null =>
  onScreenIn(view, walkSpotNow(view), useUi.getState());

/** `stopOnScreen` for the page, which has the reader's `spot` already. */
export const useStopOnScreen = (view: WalkView, spot: WalkSpot): string | null =>
  useUi((ui) => onScreenIn(view, spot, ui));

const patch = ({ scope, walk }: WalkView, change: Partial<Omit<WalkState, "id">>): void =>
  patchWalk(scope, walk.id, change);

/**
 * What settles which file a panel's reader is at, by the panel. It says whether theirs had left the
 * stop, so that they are at another one now without having gone there.
 */
const followers = new Map<string, () => boolean>();

export const registerFollower = (panelId: string, settle: () => boolean): (() => void) => {
  followers.set(panelId, settle);
  return () => {
    if (followers.get(panelId) === settle) followers.delete(panelId);
  };
};

/** The view the bar was last drawn with: what the reader has before them. */
let drawn: WalkView | null = null;

export const noteDrawn = (view: WalkView): (() => void) => {
  drawn = view;
  return () => {
    if (drawn === view) drawn = null;
  };
};

/** Whether a check of `paths` closes nothing that came since the page was drawn: a key can be faster. */
const isClosingDrawn = (view: WalkView, paths: readonly string[]): boolean =>
  drawn === null ||
  isAmong(closingOf(view.session, view.scope, paths), closingOf(drawn.session, drawn.scope, paths));

interface DrawnExcerpts {
  readonly of: string;
  readonly as: string;
}

/** The excerpts that are on a page, as they were last drawn: an answer is known before its rows are. */
// oxlint-disable-next-line purr/no-adhoc-state -- registry: what is mounted, each taken out as it goes
const drawnExcerpts = new Set<DrawnExcerpts>();

const asDrawn = (group: SinceGroup, excerpts: readonly Excerpt[]): DrawnExcerpts => ({
  of: JSON.stringify([group.since, group.viewPath, group.viewRows]),
  as: JSON.stringify(excerpts.map(({ key, lines }) => [key, lines.length])),
});

export const noteExcerpts = (group: SinceGroup, excerpts: readonly Excerpt[]): (() => void) => {
  const drawnNow = asDrawn(group, excerpts);
  drawnExcerpts.add(drawnNow);
  return () => {
    drawnExcerpts.delete(drawnNow);
  };
};

/** Whether what a mark of `groups` covers is on a page, and not only read. */
const areDrawn = (view: WalkView, groups: readonly SinceGroup[]): boolean =>
  groups.every((group) => {
    const now = asDrawn(group, excerptsNow(view, group));
    return [...drawnExcerpts].some((one) => one.of === now.of && one.as === now.as);
  });

const settleFile = (): boolean => followers.get(useUi.getState().panels.active)?.() ?? false;

/** The view once the reader is at the file they just scrolled to: a key can be faster than that. */
const settledView = (): WalkView | null => {
  settleFile();
  return walkViewNow();
};

/* ------------------------------------------------------------ what a press would do */

/** The groups of what is open in the file at `path` that some view of today shows. */
const openGroups = ({ session, scope }: WalkView, path: string): SinceGroup[] =>
  openEntries(session, path, scope)
    .flatMap(({ groups }) => groups)
    .filter(({ viewPath }) => viewPath !== null);

/** The excerpts of `group` on its page; none while its lines are not there. */
const excerptsNow = ({ scope, walk }: WalkView, group: SinceGroup): Excerpt[] =>
  excerptsOf(openDiffNow(group), group, walkStateIn(useUi.getState(), scope, walk.id)?.whole ?? []);

const cutIn = (view: WalkView, groups: readonly SinceGroup[]): Excerpt[] =>
  groups.flatMap((group) => excerptsNow(view, group)).filter(({ isCut }) => isCut);

/** What the next mark covers of what is open since the last review in the file at `path`. */
export const openNextAt = (view: WalkView, path: string): OpenNext =>
  openNextIn(view.session, path, {
    isRead: ({ group }) => excerptsNow(view, group).length > 0,
    isCut: ({ group }) => cutIn(view, [group]).length > 0,
    isLineless: stopsOf(view.walk).some((stop) => isLinelessIn(stop, path)),
  });

/** Those files of `stop` that only a check marks, which closes what is open in them as well. */
export const alsoOpenIn = (
  view: WalkView,
  stop: WalkStop,
  paths: readonly string[] = stop.files.map(({ path }) => path),
): string[] =>
  paths.filter((path) => isLinelessIn(stop, path) && isStillOpenIn(view.session, path, view.scope));

/**
 * What a press on files of a stop would do now. The main button, `r`, every tick and what they say
 * go by this, so that nothing is marked that was not on the page.
 */
export type Deed =
  /** All of it is reviewed: a tick takes that back, the path goes on. */
  | { does: "unmark" }
  /** `open`: of what is still open, on its page. `withOpen`: files whose check closes that too. */
  | {
      does: "mark";
      open: Extract<OpenNext, { kind: "check" | "one" }> | null;
      withOpen: readonly string[];
    }
  /** `lines` are left off the page, with some of those to mark: they are shown first. */
  | { does: "show"; lines: number; keys: readonly string[] }
  /** Nothing, until its lines are on the page. */
  | { does: "wait" }
  /** Nothing here marks it. */
  | { does: "none"; why: Extract<OpenNext, { kind: "none" }>["why"] };

const showFirst = (cut: readonly Excerpt[]): Deed => ({
  does: "show",
  lines: cut.reduce((sum, { hidden }) => sum + hidden, 0),
  keys: cut.map(({ key }) => key),
});

/** What `deed` closes in files at `paths` of what is open since the last review. */
const closedBy = (view: WalkView, deed: Deed, paths: readonly string[]): SinceGroup[] => {
  if (deed.does !== "mark") return [];
  const { open, withOpen } = deed;
  if (open?.kind === "one") return open.item.kind === "name" ? [] : [open.item.group];
  return (open === null ? withOpen : paths).flatMap((path) => openGroups(view, path));
};

/** `deedOf` for a press, which is only for what is drawn. */
const deedNow = (view: WalkView, stop: WalkStop, paths: readonly string[]): Deed => {
  const deed = deedOf(view, stop, paths);
  if (deed.does !== "mark") return deed;
  return !isPageCovered(useUi.getState()) && areDrawn(view, closedBy(view, deed, paths))
    ? deed
    : { does: "wait" };
};

const deedOfOpen = (view: WalkView, path: string): Deed => {
  const next = openNextAt(view, path);
  if (next.kind === "unread") return { does: "wait" };
  if (next.kind === "none") return { does: "none", why: next.why };
  if (next.kind === "cut") {
    return showFirst(
      cutIn(
        view,
        next.items.map(({ group }) => group),
      ),
    );
  }
  return { does: "mark", open: next, withOpen: [] };
};

const hasRowsNow = ({ walk }: WalkView, items: readonly StopFiles[]): boolean =>
  hasRowsOf({ walk, ws: modeOf(useUi.getState()) }, items);

export const deedOf = (view: WalkView, stop: WalkStop, paths: readonly string[]): Deed => {
  const files = stop.files.filter(({ path }) => paths.includes(path));
  if (view.progressOf(files).isDone) return { does: "unmark" };
  const [path] = paths;
  if (stop.kind === "outstanding" && path !== undefined) return deedOfOpen(view, path);
  const withOpen = alsoOpenIn(view, stop, paths);
  const isRead = withOpen.every(
    (one) =>
      openEntries(view.session, one, view.scope).length > 0 &&
      openGroups(view, one).every((group) => excerptsNow(view, group).length > 0),
  );
  if (!isRead) return { does: "wait" };
  const cut = cutIn(
    view,
    withOpen.flatMap((one) => openGroups(view, one)),
  );
  if (cut.length > 0) return showFirst(cut);
  return hasRowsNow(view, [{ stop, paths }])
    ? { does: "mark", open: null, withOpen }
    : { does: "wait" };
};

const NO_GROUPS: readonly SinceGroup[] = [];

/** Draws again as what `deedOf` goes by comes: the rows, what is open, and how much of it is shown. */
const useDeedInputs = (
  view: WalkView | null,
  stop: WalkStop | null,
  paths: readonly string[],
): void => {
  const isActive = view !== null && stop !== null;
  const open = !isActive ? [] : stop.kind === "outstanding" ? paths : alsoOpenIn(view, stop, paths);
  useSnippetsRead(
    view === null || open.length === 0 ? NO_GROUPS : open.flatMap((path) => openGroups(view, path)),
  );
  useUi((state) => (view === null ? null : walkStateIn(state, view.scope, view.walk.id)?.whole));
  useSyncExternalStore(
    subscribeReviewModels,
    () => !isActive || hasRowsNow(view, [{ stop, paths }]),
  );
};

/** `deedOf` for the page. */
export const useDeed = (view: WalkView, stop: WalkStop, paths: readonly string[]): Deed => {
  useDeedInputs(view, stop, paths);
  return deedOf(view, stop, paths);
};

/** Why a tick is off, for one whose press would first have to show something. */
export const whyOff = (deed: Deed): string | undefined =>
  deed.does === "show"
    ? `${moreLines(deed.lines)} of this ${deed.lines === 1 ? "is" : "are"} not shown yet. Show ${deed.lines === 1 ? "it" : "them"} first`
    : undefined;

const moreLines = (lines: number): string => `${String(lines)} more line${lines === 1 ? "" : "s"}`;

/** Shows the excerpts `keys` with all of their lines. */
export const showWhole = (view: WalkView, keys: readonly string[]): void => {
  const { whole } = walkSpotNow(view).state;
  patch(view, { whole: [...new Set([...whole, ...keys])] });
};

/** Whether nothing here can mark `step` as things are. */
const isUnmarkable = (view: WalkView, { stop, path }: WalkStep): boolean =>
  stop.kind === "outstanding" && path !== null && openNextAt(view, path).kind === "none";

/**
 * Whether the path is through with `step`: it is reviewed, or the reader went on from it and nothing
 * there can be marked. What is left of these the end names.
 */
const isOver = (view: WalkView, { passed }: Pick<WalkState, "passed">, step: WalkStep): boolean =>
  view.isDone(step) || (passed.includes(step.id) && isUnmarkable(view, step));

/** The steps that are not reviewed. With none, and only then, everything shown is. */
export const stepsLeft = (view: WalkView): WalkStep[] =>
  view.steps.filter((step) => !view.isDone(step));

/* ------------------------------------------------------------ the words of the bar */

/** What the main button says, does and leads to. */
export interface StepGuide extends WalkGuide {
  /** False while something that it marks is not on the page. */
  readonly canMark: boolean;
}

/** What the main button does with `step`; null for nothing but to go on. */
const wordsOf = (view: WalkView, step: WalkStep, deed: Deed, mark: string): string | null => {
  if (deed.does === "none") return null;
  if (deed.does === "show") return `Show ${moreLines(deed.lines)}`;
  const { stop, path } = step;
  const paths = pathsOf(step);
  if (stop.kind !== "outstanding" || path === null) {
    const open = alsoOpenIn(view, stop, paths).length;
    if (open === 0) return mark;
    return `${mark}, with what is still open in ${paths.length === 1 ? "it" : `${String(open)} of them`}`;
  }
  const next = deed.does === "mark" ? deed.open : null;
  if (next?.kind === "one" && next.count > 1) {
    return `Mark the first of ${String(next.count)} in ${nameIn(view.walk, path)} reviewed`;
  }
  return next?.kind === "check" && next.withFile
    ? `${mark}, with its change in this pull request`
    : mark;
};

export const guideAt = (view: WalkView, { state, step }: WalkSpot): StepGuide | null => {
  if (step === null) return null;
  const isDone = (one: WalkStep): boolean =>
    one.id === step.id ? view.isDone(one) : isOver(view, state, one);
  const guide = guideOf(view.walk, view.steps, step, isDone, new Set(state.skipped));
  if (guide.mark === null) return { ...guide, canMark: true };
  const deed = deedOf(view, step.stop, pathsOf(step));
  return {
    ...guide,
    mark: wordsOf(view, step, deed, guide.mark),
    canMark: deed.does !== "wait",
  };
};

/** `guideAt` for the page, drawn again as the rows and what is open come. */
export const useGuide = (view: WalkView, spot: WalkSpot): StepGuide | null => {
  const { step } = spot;
  useDeedInputs(view, step?.stop ?? null, step === null ? [] : pathsOf(step));
  return guideAt(view, spot);
};

/**
 * What a control says it does, as it was drawn: a press that comes once it would do something else
 * is not for that.
 */
export interface Said {
  readonly walk: Walkthrough;
  readonly ws: WhitespaceMode;
  readonly what: string;
}

export const isSaid = (one: Said, other: Said): boolean =>
  one.walk === other.walk && one.ws === other.ws && one.what === other.what;

/** `paths`: the files it can check, for a check closes all that is open in them, whatever it says. */
const saidNow = (view: WalkView, paths: readonly string[], what: unknown): Said => ({
  walk: view.walk,
  ws: modeOf(useUi.getState()),
  what: JSON.stringify([what, closingOf(view.session, view.scope, paths)]),
});

/** The files that the main button and `r` mark at `spot`. */
const markedAt = (view: WalkView, spot: WalkSpot): string[] => {
  if (spot.step !== null) return pathsOf(spot.step);
  const file = spot.isOnStop ? null : markableFile(view);
  return file === null ? [] : [file];
};

/** What the main button does at `spot`: with which step and files, and in which words. */
export const saidAt = (view: WalkView, spot: WalkSpot): Said => {
  const { step } = spot;
  const paths = markedAt(view, spot);
  return saidNow(view, paths, [
    step?.id,
    paths,
    guideAt(view, spot)?.mark,
    step === null ? null : deedOf(view, step.stop, pathsOf(step)),
  ]);
};

/** What the tick of the file at `path` does on the page of `stop`. */
export const saidOfFile = (view: WalkView, stop: WalkStop, path: string): Said =>
  saidNow(view, [path], [stop.id, path, deedOf(view, stop, [path])]);

/** What a tick of `items` is of, and whether it marks them or takes that back. */
export const saidOfItems = (view: WalkView, items: readonly StopFiles[]): Said =>
  saidNow(view, pathsIn(items), [
    items.map(({ stop, paths }) => [stop.id, paths]),
    isAllDone(view, items),
  ]);

const pathsIn = (items: readonly StopFiles[]): string[] => [
  ...new Set(items.flatMap(({ paths }) => paths)),
];

const isAllDone = (view: WalkView, items: readonly StopFiles[]): boolean =>
  view.progressOf(
    items.flatMap(({ stop, paths }) => stop.files.filter(({ path }) => paths.includes(path))),
  ).isDone;

/** The excerpt `key` of `group` as it is now: what is open can have become less since it was drawn. */
const openExcerpt = (
  view: WalkView,
  { since, viewPath }: SinceGroup,
  key: string,
): { group: SinceGroup; excerpt: Excerpt } | null => {
  const group = view.session.summary.changedSinceReview
    .flatMap(({ groups }) => groups)
    .find((one) => one.since === since && one.viewPath === viewPath);
  const excerpt = group && excerptsNow(view, group).find((one) => one.key === key);
  return group === undefined || excerpt === undefined ? null : { group, excerpt };
};

/** What the button of an excerpt marks: its lines of the group, once all of them are shown. */
export const saidOfExcerpt = (view: WalkView, group: SinceGroup, key: string): Said => {
  const now = openExcerpt(view, group, key);
  return saidNow(view, [], [key, now?.group.viewRows, now?.excerpt.isCut]);
};

export const markExcerpt = (group: SinceGroup, key: string, said: Said): void => {
  const view = walkViewNow();
  const now = view === null ? null : openExcerpt(view, group, key);
  if (view === null || now === null || now.excerpt.isCut) return;
  if (isSaid(said, saidOfExcerpt(view, group, key))) {
    void markOpenLines(now.group, now.excerpt.hunk);
  }
};

/* ------------------------------------------------------------ going along the path */

/** The files of the stop `step` is in that are on its page, or would be. */
const onPageOf = (walk: Walkthrough, { stop }: WalkStep): string[] => {
  const ui = useUi.getState();
  return pathsOnPage(stop, ui.filter, isStopOpened(ui, { walk, stop }));
};

/** The first file of `step` on its page, which is what the panel says is open. */
const pathOf = (walk: Walkthrough, step: WalkStep): string | null =>
  step.path ?? onPageOf(walk, step)[0] ?? step.stop.files[0]?.path ?? null;

/** As `pathOf`, but the nearest file with something to review for one who comes from that side. */
const pathFrom = (view: WalkView, step: WalkStep, direction: 1 | -1): string | null => {
  const onPage = new Set(step.path === null ? onPageOf(view.walk, step) : []);
  const left = [...onPage].filter(
    (path) => !view.progressOf(step.stop.files.filter((file) => file.path === path)).isDone,
  );
  return left.at(direction === 1 ? 0 : -1) ?? pathOf(view.walk, step);
};

/**
 * Shows the start of `step`: its first unreviewed change, so that nothing its button marks was
 * scrolled past.
 */
const showStep = (view: WalkView, step: WalkStep, isOnPath: boolean): void => {
  const path = pathOf(view.walk, step);
  if (path === null) return;
  const { left, changed } = view.progressOf(filesOfStep(step));
  const isBegun = left > 0 && left < changed && step.path !== null;
  const to = (first: { side: Side; line: number } | null): JumpDestination => ({
    kind: "diff",
    path,
    stop: refOf(view.walk, step.stop),
    loadGated: false,
    target:
      first !== null
        ? { kind: "line", ...first }
        : { kind: onPageOf(view.walk, step).length === 0 ? "page" : "file-start" },
  });
  void jump(() => (isBegun ? firstUnreviewed(view.walk, step.stop, path).then(to) : to(null)), {
    isOnPath,
  });
};

/** Goes to a step by the path: what was kept of another place is done with. */
export const goToStep = (id: string): void => {
  const view = walkViewNow();
  const step = view?.steps.find((one) => one.id === id);
  if (!view || step === undefined) return;
  patch(view, { mode: "walk", path: id, place: null, isAtEnd: false, light: null });
  showStep(view, step, true);
};

/** The first step of `steps` to go to: one that is open, if there is any. */
const entryOf = (view: WalkView, steps: readonly WalkStep[]): WalkStep | null =>
  steps.find((step) => !view.isDone(step)) ?? steps[0] ?? null;

/** Goes to a stop or a file by the list: a jump, that keeps the place it left. */
export const openSteps = (isAskedFor: (step: WalkStep) => boolean): void => {
  const view = walkViewNow();
  const step = view === null ? null : entryOf(view, view.steps.filter(isAskedFor));
  if (view === null || step === null) return;
  const { state, step: here } = walkSpotNow(view);
  // Who opened the page at a stop leaves that one, also before they went anywhere.
  if (state.path === null && here === null) {
    goToStep(step.id);
    return;
  }
  patch(view, { mode: "walk", light: null });
  showStep(view, step, false);
};

/**
 * Goes to the step whose marks were just taken back; false when the walkthrough shows none that
 * has them. On the path it is a step back on it, like `Back`.
 */
export const goToUndone = (path: string, at: { side: Side; line: number } | null): boolean => {
  const view = walkViewNow();
  if (view === null) return false;
  const owner = at === null ? null : ownerOf(view.walk, path)(at.side, at.line);
  const having = view.steps.filter((step) => filesOfStep(step).some((file) => file.path === path));
  const here = walkSpotNow(view).step;
  // Without a line the file was marked with others: the reader stays with it, or is taken to where
  // there is something to mark again.
  const step =
    having.find(({ stop }) => stop.id === owner?.id) ??
    having.find(({ id }) => id === here?.id) ??
    having.find((one) => !view.isDone(one)) ??
    having[0];
  if (step === undefined) return false;
  if (walkSpotNow(view).state.place === null) goToStep(step.id);
  else openSteps(({ id }) => id === step.id);
  return true;
};

export const goToEnd = (view: WalkView): void => {
  patch(view, { mode: "walk", place: null, isAtEnd: true, light: null });
  const last = view.steps.at(-1);
  // The end is a page of the walkthrough, in place of a stop.
  if (last !== undefined && !isOnStop()) showStep(view, last, true);
};

/** `state` once the reader goes on from the step `at`: what nothing can mark there is passed. */
const passedIn = (view: WalkView, { passed }: WalkState, at: string | null): readonly string[] => {
  const step = view.steps.find(({ id }) => id === at);
  return step === undefined || passed.includes(step.id) || !isUnmarkable(view, step)
    ? passed
    : [...passed, step.id];
};

/** To where the path leads from `at` (`onwardFrom`). */
const goOnFrom = (view: WalkView, at: string | null, skipped: readonly string[]): void => {
  const { state } = walkSpotNow(view);
  const passed = passedIn(view, state, at);
  if (passed !== state.passed) patch(view, { passed });
  const next = onwardFrom(
    view.walk,
    view.steps,
    at,
    (step) => step.id === at || isOver(view, { passed }, step),
    new Set(skipped),
  );
  // The end is also where the next stop is waited for.
  if (typeof next === "object") goToStep(next.id);
  else goToEnd(view);
};

/**
 * What is open for a reader at the end: a stop written since they came there, one that opened again,
 * or, once all is written, one they skipped. Past what is new, only more of that.
 */
export const openAtEnd = (view: WalkView, spot: WalkSpot): WalkStep | null => {
  const { state } = spot;
  if (state.place !== null) {
    const next = nextNews(view, spot);
    return next === "wait" ? null : next;
  }
  const next = onwardFrom(
    view.walk,
    view.steps,
    state.path,
    (step) => isOver(view, state, step),
    new Set(state.skipped),
  );
  return typeof next === "object" ? next : null;
};

/** From the end, to what is open; past what is new, back to the kept place once all of it is told. */
export const goToOpenAtEnd = (view: WalkView): void => {
  const spot = walkSpotNow(view);
  const next = openAtEnd(view, spot);
  if (spot.state.place === null) {
    if (next !== null) goToStep(next.id);
  } else if (next !== null) openSteps(({ id }) => id === next.id);
  else if (view.walk.isWriting !== true) backToPlace();
};

export const skipStep = (): void => {
  const view = settledView();
  const spot = view === null ? null : walkSpotNow(view);
  if (view === null || spot?.step == null) return;
  const skipped = [...new Set([...spot.state.skipped, spot.step.id])];
  patch(view, { skipped });
  goOnFrom(view, spot.step.id, skipped);
};

/** `Back`: the step before this one on the path, reviewed or not. From the end, the last. */
export const goToPreviousStep = (): void => {
  const view = settledView();
  if (view === null) return;
  const { step, state, isAtEnd } = walkSpotNow(view);
  if (isAtEnd && state.place !== null) {
    patch(view, { isAtEnd: false });
    return;
  }
  const at = isAtEnd ? view.steps.length : view.steps.findIndex(({ id }) => id === step?.id);
  const before = view.steps[at - 1];
  if (before !== undefined) goToStep(before.id);
};

/** `j` and `k`: the next stop, or the one before, reviewed or not. */
export const goToStop = (delta: 1 | -1): void => {
  const view = settledView();
  if (view === null) return;
  const { step, state, isAtEnd } = walkSpotNow(view);
  const stops = [...new Set(view.steps.map(({ stop }) => stop.id))];
  const here = step ?? view.steps.find(({ id }) => id === state.path);
  const at = isAtEnd ? stops.length : here === undefined ? -1 : stops.indexOf(here.stop.id);
  const to = stops[at + delta];
  const target = entryOf(
    view,
    view.steps.filter(({ stop }) => stop.id === to),
  );
  if (target !== null) goToStep(target.id);
};

/** Where `n` or `p` goes on once the stop on screen has nothing further. */
export interface OpenBeyond {
  readonly stop: WalkStop;
  /** Of the file to go to, or the first one on the page of a group. */
  readonly path: string;
  /** Whether the way there passes the end of the walkthrough, or its start. */
  readonly isWrapped: boolean;
  /** Says that the reader is there, and that the path goes on from it. */
  readonly enter: () => void;
}

/**
 * The nearest step with something to review in another stop than `from`, on that side of it. Of what
 * is still open since the last review each file is a step by itself: it has no rows to go through.
 */
export const openBeyond = (from: WalkStop, direction: 1 | -1): OpenBeyond | null => {
  const view = walkViewNow();
  if (view === null) return null;
  const steps = direction === 1 ? view.steps : view.steps.toReversed();
  const here = from.kind === "outstanding" ? walkSpotNow(view).step?.id : undefined;
  const isHere = ({ stop, id }: WalkStep): boolean =>
    here === undefined ? stop.id === from.id : id === here;
  const last = steps.findLastIndex(isHere);
  const isOpen = (step: WalkStep): boolean => !isHere(step) && !view.isDone(step);
  const after = steps.slice(last + 1).find(isOpen);
  const step = after ?? steps.slice(0, last + 1).find(isOpen);
  const path = step === undefined ? null : pathFrom(view, step, direction);
  if (step === undefined || path === null) return null;
  return {
    stop: step.stop,
    path,
    isWrapped: after === undefined,
    enter: () => {
      patch(view, { mode: "walk", path: step.id, place: null, isAtEnd: false, light: null });
      setActivePanelLocation(path, "", refOf(view.walk, step.stop));
    },
  };
};

/**
 * Where `n` and `p` go when no other place has something to review and no line shows it: the first
 * file on the page of the stop they are in, null for a page without one. `isClosed`: some of what
 * is left there is in files of a group that are not on its page. Null when nothing is left.
 */
export const openHere = (): { path: string | null; isClosed: boolean } | null => {
  const view = walkViewNow();
  const here = view === null ? null : walkSpotNow(view).step;
  if (view === null || here === null || view.isDone(here)) return null;
  const onPage = onPageOf(view.walk, here);
  const isClosed = filesOfStep(here).some(
    (file) => !onPage.includes(file.path) && !view.progressOf([file]).isDone,
  );
  return { path: here.path ?? onPage[0] ?? null, isClosed };
};

/* ------------------------------------------------------------ marking */

const count = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** The same stops with all of their files that `steps` have, a stop once. */
export const itemsOf = (steps: readonly WalkStep[]): StopFiles[] =>
  [...Map.groupBy(steps, ({ stop }) => stop.id).values()].map((its) => ({
    stop: its[0]!.stop,
    paths: its.flatMap(pathsOf),
  }));

/** What a mark of `items` is called: the file, or how many. */
export const nameOf = (walk: Walkthrough, items: readonly StopFiles[]): string => {
  const paths = pathsIn(items);
  const [only] = paths;
  return paths.length === 1 && only !== undefined
    ? nameIn(walk, only)
    : count(paths.length, "file");
};

/**
 * Marks or unmarks `items`, in one write that one undo takes back. False, and nothing is changed,
 * when they are not what there is now.
 */
export const setItemsReviewed = (
  { walk }: Pick<WalkView, "walk">,
  items: readonly StopFiles[],
  reviewed: boolean,
  { withOpen, panelId }: { withOpen?: readonly string[]; panelId?: string | undefined } = {},
): boolean => {
  const view = walkViewNow();
  const isThere = ({ stop, paths }: StopFiles): boolean =>
    paths.every((path) =>
      view?.steps.some((one) => one.stop.id === stop.id && pathsOf(one).includes(path)),
    );
  if (view === null || view.walk !== walk || items.length === 0 || !items.every(isThere)) {
    return false;
  }
  const at = { walk, ws: modeOf(useUi.getState()) };
  const what = nameOf(walk, items);
  if (!setStopFilesReviewed(at, items, reviewed, { what, withOpen, panelId })) return false;
  if (!reviewed) return true;
  const { skipped } = walkSpotNow(view).state;
  const isMarked = (id: string): boolean => {
    const step = view.steps.find((one) => one.id === id);
    const paths = items.find(({ stop }) => stop.id === step?.stop.id)?.paths;
    return step !== undefined && pathsOf(step).every((path) => paths?.includes(path));
  };
  if (skipped.some(isMarked)) patch(view, { skipped: skipped.filter((id) => !isMarked(id)) });
  return true;
};

/**
 * The tick of `items`, which does what it said when it was drawn, or nothing. What the reader is to
 * be told before that goes to `ask`.
 */
export const tickItems = (
  items: readonly StopFiles[],
  said: Said,
  ask: (said: Said) => void,
): void => {
  const view = walkViewNow();
  if (view === null || !isSaid(said, saidOfItems(view, items))) return;
  const isMark = !isAllDone(view, items);
  const plan = planFor(view, items);
  if (isMark && isToBeTold(plan)) ask(saidOfPlan(view, plan));
  else setItemsReviewed(view, items, isMark);
};

/** What a tick away from the page would mark, and what of it the reader has to be told first. */
export interface MarkPlan {
  readonly items: readonly StopFiles[];
  /** The same edit in many places, with its names not on the screen. */
  readonly unseen: readonly WalkStop[];
  /** Files on the page whose check also closes what is open in them. */
  readonly withOpen: readonly string[];
  /** Those of which not both can be seen: they are left as they are. */
  readonly leftOut: readonly StopFiles[];
}

export const planFor = (view: WalkView, wanted: readonly StopFiles[]): MarkPlan => {
  const onScreen = stopOnScreen(view);
  const withOpen: string[] = [];
  const leftOut: StopFiles[] = [];
  const items = wanted.flatMap(({ stop, paths }) => {
    const both = alsoOpenIn(view, stop, paths);
    const isSeen = (path: string): boolean =>
      stop.id === onScreen && deedNow(view, stop, [path]).does === "mark";
    const out = both.filter((path) => !isSeen(path));
    withOpen.push(...both.filter(isSeen));
    if (out.length > 0) leftOut.push({ stop, paths: out });
    const left = paths.filter((path) => !out.includes(path));
    return left.length > 0 ? [{ stop, paths: left }] : [];
  });
  const unseen = items.flatMap(({ stop, paths }) => {
    if (stop.kind !== "same" || stop.id === onScreen) return [];
    const files = stop.files.filter(({ path }) => paths.includes(path));
    return view.progressOf(files).isDone ? [] : [withOnly(stop, files)];
  });
  return { items, unseen, withOpen, leftOut };
};

/** Whether the reader is told something before `plan` is done. */
export const isToBeTold = ({ unseen, withOpen, leftOut }: MarkPlan): boolean =>
  unseen.length + withOpen.length + leftOut.length > 0;

/** `plan` as it is told: with other files, names or things open it is another one. */
export const saidOfPlan = (view: WalkView, { items, ...told }: MarkPlan): Said =>
  saidNow(view, pathsIn(items), [items.map(({ stop, paths }) => [stop.id, paths]), told]);

/** Marks `items` once the reader was told what `said` says; not when it would be something else now. */
export const markAsTold = (items: readonly StopFiles[], said: Said): void => {
  const view = walkViewNow();
  if (view === null) return;
  const plan = planFor(view, items);
  if (!isSaid(said, saidOfPlan(view, plan))) return;
  setItemsReviewed(view, plan.items, true, { withOpen: plan.withOpen });
};

const isNews = ({ stop }: WalkStep): boolean => stop.isNew === true;

/**
 * Where what a push brought goes on for a reader who jumped to it: the next open step of that, or
 * the wait for it while more is told. They asked to be walked through it, so it comes before the way
 * back; null when that is next.
 */
export const nextNews = (
  view: WalkView,
  { state, step, isOffPath, isAtEnd }: WalkSpot,
): WalkStep | "wait" | null => {
  if (!isAtEnd && (!isOffPath || step === null || !isNews(step))) return null;
  const isOpen = (one: WalkStep): boolean =>
    (isAtEnd || one.id !== step?.id) &&
    !isOver(view, state, one) &&
    !state.skipped.includes(one.id);
  const next = nextStep(
    view.steps.filter(isNews),
    step?.id ?? null,
    (one) => !isOpen(one),
    new Set(),
  );
  return next ?? (view.walk.isWriting === true ? "wait" : null);
};

type AtNews = "at" | "offered" | null;

const newsIn = (view: WalkView, ui: UiState): AtNews => {
  const spot = spotIn(view, walkStateIn(ui, view.scope, view.walk.id), ui);
  const at = activePanelStopRef(ui.panels);
  if (spot.isAtEnd) {
    if (spot.state.place !== null) return "at";
    const next = openAtEnd(view, spot);
    return next !== null && isNews(next) ? "offered" : null;
  }
  if (spot.step !== null) return isNews(spot.step) ? "at" : null;
  if (at === undefined || stopAt(view.walk, at) !== null) return null;
  return ["told", "hidden"].includes(insteadOf(view).kind) ? "offered" : null;
};

/** Whether the reader is at what a push brought, or on a page that offers to go there. */
export const useIsAtNews = (view: WalkView | null): AtNews =>
  useUi((ui) => view && newsIn(view, ui));

/** To what a push brought, for one who asks for it: a jump, that keeps the place it left. */
export const openNews = (): void => {
  const view = walkViewNow();
  if (view === null) return;
  if (isAtGoneStop(view)) goInstead();
  else openSteps(isNews);
};

/** Through what is new, then back to the kept place, or along the path when there is none. */
const goOn = (view: WalkView, spot: WalkSpot): void => {
  const { state, step, isOffPath } = spot;
  if (isOffPath) {
    patch(view, { passed: passedIn(view, state, step?.id ?? null) });
    const next = nextNews(view, spot);
    if (next === null) backToPlace();
    else if (next !== "wait") openSteps(({ id }) => id === next.id);
    else patch(view, { isAtEnd: true, light: null });
  } else goOnFrom(view, step?.id ?? state.path, state.skipped);
};

/**
 * Does with `step` what the button says, and once all of it is marked, goes where that leads. What
 * is refused, or only shown, goes nowhere.
 */
const markAndGoOn = async (
  view: WalkView,
  spot: WalkSpot,
  step: WalkStep,
  panelId?: string,
): Promise<void> => {
  const deed = deedNow(view, step.stop, pathsOf(step));
  if (deed.does === "wait") sayNotOnPage();
  if (deed.does === "show") showWhole(view, deed.keys);
  if (deed.does === "none" || deed.does === "unmark") goOn(view, spot);
  if (deed.does !== "mark") return;
  const { open, withOpen } = deed;
  if (open === null || step.path === null) {
    if (setItemsReviewed(view, itemsOf([step]), true, { withOpen, panelId })) goOn(view, spot);
    return;
  }
  // What is open is closed one thing at a time, and only the server says when none is left.
  await markOpen(step.path, open);
  const now = walkViewNow();
  const after = now === null ? null : walkSpotNow(now);
  if (now !== null && after?.step?.id === step.id && now.isDone(after.step)) goOn(now, after);
};

const markAt = (view: WalkView, spot: WalkSpot): void => {
  if (spot.isAtEnd) {
    goToOpenAtEnd(view);
    return;
  }
  const { step } = spot;
  if (step !== null) {
    void markAndGoOn(view, spot, step);
    return;
  }
  if (isAtGoneStop(view)) {
    goInstead();
    return;
  }
  if (!spot.isOnStop) {
    const [path] = markedAt(view, spot);
    if (path !== undefined) void setReviewed(path, true, { isAsSeen: true }).catch(() => {});
  }
  goOn(view, spot);
};

/**
 * `r`: marks the step the reader is at, or the file off the path, and goes on. A step that is
 * reviewed already is only left. Where the reader's file had left the stop, this press only brings
 * them to the one that is there now: they were not told of that one yet.
 */
export const markStep = (): void => {
  if (settleFile()) return;
  const view = walkViewNow();
  if (view === null) return;
  const spot = walkSpotNow(view);
  if (isClosingDrawn(view, markedAt(view, spot))) markAt(view, spot);
};

/**
 * `markStep` for a press of the main button, which marks what it said when it was drawn. When that
 * is not what is there now, nothing is done: the button is drawn again and says what is.
 */
export const markSaid = (said: Said): void => {
  const view = settledView();
  if (view === null) return;
  const spot = walkSpotNow(view);
  if (isSaid(said, saidAt(view, spot))) markAt(view, spot);
};

/** The file open off the path, while there is something of it to mark. */
export const markableFile = ({ scope }: WalkView): string | null => {
  const { pr, path, panels } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  const isDiff = panels.panels.find(({ id }) => id === panels.active)?.kind !== "blob";
  const file =
    session === undefined || path === null || !isDiff ? null : fileInScope(session, scope, path);
  return file !== null && !file.reviewed && countsForReview(file) ? file.path : null;
};

/**
 * The tick of a file on the page `at`, that of the active panel unless one is named. A mark goes on
 * like `r`, taking it back stays, and in a group it is of this file alone. Nothing is done once `at`
 * is not what is shown any more, or the tick is not of what it was when it was drawn (`said`).
 */
export const tickFile = (
  { walk, stop, ws }: ShownStop,
  path: string,
  reviewed: boolean,
  { said, panelId }: { said: Said; panelId?: string | undefined },
): void => {
  const view = walkViewNow();
  if (view === null || !isStopStillShown({ walk, ws })) return;
  if (!isSaid(said, saidOfFile(view, stop, path))) return;
  const step = view.steps.find((one) => one.stop.id === stop.id && pathsOf(one).includes(path));
  const deed = deedNow(view, stop, [path]);
  if (deed.does === "wait") sayNotOnPage();
  // The tick can be turned round under the hand: it is for what it said, not for the other.
  if (step === undefined || deed.does !== (reviewed ? "mark" : "unmark")) return;
  if (deed.does !== "mark" || step.path === null) {
    const withOpen = deed.does === "mark" ? deed.withOpen : [];
    setItemsReviewed(view, [{ stop: step.stop, paths: [path] }], reviewed, { withOpen, panelId });
    return;
  }
  void markAndGoOn(view, { ...walkSpotNow(view), step }, step, panelId);
};

/* ------------------------------------------------------------ leaving the path */

/** Runs a change of what the panel shows that is no `jump`, with the place kept as one keeps it. */
export const leavePathFor = (leave: () => void): void => {
  const left = leavingFrom(walkNow() === null ? null : capturePlace());
  leave();
  noteJump(left, true);
};

/**
 * The walkthrough whose place is kept, of the scope on screen first: a jump can change the scope.
 * There, a place in another walkthrough than `id` is none.
 */
const keptIn = (ui: UiState, id: string | null | undefined): string | null => {
  const { walks, scope } = ui;
  const isKept = (key: string): boolean => {
    const state = key === scope ? stateOnScreen(ui, id) : walks[key];
    return state?.mode === "walk" && state.place !== null;
  };
  return isKept(scope) ? scope : (Object.keys(walks).find(isKept) ?? null);
};

/** Whether Escape has a place to go back to. */
export const hasKeptPlace = (): boolean => keptIn(useUi.getState(), idNow()) !== null;

export const useKeptScope = (): string | null => {
  const { id } = useShownWalk();
  return useUi((state) => keptIn(state, id));
};

/** Whether `at` is in the walkthrough over `scope` still, for all we know, which is the one named `id`. */
const isStillThere = (scope: string, id: string, at: Place): boolean => {
  const now = idNow(scope);
  const isSame = now === undefined || now === id;
  return isSame && (at.kind === "blob" || at.stop === undefined || stopNow(at) !== undefined);
};

/**
 * Back to the `place` kept in the walkthrough `id` over `scope`, which is kept until that is done.
 * Without its stop, it is that line in its file.
 */
const returnToKept = async (
  scope: string,
  id: string,
  place: NonNullable<WalkState["place"]>,
): Promise<void> => {
  const { pr } = useUi.getState();
  // By the end the reader can be in another pull request, whose walkthrough this is not of.
  const keep = (change: Partial<Omit<WalkState, "id">>): void => {
    if (isActivePr(pr)) patchWalk(scope, id, change);
  };
  const isThere = isStillThere(scope, id, place.at);
  const outcome = await returnTo(place.at, () =>
    keep({ mode: "walk", place: null, isAtEnd: false, light: null }),
  );
  if (outcome === "ok" && !isThere) {
    toast("The stop you left is not in the walkthrough any more. This is its file");
  }
  if (outcome === "gone") keep({ place: null });
  if (outcome === "failed" && keptIn(useUi.getState(), idNow()) === null) keep({ place });
  if (outcome === "hidden") {
    const { scope: onScreen } = useUi.getState();
    const isKept = (): boolean => {
      const state = useUi.getState();
      return (
        isActivePr(pr) &&
        state.scope === onScreen &&
        keptIn(state, idNow()) === scope &&
        state.walks[scope]?.id === id &&
        state.walks[scope].place === place &&
        isStillThere(scope, id, place.at) === isThere
      );
    };
    offerWhile(isKept, `${baseName(place.at.path)} is hidden by your filter`, {
      label: "Show it",
      run: () => {
        useUi.setState({ filter: EMPTY_FILE_FILTER });
        void returnToKept(scope, id, place);
      },
    });
  }
};

const isActivePr = (pr: UiState["pr"]): boolean => useUi.getState().pr?.locator === pr?.locator;

/** Offers `action` for as long as `isStill`, and does nothing once it is not. */
const offerWhile = (isStill: () => boolean, message: string, action: ToastAction): void => {
  if (!isStill()) return;
  let isWithdrawn = false;
  const offered: ToastAction = {
    ...action,
    run: () => {
      if (!isWithdrawn && isStill()) action.run();
    },
  };
  toast(message, offered);
  const watch = (): void => {
    const isOffered = useUi.getState().toast?.action === offered;
    if (isOffered && isStill()) return;
    for (const stop of stops) stop();
    if (!isOffered) return;
    isWithdrawn = true;
    dismissToast();
  };
  // Another walkthrough can be written while the reader stays where they are.
  const stops = [
    useUi.subscribe(watch),
    queryClient.getQueryCache().subscribe(({ type }) => {
      if (type === "updated") watch();
    }),
  ];
};

/**
 * Back to the line and the offset the reader left the path at. Without a place, as when they went
 * to another panel, back to the step where the path stands.
 */
export const backToPlace = (): void => {
  const state = useUi.getState();
  const scope = keptIn(state, idNow());
  const kept = scope === null ? null : state.walks[scope];
  if (scope !== null && kept?.place) {
    void returnToKept(scope, kept.id, kept.place);
    return;
  }
  const view = walkViewNow();
  if (view === null) return;
  const { state: spot } = walkSpotNow(view);
  const step = view.steps.find(({ id }) => id === spot.path);
  const panel = state.panels.panels.find(
    ({ stop }) => stop !== undefined && stop.id === step?.stop.id,
  );
  if (panel !== undefined && panel.id !== state.panels.active) {
    patch(view, { mode: "walk" });
    setActivePanel(panel.id);
  } else if (step !== undefined) goToStep(step.id);
  else goOnFrom(view, null, spot.skipped);
};

/** From a stop that has nothing on its page: to the next open step, or the end. */
export const goToNextOpen = (): void => {
  const view = walkViewNow();
  if (view === null) return;
  const { state } = walkSpotNow(view);
  goOnFrom(view, state.path, state.skipped);
};

/**
 * What the page offers a reader who was at the stop of what a push brought, once that is being told.
 * It goes by the conversation that the walkthrough is in now, and says nothing of where lines went.
 */
export type Instead =
  /** That wrote stops: `step` is the first open one of these, or the first. */
  | { kind: "told"; step: WalkStep }
  /** It did, and the filter shows none of them. */
  | { kind: "hidden" }
  /** It has none yet. */
  | { kind: "coming" }
  /** It ended without one. */
  | { kind: "none" };

export const insteadOf = (view: WalkView): Instead => {
  const { walk, steps } = view;
  const step = entryOf(view, steps.filter(isNews));
  if (step !== null) return { kind: "told", step };
  if (stopsOf(walk).some(({ isNew }) => isNew)) return { kind: "hidden" };
  return { kind: walk.isWriting === true ? "coming" : "none" };
};

/** Where the path leads a reader whose stop is there no more; null when no step is shown at all. */
const pathBack = (view: WalkView, state: WalkState): WalkStep | null => {
  const open = onwardFrom(
    view.walk,
    view.steps,
    null,
    (step) => isOver(view, state, step),
    new Set(state.skipped),
  );
  return (
    view.steps.find(({ id }) => id === state.path) ??
    (typeof open === "object" ? open : view.steps.at(-1)) ??
    null
  );
};

/** Whether there is somewhere to go back to from a stop that is there no more. */
export const useHasPathBack = (view: WalkView): boolean =>
  pathBack(view, useWalkSpot(view).state) !== null;

/** From a stop that is there no more: to where the path stands, or the next open step. */
export const backToPath = (): void => {
  const view = walkViewNow();
  const step = view === null ? null : pathBack(view, walkSpotNow(view).state);
  if (step !== null) goToStep(step.id);
};

/** Whether the active panel is on a stop that the walkthrough does not have. */
const isAtGoneStop = ({ walk }: WalkView): boolean => {
  const at = stopOfPanel();
  return at !== undefined && stopAt(walk, at) === null;
};

/** Does what the page in place of a stop that is there no more offers first; nothing while it waits. */
export const goInstead = (): void => {
  const view = walkViewNow();
  if (view === null || !isAtGoneStop(view)) return;
  const instead = insteadOf(view);
  const hasPlace = walkSpotNow(view).state.place !== null;
  if (instead.kind === "hidden") showAllFiles();
  else if (instead.kind === "none") {
    if (hasPlace) backToPlace();
    else backToPath();
  } else if (instead.kind === "told") {
    const { id } = instead.step;
    if (hasPlace) openSteps((one) => one.id === id);
    else goToStep(id);
  }
};

/** `Files | Walkthrough`: both keep the line the reader is at. */
export const setSidebarMode = (mode: WalkState["mode"]): void => {
  const view = walkViewNow();
  if (view === null) return;
  const { state } = walkSpotNow(view);
  if (mode === "walk") {
    patch(view, { mode: "walk" });
    if (state.path === null) goOnFrom(view, null, state.skipped);
    else backToPlace();
    return;
  }
  const at = capturePlace();
  const left = leavingFrom(at);
  patch(view, {
    mode: "files",
    isAtEnd: false,
    light: null,
    ...(left === null || state.place !== null ? {} : { place: { step: left.step, at: left.at } }),
  });
  if (!isOnStop()) return;
  // Every file of the pull request, at the line the stop was at: or at another file, when that one
  // is gone, or hidden.
  const isListed =
    at !== null &&
    at.kind !== "blob" &&
    fileInScope(view.session, view.scope, at.path) !== null &&
    compilePathFilter(useUi.getState().filter).test(at.path);
  if (isListed) {
    const { stop: _, ...place } = at.kind === "page" ? { ...at, kind: "file-start" as const } : at;
    void returnTo({ ...place, dir: "" });
  } else openFolderView("");
};

/* ------------------------------------------------------------ what the page shows */

/** Before a jump to the file at `path` in `stop`: one that a group leaves off its page comes on it. */
export const bringOnPage = (stop: string, path: string): void => {
  const view = walkViewNow();
  const step = view?.steps.find((one) => one.path === null && one.stop.id === stop);
  if (!view || step === undefined || onPageOf(view.walk, step).includes(path)) return;
  setGroupOpened(stop, true);
};

/** Shows all of a group, or takes it back to what stands for it. */
export const setGroupOpened = (stop: string, isOpened: boolean): void => {
  const view = walkViewNow();
  if (view === null) return;
  const others = walkSpotNow(view).state.opened.filter((id) => id !== stop);
  patch(view, { opened: isOpened ? [...others, stop] : others });
};

/** Clears the filter; past the end, that has more to go through. */
export const showAllFiles = (): void => {
  useUi.setState({ filter: EMPTY_FILE_FILTER });
  const view = walkViewNow();
  if (view === null) return;
  const { state } = walkSpotNow(view);
  if (state.isAtEnd) goOnFrom(view, state.path, state.skipped);
};

/** Where `at` leads for who is in `stop`, by what is on screen now. */
const wayIn = ({ walk, scope, session }: WalkView, at: WalkPlace, stop: string): Way => {
  const ui = useUi.getState();
  const isShown = compilePathFilter(ui.filter).test;
  return wayTo({ walk, scope, session, ws: modeOf(ui), isShown }, at, stop);
};

const lightIn = (
  view: WalkView,
  { stop, path }: Extract<Way, { kind: "stop" }>,
  at: WalkPlace,
  from?: WalkLight["from"],
): void => {
  const { walk } = view;
  const line = { side: sideOf(at), line: at.from };
  bringOnPage(stop.id, path);
  patch(view, { light: { revs: walk.revs, stop: stop.id, file: path, at, from } });
  void jump(async () => ({
    kind: "diff",
    path,
    stop: refOf(walk, stop),
    widenContext: !(await isLineDrawn(walk, stop, path, line)),
    target: { kind: "line", ...line },
  }));
};

/**
 * Goes to the lines `at`, in the walkthrough that names them: to the stop that has them, which is
 * `stop` if it has any, and lights them there. Without a row for them in any, to the file as it is
 * at that version. Nothing is done once other versions are on screen: the numbers are not theirs.
 */
export const showLines = (
  { revs }: Pick<Walkthrough, "revs">,
  stop: string,
  at: WalkPlace,
  from?: WalkLight["from"],
): void => {
  const view = walkViewNow();
  if (view === null || !isOfRevs(view, revs)) return;
  const way = wayIn(view, at, stop);
  if (way.kind === "stop") {
    lightIn(view, way, at, from);
  } else if (way.kind === "hidden") {
    void jump(() => ({
      kind: "diff",
      path: way.path,
      folderMode: "single-file",
      widenContext: true,
      target: { kind: "line", side: sideOf(at), line: at.from },
    }));
  } else {
    viewFileAtCommit(at.path, at.side === "before" ? revs.left : revs.right, at.from);
  }
};

/** `showLines` for words beside a file: lines around its changes are read there, with it. */
export const showNamed = (walk: Pick<Walkthrough, "revs">, stop: string, at: WalkPlace): void => {
  const view = walkViewNow();
  if (view === null || !isOfRevs(view, walk.revs)) return;
  const way = wayIn(view, at, stop);
  if (way.kind === "none" && way.near !== null) lightIn(view, way.near, at);
  else showLines(walk, stop, at);
};

/** The reader scrolled into the next file of the stop: the path goes with them. */
export const noteScrolledTo = (panelId: string, path: string): void => {
  const view = walkViewNow();
  if (view === null || useUi.getState().panels.active !== panelId) return;
  const { state, step } = walkSpotNow(view);
  if (step === null || step.path !== path || state.place !== null || view.isDone(step)) return;
  if (state.path !== step.id) patch(view, { path: step.id });
};

/** Which of the pictures of a part is shown; one the reader opened stays open, however tall. */
export const choosePicture = (view: WalkView, picture: string, isOpened: boolean): void => {
  const { tall } = walkSpotNow(view).state;
  patch(view, {
    picture,
    ...(isOpened && !tall.includes(picture) ? { tall: [...tall, picture] } : {}),
  });
};
