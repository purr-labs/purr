// Having a walkthrough written: how that goes, as its conversation says, and what the reader can do
// about it. Nothing here moves them. From the first stop they come to they are in one walkthrough,
// and another one that is written, here or in another window, is only offered beside it.
import {
  earlierOf,
  laterThan,
  walkthroughIdOf,
  type AiConversationSummary,
  type AiOutcome,
  type AiStarted,
  type Walkthrough,
  type WalkStop,
} from "@purr/api-types";
import { useEffect, useLayoutEffect, useRef } from "react";

import { openFolderView, refresh } from "./actions.ts";
import { incarnationOf } from "./api.ts";
import { askForWalkthrough, keepGoing, WALKTHROUGH } from "./ask.ts";
import { compilePathFilter, EMPTY_FILE_FILTER, type ActiveFileFilter } from "./lib/files.ts";
import { sameScope } from "./lib/scope.ts";
import { pageSecret } from "./lib/pageSecret.ts";
import { isClosed, turnKey, withClosed, type Told } from "./lib/walkKnown.ts";
import { hasStop, leaveStops, type PanelState, type StopRef } from "./lib/panels.ts";
import { stepsOf, stopAt, type WalkStep } from "./lib/walkPath.ts";
import { NOT_ASKED, walkStateIn, type WalkAsk, type WalkState } from "./lib/walkState.ts";
import { navMutate } from "./navTransaction.ts";
import { cachedSession } from "./queries.ts";
import {
  aiConversationsNow,
  aiErrorText,
  dismissAiStart,
  isCommitsUnread,
  isTurnRunning,
  isViewChanged,
  NotAskedError,
  rereadAiConversations,
  useAiConversations,
  useCanBeAsked,
  useLastAiStart,
  useTurnState,
  type AiOwner,
  type AskedState,
  type AiStart,
} from "./queries/ai.ts";
import { useRoutedPr, useSessionIncarnation, useSnapshotId } from "./queries/session.ts";
import {
  idNow,
  keepReadOf,
  useLostWalkthrough,
  useShownWalk,
  useWalkRead,
  useWalkBeside,
  walkthroughById,
  walkthroughNow,
  type WalkRead,
} from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import { NOT_IN_STOP, stopOfPanel } from "./shownStop.ts";
import { leavePanelStops, patchWalk, patchWalkAsk, setSidebarOpen, toast, useUi } from "./store.ts";
import {
  goToEnd,
  goToStep,
  setSidebarMode,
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

/** Whether there is a walkthrough of what is on screen, or one was asked for. */
export const useHasWalkthrough = (): boolean => {
  const scope = useUi((state) => state.scope);
  return useWalkConversations().data?.conversations.some(isOfScope(scope)) ?? false;
};

/* ------------------------------------------------------------ what a walkthrough is asked for */

/** What a walkthrough of all of a view is asked for with. */
export const ALL = { about: "all" } as const;

/** What a push brought, told after all that is in `conversation`. */
interface AboutNew {
  readonly about: "new";
  readonly after: string;
}

export type WalkSubject = typeof ALL | AboutNew;

const isAboutNew = (subject: unknown): subject is Pick<AboutNew, "about"> =>
  typeof subject === "object" && subject !== null && "about" in subject && subject.about === "new";

/** What to ask for to have told what is new in `walk`, after all that its reader has. */
export const newIn = ({ conversation }: Walkthrough): WalkSubject => ({
  about: "new",
  after: conversation,
});

/** What to ask for once `its` ended with nothing of its own: the same, after what was there. */
export const askedAgain = ({ id, subject }: AiConversationSummary): WalkSubject =>
  isAboutNew(subject) ? { about: "new", after: id } : ALL;

/** Whether `its` tells what a push brought to a walkthrough that was there. */
export const isOfPush = ({ subject }: AiConversationSummary): boolean => isAboutNew(subject);

/* ------------------------------------------------------------ how it goes */

/** Whether a view shows a stop to go to; `hidden` while the filter leaves out every one. */
export type Standing = "none" | "hidden" | "ready";

/**
 * What is known of a walkthrough (`WalkRead`) that is written in a conversation. Only one that is
 * `there` can be gone to or gone on from.
 */
export type Found =
  | Extract<WalkRead, { state: "pending" | "none" }>
  /** `error`: null when it was read, and has gone on since. */
  | (Omit<Extract<WalkRead, { state: "failed" }>, "error"> & { readonly error: Error | null })
  | (Extract<WalkRead, { state: "there" }> & {
      readonly standing: Standing;
      /** The same of the stops that tell what a push brought. */
      readonly news: Standing;
    });

interface Written {
  /** The conversation it is written in. */
  its: AiConversationSummary;
  /** What there is of it. */
  found: Found;
}

/** How it goes with one walkthrough. */
export type Writing =
  /** None was asked for, or there is nothing to say of it any more. */
  | { kind: "none" }
  | { kind: "asking" }
  /** It was not begun. */
  | { kind: "refused"; error: Error; subject: WalkSubject }
  /** It was begun, and no list has it yet. */
  | { kind: "begun"; started: AiStarted }
  | (Written & {
      kind: "writing";
      turn: string;
      doing: ReturnType<typeof useTurnState>["doing"];
      /** Why it is not followed any more; it may still be written. */
      error: Error | null;
      followAgain: () => void;
    })
  /** It ended before it was finished. */
  | (Written & { kind: "early"; outcome: Exclude<AiOutcome, "done"> })
  | (Written & { kind: "done" });

export const isUnderWay = ({ kind }: Writing): boolean =>
  kind === "asking" || kind === "begun" || kind === "writing";

/** What is not known yet of what there is: the list of walkthroughs, or what is in one. */
export interface Unread {
  /** Whether it could not be read, for `error`; else it is on its way. */
  readonly isFailed: boolean;
  readonly error: Error | null;
  /** Whether the list was read, and what is in one is what is missing. */
  readonly isListed: boolean;
  readonly readAgain: () => void;
}

/** What has a walkthrough written. */
export interface Writer {
  /** Has one written about `subject`, of what is on screen. */
  readonly write: (subject: WalkSubject) => Promise<void>;
  /** Has the one in `conversation` go on where its `turn` ended early. */
  readonly goOn: (conversation: string, turn: string) => Promise<void>;
}

export interface Writings {
  /** Of the walkthrough on screen. */
  own: Writing;
  /** Of another one that is new to the reader, or of the only one while none is on screen. */
  other: Writing;
  /** Whether `other` is beside one on screen. */
  isBeside: boolean;
  /** Null once all of it is read. */
  unread: Unread | null;
  /**
   * The only way to have anything written: null while something is `unread`, as what there is says
   * what can be asked for, and while one is written already.
   */
  writer: Writer | null;
}

/** What there is to look at, also when it is from before. */
export const readableIn = (found: Found | WalkRead): Walkthrough | null =>
  found.state === "there" ? found.walk : found.state === "none" ? null : found.before;

const NOBODY: AiOwner = { ref: { locator: "none" }, incarnation: null };
const NONE: Writing = { kind: "none" };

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
  if (read.state !== "there") return read;
  const { walk, isReading, readAgain } = read;
  const isBefore =
    its !== null && walk.isOlder !== true && earlierOf(its).includes(walk.conversation);
  if (!isBefore) {
    return {
      ...read,
      standing: standingOf(walk, filter),
      news: standingOf(walk, filter, isNews),
    };
  }
  // It went on in another conversation, so what can be asked of this one says nothing of it now.
  return isReading
    ? { state: "pending", before: walk }
    : { state: "failed", before: walk, error: null, readAgain };
};

