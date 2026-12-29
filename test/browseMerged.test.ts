// The merged browse list (PR 5b, Task B1; spec §4, §11, §8.1 step 3): with two or more
// identities that can act, `POST /api/lists/browse` reads every live identity's own list through its
// own context (budget, cache, rate-limit hold), merges the rows once (`mergeBrowsePages`), lists
// every acting candidate in `sources`, keeps a degraded identity's last good page, and marks a
// first-page row's `via` only when every other identity's list was read now and reaches past it.
//
// Most cases drive `createMergedBrowser` over real identity contexts and real GitHub clients on
// the fake engine (each search answered per login, gated to be slow, or refused by its own
// budget). The route cases run the server: the gate, the All filter, no page-level `as`, and Load.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type {
  ListsBrowsePayload,
  BrowsePrRow,
  BrowseSource,
  FinderScope,
  PrStackSummaryRead,
} from "@purr/api-types";
import type { PrRef } from "@purr/github-refs";
import { createPrBrowser, type PrBrowser } from "../src/browse.ts";
import {
  BROWSE_COVERAGE_MARGIN_MS,
  createMergedBrowser,
  decodeBrowseCursor,
  encodeBrowseCursor,
  extractBrowseTarget,
  isCovered,
  pickAllBrowseIdentity,
  type MergedBrowseOutcome,
  type MergedBrowseRequest,
  type SourceRead,
} from "../src/browseMerged.ts";
import { createWeakOwnerMemo } from "../src/cache.ts";
import { ListChangedError } from "../src/errorAnswers.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { actingCandidates, type IdentityContext } from "../src/identityContexts.ts";
import { createGrace } from "../src/grace.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeAnswer, FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { asHubot, hubot, startWith } from "./helpers/multiAccountServer.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { browseOf, remoteOf } from "./helpers/serverReads.ts";

const octocat = { login: "octocat", userId: "U_octocat" };
const carol = { login: "carol", userId: "U_carol" };
const TTL = 60_001;

/** The identity key the answer names a user by (the fake engine serves github.com). */
const key = (userId: string): string => `github:github.com:${userId}`;

/** A browse row as the merged browser answers it, before the wire names it by locator. */
type RowRead = BrowsePrRow<PrRef, PrStackSummaryRead>;

const MIN = 60_000;
const HOUR = 60 * MIN;

// ---- the fake search ---------------------------------------------------------------------

interface Pr {
  number: number;
  /** ms before the test clock's start. */
  updatedAgo: number;
  createdAgo?: number;
}

let epoch = Date.now();
const iso = (ago: number): string => new Date(epoch - ago).toISOString();

const node = ({ number, updatedAgo, createdAgo }: Pr) => ({
  __typename: "PullRequest",
  number,
  title: `PR ${number}`,
  repository: { nameWithOwner: "octo/smoke" },
  updatedAt: iso(updatedAgo),
  createdAt: iso(createdAgo ?? updatedAgo),
  commits: { nodes: [] },
});

const searchPage = (
  prs: readonly Pr[],
  opts: { cursor?: string; total?: number; remaining?: number } = {},
): string =>
  JSON.stringify({
    data: {
      search: {
        issueCount: opts.total ?? prs.length,
        pageInfo: { hasNextPage: opts.cursor !== undefined, endCursor: opts.cursor ?? null },
        nodes: prs.map(node),
      },
      rateLimit: { cost: 1, remaining: opts.remaining ?? 4900, resetAt: "2099-01-01T00:00:00Z" },
    },
  });

const rateLimitedAnswer = JSON.stringify({
  data: { search: null, rateLimit: { cost: 1, remaining: 0, resetAt: "2099-01-01T00:00:00Z" } },
  errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }],
});

const bodyOf = (request: FakeRecordedRequest): Record<string, unknown> =>
  typeof request.body === "object" && request.body !== null ? { ...request.body } : {};

const isSearch = (request: FakeRecordedRequest): boolean => {
  const query = bodyOf(request).query;
  return typeof query === "string" && query.includes("search(query:$q");
};

const afterOf = (request: FakeRecordedRequest): unknown => {
  const variables = bodyOf(request).variables;
  return typeof variables === "object" && variables !== null && "after" in variables
    ? variables.after
    : undefined;
};

/** Each search's login and cursor, as `login after`, sorted. */
const sentPages = (requests: readonly FakeRecordedRequest[]): string[] =>
  requests
    .filter(isSearch)
    .map((request) => `${request.login ?? "?"} ${String(afterOf(request))}`)
    .toSorted((a, b) => a.localeCompare(b));

const searchesAs = (gh: FakeGitHub, login: string): FakeRecordedRequest[] =>
  gh.requestsAs(login).filter(isSearch);

/** Answers every search with the page for its login (absent: an empty page). */
const answerSearches = (gh: FakeGitHub, pages: Record<string, FakeAnswer>): void => {
  gh.respondAlways("search(query:$q", (request) => {
    const answer = pages[request.login ?? ""];
    return answer === undefined ? searchPage([]) : answer;
  });
};

// ---- the harness ---------------------------------------------------------------------------

const SCOPE: FinderScope = { kind: "repo", owner: "octo", repo: "smoke" };

/** A request without its wait, which `setup` starts for each. */
type Asked = Omit<MergedBrowseRequest, "grace">;

const REQUEST: Asked = {
  scope: SCOPE,
  filter: "involves",
  state: "open",
  sort: "updated-desc",
};

interface Harness {
  gh: FakeGitHub;
  merged: (request: Asked) => Promise<MergedBrowseOutcome>;
  clock: { advance: (ms: number) => void; now: () => number };
  ctxOf: (userId: string) => IdentityContext;
  /** Every user the merged browser looked up a context for. */
  lookedUp: string[];
  /** Users whose context the merged browser is told is not live. */
  hidden: Set<string>;
}

const setup = async (
  t: TestContext,
  opts: {
    others?: { login: string; userId: string }[];
    live?: string[];
    graceMs?: number;
    loaded?: (ctx: IdentityContext) => boolean;
  } = {},
): Promise<Harness> => {
  epoch = Date.now();
  let time = epoch;
  const now = (): number => time;
  const gh = fakeGitHub(t, { others: opts.others ?? [hubot] });
  await gh.account.ready;
  for (const userId of opts.live ?? [hubot.userId]) {
    const ctx = gh.identities.contextFor({ userId });
    await ctx.account.ready;
  }
  const browserOf = createWeakOwnerMemo<IdentityContext, PrBrowser>((ctx) =>
    createPrBrowser({
      github: ctx.github,
      account: ctx.account,
      scope: ctx.scope,
      remote: (request) => ctx.github.searchPrs(request, PROVIDER_COLUMNS.github),
      budget: ctx.github.budget,
      now,
    }),
  );
  const lookedUp: string[] = [];
  const hidden = new Set<string>();
  const merged = createMergedBrowser({
    stored: () => gh.account.identities(),
    candidates: () => actingCandidates(gh.identities),
    liveFor: (userId) => {
      lookedUp.push(userId);
      return hidden.has(userId) ? null : gh.identities.liveFor({ userId });
    },
    loaded: opts.loaded ?? ((ctx) => gh.identities.loaded(ctx)),
    isFollowing: (userId) => gh.identities.isFollowing(userId),
    readingAs: (ctx) => gh.identities.readingAs(ctx),
    stands: (reading) => gh.identities.stands(reading),
    browserOf,
    identityKeyOf: key,
    now,
  });
  return {
    gh,
    merged: async (request) => {
      const grace = createGrace(opts.graceMs ?? 1_000);
      const outcome = (await merged({ ...request, grace }))();
      assert.ok(outcome, "none of its accounts is left");
      return outcome;
    },
    clock: { advance: (ms) => (time += ms), now },
    lookedUp,
    hidden,
    ctxOf: (userId) => {
      const ctx = gh.identities.liveFor({ userId });
      assert.ok(ctx, `${userId} is live`);
      return ctx;
    },
  };
};

