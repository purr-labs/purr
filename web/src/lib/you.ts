// "You" (spec §4): every login that counts as the user's own on one server.
// The server decides the set (`AuthPayload.you`, present only while two or
// more stored identities can act); with one identity it is the one login the
// surface already names, so court, roles, Waiting on you and the activity dot
// read exactly as before. Pure, so the activity dot (imported by the store)
// can read it.

import type { AuthPayload, PrRefPayload } from "@purr/api-types";
import { sameLogin } from "./author.ts";

/** The empty set: nobody is you (no signed-in viewer). */
export const NO_ONE: readonly string[] = Object.freeze([]);

/** One array per login, so a one-login set is the same array on every call (memo dependencies hold). */
const ONE_LOGIN = new Map<string, readonly string[]>();

/**
 * The server's set when present, else `[viewer]` (or none for null).
 * Referentially stable: the same `auth.you` array (TanStack structural
 * sharing keeps it across refetches) returns itself; the one-login fallback is
 * cached per login, so equal inputs return the same array.
 */
export const youOf = (auth: AuthPayload | undefined, viewer: string | null): readonly string[] => {
  const you = auth?.you;
  if (you !== undefined && you.length > 0) return you;
  if (viewer === null) return NO_ONE;
  let one = ONE_LOGIN.get(viewer);
  if (one === undefined) {
    one = Object.freeze([viewer]);
    ONE_LOGIN.set(viewer, one);
  }
  return one;
};

/** Who counts as you on each server, for a list with PRs of several (`Accounts.you`). */
export type YouByHost = readonly { readonly host: string; readonly you: readonly string[] }[];

/** Who counts as you on the server `on` names, or on the only one if none: stable, as `youOf`'s. */
export const youOn = (byHost: YouByHost, on: { readonly host?: string }): readonly string[] =>
  (on.host === undefined && byHost.length === 1
    ? byHost[0]
    : byHost.find(({ host }) => host === on.host)
  )?.you ?? NO_ONE;

/**
 * Who counts as "you" for `ref`: when `auth.subjects` and `ref.subjectsKey` are both present,
 * the server's subject set for that provider (or `NO_ONE` when the provider declared none);
 * otherwise `youOf(auth, viewer)`. Referentially stable across calls for equal inputs.
 */
export const subjectsFor = (
  auth: AuthPayload | undefined,
  ref: Pick<PrRefPayload, "subjectsKey"> | null | undefined,
  viewer: string | null,
): readonly string[] => {
  const key = ref?.subjectsKey;
  if (auth?.subjects !== undefined && key !== undefined) {
    return auth.subjects[key] ?? NO_ONE;
  }
  return youOf(auth, viewer);
};

/** `sameLogin` against any login in the set; false for an empty set or a null login. */
export const isYou = (login: string | null | undefined, you: readonly string[]): boolean =>
  you.some((own) => sameLogin(own, login));
