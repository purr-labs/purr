// The routes one host answers that name no change, as the server reads them before any host is
// ready: which there are, and which paths name a user or a repository of a host. The engine of
// the host has a handler for each.

import { isValidRepoSegment } from "@purr/github-refs";

/** The routes one host answers, by method and path: its sign-in, its connection and its lists. */
export const HOST_ROUTES = [
  "GET /api/auth",
  "POST /api/auth/keychain-retry",
  "POST /api/auth/device",
  "DELETE /api/auth/device",
  "GET /api/auth/gh-accounts",
  "POST /api/auth/gh",
  "POST /api/auth/token",
  "POST /api/auth/identities/activate",
  "POST /api/auth/identities/remove",
  "POST /api/auth/identities/reach-refresh",
  "POST /api/auth/identities/load",
  "POST /api/auth/identities/profile",
  "POST /api/auth/confirm",
  "POST /api/auth/sign-out",
  "GET /api/connectivity",
  "GET /api/prs/recent",
  "GET /api/prs/search",
  "GET /api/prs/browse",
] as const;

export type HostRouteKey = (typeof HOST_ROUTES)[number];

/** `/api/user/:login`: a user's profile. */
export const USER_PATH = /^\/api\/user\/([^/]+)$/;

/**
 * `GET /api/repos/:owner/:repo/clone`, `POST …/deepen` and `POST …/cancel`: the history of a
 * repository's clone. Deliberately NOT PR-scoped: this is what the UI polls once a second while a
 * download runs, and a poll must never be able to open a session or start a clone.
 */
export const REPO_CLONE_PATH = /^\/api\/repos\/([\w.-]+)\/([\w.-]+)\/clone(\/deepen|\/cancel)?$/;

/** The same three by their older path. */
export const CLONE_PATH = /^\/api\/storage\/clone\/([\w.-]+)\/([\w.-]+)(\/deepen|\/cancel)?$/;

/** The action a clone path's tail names, or null for the plain read. */
export const cloneAction = (tail: string | undefined): "deepen" | "cancel" | null => {
  if (tail === "/deepen") return "deepen";
  if (tail === "/cancel") return "cancel";
  return null;
};

/**
 * `POST /api/storage/clones/:id/deepen` and `/cancel`: the download of one clone in storage. No
 * route without a server named: an id says nothing of whose clone it is.
 */
export const STORED_CLONE_PATH = /^\/api\/storage\/clones\/([^/]+)(\/deepen|\/cancel)$/;

/** `/api/repos/:owner/:repo/<tail>` — repository-level inspection routes. */
export const REPOS_PATH = /^\/api\/repos\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

/** Whether `method` on `pathname` is a route of one host whose path names a user or a repository. */
export const isHostPattern = (method: string | undefined, pathname: string): boolean => {
  if (method === "GET" && USER_PATH.test(pathname)) return true;
  if (method !== "GET" && method !== "POST") return false;
  const [clone, owner = "", repo = "", tail] =
    REPO_CLONE_PATH.exec(pathname) ?? CLONE_PATH.exec(pathname) ?? [];
  if (clone === undefined) return REPOS_PATH.test(pathname);
  // `GET` reads, `POST …/deepen` and `POST …/cancel` act. A name no repository has is refused as
  // that, whatever is asked of it.
  const named = isValidRepoSegment(owner) && isValidRepoSegment(repo);
  return !named || (method === "POST") === (cloneAction(tail) !== null);
};

/**
 * The route `method` on `/api/hosts/<host>/<tail>` is, or null for none: the one that has
 * `pathname` without a server named, with its `key` unless that path names a user or a repository.
 * Only a server's sign-in and accounts, its users, its repositories and its clones in storage are
 * found so: each other route of one host says what it is of in another way.
 */
export const hostTailRoute = (
  method: string | undefined,
  tail: string,
): { readonly pathname: string; readonly key?: HostRouteKey } | null => {
  const pathname = `/api/${tail}`;
  if (tail.startsWith("auth/")) {
    const key = HOST_ROUTES.find((route) => route === `${method} ${pathname}`);
    return key === undefined ? null : { pathname, key };
  }
  if (method === "POST" && STORED_CLONE_PATH.test(pathname)) return { pathname };
  const named = tail.startsWith("user/") || tail.startsWith("repos/");
  return named && isHostPattern(method, pathname) ? { pathname } : null;
};