const sourceOf = (sources: readonly BrowseSource[], userId: string): BrowseSource => {
  const source = sources.find((s) => s.identityKey === key(userId));
  assert.ok(source, `sources list ${userId}`);
  return source;
};

const numbersOf = (rows: readonly { number: number }[]): number[] => rows.map((row) => row.number);

const rowOf = <R extends { number: number }>(rows: readonly R[], number: number): R => {
  const row = rows.find((r) => r.number === number);
  assert.ok(row, `row #${number} is listed`);
  return row;
};

/** Refuses `ctx`'s next GraphQL reservation: its budget sits under the reserve floor. */
const starve = (ctx: IdentityContext): void => {
  ctx.github.budget.record("graphql", { remaining: 150, resetAt: "2099-01-01T00:00:00Z" });
};

const feed = (ctx: IdentityContext): void => {
  ctx.github.budget.record("graphql", { remaining: 4000, resetAt: "2099-01-01T00:00:00Z" });
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise and whether it has settled yet. */
const track = <T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } => {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  return { promise: tracked, settled: () => settled };
};

// ---- the fan-out ---------------------------------------------------------------------------

void test("two live identities: one row per PR; a PR in both first pages has as [octocat, hubot]; one search per identity, each as its own login", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([
      { number: 1, updatedAgo: 1 * HOUR },
      { number: 2, updatedAgo: 2 * HOUR },
    ]),
    hubot: searchPage([
      { number: 2, updatedAgo: 2 * HOUR },
      { number: 3, updatedAgo: 3 * HOUR },
    ]),
  });
  const answer = await h.merged(REQUEST);
  assert.deepEqual(numbersOf(answer.rows), [1, 2, 3]);
  assert.deepEqual(rowOf(answer.rows, 1).as, [key(octocat.userId)]);
  assert.deepEqual(rowOf(answer.rows, 2).as, [key(octocat.userId), key(hubot.userId)]);
  assert.deepEqual(rowOf(answer.rows, 3).as, [key(hubot.userId)]);
  assert.equal(searchesAs(h.gh, "octocat").length, 1);
  assert.equal(searchesAs(h.gh, "hubot").length, 1);
  assert.equal(h.gh.requests().filter(isSearch).length, 2, "every search went as its own login");
  assert.equal(answer.remote.status, "ok");
  assert.deepEqual(
    answer.sources.map((s) => [s.identityKey, s.status]),
    [
      [key(octocat.userId), "ok"],
      [key(hubot.userId), "ok"],
    ],
  );
  assert.equal(answer.total, 3);
  assert.ok(!("totalExact" in answer) && !("cursor" in answer));
});

void test("sources lists every stored identity; identities=hubot reads only hubot and answers octocat unselected; a stale identities entry reads as all", async (t) => {
  const h = await setup(t, { others: [hubot, carol], live: [hubot.userId, carol.userId] });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
    carol: searchPage([{ number: 3, updatedAgo: HOUR }]),
  });
  const onlyHubot = await h.merged({ ...REQUEST, identities: [hubot.userId] });
  assert.deepEqual(
    onlyHubot.sources.map((s) => [s.identityKey, s.status]),
    [
      [key(octocat.userId), "unselected"],
      [key(hubot.userId), "ok"],
      [key(carol.userId), "unselected"],
    ],
  );
  assert.deepEqual(numbersOf(onlyHubot.rows), [2]);
  assert.equal(searchesAs(h.gh, "octocat").length, 0, "an unselected identity spends nothing");
  assert.equal(searchesAs(h.gh, "carol").length, 0);

  const stale = await h.merged({ ...REQUEST, identities: ["U_gone", "not a header-safe id"] });
  assert.deepEqual(
    stale.sources.map((s) => s.status),
    ["ok", "ok", "ok"],
  );
  assert.deepEqual(numbersOf(stale.rows), [1, 2, 3]);
});

// ---- degraded sources (B1) ------------------------------------------------------------------

void test("octocat ok and hubot budget-refused on first load: remote ok, octocat's rows, hubot budget in sources, no hubot rows", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
  });
  starve(h.ctxOf(hubot.userId));
  const answer = await h.merged(REQUEST);
  assert.equal(answer.remote.status, "ok", "one degraded identity never degrades the list");
  assert.deepEqual(numbersOf(answer.rows), [1]);
  const hubotSource = sourceOf(answer.sources, hubot.userId);
  assert.equal(hubotSource.status, "budget");
  assert.ok(!("lastGoodAt" in hubotSource), "no last good page yet");
  assert.equal(searchesAs(h.gh, "hubot").length, 0, "the refusal spent nothing");
  assert.equal(
    rowOf(answer.rows, 1).via,
    undefined,
    "hubot read nothing, so the row is incomplete",
  );
});

void test("hubot rate-limited after an ok load: hubot's last good rows stay, its source carries lastGoodAt, no row carries via; no second hubot search before resetAt", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([
      { number: 1, updatedAgo: 2 * HOUR },
      { number: 2, updatedAgo: 3 * HOUR },
    ]),
    hubot: searchPage([
      { number: 3, updatedAgo: 1 * HOUR },
      { number: 2, updatedAgo: 3 * HOUR },
    ]),
  });
  const first = await h.merged(REQUEST);
  const hubotReadAt = sourceOf(first.sources, hubot.userId).readAt;
  assert.ok(hubotReadAt);
  assert.deepEqual(rowOf(first.rows, 3).via, [key(hubot.userId)], "complete while both answer");

  h.clock.advance(61_000);
  answerSearches(h.gh, {
    octocat: searchPage([
      { number: 1, updatedAgo: 2 * HOUR },
      { number: 2, updatedAgo: 3 * HOUR },
    ]),
    hubot: rateLimitedAnswer,
  });
  const limited = await h.merged(REQUEST);
  assert.equal(limited.remote.status, "ok");
  const hubotSource = sourceOf(limited.sources, hubot.userId);
  assert.equal(hubotSource.status, "rate-limited");
  assert.equal(hubotSource.lastGoodAt, hubotReadAt);
  assert.deepEqual(numbersOf(limited.rows), [3, 1, 2], "hubot's earlier rows stay");
  assert.deepEqual(rowOf(limited.rows, 2).as, [key(octocat.userId), key(hubot.userId)]);
  for (const row of limited.rows) assert.equal(row.via, undefined, `#${row.number} decides`);
  assert.equal(searchesAs(h.gh, "hubot").length, 2);

  h.clock.advance(61_000);
  const again = await h.merged(REQUEST);
  assert.equal(sourceOf(again.sources, hubot.userId).status, "rate-limited");
  assert.equal(searchesAs(h.gh, "hubot").length, 2, "held until resetAt");
  assert.equal(searchesAs(h.gh, "octocat").length, 3, "octocat keeps refreshing");
});

void test("hubot refused by SSO while octocat answers: hubot's source carries the SSO code, message, org and validated authorize URL", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: {
      status: 403,
      headers: {
        "X-GitHub-SSO": "required; url=https://github.com/orgs/acme/sso?authorization_request=1",
      },
      body: { message: "Resource protected by organization SAML enforcement." },
    },
  });
  const answer = await h.merged(REQUEST);
  assert.equal(answer.remote.status, "ok");
  const hubotSource = sourceOf(answer.sources, hubot.userId);
  assert.equal(hubotSource.status, "error");
  assert.equal(hubotSource.code, "sso-required");
  assert.equal(hubotSource.url, "https://github.com/orgs/acme/sso?authorization_request=1");
  assert.equal(hubotSource.org, "acme");
  assert.ok(hubotSource.message, "the source names what went wrong");
  const octocatSource = sourceOf(answer.sources, octocat.userId);
  assert.ok(!("code" in octocatSource) && !("message" in octocatSource));
});

