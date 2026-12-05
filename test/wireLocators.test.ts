// Every PR ref the server sends carries its locator next to the fields it had (browse, search
// and recent rows, each full stack's layers in the activity and identity answers), and every
// identity id its identity key.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { AuthPayload, PrActivityPayload, PrStack } from "@purr/api-types";

import {
  actingWithKeys,
  authWithKeys,
  browseWithKeys,
  locatedActivity,
  locatedIdentities,
} from "../src/providers/github/wireKeys.ts";
import { startSingleIdentity } from "./helpers/multiAccountServer.ts";
import { isRecord } from "../src/moveService.ts";

const searchAnswer = JSON.stringify({
  data: {
    search: {
      issueCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          __typename: "PullRequest",
          number: 4,
          title: "PR 4",
          repository: { nameWithOwner: "Octo/Smoke" },
          commits: { nodes: [] },
        },
      ],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

const rowsOf = async (url: string, field: "rows" | "prs"): Promise<Record<string, unknown>[]> => {
  const res = await fetch(url);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const body: unknown = JSON.parse(text);
  assert.ok(isRecord(body));
  const rows = body[field];
  assert.ok(Array.isArray(rows));
  return rows.filter(isRecord);
};

void test("browse, search and recent rows carry their locator", async (t) => {
  const s = await startSingleIdentity(t, "purr-wire-locators-");
  const origin = new URL(s.pr).origin;
  s.gh.respondAlways("search(query:$q", searchAnswer);
  const browse = await rowsOf(`${origin}/api/prs/browse?filter=involves`, "rows");
  const search = await rowsOf(`${origin}/api/prs/search?q=widget&scope=all`, "prs");
  for (const rows of [browse, search]) {
    const row = rows.find((r) => r.number === 4);
    assert.ok(row, JSON.stringify(rows));
    assert.equal(row.locator, "github:github.com:octo/smoke#4");
  }
  assert.ok(
    search.every((r) => typeof r.locator === "string"),
    JSON.stringify(search),
  );
  const recent = await rowsOf(`${origin}/api/prs/recent`, "prs");
  assert.ok(recent.length > 0, "the open PR is a recent");
  for (const row of recent) {
    assert.equal(
      row.locator,
      `github:github.com:${String(row.owner)}/${String(row.repo)}#${String(row.number)}`,
    );
  }
});

void test("a list row no locator can name goes out without one", async (t) => {
  const s = await startSingleIdentity(t, "purr-wire-locators-unnamed-");
  const origin = new URL(s.pr).origin;
  const answer: unknown = JSON.parse(searchAnswer);
  assert.ok(isRecord(answer) && isRecord(answer.data) && isRecord(answer.data.search));
  const nodes = answer.data.search.nodes;
  assert.ok(Array.isArray(nodes) && isRecord(nodes[0]));
  answer.data.search.nodes = [...nodes, { ...nodes[0], number: 1234567890, title: "far" }];
  answer.data.search.issueCount = 2;
  s.gh.respondAlways("search(query:$q", JSON.stringify(answer));
  const browse = await rowsOf(`${origin}/api/prs/browse?filter=involves`, "rows");
  const search = await rowsOf(`${origin}/api/prs/search?q=widget&scope=all`, "prs");
  for (const rows of [browse, search]) {
    const far = rows.find((r) => r.number === 1234567890);
    assert.ok(far, JSON.stringify(rows));
    assert.ok(!("locator" in far), JSON.stringify(far));
    assert.equal(far.title, "far");
    assert.equal(rows.find((r) => r.number === 4)?.locator, "github:github.com:octo/smoke#4");
  }
});

const STACK: PrStack = {
  number: 9,
  size: 2,
  position: 2,
  baseRefName: "main",
  layers: [
    { number: 3, position: 1, title: "base", state: "OPEN", isDraft: false, headRefName: "a" },
    { number: 4, position: 2, title: "top", state: "OPEN", isDraft: false, headRefName: "b" },
  ],
};

void test("each full stack's layers carry their locator, in the PR's repo", () => {
  const located = locatedIdentities("ghe.example:8443", {
    identities: {
      "octo/smoke#4": { title: "top", asOf: "2026-01-01T00:00:00Z", stack: STACK },
      "octo/other#1": { title: "alone", asOf: "2026-01-01T00:00:00Z", stack: null },
      "octo/plain#2": { title: "unknown", asOf: "2026-01-01T00:00:00Z" },
    },
    remote: { status: "ok", remaining: null },
  });
  assert.deepEqual(
    located.identities["octo/smoke#4"]?.stack?.layers.map((layer) => layer.locator),
    ["github:ghe.example:8443:octo/smoke#3", "github:ghe.example:8443:octo/smoke#4"],
  );
  assert.equal(located.identities["octo/other#1"]?.stack, null);
  assert.ok(!("stack" in (located.identities["octo/plain#2"] ?? {})), "no stack is added");

  const activity: PrActivityPayload = {
    updatedAt: "",
    headOid: "",
    checksOverall: "none",
    events: [],
    stack: STACK,
  };
  const ref = { owner: "octo", repo: "smoke", number: 4 };
  assert.deepEqual(locatedActivity("github.com", ref, activity).stack, {
    ...STACK,
    layers: STACK.layers.map((layer) => ({
      ...layer,
      locator: `github:github.com:octo/smoke#${layer.number}`,
    })),
  });
  const summary = { number: 9, size: 2, position: 2, baseRefName: "main" };
  assert.deepEqual(
    locatedActivity("github.com", ref, { ...activity, stack: summary }).stack,
    summary,
  );
});

void test("every identity id on the acting, auth and browse answers has its identity key", () => {
  const host = "ghe.example:8443";
  const key = (userId: string) => `github:${host}:${userId}`;
  const acting = actingWithKeys(host, {
    userId: "U_a",
    login: "a",
    revision: "r",
    notice: { reason: "involved", from: { userId: "U_b", login: "b" } },
    choices: [{ userId: "U_c", login: "c" }],
    remembered: { scope: "repo", userId: "U_c", login: "c" },
    needsAuthorising: [{ userId: "U_c", login: "c", org: "o", url: null }],
  });
  assert.equal(acting.identityKey, key("U_a"));
  assert.equal(acting.notice?.from?.identityKey, key("U_b"));
  assert.deepEqual(
    [acting.choices[0]?.identityKey, acting.remembered?.identityKey],
    [key("U_c"), key("U_c")],
  );
  assert.equal(acting.needsAuthorising?.[0]?.identityKey, key("U_c"));
  const unbound = actingWithKeys(host, {
    userId: null,
    login: null,
    revision: "r",
    notice: { reason: "default", from: null },
    choices: [],
  });
  assert.equal(unbound.identityKey, null);
  assert.deepEqual(unbound.notice, { reason: "default", from: null });
  assert.ok(!("remembered" in unbound) && !("needsAuthorising" in unbound), "nothing is added");

  const auth = authWithKeys<AuthPayload>(host, {
    revision: "r",
    state: "signed-in",
    reason: null,
    source: "gh",
    host,
    webOrigin: null,
    login: "a",
    credentialStorage: null,
    device: null,
    appAvailable: false,
    identities: [{ userId: "U_a", login: "a", source: "gh", status: "active", confirmed: true }],
    confirmed: true,
    you: ["a", "team:o/t"],
  });
  assert.equal(auth.identities[0]?.identityKey, key("U_a"));
  assert.deepEqual(auth.you, ["a", "team:o/t"], "`you` holds logins and teams, untouched");

  const browse = browseWithKeys(host, {
    rows: [],
    total: 0,
    viewer: null,
    remote: { status: "ok", remaining: null },
    sources: [{ userId: "U_a", status: "ok" }],
  });
  assert.equal(browse.sources?.[0]?.identityKey, key("U_a"));
  const { sources: _sources, ...single } = browse;
  assert.ok(!("sources" in browseWithKeys(host, single)), "one identity's answer gains no sources");
});