/** The conversation that the walkthrough `id` is in now. */
const lastOf = (
  all: readonly AiConversationSummary[],
  id: string | null,
): AiConversationSummary | null => {
  const its = all.filter((one) => walkthroughIdOf(one) === id);
  return its.find((one) => laterThan(its, one.id) === undefined) ?? null;
};

/** The turn that `its` runs, or that `asked` began, which no list has yet. */
const turnOf = (
  its: AiConversationSummary | null,
  asked: AskedState<AiStart> | null,
): AiStarted | null => {
  if (asked?.started) return asked.started;
  return its === null || its.running === null ? null : { conversation: its.id, turn: its.running };
};

/** How it goes with the walkthrough in `its`, of which `found` is known. */
const useWritingOf = (
  its: AiConversationSummary | null,
  found: Found,
  asked: AskedState<AiStart> | null,
): Writing => {
  const { doing, outcome, error, followAgain } = useTurnState(useWalkOwner(), turnOf(its, asked));
  const isKnown = useIsKnown(its);
  if (asked?.started) return { kind: "begun", started: asked.started };
  if (asked !== null && asked.error === null) return { kind: "asking" };
  if (its !== null && its.running !== null && outcome === null) {
    return { kind: "writing", its, found, turn: its.running, doing, error, followAgain };
  }
  if (asked?.error) {
    const { subject } = asked.asked.body;
    if (!isAboutNew(subject)) return { kind: "refused", error: asked.error, subject: ALL };
    // Asked of a conversation that was gone on with meanwhile, it says nothing of what there is now.
    if ("after" in subject && its !== null && subject.after === its.id) {
      return { kind: "refused", error: asked.error, subject: { about: "new", after: its.id } };
    }
  }
  if (its === null) return NONE;
  const ended = outcome ?? its.last ?? "done";
  const isEmpty = found.state === "none";
  if (isEmpty && (isKnown || ended === "stopped")) return NONE;
  return ended === "done"
    ? { kind: "done", its, found }
    : { kind: "early", its, found, outcome: ended };
};

