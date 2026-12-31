// Having a walkthrough written: how that goes, as its conversation says, and what the reader can do
// about it. Nothing here moves them. From the first stop they come to they are in one walkthrough,
// and another one that is written, here or in another window, is only offered beside it.
import {
  earlierOf,
  laterThan,
  walkthroughIdOf,
  type AiConversationSummary,
  type WalkFile,
  type Walkthrough,
  type WalkStop,
} from "@purr/api-types";
import type { UseQueryResult } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";

import { openFolderView, refresh } from "./actions.ts";
import { ApiError, incarnationOf } from "./api.ts";
import { askForWalkthrough, keepGoing, WALKTHROUGH } from "./ask.ts";
import { activityText } from "./lib/aiActivity.ts";
import { compilePathFilter, EMPTY_FILE_FILTER, type ActiveFileFilter } from "./lib/files.ts";
import { sameScope } from "./lib/scope.ts";
import { pageSecret } from "./lib/pageSecret.ts";
import { isClosed, turnKey, withClosed, type Told } from "./lib/walkKnown.ts";
import { hasStop, leaveStops, type PanelState, type StopRef } from "./lib/panels.ts";
import { stepsOf, stopAt, type WalkStep } from "./lib/walkPath.ts";
import { NOT_ASKED, walkStateIn, type WalkAsk, type WalkState } from "./lib/walkState.ts";
import {
  ALL,
  isAboutNew,
  tellingOf,
  type Act,
  type Begin,
  type Found,
  type How,
  type Problem,
  type Reading,
  type Standing,
  type Start,
  type Telling,
  type WalkSubject,
  type Why,
  type Written,
} from "./lib/walkTelling.ts";
import { navMutate } from "./navTransaction.ts";
import { cachedSession } from "./queries.ts";
import {
  aiConversationsNow,
  aiErrorText,
  dismissAiGoOn,
  dismissAiStart,
  isCommitsUnread,
  isTurnRunning,
  isViewChanged,
  NotAskedError,
  rereadAiConversations,
  useAiConversation,
  useAiConversations,
  useAiProvider,
  useAiReady,
  useCanBeAsked,
  useLastAiGoOn,
  useLastAiStart,
  useTurnState,
  type AiOwner,
  type AskedState,
} from "./queries/ai.ts";
import {
  useCommitsLoading,
  useRoutedPr,
  useSessionIncarnation,
  useSnapshotId,
} from "./queries/session.ts";
import {
  idNow,
  keepReadOf,
  useLostWalkthrough,
  useShownWalk,
  useWalkBeside,
  useWalkRead,
  walkthroughById,
  walkthroughNow,
  type WalkRead,
} from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import { NOT_IN_STOP, stopOfPanel } from "./shownStop.ts";
import {
  leavePanelStops,
  openExclusiveModal,
  patchWalk,
  patchWalkAsk,
  setSidebarOpen,
  toast,
  useUi,
} from "./store.ts";
import {
  goToEnd,
  goToStep,
  openNews,
  setSidebarMode,
  useIsAtNews,
  useIsWalking,
  useWalkView,
  walkSpotNow,
  walkViewNow,
} from "./walk.ts";

/** Whether `scope` is what a conversation was asked about. */
const isOfScope =
  (scope: string) =>
  ({ scope: its }: Pick<AiConversationSummary, "scope">): boolean =>
    sameScope(its, scope);

/** The change on screen, for what is asked about it; null while it is not known. */
export const useWalkOwner = (): AiOwner | null => {
  const pr = useRoutedPr();
  const incarnation = useSessionIncarnation(pr);
  return pr === null || incarnation === undefined ? null : { ref: pr, incarnation };
};

/** The walkthroughs that were asked for of what is on screen, by their conversations. */
const useWalkConversations = (): ReturnType<typeof useAiConversations> => {
  const owner = useWalkOwner();
  return useAiConversations(WALKTHROUGH, owner?.ref ?? null, owner?.incarnation);
};

/* ------------------------------------------------------------ what is known */

const NOBODY: AiOwner = { ref: { locator: "none" }, incarnation: null };

