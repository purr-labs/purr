// The changes a local provider serves, registered with the server before any request names
// them. Which provider serves a PR is decided from this registration alone, at the request's
// entry and before any identity is chosen: a registered address is the local provider's, and
// every other is GitHub's. Nothing about a request (its order, a live session, a header) moves
// that decision.

import type { Session } from "../review.ts";

/** One change a local provider serves. */
export interface LocalChange {
  /** Builds the change's session with its provider's own fetch: no identity, lease or token. */
  open: () => Promise<Session>;
}

/** The registered local changes, keyed by `refKey` of the address requests name them by. */
export type LocalChanges = ReadonlyMap<string, LocalChange>;
