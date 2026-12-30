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
} from "@purr/api-types";
import { useMemo } from "react";

import {
  markStillOpen,
  openFolderView,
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
  fileInScopeBefore,
  type ActiveFileFilter,
} from "./lib/files.ts";
import { activePanelStop, type PanelLayout } from "./lib/panels.ts";
import { countsForReview } from "./lib/reviewProgress.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import { isCheckOfOpen, isStillOpenIn, openEntries, openItems } from "./lib/stillOpen.ts";
import { filesOnPage } from "./lib/walkGroup.ts";
import {
  filesProgress,
  guideOf,
  nextStep,
  ownerOf,
  stepsOf,
  type WalkCoverage,
  type WalkGuide,
  type WalkStep,
} from "./lib/walkPath.ts";
import { freshWalk, type WalkState } from "./lib/walkState.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import { cachedSession, composedMarks, useConsumerSession, useMarks } from "./queries.ts";
import { useWalkthrough, walkOf } from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import {
  firstUnreviewed,
  isLineDrawn,
  jump,
  returnTo,
  type JumpDestination,
} from "./reviewNavigation.ts";
import { isOfSession, isOnStop, isStopOpened, walkNow } from "./shownStop.ts";
import { patchWalk, setActivePanel, setActivePanelLocation, useUi, type UiState } from "./store.ts";
import { capturePlace } from "./navRegistry.ts";
import { leavingFrom, noteJump, walkStateOf } from "./walkPlace.ts";

export interface WalkProgress {
  readonly changed: number;
  readonly left: number;
  readonly isDone: boolean;
}

/** A walkthrough with what is reviewed of it, as far as the filter shows it. */
export interface WalkView {
  readonly walk: Walkthrough;
  readonly scope: string;
  /** The path: what `r` goes along. */
  readonly steps: readonly WalkStep[];
  readonly progressOf: (files: readonly WalkFile[]) => WalkProgress;
  readonly isDone: (step: WalkStep) => boolean;
  /** Of the files the filter takes out: how many there are, and how many are not reviewed. */
  readonly hidden: { readonly files: number; readonly left: number };
}

const filesOfStep = ({ stop, path }: WalkStep): readonly WalkFile[] =>
  path === null ? stop.files : stop.files.filter((file) => file.path === path);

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
    isStillOpen: (path) => isStillOpenIn(session, path),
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
  for (const { files } of [...walk.parts.flatMap(({ stops }) => stops), ...walk.last]) {
    for (const file of files) {
      if (!compiled.test(file.path)) {
        hidden.set(file.path, [...(hidden.get(file.path) ?? []), file]);
      }
    }
  }
  return {
    walk,
    scope,
    steps,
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
  /** They went past the last step, and all of it is reviewed. */
  readonly isAtEnd: boolean;
  /** They jumped to another stop, or out of all of them. */
  readonly isOffPath: boolean;
}

const spotIn = (
  view: WalkView,
  known: WalkState | null,
  { panels, path }: { panels: PanelLayout; path: string | null },
): WalkSpot => {
  const state =
    known?.conversation === view.walk.conversation ? known : freshWalk(view.walk.conversation);
  const id = activePanelStop(panels);
  const step =
    (id === null
      ? undefined
      : view.steps.find((one) => one.stop.id === id && (one.path === null || one.path === path))) ??
    null;
  const from = view.steps.find((one) => one.id === state.place?.step);
  return {
    state,
    step,
    isOnStop: id !== null,
    isAtEnd: state.isAtEnd && id !== null && view.steps.every(view.isDone),
    isOffPath:
      id === null ||
      (state.place !== null &&
        (step === null || from === undefined || from.stop.id !== step.stop.id)),
  };
};

export const walkSpotNow = (view: WalkView): WalkSpot =>
  spotIn(view, walkStateOf(view.scope), useUi.getState());

/** Whether the sidebar is the walkthrough's: on a stop, or away from one. */
const isWalkMode = ({ panels, walks, scope }: UiState): boolean =>
  activePanelStop(panels) !== null || walks[scope]?.mode === "walk";

/** Whether `r` goes along the path: off it, there is one to come back to. */
export const isWalking = (): boolean =>
  isOnStop() || (isWalkMode(useUi.getState()) && walkNow() !== null);

export const useIsWalking = (): boolean => useUi(isWalkMode);

/**
 * The walkthrough of what is on screen, for the page. `isCurrent` is false while another version
 * or whitespace setting of it is read: it can be looked at, and nothing of it marked.
 */