void test("every read source degraded: remote is the worst status, as with one identity", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, { octocat: rateLimitedAnswer });
  starve(h.ctxOf(hubot.userId));
  const answer = await h.merged(REQUEST);
  assert.equal(answer.remote.status, "rate-limited");
  assert.equal(answer.remote.resetAt, "2099-01-01T00:00:00.000Z");
  assert.ok(answer.remote.nextAttemptAt, "the degraded source's own remote state rides along");
  assert.deepEqual(
    answer.sources.map((s) => s.status),
    ["rate-limited", "budget"],
  );

  const both = await setup(t);
  starve(both.ctxOf(octocat.userId));
  starve(both.ctxOf(hubot.userId));
  const budget = await both.merged(REQUEST);
  assert.equal(budget.remote.status, "budget");
  assert.equal(budget.remote.remaining, 150);
  assert.deepEqual(budget.rows, []);
});

void test("one source under 500 remaining makes remote.remaining that value", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { remaining: 4800 }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { remaining: 450 }),
  });
  const answer = await h.merged(REQUEST);
  assert.equal(answer.remote.status, "ok");
  assert.equal(answer.remote.remaining, 450);
  assert.equal(sourceOf(answer.sources, hubot.userId).remaining, 450);
  assert.equal(sourceOf(answer.sources, octocat.userId).remaining, 4800);
});

// ---- the grace window (I6) -------------------------------------------------------------------

void test("hubot slower than the grace window: octocat's rows with hubot loading (retryAfterMs 1000); the next request within 60 s answers hubot's rows from its cache", async (t) => {
  const h = await setup(t, { graceMs: 40 });
  answerSearches(h.gh, { octocat: searchPage([{ number: 1, updatedAgo: HOUR }]) });
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 2, updatedAgo: HOUR }]),
    {
      as: "hubot",
    },
  );
  const first = await h.merged(REQUEST);
  assert.deepEqual(numbersOf(first.rows), [1]);
  const loading = sourceOf(first.sources, hubot.userId);
  assert.equal(loading.status, "loading");
  assert.equal(loading.retryAfterMs, 1000);
  assert.equal(first.remote.status, "ok");

  slow.release();
  await h.gh.idle();
  await sleep(10);
  h.clock.advance(10_000);
  const next = await h.merged(REQUEST);
  assert.equal(sourceOf(next.sources, hubot.userId).status, "ok");
  assert.deepEqual(numbersOf(next.rows), [1, 2]);
  assert.equal(searchesAs(h.gh, "hubot").length, 1, "the late search landed in hubot's cache");
});

void test("a budget refusal settling at once does not start the grace clock: a slow octocat search still answers its rows", async (t) => {
  const h = await setup(t, { graceMs: 30 });
  starve(h.ctxOf(hubot.userId));
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 1, updatedAgo: HOUR }]),
    { as: "octocat" },
  );
  const answer = track(h.merged(REQUEST));
  await slow.reached();
  await sleep(150);
  assert.equal(answer.settled(), false, "a refusal started the clock");
  slow.release();
  const settled = await answer.promise;
  assert.deepEqual(numbersOf(settled.rows), [1]);
  assert.equal(sourceOf(settled.sources, octocat.userId).status, "ok");
  assert.equal(sourceOf(settled.sources, hubot.userId).status, "budget");
});

void test("a context whose first load has not settled reports loading with retryAfterMs 5000, not signed-out", async (t) => {
  const h = await setup(t, { others: [hubot], live: [] });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
  });
  // Built just now (a tab bind): its account's first load settles in a later turn.
  const ctx = h.gh.identities.contextFor(asHubot);
  assert.equal(h.gh.identities.loaded(ctx), false);
  assert.equal(ctx.account.state().kind, "signed-out", "it reads as signed out until it settles");
  const answer = await h.merged(REQUEST);
  const source = sourceOf(answer.sources, hubot.userId);
  assert.equal(source.status, "loading");
  assert.equal(source.retryAfterMs, 5000);
  assert.equal(searchesAs(h.gh, "hubot").length, 0);
  assert.deepEqual(numbersOf(answer.rows), [1]);
  assert.equal(rowOf(answer.rows, 1).via, undefined, "a loading identity leaves the row open");

  await ctx.account.ready;
  assert.equal(h.gh.identities.loaded(ctx), true);
});

// ---- Load more (I6, R2, R3) ------------------------------------------------------------------

void test("Load more waits for every source in the cursor and reads only those; a forged cursor is refused", async (t) => {
  const h = await setup(t, {
    others: [hubot, carol],
    live: [hubot.userId, carol.userId],
    graceMs: 20,
  });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { cursor: "C_octo_1", total: 10 }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { cursor: "C_hubot_1", total: 20 }),
    carol: searchPage([{ number: 3, updatedAgo: HOUR }]),
  });
  const first = await h.merged(REQUEST);
  assert.ok(first.cursor);
  assert.deepEqual(decodeBrowseCursor(first.cursor, 3), {
    [octocat.userId]: "C_octo_1",
    [hubot.userId]: "C_hubot_1",
  });
  assert.equal(first.totalExact, false);
  assert.equal(first.total, 10 + 20 + 3, "an upper bound while more exists");

  answerSearches(h.gh, {
    octocat: searchPage([{ number: 4, updatedAgo: 5 * HOUR }]),
    carol: searchPage([{ number: 99, updatedAgo: HOUR }]),
  });
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 5, updatedAgo: 6 * HOUR }]),
    { as: "hubot" },
  );
  const before = h.gh.requests().length;
  const more = track(h.merged({ ...REQUEST, after: first.cursor }));
  await slow.reached();
  await sleep(150);
  assert.equal(more.settled(), false, "Load more answered before every source did");
  slow.release();
  const page = await more.promise;
  assert.deepEqual(numbersOf(page.rows), [4, 5]);
  assert.deepEqual(
    sentPages(h.gh.requests().slice(before)),
    ["hubot C_hubot_1", "octocat C_octo_1"],
    "only the sources in the cursor were read, each from its own cursor",
  );
  assert.equal(page.cursor, undefined, "nothing more");
  assert.equal(page.total, 2);

  const searches = h.gh.requests().filter(isSearch).length;
  await assert.rejects(h.merged({ ...REQUEST, after: "not-a-cursor" }), ListChangedError);
  assert.equal(h.gh.requests().filter(isSearch).length, searches, "it never becomes a first page");
});

void test("hubot refused on Load more keeps its incoming cursor; the next Load more with hubot ok continues where it was", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { cursor: "C_octo_1" }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { cursor: "C_hubot_1" }),
  });
  const first = await h.merged(REQUEST);

  answerSearches(h.gh, {
    octocat: searchPage([{ number: 3, updatedAgo: 2 * HOUR }], { cursor: "C_octo_2" }),
    hubot: searchPage([{ number: 4, updatedAgo: 2 * HOUR }]),
  });
  starve(h.ctxOf(hubot.userId));
  const refused = await h.merged({ ...REQUEST, after: first.cursor });
  assert.equal(sourceOf(refused.sources, hubot.userId).status, "budget");
  assert.deepEqual(numbersOf(refused.rows), [3]);
  assert.deepEqual(decodeBrowseCursor(refused.cursor ?? "", 2), {
    [octocat.userId]: "C_octo_2",
    [hubot.userId]: "C_hubot_1",
  });

  assert.ok(refused.total > refused.rows.length, "more exists, so total exceeds the rows");

  // Both refused: no rows, both cursors kept, and total still says more exists.
  starve(h.ctxOf(octocat.userId));
  const bothRefused = await h.merged({ ...REQUEST, after: refused.cursor });
  assert.deepEqual(bothRefused.rows, []);
  assert.deepEqual(
    decodeBrowseCursor(bothRefused.cursor ?? "", 2),
    decodeBrowseCursor(refused.cursor ?? "", 2),
  );
  assert.ok(bothRefused.total > 0);
  assert.equal(bothRefused.totalExact, false);
  feed(h.ctxOf(octocat.userId));

  feed(h.ctxOf(hubot.userId));
  const before = h.gh.requests().length;
  const next = await h.merged({ ...REQUEST, after: refused.cursor });
  assert.deepEqual(sentPages(h.gh.requests().slice(before)), [
    "hubot C_hubot_1",
    "octocat C_octo_2",
  ]);
  assert.ok(
    next.rows.some((row) => row.number === 4),
    "hubot continued where it was",
  );
});