/** The last start of a walkthrough of what is on screen, of all of it or of what is new. */
const useWalkStart = (isNew: boolean): AskedState<AiStart> | null => {
  const owner = useWalkOwner();
  const scope = useUi((state) => state.scope);
  const snapshotId = useSnapshotId(owner?.ref ?? null);
  const start = useLastAiStart(
    owner ?? NOBODY,
    "walkthrough",
    ({ body }) => isAboutNew(body.subject) === isNew && sameScope(body.scope, scope),
  );
  // What was refused of a version that is not shown any more says nothing of this one.
  return start?.error && start.asked.snapshotId !== snapshotId ? null : start;
};

/** Whether the reader closed what they were told of how `its` ended, here or in another window. */
const isKnownIn = (known: readonly string[], its: AiConversationSummary): boolean =>
  isClosed(known, its, "ended") || (its.running === null && !its.isNew);

export const useIsKnown = (its: AiConversationSummary | null): boolean =>
  useUi(({ walkKnown }) => its !== null && isKnownIn(walkKnown, its));

/** Whether it is not known now if there is something in `its`: only reading that says so. */
const isUnsure = ({ running, hasContent }: AiConversationSummary): boolean =>
  running === null && hasContent === undefined;

/**
 * The one of `newer`, the last used first, that is told of beside the walkthrough on screen: the one
 * that runs, or else the newest with something to go to, or that may have it, or whose end the
 * reader does not know yet.
 */
const besideIn = (
  newer: readonly AiConversationSummary[],
  known: readonly string[],
): AiConversationSummary | null =>
  newer.find(({ running }) => running !== null) ??
  newer.find((one) => one.hasContent !== false || (one === newer[0] && !isKnownIn(known, one))) ??
  null;

export const useWritings = (): Writings => {
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const known = useUi((state) => state.walkKnown);
  const { held, since } = useWalkAsk();
  const list = useWalkConversations();
  const canBeAny = useCanBeAsked();
  const all = list.data?.conversations.filter(isOfScope(scope)) ?? [];
  const read = useWalkRead();
  const { walk: shown } = useShownWalk();
  const ownId = held ?? shown?.id ?? null;
  const isBeside = ownId !== null;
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
  const beside = useWalkBeside(isBeside && next !== null ? walkthroughIdOf(next) : null);
  const ofOwn = foundIn(read, its, filter);
  const ofNext = isBeside ? foundIn(beside, next, filter) : ofOwn;
  const own = useWritingOf(its, ofOwn, useWalkStart(true));
  const other = useWritingOf(next, ofNext, useWalkStart(false));
  const isRunning = isUnderWay(own) || isUnderWay(other);
  const reads = next === null ? [ofOwn] : [ofOwn, ofNext];
  const unread = canBeAny ? unreadIn(list, reads, all) : null;
  const isSettled = unread === null && !isRunning;
  // What was refused is asked for again, which waits as every other start does.
  const settled = (writing: Writing): Writing =>
    writing.kind === "refused" && !isSettled ? NONE : writing;
  return {
    own: settled(own),
    other: settled(other),
    isBeside,
    unread,
    writer: isSettled ? WRITER : null,
  };
};

/**
 * What of the `list`, which has `all` of what is on screen, and of `reads` is still to be read, or
 * could not be; null once all of it is.
 */
