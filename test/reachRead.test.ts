// Bounded REST reach discovery (`GitHub.reachRead`) and 2s search-bucket past repo involvement
// (`GitHub.repoInvolvement`) — spec §7, §8.1 step 5, §11; AGENTS.md §6.
// Neither method ever throws.

import { test } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { answerRoutingByDefault } from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createFakeFetch } from "../.smoke/fakeGitHubFetch.ts";
import { RepositoryMovedError } from "../src/githubErrors.ts";
import {
  MAX_REACH_PAGES,
  MAX_SSO_ORG_LOOKUPS,
  REPO_INVOLVEMENT_TIMEOUT_MS,
} from "../src/routing.ts";

const json = (body: unknown): string => JSON.stringify(body);

void test("reachRead collects orgs, repos, strictly-private privateRepos (excluding internal) and teams", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "GET /user/orgs",
    json([{ login: "Acme" }, { login: "acme" }, { login: "Globex" }]),
  );
  gh.respondWhen(
    "GET /user/teams",
    json([
      { slug: "Core-Reviewers", organization: { login: "Acme" } },
      { slug: "core-reviewers", organization: { login: "acme" } },
      { slug: "Infra", organization: { login: "Globex" } },
    ]),
  );
  gh.respondWhen(
    "GET /user/repos",
    json([
      { full_name: "Acme/Private-Repo", visibility: "private", private: true },
      // Enterprise internal repos carry `private: true` on GitHub REST; `visibility === "internal"` must exclude them.
      { full_name: "Acme/Internal-Repo", visibility: "internal", private: true },
      { full_name: "Acme/Public-Repo", visibility: "public", private: false },
      // Legacy GHES payloads without `visibility` fall back to `private === true`.
      { full_name: "Globex/Legacy-Private", private: true },
      { full_name: "Globex/Legacy-Public", private: false },
    ]),
  );

  const result = await gh.github.reachRead();
  assert.deepEqual(result, {
    kind: "ok",
    orgs: ["acme", "globex"],
    repos: [
      "acme/private-repo",
      "acme/internal-repo",
      "acme/public-repo",
      "globex/legacy-private",
      "globex/legacy-public",
    ],
    privateRepos: ["acme/private-repo", "globex/legacy-private"],
    teams: ["acme/core-reviewers", "globex/infra"],
    complete: { orgs: true, repos: true, teams: true },
    needsAuthorising: [],
  });

  const requests = gh.requests();
  assert.equal(requests.length, 3);
  assert.equal(requests.filter((r) => r.endpoint === "graphql").length, 0, "zero GraphQL calls");
  assert.deepEqual(
    requests.map((r) => ({ method: r.method, path: r.path, query: r.query })),
    [
      { method: "GET", path: "/user/orgs", query: { per_page: "100", page: "1" } },
      { method: "GET", path: "/user/teams", query: { per_page: "100", page: "1" } },
      {
        method: "GET",
        path: "/user/repos",
        query: { per_page: "100", sort: "full_name", page: "1" },
      },
    ],
  );

  // `answerRoutingByDefault` and `.smoke/fakeGitHubFetch.ts` answer empty lists for reachRead and 0 for repoInvolvement.
  const withDefaults = fakeGitHub(t);
  answerRoutingByDefault(withDefaults);
  assert.deepEqual(await withDefaults.github.reachRead(), {
    kind: "ok",
    orgs: [],
    repos: [],
    privateRepos: [],
    teams: [],
    complete: { orgs: true, repos: true, teams: true },
    needsAuthorising: [],
  });
  assert.equal(await withDefaults.github.repoInvolvement("octo/smoke", "octocat"), "none");

  const smokeFetch = createFakeFetch(tmpDir(t, "smoke-reach-defaults-"));
  const smokeAuth = { headers: { authorization: "Bearer smoke_token_octocat" } };
  for (const path of ["/user/orgs", "/user/teams", "/user/repos"]) {
    const smokeRes = await smokeFetch(
      `https://api.github.com${path}?per_page=100&page=1`,
      smokeAuth,
    );
    assert.equal(smokeRes.status, 200, path);
    assert.deepEqual(await smokeRes.json(), [], path);
  }
  const smokeSearch = await smokeFetch(
    "https://api.github.com/search/issues?q=is%3Apr+repo%3Aocto%2Fsmoke+involves%3Aoctocat&per_page=1",
    smokeAuth,
  );
  assert.equal(smokeSearch.status, 200);
  assert.deepEqual(await smokeSearch.json(), { total_count: 0 });
});