const standingOf = (
  walk: Walkthrough,
  filter: ActiveFileFilter,
  isOne: (step: WalkStep) => boolean = () => true,
): Standing => {
  if (stepsOf(walk, compilePathFilter(filter).test).some(isOne)) return "ready";
  return stepsOf(walk, () => true).some(isOne) ? "hidden" : "none";
};

const isNews = ({ stop }: WalkStep): boolean => stop.isNew === true;

/** `read` of the walkthrough that is in the conversation `its` now. */
const foundIn = (
  read: WalkRead,
  its: AiConversationSummary | null,
  filter: ActiveFileFilter,
): Found => {
  if (read.state === "failed") {
    const { before, error, readAgain } = read;
    return { state: "failed", before, problem: problemOf(error, readAgain) };
  }
  if (read.state !== "there") return read;
  const { walk, isReading, readAgain } = read;
  const isBefore =
    its !== null && walk.isOlder !== true && earlierOf(its).includes(walk.conversation);
  if (!isBefore) {
    return {
      state: "there",
      walk,
      standing: standingOf(walk, filter),
      news: standingOf(walk, filter, isNews),
    };
  }
  // It went on in another conversation, so what can be asked of this one says nothing of it now.
  return isReading
    ? { state: "pending", before: walk }
    : { state: "failed", before: walk, problem: problemOf(null, readAgain) };
};

/** The conversation that the walkthrough `id` is in now. */
const lastOf = (
  all: readonly AiConversationSummary[],
  id: string | null,
): AiConversationSummary | null => {
  const its = all.filter((one) => walkthroughIdOf(one) === id);
  return its.find((one) => laterThan(its, one.id) === undefined) ?? null;
};

/** What to do about a walkthrough that could not be read, for `error`: only then is more offered. */
export const retryOf = (
  error: Error | null,
  readAgain: () => void,
): { label: string; onClick: () => void } =>
  isCommitsUnread(error)
    ? { label: "Refresh", onClick: () => void refresh() }
    : { label: "Try again", onClick: readAgain };

/** Why it could not be read. */
const failureText = (error: Error | null): string => {
  if (error === null) return "There is more of this walkthrough by now, which was not read.";
  // This one says all of it by itself.
  return isCommitsUnread(error)
    ? error.message
    : `The walkthrough could not be read. ${aiErrorText(error)}`;
};

const problemOf = (
  error: Error | null,
  readAgain: () => void,
  text: string = failureText(error),
): Problem => {
  const { label, onClick } = retryOf(error, readAgain);
  return { text, label, again: onClick };
};

const readingOf = (
  { data, error, refetch }: Pick<UseQueryResult, "data" | "error" | "refetch">,
  textOf: (error: Error) => string,
): Reading => {
  if (error !== null) {
    return { state: "failed", problem: problemOf(error, () => void refetch(), textOf(error)) };
  }
  return { state: data === undefined ? "pending" : "read" };
};

/** Why the last turn of `its` ended; it is not read for null. */
const useWhy = (its: AiConversationSummary | null): Why => {
  const { data, error, isFetching, refetch } = useAiConversation(useWalkOwner(), its?.id ?? null);
  const turn = data?.turns.find(({ id }) => id === its?.turn);
  if (data !== undefined && (turn !== undefined || (error === null && !isFetching))) {
    const failed = turn?.records.findLast((record) => record.kind === "error");
    return {
      state: "read",
      reason: failed?.kind === "error" ? failed.message : null,
      canGoOn: data.canGoOn,
      over: data.over,
    };
  }
  return error === null
    ? { state: "pending" }
    : {
        state: "failed",
        problem: problemOf(error, () => void refetch(), aiErrorText(error)),
      };
};

/** Whether the reader closed what they were told of how `its` ended, here or in another window. */
const isKnownIn = (known: readonly string[], its: AiConversationSummary): boolean =>
  isClosed(known, its, "ended") || (its.running === null && !its.isNew);

