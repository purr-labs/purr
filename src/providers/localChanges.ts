// The changes a local provider serves, registered with the server before any request names
// them. Which provider serves a PR is decided from this registration alone, at the request's
// entry and before any identity is chosen: a registered address is the local provider's, and
// every other is GitHub's. Nothing about a request (its order, a live session, a header) moves
// that decision.

import type { PrRef } from "@purr/github-refs";
import { refKey } from "../processStamps.ts";
import type { Session } from "../review.ts";

/** One change a local provider serves. */
export interface LocalChange {
  /** Builds the change's session with its provider's own fetch: no identity, lease or token. */
  open: () => Promise<Session>;
}

/** The registered local changes, keyed by `refKey` of the address requests name them by. */
export type LocalChanges = ReadonlyMap<string, LocalChange>;

/**
 * The local change registered at `ref`, or undefined when GitHub serves it: the one decision of
 * which provider serves a PR, for the server's requests and pre-opens and the terminal commands.
 */
export const localChangeAt = (changes: LocalChanges, ref: PrRef): LocalChange | undefined =>
  changes.get(refKey(ref));