void test("reachRead stops at MAX_REACH_PAGES and marks capped lists incomplete", async (t) => {
  assert.equal(MAX_REACH_PAGES, 3);

  const gh = fakeGitHub(t);
  // Orgs: 2 pages (100 + 2 -> uncapped, complete: true).
  gh.respondWhen(
    "GET /user/orgs",
    json(Array.from({ length: 100 }, (_, i) => ({ login: `org-${i}` }))),
  );
  gh.respondWhen("GET /user/orgs", json([{ login: "org-100" }, { login: "org-101" }]));

  // Teams: 1 page (1 -> uncapped, complete: true).
  gh.respondWhen(
    "GET /user/teams",
    json([{ slug: "reviewers", organization: { login: "org-0" } }]),
  );

  // Repos: 3 full pages of 100, plus a 4th page trap that must never be requested.
  for (let page = 1; page <= MAX_REACH_PAGES; page++) {
    gh.respondWhen(
      "GET /user/repos",
      json(
        Array.from({ length: 100 }, (_, i) => ({
          full_name: `org-0/repo-p${page}-${i}`,
          visibility: i === 0 ? "private" : "public",
          private: i === 0,
        })),
      ),
    );
  }
  gh.respondWhen("GET /user/repos", { status: 500, body: { message: "page 4 must not run" } });

  const res = await gh.github.reachRead();
  assert.equal(res.kind, "ok");
  assert.ok(res.kind === "ok");
  assert.equal(res.orgs.length, 102);
  assert.equal(res.teams.length, 1);
  assert.equal(res.repos.length, 300);
  assert.deepEqual(res.privateRepos, ["org-0/repo-p1-0", "org-0/repo-p2-0", "org-0/repo-p3-0"]);
  assert.deepEqual(res.complete, { orgs: true, repos: false, teams: true });

  const repoPages = gh
    .requests()
    .filter((r) => r.path === "/user/repos")
    .map((r) => r.query?.page);
  assert.deepEqual(repoPages, ["1", "2", "3"]);

  // Each page checks `budget.reserveFor("core", 1)`: starting at the core reserve floor skips
  // with zero requests, and hitting the floor mid-pagination stops immediately and returns skipped.
  const atFloor = fakeGitHub(t);
  answerRoutingByDefault(atFloor);
  atFloor.github.budget.record("core", {
    remaining: 100,
    resetAt: "2099-01-01T01:00:00.000Z",
  });
  assert.deepEqual(await atFloor.github.reachRead(), { kind: "skipped" });
  assert.equal(atFloor.requests().length, 0);

  const midFloor = fakeGitHub(t);
  midFloor.github.budget.record("core", {
    remaining: 102,
    resetAt: "2099-01-01T01:00:00.000Z",
  });
  midFloor.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
  midFloor.respondWhen("GET /user/teams", json([]));
  midFloor.respondWhen("GET /user/repos", json([{ full_name: "acme/app", visibility: "private" }]));
  assert.deepEqual(await midFloor.github.reachRead(), { kind: "skipped" });
  assert.equal(midFloor.requests().length, 2, "stopped before /user/repos once remaining hit 100");
});