/** How it goes with the walkthrough in `its`. */
const useWritten = (its: AiConversationSummary | null): Written | null => {
  const running = its?.running ?? null;
  const { doing, outcome, error, followAgain } = useTurnState(
    useWalkOwner(),
    its === null || running === null ? null : { conversation: its.id, turn: running },
  );
  const known = useUi((state) => state.walkKnown);
  const { revealed, wanted } = useWalkAsk();
  const ended = running === null || outcome !== null ? (outcome ?? its?.last ?? "done") : null;
  const why = useWhy(ended === null || ended === "done" ? null : its);
  if (its === null) return null;
  const isClosedEnd = isKnownIn(known, its);
  const how: How =
    ended === null
      ? {
          kind: "writing",
          doing: doing && activityText(doing),
          lost: error && { text: aiErrorText(error), label: "Try again", again: followAgain },
        }
      : ended === "done"
        ? { kind: "done", isClosed: isClosedEnd }
        : // Who stopped it knows.
          { kind: "early", outcome: ended, why, isClosed: isClosedEnd || ended === "stopped" };
  return {
    its,
    how,
    isReadyClosed: isClosed(known, its, "ready"),
    isRevealed: revealed === turnKey(its),
    isWanted: wanted === turnKey(its),
  };
};

/** Whether purr said that there is nothing to walk through: asked again, it says the same. */
const isForGood = (error: Error): boolean =>
  error instanceof ApiError && error.status === 400 && error.code === undefined;

const startIn = (
  asked: Pick<AskedState<unknown>, "error" | "started"> | null,
  act: Begin,
): Start | null => {
  if (asked === null) return null;
  if (asked.started !== null) return { state: "begun", started: asked.started };
  const { error } = asked;
  if (error === null) return { state: "asking", act };
  const remedy =
    isViewChanged(error) || isCommitsUnread(error)
      ? "refresh"
      : act.does === "begin" && isForGood(error)
        ? null
        : "again";
  return { state: "refused", act, text: aiErrorText(error), remedy };
};

/** The last start of a walkthrough of what is on screen, where `own` is the one there is. */
const useBegun = (own: AiConversationSummary | null): Start | null => {
  const owner = useWalkOwner();
  const scope = useUi((state) => state.scope);
  const snapshotId = useSnapshotId(owner?.ref ?? null);
  const asked = useLastAiStart(owner ?? NOBODY, "walkthrough", ({ body }) =>
    sameScope(body.scope, scope),
  );
  // Until a list has it, nothing else brings what it writes.
  const { outcome } = useTurnState(owner, asked?.started ?? null);
  if (asked === null || outcome !== null) return null;
  const { subject } = asked.asked.body;
  const after = isAboutNew(subject) && "after" in subject ? subject.after : null;
  // What was refused of a version that is not shown any more says nothing of this one; nor does what
  // was asked of a conversation that was gone on with meanwhile.
  const isPast =
    asked.asked.snapshotId !== snapshotId || (isAboutNew(subject) && after !== own?.id);
  if (asked.error !== null && isPast) return null;
  return startIn(asked, {
    does: "begin",
    subject: isAboutNew(subject) && own !== null ? { about: "new", after: own.id } : ALL,
  });
};

/** The same of having the last turn of `its` go on. */
const useGoneOn = (its: AiConversationSummary | null): Start | null => {
  const asked = useLastAiGoOn(useWalkOwner() ?? NOBODY, its?.id ?? "none");
  if (its === null || asked === null) return null;
  const { id: conversation, turn } = its;
  const isOfTurn = "goOn" in asked.asked.body && asked.asked.body.goOn === turn;
  return isOfTurn ? startIn(asked, { does: "goOn", conversation, turn }) : null;
};

/**
 * The one of `newer`, the last used first, that is told of beside the walkthrough on screen: the one
 * that runs, or else the newest with something to go to, or whose end the reader does not know yet.
 */
const besideIn = (
  newer: readonly AiConversationSummary[],
  known: readonly string[],
): AiConversationSummary | null =>
  newer.find(({ running }) => running !== null) ??
  newer.find((one) => one.hasContent === true || (one === newer[0] && !isKnownIn(known, one))) ??
  null;

/** What is said and offered; provided once, as `ShownWalkContext` is. */
export const TellingContext = createContext<Telling | null>(null);

