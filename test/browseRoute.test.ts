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
import { tmpDir } from "./helpers/tmp.ts";
import { claim, accepted, storeIn } from "./helpers/mergeOpFixtures.ts";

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

const HEALTHY = { remaining: 4998, resetAt: "2099-01-01T01:00:00Z" };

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
      rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T01:00:00Z" },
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
  assert.ok(!("sources" in payload), "one stored identity's answer lists no sources");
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
    key: "github:github.com:faux-org/demo/stack:131",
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
  gh.github.budget.record("graphql", { remaining: 150, resetAt: "2099-01-01T01:00:00.000Z" });

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(`${base}/api/prs/browse`);
  assert.equal(response.status, 200);
  const payload = await json<BrowsePayload>(response);
  assert.ok(payload.remote.nextAttemptAt);
  delete payload.remote.nextAttemptAt;
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2099-01-01T01:00:00.000Z",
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

/* ------------------------------------------------- account changes & merge */

const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  return dir;
};

void test("browse: an ok answer under account A is not served under B", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondAlways("search(query:$q", searchResponse([prNode(1)]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const res1 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(getSearchCalls(gh).length, 1);
  assert.equal(res1.rows[0]?.number, 1);

  // Switch to Bob
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  const res2 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(getSearchCalls(gh).length, 2, "account switch must drop browse cache");
  assert.equal(res2.rows[0]?.number, 1);
});

void test("browse: a signed-out answer is not served after sign-in", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondAlways("search(query:$q", searchResponse([prNode(1)]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  await gh.account.signOut();
  const signedOut = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(signedOut.remote.status, "error");

  await gh.account.useGh(null);
  const signedIn = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(signedIn.remote.status, "ok", "the signed-out answer must not outlive sign-in");
  assert.equal(signedIn.rows.length, 1);
});

void test("browse: the first page is re-read after an own merge settles", async (t) => {
  const stateDir = useTempStateDir(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondAlways("search(query:$q", searchResponse([prNode(1)]));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const res1 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(getSearchCalls(gh).length, 1);
  assert.equal(res1.rows[0]?.number, 1);

  // Repeating request hits cache
  const resCached = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(getSearchCalls(gh).length, 1);
  assert.equal(resCached.rows[0]?.number, 1);

  // Simulate an own merge settling
  const opStore = storeIn(stateDir);
  const opId = opStore.newOpId();
  await opStore.writeClaim("faux-org/demo#1", opId, claim());
  await opStore.writeSubmitted("faux-org/demo#1", opId, accepted);
  await opStore.writeObservation("faux-org/demo#1", opId, {
    kind: "status",
    status: "merged",
    details: { sha: "1111111111111111111111111111111111111111" },
    observedAt: new Date().toISOString(),
  });
  await server.mergeOps.publishChanged("faux-org/demo#1");

  // Next request must re-read first page because own merge settled
  const res2 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(
    getSearchCalls(gh).length,
    2,
    "browse first page must be re-read after own merge settles",
  );
  assert.equal(res2.rows[0]?.number, 1);
});

void test("browse: an own merge of unknown server does not re-read the first page", async (t) => {
  const stateDir = useTempStateDir(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondAlways("search(query:$q", searchResponse([prNode(1)]));
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());
  await fetch(`${base}/api/prs/browse`);

  const opStore = storeIn(stateDir);
  const opId = opStore.newOpId();
  await opStore.writeClaim("faux-org/demo#1", opId, claim({ host: undefined }));
  await server.mergeOps.publishChanged("faux-org/demo#1");

  const again = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(again.rows[0]?.number, 1);
  assert.equal(getSearchCalls(gh).length, 1, "it says nothing about this host's pull requests");
});

void test("browse: repeated signed-out reads in same generation are never cached", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  await gh.account.signOut();
  const res1 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(res1.remote.status, "error");
  assert.ok(res1.remote.code);

  const res2 = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(res2.remote.status, "error");
  assert.ok(res2.remote.code);
});

void test("GET /api/prs/browse with authors= and q= composes all qualifiers + literal text with first: 25", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen("search(query:$q", searchResponse([prNode(42)], { issueCount: 1 }));

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(
    `${base}/api/prs/browse?scope=repo%3Afaux-org%2Fdemo&filter=involves&state=closed&recentlyClosed=1&sort=created-desc&authors=alice,-invalid,bob&q=session+cache+repo%3Ax%2Fy`,
  );
  assert.equal(response.status, 200);
  const payload = await json<BrowsePayload>(response);
  assert.equal(payload.rows[0]?.number, 42);
  assert.equal(payload.rows[0]?.searchRank, 0);

  const searchCalls = getSearchCalls(gh);
  assert.equal(searchCalls.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rawBody = (
    typeof searchCalls[0]?.body === "string"
      ? JSON.parse(searchCalls[0].body)
      : searchCalls[0]?.body
  ) as { variables: { q: string; first: number } };
  assert.equal(rawBody.variables.first, 25);
  assert.match(
    rawBody.variables.q,
    /^is:pr is:closed repo:faux-org\/demo involves:@me sort:created-desc author:alice author:bob updated:>=\d{4}-\d{2}-\d{2} session cache "repo:x\/y"$/,
  );
});

void test("GET /api/prs/browse tags Bot authors with authorIsBot and translates bot filters to author:app/<slug>", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  gh.respondWhen(
    "search(query:$q",
    searchResponse(
      [
        { ...prNode(10), author: { __typename: "Bot", login: "dependabot" } },
        { ...prNode(11), author: { __typename: "User", login: "alice" } },
      ],
      { issueCount: 2 },
    ),
  );

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const response = await fetch(
    `${base}/api/prs/browse?scope=repo%3Afaux-org%2Fdemo&authors=dependabot%5Bbot%5D,app%2Frenovate`,
  );
  assert.equal(response.status, 200);
  const payload = await json<BrowsePayload>(response);
  assert.equal(payload.rows[0]?.author, "dependabot");
  assert.equal(payload.rows[0]?.authorIsBot, true);
  assert.equal(payload.rows[1]?.author, "alice");
  assert.equal(payload.rows[1]?.authorIsBot, undefined);

  const searchCalls = getSearchCalls(gh);
  assert.equal(searchCalls.length, 1);
  const { q } = graphqlBody(searchCalls[0]?.body);
  assert.match(q, /\bauthor:app\/dependabot\b/);
  assert.match(q, /\bauthor:app\/renovate\b/);
  assert.doesNotMatch(q, /author:dependabot\[bot\]/);
});

void test("browse: rate-limited reservation preserves resetAt and sets nextAttemptAt", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  const resetAt = new Date(Date.now() + 65_000).toISOString();
  gh.github.budget.markExhausted("graphql", resetAt);

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const res = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse`));
  assert.equal(res.remote.status, "rate-limited");
  assert.equal(res.remote.resetAt, resetAt);
  assert.equal(res.remote.nextAttemptAt, resetAt);
});

void test("browse: later pages with after cursor attach nextAttemptAt on degraded outcomes", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  const resetAt = new Date(Date.now() + 65_000).toISOString();
  gh.github.budget.markExhausted("graphql", resetAt);

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const res = await json<BrowsePayload>(await fetch(`${base}/api/prs/browse?after=cursor123`));
  assert.equal(res.remote.status, "rate-limited");
  assert.equal(res.remote.nextAttemptAt, resetAt);
});