export const useWalkView = (): { view: WalkView; isCurrent: boolean } | null => {
  const { data, isPlaceholderData } = useWalkthrough();
  const booted = useUi((state) => state.booted);
  const walk = booted ? walkOf(data) : null;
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
            isCurrent: !isPlaceholderData && isOfSession(walk, session, scope),
          },
    [walk, scope, session, marks, filter, isPlaceholderData],
  );
};

export const useWalkSpot = (view: WalkView): WalkSpot => {
  const known = useUi((state) => state.walks[view.scope] ?? null);
  const panels = useUi((state) => state.panels);
  const path = useUi((state) => state.path);
  return useMemo(() => spotIn(view, known, { panels, path }), [view, known, panels, path]);
};

const patch = ({ scope, walk }: WalkView, change: Partial<Omit<WalkState, "conversation">>): void =>
  patchWalk(scope, walk.conversation, change);

/** What settles which file a panel's reader scrolled to, by the panel. */
const followers = new Map<string, () => void>();

export const registerFollower = (panelId: string, settle: () => void): (() => void) => {
  followers.set(panelId, settle);
  return () => {
    if (followers.get(panelId) === settle) followers.delete(panelId);
  };
};

/** The view once the reader is at the file they just scrolled to: a key can be faster than that. */
const settledView = (): WalkView | null => {
  followers.get(useUi.getState().panels.active)?.();
  return walkViewNow();
};

/* ------------------------------------------------------------ the words of the bar */

/** What the main button says, does and leads to at `spot`. */
export const guideAt = (view: WalkView, { state, step }: WalkSpot): WalkGuide | null => {
  if (step === null) return null;
  const guide = guideOf(view.walk, view.steps, step, view.isDone, new Set(state.skipped));
  const { pr } = useUi.getState();
  if (
    step.stop.kind !== "outstanding" ||
    step.path === null ||
    guide.mark === null ||
    pr === null
  ) {
    return guide;
  }
  const session = cachedSession(queryClient, pr);
  const count = openItems(openEntries(session, step.path)).length;
  const isAll = count < 2 || (session !== undefined && isCheckOfOpen(session, step.path));
  return isAll
    ? guide
    : { ...guide, mark: `Mark the first of ${String(count)} in ${baseName(step.path)} reviewed` };
};

/* ------------------------------------------------------------ going along the path */

/** The first file of `step` on its page, which is what the panel says is open. */
const pathOf = (step: WalkStep): string | null => {
  if (step.path !== null) return step.path;
  const isOpened = isStopOpened(useUi.getState(), step.stop.id);
  return (filesOnPage(step.stop, step.stop.files, isOpened)[0] ?? step.stop.files[0])?.path ?? null;
};

/**
 * Shows the start of `step`: its first unreviewed change, so that nothing its button marks was
 * scrolled past.
 */
