// Every PR ref the server sends is named by its locator and repo path (browse, search and recent
// rows, each full stack's layers in the activity and identity answers), every stack by its key,
// and every identity id by its identity key.

import { test } from "node:test";
import assert from "node:assert/strict";

import type {
  AuthPayload,
  BrowsePrRow,
  PrActivityPayload,
  PrStackRead,
  PrStackSummaryRead,
} from "@purr/api-types";

import {
  actingWithKeys,
  authWithKeys,
  browseWithKeys,
  wireActivity,
  wireIdentities,
} from "../src/providers/github/wireKeys.ts";
import type { PrKeyRef } from "../src/providers/github/prKeys.ts";
import { startSingleIdentity } from "./helpers/multiAccountServer.ts";
import { isRecord } from "../src/moveService.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { browseOf, recentsOf, searchOf } from "./helpers/serverReads.ts";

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

/** The rows as the wire has them: what the type leaves out is looked for too. */
const listed = (rows: readonly object[]): Record<string, unknown>[] =>
  rows.map((row) => ({ ...row }));

void test("browse, search and recent rows carry their locator", async (t) => {
  const s = await startSingleIdentity(t, "purr-wire-locators-");
  const origin = new URL(s.pr).origin;
  s.gh.respondAlways("search(query:$q", searchAnswer);
  const browse = listed((await browseOf(origin)).rows);
  const search = listed((await searchOf(origin, "widget")).prs);
  for (const rows of [browse, search]) {
    const row = rows.find((r) => r.number === 4);
    assert.ok(row, JSON.stringify(rows));
    assert.equal(row.locator, "github:github.com:octo/smoke#4");
  }
  assert.ok(
    search.every((r) => typeof r.locator === "string"),
    JSON.stringify(search),
  );
  const recent = listed((await recentsOf(origin)).prs);
  assert.ok(recent.length > 0, "the open PR is a recent");
  for (const row of recent) {
    assert.ok(!("owner" in row) && !("repo" in row), JSON.stringify(row));
    assert.equal(row.locator, `github:github.com:${String(row.repoPath)}#${String(row.number)}`);
  }
});

void test("a list row no locator can name is left out", async (t) => {
  const s = await startSingleIdentity(t, "purr-wire-locators-unnamed-");
  const origin = new URL(s.pr).origin;
  const answer: unknown = JSON.parse(searchAnswer);
  assert.ok(isRecord(answer) && isRecord(answer.data) && isRecord(answer.data.search));
  const nodes = answer.data.search.nodes;
  assert.ok(Array.isArray(nodes) && isRecord(nodes[0]));
  answer.data.search.nodes = [...nodes, { ...nodes[0], number: 1234567890, title: "far" }];
  answer.data.search.issueCount = 2;
  s.gh.respondAlways("search(query:$q", JSON.stringify(answer));
  const browse = listed((await browseOf(origin)).rows);
  const search = listed((await searchOf(origin, "widget")).prs);
  for (const rows of [browse, search]) {
    assert.ok(!rows.some((r) => r.number === 1234567890), JSON.stringify(rows));
    assert.equal(rows.find((r) => r.number === 4)?.locator, "github:github.com:octo/smoke#4");
  }
});

const STACK: PrStackRead = {
  number: 9,
  size: 2,
  position: 2,
  baseRefName: "main",
  layers: [
    { number: 3, position: 1, title: "base", state: "OPEN", isDraft: false, headRefName: "a" },
    { number: 4, position: 2, title: "top", state: "OPEN", isDraft: false, headRefName: "b" },
  ],
};

