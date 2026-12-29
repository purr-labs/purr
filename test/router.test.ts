// The router (spec §8.1, §11): which stored identity opens a PR. It gathers routing's inputs
// through live identities only — a remembered choice, the inbox row, one routing read per
// live identity tried, one permission read per tied live identity — and hands them to
// `decide`. It never builds a context to try a PR, never waits on a refused budget, bounds
// every read, and never throws.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  answerPermissionAs,
  answerRoutingAs,
  answerRoutingByDefault,
  permissionAnswer,
  routingAnswer,
} from "./helpers/multiAccountServer.ts";
import { createInMemorySettingsStore, setActive } from "../src/account/settings.ts";
import { createInMemoryIdentityChoices, type IdentityChoices } from "../src/identityChoices.ts";
import type { IdentityContext, IdentityContexts } from "../src/identityContexts.ts";
import {
  createInMemoryIdentityReach,
  type IdentityReachStore,
  type ReachSnapshot,
} from "../src/reach.ts";
import {
  createReachController,
  SURPRISE_COOLDOWN_MS,
  type SurpriseEvent,
} from "../src/reachController.ts";
import {
  createRouter,
  REPO_INVOLVEMENT_TIMEOUT_MS,
  ROUTING_READ_TIMEOUT_MS,
  type RouteResult,
} from "../src/routing.ts";

const hubot = { login: "hubot", userId: "U_hubot" };
const mona = { login: "mona", userId: "U_mona" };
const ref = { owner: "octo", repo: "smoke", number: 2 };
const TTL = 60_001;

const isOperation =
  (operation: string) =>
  (request: FakeRecordedRequest): boolean => {
    const body = request.body;
    return (
      typeof body === "object" &&
      body !== null &&
      "query" in body &&
      typeof body.query === "string" &&
      body.query.includes(`query ${operation}(`)
    );
  };

/** Logins of the routing reads sent so far, in order. */
const routingReads = (gh: FakeGitHub): (string | null)[] =>
  gh
    .requests()
    .filter(isOperation("PurrPullRequestRouting"))
    .map((r) => r.login);

/** Logins of the write-access reads sent so far, in order. */
const permissionReads = (gh: FakeGitHub): (string | null)[] =>
  gh
    .requests()
    .filter(isOperation("PurrRepoPermission"))
    .map((r) => r.login);

/**
 * octocat (active, the default) plus `others`; `live` users get a pinned context, built in
 * that order. Every routing read answers octocat requested (READ) unless a test says else.
 */
const setup = async (
  t: TestContext,
  options: {
    others?: { login: string; userId: string }[];
    live?: string[];
    gh?: FakeGitHub;
  } = {},
) => {
  const gh = options.gh ?? fakeGitHub(t, { others: options.others ?? [] });
  await gh.account.ready;
  answerRoutingByDefault(gh);
  for (const userId of options.live ?? []) {
    await gh.identities.contextFor({ userId }).account.ready;
  }
  const choices = createInMemoryIdentityChoices();
  let opened = 0;
  const router = (contexts: IdentityContexts = gh.identities) =>
    createRouter({
      contexts,
      choices: (): IdentityChoices => {
        opened += 1;
        return choices;
      },
    });
  return { gh, choices, router, opened: () => opened };
};

/** Signs `login`'s live pinned context out, so it cannot act. */
const signOut = async (gh: FakeGitHub, user: { login: string; userId: string }) => {
  const ctx = gh.identities.contextFor({ userId: user.userId });
  await ctx.account.ready;
  gh.account.ghLogout(user.login);
  gh.account.advance(TTL);
  await assert.rejects(ctx.account.lease());
  assert.equal(ctx.account.state().kind, "signed-out");
};

/** One turn of the event loop (setImmediate, which the tests' mocked timers leave real). */
const turn = (): Promise<undefined> =>
  new Promise((resolve) => setImmediate(() => resolve(undefined)));

const outcomeOf = (result: RouteResult | null) => {
  assert.ok(result, "routing ran");
  return result.outcome;
};

void test("with one candidate the router reads nothing", async (t) => {
  // One stored identity.
  const alone = await setup(t);
  assert.equal(await alone.router().route(ref, {}), null);
  assert.deepEqual(routingReads(alone.gh), []);
  assert.equal(alone.opened(), 0, "the choices file is never opened");

  // A second stored identity that cannot act (signed out) is not a candidate.
  const pair = await setup(t, { others: [hubot] });
  await signOut(pair.gh, hubot);
  assert.equal(await pair.router().route(ref, { via: [hubot.userId] }), null);
  assert.deepEqual(routingReads(pair.gh), []);
  assert.deepEqual(permissionReads(pair.gh), []);
  assert.equal(pair.opened(), 0);
});

void test("with the default signed out, the one identity left opens the PR with no read", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  s.gh.account.ghLogout("octocat");
  s.gh.account.advance(TTL);
  await assert.rejects(s.gh.account.lease());
  assert.deepEqual(outcomeOf(await s.router().route(ref, {})), {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(routingReads(s.gh), []);
  assert.deepEqual(permissionReads(s.gh), []);
  assert.equal(s.opened(), 0, "the choices file is never opened");
});

void test("a remembered choice decides with no request", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  s.choices.remember("Octo", "Smoke", "repo", hubot.userId);

  const result = await s.router().route(ref, {});

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 2,
    guess: null,
    notFound: false,
  });
  assert.equal(result?.input.remembered, hubot.userId);
  assert.deepEqual(routingReads(s.gh), []);
  assert.deepEqual(permissionReads(s.gh), []);
});

void test("a remembered choice for an identity that cannot act is ignored", async (t) => {
  const s = await setup(t, { others: [hubot, mona] });
  await signOut(s.gh, mona);
  s.choices.remember("octo", "smoke", "owner", mona.userId);

  const result = await s.router().route(ref, {});

  // Routing reads instead: octocat is the requested reviewer.
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.equal(result?.input.remembered, null);
  assert.deepEqual(
    result?.input.candidates.map((c) => c.userId),
    ["U_octocat", hubot.userId],
  );
  assert.deepEqual(routingReads(s.gh), ["octocat"]);
});

void test("a row identity decides with no request", async (t) => {
  // hubot has no live context: the winner is returned as is, for the binding to build.
  const s = await setup(t, { others: [hubot] });

  const result = await s.router().route(ref, { via: [hubot.userId] });

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 3,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(result?.input.via, [hubot.userId]);
  assert.deepEqual(routingReads(s.gh), []);
  assert.deepEqual(s.gh.identities.live(), [s.gh.identities.default], "no context built");
});

void test("the routing read goes to the default first", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  answerRoutingAs(s.gh, "hubot", { author: "author", requestedReviewers: ["hubot"] });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat"], "a found PR stops the trial");
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.visible ?? [])], ["U_octocat"]);
  assert.equal(result?.input.permissions.get("U_octocat"), "read");
});

