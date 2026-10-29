// The generation of a session's history as identity sees it. It advances
// when history availability changes — the clone's history completes, a
// fetch brings objects a lookup lacked, commit shapes are invalidated — and
// every cache derived from identity or from line maps git could not read
// records the generation it was computed at (spec F6).

import type { Session } from "./review.ts";

// oxlint-disable-next-line purr/no-adhoc-state -- index: session history generation
const generations = new WeakMap<object, number>();

/** The session's current history generation (0 until it first advances). */
export const historyGeneration = (session: Session | object): number =>
  generations.get(session) ?? 0;

/** Advances the session's history generation. */
export const advanceHistoryGeneration = (session: Session | object): void => {
  generations.set(session, historyGeneration(session) + 1);
};