void test("reachRead parses x-github-sso across pages, validates numeric orgIds before /organizations/:id, and caps lookups at 5", async (t) => {
  assert.equal(MAX_SSO_ORG_LOOKUPS, 5);

  const gh = fakeGitHub(t);
  // Page 1 & 2 of /user/orgs carry partial-results with valid IDs, duplicates, a knownOrgNames ID,
  // and malformed/traversal/21-digit tokens that must never reach /organizations/:id.
  gh.respondWhen("GET /user/orgs", {
    status: 200,
    headers: {
      "x-github-sso":
        "partial-results; organizations=101,../evil,999,123456789012345678901,102,bad-id",
    },
    body: Array.from({ length: 100 }, (_, i) => ({ login: `org-${i}` })),
  });
  gh.respondWhen("GET /user/orgs", {
    status: 200,
    headers: { "x-github-sso": "partial-results; organizations=102,103" },
    body: [{ login: "org-100" }],
  });

  // /user/teams has no SSO header -> complete.teams stays true.
  gh.respondWhen("GET /user/teams", json([{ slug: "ops", organization: { login: "org-0" } }]));

  // /user/repos carries partial-results with 4 more IDs (total unknown valid IDs = 7: 101..107).
  gh.respondWhen("GET /user/repos", {
    status: 200,
    headers: { "x-github-sso": "partial-results; organizations=104,105,106,107" },
    body: [{ full_name: "org-0/app", visibility: "private", private: true }],
  });

  // First 5 unknown valid IDs (101..105) are looked up; 105 returns 404 (kept with login: null);
  // 106 and 107 exceed MAX_SSO_ORG_LOOKUPS = 5 and are kept as { id, login: null } with no request.
  gh.respondWhen("GET /organizations/101", json({ id: 101, login: "Sso-One" }));
  gh.respondWhen("GET /organizations/102", json({ id: 102, login: "Sso-Two" }));
  gh.respondWhen("GET /organizations/103", json({ id: 103, login: "Sso-Three" }));
  gh.respondWhen("GET /organizations/104", json({ id: 104, login: "Sso-Four" }));
  gh.respondWhen("GET /organizations/105", { status: 404, body: { message: "Not Found" } });
  gh.respondWhen("GET /organizations/106", {
    status: 500,
    body: { message: "must not look up 6th org" },
  });
  gh.respondWhen("GET /organizations/999", {
    status: 500,
    body: { message: "knownOrgNames must skip lookup" },
  });

  const res = await gh.github.reachRead({
    knownOrgNames: new Map([["999", "Known-Corp"]]),
  });
  assert.equal(res.kind, "ok");
  assert.ok(res.kind === "ok");

  // Endpoints that carried `partial-results` are marked incomplete so withheld orgs/repos are
  // never treated as complete snapshots for negative inference.
  assert.deepEqual(res.complete, { orgs: false, repos: false, teams: true });
  assert.deepEqual(res.needsAuthorising, [
    { id: "101", login: "sso-one" },
    { id: "999", login: "known-corp" },
    { id: "102", login: "sso-two" },
    { id: "103", login: "sso-three" },
    { id: "104", login: "sso-four" },
    { id: "105", login: null },
    { id: "106", login: null },
    { id: "107", login: null },
  ]);

  const orgLookupPaths = gh
    .requests()
    .filter((r) => r.path.startsWith("/organizations/"))
    .map((r) => r.path);
  assert.deepEqual(orgLookupPaths, [
    "/organizations/101",
    "/organizations/102",
    "/organizations/103",
    "/organizations/104",
    "/organizations/105",
  ]);
});