void test("a Load-more answer carries no via on any row (R2)", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { cursor: "C_octo_1" }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { cursor: "C_hubot_1" }),
  });
  const first = await h.merged(REQUEST);
  answerSearches(h.gh, {
    octocat: searchPage([
      { number: 3, updatedAgo: 2 * HOUR },
      { number: 5, updatedAgo: 3 * HOUR },
    ]),
    hubot: searchPage([
      { number: 4, updatedAgo: 2 * HOUR },
      { number: 5, updatedAgo: 3 * HOUR },
    ]),
  });
  const more = await h.merged({ ...REQUEST, after: first.cursor });
  assert.deepEqual(numbersOf(more.rows), [3, 4, 5]);
  assert.deepEqual(rowOf(more.rows, 5).as, [key(octocat.userId), key(hubot.userId)]);
  for (const row of more.rows) assert.ok(!("via" in row), `Load-more row #${row.number} decides`);
});

// ---- liveness ------------------------------------------------------------------------------

void test("hubot signed out: signed-out in sources and its rows drop out", async (t) => {
  const h = await setup(t, { others: [hubot, carol], live: [hubot.userId, carol.userId] });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
    carol: searchPage([{ number: 3, updatedAgo: HOUR }]),
  });
  const first = await h.merged(REQUEST);
  assert.deepEqual(numbersOf(first.rows), [1, 2, 3]);

  // gh no longer holds hubot's token: its next read finds it signed out.
  h.gh.account.ghLogout(hubot.login);
  h.gh.account.advance(TTL);
  h.clock.advance(61_000);
  const signedOut = await h.merged(REQUEST);
  assert.equal(sourceOf(signedOut.sources, hubot.userId).status, "signed-out");
  assert.ok(!("lastGoodAt" in sourceOf(signedOut.sources, hubot.userId)));
  assert.deepEqual(numbersOf(signedOut.rows), [1, 3], "its last good rows are not served");

  // It can no longer act: later answers still list it as signed out, with no lookup and no read.
  const searches = searchesAs(h.gh, "hubot").length;
  h.lookedUp.length = 0;
  h.clock.advance(61_000);
  const later = await h.merged(REQUEST);
  assert.deepEqual(
    later.sources.map((s) => [s.identityKey, s.status]),
    [
      [key(octocat.userId), "ok"],
      [key(hubot.userId), "signed-out"],
      [key(carol.userId), "ok"],
    ],
  );
  assert.ok(!h.lookedUp.includes(hubot.userId), "a signed-out identity's context was looked up");
  assert.equal(searchesAs(h.gh, "hubot").length, searches);
  assert.deepEqual(numbersOf(later.rows), [1, 3]);
  // A signed-out identity named by the filter reads as no selection.
  const named = await h.merged({ ...REQUEST, identities: [hubot.userId] });
  assert.deepEqual(
    named.sources.map((s) => s.status),
    ["ok", "signed-out", "ok"],
  );
});

// ---- completeness (B2, R1) --------------------------------------------------------------------

const prRow = (number: number, updatedAt: string, createdAt = updatedAt): RowRead => ({
  owner: "octo",
  repo: "smoke",
  number,
  source: "scope",
  createdAt,
  updatedAt,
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
});

void test("isCovered: watermark, readAt and margin, exhaustion, status, ranked answers", () => {
  const readAt = Date.parse("2026-11-25T12:00:00Z");
  const read = (over: Partial<SourceRead> = {}): SourceRead => ({
    status: "ok",
    rows: [],
    readAt,
    watermark: "2026-11-25T08:00:00Z",
    cursor: "C",
    ...over,
  });
  const newer = prRow(1, "2026-11-25T10:00:00Z", "2026-11-20T00:00:00Z");
  const older = prRow(2, "2026-11-25T06:00:00Z");
  assert.equal(isCovered(newer, read(), "updated", false), true, "newer than the watermark");
  assert.equal(isCovered(older, read(), "updated", false), false, "older than the watermark");
  assert.equal(
    isCovered(prRow(3, "2026-11-25T08:00:00Z"), read(), "updated", false),
    false,
    "equal sort keys are not covered",
  );
  // The created sort compares createdAt with the watermark.
  assert.equal(isCovered(newer, read(), "created", false), false);
  // On either sort, a row updated within the margin of the read is not covered: a new review
  // request moves updatedAt, not createdAt (R1).
  const createdOld = new Date(readAt - BROWSE_COVERAGE_MARGIN_MS + 1_000).toISOString();
  const recentlyUpdated = prRow(7, createdOld, "2026-11-25T09:00:00Z");
  assert.equal(isCovered(recentlyUpdated, read(), "created", false), false, "R1, created sort");
  assert.equal(
    isCovered(recentlyUpdated, read({ cursor: undefined, watermark: null }), "created", false),
    false,
    "R1, created sort, exhausted",
  );
  assert.equal(
    isCovered(prRow(8, "2026-11-25T10:00:00Z", "2026-11-25T09:00:00Z"), read(), "created", false),
    true,
  );
  // A row newer than the read (minus the margin) is not covered, whatever the watermark.
  const justBefore = new Date(readAt - BROWSE_COVERAGE_MARGIN_MS + 1_000).toISOString();
  assert.equal(isCovered(prRow(4, justBefore), read(), "updated", false), false, "R1");
  const marginOld = new Date(readAt - BROWSE_COVERAGE_MARGIN_MS - 1_000).toISOString();
  assert.equal(isCovered(prRow(5, marginOld), read(), "updated", false), true);
  // An exhausted source covers what it was read past.
  const exhausted = read({ cursor: undefined, watermark: null });
  assert.equal(isCovered(older, exhausted, "updated", false), true, "an exhausted source covers");
  assert.equal(isCovered(prRow(6, justBefore), exhausted, "updated", false), false);
  // Not ok, not covering.
  for (const status of [
    "loading",
    "unselected",
    "skipped",
    "budget",
    "rate-limited",
    "error",
  ] as const) {
    assert.equal(isCovered(newer, read({ status }), "updated", false), false, status);
    assert.equal(isCovered(older, exhausted && { ...exhausted, status }, "updated", false), false);
  }
  // A ranked (text) answer counts only exhausted sources.
  assert.equal(isCovered(newer, read(), "updated", true), false);
  assert.equal(isCovered(older, exhausted, "updated", true), true);
});

