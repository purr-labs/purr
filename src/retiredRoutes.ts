// The paths a page from before purr knew several servers asked: none says which server it is of.
// Every one is answered as out of date, so a page still open from then says to reload it.
//
// Each was replaced: `boot` by `/api/launch`; `auth` and `connectivity` by `/api/hosts`;
// `auth/…`, `user/…` and `repos/…` by the same under `/api/hosts/<host>/`; `storage/clone/…` by
// `/api/hosts/<host>/repos/<owner>/<repo>/clone…`; the lists by `/api/lists/…`; `storage/gc` by
// `/api/storage/cleanup`.

// oxlint-disable-next-line purr/no-adhoc-state -- constant: the retired paths that name nothing more
const RETIRED_PATHS: ReadonlySet<string> = new Set([
  "/api/boot",
  "/api/auth",
  "/api/auth/keychain-retry",
  "/api/auth/device",
  "/api/auth/gh-accounts",
  "/api/auth/gh",
  "/api/auth/token",
  "/api/auth/identities/activate",
  "/api/auth/identities/remove",
  "/api/auth/identities/reach-refresh",
  "/api/auth/identities/load",
  "/api/auth/identities/profile",
  "/api/auth/confirm",
  "/api/auth/sign-out",
  "/api/connectivity",
  "/api/prs/browse",
  "/api/prs/search",
  "/api/prs/recent",
  "/api/prs/identity",
  "/api/activity",
  "/api/storage/gc",
]);

const RETIRED_PATTERNS: readonly RegExp[] = [
  /^\/api\/user\/[^/]+$/,
  /^\/api\/repos\/[\w.-]+\/[\w.-]+\/.+$/,
  /^\/api\/storage\/clone\/[\w.-]+\/[\w.-]+(?:\/deepen|\/cancel)?$/,
];

/** Whether `pathname` is one of them, whatever is asked of it. */
export const isRetiredPath = (pathname: string): boolean =>
  RETIRED_PATHS.has(pathname) || RETIRED_PATTERNS.some((pattern) => pattern.test(pathname));