export const useTelling = (): Telling => {
  const telling = useContext(TellingContext);
  if (telling === null) throw new Error("useTelling is for what is inside a WalkProvider");
  return telling;
};

/** All that is said and offered about the walkthroughs of what is on screen (`tellingOf`). */
export const useReadTelling = (): Telling => {
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const known = useUi((state) => state.walkKnown);
  const { held, since, told, lost } = useWalkAsk();
  const setUp = useAiProvider();
  const canBeAny = useCanBeAsked();
  const list = useWalkConversations();
  const all = list.data?.conversations.filter(isOfScope(scope)) ?? [];
  const read = useWalkRead();
  const { walk } = useShownWalk();
  const view = useWalkView()?.view ?? null;
  const ownId = held ?? walk?.id ?? null;
  const its = lastOf(all, ownId);
  const seenAt = (held === null ? null : since) ?? its?.usedAt ?? null;
  const others = all.filter(
    (one) => walkthroughIdOf(one) !== ownId && laterThan(all, one.id) === undefined,
  );
  // Which one was used last says which is new to them. One that runs is told of all the same.
  const newer = others.filter(
    ({ usedAt, running }) => seenAt === null || usedAt > seenAt || running !== null,
  );
  const next = besideIn(newer.toReversed(), known);
  // Without one on screen, the only one there is.
  const [own, other] = ownId === null ? [next, null] : [its, next];
  const besideRead = useWalkBeside(other === null ? null : walkthroughIdOf(other));
  const shown = useWritten(own);
  const beside = useWritten(other);
  const starts = [useBegun(own), useGoneOn(own), useGoneOn(other)];
  const { added = 0, gone = 0, old = 0 } = walk?.push ?? {};
  // A page that is opened at a stop has them there before they go anywhere.
  const isAtStop = useUi(({ panels }) => hasStop(panels));
  const isSidebarOpen = useUi((state) => state.sidebarOpen);
  const mode = useSidebarMode();
  return tellingOf({
    scope,
    // Who answers does not change by a read that fails.
    setUp: setUp.data === undefined ? readingOf(setUp, aiErrorText) : { state: "read" },
    isReady: useAiReady(),
    list: canBeAny ? readingOf(list, failureText) : { state: "read" },
    untold:
      list.data?.unread.some(isOfScope(scope)) === true
        ? problemOf(null, () => void list.refetch(), "One of the walkthroughs could not be read.")
        : null,
    hasAny: all.length > 0,
    isOnScreen: view !== null,
    shown: {
      // Where none can be asked for, none is waited for.
      found: canBeAny || walk !== null ? foundIn(read, own, filter) : { state: "none" },
      written: shown,
    },
    beside: beside && { found: foundIn(besideRead, other, filter), written: beside },
    start:
      starts.find((start) => start !== null && start.state !== "refused") ??
      starts.find((start) => start !== null) ??
      null,
    isLoading: useCommitsLoading(useRoutedPr()),
    isEntered: ownId !== null && (held === ownId || isAtStop),
    news: useIsAtNews(view),
    isPushNew: walk !== null && held === walk.id && added + gone + old > 0 && told !== pushOf(walk),
    lost: lost === null ? null : { isKept: all.some((one) => walkthroughIdOf(one) === lost) },
    isListOpen: mode === "walk" && isSidebarOpen,
  });
};

/* ------------------------------------------------------------ which list the sidebar has */

const useWalkAsk = (): WalkAsk => useUi(({ walkAsks, scope }) => walkAsks[scope] ?? NOT_ASKED);

/** The walkthrough's while the reader is in one, and where they looked for one or asked for it. */
export const useSidebarMode = (): WalkState["mode"] => {
  const hasWalk = useWalkView() !== null;
  const isWalking = useIsWalking();
  const { isListed } = useWalkAsk();
  return (hasWalk && isWalking) || isListed ? "walk" : "files";
};

/** Whether this page can have a walkthrough, or be told how to get one. */
export const useIsWalkOffered = (): boolean => {
  const hasWalk = useWalkView() !== null;
  const isOfPr = useRoutedPr() !== null;
  return hasWalk || (isOfPr && pageSecret() !== null);
};