void test("reachRead degrades /user/teams 403 and catches 3xx RepositoryMovedError without throwing", async (t) => {
  // 1. 403 and 404 on /user/teams degrade to teams: [], complete.teams: false without failing reachRead.
  for (const status of [403, 404]) {
    const gh = fakeGitHub(t);
    gh.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
    gh.respondWhen("GET /user/teams", {
      status,
      body: { message: "Resource not accessible by personal access token" },
    });
    gh.respondWhen(
      "GET /user/repos",
      json([{ full_name: "acme/secret", visibility: "private", private: true }]),
    );

    const res = await gh.github.reachRead();
    assert.deepEqual(res, {
      kind: "ok",
      orgs: ["acme"],
      repos: ["acme/secret"],
      privateRepos: ["acme/secret"],
      teams: [],
      complete: { orgs: true, repos: true, teams: false },
      needsAuthorising: [],
    });
  }

  // 2. A rate-limited 403 on /user/teams skips rather than masquerading as empty teams.
  const rateLimitedTeams = fakeGitHub(t);
  rateLimitedTeams.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
  rateLimitedTeams.respondWhen("GET /user/teams", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" },
    body: { message: "API rate limit exceeded" },
  });
  assert.deepEqual(await rateLimitedTeams.github.reachRead(), { kind: "skipped" });

  // 3. 3xx redirect (`RepositoryMovedError` from `rest()`), 500, and network/timeout errors are
  // caught and returned as `{ kind: "failed", error }` without throwing.
  const moved = fakeGitHub(t);
  moved.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
  moved.respondWhen("GET /user/teams", json([]));
  moved.respondWhen("GET /user/repos", {
    status: 301,
    headers: { location: "https://api.github.com/Elsewhere" },
    body: { message: "Moved Permanently" },
  });
  const movedRes = await moved.github.reachRead();
  assert.equal(movedRes.kind, "failed");
  assert.ok(movedRes.kind === "failed" && movedRes.error instanceof RepositoryMovedError);

  const networkFail = fakeGitHub(t);
  networkFail.respondWhen("GET /user/orgs", { reject: "network" });
  const netRes = await networkFail.github.reachRead();
  assert.equal(netRes.kind, "failed");

  const signedOut = fakeGitHub(t);
  await signedOut.account.ready;
  await signedOut.account.signOut();
  assert.deepEqual(await signedOut.github.reachRead(), { kind: "skipped" });
});

