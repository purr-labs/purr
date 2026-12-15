import { test } from "node:test";
import assert from "node:assert/strict";

import type { BrowsePayload } from "@purr/api-types";
import { RateLimitedError } from "../src/github.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

void test("graphql resolves partial data when usable returns true", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("testQuery", {
    status: 200,
    body: {
      data: { a: null, b: { id: "b1", value: "ok" } },
      errors: [{ type: "NOT_FOUND", path: ["a"], message: "Resource a not found" }],
    },
  });
  const result = await gh.github.graphql<{ a: null; b: { id: string; value: string } }>(
    lease,
    "testQuery",
    {},
    {
      usable: (envelope) => envelope.data?.b !== undefined,
    },
  );
  assert.deepEqual(result.data, { a: null, b: { id: "b1", value: "ok" } });
  assert.equal(result.errors?.length, 1);
  assert.equal(result.errors[0]?.type, "NOT_FOUND");
});

void test("graphql throws RateLimitedError for RATE_LIMITED errors even if usable returns true", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("testRateLimit", {
    status: 200,
    body: {
      data: { item: "something" },
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    },
  });
  await assert.rejects(
    gh.github.graphql(
      lease,
      "testRateLimit",
      {},
      {
        usable: () => true,
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof RateLimitedError);
      return true;
    },
  );
});

void test("graphqlPages paginates using the first complete pageInfo in document order", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  // Page 1:
  // Has a pageInfo without endCursor first (skipped), followed by complete pageInfo with hasNextPage: true, endCursor: "c1"
  gh.respondWhen("paginateQuery", {
    status: 200,
    body: {
      data: {
        skipped: {
          pageInfo: { hasNextPage: true },
        },
        items: {
          pageInfo: { hasNextPage: true, endCursor: "c1" },
          nodes: [{ id: 1 }],
        },
      },
    },
  });
  // Page 2:
  // Outer pageInfo has hasNextPage: false, endCursor: "c2". Nested connection inside has hasNextPage: true, endCursor: "n".
  gh.respondWhen("paginateQuery", {
    status: 200,
    body: {
      data: {
        items: {
          pageInfo: { hasNextPage: false, endCursor: "c2" },
          nodes: [
            {
              id: 2,
              subItems: {
                pageInfo: { hasNextPage: true, endCursor: "n" },
                nodes: [{ subId: 10 }],
              },
            },
          ],
        },
      },
    },
  });

  const pages = await gh.github.graphqlPages<{ items: { nodes: unknown[] } }>(
    lease,
    "paginateQuery",
    {},
  );

  assert.equal(pages.length, 2, "exactly 2 requests/pages");
  const reqs = gh
    .requests()
    .filter((r) => r.endpoint === "graphql" && JSON.stringify(r.body).includes("paginateQuery"));
  assert.equal(reqs.length, 2, "exactly 2 requests made");
  const req2Body = typeof reqs[1]?.body === "string" ? JSON.parse(reqs[1].body) : reqs[1]?.body;
  assert.equal(req2Body?.variables?.endCursor, "c1", "request 2 has endCursor 'c1'");
});