const showStep = (view: WalkView, step: WalkStep, isOnPath: boolean): void => {
  const path = pathOf(step);
  if (path === null) return;
  const { left, changed } = view.progressOf(filesOfStep(step));
  const isBegun = left > 0 && left < changed && step.path !== null;
  const to = (first: { side: Side; line: number } | null): JumpDestination => ({
    kind: "diff",
    path,
    stop: step.stop.id,
    loadGated: false,
    target:
      first !== null
        ? { kind: "line", ...first }
        : { kind: step.stop.kind === "rest" ? "page" : "file-start" },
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
  if (walkSpotNow(view).state.path === null) {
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

const goToEnd = (view: WalkView): void => {
  patch(view, { mode: "walk", place: null, isAtEnd: true, light: null });
  const last = view.steps.at(-1);
  // The end is a page of the walkthrough, in place of a stop.
  if (last !== undefined && !isOnStop()) showStep(view, last, true);
};

/** To the next open step, or one that was passed over; to the end once there is none. */
const goOnFrom = (view: WalkView, at: string | null, skipped: readonly string[]): void => {
  const next = nextStep(
    view.steps,
    at,
    (step) => step.id === at || view.isDone(step),
    new Set(skipped),
  );
  if (next !== null) goToStep(next.id);
  else goToEnd(view);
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
  const { step, isAtEnd } = walkSpotNow(view);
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

/** The nearest step with something to review in another stop than `from`, on that side of it. */
export const openBeyond = (from: string, direction: 1 | -1): OpenBeyond | null => {
  const view = walkViewNow();
  if (view === null) return null;
  const steps = direction === 1 ? view.steps : view.steps.toReversed();
  const isHere = ({ stop }: WalkStep): boolean => stop.id === from;
  const last = steps.findLastIndex(isHere);
  const isOpen = (step: WalkStep): boolean => !isHere(step) && !view.isDone(step);
  const after = steps.slice(last + 1).find(isOpen);
  const step = after ?? steps.slice(0, last + 1).find(isOpen);
  const path = step === undefined ? null : pathOf(step);
  if (step === undefined || path === null) return null;
  return {
    stop: step.stop,
    path,
    isWrapped: after === undefined,
    enter: () => {
      patch(view, { mode: "walk", path: step.id, place: null, isAtEnd: false, light: null });
      setActivePanelLocation(path, "", step.stop.id);
    },
  };
};

/* ------------------------------------------------------------ marking */

const count = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** The same stops with all of their files that `steps` have, a stop once. */
const itemsOf = (steps: readonly WalkStep[]): StopFiles[] =>
  [...Map.groupBy(steps, ({ stop }) => stop.id).values()].map((its) => ({
    stop: its[0]!.stop,
    paths: its.flatMap((step) => filesOfStep(step).map(({ path }) => path)),
  }));

/** Marks or unmarks what `steps` have, in one write that one undo takes back. */
export const setStepsReviewed = (
  view: WalkView,
  steps: readonly WalkStep[],
  reviewed: boolean,
  panelId?: string,
): Promise<void> => {
  const items = itemsOf(steps);
  const paths = new Set(items.flatMap((item) => item.paths));
  const [only] = paths;
  const what = paths.size === 1 && only !== undefined ? baseName(only) : count(paths.size, "file");
  if (reviewed) {
    const { skipped } = walkSpotNow(view).state;
    const marked = new Set(steps.map(({ id }) => id));
    if (skipped.some((id) => marked.has(id))) {
      patch(view, { skipped: skipped.filter((id) => !marked.has(id)) });
    }
  }
  const at = { walk: view.walk, ws: modeOf(useUi.getState()) };
  // A mark that fails says so itself.
  return setStopFilesReviewed(at, items, reviewed, what, panelId).catch(() => {});
};

/** Back to the kept place, or along the path when there is none. */
const goOn = (view: WalkView, { state, step, isOffPath }: WalkSpot): void => {
  if (isOffPath) backToPlace();
  else goOnFrom(view, step?.id ?? state.path, state.skipped);
};

/** Marks `step`, and once all of it is, goes where the button says. */
const markAndGoOn = async (
  view: WalkView,
  spot: WalkSpot,
  step: WalkStep,
  panelId?: string,
): Promise<void> => {
  if (step.stop.kind !== "outstanding" || step.path === null) {
    void setStepsReviewed(view, [step], true, panelId);
    goOn(view, spot);
    return;
  }
  // What is open is closed one thing at a time, and only the server says when none is left.
  await markStillOpen(step.path).catch(() => {});
  const now = walkViewNow();
  const after = now === null ? null : walkSpotNow(now);
  if (now !== null && after?.step?.id === step.id && now.isDone(after.step)) goOn(now, after);
};

/**
 * `r` and the main button: marks the step the reader is at, or the file off the path, and goes on.
 * A step that is reviewed already is only left.
 */
export const markStep = (): void => {
  const view = settledView();
  if (view === null) return;
  const spot = walkSpotNow(view);
  if (spot.isAtEnd) return;
  const { step } = spot;
  if (step !== null) {
    if (view.isDone(step)) goOn(view, spot);
    else void markAndGoOn(view, spot, step);
    return;
  }
  if (!spot.isOnStop) {
    const path = markableFile(view);
    if (path !== null) void setReviewed(path, true).catch(() => {});
  }
  goOn(view, spot);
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
 * The tick of a file on the page of its stop. A mark goes on like `r`, taking it back stays, and in
 * a group it is of this file alone. The page is that of the active panel, unless one is named.
 */
export const tickFile = (stop: string, path: string, reviewed: boolean, panelId?: string): void => {
  const view = walkViewNow();
  const step = view?.steps.find(
    (one) => one.stop.id === stop && one.stop.files.some((file) => file.path === path),
  );
  if (!view || step === undefined) return;
  if (step.path === null) {
    const at = { walk: view.walk, ws: modeOf(useUi.getState()) };
    const items = [{ stop: step.stop, paths: [path] }];
    void setStopFilesReviewed(at, items, reviewed, baseName(path), panelId);
    return;
  }
  const own = view.steps.find((one) => one.stop.id === stop && one.path === path);
  const spot = walkSpotNow(view);
  if (own === undefined) return;
  if (reviewed) void markAndGoOn(view, { ...spot, step: own }, own, panelId);
  else void setStepsReviewed(view, [own], false, panelId);
};

/* ------------------------------------------------------------ leaving the path */

/** Runs a change of what the panel shows that is no `jump`, with the place kept as one keeps it. */
export const leavePathFor = (leave: () => void): void => {
  const left = leavingFrom(walkNow() === null ? null : capturePlace());
  leave();
  noteJump(left, true);
};

/** The walkthrough whose place is kept, of the scope on screen first: a jump can change the scope. */
const keptIn = ({ walks, scope }: UiState): string | null => {
  const isKept = (key: string): boolean => walks[key]?.mode === "walk" && walks[key].place !== null;
  return isKept(scope) ? scope : (Object.keys(walks).find(isKept) ?? null);
};

/** Whether Escape has a place to go back to. */
export const hasKeptPlace = (): boolean => keptIn(useUi.getState()) !== null;

export const useKeptScope = (): string | null => useUi(keptIn);

/**
 * Back to the line and the offset the reader left the path at. Without a place, as when they went
 * to another panel, back to the step where the path stands.
 */
export const backToPlace = (): void => {
  const state = useUi.getState();
  const scope = keptIn(state);
  const kept = scope === null ? null : state.walks[scope];
  if (scope !== null && kept?.place) {
    const { at } = kept.place;
    patchWalk(scope, kept.conversation, { mode: "walk", place: null, isAtEnd: false, light: null });
    void returnTo(at);
    return;
  }
  const view = walkViewNow();
  if (view === null) return;
  const { state: spot } = walkSpotNow(view);
  const step = view.steps.find(({ id }) => id === spot.path);
  const panel = state.panels.panels.find(
    ({ stop }) => stop !== undefined && stop === step?.stop.id,
  );
  if (panel !== undefined && panel.id !== state.panels.active) {
    patch(view, { mode: "walk" });
    setActivePanel(panel.id);
  } else if (step !== undefined) goToStep(step.id);
  else goOnFrom(view, null, spot.skipped);
};

/** From a stop that is there no more: to where the path stands, or the next open step. */
export const backToPath = (): void => {
  const view = walkViewNow();
  if (view === null) return;
  const { state } = walkSpotNow(view);
  const step = view.steps.find(({ id }) => id === state.path);
  if (step !== undefined) goToStep(step.id);
  else goOnFrom(view, null, state.skipped);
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
  if (activePanelStop(useUi.getState().panels) === null) return;
  // Every file of the pull request, at the line the stop was at.
  if (at === null || at.kind === "blob") openFolderView("");
  else void returnTo({ ...at, dir: "", stop: undefined });
};

/* ------------------------------------------------------------ what the page shows */

/** Before a jump to the file at `path` in `stop`: one that a group leaves off its page comes on it. */
export const bringOnPage = (stop: string, path: string): void => {
  const view = walkViewNow();
  const step = view?.steps.find((one) => one.path === null && one.stop.id === stop);
  if (!step || pathOf(step) === path) return;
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

/**
 * Goes to lines that something said points at, and lights them: in this stop if it has the file,
 * else in the one that does, else in the file as it is at that version.
 */
export const showLines = (stop: string, at: WalkPlace): void => {
  const view = walkViewNow();
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (view === null || session === undefined) return;
  const side = at.side === "before" ? "LEFT" : "RIGHT";
  const find = side === "LEFT" ? fileInScopeBefore : fileInScope;
  const path = find(session, view.scope, at.path)?.path;
  const { left, right } = view.walk.revs;
  if (path === undefined) {
    viewFileAtCommit(at.path, side === "LEFT" ? left : right, at.from);
    return;
  }
  const inStops = view.steps.filter((step) => filesOfStep(step).some((one) => one.path === path));
  const owns = ownerOf(view.walk, path);
  const isOwner = (step: WalkStep): boolean => {
    for (let line = at.from; line <= at.to; line++) {
      if (owns(side, line)?.id === step.stop.id) return true;
    }
    return false;
  };
  const target =
    inStops.find((step) => step.stop.id === stop) ?? inStops.find(isOwner) ?? inStops[0] ?? null;
  if (target === null) {
    void jump(() => ({
      kind: "diff",
      path,
      folderMode: "single-file",
      widenContext: true,
      target: { kind: "line", side, line: at.from },
    }));
    return;
  }
  bringOnPage(target.stop.id, path);
  patch(view, { light: { stop: target.stop.id, file: path, at } });
  void jump(async () => ({
    kind: "diff",
    path,
    stop: target.stop.id,
    widenContext: !(await isLineDrawn(view.walk, target.stop, path, { side, line: at.from })),
    target: { kind: "line", side, line: at.from },
  }));
};

/** The reader scrolled into the next file of the stop: the path goes with them. */
export const noteScrolledTo = (panelId: string, path: string): void => {
  const view = walkViewNow();
  if (view === null || useUi.getState().panels.active !== panelId) return;
  const { state, step } = walkSpotNow(view);
  if (step === null || step.path !== path || state.place !== null || view.isDone(step)) return;
  if (state.path !== step.id) patch(view, { path: step.id });
};