/** Out of the walkthrough that is kept for `scope`: every panel shows the file it is at. */
const leaveStop = (scope: string): void => {
  const known = useUi.getState().walks[scope];
  if (known !== undefined) {
    patchWalk(scope, known.id, { mode: "files", place: null, isAtEnd: false });
  }
  if (stopOfPanel() !== undefined) openFolderView("");
  useUi.setState(({ panels }) => ({ panels: leaveStops(panels) }));
};

/**
 * Out of a walkthrough that is gone, as when it was deleted while the page was closed. Else the page
 * would jump to a stop of the next one, once that has one of the same id.
 */
const leaveGoneWalk = (): void => {
  if (walkthroughNow() === null) leaveStop(useUi.getState().scope);
};

export const pickSidebar = (mode: WalkState["mode"]): void => {
  if (mode === "files") leaveGoneWalk();
  patchWalkAsk(useUi.getState().scope, { isListed: mode === "walk" });
  setSidebarMode(mode);
};

/** Shows why `its` ended, as soon as that is known, with the page left as it is. */
const showWhy = (its: AiConversationSummary): void => {
  patchWalkAsk(useUi.getState().scope, { isListed: true, wanted: turnKey(its) });
  setSidebarOpen(true);
};

/** The reader who asked for the reason of `its` has it before them. */
export const noteShownWhy = (its: AiConversationSummary): void =>
  patchWalkAsk(useUi.getState().scope, { wanted: null, revealed: turnKey(its) });

/* ------------------------------------------------------------ which one the reader is in */

/** The conversations of walkthroughs over `scope`, as far as they are read. */
const conversationsNow = (scope: string): AiConversationSummary[] => {
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (pr === null || session === undefined) return [];
  const all = aiConversationsNow({ ref: pr, incarnation: incarnationOf(session) });
  return all.filter((one) => one.feature === WALKTHROUGH && isOfScope(scope)(one));
};

/** When the walkthrough `id` was last asked for something, as far as that is read. */
const usedAt = (id: string): number | null =>
  lastOf(conversationsNow(useUi.getState().scope), id)?.usedAt ?? null;

/** The reader is in the walkthrough `id` from now on. */
const stayIn = (id: string): void => {
  keepReadOf(id);
  patchWalkAsk(useUi.getState().scope, { held: id, since: usedAt(id), lost: null });
};

/** The stops that panels are at in the view `of`. */
interface LiveStops {
  readonly of: string;
  /** Those that were kept from before the reader came to this view: they are to be checked first. */
  readonly kept: WeakSet<StopRef>;
  /** Those the reader is at, with what each was when they were last seen there. */
  readonly stops: WeakMap<StopRef, Pick<WalkStop, "kind"> & Pick<Walkthrough, "conversation">>;
}

const liveIn = (of: string): LiveStops => {
  const { panels, locations, scope } = useUi.getState();
  const kept = [...panels.panels, ...Object.values(locations[scope]?.panels ?? {})];
  return {
    of,
    kept: new WeakSet(kept.flatMap(({ stop }) => (stop === undefined ? [] : [stop]))),
    stops: new WeakMap(),
  };
};

/**
 * Keeps the reader in the walkthrough whose stop they came to, by whatever way, and takes them out
 * of it once purr has it no more. To be used once in a page.
 */