void test("each full stack is keyed and its layers carry their locator, in the PR's repo", () => {
  const host = "ghe.example:8443";
  const asked = [
    { locator: "L-top", ref: { owner: "octo", repo: "smoke", number: 4 } },
    { locator: "L-alone", ref: { owner: "octo", repo: "other", number: 1 } },
    { locator: "L-plain", ref: { owner: "octo", repo: "plain", number: 2 } },
  ];
  const located = wireIdentities(host, asked, {
    identities: {
      "octo/smoke#4": { title: "top", asOf: "2026-01-01T00:00:00Z", stack: STACK },
      "octo/other#1": { title: "alone", asOf: "2026-01-01T00:00:00Z", stack: null },
      "octo/plain#2": { title: "unknown", asOf: "2026-01-01T00:00:00Z" },
      "octo/unasked#5": { title: "unasked", asOf: "2026-01-01T00:00:00Z" },
    },
    remote: { status: "ok", remaining: null },
  });
  assert.deepEqual(Object.keys(located.identities).toSorted(), ["L-alone", "L-plain", "L-top"]);
  assert.equal(located.identities["L-top"]?.stack?.key, `github:${host}:octo/smoke/stack:9`);
  assert.deepEqual(
    located.identities["L-top"]?.stack?.layers.map((layer) => layer.locator),
    ["github:ghe.example:8443:octo/smoke#3", "github:ghe.example:8443:octo/smoke#4"],
  );
  assert.equal(located.identities["L-alone"]?.stack, null);
  assert.ok(!("stack" in (located.identities["L-plain"] ?? {})), "no stack is added");

  const activity: PrActivityPayload<PrStackSummaryRead, PrStackRead> = {
    updatedAt: "",
    headOid: "",
    checksOverall: "none",
    events: [],
    stack: STACK,
  };
  const ref = { owner: "octo", repo: "smoke", number: 4 };
  assert.deepEqual(wireActivity("github.com", ref, activity).stack, {
    ...STACK,
    key: "github:github.com:octo/smoke/stack:9",
    layers: STACK.layers.map((layer) => ({
      ...layer,
      locator: `github:github.com:octo/smoke#${layer.number}`,
    })),
  });
  const summary = { number: 9, size: 2, position: 2, baseRefName: "main" };
  assert.deepEqual(wireActivity("github.com", ref, { ...activity, stack: summary }).stack, {
    ...summary,
    key: "github:github.com:octo/smoke/stack:9",
  });
});

void test("every identity id on the acting, auth and browse answers has its identity key", () => {
  const host = "ghe.example:8443";
  const key = (userId: string) => `github:${host}:${userId}`;
  const ref = { owner: "Octo", repo: "Smoke", number: 4 };
  const acting = actingWithKeys(host, ref, {
    userId: "U_a",
    login: "a",
    revision: "r",
    notice: { reason: "involved", from: { userId: "U_b", login: "b" } },
    choices: [{ userId: "U_c", login: "c" }],
    remembered: { scope: "repo", userId: "U_c", login: "c" },
    needsAuthorising: [{ userId: "U_c", login: "c", org: "o", url: null }],
  });
  assert.equal(acting.identityKey, key("U_a"));
  assert.deepEqual(acting.scopes, {
    repo: { key: "octo/smoke", label: "Octo/Smoke" },
    owner: { key: "octo", label: "Octo" },
  });
  assert.equal(acting.notice?.from?.identityKey, key("U_b"));
  assert.deepEqual(
    [acting.choices[0]?.identityKey, acting.remembered?.identityKey],
    [key("U_c"), key("U_c")],
  );
  assert.equal(acting.needsAuthorising?.[0]?.identityKey, key("U_c"));
  const unbound = actingWithKeys(host, ref, {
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
    capabilities: PROVIDER_COLUMNS.github,
    confirmed: true,
    you: ["a", "team:o/t"],
  });
  assert.equal(auth.identities[0]?.identityKey, key("U_a"));
  assert.deepEqual(auth.you, ["a", "team:o/t"], "`you` holds logins and teams, untouched");
});

/** A browse row as the server reads it, before it goes out. */
const browseRow = (
  fields: Pick<BrowsePrRow<PrKeyRef, PrStackSummaryRead>, "owner" | "repo" | "number" | "stack">,
): BrowsePrRow<PrKeyRef, PrStackSummaryRead> => ({
  source: "search",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  isDraft: false,
  headRefName: "x",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...fields,
});

void test("the browse answer locates each row and keys its stack, its sources already keyed", () => {
  const host = "ghe.example:8443";
  const sources = [{ identityKey: `github:${host}:U_a`, status: "ok" as const }];
  const browse = browseWithKeys(
    host,
    {
      rows: [
        browseRow({
          owner: "Octo",
          repo: "Smoke",
          number: 4,
          stack: { number: 9, size: 2, position: 2, baseRefName: "main" },
        }),
        browseRow({ owner: "octo", repo: "smoke", number: 1234567890 }),
      ],
      total: 2,
      viewer: null,
      remote: { status: "ok", remaining: null },
      sources,
    },
    { several: true },
  );
  assert.equal(browse.rows.length, 1, "a row no locator names is left out");
  const [row] = browse.rows;
  assert.equal(row?.locator, `github:${host}:octo/smoke#4`);
  assert.equal(row?.repoPath, "Octo/Smoke", "the repo as the provider spells it, for display");
  assert.equal(row?.repoName, "Smoke");
  assert.equal(row?.scopes?.repo.scope, `repo:${host}/octo/smoke`);
  assert.equal(row?.scopes?.repo.label, `octo/smoke · ${host}`, "one of several servers");
  assert.ok(row && !("owner" in row) && !("repo" in row), JSON.stringify(row));
  assert.equal(row?.stack?.key, `github:${host}:octo/smoke/stack:9`);
  assert.deepEqual(browse.sources, sources, "sources go out as given");
});
