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
} from "@purr/api-types";
import { useEffect, useLayoutEffect } from "react";

import { openFolderView, refresh } from "./actions.ts";
import { incarnationOf } from "./api.ts";
import { askForWalkthrough, keepGoing, WALKTHROUGH } from "./ask.ts";
import { compilePathFilter, EMPTY_FILE_FILTER, type ActiveFileFilter } from "./lib/files.ts";
import { sameScope } from "./lib/scope.ts";
import { pageSecret } from "./lib/pageSecret.ts";
import { endOf, knownOf, withKnown } from "./lib/walkKnown.ts";
import { hasStop, leaveStops, type PanelState } from "./lib/panels.ts";
import { stepsOf, type WalkStep } from "./lib/walkPath.ts";
import { NOT_ASKED, type WalkAsk, type WalkState } from "./lib/walkState.ts";
import { navMutate } from "./navTransaction.ts";
import { cachedSession } from "./queries.ts";
import {
  aiConversationsNow,
  aiErrorText,
  isCommitsUnread,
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
  NOT_READ,
  useLostWalkthrough,
  useShownWalk,
  useWalkRead,
  useWalkBeside,
  useWalksBeside,
  walkthroughById,
  walkthroughNow,
  type WalkRead,
} from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import { stopNow, stopOfPanel } from "./shownStop.ts";
import { leavePanelStops, patchWalk, patchWalkAsk, setSidebarOpen, toast, useUi } from "./store.ts";
import {
  goToEnd,
  goToStep,
  openNews,
  setSidebarMode,
  useIsWalking,
  useWalkView,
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
  /** None was asked for, or it was stopped before there was anything of it. */
  | { kind: "none" }
  /** Whether one was is still to be read, or could not be. */
  | {
      kind: "unread";
      /** Whether the list of them was read, which then has none. */
      isListed: boolean;
      error: Error | null;
      readAgain: () => void;
    }
  | { kind: "asking" }
  /** It was not begun. */
  | { kind: "refused"; error: Error; subject: WalkSubject }
  /** It was begun, and could not be read since. */
  | { kind: "begun"; started: AiStarted; error: Error | null; readAgain: () => void }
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

export interface Writings {
  /** Of the walkthrough on screen. */
  own: Writing;
  /** Of another one that is new to the reader, or of the only one while none is on screen. */
  other: Writing;
  /** Whether `other` is beside one on screen. */
  isBeside: boolean;
}

/** What there is to look at, also when it is from before. */
export const readableIn = (found: Found | WalkRead): Walkthrough | null =>
  found.state === "there" ? found.walk : found.state === "none" ? null : found.before;

/** Whether nothing can be asked for yet, as what there is could not be read, or is still to be. */
export const isUnsettled = (writing: Writing): boolean =>
  writing.kind === "unread" || ("found" in writing && isUnread(writing.found));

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

const isUnread = ({ state }: Found | WalkRead): boolean =>
  state === "pending" || state === "failed";

/** That it is still to be read whether there is one, or could not be; null once it was. */
const unreadIn = (
  list: ReturnType<typeof useWalkConversations>,
  read: WalkRead,
): Extract<Writing, { kind: "unread" }> | null => {
  const isListed = list.data !== undefined;
  if (isListed && list.error === null && !isUnread(read)) return null;
  return {
    kind: "unread",
    isListed,
    error: list.error ?? (read.state === "failed" ? read.error : null),
    readAgain: () => {
      if (list.error !== null) void list.refetch();
      if (read.state === "failed") read.readAgain();
    },
  };
};

/**
 * How it goes with the walkthrough in `its`, of which `read` is known. A read that is to come or that
 * failed goes before all that can be started: only a settled answer says that there is nothing yet.
 * `read` is null when nobody asks whether there is one.
 */
const useWritingOf = (
  its: AiConversationSummary | null,
  read: WalkRead | null,
  asked: AskedState<AiStart> | null,
): Writing => {
  const owner = useWalkOwner();
  const filter = useUi((state) => state.filter);
  const canBeAny = useCanBeAsked();
  const list = useWalkConversations();
  const turn = turnOf(its, asked);
  const { doing, outcome, error, followAgain } = useTurnState(owner, turn);
  if (asked?.started) {
    const { error: why, refetch } = list;
    const readAgain = (): void => void refetch();
    return { kind: "begun", started: asked.started, error: why, readAgain };
  }
  if (asked !== null && asked.error === null) return { kind: "asking" };
  if (its === null) {
    const unread = read === null || !canBeAny ? null : unreadIn(list, read);
    if (unread !== null) return unread;
    // What was asked of a conversation that is not there any more says nothing of what is.
    return asked === null || isAboutNew(asked.asked.body.subject)
      ? NONE
      : { kind: "refused", error: asked.error!, subject: ALL };
  }
  const answer = foundIn(read ?? NOT_READ, its, filter);
  // Of one that ended the list says so: what is not in one that was not read again can have come since.
  const isStale = answer.state === "none" && list.error !== null && outcome === null;
  const found: Found = isStale
    ? { state: "failed", before: null, error: list.error, readAgain: () => void list.refetch() }
    : answer;
  if (its.running !== null && outcome === null) {
    return { kind: "writing", its, found, turn: its.running, doing, error, followAgain };
  }
  if (asked?.error && !isUnread(found)) {
    const { subject } = asked.asked.body;
    if (!isAboutNew(subject)) return { kind: "refused", error: asked.error, subject: ALL };
    // Asked of a conversation that was gone on with meanwhile, it says nothing of what there is now.
    if ("after" in subject && subject.after === its.id) {
      return { kind: "refused", error: asked.error, subject: { about: "new", after: its.id } };
    }
  }
  const ended = outcome ?? its.last ?? "done";
  if (ended === "done") return { kind: "done", its, found };
  if (ended === "stopped" && found.state === "none") return NONE;
  return { kind: "early", its, found, outcome: ended };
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

interface Beside {
  its: AiConversationSummary | null;
  read: WalkRead;
}

const NO_ONE: Beside = { its: null, read: NOT_READ };

/**
 * The one of `newer`, the last used first, that is to be told of beside the walkthrough on screen.
 * The last one is told of until the reader knows how it ended. After that, and of those before it,
 * one says nothing more that ended with nothing to go to: the next one is told of, which can still
 * run, or have stops, or be one that could not be read.
 */
const useBeside = (newer: readonly AiConversationSummary[]): Beside => {
  const known = useUi((state) => state.walkKnown);
  const isOver = (one: AiConversationSummary): boolean =>
    one.running === null && (one.id !== newer[0]?.id || !one.isNew || knownOf(known, one) !== null);
  const [last = null, ...earlier] = newer.filter((one) => knownOf(known, one)?.isEmpty !== true);
  const read = useWalkBeside(last === null ? null : walkthroughIdOf(last));
  const isPassed = (one: AiConversationSummary, its: WalkRead | undefined): boolean =>
    isOver(one) && its?.state === "none";
  const more = last !== null && isPassed(last, read) ? earlier : NO_OTHERS;
  const reads = useWalksBeside(more.map(walkthroughIdOf));
  if (last === null) return NO_ONE;
  const all: Beside[] = [
    { its: last, read },
    ...more.map((one, at) => ({ its: one, read: reads[at] ?? NOT_READ })),
  ];
  const next = all.find((one) => one.its !== null && !isPassed(one.its, one.read));
  if (next === undefined || next.its === null) return NO_ONE;
  // What is in it is known in a moment: there may be nothing to say.
  const isToCome = next.read.state === "pending" && next.read.before === null;
  return isOver(next.its) && isToCome ? NO_ONE : next;
};

const NO_OTHERS: readonly AiConversationSummary[] = [];

export const useWritings = (): Writings => {
  const scope = useUi((state) => state.scope);
  const { held, since } = useWalkAsk();
  const all = useWalkConversations().data?.conversations.filter(isOfScope(scope)) ?? [];
  const read = useWalkRead();
  const { walk: shown } = useShownWalk();
  const ownId = held ?? shown?.id ?? null;
  const its = lastOf(all, ownId);
  const seenAt = (held === null ? null : since) ?? its?.usedAt ?? null;
  // Which one was used last says which is told of; where each is now, its line does.
  const newer = all
    .filter(
      (one) =>
        walkthroughIdOf(one) !== ownId &&
        laterThan(all, one.id) === undefined &&
        (seenAt === null || one.usedAt > seenAt),
    )
    .toReversed();
  const isBeside = ownId !== null;
  const beside = useBeside(isBeside ? newer : NO_OTHERS);
  const own = useWritingOf(its, isBeside ? read : null, useWalkStart(true));
  const other = useWritingOf(
    isBeside ? beside.its : (newer[0] ?? null),
    isBeside ? (beside.its === null ? null : beside.read) : read,
    useWalkStart(false),
  );
  // Another one is not begun either before it is known what there is of this one.
  const isHeldBack = other.kind === "refused" && isUnsettled(own);
  return { own, other: isHeldBack ? NONE : other, isBeside };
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
  patchWalkAsk(useUi.getState().scope, { isListed: true, revealed: endOf(its) });
  if (!useUi.getState().sidebarOpen) setSidebarOpen(true);
};

/* ------------------------------------------------------------ which one the reader is in */

/** The conversations of what is on screen, as far as they are read. */
const conversationsNow = (): AiConversationSummary[] => {
  const { pr, scope } = useUi.getState();
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (pr === null || session === undefined) return [];
  const all = aiConversationsNow({ ref: pr, incarnation: incarnationOf(session) });
  return all.filter(isOfScope(scope));
};

/** When the walkthrough `id` was last asked for something, as far as that is read. */
const usedAt = (id: string): number | null => lastOf(conversationsNow(), id)?.usedAt ?? null;

/** The reader is in the walkthrough `id` from now on. */
const stayIn = (id: string): void => {
  keepReadOf(id);
  patchWalkAsk(useUi.getState().scope, { held: id, since: usedAt(id), lost: null });
};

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
  // Before the page is drawn: what a panel or a scope kept can be of a walkthrough that is not this
  // one, with a stop of the same name.
  useLayoutEffect(() => {
    if (isPlaceholder) return;
    const isOther = ({ path, stop }: PanelState): boolean =>
      held === null ? stopNow({ scope, path, stop }) === undefined : stop?.walk !== held;
    // A jump that is under way is not over with that.
    if (leaveStops(panels, isOther) !== panels) navMutate(() => leavePanelStops(isOther));
  }, [held, isPlaceholder, walk, read, scope, panels]);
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

/** Has one written about `subject`, of what is on screen. The one there is stays until they go to the new one. */
export const writeWalkthrough = async (subject: WalkSubject): Promise<void> => {
  const { scope, walkAsks, pr } = useUi.getState();
  leaveGoneWalk();
  const shown = walkthroughNow();
  if (shown !== null && (walkAsks[scope]?.held ?? null) === null) stayIn(shown.id);
  patchWalkAsk(scope, { isListed: true, lost: null });
  try {
    await askForWalkthrough(subject, scope);
    leaveUnplaced();
  } catch (error) {
    // Any other failure is of the start, which is shown (`useWritings`).
    if (error instanceof NotAskedError) toast(error.message);
    // Another window can have gone on with it: what it began is read, and nothing begun twice.
    else if (error instanceof Error && isViewChanged(error))
      void rereadAiConversations(pr?.locator);
  }
};

/** Has it go on where it ended early. */
export const continueWriting = async (conversation: string, turn: string): Promise<AiStarted> => {
  const started = await keepGoing(conversation, turn);
  leaveUnplaced();
  return started;
};

/**
 * Goes to the first stop of `walk`, from whichever walkthrough is on screen. Nothing is left before
 * there is one to go to.
 */
export const goToFirstStop = ({ id, conversation }: Walkthrough): void => {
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
  const its = conversationsNow().find((one) => one.id === conversation);
  if (its !== undefined) closeNotice(its);
  goToStep(first.id);
};

/** Shows the files that the filter leaves out, with the reader where they are. */
export const clearFilter = (): void => useUi.setState({ filter: EMPTY_FILE_FILTER });

/**
 * The reader knows how it goes in `its`: they are not told of it again, and purr is told once it
 * ended (`useUntoldEnds`). With nothing to go to in it (`isEmpty`), it says nothing any more either.
 */
export const closeNotice = (its: AiConversationSummary, isEmpty = false): void =>
  useUi.setState(({ walkKnown }) => ({ walkKnown: withKnown(walkKnown, its, isEmpty) }));

/** Whether the reader knows how it goes in `its`. */
export const useIsKnown = (its: AiConversationSummary): boolean =>
  useUi(({ walkKnown }) => knownOf(walkKnown, its) !== null);

/** Those that ended as the reader knows, and purr does not yet. */
export const useUntoldEnds = (): AiConversationSummary[] => {
  const known = useUi((state) => state.walkKnown);
  const { data, error } = useWalkConversations();
  // A list that could not be read again may still have it as one that runs.
  const isUntold = ({ isNew, running }: AiConversationSummary): boolean =>
    isNew || (error !== null && running !== null);
  return data?.conversations.filter((one) => isUntold(one) && knownOf(known, one) !== null) ?? [];
};

/** Goes to what a push brought, once it is told: a jump, that keeps the place it left. */
export const goToNews = (its: AiConversationSummary): void => {
  closeNotice(its);
  openNews();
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

/** Has what is new in `walk` told, after all that the reader has: they stay where they are. */
export const writeWhatIsNew = (walk: Walkthrough): void => {
  closePush(walk);
  void writeWalkthrough({ about: "new", after: walk.conversation });
};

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
