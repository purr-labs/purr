import type { Session } from "./review.ts";
import type { PrRef } from "./sessions.ts";
import { legacyKey } from "./providers/github/prKeys.ts";

interface Flight {
  session: Session;
  generation: number;
  head: string;
  pending?: string;
  running: boolean;
}

export const createHeadPrefetch = (deps: {
  sessionFor: (ref: PrRef) => Session | undefined;
  /** The generation of the account `session` is fetched as: a change abandons its prefetch. */
  generation: (session: Session) => number;
  fetch: (session: Session, head: string, stillCurrent: () => boolean) => Promise<void>;
  /** The PR as a log line names it (default: `legacyKey`). */
  prName?: (ref: PrRef) => string;
}) => {
  // startFlight is bound to a captured currency and cannot coalesce the latest head;
  // like fetchQueue, this controller owns that per-session scheduling decision.
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: one prefetch per session and observed head
  const flights = new WeakMap<Session, Flight>();
  return (ref: PrRef, head: string, pollCurrent: () => boolean): void => {
    const session = deps.sessionFor(ref);
    if (
      !pollCurrent() ||
      !session ||
      !session.clone?.managed ||
      session.clone.history !== "full" ||
      !head ||
      head === session.head
    )
      return;
    const gen = deps.generation(session);
    const previous = flights.get(session);
    if (previous && previous.session === session && previous.generation === gen) {
      if (previous.head === head) {
        previous.pending = undefined;
        return;
      }
      if (previous.pending === head) return;
      if (previous.running) {
        previous.pending = head;
        return;
      }
    }
    const flight: Flight = { session, generation: gen, head, running: true };
    flights.set(session, flight);
    const run = (target: string): void => {
      flight.head = target;
      const stillCurrent = () =>
        deps.generation(session) === gen &&
        deps.sessionFor(ref) === session &&
        flights.get(session) === flight;
      void deps
        .fetch(session, target, stillCurrent)
        .catch((error: unknown) => {
          if (stillCurrent())
            console.error(
              `purr: prefetch failed for ${(deps.prName ?? legacyKey)(ref)}: ${error instanceof Error ? error.message : String(error)}`,
            );
          // A failed fetch has not prefetched this head: the next poll that
          // sees it tries again (one poll interval is the backoff).
          if (flight.head === target) flight.head = "";
        })
        .finally(() => {
          if (flights.get(session) !== flight) return;
          const pending = flight.pending;
          flight.pending = undefined;
          if (pending && stillCurrent()) run(pending);
          else flight.running = false;
        });
    };
    run(head);
  };
};