void test("a not-visible answer from the default tries the next live identity", async (t) => {
  // Stored order hubot, mona; pinned contexts built mona first: the trial follows creation.
  const s = await setup(t, { others: [hubot, mona], live: [mona.userId, hubot.userId] });
  answerRoutingAs(s.gh, "octocat", "not-visible");
  answerRoutingAs(s.gh, "mona", "not-visible");
  answerRoutingAs(s.gh, "hubot", { author: "author", requestedReviewers: ["hubot"] });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat", "mona", "hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])].toSorted(), ["U_mona", "U_octocat"]);
});

void test("a missing PR in a visible repo is not tried as other identities", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  answerRoutingAs(s.gh, "octocat", "no-such-pr");

  const result = await s.router().route(ref, {});

  assert.equal(s.gh.requests().length, 1, "one request in total");
  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: null,
    notFound: true,
  });
  assert.equal(result?.input.reach.noSuchPr, true);
});

void test("an identity without a live context is never read", async (t) => {
  const s = await setup(t, { others: [hubot] });
  answerRoutingAs(s.gh, "octocat", "not-visible");

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual(s.gh.identities.live(), [s.gh.identities.default], "no context built");
  assert.deepEqual(
    result?.input.candidates.map((c) => [c.userId, c.live, c.isDefault]),
    [
      ["U_octocat", true, true],
      [hubot.userId, false, false],
    ],
  );
  // The one identity left that might see the repo, returned without a context.
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });
});

void test("a tie asks write access only of tied live identities the read did not cover", async (t) => {
  // All three are requested reviewers. octocat's read gave its permission; mona has no
  // context; only hubot is asked.
  const s = await setup(t, { others: [hubot, mona], live: [hubot.userId] });
  answerRoutingAs(s.gh, "octocat", {
    author: "author",
    requestedReviewers: ["octocat", "hubot", "mona"],
    permission: "READ",
  });
  answerPermissionAs(s.gh, "hubot", "WRITE");

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual(permissionReads(s.gh), ["hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 6,
    guess: "write-access",
    notFound: false,
  });
  assert.equal(result?.input.permissionsAsked, true);
  assert.deepEqual(Object.fromEntries(result?.input.permissions ?? []), {
    U_octocat: "read",
    U_hubot: "write",
  });
});

void test("every live identity skipped by budget is an unchecked guess without waiting", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  s.gh.github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  s.gh.identities.contextFor(hubot).github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  // A timer the router waited on would never fire.
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const result = await s.router().route(ref, {});

  assert.deepEqual(s.gh.requests(), []);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: "unchecked",
    notFound: false,
  });
});

void test("a refused budget goes to the next live identity", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  s.gh.github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  answerRoutingAs(s.gh, "hubot", { author: "author", requestedReviewers: ["hubot"] });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])], [], "skipped is not reach");
});

void test("a routing read that times out binds the default as unchecked", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  s.gh.respondWhen("query PurrPullRequestRouting(", { reject: "timeout" }, { as: "octocat" });

  const result = await s.router().route(ref, {});

  // A failed read stops the trial: hubot is not tried.
  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: "unchecked",
    notFound: false,
  });
});

/**
 * octocat plus hubot, whose credential is in a keychain that does not answer yet (a prompt
 * left open): hubot's context is live, but its lease waits on the first load, which
 * graphql's own timeout does not bound. `answer()` lets the prompt through; resolves once
 * hubot's account has loaded.
 */
const withHubotPrompting = async (t: TestContext) => {
  const secrets = createInMemorySecretStore();
  let hang = false;
  const held: (() => void)[] = [];
  const keychain = {
    ...secrets,
    get: (name: string): Promise<string | null> =>
      hang && name.endsWith(hubot.userId)
        ? new Promise((resolve) => held.push(() => resolve(secrets.get(name))))
        : secrets.get(name),
  };
  const gh = fakeGitHub(t, { others: [{ ...hubot, source: "app" }], secrets: keychain });
  await gh.account.ready;
  hang = true;
  const hubotAccount = gh.identities.contextFor(hubot).account;
  const answer = async (): Promise<void> => {
    for (const release of held.splice(0)) release();
    await hubotAccount.ready;
    for (let i = 0; i < 5; i++) await turn();
  };
  return { ...(await setup(t, { gh })), answer };
};

/** Routes with mocked timers, moving them a routing deadline per turn until it settles. */
const routePastDeadlines = async (
  t: TestContext,
  router: ReturnType<Awaited<ReturnType<typeof setup>>["router"]>,
): Promise<RouteResult | null | undefined> => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const routed = router.route(ref, {});
  for (let i = 0; i < 20; i++) {
    const result = await Promise.race([routed, turn()]);
    if (result !== undefined) return result;
    t.mock.timers.tick(ROUTING_READ_TIMEOUT_MS);
  }
  return undefined;
};

void test("a routing read waiting before its request is cut off at the routing deadline", async (t) => {
  const s = await withHubotPrompting(t);
  answerRoutingAs(s.gh, "octocat", "not-visible");

  const result = await routePastDeadlines(t, s.router());

  assert.ok(result, "routing settled once the deadline passed");
  assert.deepEqual(routingReads(s.gh), ["octocat"], "hubot's read never reached GitHub");
  // octocat cannot see the repo; hubot is the one left, unread.
  assert.deepEqual(result.outcome, {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });

  // The prompt is answered later: the abandoned read sends nothing.
  await s.answer();
  assert.equal(s.gh.identities.contextFor(hubot).account.state().kind, "signed-in");
  assert.deepEqual(s.gh.requestsAs("hubot"), []);
});

void test("a write-access read waiting before its request is cut off at the routing deadline", async (t) => {
  const s = await withHubotPrompting(t);
  answerRoutingAs(s.gh, "octocat", {
    author: "author",
    requestedReviewers: ["octocat", "hubot"],
    permission: "READ",
  });

  const result = await routePastDeadlines(t, s.router());

  assert.ok(result, "routing settled once the deadline passed");
  assert.deepEqual(permissionReads(s.gh), [], "hubot's read never reached GitHub");
  assert.equal(result.input.permissions.get(hubot.userId), "unknown");
  assert.deepEqual(result.outcome, {
    userId: "U_octocat",
    step: 8,
    guess: "tied",
    notFound: false,
  });

  // The prompt is answered later: the abandoned read sends nothing.
  await s.answer();
  assert.equal(s.gh.identities.contextFor(hubot).account.state().kind, "signed-in");
  assert.deepEqual(s.gh.requestsAs("hubot"), []);
});

void test("tied live identities are asked for write access in parallel", async (t) => {
  const s = await setup(t, { others: [hubot, mona], live: [hubot.userId, mona.userId] });
  answerRoutingAs(s.gh, "octocat", {
    author: "author",
    requestedReviewers: ["octocat", "hubot", "mona"],
    permission: "READ",
  });
  // Both write-access reads are held until released.
  const held = ["hubot", "mona"].map((login) =>
    s.gh.respondWhenGated("query PurrRepoPermission(", permissionAnswer("WRITE"), { as: login }),
  );

  const routed = s.router().route(ref, {});
  for (let i = 0; i < 50 && permissionReads(s.gh).length < 2; i++) await turn();

  assert.deepEqual(
    new Set(permissionReads(s.gh)),
    new Set(["hubot", "mona"]),
    "both sent before either answers",
  );
  for (const gate of held) gate.release();
  const result = await routed;
  // Two writers: write access does not settle it, the first stored writer is the guess.
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 8,
    guess: "tied",
    notFound: false,
  });
});