void test("searchPrs dedupe map is keyed by generation so a call under g+1 is not answered by g's in-flight promise", async (t) => {
  const gh = fakeGitHub(t);
  const request = { scope: { kind: "global" as const }, text: "dedupe-test" };

  // Gate the first search request
  const gate = gh.respondWhenGated("search(query:$q", {
    status: 200,
    body: {
      data: {
        search: {
          issueCount: 1,
          nodes: [
            {
              __typename: "PullRequest",
              number: 1,
              title: "PR 1",
              repository: { nameWithOwner: "owner/repo" },
              commits: { nodes: [] },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });

  const g1Lease = await gh.account.lease();
  const searchPromiseG1 = gh.github.searchPrs(request, PROVIDER_COLUMNS.github);
  await gate.reached();

  // Switch account / advance generation
  gh.account.advance(60_001);
  await gh.account.switchUser("token_new", { id: "U_new", login: "newuser" });
  const g2Lease = await gh.account.lease();
  assert.ok(g2Lease.generation > g1Lease.generation);

  // Queue answer for generation 2's request
  gh.respondWhen("search(query:$q", {
    status: 200,
    body: {
      data: {
        search: {
          issueCount: 1,
          nodes: [
            {
              __typename: "PullRequest",
              number: 2,
              title: "PR 2",
              repository: { nameWithOwner: "owner/repo" },
              commits: { nodes: [] },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });

  // Start search under generation 2
  const searchPromiseG2 = gh.github.searchPrs(request, PROVIDER_COLUMNS.github);

  // Release gate for g1
  gate.release();

  const [res1, res2] = await Promise.all([searchPromiseG1, searchPromiseG2]);
  assert.equal(res1.rows[0]?.number, 1);
  assert.equal(res2.rows[0]?.number, 2);
  assert.notEqual(res1, res2, "g+1 request received its own distinct answer, not g's promise");
});

void test("browse returns its rate-limited response shape for a 403 x-ratelimit-remaining: 0", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("viewer { id login }", {
    status: 200,
    body: { data: { viewer: { id: "U_octocat", login: "octocat" } } },
  });
  gh.respondWhen("search(query:$q", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1788348292",
      "x-ratelimit-resource": "graphql",
    },
    body: { message: "API rate limit exceeded" },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const res = await fetch(`http://127.0.0.1:${address.port}/api/prs/browse`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed browse payload
  const body = (await res.json()) as BrowsePayload;
  assert.equal(body.remote.status, "rate-limited");
  assert.equal(body.remote.resetAt, new Date(1788348292 * 1000).toISOString());
  assert.equal(body.rows.length, 0);
});

void test("rest with answers 'all' does not throw on rate limit but notes failure in budget", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  const resetUnix = Math.floor(Date.now() / 1000) + 3600;
  gh.respondWhen("rate_limited_endpoint", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(resetUnix),
      "x-ratelimit-resource": "core",
    },
    body: { message: "API rate limit exceeded" },
  });

  // answers: "all" resolves without throwing RateLimitedError
  const res = await gh.github.rest<{ message: string }>(
    lease,
    {
      method: "GET",
      endpoint: "rest",
      path: "/rate_limited_endpoint",
      write: false,
    },
    { answers: "all" },
  );

  assert.equal(res.status, 403);
  assert.equal(res.json.message, "API rate limit exceeded");
  // But budget learned that core is exhausted!
  assert.equal(gh.github.budget.reserveFor("core").ok, false);

  // Default answers: "ok" throws toRateLimitedError
  gh.respondWhen("rate_limited_endpoint_2", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(resetUnix),
      "x-ratelimit-resource": "core",
    },
    body: { message: "API rate limit exceeded" },
  });
  await assert.rejects(
    gh.github.rest(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/rate_limited_endpoint_2",
      write: false,
    }),
    RateLimitedError,
  );
});

void test("usable false on 200 throws Error with emptyMessage or default message and cause", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("emptyQuery", {
    status: 200,
    body: { data: {} },
  });

  await assert.rejects(
    gh.github.graphql(
      lease,
      "emptyQuery",
      {},
      {
        usable: () => false,
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "GraphQL returned no usable data");
      assert.ok("cause" in err);
      return true;
    },
  );

  gh.respondWhen("emptyQueryCustom", {
    status: 200,
    body: { data: {} },
  });

  await assert.rejects(
    gh.github.graphql(
      lease,
      "emptyQueryCustom",
      {},
      {
        usable: () => false,
        emptyMessage: "Custom empty message",
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "Custom empty message");
      return true;
    },
  );
});

void test("generation fence: after a principal switch, a late response from the old lease does not update the budget", async (t) => {
  const gh = fakeGitHub(t);
  const lease1 = await gh.account.lease();
  assert.equal(lease1.generation, 1);

  // Gate the query under lease1
  const gate = gh.respondWhenGated("gatedQuery", {
    status: 200,
    headers: {
      "x-ratelimit-resource": "graphql",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": "1788348292",
    },
    body: {
      data: {
        item: "data1",
        rateLimit: { cost: 1, remaining: 100, resetAt: "2026-09-02T01:00:00Z" },
      },
    },
  });

  const promise1 = gh.github.graphql(lease1, "gatedQuery", {});
  await gate.reached();

  // Switch account: generation bumps to 2, account.onChange calls budget.resetForGeneration(2)
  gh.account.advance(60_001);
  await gh.account.switchUser("token_user2", { id: "U_2", login: "user2" });
  const lease2 = await gh.account.lease();
  assert.ok(lease2.generation > lease1.generation);
  assert.equal(gh.github.budget.snapshot("graphql").remaining, null);

  // Release the late response for lease1 (generation 1)
  gate.release();
  await promise1;

  // Stale response from generation 1 must NOT update generation 2's budget!
  assert.equal(
    gh.github.budget.snapshot("graphql").remaining,
    null,
    "late response from old lease did not update budget",
  );
});
