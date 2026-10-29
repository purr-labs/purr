// GET /api/prs/browse, exercised at the HTTP level (the wiring test.
// browse.test.ts's unit tests never actually drive) — same lightweight
// pattern as userProfileRoute.test.ts: `startServer({ initial: null })`, no
// PR session, no git scratch repo, just a recording fake `gh`.
//
// The fake GitHub client injected into startServer provides its own budget
// to the route's `browsePrs`.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import type { BrowsePayload } from "@purr/api-types";

import { startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const startTestServer = async (fake: FakeGitHub) => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

const HEALTHY = { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" };

/** Keeps the budget healthy for the DURATION of one test, no
 * matter what that test does to it. */
const withHealthyBudget = (_t: TestContext, gh: FakeGitHub): void => {
  gh.github.budget.record("graphql", HEALTHY);
};

const searchResponse = (
  nodes: unknown[],
  { issueCount = nodes.length, endCursor = null as string | null } = {},
): string =>
  JSON.stringify({
    data: {
      search: { issueCount, pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
      rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
    },
  });

const prNode = (number = 1): Record<string, unknown> => ({
  __typename: "PullRequest",
  number,
  title: "A pull request",
  repository: { nameWithOwner: "faux-org/demo" },
  commits: { nodes: [] },
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const graphqlBody = (body: unknown): { q: string } => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake recorded searchPrs's own body
  const parsed = (typeof body === "string" ? JSON.parse(body) : (body ?? {})) as {
    variables?: { q?: string };
  };
  return { q: parsed.variables?.q ?? "" };
};

const getSearchCalls = (fake: FakeGitHub) =>
  fake
    .requests()
    .filter((r) => r.endpoint === "graphql" && JSON.stringify(r.body ?? {}).includes("search"));

/* ---------------------------------------------------------- happy path */

void test("GET /api/prs/browse returns rows, total, viewer and an ok remote status", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([prNode(7)], { issueCount: 1 }));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse`);
  assert.equal(response.status, 200);
  const payload = await json<BrowsePayload>(response);
  assert.equal(payload.viewer, "octocat");
  assert.equal(payload.total, 1);
  assert.equal(payload.rows[0]?.number, 7);
  // `remaining` rides even the happy path — the in-band `rateLimit` this
  // fixture's search response carries (see `searchResponse` above).
  assert.deepEqual(payload.remote, { status: "ok", remaining: 4900 });
});

void test("GET /api/prs/browse round-trips a row's stack membership over HTTP", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen(
    "search(query:$q",
    searchResponse(
      [
        {
          ...prNode(7),
          stackEntry: { position: 3 },
          stack: { number: 131, size: 6, baseRefName: "main" },
        },
      ],
      { issueCount: 1 },
    ),
  );

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse`);
  const payload = await json<BrowsePayload>(response);
  assert.deepEqual(payload.rows[0]?.stack, {
    number: 131,
    size: 6,
    position: 3,
    baseRefName: "main",
  });
});

/* --------------------------------------------------- qualifier per filter */

void test("each involvement filter reaches gh as its own qualifier", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  for (let i = 0; i < 6; i++) gh.respondWhen("search(query:$q", searchResponse([]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const cases: [string, string][] = [
    ["author", "author:@me"],
    ["assignee", "assignee:@me"],
    ["review-requested", "review-requested:@me"],
    ["mentions", "mentions:@me"],
    ["involves", "involves:@me"],
    ["reviewed-by", "reviewed-by:@me"],
  ];
  for (const [filter] of cases) {
    await fetch(`${base}/api/prs/browse?filter=${filter}`);
  }
  const searchCalls = getSearchCalls(gh);
  assert.equal(searchCalls.length, 6);
  cases.forEach(([, qualifier], index) => {
    assert.match(graphqlBody(searchCalls[index]?.body).q, new RegExp(qualifier), qualifier);
  });
});

void test("an unrecognized filter degrades to the default (involves), not a 400", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse?filter=bogus`);
  assert.equal(response.status, 200);
  const searchCalls = getSearchCalls(gh);
  assert.match(graphqlBody(searchCalls[0]?.body).q, /involves:@me/);
});

/* ------------------------------------------------------------------ cache */

void test("a repeat of the same (scope, filter, state, sort) is a cache hit — 0 spawns", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([prNode(1)]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  await fetch(`${base}/api/prs/browse?filter=author`);
  const afterFirst = getSearchCalls(gh).length;
  await fetch(`${base}/api/prs/browse?filter=author`);
  const afterSecond = getSearchCalls(gh).length;
  assert.equal(afterFirst, 1);
  assert.equal(afterSecond, 1, "the second request must not spawn another gh call");

  // The viewer login is ALSO cached — one lookup serves both requests.
  assert.equal(
    gh
      .requests()
      .filter((r) => r.endpoint === "graphql" && JSON.stringify(r.body).includes("viewer {"))
      .length,
    1,
  );
});

/* --------------------------------------------------------------- load more */

void test("load-more (after=) passes the cursor through and always spawns", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([prNode(1)], { endCursor: "CURSOR2" }));
  gh.respondWhen("search(query:$q", searchResponse([prNode(2)]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const first = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(first.cursor, "CURSOR2");
  await fetch(`${base}/api/prs/browse?after=${first.cursor}`);

  const searchCalls = getSearchCalls(gh);
  assert.equal(searchCalls.length, 2, "the second (paged) fetch is never a cache hit");
  const bodies = searchCalls.map((call) => {
    const raw = typeof call.body === "string" ? JSON.parse(call.body) : call.body;
    let variables: Record<string, unknown> = {};
    if (isRecord(raw) && isRecord(raw.variables)) {
      variables = raw.variables;
    }
    return { variables };
  });
  assert.equal("after" in bodies[0]!.variables, false);
  assert.equal(bodies[1]?.variables.after, "CURSOR2");
});

/* -------------------------------------------------------------- budget gate */

void test("a refused reservation answers 'budget' and spawns nothing", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // No canned responses at all — a spawn here would be a bug, not just an
  // unlucky race, because the gate must refuse BEFORE any call is made.
  gh.github.budget.record("graphql", { remaining: 150, resetAt: "2026-09-02T01:00:00.000Z" });

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse`);
  assert.equal(response.status, 200);
  const payload = await json<BrowsePayload>(response);
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2026-09-02T01:00:00.000Z",
    remaining: 150,
  });
  assert.equal(payload.rows.length, 0);
  assert.equal(
    getSearchCalls(gh).length,
    0,
    "the budget gate must refuse BEFORE any gh call, not after one fails",
  );
});

/* ------------------------------------------------------- unresolved threads */

void test("only the Created filter's own opt-in requests reviewThreads", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([]));
  gh.respondWhen("search(query:$q", searchResponse([]));
  gh.respondWhen("search(query:$q", searchResponse([]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  await fetch(`${base}/api/prs/browse?filter=author&unresolved=1`);
  await fetch(`${base}/api/prs/browse?filter=author`);
  await fetch(`${base}/api/prs/browse?filter=involves&unresolved=1`);

  const searchCalls = getSearchCalls(gh);
  assert.equal(searchCalls.length, 3);
  const hasThreads = searchCalls.map((call) =>
    JSON.stringify(call.body ?? {}).includes("reviewThreads"),
  );
  assert.deepEqual(
    hasThreads,
    [true, false, false],
    "only filter=author WITH unresolved=1 asks for reviewThreads",
  );
});

/* ------------------------------------------------------------- same-origin */

void test("GET /api/prs/browse rejects a cross-origin request", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse`, {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(response.status, 403);
});