const unreadIn = (
  list: ReturnType<typeof useWalkConversations>,
  reads: readonly Found[],
  all: readonly AiConversationSummary[],
): Unread | null => {
  const failed = reads.filter((read) => read.state === "failed");
  const isFailed = list.error !== null || failed.length > 0;
  const isPending = list.data === undefined || reads.some(({ state }) => state === "pending");
  if (!isFailed && !isPending) return null;
  return {
    isFailed,
    error: list.error ?? failed.find(({ error }) => error !== null)?.error ?? null,
    isListed: list.data !== undefined && list.error === null,
    readAgain: () => {
      if (list.error !== null || all.some(isUnsure)) void list.refetch();
      for (const read of new Set(failed.map(({ readAgain }) => readAgain))) read();
    },
  };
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
export const failureText = (error: Error | null): string => {
  if (error === null) return "There is more of this walkthrough by now, which was not read.";
  // This one says all of it by itself.
  return isCommitsUnread(error)
    ? error.message
    : `The walkthrough could not be read. ${aiErrorText(error)}`;
};

/* ------------------------------------------------------------ which list the sidebar has */

export const useWalkAsk = (): WalkAsk =>
  useUi(({ walkAsks, scope }) => walkAsks[scope] ?? NOT_ASKED);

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

/** Shows how it went with `its`, with the page left as it is. */
export const showWriting = (its: AiConversationSummary): void => {
  patchWalkAsk(useUi.getState().scope, { isListed: true, revealed: turnKey(its) });
  if (!useUi.getState().sidebarOpen) setSidebarOpen(true);
};

/* ------------------------------------------------------------ which one the reader is in */

/** The conversations over `scope`, as far as they are read. */
const conversationsNow = (scope: string): AiConversationSummary[] => {
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (pr === null || session === undefined) return [];
  const all = aiConversationsNow({ ref: pr, incarnation: incarnationOf(session) });
  return all.filter(isOfScope(scope));
};

/** When the walkthrough `id` was last asked for something, as far as that is read. */
const usedAt = (id: string): number | null =>
  lastOf(conversationsNow(useUi.getState().scope), id)?.usedAt ?? null;

/** The reader is in the walkthrough `id` from now on. */
const stayIn = (id: string): void => {
  keepReadOf(id);
  patchWalkAsk(useUi.getState().scope, { held: id, since: usedAt(id), lost: null });
};

/** The stops that panels were seen at in the view `of`, with what each was then. */
interface LiveStops {
  readonly of: string;
  readonly stops: WeakMap<StopRef, Pick<WalkStop, "kind"> & Pick<Walkthrough, "conversation">>;
}

/**
 * Keeps the reader in the walkthrough whose stop they came to, by whatever way, and takes them out
 * of it once purr has it no more. To be used once in a page.
 */
export const useStayInWalk = (): void => {
  const { held, letGo } = useWalkAsk();
  const { walk, id: read, isPlaceholder } = useShownWalk();
  const id = isPlaceholder ? null : (walk?.id ?? null);
  const panels = useUi((state) => state.panels);
  const scope = useUi((state) => state.scope);
  const lost = useLostWalkthrough();
  const isPast = useUi((state) => id !== null && walkStateIn(state, scope, id)?.isAtEnd === true);
  const live = useRef<LiveStops>({ of: "", stops: new WeakMap() });
  const of = `${useRoutedPr()?.locator ?? ""}\0${scope}`;
  // Before the page is drawn: what a panel or a scope kept can be of a walkthrough that is not this
  // one, with a stop of the same name, or of a stop that is there no more.
  useLayoutEffect(() => {
    if (live.current.of !== of) live.current = { of, stops: new WeakMap() };
    if (isPlaceholder || read === undefined) return;
    const { stops } = live.current;
    const isOther = ({ stop }: PanelState): boolean => stop?.walk !== (held ?? read);
    const isGone = ({ id: panel, path, stop: at }: PanelState): boolean => {
      const stop = stopAt(walk, at);
      if (walk === null || at === undefined) return false;
      const seen = stops.get(at);
      if (stop !== null) {
        const hasFile = path === null || stop.files.some((file) => file.path === path);
        if (hasFile) stops.set(at, { kind: stop.kind, conversation: walk.conversation });
        return !hasFile && seen === undefined;
      }
      // What was new is being told, or was: its page says how that goes.
      if (seen?.kind === "new" && seen.conversation !== walk.conversation) return false;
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
  }, [held, isPlaceholder, walk, read, scope, panels, of, isPast]);
  useEffect(() => {
    // As the panels are after that.
    if (held === null && id !== null && hasStop(useUi.getState().panels)) stayIn(id);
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

/** Whether purr still has something of the walkthrough `id`, although it cannot be shown. */
export const useIsStillKept = (id: string): boolean =>
  useWalkConversations().data?.conversations.some((one) => walkthroughIdOf(one) === id) ?? false;

/** Whether the reader is, or has been, at a stop of the walkthrough `id`. */
export const useHasEntered = (id: string | null): boolean => {
  const { held } = useWalkAsk();
  const { walk: shown } = useShownWalk();
  // A page that is opened at a stop has them there before they go anywhere.
  const isAtStop = useUi(({ panels }) => hasStop(panels));
  return id !== null && (held === id || (isAtStop && shown?.id === id));
};

/* ------------------------------------------------------------ what the reader can do */

/** What is in none of the stops may get one now: that is no place to be at. */
const leaveUnplaced = (): void => {
  const view = walkViewNow();
  const here = stopOfPanel()?.id;
  if (view?.walk.isWriting === true && view.walk.last.some(({ id }) => id === here)) goToEnd(view);
};

/**
 * Has `begin` done. Another window can have begun one, or gone on with what is here: then that is
 * read, and nothing is begun twice.
 */
const beginning = async (begin: () => Promise<unknown>): Promise<void> => {
  const { pr } = useUi.getState();
  try {
    await begin();
    leaveUnplaced();
  } catch (error) {
    if (error instanceof Error && (isViewChanged(error) || isTurnRunning(error))) {
      await rereadAiConversations(pr?.locator);
    }
    throw error;
  }
};

/** The one there is stays on screen until they go to the new one. */
const write = async (subject: WalkSubject): Promise<void> => {
  const { scope, walkAsks } = useUi.getState();
  leaveGoneWalk();
  const shown = walkthroughNow();
  if (shown !== null && (walkAsks[scope]?.held ?? null) === null) stayIn(shown.id);
  // Who asks for what is new needs not be told that there is something.
  if (shown !== null && isAboutNew(subject)) closePush(shown);
  patchWalkAsk(scope, { isListed: true, lost: null });
  try {
    await beginning(() => askForWalkthrough(subject, scope));
  } catch (error) {
    // Any other failure is of the start, which is shown (`useWritings`).
    if (error instanceof NotAskedError) toast(error.message);
    // The one that runs is shown in its place.
    else if (conversationsNow(scope).some(({ running }) => running !== null)) dismissStart(scope);
  }
};

/** Forgets that the last start over `scope` was refused. */
export const dismissStart = (scope: string): void => {
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (pr === null || session === undefined) return;
  dismissAiStart({ ref: pr, incarnation: incarnationOf(session) }, "walkthrough", ({ body }) =>
    sameScope(body.scope, scope),
  );
};

const WRITER: Writer = {
  write,
  goOn: async (conversation, turn) => {
    await beginning(() => keepGoing(conversation, turn));
  },
};

/**
 * Goes to the first stop of `walk`, from whichever walkthrough is on screen. Nothing is left before
 * there is one to go to.
 */
export const goToFirstStop = ({ id }: Walkthrough): void => {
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

/** Shows the files that the filter leaves out, with the reader where they are. */
export const clearFilter = (): void => useUi.setState({ filter: EMPTY_FILE_FILTER });

/** The reader closed what they were told of `its`: that turn is not told of again. */
export const closeNotice = (its: AiConversationSummary, told: Told): void => {
  const { scope, walkAsks } = useUi.getState();
  useUi.setState(({ walkKnown }) => ({ walkKnown: withClosed(walkKnown, its, told) }));
  if (told === "ended" && walkAsks[scope]?.revealed === turnKey(its)) {
    patchWalkAsk(scope, { revealed: null });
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

/** Names what a push made of `walk`: it is told once. */
const pushOf = ({ conversation, revs }: Walkthrough): string =>
  [conversation, revs.left, revs.right].join("\0");

/** Whether the reader has still to be told what a push did to `walk`, which they are in. */
export const useIsPushNews = (walk: Walkthrough | null): boolean => {
  const { held, told } = useWalkAsk();
  if (walk === null) return false;
  const { added = 0, gone = 0, old = 0 } = walk.push ?? {};
  return held === walk.id && added + gone + old > 0 && told !== pushOf(walk);
};

export const closePush = (walk: Walkthrough): void =>
  patchWalkAsk(useUi.getState().scope, { told: pushOf(walk) });

/** The reader knows that the walkthrough they were in is not there. */
export const closeLost = (): void => patchWalkAsk(useUi.getState().scope, { lost: null });

/** Before all of this view's are deleted: their stops are no place to be at. */
export const letGoOfWalk = (): void => {
  setSidebarMode("files");
  const { scope, walkAsks } = useUi.getState();
  patchWalkAsk(scope, { isListed: true, letGo: walkAsks[scope]?.held ?? null });
};

/** They could not be deleted. */
export const keepWalk = (scope: string): void => patchWalkAsk(scope, { letGo: null });
