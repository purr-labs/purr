// The table of change routes: what each route needs and which providers' paths serve it, in the
// order they are tried, compared with test/fixtures/changeRoutes.json; how each is admitted,
// compared with test/fixtures/changeRouteAdmission.json; how a request's method and tail find a
// route; and the handler tables a server refuses to start with. The fixtures were recorded from
// a running server and from its table: never record them again to make a move of handlers pass.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CHANGE_ROUTES,
  changeRouteCensus,
  matchChangeRoute,
  type ChangeHandle,
  type ChangeRouteMeta,
} from "../src/changeRoutes.ts";
import { changeRoutesOf } from "../src/server.ts";
import { startWith } from "./helpers/multiAccountServer.ts";

const recorded = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"));

const NO_PROVIDERS: ReadonlySet<string> = new Set();

const handle: ChangeHandle = () => null;
/** Every route served by one neutral handler, but for `left`. */
const neutralBut = (...left: string[]): Record<string, ChangeHandle> =>
  Object.fromEntries(
    Object.keys(CHANGE_ROUTES)
      .filter((key) => !left.includes(key))
      .map((key) => [key, handle]),
  );

void test("a server serves the recorded routes, each with its needs and the paths that serve it", async (t) => {
  const { server } = await startWith(t, "purr-change-routes-", {});
  const census = changeRoutesOf(server);
  assert.equal(census?.length, 115);
  // As JSON, as the fixture is: a field a route does not have is left out.
  assert.deepEqual(JSON.parse(JSON.stringify(census)), recorded("changeRoutes.json"));
});

void test("each route is admitted as recorded", () => {
  const admitted = Object.entries<ChangeRouteMeta>(CHANGE_ROUTES).map(([key, meta]) => {
    const { mutation, write, scopedRead, quiet, lease, identityFree } = meta;
    const validate = meta.validate === undefined ? undefined : true;
    return [key, { mutation, write, scopedRead, quiet, lease, identityFree, validate }];
  });
  assert.equal(admitted.length, 115);
  assert.deepEqual(
    JSON.parse(JSON.stringify(Object.fromEntries(admitted))),
    recorded("changeRouteAdmission.json"),
  );
});

void test("a neutral handler serves a route on both paths, any other only on its own", () => {
  const census = changeRouteCensus({
    neutral: neutralBut("GET merge", "POST recover", "GET review/ops/:id"),
    github: {
      "GET merge": { direct: async () => {} },
      "GET review/ops/:id": { direct: async () => {} },
    },
    local: {
      "POST recover": { serve: { declared: true } },
      // Read from the records of a change that is not served: no path of one that is.
      "GET review/ops/:id": { unserved: async () => null },
    },
  });
  const served = (key: string) => {
    const route = census.find((entry) => entry.key === key);
    return { github: route?.github, local: route?.local };
  };
  assert.deepEqual(served("GET diff"), { github: true, local: true });
  assert.deepEqual(served("GET merge"), { github: true, local: false });
  assert.deepEqual(served("POST recover"), { github: false, local: true });
  assert.deepEqual(served("GET review/ops/:id"), { github: true, local: false });
});

void test("a route served by a neutral handler and by a provider's own is refused by name", () => {
  assert.throws(
    () =>
      changeRouteCensus({
        neutral: neutralBut(),
        github: { "GET blame": { change: handle } },
        local: {},
      }),
    /GET blame/,
  );
  assert.throws(
    () =>
      changeRouteCensus({
        neutral: neutralBut(),
        github: {},
        local: { "GET notes": { serve: { change: handle } } },
      }),
    /GET notes/,
  );
});

void test("a route no table serves is refused by name", () => {
  assert.throws(
    () => changeRouteCensus({ neutral: neutralBut("GET blob"), github: {}, local: {} }),
    /GET blob/,
  );
});

void test("a tail that is a route's own is that route, before any pattern is tried", () => {
  // A provider named as a route begins would claim the tail as its declared operation.
  const review = new Set(["review"]);
  assert.deepEqual(matchChangeRoute("POST", "review/comments", review), {
    key: "POST review/comments",
    meta: CHANGE_ROUTES["POST review/comments"],
    params: ["review/comments"],
  });
  assert.equal(matchChangeRoute("POST", "review/other", review)?.key, "POST :provider/:operation");
  // A route of another method is not this one's.
  assert.equal(matchChangeRoute("GET", "review/comments", review), null);
  assert.equal(matchChangeRoute(undefined, "diff", review), null);
});