void test("first-page via: a row past another identity's window has no via; a single-chip row inside every window decides; loading, degraded, unselected and not-live identities leave rows open; signed-out ones are ignored", async (t) => {
  const h = await setup(t, { others: [hubot, carol], live: [hubot.userId, carol.userId] });
  h.gh.account.ghLogout(carol.login);
  h.gh.account.advance(TTL);
  answerSearches(h.gh, {
    // octocat has more pages: its window reaches back to 4 h.
    octocat: searchPage(
      [
        { number: 1, updatedAgo: 2 * HOUR },
        { number: 2, updatedAgo: 4 * HOUR },
      ],
      { cursor: "C_octo_1" },
    ),
    // hubot is exhausted.
    hubot: searchPage([
      { number: 3, updatedAgo: 3 * HOUR },
      { number: 4, updatedAgo: 10 * HOUR },
    ]),
  });
  const answer = await h.merged(REQUEST);
  assert.equal(sourceOf(answer.sources, carol.userId).status, "signed-out");
  // #4 is on hubot's page 1 and older than octocat's watermark: octocat may list it further on.
  assert.deepEqual(rowOf(answer.rows, 4).as, [key(hubot.userId)]);
  assert.equal(rowOf(answer.rows, 4).via, undefined);
  // #3 is newer than octocat's watermark and older than its read: complete.
  assert.deepEqual(rowOf(answer.rows, 3).via, [key(hubot.userId)]);
  // #1 and #2: hubot is exhausted and read past them.
  assert.deepEqual(rowOf(answer.rows, 1).via, [key(octocat.userId)]);
  assert.deepEqual(rowOf(answer.rows, 2).via, [key(octocat.userId)]);

  // hubot unselected by the filter: octocat's rows stay open.
  const skipped = await h.merged({ ...REQUEST, identities: [octocat.userId] });
  assert.equal(sourceOf(skipped.sources, hubot.userId).status, "unselected");
  for (const row of skipped.rows)
    assert.equal(row.via, undefined, "unselected hubot covers nothing");

  // hubot degraded (budget, its cache expired): its last good rows stay, nothing decides.
  h.clock.advance(61_000);
  starve(h.ctxOf(hubot.userId));
  const degraded = await h.merged(REQUEST);
  assert.equal(sourceOf(degraded.sources, hubot.userId).status, "budget");
  for (const row of degraded.rows) assert.equal(row.via, undefined, `#${row.number} decides`);
});

void test("first-page via: both not-live and loading sources withhold via", async (t) => {
  const h = await setup(t, { others: [hubot], live: [] });
  answerSearches(h.gh, { octocat: searchPage([{ number: 1, updatedAgo: HOUR }]) });
  const notLive = await h.merged(REQUEST);
  assert.equal(sourceOf(notLive.sources, hubot.userId).status, "not-live");
  assert.equal(rowOf(notLive.rows, 1).via, undefined, "not-live withholds via");

  const unsettled = await setup(t, {
    others: [hubot],
    live: [hubot.userId],
    loaded: (ctx) => ctx.kind === "default",
  });
  answerSearches(unsettled.gh, { octocat: searchPage([{ number: 1, updatedAgo: HOUR }]) });
  const loading = await unsettled.merged(REQUEST);
  assert.equal(sourceOf(loading.sources, hubot.userId).status, "loading");
  assert.equal(rowOf(loading.rows, 1).via, undefined, "loading is not ignored");
});

void test("an old PR that just gained a review request for hubot, read fresh as octocat while hubot's page is served from a cache read 58 s earlier: as [octocat], no via (R1)", async (t) => {
  const h = await setup(t);
  // hubot's page is read first and cached (exhausted, nothing recent).
  answerSearches(h.gh, {
    hubot: searchPage([{ number: 2, updatedAgo: 3 * HOUR }]),
    octocat: searchPage([{ number: 1, updatedAgo: 2 * HOUR }]),
  });
  await h.merged({ ...REQUEST, identities: [hubot.userId] });
  assert.equal(searchesAs(h.gh, "hubot").length, 1);

  // 58 s later: PR #7 (old, beyond both pages) gains a review request for hubot. octocat, who
  // once commented, reads it fresh at the top; hubot's page comes from its 58 s old cache.
  h.clock.advance(58_000);
  answerSearches(h.gh, {
    hubot: searchPage([{ number: 7, updatedAgo: -57_000 }]),
    octocat: searchPage([
      { number: 7, updatedAgo: -57_000 },
      { number: 1, updatedAgo: 2 * HOUR },
    ]),
  });
  const answer = await h.merged(REQUEST);
  assert.equal(searchesAs(h.gh, "hubot").length, 1, "hubot answered from its cache");
  const row = rowOf(answer.rows, 7);
  assert.deepEqual(row.as, [key(octocat.userId)]);
  assert.equal(row.via, undefined, "a stale window decided a fresh row");
  assert.deepEqual(rowOf(answer.rows, 1).via, [key(octocat.userId)], "older rows still decide");
});

void test("R1 on the created sort: an old PR that just gained a review request for hubot, read fresh as octocat while hubot's page is 58 s old, carries no via", async (t) => {
  const h = await setup(t);
  const created = { ...REQUEST, sort: "created-desc" as const };
  answerSearches(h.gh, {
    hubot: searchPage([{ number: 2, updatedAgo: 3 * HOUR, createdAgo: 3 * 24 * HOUR }]),
  });
  await h.merged({ ...created, identities: [hubot.userId] });
  h.clock.advance(58_000);
  answerSearches(h.gh, {
    hubot: searchPage([{ number: 7, updatedAgo: -57_000, createdAgo: 30 * 24 * HOUR }]),
    octocat: searchPage([
      { number: 1, updatedAgo: 2 * HOUR, createdAgo: 2 * HOUR },
      { number: 7, updatedAgo: -57_000, createdAgo: 30 * 24 * HOUR },
    ]),
  });
  const answer = await h.merged(created);
  assert.equal(searchesAs(h.gh, "hubot").length, 1, "hubot answered from its cache");
  assert.deepEqual(rowOf(answer.rows, 7).as, [key(octocat.userId)]);
  assert.equal(rowOf(answer.rows, 7).via, undefined, "a stale window decided a fresh row");
  assert.deepEqual(rowOf(answer.rows, 1).via, [key(octocat.userId)]);
  assert.deepEqual(numbersOf(answer.rows), [1, 2, 7], "newest created first");
});

void test("a one-character query with every identity selected reports no source as unselected", async (t) => {
  const h = await setup(t);
  const answer = await h.merged({ ...REQUEST, q: "a" });
  assert.ok(
    answer.sources.every((source) => source.status !== "unselected"),
    "a query GitHub is not asked about read as a filter",
  );
  assert.equal(answer.remote.status, "skipped");
  assert.equal(h.gh.requests().filter(isSearch).length, 0);
});

void test("a read that crossed hubot's generation change is not kept as its last good page", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, { octocat: searchPage([{ number: 1, updatedAgo: HOUR }]) });
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 2, updatedAgo: HOUR }]),
    {
      as: "hubot",
    },
  );
  const answer = h.merged(REQUEST);
  await slow.reached();
  const hubotCtx = h.ctxOf(hubot.userId);
  const before = hubotCtx.account.generation();
  // hubot's token is refused (a new generation), then gh holds a new one: hubot again.
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.ok(hubotCtx.account.generation() > before, "hubot's generation moved");
  h.gh.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  h.gh.account.advance(TTL);
  await hubotCtx.account.lease();
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  slow.release();
  await answer;
  await h.gh.idle();

  h.clock.advance(61_000);
  starve(hubotCtx);
  const degraded = await h.merged(REQUEST);
  const source = sourceOf(degraded.sources, hubot.userId);
  assert.equal(source.status, "budget");
  assert.ok(!("lastGoodAt" in source), "a page read before the change was kept");
  assert.deepEqual(numbersOf(degraded.rows), [1]);
});

void test("a superseded text read answers loading with retryAfterMs 1000", async (t) => {
  const h = await setup(t, { graceMs: 2_000 });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
  });
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 3, updatedAgo: HOUR }]),
    {
      as: "hubot",
    },
  );
  const first = h.merged({ ...REQUEST, q: "first" });
  await slow.reached();
  const second = h.merged({ ...REQUEST, q: "second" });
  await sleep(20);
  const third = h.merged({ ...REQUEST, q: "third" });
  const superseded = await second;
  const source = sourceOf(superseded.sources, hubot.userId);
  assert.equal(source.status, "loading");
  assert.equal(source.retryAfterMs, 1000);
  slow.release();
  await Promise.all([first, third]);
});