void test("a failed read after a hidden default binds the last identity standing", async (t) => {
  // Ruling: a failure keeps the reach gathered before it, so octocat's not-visible counts.
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  answerRoutingAs(s.gh, "octocat", "not-visible");
  s.gh.respondWhen("query PurrPullRequestRouting(", { reject: "timeout" }, { as: "hubot" });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });
  assert.equal(result?.input.facts, null);
});

void test("an unexpected error in a read is an unchecked decision, not a throw", async (t) => {
  const s = await setup(t, { others: [hubot], live: [hubot.userId] });
  const errors: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  const throwing: IdentityContexts = {
    ...s.gh.identities,
    live: () =>
      s.gh.identities.live().map((ctx) =>
        ctx.kind === "default"
          ? {
              ...ctx,
              github: {
                ...ctx.github,
                routingRead: async () => {
                  throw new Error("boom");
                },
              },
            }
          : ctx,
      ),
  };

  const result = await s.router(throwing).route(ref, {});

  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: "unchecked",
    notFound: false,
  });
  assert.equal(errors.length, 1, "the error is logged");
});

void test("excluded identities are not candidates", async (t) => {
  // Two stored: excluding one leaves nothing to choose, before any read.
  const pair = await setup(t, { others: [hubot], live: [hubot.userId] });
  assert.equal(await pair.router().route(ref, { exclude: "U_octocat" }), null);
  assert.deepEqual(routingReads(pair.gh), []);
  assert.equal(pair.opened(), 0);

  // Three stored, the default excluded: neither read through nor chosen, even when remembered
  // or named by the row.
  const trio = await setup(t, { others: [hubot, mona], live: [hubot.userId] });
  trio.choices.remember("octo", "smoke", "repo", "U_octocat");
  answerRoutingAs(trio.gh, "hubot", { author: "author", requestedReviewers: ["mona"] });

  const result = await trio.router().route(ref, { exclude: "U_octocat", via: ["U_octocat"] });

  assert.deepEqual(routingReads(trio.gh), ["hubot"]);
  assert.deepEqual(
    result?.input.candidates.map((c) => c.userId),
    [hubot.userId, mona.userId],
  );
  assert.equal(result?.input.remembered, null);
  assert.deepEqual(result?.input.via, []);
  assert.deepEqual(outcomeOf(result), {
    userId: mona.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
});

// --- PR 4c: reach (teams, past repo involvement, hard-observed vs inferred reach) ---

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const REPO = "octo/smoke";
const CRED: Readonly<Record<string, string>> = {
  U_octocat: "2026-11-01T00:00:00.000Z-o",
  U_hubot: "2026-11-01T00:00:00.000Z-h",
  U_mona: "2026-11-01T00:00:00.000Z-m",
};

/** Logins of the repo-involvement searches sent so far, in order. */
const searches = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .filter((r) => r.path === "/search/issues")
    .map((r) => r.login ?? "(unverified)");

const searchAnswer = (count: number): string => JSON.stringify({ total_count: count });

const UNSEARCHABLE = {
  status: 422,
  body: { message: "Validation Failed", errors: [{ resource: "Search", code: "invalid" }] },
};

/** A reach snapshot of `userId`, refreshed `ago` before NOW with its stored credentialAt. */
const snapshotOf = (
  userId: string,
  ago: number,
  over: Partial<Omit<ReachSnapshot, "refreshedAt">> = {},
): Omit<ReachSnapshot, "refreshedAt"> & { refreshedAt: string } => ({
  refreshedAt: new Date(NOW - ago).toISOString(),
  credentialAt: CRED[userId] ?? null,
  complete: { orgs: true, repos: true, teams: true },
  orgs: [],
  repos: [],
  privateRepos: [],
  teams: [],
  needsAuthorising: [],
  ...over,
});

/** The stored user a context serves (octocat is the default). */
const userOf = (ctx: IdentityContext): string =>
  ctx.kind === "default" ? "U_octocat" : ctx.kind.pinned;

/**
 * As `setup`, with every identity stored with its `CRED` credentialAt, a persisted reach store
 * (`seed` fills it) and a clock at NOW. The router reads that store and reports its surprises
 * and cleared SAML orgs.
 */
const setupReach = async (
  t: TestContext,
  options: {
    others?: { login: string; userId: string }[];
    live?: string[];
    seed?: (reach: IdentityReachStore) => void;
  } = {},
) => {
  const others = options.others ?? [hubot];
  const settings = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [{ login: "octocat", userId: "U_octocat" }, ...others].map((i) => ({
      userId: i.userId,
      login: i.login,
      ghAccount: i.login,
      source: "gh" as const,
      confirmed: true,
      addedAt: new Date(0).toISOString(),
      ...(CRED[i.userId] === undefined ? {} : { credentialAt: CRED[i.userId] }),
    })),
  });
  const gh = fakeGitHub(t, { others, settings });
  const s = await setup(t, { gh, live: options.live });
  const reach = createInMemoryIdentityReach();
  options.seed?.(reach);
  const clock = { now: NOW };
  const surprises: { userId: string; event: SurpriseEvent }[] = [];
  const cleared: string[] = [];
  const router = () =>
    createRouter({
      contexts: gh.identities,
      choices: () => s.choices,
      reach: () => reach,
      now: () => clock.now,
      onSurprise: (ctx, event) => surprises.push({ userId: userOf(ctx), event }),
      onClearedSso: (owner) => cleared.push(owner),
    });
  return { ...s, router, reach, clock, surprises, cleared };
};

void test("a team review request matches through fresh (<7d) reach teams and outranks author", async (t) => {
  // hubot is not live; its reach (3 days old: too old to infer from, fresh enough for teams)
  // says it is in octo/core.
  const s = await setupReach(t, {
    seed: (reach) => {
      reach.setRefreshed(
        hubot.userId,
        snapshotOf(hubot.userId, 3 * DAY, { orgs: ["octo"], teams: ["octo/core"] }),
        NOW - 3 * DAY,
      );
    },
  });
  answerRoutingAs(s.gh, "octocat", { author: "octocat", teamReviewers: ["octo/core"] });

  const result = await s.router().route(ref, {});

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual([...(result?.input.teams.get(hubot.userId) ?? [])], ["octo/core"]);
  assert.deepEqual(routingReads(s.gh), ["octocat"]);

  // Eight days on, the team membership is too old to count: the author wins.
  s.clock.now = NOW + 5 * DAY;
  assert.deepEqual(outcomeOf(await s.router().route(ref, {})), {
    userId: "U_octocat",
    step: 4,
    guess: null,
    notFound: false,
  });
});