void test("the patterns of a method are tried in the table's order, once no route's key is the tail", (t) => {
  // No tail matches two patterns today, so the order is read from which matchers are asked.
  const tried: string[] = [];
  const patterns = Object.entries<ChangeRouteMeta>(CHANGE_ROUTES).filter(
    ([key, { match }]) => key.startsWith("GET ") && match !== undefined,
  );
  for (const [key, meta] of patterns) {
    const { match } = meta;
    t.after(() => Object.assign(meta, { match }));
    Object.assign(meta, {
      match: () => {
        tried.push(key);
        return null;
      },
    });
  }
  assert.equal(matchChangeRoute("GET", "diff", NO_PROVIDERS)?.key, "GET diff");
  assert.deepEqual(tried, []);
  assert.equal(matchChangeRoute("GET", "no/such/route", NO_PROVIDERS), null);
  assert.deepEqual(tried, [
    "GET review/ops/:id",
    "GET asset/:token",
    "GET artifact-frame/:token",
    "GET repo/:owner/:repo/*",
    "GET user/:login",
    "GET ai/conversations/:id",
    "GET ai/conversations/:id/turns/:turn/stream",
    "GET artifacts/:key/content",
  ]);
});

void test("each pattern route is found by its tail, with what the tail captures", () => {
  const tails = [
    ["GET review/ops/:id", "review/ops/op-1", ["op-1"]],
    ["POST :provider/:operation", "demo/reset", ["demo", "reset"]],
    ["GET asset/:token", "asset/a.b", ["a.b"]],
    ["GET artifact-frame/:token", "artifact-frame/x.y", ["x.y"]],
    ["GET repo/:owner/:repo/*", "repo/octo/smoke/blob/raw", ["octo", "smoke", "blob/raw"]],
    ["POST repo/:owner/:repo/*", "repo/octo/smoke/highlight", ["octo", "smoke", "highlight"]],
    ["GET user/:login", "user/octocat", ["octocat"]],
    ["PATCH notes/:id", "notes/n-1", ["n-1"]],
    ["DELETE notes/:id", "notes/n-1", ["n-1"]],
    ["GET ai/conversations/:id", "ai/conversations/c-1", ["c-1"]],
    ["DELETE ai/conversations/:id", "ai/conversations/c-1", ["c-1"]],
    ["POST ai/conversations/:id/seen", "ai/conversations/c-1/seen", ["c-1"]],
    ["POST ai/conversations/:id/turns", "ai/conversations/c-1/turns", ["c-1"]],
    [
      "POST ai/conversations/:id/turns/:turn/stop",
      "ai/conversations/c-1/turns/t-1/stop",
      ["c-1", "t-1"],
    ],
    [
      "GET ai/conversations/:id/turns/:turn/stream",
      "ai/conversations/c-1/turns/t-1/stream",
      ["c-1", "t-1"],
    ],
    ["GET artifacts/:key/content", "artifacts/123/content", ["123"]],
  ] as const;
  assert.deepEqual(
    Object.entries(CHANGE_ROUTES).flatMap(([key, meta]) => ("match" in meta ? [key] : [])),
    tails.map(([key]) => key),
  );
  for (const [key, tail, captures] of tails) {
    const found = matchChangeRoute(key.slice(0, key.indexOf(" ")), tail, new Set(["demo"]));
    assert.equal(found?.key, key);
    assert.deepEqual([...(found?.params ?? [])], [tail, ...captures]);
  }
  // A pattern's key is not a tail of its own: the token it names matches no pattern.
  assert.equal(matchChangeRoute("GET", "asset/:token", NO_PROVIDERS), null);
});

void test("a declared operation is a route only under a registered provider's name", () => {
  const asked: string[] = [];
  const providers = {
    has: (name: string) => {
      asked.push(name);
      return name === "demo";
    },
  };
  assert.equal(matchChangeRoute("POST", "demo/reset", providers)?.key, "POST :provider/:operation");
  assert.equal(matchChangeRoute("POST", "other/reset", providers), null);
  assert.deepEqual(asked, ["demo", "other"]);
  assert.equal(matchChangeRoute("POST", "demo/reset", NO_PROVIDERS), null);
});