void test("the request signal reaches each identity's browser: an aborted parked text search sends nothing", async (t) => {
  const h = await setup(t, { graceMs: 20 });
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
  });
  const slow = h.gh.respondWhenGated(
    "search(query:$q",
    searchPage([{ number: 3, updatedAgo: HOUR }]),
    {
      as: "hubot",
    },
  );
  const first = h.merged({ ...REQUEST, q: "running" });
  await slow.reached();
  const abort = new AbortController();
  const parked = h.merged({ ...REQUEST, q: "parked", signal: abort.signal });
  await sleep(10);
  abort.abort();
  await parked;
  slow.release();
  await first;
  await h.gh.idle();
  await sleep(20);
  const parkedReads = searchesAs(h.gh, "hubot").filter((request) =>
    JSON.stringify(bodyOf(request).variables ?? {}).includes("parked"),
  );
  assert.equal(parkedReads.length, 0, "the aborted search still ran");
});

void test("a text search ignores a cursor: it is a first page", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }]),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }]),
  });
  const after = encodeBrowseCursor({ [octocat.userId]: "C1", [hubot.userId]: "C2" });
  const answer = await h.merged({ ...REQUEST, q: "fix", after });
  assert.deepEqual(rowOf(answer.rows, 1).via, [key(octocat.userId)], "first-page rows decide");
});

void test("Load more: a cursor naming no candidate is refused; an unselected or not-live source drops its cursor; a source with nothing left does not make remote ok", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { cursor: "C_octo_1" }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { cursor: "C_hubot_1" }),
  });
  const first = await h.merged(REQUEST);
  await assert.rejects(
    h.merged({ ...REQUEST, after: encodeBrowseCursor({ U_gone: "C" }) }),
    ListChangedError,
  );

  answerSearches(h.gh, {
    octocat: searchPage([{ number: 3, updatedAgo: 2 * HOUR }], { cursor: "C_octo_2" }),
    hubot: searchPage([{ number: 4, updatedAgo: 2 * HOUR }], { cursor: "C_hubot_2" }),
  });
  const onlyOctocat = await h.merged({
    ...REQUEST,
    identities: [octocat.userId],
    after: first.cursor,
  });
  assert.equal(sourceOf(onlyOctocat.sources, hubot.userId).status, "unselected");
  assert.deepEqual(decodeBrowseCursor(onlyOctocat.cursor ?? "", 2), {
    [octocat.userId]: "C_octo_2",
  });

  h.hidden.add(hubot.userId);
  const notLive = await h.merged({ ...REQUEST, after: first.cursor });
  assert.equal(sourceOf(notLive.sources, hubot.userId).status, "not-live");
  assert.deepEqual(decodeBrowseCursor(notLive.cursor ?? "", 2), { [octocat.userId]: "C_octo_2" });
  h.hidden.clear();

  // Only hubot has more; it is refused, so the Load more is degraded, as with one identity.
  starve(h.ctxOf(hubot.userId));
  const hubotOnly = await h.merged({
    ...REQUEST,
    after: encodeBrowseCursor({ [hubot.userId]: "C_hubot_1" }),
  });
  assert.equal(sourceOf(hubotOnly.sources, octocat.userId).status, "ok");
  assert.equal(hubotOnly.remote.status, "budget");
});

// ---- text search (M7) -------------------------------------------------------------------------

void test("merged text search: searchRank is the smallest per-source rank; only exhausted sources cover", async (t) => {
  const h = await setup(t);
  answerSearches(h.gh, {
    // octocat has more matches past its first 25.
    octocat: searchPage(
      [
        { number: 1, updatedAgo: 1 * HOUR },
        { number: 2, updatedAgo: 2 * HOUR },
        { number: 3, updatedAgo: 3 * HOUR },
      ],
      { cursor: "C_text" },
    ),
    hubot: searchPage([
      { number: 3, updatedAgo: 3 * HOUR },
      { number: 4, updatedAgo: 9 * HOUR },
    ]),
  });
  const answer = await h.merged({ ...REQUEST, q: "fix" });
  assert.equal(rowOf(answer.rows, 3).searchRank, 0, "hubot ranked #3 first");
  assert.deepEqual(rowOf(answer.rows, 3).as, [key(octocat.userId), key(hubot.userId)]);
  assert.deepEqual(
    answer.rows.map((row) => [row.number, row.searchRank]),
    [
      [1, 0],
      [3, 0],
      [2, 1],
      [4, 1],
    ],
    "by rank, ties by stored order",
  );
  // hubot is exhausted, so octocat's rows decide; octocat is not, so hubot's #4 does not.
  assert.deepEqual(rowOf(answer.rows, 1).via, [key(octocat.userId)]);
  assert.equal(rowOf(answer.rows, 4).via, undefined);
});

// ---- the cursor ---------------------------------------------------------------------------------

void test("the composite cursor round-trips and refuses anything out of bounds", () => {
  const cursors = { U_octocat: "Y3Vyc29yOjUw", U_hubot: "Y3Vyc29yOjEw" };
  assert.deepEqual(decodeBrowseCursor(encodeBrowseCursor(cursors), 2), cursors);
  for (const raw of ["", "not-a-cursor", Buffer.from("[1,2]").toString("base64url")]) {
    assert.equal(decodeBrowseCursor(raw, 2), null, raw);
  }
  const place = (length: number): string => encodeBrowseCursor({ U_a: "c".repeat(length) });
  assert.deepEqual(decodeBrowseCursor(place(512), 1), { U_a: "c".repeat(512) });
  assert.equal(decodeBrowseCursor(place(513), 1), null);
  assert.equal(decodeBrowseCursor(encodeBrowseCursor({ "U a": "c" }), 1), null);
  assert.equal(decodeBrowseCursor(encodeBrowseCursor({ U_a: "" }), 1), null);
  // Longer than the accounts there are can need: refused before it is read.
  const long = encodeBrowseCursor(
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`U_${i}`, "c".repeat(512)])),
  );
  assert.equal(Object.keys(decodeBrowseCursor(long, 12) ?? {}).length, 12);
  assert.equal(decodeBrowseCursor(long, 1), null);
});

// ---- the route ------------------------------------------------------------------------------------

const routePages = {
  octocat: searchPage([
    { number: 1, updatedAgo: 2 * HOUR },
    { number: 2, updatedAgo: 3 * HOUR },
  ]),
  hubot: searchPage([
    { number: 2, updatedAgo: 3 * HOUR },
    { number: 3, updatedAgo: 4 * HOUR },
  ]),
};

void test("the route: two live identities answer one merged page with sources and no page-level as; each search goes as its own login", async (t) => {
  epoch = Date.now();
  const s = await startWith(t, "purr-browse-merged-route-", { others: [hubot] });
  await s.identities.contextFor(asHubot).account.ready;
  answerSearches(s.gh, routePages);
  const page = await browseOf(new URL(s.pr).origin);
  assert.ok(!("as" in page), "a merged answer carries no page-level as");
  assert.deepEqual(
    page.sources.map((source) => [source.identityKey, source.status]),
    [
      [key(octocat.userId), "ok"],
      [key(hubot.userId), "ok"],
    ],
  );
  assert.deepEqual(numbersOf(page.rows), [1, 2, 3]);
  assert.deepEqual(rowOf(page.rows, 2).as, [key(octocat.userId), key(hubot.userId)]);
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "octocat").length, 1);
  assert.equal(searchesAs(s.gh, "hubot").length, 1);
});

