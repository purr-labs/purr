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
 * `GET /api/storage/clone/:owner/:repo` and `POST …/deepen`. Deliberately
 * NOT PR-scoped: this is what the UI polls once a second while a download
 * runs, and a poll must never be able to open a session or start a clone.
 */
export const CLONE_PATH = /^\/api\/storage\/clone\/([\w.-]+)\/([\w.-]+)(\/deepen|\/cancel)?$/;

/** The action a clone path's tail names, or null for the plain read. */
export const cloneAction = (tail: string | undefined): "deepen" | "cancel" | null => {
  if (tail === "/deepen") return "deepen";
  if (tail === "/cancel") return "cancel";
  return null;
};

/** `/api/repos/:owner/:repo/<tail>` — repository-level inspection routes. */
export const REPOS_PATH = /^\/api\/repos\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

/** Whether `method` on `pathname` is a route of one host whose path names a user or a repository. */
export const isHostPattern = (method: string | undefined, pathname: string): boolean => {
  if (method === "GET" && USER_PATH.test(pathname)) return true;
  if (method !== "GET" && method !== "POST") return false;
  const [clone, owner = "", repo = "", tail] = CLONE_PATH.exec(pathname) ?? [];
  if (clone === undefined) return REPOS_PATH.test(pathname);
  // `GET` reads, `POST …/deepen` and `POST …/cancel` act. A name no repository has is refused as
  // that, whatever is asked of it.
  const named = isValidRepoSegment(owner) && isValidRepoSegment(repo);
  return !named || (method === "POST") === (cloneAction(tail) !== null);
};