/**
 * hubot's fresh, complete reach does not list the repo, and octocat's fresh reach knows it is
 * private: hubot is inferred unable to see it.
 */
const inferHubotNotVisible = (reach: IdentityReachStore): void => {
  reach.setRefreshed(
    "U_octocat",
    snapshotOf("U_octocat", HOUR, { repos: [REPO], privateRepos: [REPO] }),
    NOW - HOUR,
  );
  reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), NOW - HOUR);
};

void test("a live inferred-not-visible peer is confirmed by one trial read and the winner binds without a guess", async (t) => {
  const s = await setupReach(t, { live: [hubot.userId], seed: inferHubotNotVisible });
  answerRoutingAs(s.gh, "octocat", { author: "someone", visibility: "PRIVATE" });
  answerRoutingAs(s.gh, "hubot", "not-visible");

  const result = await s.router().route(ref, {});

  // octocat first (hubot is inferred out), then one confirming read as hubot.
  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 7,
    guess: null,
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])], [hubot.userId]);
  assert.deepEqual(searches(s.gh), [], "nothing else is asked");
  assert.deepEqual(permissionReads(s.gh), []);
  // The refusal is reported, then recorded.
  assert.deepEqual(s.surprises, [
    { userId: "U_octocat", event: { owner: "octo", repo: REPO } },
    { userId: hubot.userId, event: { owner: "octo", repo: REPO, accessError: true } },
  ]);
  assert.equal(s.reach.hasFreshNotVisibleRepo(hubot.userId, REPO, NOW, CRED[hubot.userId]), true);
});

void test("a live inferred-not-visible peer whose confirming trial finds the PR returns to the pool", async (t) => {
  const s = await setupReach(t, { live: [hubot.userId], seed: inferHubotNotVisible });
  answerRoutingAs(s.gh, "octocat", { author: "someone", visibility: "PRIVATE" });
  // Access was granted since reach was recorded.
  answerRoutingAs(s.gh, "hubot", { author: "someone", visibility: "PRIVATE", permission: "WRITE" });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);
  // Back in the pool: nobody worked in the repo before, and hubot is the only writer.
  assert.deepEqual(searches(s.gh).toSorted(), ["hubot", "octocat"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 6,
    guess: "write-access",
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.inferredNotVisible ?? [])], []);
  assert.equal(result?.input.reach.visible.has(hubot.userId), true);
  // The successful read is recorded: hubot's reach now lists the repo.
  assert.equal(s.reach.get(hubot.userId)?.repos.includes(REPO), true);
});

void test("a non-live inferred-not-visible peer leaves a reach guess", async (t) => {
  const s = await setupReach(t, { seed: inferHubotNotVisible });
  answerRoutingAs(s.gh, "octocat", { author: "someone", visibility: "PRIVATE" });

  const result = await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 7,
    guess: "reach",
    notFound: false,
  });
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])], []);
  assert.deepEqual([...(result?.input.reach.inferredNotVisible ?? [])], [hubot.userId]);

  // A live peer whose confirming read is refused by its budget is unconfirmed: a guess too.
  const live = await setupReach(t, { live: [hubot.userId], seed: inferHubotNotVisible });
  answerRoutingAs(live.gh, "octocat", { author: "someone", visibility: "PRIVATE" });
  live.gh.identities
    .contextFor(hubot)
    .github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  assert.deepEqual(outcomeOf(await live.router().route(ref, {})), {
    userId: "U_octocat",
    step: 7,
    guess: "reach",
    notFound: false,
  });
  assert.deepEqual(routingReads(live.gh), ["octocat"]);
});

void test("access granted after a recorded not-visible puts an involved candidate back in the pool to win step 4", async (t) => {
  // hubot was refused an hour ago (persisted, under 24 hours old).
  const seed = (reach: IdentityReachStore): void => {
    reach.noteRepoNotVisible(
      hubot.userId,
      REPO,
      new Date(NOW - HOUR).toISOString(),
      CRED[hubot.userId],
    );
  };
  for (const live of [[], [hubot.userId]]) {
    const s = await setupReach(t, { live, seed });
    answerRoutingAs(s.gh, "octocat", { author: "octocat", requestedReviewers: ["hubot"] });

    const result = await s.router().route(ref, {});

    assert.deepEqual(outcomeOf(result), {
      userId: hubot.userId,
      step: 4,
      guess: null,
      notFound: false,
    });
    // No confirming read: involvement already shows hubot can see the PR.
    assert.deepEqual(routingReads(s.gh), ["octocat"]);
    assert.deepEqual([...(result?.input.reach.inferredNotVisible ?? [])], [hubot.userId]);
  }
});

void test("when every candidate is inferred not-visible (nobody could see yesterday) trials run as if unseeded", async (t) => {
  const seed = (reach: IdentityReachStore): void => {
    for (const userId of ["U_octocat", hubot.userId]) {
      reach.noteRepoNotVisible(userId, REPO, new Date(NOW - 2 * HOUR).toISOString(), CRED[userId]);
    }
  };
  const s = await setupReach(t, { live: [hubot.userId], seed });
  // The repo's visibility is not told, so the persisted entries are all routing has.
  answerRoutingAs(s.gh, "octocat", { author: "someone", visibility: null });
  answerRoutingAs(s.gh, "hubot", { author: "someone", visibility: null });

  const result = await s.router().route(ref, {});

  // Tried in live order, the default first; nobody is excluded, so both compete.
  assert.deepEqual(routingReads(s.gh), ["octocat"]);
  assert.deepEqual([...(result?.input.reach.inferredNotVisible ?? [])], []);
  assert.deepEqual(searches(s.gh).toSorted(), ["hubot", "octocat"]);
  assert.deepEqual(permissionReads(s.gh), ["hubot"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: "default",
    notFound: false,
  });
});

void test("an internal repo in routingRead never infers complete-repos peers not-visible", async (t) => {
  // octocat's reach (stale) lists the repo as private; hubot's complete reach does not list it.
  // Only a private repo infers hubot out; the read tells its visibility.
  const hubotOnly = (reach: IdentityReachStore): void => {
    reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), NOW - HOUR);
  };
  for (const [visibility, seed, expected] of [
    [
      "INTERNAL",
      inferHubotNotVisible,
      { userId: "U_octocat", step: 8, guess: "default", notFound: false },
    ],
    [
      "PRIVATE",
      inferHubotNotVisible,
      { userId: "U_octocat", step: 7, guess: "reach", notFound: false },
    ],
    // No reach knew the repo was private; the read says so.
    ["PRIVATE", hubotOnly, { userId: "U_octocat", step: 7, guess: "reach", notFound: false }],
  ] as const) {
    const s = await setupReach(t, { seed });
    answerRoutingAs(s.gh, "octocat", { author: "someone", visibility });

    const result = await s.router().route(ref, {});

    assert.deepEqual(outcomeOf(result), expected, visibility);
    assert.deepEqual(
      [...(result?.input.reach.inferredNotVisible ?? [])],
      visibility === "INTERNAL" ? [] : [hubot.userId],
    );
  }
});

