// The routes one host answers that name no change, as the server reads them before any host is
// ready: which there are, and which paths name a user or a repository of a host. Each is asked
// under the server it is of, as `/api/hosts/<host>/<tail>`, and is written here by its tail. The
// engine of the host has a handler for each.

import { isValidRepoSegment } from "@purr/github-refs";

/** Those whose path names nothing more, by method and tail: the host's sign-in and accounts. */
export const HOST_ROUTES = [
  "POST auth/keychain-retry",
  "POST auth/device",
  "DELETE auth/device",
  "GET auth/gh-accounts",
  "POST auth/gh",
  "POST auth/token",
  "POST auth/identities/activate",
  "POST auth/identities/remove",
  "POST auth/identities/reach-refresh",
  "POST auth/identities/load",
  "POST auth/identities/profile",
  "POST auth/confirm",
  "POST auth/sign-out",
] as const;

export type HostRouteKey = (typeof HOST_ROUTES)[number];

/** `user/:login`: a user's profile. */
export const USER_TAIL = /^user\/([^/]+)$/;

/**
 * `GET repos/:owner/:repo/clone`, `POST …/deepen` and `POST …/cancel`: the history of a
 * repository's clone. Deliberately NOT PR-scoped: this is what the UI polls once a second while a
 * download runs, and a poll must never be able to open a session or start a clone.
 */
export const REPO_CLONE_TAIL = /^repos\/([\w.-]+)\/([\w.-]+)\/clone(\/deepen|\/cancel)?$/;

/** The action a clone's tail names, or null for the plain read. */
export const cloneAction = (tail: string | undefined): "deepen" | "cancel" | null => {
  if (tail === "/deepen") return "deepen";
  if (tail === "/cancel") return "cancel";
  return null;
};

/** `POST storage/clones/:id/deepen` and `/cancel`: the download of one clone in storage. */
export const STORED_CLONE_TAIL = /^storage\/clones\/([^/]+)(\/deepen|\/cancel)$/;

/** `repos/:owner/:repo/<tail>` — repository-level inspection routes. */
export const REPOS_TAIL = /^repos\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

/** The one of `HOST_ROUTES` that `method` on `tail` is, or null for none. */
export const hostRouteKey = (method: string | undefined, tail: string): HostRouteKey | null =>
  HOST_ROUTES.find((route) => route === `${method} ${tail}`) ?? null;

/** Whether `method` on `tail` is a route that names a user, a repository or a stored clone. */
export const isHostPattern = (method: string | undefined, tail: string): boolean => {
  if (method === "GET" && USER_TAIL.test(tail)) return true;
  if (method === "POST" && STORED_CLONE_TAIL.test(tail)) return true;
  if (method !== "GET" && method !== "POST") return false;
  const [clone, owner = "", repo = "", action] = REPO_CLONE_TAIL.exec(tail) ?? [];
  if (clone === undefined) return REPOS_TAIL.test(tail);
  // `GET` reads, `POST …/deepen` and `POST …/cancel` act. A name no repository has is refused as
  // that, whatever is asked of it.
  const named = isValidRepoSegment(owner) && isValidRepoSegment(repo);
  return !named || (method === "POST") === (cloneAction(action) !== null);
};