void test("repoInvolvement uses the 2s timeout and search bucket, skips at search reserve floor, maps 422 to unsearchable, and catches 3xx without throwing", async (t) => {
  assert.equal(REPO_INVOLVEMENT_TIMEOUT_MS, 2_000);

  const gh = fakeGitHub(t);
  // 1. 200 with total_count > 0 -> "involved"; response headers without x-ratelimit-resource still
  // settle into the "search" bucket (leaving "core" untouched), and timeoutMs is 2_000.
  gh.respondWhen("GET /search/issues", {
    status: 200,
    headers: { "x-ratelimit-remaining": "6", "x-ratelimit-reset": "4102444800" },
    body: { total_count: 4, incomplete_results: false, items: [] },
  });
  assert.equal(await gh.github.repoInvolvement("octo/smoke", "hubot"), "involved");
  assert.equal(gh.github.budget.snapshot("search").remaining, 6);
  assert.equal(gh.github.budget.snapshot("core").remaining, null);

  const [firstReq] = gh.requests();
  assert.ok(firstReq);
  assert.equal(firstReq.method, "GET");
  assert.equal(firstReq.endpoint, "rest");
  assert.equal(firstReq.path, "/search/issues");
  assert.deepEqual(firstReq.query, {
    q: "is:pr repo:octo/smoke involves:hubot",
    per_page: "1",
  });
  assert.equal(firstReq.timeoutMs, REPO_INVOLVEMENT_TIMEOUT_MS);

  // 2. Remaining is 6 (above search floor 5): next call grants (6 -> 5) and maps total_count === 0 to "none".
  gh.respondWhen("GET /search/issues", {
    status: 200,
    headers: { "x-ratelimit-remaining": "5", "x-ratelimit-reset": "4102444800" },
    body: { total_count: 0, incomplete_results: false, items: [] },
  });
  assert.equal(await gh.github.repoInvolvement("octo/smoke", "octocat"), "none");
  assert.equal(gh.requests().length, 2);

  // 3. At the search reserve floor (remaining === 5), skips immediately with zero HTTP requests.
  gh.respondWhen("GET /search/issues", {
    status: 500,
    body: { message: "must not send below search reserve" },
  });
  assert.equal(await gh.github.repoInvolvement("octo/smoke", "octocat"), "skipped");
  assert.equal(gh.requests().length, 2);

  // 4. HTTP 422 (Validation Failed: private/inaccessible/nonexistent repo) -> "unsearchable".
  const unsearchable = fakeGitHub(t);
  unsearchable.respondWhen("GET /search/issues", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [
        {
          message:
            "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.",
          resource: "Search",
          field: "q",
          code: "invalid",
        },
      ],
    },
  });
  assert.equal(
    await unsearchable.github.repoInvolvement("acme/private", "octocat"),
    "unsearchable",
  );

  // 5. Primary search rate limit settles on "search" (not "core") and returns "skipped"; signed-out returns "skipped".
  const searchLimited = fakeGitHub(t);
  searchLimited.respondWhen("GET /search/issues", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" },
    body: { message: "API rate limit exceeded" },
  });
  assert.equal(await searchLimited.github.repoInvolvement("octo/smoke", "octocat"), "skipped");
  assert.notEqual(searchLimited.github.budget.snapshot("search").exhaustedUntil, null);
  assert.equal(searchLimited.github.budget.snapshot("core").exhaustedUntil, null);

  const signedOut = fakeGitHub(t);
  await signedOut.account.ready;
  await signedOut.account.signOut();
  assert.equal(await signedOut.github.repoInvolvement("octo/smoke", "octocat"), "skipped");
  assert.equal(signedOut.requests().length, 0);

  // 6. 3xx RepositoryMovedError, timeout, network error, 500, and pre-aborted signal -> "failed" without throwing.
  for (const failure of [
    { status: 301, headers: { location: "https://api.github.com/other" }, body: {} },
    { status: 502, body: { message: "Bad Gateway" } },
    { reject: "timeout" as const },
    { reject: "network" as const },
  ]) {
    const failing = fakeGitHub(t);
    failing.respondWhen("GET /search/issues", failure);
    assert.equal(
      await failing.github.repoInvolvement("octo/smoke", "octocat"),
      "failed",
      JSON.stringify(failure),
    );
  }

  const aborted = new AbortController();
  aborted.abort(new Error("caller deadline"));
  const abortGh = fakeGitHub(t);
  assert.equal(
    await abortGh.github.repoInvolvement("octo/smoke", "octocat", { signal: aborted.signal }),
    "failed",
  );
  assert.equal(abortGh.requests().length, 0);
});

void test("reachRead marks a list incomplete when its last page carries Link rel=next, and never follows the link", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("GET /user/orgs", {
    status: 200,
    headers: {
      link: '<https://api.github.com/user/orgs?per_page=100&page=2>; rel="next", <https://api.github.com/user/orgs?per_page=100&page=9>; rel="last"',
    },
    body: [{ login: "acme" }],
  });
  gh.respondWhen("GET /user/orgs", { status: 500, body: { message: "never followed" } });
  gh.respondWhen("GET /user/teams", {
    status: 200,
    // A first-page Link without rel="next" says nothing more is withheld.
    headers: { link: '<https://api.github.com/user/teams?per_page=100&page=1>; rel="first"' },
    body: [],
  });
  gh.respondWhen("GET /user/repos", json([{ full_name: "acme/app", visibility: "private" }]));

  const res = await gh.github.reachRead();
  assert.ok(res.kind === "ok", JSON.stringify(res));
  assert.deepEqual(res.complete, { orgs: false, repos: true, teams: true });
  assert.deepEqual(res.orgs, ["acme"]);
  assert.deepEqual(
    gh.requests().map((r) => `${r.path}?page=${r.query?.page}`),
    ["/user/orgs?page=1", "/user/teams?page=1", "/user/repos?page=1"],
    "the next link is read for presence only, never requested",
  );
});