void test("trials prefer live org members of ref.owner first, and run one fallback member read when a non-member sees a null requestedReviewer", async (t) => {
  // hubot's fresh reach says it is in octo (and octo/core): it is tried before the default.
  const fresh = await setupReach(t, {
    live: [hubot.userId],
    seed: (reach) => {
      reach.setRefreshed(
        hubot.userId,
        snapshotOf(hubot.userId, HOUR, { orgs: ["octo"], teams: ["octo/core"] }),
        NOW - HOUR,
      );
    },
  });
  answerRoutingAs(fresh.gh, "hubot", { author: "someone", teamReviewers: ["octo/core"] });
  assert.deepEqual(outcomeOf(await fresh.router().route(ref, {})), {
    userId: hubot.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(routingReads(fresh.gh), ["hubot"]);

  // hubot's and mona's reach is 3 days old: their teams in octo still count, but org
  // membership is past the inference window, so the default is tried first. It is no member:
  // the team request reads as null to it, and nobody is a requested reviewer.
  const memberSeed = (reach: IdentityReachStore): void => {
    for (const user of [hubot, mona]) {
      reach.setRefreshed(
        user.userId,
        snapshotOf(user.userId, 3 * DAY, { orgs: ["octo"], teams: ["octo/core"] }),
        NOW - 3 * DAY,
      );
    }
  };
  const s = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId, mona.userId],
    seed: memberSeed,
  });
  answerRoutingAs(s.gh, "octocat", { author: "someone", teamReviewers: [null] });
  answerRoutingAs(s.gh, "hubot", { author: "someone", teamReviewers: ["octo/core"] });
  answerRoutingAs(s.gh, "mona", { author: "someone", teamReviewers: ["octo/core"] });

  const result = await s.router().route(ref, {});

  // One fallback read, through the first member: it sees octo/core, which hubot and mona are
  // both in.
  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);
  assert.deepEqual(result?.input.facts?.requestedTeams, ["octo/core"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 8,
    guess: "tied",
    notFound: false,
  });

  // A readable reviewer list needs no fallback read.
  const readable = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId, mona.userId],
    seed: memberSeed,
  });
  answerRoutingAs(readable.gh, "octocat", { author: "someone", requestedReviewers: ["octocat"] });
  assert.deepEqual(outcomeOf(await readable.router().route(ref, {})), {
    userId: "U_octocat",
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(routingReads(readable.gh), ["octocat"]);
});

void test("past repo involvement runs only when nobody is involved in the PR, bounds each search to 2s, outranks write access without asking permissions, and expires 422 unsearchable after 24h", async (t) => {
  // Somebody involved: no search.
  const involved = await setupReach(t, { others: [hubot, mona], live: [hubot.userId] });
  assert.deepEqual(outcomeOf(await involved.router().route(ref, {})), {
    userId: "U_octocat",
    step: 4,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(searches(involved.gh), []);

  // Nobody involved: every live candidate is searched in parallel; mona's search never
  // answers and is cut off after 2 seconds; hubot is the only one that worked in the repo and
  // wins before any write-access read (mona and octocat could write).
  const s = await setupReach(t, { others: [hubot, mona], live: [hubot.userId, mona.userId] });
  answerRoutingAs(s.gh, "octocat", { author: "someone", permission: "WRITE" });
  s.gh.respondAlways("/search/issues", searchAnswer(0), { as: "octocat" });
  s.gh.respondAlways("/search/issues", searchAnswer(3), { as: "hubot" });
  s.gh.respondWhenGated("GET /search/issues", searchAnswer(5), { as: "mona" });
  answerPermissionAs(s.gh, "mona", "WRITE");
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const routed = s.router().route(ref, {});
  for (let i = 0; i < 50 && searches(s.gh).length < 3; i++) await turn();
  assert.deepEqual(new Set(searches(s.gh)), new Set(["octocat", "hubot", "mona"]));
  t.mock.timers.tick(REPO_INVOLVEMENT_TIMEOUT_MS - 1);
  assert.equal(await Promise.race([routed.then(() => "settled"), turn()]), undefined);
  t.mock.timers.tick(1);
  const result = await routed;

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 5,
    guess: "repo-involvement",
    notFound: false,
  });
  assert.deepEqual(permissionReads(s.gh), []);
  assert.equal(
    result?.input.pastInvolvement.has(mona.userId),
    false,
    "a cut-off search is unknown",
  );
  // The answers are cached in reach: the next route searches nobody.
  assert.deepEqual(
    Object.fromEntries(
      s.reach.pastInvolvementOf([{ userId: "U_octocat" }, hubot, mona], REPO, NOW),
    ),
    { U_octocat: false, U_hubot: true },
  );

  // 422: hubot cannot search the repo. octocat worked in it.
  const u = await setupReach(t, { live: [hubot.userId] });
  answerRoutingAs(u.gh, "octocat", { author: "someone" });
  u.gh.respondAlways("/search/issues", searchAnswer(1), { as: "octocat" });
  u.gh.respondAlways("/search/issues", UNSEARCHABLE, { as: "hubot" });
  const expected = { userId: "U_octocat", step: 5, guess: "repo-involvement", notFound: false };
  assert.deepEqual(outcomeOf(await u.router().route(ref, {})), expected);
  assert.deepEqual(searches(u.gh).toSorted(), ["hubot", "octocat"]);
  // 23 hours on, both answers are cached.
  u.clock.now = NOW + 23 * HOUR;
  assert.deepEqual(outcomeOf(await u.router().route(ref, {})), expected);
  assert.equal(searches(u.gh).length, 2);
  // 25 hours on, "unsearchable" has expired although octocat's "involved" (21 days) has not.
  u.clock.now = NOW + 25 * HOUR;
  assert.deepEqual(outcomeOf(await u.router().route(ref, {})), expected);
  assert.deepEqual(searches(u.gh).slice(2), ["hubot"]);
});

void test("a successful routing read of a private repo clears the owner's recorded SAML authorising and reports it", async (t) => {
  const s = await setupReach(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshotOf("U_octocat", HOUR, { needsAuthorising: [{ id: "7", login: "octo" }] }),
        NOW - HOUR,
      );
    },
  });
  answerRoutingAs(s.gh, "octocat", { visibility: "PRIVATE" });

  await s.router().route(ref, {});

  assert.deepEqual(s.cleared, ["octo"]);
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, []);
});