export const useStayInWalk = (): void => {
  const { held, letGo } = useWalkAsk();
  const { walk, id: read, isPlaceholder, isSettled } = useShownWalk();
  const id = isPlaceholder ? null : (walk?.id ?? null);
  // Only panels at a stop are of any matter: without one, a page that goes on to another file has
  // nothing to do here.
  const panels = useUi((state) => (hasStop(state.panels) ? state.panels : null));
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const lost = useLostWalkthrough();
  const isPast = useUi((state) => id !== null && walkStateIn(state, scope, id)?.isAtEnd === true);
  const booted = useUi((state) => state.booted);
  const live = useRef<LiveStops | null>(null);
  const of = `${useRoutedPr()?.locator ?? ""}\0${scope}\0${String(booted)}`;
  // Before the page is drawn: what a panel or a scope kept can be of a walkthrough that is not this
  // one, with a stop of the same name, or of a stop that is there no more.
  useLayoutEffect(() => {
    if (live.current?.of !== of) live.current = liveIn(of);
    if (isPlaceholder || read === undefined || panels === null) return;
    const { kept, stops } = live.current;
    const compiled = compilePathFilter(filter);
    const isShown = (file: WalkFile): boolean => compiled.test(file.path);
    const isOther = ({ stop }: PanelState): boolean =>
      (held !== null || isSettled) && stop?.walk !== (held ?? read);
    const isGone = ({ id: panel, path, stop: at }: PanelState): boolean => {
      const stop = stopAt(walk, at);
      if (walk === null || at === undefined) return false;
      const seen = stops.get(at);
      if (stop !== null) {
        const hasFile = path === null || stop.files.some((file) => file.path === path);
        // An answer from before says nothing of a stop from before.
        if (hasFile && (isSettled || !kept.has(at))) {
          stops.set(at, { kind: stop.kind, conversation: walk.conversation });
        }
        if (!isSettled || hasFile) return false;
        if (seen === undefined) return true;
        // The stop goes on without it, and the page with it, at another file that it shows.
        if (stop.files.some(isShown)) return false;
      }
      // What was new is being told, or was: its page says how that goes.
      if (!isSettled || (seen?.kind === "new" && seen.conversation !== walk.conversation)) {
        return false;
      }
      // The page of the end is in place of the stop.
      const view = panel === panels.active && isPast ? walkViewNow() : null;
      return view === null || !walkSpotNow(view).isAtEnd;
    };
    const isLeft = (panel: PanelState): boolean => isOther(panel) || isGone(panel);
    const isTold = panels.panels.some(
      (panel) => panel.stop !== undefined && (isOther(panel) ? held === null : isGone(panel)),
    );
    // A jump that is under way is not over with that.
    if (leaveStops(panels, isLeft) !== panels) navMutate(() => leavePanelStops(isLeft));
    if (isTold) toast(NOT_IN_STOP);
  }, [held, isPlaceholder, isSettled, walk, read, panels, of, isPast, filter]);
  useEffect(() => {
    // As the panels are after that.
    if (held === null && id !== null && panels !== null && hasStop(useUi.getState().panels)) {
      stayIn(id);
    }
  }, [held, panels, id]);
  useEffect(() => {
    if (lost === null) return;
    const now = useUi.getState().scope;
    leaveStop(now);
    patchWalkAsk(now, {
      held: null,
      since: null,
      letGo: null,
      // They know of one they deleted themselves, and are where the next one is asked for.
      ...(lost === letGo ? {} : { isListed: false, lost }),
    });
  }, [lost, letGo]);
};

/* ------------------------------------------------------------ what the reader can do */

/** What is in none of the stops may get one now: that is no place to be at. */
const leaveUnplaced = (): void => {
  const view = walkViewNow();
  const here = stopOfPanel()?.id;
  if (view?.walk.isWriting === true && view.walk.last.some(({ id }) => id === here)) goToEnd(view);
};

/**
 * Has `begin` done; why it was refused is said in the sidebar. Another window can have begun one, or
 * gone on with what is here: then that is read, and nothing is begun twice.
 */
const beginning = async (begin: () => Promise<unknown>): Promise<void> => {
  const { pr } = useUi.getState();
  try {
    await begin();
    leaveUnplaced();
  } catch (error) {
    if (error instanceof NotAskedError) toast(error.message);
    else setSidebarOpen(true);
    if (error instanceof Error && (isViewChanged(error) || isTurnRunning(error))) {
      await rereadAiConversations(pr?.locator);
    }
  }
};

/** Names what a push made of `walk`: it is told once. */
const pushOf = ({ conversation, revs }: Walkthrough): string =>
  [conversation, revs.left, revs.right].join("\0");

