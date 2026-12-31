// Having a walkthrough written: how that goes, as its conversation says, and what the reader can do
// about it. Nothing here moves them: a walkthrough is there to go to once it has a stop, and until
// they do, what they read stays.
import type { AiConversationSummary, AiOutcome, AiStarted } from "@purr/api-types";
import { useState } from "react";

import { openFolderView } from "./actions.ts";
import { askForWalkthrough, keepGoing, WALKTHROUGH } from "./ask.ts";
import { sameScope } from "./lib/scope.ts";
import { pageSecret } from "./lib/pageSecret.ts";
import { activePanelStop } from "./lib/panels.ts";
import { NOT_ASKED, type WalkAsk, type WalkState } from "./lib/walkState.ts";
import {
  NotAskedError,
  useAiConversations,
  useLastAiStart,
  useTurnState,
  type AiOwner,
  type TurnState,
} from "./queries/ai.ts";
import { useRoutedPr, useSessionIncarnation, useSnapshotId } from "./queries/session.ts";
import {
  holdWalkthrough,
  useLastWalkthrough,
  useWalkthrough,
  walkOf,
  walkthroughNow,
} from "./queries/walkthrough.ts";
import { stopOfPanel } from "./shownStop.ts";
import { patchWalk, patchWalkAsk, toast, useUi } from "./store.ts";
import {
  goToEnd,
  goToStep,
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

interface Written {
  /** The conversation it is written in. */
  its: AiConversationSummary;
  /** Whether there is a stop to go to. */
  hasStop: boolean;
}

/** How it goes with the last walkthrough asked for of what is on screen. */
export type Writing =
  /** None was, or it was stopped before there was anything of it. */
  | { kind: "none" }
  /** Whether one was is still to be read, or could not be. */
  | { kind: "unread"; error: Error | null; readAgain: () => void }
  | { kind: "asking" }
  /** It was not begun. */
  | { kind: "refused"; error: Error; subject: unknown }
  | (Written & {
      kind: "writing";
      turn: string;
      doing: TurnState["doing"];
      /** Why it is not followed any more; it may still be written. */
      error: Error | null;
      followAgain: () => void;
    })
  /** It ended before it was finished. */
  | (Written & { kind: "early"; outcome: Exclude<AiOutcome, "done"> })
  | (Written & { kind: "done" });

const NOBODY: AiOwner = { ref: { locator: "none" }, incarnation: null };

export const useWriting = (): Writing => {
  const owner = useWalkOwner();
  const scope = useUi((state) => state.scope);
  const snapshotId = useSnapshotId(owner?.ref ?? null);
  const list = useAiConversations(WALKTHROUGH, owner?.ref ?? null, owner?.incarnation);
  const started = useLastAiStart(owner ?? NOBODY, "walkthrough");
  const asked = started !== null && sameScope(started.asked.body.scope, scope) ? started : null;
  const its = list.data?.conversations.findLast(isOfScope(scope)) ?? null;
  const walk = useLastWalkthrough();
  const { doing, outcome, error, followAgain } = useTurnState(
    owner,
    its === null || its.running === null ? null : { conversation: its.id, turn: its.running },
  );
  if (asked?.error === null) return { kind: "asking" };
  const hasStop = its !== null && walk?.conversation === its.id;
  if (its !== null && its.running !== null && outcome === null) {
    return { kind: "writing", its, hasStop, turn: its.running, doing, error, followAgain };
  }
  // What was refused of a version that is not shown any more says nothing of this one.
  if (asked !== null && asked.error !== null && asked.asked.snapshotId === snapshotId) {
    return { kind: "refused", error: asked.error, subject: asked.asked.body.subject };
  }
  if (its === null) {
    return list.isPending && list.isEnabled
      ? { kind: "unread", error: list.error, readAgain: () => void list.refetch() }
      : { kind: "none" };
  }
  const ended = outcome ?? its.last ?? "done";
  if (ended === "done") return { kind: "done", its, hasStop };
  if (ended === "stopped" && !hasStop) return { kind: "none" };
  return { kind: "early", its, hasStop, outcome: ended };
};

/** The walkthroughs that were asked for of what is on screen, by their conversations. */
export const useWalkConversations = (): readonly AiConversationSummary[] => {
  const owner = useWalkOwner();
  const scope = useUi((state) => state.scope);
  const { data } = useAiConversations(WALKTHROUGH, owner?.ref ?? null, owner?.incarnation);
  return data?.conversations.filter(isOfScope(scope)) ?? [];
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

/**
 * Out of a walkthrough that is gone, as when it was deleted while the page was closed. Else the page
 * would jump to a stop of the next one, once that has one of the same id.
 */
const leaveGoneWalk = (): void => {
  if (walkthroughNow() !== null) return;
  const { scope, walks } = useUi.getState();
  const known = walks[scope];
  if (known !== undefined) patchWalk(scope, known.conversation, { mode: "files" });
  if (stopOfPanel() !== undefined) openFolderView("");
};

export const pickSidebar = (mode: WalkState["mode"]): void => {
  if (mode === "files") leaveGoneWalk();
  patchWalkAsk(useUi.getState().scope, { isListed: mode === "walk" });
  setSidebarMode(mode);
};

/** Shows how it goes, with the page left as it is. */
export const showWriting = (): void => patchWalkAsk(useUi.getState().scope, { isListed: true });

/* ------------------------------------------------------------ what the reader can do */

/** What a walkthrough of all of a view is asked for with. */
export const ALL = { about: "all" } as const;

/** Has one written about `subject`, of what is on screen. The one there is stays until they go to the new one. */
export const writeWalkthrough = async (subject: unknown): Promise<void> => {
  const { scope } = useUi.getState();
  leaveGoneWalk();
  holdWalkthrough();
  patchWalkAsk(scope, { isListed: true, closed: null });
  try {
    await askForWalkthrough(subject, scope);
  } catch (error) {
    // Any other failure is of the start, which is shown (`useWriting`).
    if (error instanceof NotAskedError) toast(error.message);
  }
};

/** Has it go on where it ended early. */
export const continueWriting = async (conversation: string, turn: string): Promise<AiStarted> => {
  const started = await keepGoing(conversation, turn);
  const view = walkViewNow();
  const here = stopOfPanel();
  // What is in none of its stops may get one now: that is no place to be at.
  if (view?.walk.isWriting === true && view.walk.last.some(({ id }) => id === here)) goToEnd(view);
  return started;
};

/** Goes to the first stop of the walkthrough `conversation` wrote, from whichever is on screen. */
export const goToFirstStop = (conversation: string): void => {
  patchWalkAsk(useUi.getState().scope, { held: null, closed: conversation });
  if (walkthroughNow()?.conversation !== conversation) return;
  const first = walkViewNow()?.steps[0];
  if (first !== undefined) goToStep(first.id);
};

/** Whether another walkthrough than the one `conversation` writes is on screen. */
export const useIsOtherShown = (conversation: string): boolean => {
  const shown = walkOf(useWalkthrough().data);
  return shown !== null && shown.conversation !== conversation;
};

export const closeNotice = (conversation: string): void =>
  patchWalkAsk(useUi.getState().scope, { closed: conversation });

/** Whether the reader is, or has been, at a stop of the walkthrough `conversation` wrote. */
export const useHasEntered = (conversation: string): boolean => {
  const shown = walkOf(useWalkthrough().data);
  // A page that is opened at a stop has them there before they go anywhere.
  const isAtStop = useUi(({ panels }) => activePanelStop(panels) !== null);
  const isThere = isAtStop && shown?.conversation === conversation;
  const [hasBeen, setHasBeen] = useState(isThere);
  if (isThere && !hasBeen) setHasBeen(true);
  const hasPath = useUi(({ walks, scope }) => {
    const known = walks[scope];
    return known?.conversation === conversation && known.path !== null;
  });
  return hasPath || isThere || hasBeen;
};

/** Before all of this view's are deleted: their stops are no place to be at. */
export const leaveWalkthrough = (): void => {
  setSidebarMode("files");
  patchWalkAsk(useUi.getState().scope, { isListed: true, held: null });
};