void test("a SAML refusal is reported as a surprise before it is recorded as needs-authorising", async (t) => {
  const s = await setupReach(t, { live: [hubot.userId] });
  s.gh.respondAlways(
    "PurrPullRequestRouting",
    JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: "FORBIDDEN",
          path: ["repository"],
          message:
            "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
        },
      ],
    }),
    { as: "octocat" },
  );
  answerRoutingAs(s.gh, "hubot", { author: "someone", requestedReviewers: ["hubot"] });
  const seenAtSurprise: unknown[] = [];
  const router = createRouter({
    contexts: s.gh.identities,
    choices: () => s.choices,
    reach: () => s.reach,
    now: () => NOW,
    onSurprise: (_ctx, event) => {
      seenAtSurprise.push([event, s.reach.get("U_octocat")?.needsAuthorising ?? []]);
    },
  });

  const result = await router.route(ref, {});

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 7,
    guess: null,
    notFound: false,
  });
  assert.deepEqual(seenAtSurprise[0], [
    { owner: "octo", repo: REPO, accessError: true, saml: true },
    [],
  ]);
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [{ login: "octo" }]);
});

void test("a confirming read keeps the team requests it sees", async (t) => {
  // hubot is in octo/core (fresh reach) but was refused an hour ago: inferred out, tried last.
  // octocat (no member) finds the PR as its author; the team request reads as null to it.
  const s = await setupReach(t, {
    live: [hubot.userId],
    seed: (reach) => {
      reach.setRefreshed(
        hubot.userId,
        snapshotOf(hubot.userId, HOUR, { orgs: ["octo"], teams: ["octo/core"] }),
        NOW - HOUR,
      );
      reach.noteRepoNotVisible(
        hubot.userId,
        REPO,
        new Date(NOW - HOUR).toISOString(),
        CRED[hubot.userId],
      );
    },
  });
  answerRoutingAs(s.gh, "octocat", { author: "octocat", teamReviewers: [null] });
  answerRoutingAs(s.gh, "hubot", { author: "octocat", teamReviewers: ["octo/core"] });

  const result = await s.router().route(ref, {});

  // The confirming read as hubot finds the PR and sees octo/core requested: hubot outranks the
  // author.
  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);
  assert.deepEqual(result?.input.facts?.requestedTeams, ["octo/core"]);
  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
});

void test("confirming reads stop once the pool is no longer one, and never follow a failed read", async (t) => {
  // hubot and mona are both inferred out; hubot's confirming read finds the PR, so mona's
  // exclusion no longer narrows the pool to one: mona is not read.
  const twoPeers = (reach: IdentityReachStore): void => {
    reach.setRefreshed(
      "U_octocat",
      snapshotOf("U_octocat", HOUR, { repos: [REPO], privateRepos: [REPO] }),
      NOW - HOUR,
    );
    for (const user of [hubot, mona]) {
      reach.setRefreshed(user.userId, snapshotOf(user.userId, HOUR), NOW - HOUR);
    }
  };
  const s = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId, mona.userId],
    seed: twoPeers,
  });
  answerRoutingAs(s.gh, "octocat", { author: "someone", visibility: "PRIVATE" });
  answerRoutingAs(s.gh, "hubot", { author: "someone", visibility: "PRIVATE" });
  answerRoutingAs(s.gh, "mona", "not-visible");

  await s.router().route(ref, {});

  assert.deepEqual(routingReads(s.gh), ["octocat", "hubot"]);

  // A confirming read that fails (times out) is the last: mona is not read either, and the
  // narrowing stays a reach guess.
  const timedOut = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId, mona.userId],
    seed: twoPeers,
  });
  answerRoutingAs(timedOut.gh, "octocat", { author: "someone", visibility: "PRIVATE" });
  timedOut.gh.respondWhen("query PurrPullRequestRouting(", { reject: "timeout" }, { as: "hubot" });
  answerRoutingAs(timedOut.gh, "mona", "not-visible");
  assert.deepEqual(outcomeOf(await timedOut.router().route(ref, {})), {
    userId: "U_octocat",
    step: 7,
    guess: "reach",
    notFound: false,
  });
  assert.deepEqual(routingReads(timedOut.gh), ["octocat", "hubot"]);

  // octocat's read fails (it times out): nothing more is waited on, and with nothing checked
  // the one inference leaves is an unchecked guess.
  const failed = await setupReach(t, { live: [hubot.userId], seed: inferHubotNotVisible });
  failed.gh.respondWhen("query PurrPullRequestRouting(", { reject: "timeout" }, { as: "octocat" });
  answerRoutingAs(failed.gh, "hubot", "not-visible");

  const result = await failed.router().route(ref, {});

  assert.deepEqual(routingReads(failed.gh), ["octocat"]);
  assert.deepEqual(outcomeOf(result), {
    userId: "U_octocat",
    step: 8,
    guess: "unchecked",
    notFound: false,
  });
});

void test("a found PR under an owner the finder has not seen starts one reach refresh, and a later PR under that owner none", async (t) => {
  // Behind the router, the real refresh controller: the order router and controller agree on
  // (report, then record) is what lets the unseen-owner trigger fire for a found PR.
  const s = await setupReach(t, {
    seed: (reach) => {
      for (const user of ["U_octocat", hubot.userId]) {
        reach.setRefreshed(user, snapshotOf(user, HOUR, { orgs: ["octo"] }), NOW - HOUR);
      }
    },
  });
  const controller = createReachController({
    contexts: s.gh.identities,
    store: () => s.reach,
    now: () => s.clock.now,
  });
  t.after(() => controller.dispose());
  const router = createRouter({
    contexts: s.gh.identities,
    choices: () => s.choices,
    reach: () => s.reach,
    now: () => s.clock.now,
    onSurprise: (ctx, event) => controller.surprise(ctx, event),
  });
  const reachRequests = (): string[] =>
    s.gh
      .requests()
      .filter((r) => r.path.startsWith("/user/") || r.path.startsWith("/organizations/"))
      .map((r) => `${r.login ?? "(unverified)"} ${r.path}`);
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await turn();
  };
  await settle();
  assert.deepEqual(reachRequests(), [], "both snapshots are fresh");

  // octocat (the default, tried first) finds a PR under neworg, an owner its reach never named.
  await router.route({ owner: "neworg", repo: "app", number: 2 }, {});
  await settle();
  assert.deepEqual(reachRequests(), [
    "octocat /user/orgs",
    "octocat /user/teams",
    "octocat /user/repos",
  ]);
  // The refresh listed no neworg repo: neworg is seen because the refresh checked it.
  assert.ok(!s.reach.get("U_octocat")?.repos.includes("neworg/app"));
  assert.ok(s.reach.hasSeenOwner("U_octocat", "neworg", s.clock.now), "neworg is checked");

  // Past the cooldown, another PR under neworg starts no refresh.
  s.clock.now += SURPRISE_COOLDOWN_MS + 1;
  await router.route({ owner: "neworg", repo: "other", number: 3 }, {});
  await settle();
  assert.equal(reachRequests().length, 3);
});