/** The one there is stays on screen until they go to the new one. */
const write = (subject: WalkSubject): void => {
  const { scope, walkAsks } = useUi.getState();
  leaveGoneWalk();
  const shown = walkthroughNow();
  if (shown !== null && (walkAsks[scope]?.held ?? null) === null) stayIn(shown.id);
  // Who asks to be told what is new knows that there is something.
  const told = shown !== null && isAboutNew(subject) ? { told: pushOf(shown) } : {};
  patchWalkAsk(scope, { isListed: true, lost: null, ...told });
  void beginning(() => askForWalkthrough(subject, scope));
};

/** Forgets what was refused over the scope on screen. */
const dismissStart = (): void => {
  const { pr, scope } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (pr === null || session === undefined) return;
  const owner = { ref: pr, incarnation: incarnationOf(session) };
  dismissAiStart(owner, "walkthrough", ({ body }) => sameScope(body.scope, scope));
  for (const { id } of conversationsNow(scope)) dismissAiGoOn(owner, id);
};

/**
 * Goes to the first stop of the walkthrough `id`, from whichever is on screen. Nothing is left
 * before there is one to go to.
 */
const goToFirstStop = (id: string): void => {
  const { scope, filter, walkAsks } = useUi.getState();
  const walk = walkthroughById(id);
  const first = walk === null ? undefined : stepsOf(walk, compilePathFilter(filter).test)[0];
  if (first === undefined) return;
  // A stop's name says nothing in another walkthrough: there, other lines can have it.
  if (id !== (walkAsks[scope]?.held ?? idNow())) {
    useUi.setState(({ panels }) => ({
      panels: leaveStops(panels, ({ id: panel }) => panel !== panels.active),
    }));
  }
  stayIn(id);
  goToStep(first.id);
};

/** The reader closed what they were told of `its`: that turn is not told of again. */
const closeNotice = (its: AiConversationSummary, told: Told): void => {
  const { scope, walkAsks } = useUi.getState();
  useUi.setState(({ walkKnown }) => ({ walkKnown: withClosed(walkKnown, its, told) }));
  if (told === "ended" && walkAsks[scope]?.wanted === turnKey(its)) {
    patchWalkAsk(scope, { wanted: null });
  }
};

/** Those that ended as the reader knows, and purr does not yet. */
export const useUntoldEnds = (): AiConversationSummary[] => {
  const known = useUi((state) => state.walkKnown);
  const { data } = useWalkConversations();
  // A list from before may still have it as one that runs.
  const isUntold = ({ isNew, running }: AiConversationSummary): boolean =>
    isNew || running !== null;
  return data?.conversations.filter((one) => isUntold(one) && isClosed(known, one, "ended")) ?? [];
};

/** Does what was offered. To stop a turn has a state of its own, and is with its button. */
export const perform = (act: Exclude<Act, { does: "stop" }>): void => {
  const { scope } = useUi.getState();
  switch (act.does) {
    case "read":
      act.again();
      return;
    case "refresh":
      dismissStart();
      void refresh();
      return;
    case "seeWhy":
      showWhy(act.its);
      act.first?.();
      return;
    case "setUp":
      openExclusiveModal("settings");
      return;
    case "closeStart":
      dismissStart();
      return;
    case "closeLost":
      patchWalkAsk(scope, { lost: null });
      return;
    case "closePush":
      patchWalkAsk(scope, { told: pushOf(act.walk) });
      return;
    case "closeReady":
      closeNotice(act.its, "ready");
      return;
    case "closeEnd":
      closeNotice(act.its, "ended");
      return;
    case "go":
      goToFirstStop(act.id);
      return;
    case "goToNews":
      openNews();
      return;
    case "showAll":
      // The reader stays where they are.
      useUi.setState({ filter: EMPTY_FILE_FILTER });
      return;
    case "begin":
      write(act.subject);
      return;
    case "goOn":
      void beginning(() => keepGoing(act.conversation, act.turn));
      return;
  }
};

/** Before all of this view's are deleted: their stops are no place to be at. */
export const letGoOfWalk = (): void => {
  setSidebarMode("files");
  const { scope, walkAsks } = useUi.getState();
  patchWalkAsk(scope, { isListed: true, letGo: walkAsks[scope]?.held ?? null });
};

/** They could not be deleted. */
export const keepWalk = (scope: string): void => patchWalkAsk(scope, { letGo: null });
