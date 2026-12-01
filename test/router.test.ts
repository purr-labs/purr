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
} from "./helpers/multiAccountServer.ts";
import { createInMemoryIdentityChoices, type IdentityChoices } from "../src/identityChoices.ts";
import type { IdentityContexts } from "../src/identityContexts.ts";
import { createRouter, ROUTING_READ_TIMEOUT_MS, type RouteResult } from "../src/routing.ts";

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
  assert.equal(await pair.router().route(ref, { via: hubot.userId }), null);
  assert.deepEqual(routingReads(pair.gh), []);
  assert.deepEqual(permissionReads(pair.gh), []);
  assert.equal(pair.opened(), 0);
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

  const result = await s.router().route(ref, { via: hubot.userId });

  assert.deepEqual(outcomeOf(result), {
    userId: hubot.userId,
    step: 3,
    guess: null,
    notFound: false,
  });
  assert.equal(result?.input.via, hubot.userId);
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

  const result = await trio.router().route(ref, { exclude: "U_octocat", via: "U_octocat" });

  assert.deepEqual(routingReads(trio.gh), ["hubot"]);
  assert.deepEqual(
    result?.input.candidates.map((c) => c.userId),
    [hubot.userId, mona.userId],
  );
  assert.equal(result?.input.remembered, null);
  assert.equal(result?.input.via, null);
  assert.deepEqual(outcomeOf(result), {
    userId: mona.userId,
    step: 4,
    guess: null,
    notFound: false,
  });
});