void test("a read through the default after the active identity changed mid-route is not recorded as the identity routing began with", async (t) => {
  // hubot, a fresh member of octo, is tried first; its read waits. Meanwhile the default moves
  // from octocat to mona, so the default's read (tried next) runs as mona.
  const s = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId],
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshotOf("U_octocat", HOUR), NOW - HOUR);
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR, { orgs: ["octo"] }), NOW);
    },
  });
  const gate = s.gh.respondWhenGated(
    "query PurrPullRequestRouting(",
    routingAnswer("not-visible"),
    {
      as: "hubot",
    },
  );

  const routed = s.router().route(ref, {});
  await gate.reached();
  await s.gh.account.switchUser("token_mona", { id: mona.userId, login: mona.login });
  gate.release();
  await routed;

  assert.deepEqual(routingReads(s.gh), ["hubot", "mona"]);
  assert.ok(
    !s.reach.get("U_octocat")?.repos.includes(REPO),
    "mona's answer is never recorded as octocat's",
  );
  // hubot's own generation never moved: its refusal is recorded.
  assert.ok(s.reach.hasFreshNotVisibleRepo(hubot.userId, REPO, NOW, CRED[hubot.userId]));
});

/** Only octocat, the default, can see the pull request; hubot and mona, stored too, can't. */
const seenByOctocatAlone = async (t: TestContext) => {
  const s = await setup(t, { others: [hubot, mona] });
  for (const { login } of [hubot, mona]) answerRoutingAs(s.gh, login, "not-visible");
  const { settings } = s.gh.account;
  return { ...s, switchElsewhere: () => settings.set(setActive(settings.get(), hubot.userId)) };
};

void test("what the account reads once it has followed another purr's switch is not said of the user before", async (t) => {
  const s = await seenByOctocatAlone(t);
  s.switchElsewhere();
  const result = await s.router().route(ref, {});
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])], [hubot.userId]);
  assert.notEqual(outcomeOf(result).userId, hubot.userId);
});

void test("a read that finds the account at another user says nothing of the one it was for", async (t) => {
  const s = await seenByOctocatAlone(t);
  const reach = createInMemoryIdentityReach();
  const surprised: SurpriseEvent[] = [];
  const router = createRouter({
    contexts: s.gh.identities,
    choices: () => s.choices,
    // Asked for between the accounts being paired with their users and the first read.
    reach: () => {
      s.switchElsewhere();
      return reach;
    },
    onSurprise: (_ctx, event) => surprised.push(event),
  });
  const result = await router.route(ref, {});
  assert.deepEqual(routingReads(s.gh), [hubot.login], "the read's own lease followed");
  assert.deepEqual([...(result?.input.reach.notVisible ?? [])], []);
  assert.deepEqual(surprised, []);
});

void test("a read as another user counts for no one, also once the account is back at the first", async (t) => {
  const s = await seenByOctocatAlone(t);
  const { settings } = s.gh.account;
  const slow = s.gh.respondWhenGated(
    "query PurrPullRequestRouting(",
    routingAnswer("not-visible"),
    { as: hubot.login },
  );
  const router = createRouter({
    contexts: s.gh.identities,
    choices: () => s.choices,
    reach: () => {
      s.switchElsewhere();
      return createInMemoryIdentityReach();
    },
  });
  const routed = router.route(ref, {});
  await slow.reached();
  settings.set(setActive(settings.get(), "U_octocat"));
  await s.gh.account.lease();
  slow.release();
  assert.deepEqual([...((await routed)?.input.reach.notVisible ?? [])], []);
});

void test("past work and write access read as another user are not said of the user before", async (t) => {
  const s = await setupReach(t, {
    others: [hubot, mona],
    live: [hubot.userId],
    // hubot is tried first.
    seed: (reach) =>
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR, { orgs: ["octo"] }), NOW),
  });
  const { settings } = s.gh.account;
  const found = routingAnswer({ author: "someone", permission: "READ" });
  s.gh.respondAlways(
    "query PurrPullRequestRouting(",
    () => {
      settings.set(setActive(settings.get(), mona.userId));
      return found;
    },
    { as: hubot.login },
  );
  s.gh.respondAlways("/search/issues", searchAnswer(0), { as: hubot.login });
  s.gh.respondAlways("/search/issues", searchAnswer(3), { as: mona.login });
  answerPermissionAs(s.gh, mona.login, "WRITE");
  const result = await s.router().route(ref, {});
  assert.deepEqual(searches(s.gh).toSorted(), [hubot.login, mona.login]);
  assert.deepEqual(permissionReads(s.gh), [mona.login]);
  assert.deepEqual(Object.fromEntries(result?.input.pastInvolvement ?? []), { U_hubot: false });
  assert.equal(result?.input.permissions.get("U_octocat"), "unknown");
});

void test("what a read says counts for a user whom GitHub names only as it is sent", async (t) => {
  let isReachable = false;
  const gh = fakeGitHub(t, {
    others: [hubot],
    fingerprintKnown: false,
    fetchViewer: async () => {
      if (!isReachable) throw new Error("network down");
      return { id: "U_octocat", login: "octocat" };
    },
  });
  const s = await setup(t, { gh });
  assert.equal(gh.account.state().kind, "unverified");
  isReachable = true;
  gh.account.advance(5_001);
  const result = await s.router().route(ref, {});
  assert.equal(gh.account.state().kind, "signed-in");
  assert.deepEqual([...(result?.input.reach.visible ?? [])], ["U_octocat"]);
});

/**
 * octocat active and mona live, both through gh; another purr then made hubot active, whose
 * credential is in a keychain that does not answer. `answer()` lets the prompt through; `forget()`
 * takes hubot's credential away.
 */
const withDefaultPrompting = async (t: TestContext, live: readonly (typeof mona)[] = [mona]) => {
  const secrets = createInMemorySecretStore();
  const prompt = Promise.withResolvers<void>();
  const keychain = {
    ...secrets,
    get: async (name: string): Promise<string | null> => {
      if (name.endsWith(hubot.userId)) await prompt.promise;
      return await secrets.get(name);
    },
  };
  const gh = fakeGitHub(t, { others: [{ ...hubot, source: "app" }, ...live], secrets: keychain });
  await gh.account.ready;
  const s = await setup(t, { gh, live: live.map(({ userId }) => userId) });
  const { settings } = gh.account;
  settings.set(setActive(settings.get(), hubot.userId));
  t.after(() => prompt.resolve());
  return { ...s, answer: prompt.resolve, forget: () => secrets.data.clear() };
};

void test("a PR whose account is known does not wait for the default to follow another purr", async (t) => {
  for (const [by, userId] of [
    ["row", mona.userId],
    ["choice", mona.userId],
    // Who was active before is no longer served by the default, and still has their own token.
    ["row", "U_octocat"],
  ] as const) {
    const s = await withDefaultPrompting(t);
    if (by === "choice") s.choices.remember("octo", "smoke", "repo", userId);
    const routed = s.router().route(ref, by === "row" ? { via: [userId] } : {});
    const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 200));
    const result = await Promise.race([routed, late]);
    assert.ok(result, `${by} ${userId}: it is decided at once`);
    assert.equal(result.outcome.userId, userId);
    const winner = result.input.candidates.find((one) => one.userId === userId);
    assert.equal(winner?.live, userId === mona.userId);
    assert.equal(await Promise.race([s.gh.identities.usable({ userId }), late]), true);
    assert.deepEqual(s.gh.requests(), []);
  }
  const { identities } = (await withDefaultPrompting(t)).gh;
  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 200));
  const before = identities.usable({ userId: "U_octocat" });
  assert.equal(await Promise.race([before, late]), true, "also with nothing followed yet");
});

