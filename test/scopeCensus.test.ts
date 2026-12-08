// The scope census: every server read derived from a PR (a profile shown on it, its repository's
// files, an image in its text, its detached clone reads) has a route under the PR's path, served
// by the PR's existing binding. Every global route the server declares is classified here, so a
// new one cannot land without saying whether it reads for a PR; and each PR-derived read's
// scoped route, asked for a PR with no binding, is refused and binds nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startWith } from "./helpers/multiAccountServer.ts";

/**
 * Every global route, as the server declares it: a `"<METHOD> /api/…"` route key, or a
 * `…_PATH` pattern over `/api/…`.
 */
const declaredGlobalRoutes = (): string[] => {
  const source = readFileSync(join(import.meta.dirname, "../src/server.ts"), "utf8");
  const keys = [...source.matchAll(/"((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^"]*)"/g)].map(
    (match) => match[1] ?? "",
  );
  const patterns = [...source.matchAll(/^const (\w+_PATH) = \/\^\\\/api\\\//gm)].map(
    (match) => match[1] ?? "",
  );
  return [...new Set([...keys, ...patterns])].toSorted();
};

/** A global read derived from a PR, and the scoped tails (under `/api/pr/<change>/`) serving it. */
const PR_DERIVED: Record<string, readonly string[]> = {
  "GET /api/asset-proxy": ["GET asset/<token>", "POST asset-urls"],
  USER_PATH: ["GET user/<login>"],
  REPOS_PATH: ["GET repo/<owner>/<repo>/<tail>", "POST repo/<owner>/<repo>/<tail>"],
};

/** Every other global route, and why it reads nothing for one PR. */
const NOT_PR_DERIVED: Record<string, string> = {
  "DELETE /api/auth/device": "account",
  "GET /api/auth": "account",
  "GET /api/auth/gh-accounts": "account",
  "POST /api/auth/confirm": "account",
  "POST /api/auth/device": "account",
  "POST /api/auth/gh": "account",
  "POST /api/auth/identities/activate": "account",
  "POST /api/auth/identities/load": "account",
  "POST /api/auth/identities/profile": "account: an identity's own profile",
  "POST /api/auth/identities/reach-refresh": "account",
  "POST /api/auth/identities/remove": "account",
  "POST /api/auth/keychain-retry": "account",
  "POST /api/auth/sign-out": "account",
  "POST /api/auth/token": "account",
  "GET /api/boot": "the app's start",
  "GET /api/connectivity": "the app's network state",
  "GET /api/events": "the event stream; each event names its change",
  "GET /api/activity": "a list: each entry answers by its own change",
  "GET /api/prs/identity": "a list: each entry answers by its own change",
  "GET /api/prs/browse": "a list across PRs",
  "GET /api/prs/recent": "a list across PRs",
  "GET /api/prs/search": "a list across PRs",
  "POST /api/pr/open": "names a change; reads none of it",
  "POST /api/prs/resolve": "names a change; reads none of it",
  "PUT /api/presence": "the windows' tabs",
  "GET /api/storage": "storage on disk",
  "POST /api/storage/gc": "storage on disk",
  "POST /api/storage/import": "storage on disk",
  "PUT /api/storage/policy": "storage on disk",
  CLONE_PATH: "storage on disk: a repository's clone",
  "GET /api/ui-state": "app state",
  "PUT /api/ui-state/global": "app state",
  "PUT /api/ui-state/session": "app state",
  "GET /api/usage": "usage reporting",
  "PUT /api/usage": "usage reporting",
  "POST /api/usage/notice": "usage reporting",
  "GET /api/whitespace-mode": "app state",
  "PUT /api/whitespace-mode": "app state",
};

void test("every global route is classified: a PR-derived read names its scoped route", () => {
  assert.deepEqual(
    declaredGlobalRoutes(),
    [...Object.keys(PR_DERIVED), ...Object.keys(NOT_PR_DERIVED)].toSorted(),
    "a global route was added or removed: classify it here, with a scoped route if it reads for a PR",
  );
});

void test("each PR-derived read's scoped route refuses a PR with no binding, and binds nothing", async (t) => {
  const s = await startWith(t, "purr-scope-census-", {});
  const rev = s.head.oid;
  /** One request per scoped route in `PR_DERIVED`, then the PR's detached clone reads. */
  const requests: Record<string, [string, RequestInit?]> = {
    "GET asset/<token>": [`${s.pr}/asset/e30.e30`],
    "POST asset-urls": [
      `${s.pr}/asset-urls`,
      {
        method: "POST",
        body: JSON.stringify({ incarnation: "unbound", urls: ["https://x/a.png"] }),
      },
    ],
    "GET user/<login>": [`${s.pr}/user/octocat`],
    "GET repo/<owner>/<repo>/<tail>": [`${s.pr}/repo/octo/smoke/blob?path=file.txt&rev=${rev}`],
    "POST repo/<owner>/<repo>/<tail>": [
      `${s.pr}/repo/octo/smoke/highlight/bulk`,
      { method: "POST", body: JSON.stringify({ files: [] }) },
    ],
    "GET raw": [`${s.pr}/raw?path=file.txt&rev=${rev}`],
    "GET line-history": [`${s.pr}/line-history?path=file.txt&rev=${rev}&line=2&side=RIGHT`],
  };
  assert.deepEqual(
    Object.keys(requests).toSorted(),
    [...Object.values(PR_DERIVED).flat(), "GET raw", "GET line-history"].toSorted(),
  );
  const before = s.gh.requests().length;
  for (const [route, [url, init]] of Object.entries(requests)) {
    const res = await fetch(url, {
      ...init,
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    });
    assert.equal(res.status, 409, `${route}: ${await res.clone().text()}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
    const body = (await res.json()) as { code?: unknown };
    assert.equal(body.code, "binding-gone", route);
  }
  assert.equal(s.hook.identityOf(s.ref), undefined);
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
});