void test("the route: filter=all keeps 1 GitHub search, returns sources, omits via, and supports org/repo-aware selection and the accounts named", async (t) => {
  const s = await startWith(t, "purr-browse-merged-all-", { others: [hubot] });
  await s.identities.contextFor(asHubot).account.ready;
  answerSearches(s.gh, routePages);
  const page = await browseOf(new URL(s.pr).origin, {
    filter: "all",
    scope: "repo:github.com/octo/smoke",
  });
  assert.ok(!("as" in page), "no page-level as on the All page (B2)");
  assert.deepEqual(
    page.sources.map((source) => [source.identityKey, source.status]),
    [
      [key(octocat.userId), "ok"],
      [key(hubot.userId), "unselected"],
    ],
  );
  for (const row of page.rows) {
    assert.deepEqual(row.as, [key(octocat.userId)]);
    assert.ok(!("via" in row), "unselected identity withholds via");
  }
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "octocat").length, 1);
  assert.equal(searchesAs(s.gh, "hubot").length, 0);

  // Naming hubot switches All to hubot with 1 search.
  const hubotPage = await browseOf(new URL(s.pr).origin, {
    filter: "all",
    scope: "repo:github.com/octo/smoke",
    identities: [key(hubot.userId)],
  });
  assert.deepEqual(
    hubotPage.sources.map((source) => [source.identityKey, source.status]),
    [
      [key(octocat.userId), "unselected"],
      [key(hubot.userId), "ok"],
    ],
  );
  assert.deepEqual(numbersOf(hubotPage.rows), [2, 3]);
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "octocat").length, 1);
  assert.equal(searchesAs(s.gh, "hubot").length, 1);
});

void test("extractBrowseTarget parses repo/owner scope and q qualifiers while ignoring quoted phrases", () => {
  assert.deepEqual(extractBrowseTarget({ kind: "repo", owner: "Acme", repo: "Web" }, undefined), {
    owner: "acme",
    repo: "web",
  });
  assert.deepEqual(extractBrowseTarget({ kind: "owner", owner: "Acme" }, undefined), {
    owner: "acme",
  });
  assert.deepEqual(extractBrowseTarget({ kind: "global" }, "repo:Acme/Web fix"), {
    owner: "acme",
    repo: "web",
  });
  assert.deepEqual(extractBrowseTarget({ kind: "global" }, 'org:Acme "repo:other/ignored" bug'), {
    owner: "acme",
  });
  assert.deepEqual(extractBrowseTarget({ kind: "global" }, "repo:acme/web repo:acme/api"), {
    owner: "acme",
  });
  assert.equal(extractBrowseTarget({ kind: "global" }, "repo:acme/web repo:other/api"), null);
  assert.equal(extractBrowseTarget({ kind: "global" }, "plain text"), null);
});

void test("pickAllBrowseIdentity prefers explicit identity, then remembered choice, then positive reach, then default", async (t) => {
  const { createInMemoryIdentityChoices } = await import("../src/identityChoices.ts");
  const { createInMemoryIdentityReach } = await import("../src/reach.ts");
  const both = await setup(t, { others: [hubot] });
  const choices = createInMemoryIdentityChoices();
  const reach = createInMemoryIdentityReach();
  const candidates = actingCandidates(both.gh.identities).map((c) => ({
    ...c,
    credentialAt: `cred-${c.userId}`,
  }));
  const pick = (opts: {
    requestedIdentities?: readonly string[];
    target: { owner: string; repo?: string } | null;
  }) =>
    pickAllBrowseIdentity({
      candidates,
      requestedIdentities: opts.requestedIdentities,
      target: opts.target,
      liveFor: (userId) => both.gh.identities.liveFor({ userId }),
      loaded: (ctx) => both.gh.identities.loaded(ctx),
      choices: () => choices,
      reach: () => reach,
      defaultUserId: octocat.userId,
      now: both.clock.now,
    });

  // 1. No target -> default (octocat).
  assert.equal(pick({ target: null }), octocat.userId);

  // 2. Reach gives hubot private repo access to acme/app -> picks hubot.
  reach.setRefreshed(
    hubot.userId,
    {
      refreshedAt: new Date(both.clock.now()).toISOString(),
      credentialAt: `cred-${hubot.userId}`,
      orgs: ["acme"],
      repos: ["acme/app"],
      privateRepos: ["acme/app"],
      teams: [],
      needsAuthorising: [],
      complete: { orgs: true, repos: true, teams: true },
    },
    both.clock.now(),
  );
  assert.equal(pick({ target: { owner: "acme", repo: "app" } }), hubot.userId);
  assert.equal(pick({ target: { owner: "acme" } }), hubot.userId);

  // 3. Remembered choice overrides reach!
  choices.remember("acme", "app", "repo", octocat.userId);
  assert.equal(pick({ target: { owner: "acme", repo: "app" } }), octocat.userId);

  // 4. Explicit ?identities= overrides remembered choice!
  assert.equal(
    pick({ requestedIdentities: [hubot.userId], target: { owner: "acme", repo: "app" } }),
    hubot.userId,
  );

  // 5. If hubot has ownerNeedsSso for corp and octocat does not, avoids hubot.
  reach.noteNeedsAuthorising(hubot.userId, { login: "corp" }, `cred-${hubot.userId}`);
  assert.equal(pick({ target: { owner: "corp" } }), octocat.userId);
});

/** A fresh-looking reach snapshot: `acme` and `acme/app` visible, or withheld by SAML. */
const reachSnapshot = (refreshedAt: number, credentialAt: string, withheld: boolean) => ({
  refreshedAt: new Date(refreshedAt).toISOString(),
  credentialAt,
  orgs: withheld ? [] : ["acme"],
  repos: withheld ? [] : ["acme/app"],
  privateRepos: withheld ? [] : ["acme/app"],
  teams: [],
  needsAuthorising: withheld ? [{ login: "acme" }] : [],
  complete: { orgs: true, repos: true, teams: true },
});

void test("pickAllBrowseIdentity ignores reach that is too old or from a replaced credential, for a repo and an owner", async (t) => {
  const { createInMemoryIdentityChoices } = await import("../src/identityChoices.ts");
  const { createInMemoryIdentityReach, INFERRED_REACH_MAX_AGE_MS } =
    await import("../src/reach.ts");
  const both = await setup(t, { others: [hubot] });
  const reach = createInMemoryIdentityReach();
  const now = both.clock.now();
  const candidates = actingCandidates(both.gh.identities).map((c) => ({
    ...c,
    credentialAt: `cred-${c.userId}`,
  }));
  const pick = (target: { owner: string; repo?: string }) =>
    pickAllBrowseIdentity({
      candidates,
      target,
      liveFor: (userId) => both.gh.identities.liveFor({ userId }),
      loaded: (ctx) => both.gh.identities.loaded(ctx),
      choices: createInMemoryIdentityChoices,
      reach: () => reach,
      defaultUserId: octocat.userId,
      now: () => now,
    });

  // The default's SAML refusal came from a credential it no longer uses; the other identity's
  // access to the repo was recorded too long ago. Neither decides: the default serves.
  reach.setRefreshed(octocat.userId, reachSnapshot(now, "previous-credential", true), now);
  reach.setRefreshed(
    hubot.userId,
    reachSnapshot(now - INFERRED_REACH_MAX_AGE_MS - 1, `cred-${hubot.userId}`, false),
    now,
  );
  assert.equal(pick({ owner: "acme", repo: "app" }), octocat.userId);
  assert.equal(pick({ owner: "acme" }), octocat.userId);

  // The same facts, fresh and under the current credentials, do decide.
  reach.setRefreshed(octocat.userId, reachSnapshot(now, `cred-${octocat.userId}`, true), now);
  reach.setRefreshed(hubot.userId, reachSnapshot(now, `cred-${hubot.userId}`, false), now);
  assert.equal(pick({ owner: "acme", repo: "app" }), hubot.userId);
  assert.equal(pick({ owner: "acme" }), hubot.userId);
});

