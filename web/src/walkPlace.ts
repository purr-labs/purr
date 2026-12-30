// The place a reader left the path of a walkthrough at, kept to the line until they are back.
import { stopOfPanel, walkNow } from "./shownStop.ts";
import { patchWalk, useUi } from "./store.ts";
import { stepId, stopById } from "./lib/walkPath.ts";
import type { WalkState } from "./lib/walkState.ts";
import type { Place } from "./lib/visitList.ts";

/** What is known of the walkthrough of `scope` that is on screen, or was; null before any. */
export const walkStateOf = (scope: string): WalkState | null =>
  useUi.getState().walks[scope] ?? null;

/** The step the reader is at in the active panel (`WalkStep.id`); null when it shows no stop. */
export const stepHere = (): string | null => {
  const id = stopOfPanel();
  const { path } = useUi.getState();
  const walk = id === undefined ? null : walkNow();
  const stop = walk === null || id === undefined ? null : stopById(walk, id);
  return stop === null || path === null ? null : stepId(stop, path);
};

/** Where a jump starts from, while the reader is on a stop. */
export interface Leaving {
  readonly scope: string;
  readonly conversation: string;
  readonly step: string;
  readonly at: Place;
}

/** To be asked before anything on screen changes, with the reader's place as it is then. */
export const leavingFrom = (at: Place | null): Leaving | null => {
  const step = stepHere();
  const walk = step === null ? null : walkNow();
  return at === null || step === null || walk === null
    ? null
    : { scope: useUi.getState().scope, conversation: walk.conversation, step, at };
};

/**
 * Notes where a jump went, once the store says so. The first one off the path keeps the place it
 * left from, also inside one step; the next ones leave that place alone, and one that ends at the
 * start of its step has come back by itself (`isStart`).
 */
export const noteJump = (left: Leaving | null, isStart: boolean): void => {
  const { scope } = useUi.getState();
  const walk = walkNow();
  const here = stepHere();
  const state = walk === null ? null : walkStateOf(scope);
  if (walk !== null && state?.conversation === walk.conversation) {
    if (state.isAtEnd) patchWalk(scope, walk.conversation, { isAtEnd: false });
    if (state.place !== null && state.place.step === here && isStart) {
      patchWalk(scope, walk.conversation, { place: null });
      return;
    }
  }
  if (left === null || walkStateOf(left.scope)?.place) return;
  if (left.scope === scope && left.step === here && isStart) return;
  patchWalk(left.scope, left.conversation, {
    mode: "walk",
    path: walkStateOf(left.scope)?.path ?? left.step,
    place: { step: left.step, at: left.at },
  });
};