void test("routing waits for the default to follow no longer than for a read, and then goes on without it", async (t) => {
  const s = await withDefaultPrompting(t);
  answerRoutingAs(s.gh, mona.login, { author: "author", requestedReviewers: [mona.login] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const routed = s.router().route(ref, {});
  for (let i = 0; i < 20; i++) await turn();
  assert.deepEqual(routingReads(s.gh), [], "the default is asked first, once it has followed");
  t.mock.timers.tick(ROUTING_READ_TIMEOUT_MS - 1);
  assert.equal(await Promise.race([routed.then(() => "settled"), turn()]), undefined);
  t.mock.timers.tick(1);
  const turns = async (): Promise<null> => {
    for (let i = 0; i < 50; i++) await turn();
    return null;
  };
  const result = await Promise.race([routed, turns()]);
  assert.deepEqual(routingReads(s.gh), [mona.login]);
  assert.equal(outcomeOf(result).userId, mona.userId);
  assert.deepEqual(
    result?.input.candidates.map(({ userId, live }) => [userId, live]),
    [
      ["U_octocat", false],
      [hubot.userId, false],
      [mona.userId, true],
    ],
  );
});

void test("a default that follows in time is read as the user it follows to", async (t) => {
  const s = await withDefaultPrompting(t);
  answerRoutingAs(s.gh, hubot.login, { author: "author", requestedReviewers: [hubot.login] });
  const routed = s.router().route(ref, {});
  await turn();
  s.answer();
  assert.equal(outcomeOf(await routed).userId, hubot.userId);
  assert.deepEqual(routingReads(s.gh), [hubot.login]);
});

/** Routes until the default's following was waited for as long as for a read, and what then ran. */
const routePastFollowing = async (
  t: TestContext,
  s: Awaited<ReturnType<typeof withDefaultPrompting>>,
) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let isSettled = false;
  const routed = s
    .router()
    .route(ref, {})
    .finally(() => (isSettled = true));
  for (let i = 0; i < 20; i++) await turn();
  t.mock.timers.tick(ROUTING_READ_TIMEOUT_MS);
  for (let i = 0; i < 50; i++) await turn();
  t.mock.timers.reset();
  return { routed, isSettled: () => isSettled };
};

void test("no PR is guessed to be the followed user's while they load: it is routed again once they have", async (t) => {
  for (const live of [[], [mona]]) {
    for (const sees of ["octocat", hubot.login]) {
      const s = await withDefaultPrompting(t, live);
      const names = ["octocat", hubot.login, ...live.map(({ login }) => login)];
      for (const login of names) if (login !== sees) answerRoutingAs(s.gh, login, "not-visible");
      answerRoutingAs(s.gh, sees, { author: "someone" });
      s.gh.respondAlways("/search/issues", searchAnswer(0));
      const { routed, isSettled } = await routePastFollowing(t, s);
      assert.equal(isSettled(), false, "the prompt would be waited for either way");
      s.answer();
      const outcome = outcomeOf(await routed);
      const which = `${sees} of ${names.length}`;
      assert.equal(outcome.userId, `U_${sees}`, which);
      assert.notEqual(outcome.guess, "unchecked", which);
      if (sees === hubot.login) assert.equal(outcome.guess, "default", which);
      assert.ok(routingReads(s.gh).includes(hubot.login), which);
    }
  }
});

void test("a guess that waited for the default ends when it could not follow, or followed to another", async (t) => {
  for (const live of [[], [mona]]) {
    for (const ends of ["nothing stored", "still behind", "another switch"] as const) {
      const s = await withDefaultPrompting(t, live);
      const which = `${ends}, ${live.length + 2} accounts`;
      for (const { login } of [hubot, mona]) answerRoutingAs(s.gh, login, "not-visible");
      if (ends === "nothing stored") s.forget();
      if (ends === "still behind") {
        const { account } = s.gh;
        const lease = account.lease.bind(account);
        t.mock.method(account, "lease", async () => {
          // The settings can't be followed, however often it is tried.
          await lease().catch(() => {});
          throw new Error("not now");
        });
        t.mock.method(account, "behind", () => true);
      }
      const { routed, isSettled } = await routePastFollowing(t, s);
      assert.equal(isSettled(), false, which);
      const { settings } = s.gh.account;
      if (ends === "another switch") settings.set(setActive(settings.get(), "U_octocat"));
      s.answer();
      const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000));
      const result = await Promise.race([routed, late]);
      assert.ok(result, `${which}: it ends`);
      if (ends === "still behind") {
        assert.deepEqual(
          routingReads(s.gh),
          live.flatMap(({ login }) => [login, login]),
        );
      } else {
        assert.equal(result.outcome.userId, "U_octocat", which);
      }
    }
  }
});

void test("what another account finds decides while the default follows, also when that is a guess", async (t) => {
  for (const [requestedReviewers, picks, step, guess] of [
    [[hubot.login], hubot.userId, 4, null],
    [[], mona.userId, 6, "write-access"],
  ] as const) {
    const s = await withDefaultPrompting(t);
    const found = { author: "someone", requestedReviewers: [...requestedReviewers] };
    answerRoutingAs(s.gh, mona.login, { ...found, permission: "WRITE" });
    s.gh.respondAlways("/search/issues", searchAnswer(0));
    const { routed, isSettled } = await routePastFollowing(t, s);
    assert.equal(isSettled(), true, picks);
    assert.deepEqual(outcomeOf(await routed), { userId: picks, step, guess, notFound: false });
    assert.deepEqual(routingReads(s.gh), [mona.login]);
  }
});

void test("a guess made as the default finished following is made again with it", async (t) => {
  const s = await withDefaultPrompting(t);
  for (const { login } of [hubot, mona]) answerRoutingAs(s.gh, login, "not-visible");
  const slow = s.gh.respondWhenGated(
    "query PurrPullRequestRouting(",
    routingAnswer("not-visible"),
    { as: mona.login },
  );
  const { routed } = await routePastFollowing(t, s);
  await slow.reached();
  s.answer();
  await s.gh.account.lease();
  slow.release();
  assert.equal(outcomeOf(await routed).userId, "U_octocat");
});

void test("asking whether the default still has to follow starts nothing: only a wait for it does", async (t) => {
  const s = await setup(t, { others: [hubot, mona], live: [mona.userId] });
  const { account } = s.gh;
  answerRoutingAs(s.gh, mona.login, "not-visible");
  account.settings.set(setActive(account.settings.get(), hubot.userId));
  const lease = t.mock.method(account, "lease", async () => {
    throw new Error("not now");
  });
  await s.router().route(ref, {});
  // Before the reads, and before the guess at hubot is made again.
  assert.equal(lease.mock.callCount(), 2);
});