void test("the route: filter=all marks unloaded non-chosen identities as not-live without building them", async (t) => {
  const s = await startWith(t, "purr-browse-merged-all-notlive-", { others: [hubot] });
  answerSearches(s.gh, routePages);
  const page = await browseOf(new URL(s.pr).origin, {
    filter: "all",
    scope: "repo:github.com/octo/smoke",
  });
  assert.deepEqual(
    page.sources.map((source) => [source.identityKey, source.status]),
    [
      [key(octocat.userId), "ok"],
      [key(hubot.userId), "not-live"],
    ],
  );
  assert.equal(s.identities.liveFor(asHubot), null, "hubot stays unloaded");
  assert.equal(searchesAs(s.gh, "octocat").length, 1);
  assert.equal(searchesAs(s.gh, "hubot").length, 0);
});

const statusesOf = (page: ListsBrowsePayload): (readonly [string, string])[] =>
  page.sources.map((source) => [source.identityKey, source.status] as const);

void test("the route: with the default signed out, browse serves through the one identity left (explicit, involvement and All), listing the default as signed out", async (t) => {
  epoch = Date.now();
  const s = await startWith(t, "purr-browse-merged-default-out-", { others: [hubot] });
  await s.identities.contextFor(asHubot).account.ready;
  answerSearches(s.gh, routePages);
  s.gh.account.ghLogout(octocat.login);
  s.gh.account.advance(TTL);
  await s.gh.account.lease().catch(() => null);
  assert.equal(s.gh.account.state().kind, "signed-out");
  const expected = [
    [key(octocat.userId), "signed-out"],
    [key(hubot.userId), "ok"],
  ];

  const explicit = await browseOf(new URL(s.pr).origin, { identities: [key(hubot.userId)] });
  assert.deepEqual(numbersOf(explicit.rows), [2, 3]);
  assert.deepEqual(statusesOf(explicit), expected);
  const all = await browseOf(new URL(s.pr).origin, {
    filter: "all",
    scope: "repo:github.com/octo/smoke",
  });
  assert.deepEqual(numbersOf(all.rows), [2, 3]);
  assert.deepEqual(statusesOf(all), expected);
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "octocat").length, 0);
  assert.equal(searchesAs(s.gh, "hubot").length, 2);
});

void test("the route: with only the default able to act, the answer still lists every stored identity with its state; with nobody able to act, each is signed out", async (t) => {
  epoch = Date.now();
  const s = await startWith(t, "purr-browse-merged-one-acts-", { others: [hubot] });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerSearches(s.gh, routePages);
  s.gh.account.ghLogout(hubot.login);
  s.gh.account.advance(TTL);
  await hubotCtx.account.lease().catch(() => null);
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  const page = await browseOf(new URL(s.pr).origin, {
    filter: "all",
    scope: "repo:github.com/octo/smoke",
    identities: [key(hubot.userId)],
  });
  assert.deepEqual(numbersOf(page.rows), [1, 2]);
  assert.deepEqual(statusesOf(page), [
    [key(octocat.userId), "ok"],
    [key(hubot.userId), "signed-out"],
  ]);
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "octocat").length, 1, "still one search");
  assert.equal(searchesAs(s.gh, "hubot").length, 0);

  s.gh.account.ghLogout(octocat.login);
  s.gh.account.advance(TTL);
  await s.gh.account.lease().catch(() => null);
  const nobody = await browseOf(new URL(s.pr).origin);
  assert.deepEqual(nobody.rows, []);
  assert.equal(remoteOf(nobody).status, "error");
  assert.deepEqual(statusesOf(nobody), [
    [key(octocat.userId), "signed-out"],
    [key(hubot.userId), "signed-out"],
  ]);
});

void test("the route: hubot not live answers not-live with no request as hubot and no credential read; Load (with the account revision) builds hubot and the next answer includes its rows; a stale revision is rejected", async (t) => {
  epoch = Date.now();
  const s = await startWith(t, "purr-browse-merged-load-", { others: [hubot] });
  answerSearches(s.gh, routePages);
  const before = await browseOf(new URL(s.pr).origin);
  assert.equal(sourceOf(before.sources ?? [], hubot.userId).status, "not-live");
  assert.deepEqual(numbersOf(before.rows), [1, 2]);
  await s.gh.idle();
  assert.equal(searchesAs(s.gh, "hubot").length, 0);
  assert.equal(s.identities.liveFor(asHubot), null, "listing built hubot's context");
  assert.deepEqual(s.identities.live(), [s.identities.default], "a credential was read");

  const origin = new URL(s.pr).origin;
  const stale = await fetch(`${origin}/api/hosts/github.com/auth/identities/load`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": "stale-revision" },
    body: JSON.stringify({ identityKey: key(hubot.userId) }),
  });
  assert.equal(stale.status, 409);
  assert.equal(s.identities.liveFor(asHubot), null, "a stale Load built hubot's context");

  const unknown = await fetch(`${origin}/api/hosts/github.com/auth/identities/load`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ identityKey: key("U_nobody") }),
  });
  assert.equal(unknown.status, 409, "an identity that is not stored reads as an account change");

  const loaded = await fetch(`${origin}/api/hosts/github.com/auth/identities/load`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ identityKey: key(hubot.userId) }),
  });
  const text = await loaded.text();
  assert.equal(loaded.status, 200, text);
  const auth: unknown = JSON.parse(text);
  assert.ok(typeof auth === "object" && auth !== null && "identities" in auth, "an auth answer");
  assert.ok(s.identities.liveFor(asHubot), "Load built hubot's context");

  const after = await browseOf(new URL(s.pr).origin);
  assert.equal(sourceOf(after.sources ?? [], hubot.userId).status, "ok");
  assert.deepEqual(numbersOf(after.rows), [1, 2, 3]);
});

void test("when hubot drops below 500 remaining, next refresh refreshes octocat from GitHub, skips hubot with 0 calls, and serves hubot's lastGood rows", async (t) => {
  const both = await setup(t, { others: [hubot] });
  answerSearches(both.gh, {
    octocat: searchPage([{ number: 1, updatedAgo: HOUR }], { remaining: 4800 }),
    hubot: searchPage([{ number: 2, updatedAgo: HOUR }], { remaining: 450 }),
  });

  // First load fetches both; hubot's response reports remaining: 450 (< 500 floor).
  const first = await both.merged(REQUEST);
  assert.deepEqual(numbersOf(first.rows), [1, 2]);
  assert.equal(sourceOf(first.sources, hubot.userId).status, "ok");
  assert.equal(sourceOf(first.sources, hubot.userId).remaining, 450);
  const octoCallsBefore = both.gh.requestsAs(octocat.login).length;
  const hubotCallsBefore = both.gh.requestsAs(hubot.login).length;

  // Advance past the 60s first-page TTL and swap octocat's response to verify a fresh fetch.
  both.clock.advance(61_000);
  both.gh.respondAlways(
    "search(query:$q",
    searchPage([{ number: 3, updatedAgo: HOUR }], { remaining: 4799 }),
    { as: octocat.login },
  );

  const second = await both.merged({ ...REQUEST, background: true });
  assert.equal(both.gh.requestsAs(octocat.login).length, octoCallsBefore + 1, "octocat refreshed");
  assert.equal(both.gh.requestsAs(hubot.login).length, hubotCallsBefore, "hubot made 0 calls");
  assert.deepEqual(
    numbersOf(second.rows),
    [3, 2],
    "hubot's lastGood row stays alongside octocat's fresh row",
  );
  assert.equal(second.remote.status, "ok");
  const hubotSrc = sourceOf(second.sources, hubot.userId);
  assert.equal(hubotSrc.status, "budget");
  assert.equal(hubotSrc.remaining, 450);
  assert.ok(hubotSrc.lastGoodAt !== undefined, "hubot reports lastGoodAt");
  assert.equal(hubotSrc.resetAt, "2099-01-01T00:00:00Z");
});