void test("reachRead keeps the finished lists when the budget or a rate limit stops org-name lookups late", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("GET /user/orgs", {
    status: 200,
    headers: { "x-github-sso": "partial-results; organizations=101,102,103" },
    body: [{ login: "acme" }],
  });
  gh.respondWhen("GET /user/teams", json([]));
  gh.respondWhen("GET /user/repos", json([{ full_name: "acme/app", visibility: "private" }]));
  gh.respondWhen("GET /organizations/101", json({ id: 101, login: "Sso-One" }));
  gh.respondWhen("GET /organizations/102", {
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" },
    body: { message: "API rate limit exceeded" },
  });
  gh.respondWhen("GET /organizations/103", { status: 500, body: { message: "must not run" } });

  const res = await gh.github.reachRead();
  assert.deepEqual(res, {
    kind: "ok",
    orgs: ["acme"],
    repos: ["acme/app"],
    privateRepos: ["acme/app"],
    teams: [],
    complete: { orgs: false, repos: true, teams: true },
    needsAuthorising: [
      { id: "101", login: "sso-one" },
      { id: "102", login: null },
      { id: "103", login: null },
    ],
  });
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => r.path.startsWith("/organizations/"))
      .map((r) => r.path),
    ["/organizations/101", "/organizations/102"],
    "no lookup after the rate limit",
  );

  // A secondary rate limit that leaves `remaining` high also stops the lookups at once.
  const secondary = fakeGitHub(t);
  secondary.respondWhen("GET /user/orgs", {
    status: 200,
    headers: { "x-github-sso": "partial-results; organizations=201,202,203" },
    body: [{ login: "acme" }],
  });
  secondary.respondWhen("GET /user/teams", json([]));
  secondary.respondWhen("GET /user/repos", json([]));
  secondary.respondWhen("GET /organizations/201", {
    status: 403,
    headers: { "x-ratelimit-remaining": "4000", "retry-after": "0" },
    body: { message: "You have exceeded a secondary rate limit" },
  });
  secondary.respondWhen("GET /organizations/202", json({ id: 202, login: "Two" }));
  secondary.respondWhen("GET /organizations/203", json({ id: 203, login: "Three" }));
  const afterSecondary = await secondary.github.reachRead();
  assert.ok(afterSecondary.kind === "ok", JSON.stringify(afterSecondary));
  assert.deepEqual(afterSecondary.needsAuthorising, [
    { id: "201", login: null },
    { id: "202", login: null },
    { id: "203", login: null },
  ]);
  assert.deepEqual(
    secondary
      .requests()
      .filter((r) => r.path.startsWith("/organizations/"))
      .map((r) => r.path),
    ["/organizations/201"],
  );
});

void test("reachRead aborted mid-flight returns failed and sends nothing after the abort", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
  const gate = gh.respondWhenGated("GET /user/teams", json([]));
  gh.respondWhen("GET /user/repos", json([]));

  const abort = new AbortController();
  const pending = gh.github.reachRead({ signal: abort.signal });
  await gate.reached();
  abort.abort(new Error("reach deadline"));
  const res = await pending;
  assert.equal(res.kind, "failed");
  assert.deepEqual(
    gh.requests().map((r) => r.path),
    ["/user/orgs", "/user/teams"],
  );
});

void test("reachRead takes a lease per request, so a sign-out mid-read sends no further request", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respondWhen("GET /user/orgs", json([{ login: "acme" }]));
  const gate = gh.respondWhenGated("GET /user/teams", json([]));
  gh.respondWhen("GET /user/repos", json([{ full_name: "acme/app", visibility: "private" }]));

  const pending = gh.github.reachRead();
  await gate.reached();
  await gh.account.signOut();
  gate.release();
  assert.deepEqual(await pending, { kind: "skipped" });
  assert.deepEqual(
    gh.requests().map((r) => r.path),
    ["/user/orgs", "/user/teams"],
    "nothing is sent with the signed-out credential",
  );
});
