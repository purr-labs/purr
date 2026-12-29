import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { SignedOutError, type Principal } from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createCache, createDisposerScope, DisposedError } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createGitHubContext } from "../src/github.ts";
import {
  createIdentityContexts,
  UnknownIdentityError,
  type IdentityContext,
} from "../src/identityContexts.ts";
import {
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
  ghIdentity,
} from "./helpers/accountFakes.ts";
import { fakeGitHub, githubFor } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { identitiesOf, startServer } from "../src/server.ts";

const hubot = { login: "hubot", userId: "U_hubot" };
const asHubot = { userId: "U_hubot" } as const;
const TTL = 60_001;

const withHubot = async (t: TestContext) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  return gh;
};

void test("contextFor the default's stored user is the default context, and one user maps to one context", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const created: IdentityContext[] = [];
  ids.onCreated((ctx) => created.push(ctx));

  assert.equal(ids.contextFor({ userId: "U_octocat" }), ids.default);
  assert.equal(ids.default.kind, "default");
  assert.equal(ids.default.account, gh.account);
  assert.equal(ids.default.github, gh.github);
  assert.deepEqual(ids.live(), [ids.default]);

  const ctx = ids.contextFor(asHubot);
  assert.notEqual(ctx, ids.default);
  assert.deepEqual(ctx.kind, { pinned: "U_hubot" });
  assert.equal(ids.contextFor({ userId: "U_hubot" }), ctx);
  assert.deepEqual(created, [ctx]);
  assert.deepEqual(ids.live(), [ids.default, ctx]);
  assert.equal(ids.forAccount(ctx.account), ctx);
  assert.equal(ids.forAccount(gh.account), ids.default);
  assert.equal(ids.forAccount(gh.fakeAccount()), undefined);
  assert.deepEqual(ctx.account.serves(), asHubot);
  assert.notEqual(ctx.account.key(), gh.account.key());
});

void test("contextFor an unknown user throws UnknownIdentityError", async (t) => {
  const gh = await withHubot(t);
  assert.throws(() => gh.identities.contextFor({ userId: "U_nobody" }), UnknownIdentityError);
  assert.deepEqual(gh.identities.live(), [gh.identities.default]);

  // Without a pinned factory, even a stored user has no context.
  const bare = createIdentityContexts({
    default: { account: gh.account, github: gh.github, scope: gh.scope },
  });
  assert.throws(() => bare.contextFor(asHubot), UnknownIdentityError);
});

void test("a pinned context sends its requests as its own identity", async (t) => {
  const gh = await withHubot(t);
  const ctx = gh.identities.contextFor(asHubot);
  await ctx.account.ready;
  gh.respondWhen("PurrProbe", { status: 200, body: { data: { viewer: { login: "hubot" } } } });

  await ctx.github.graphql("query PurrProbe { viewer { login } }");

  const last = gh.requests().at(-1);
  assert.ok(last);
  assert.equal(last.login, "hubot");
  assert.equal(last.accountKey, ctx.account.key());
  assert.equal(last.authFingerprint, fingerprint("token_hubot"));
  assert.equal(gh.requestsAs("octocat").length, 0);
  assert.equal(gh.requestsAs("hubot").length, 1);
});

void test("a pinned context that signs out is kept and recovers in place", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => retired.push(c));

  gh.account.ghLogout("hubot");
  gh.account.advance(TTL);
  await assert.rejects(ctx.account.lease(), SignedOutError);
  assert.equal(ctx.account.state().kind, "signed-out");
  assert.deepEqual(retired, []);
  assert.deepEqual(ids.live(), [ids.default, ctx]);

  gh.account.switchTo("token_hubot", { id: "U_hubot", login: "hubot" });
  gh.account.advance(TTL);
  await ctx.account.lease();
  assert.equal(ids.contextFor(asHubot), ctx);
  assert.equal(ctx.account.state().kind, "signed-in");
  assert.deepEqual(retired, []);
});

void test("a removed user's context is retired and contextFor throws", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const probe = createCache<string, number>(
    {
      name: "probe",
      invalidation: { on: "never", why: "test probe" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { scope: ctx.scope },
    (k) => k,
  );
  probe.put("k", { kind: "ok", value: 1 });
  const seenByListener: (number | undefined)[] = [];
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => {
    retired.push(c);
    seenByListener.push(probe.peek("k")?.value);
  });

  assert.equal(ids.isLive(ctx), true);
  assert.equal(ids.isLive(ids.default), true);
  await gh.account.removeIdentity("U_hubot");
  await assert.rejects(ctx.account.lease(), SignedOutError);

  assert.equal(ids.isLive(ctx), false, "a retired context no longer serves");
  assert.equal(ids.isLive(ids.default), true, "the default context always serves");
  assert.deepEqual(retired, [ctx]);
  assert.deepEqual(seenByListener, [1], "listeners run before the scope is disposed");
  assert.equal(probe.peek("k"), undefined);
  await assert.rejects(
    probe.get("k", async () => ({ kind: "ok", value: 2 })),
    DisposedError,
  );
  assert.deepEqual(ids.live(), [ids.default]);
  assert.equal(ids.forAccount(ctx.account), ctx, "a retired context still owns its account");
  assert.throws(() => ids.contextFor(asHubot), UnknownIdentityError);
  assert.equal(retired.length, 1);

  // Stored again, as the active identity: the default serves it, never a pinned context.
  await gh.account.useGh("hubot");
  assert.equal(ids.contextFor(asHubot), ids.default);
  // No longer the active one: a fresh context.
  await gh.account.activateIdentity("U_octocat");
  const again = ids.contextFor(asHubot);
  assert.notEqual(again, ctx);
  await again.account.ready;
  assert.equal(again.account.state().kind, "signed-in");
  assert.deepEqual(ids.live(), [ids.default, again]);
  assert.equal(ids.isLive(again), true);
  assert.equal(ids.isLive(ctx), false, "the old context stays retired");
});

void test("a retired context's lease sends nothing more: a later step of a write is refused", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  gh.respondWhen("PurrProbe", { status: 200, body: { data: { viewer: { login: "hubot" } } } });
  // A multi-step operation holds hubot's lease across its steps.
  const lease = await ctx.account.lease();
  await ctx.github.graphql(lease, "query PurrProbe { viewer { login } }");
  const generation = ctx.account.generation();

  await gh.account.removeIdentity("U_hubot");
  ids.live(); // the sweep retires hubot's context, as the auth route's answer does

  assert.equal(ids.isLive(ctx), false);
  assert.equal(ctx.account.generation(), generation + 1);
  assert.equal(ctx.account.isCurrent(lease), false);
  assert.equal(lease.authorize("https://api.github.com/graphql"), null);
  await assert.rejects(ctx.github.graphql(lease, "query PurrProbe { viewer { login } }"));
  assert.equal(gh.requestsAs("hubot").length, 1, "the second step was never dispatched");
  await assert.rejects(ctx.account.lease(), SignedOutError);
});

void test("a context whose user can be read again right after a failed read is not retired", async (t) => {
  const saved = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [ghIdentity("octocat"), ghIdentity("hubot")],
  });
  let failNext = false;
  const gh = fakeGitHub(t, {
    others: [hubot],
    settings: {
      ...saved,
      get: () => {
        if (!failNext) return saved.get();
        failNext = false;
        return { mode: "auto" };
      },
    },
  });
  await gh.account.ready;
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => retired.push(c));

  const checks: Record<string, () => void> = {
    isLive: () => ids.isLive(ctx),
    live: () => ids.live(),
    liveFor: () => ids.liveFor(asHubot),
    contextFor: () => assert.throws(() => ids.contextFor(asHubot), UnknownIdentityError),
  };
  for (const [name, check] of Object.entries(checks)) {
    failNext = true;
    check();
    assert.equal(failNext, false, `${name} read the settings`);
    assert.deepEqual(retired, [], name);
    assert.equal(ids.contextFor(asHubot), ctx, name);
  }

  saved.set({ ...saved.get(), identities: [ghIdentity("octocat")] });
  assert.equal(ids.isLive(ctx), false);
  assert.deepEqual(retired, [ctx], "a user really removed still is");
});

void test("isLive retires a context whose user is gone before its account noticed", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => retired.push(c));
  // The stored list loses hubot without a transition any account reports.
  const saved = gh.account.settings.get();
  gh.account.settings.set({
    ...saved,
    identities: saved.identities?.filter((i) => i.userId !== hubot.userId),
  });

  assert.equal(ids.isLive(ctx), false);
  assert.deepEqual(retired, [ctx]);
  assert.deepEqual(ids.live(), [ids.default]);
});

void test("a live() sweep reads the stored identities once, and not at all with no pinned context", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot, { login: "carol", userId: "U_carol" }] });
  await gh.account.ready;
  const ids = gh.identities;
  const stored = gh.account.identities.bind(gh.account);
  let reads = 0;
  gh.account.identities = () => {
    reads++;
    return stored();
  };
  ids.live();
  assert.equal(reads, 0, "only the default context: nothing to sweep");

  const pinned = [ids.contextFor(asHubot), ids.contextFor({ userId: "U_carol" })];
  await Promise.all(pinned.map((ctx) => ctx.account.ready));
  reads = 0;
  assert.deepEqual(ids.live(), [ids.default, ...pinned]);
  assert.equal(reads, 1, "one read for two pinned contexts");
});

void test("contextFor retires a context whose user is gone before its account noticed", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => retired.push(c));

  await gh.account.removeIdentity("U_hubot");
  assert.throws(() => ids.contextFor(asHubot), UnknownIdentityError);
  assert.deepEqual(retired, [ctx]);
  assert.deepEqual(ids.live(), [ids.default]);

  // The account's own sign-out afterwards does not retire it twice.
  await assert.rejects(ctx.account.lease(), SignedOutError);
  assert.equal(retired.length, 1);
});

void test("a load in flight on a retired context never publishes", async (t) => {
  const gh = await withHubot(t);
  const ctx = gh.identities.contextFor(asHubot);
  await ctx.account.ready;
  const shared = createCache<string, unknown>(
    {
      name: "sharedProbe",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { account: gh.account, scope: gh.scope },
    (k) => k,
  );
  const gate = gh.respondWhenGated(
    "PurrProbe",
    { status: 200, body: { data: { viewer: { login: "hubot" } } } },
    { as: "hubot" },
  );

  const call = shared.get(
    "k",
    async () => {
      const lease = await ctx.account.lease();
      const res = await ctx.github.graphql<unknown>(lease, "query PurrProbe { viewer { login } }");
      return { kind: "ok", value: res.data };
    },
    { account: ctx.account },
  );
  await gate.reached();
  await gh.account.removeIdentity("U_hubot");
  await assert.rejects(ctx.account.lease(), SignedOutError); // retires the context
  assert.ok(!gh.identities.live().includes(ctx));
  gate.release();

  // The answer arrives, but the retired context's account moved: the cache gate drops it.
  const answer = await call;
  assert.equal(answer.isCurrent(), false);
  assert.equal(shared.peek("k"), undefined);
});

void test("budgets are per account", async (t) => {
  const gh = await withHubot(t);
  const ctx = gh.identities.contextFor(asHubot);
  await ctx.account.ready;
  const before = gh.github.budget.snapshot("graphql").remaining;
  gh.respondWhen(
    "PurrProbe",
    {
      status: 200,
      body: { data: { viewer: { login: "hubot" } } },
      headers: {
        "x-ratelimit-resource": "graphql",
        "x-ratelimit-remaining": "42",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      },
    },
    { as: "hubot" },
  );

  await ctx.github.graphql("query PurrProbe { viewer { login } }");

  assert.equal(ctx.github.budget.snapshot("graphql").remaining, 42);
  assert.equal(gh.github.budget.snapshot("graphql").remaining, before);
  assert.notEqual(ctx.github.budget, gh.github.budget);
});

const octocatPrincipal: Principal = { host: "github.com", userId: "U_octocat", login: "octocat" };
const hubotPrincipal: Principal = { host: "github.com", userId: "U_hubot", login: "hubot" };

/** createGitHubContext over two stored gh identities, with every external seam injected. */
const twoIdentityContext = (fetchImpl: typeof fetch) => {
  const settings = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [ghIdentity("octocat"), ghIdentity("hubot")],
  });
  const fingerprints = createInMemoryFingerprintStore();
  fingerprints.set(fingerprint("token_octocat"), octocatPrincipal);
  fingerprints.set(fingerprint("token_hubot"), hubotPrincipal);
  const ghReads: (string | null)[] = [];
  const connectivity = createConnectivity();
  const scope = createDisposerScope();
  const context = createGitHubContext({
    host: "github.com",
    scope,
    settings,
    fingerprints,
    secrets: createInMemorySecretStore(),
    connectivity,
    fetch: fetchImpl,
    hasPriorState: () => true,
    readGhToken: async (_host, ghAccount) => {
      ghReads.push(ghAccount);
      return ghAccount === null ? null : `token_${ghAccount}`;
    },
    listGhAccounts: async () => ({
      accounts: [
        { name: "octocat", active: true },
        { name: "hubot", active: false },
      ],
      supported: true,
      installed: true,
    }),
  });
  return { context, connectivity, scope, ghReads };
};

const requestOf = (input: RequestInfo | URL, init?: RequestInit) => ({
  url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
  auth: new Headers(init?.headers).get("authorization"),
  body: typeof init?.body === "string" ? init.body : "",
});

void test("createGitHubContext builds pinned contexts from the same settings, fingerprints and fetch", async (t) => {
  const calls: ReturnType<typeof requestOf>[] = [];
  const spy: typeof fetch = async (input, init) => {
    calls.push(requestOf(input, init));
    return new Response(JSON.stringify({ data: { viewer: { login: "hubot" } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const { context, scope, ghReads } = twoIdentityContext(spy);
  t.after(() => scope.dispose());
  await context.account.ready;
  assert.equal(context.identities.default.account, context.account);
  assert.equal(context.identities.default.github, context.github);
  assert.deepEqual(ghReads, ["octocat"], "nothing reads another identity's credential at boot");

  const ctx = context.identities.contextFor(asHubot);
  await ctx.account.ready;
  const state = ctx.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : null, "hubot");
  await ctx.github.graphql("query PurrProbe { viewer { login } }");

  assert.deepEqual(ghReads, ["octocat", "hubot"]);
  assert.equal(calls.length, 1, "no viewer verification: the fingerprint is known");
  assert.equal(calls[0]?.url, "https://api.github.com/graphql");
  assert.equal(calls[0]?.auth, "Bearer token_hubot");
  assert.match(calls[0]?.body ?? "", /PurrProbe/);
  assert.notEqual(ctx.github.budget, context.github.budget);
});

void test("a network failure on a pinned context is reported to the shared connectivity", async (t) => {
  const failing: typeof fetch = async (input, init) => {
    const { auth } = requestOf(input, init);
    if (auth === "Bearer token_hubot") throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const { context, connectivity, scope } = twoIdentityContext(failing);
  t.after(() => scope.dispose());
  await context.account.ready;
  const ctx = context.identities.contextFor(asHubot);
  await ctx.account.ready;
  assert.equal(connectivity.isOnline(), true);

  await assert.rejects(ctx.github.graphql("query PurrProbe { viewer { login } }"));

  assert.equal(connectivity.isOnline(), false);
  assert.equal(context.connectivity, connectivity);
});

void test("disposing the default scope disposes pinned contexts", async (t) => {
  const gh = await withHubot(t);
  const ctx = gh.identities.contextFor(asHubot);
  let disposed = false;
  ctx.scope.add(() => {
    disposed = true;
  });
  gh.scope.dispose();
  assert.equal(disposed, true);
});

const useTempStateDir = (t: TestContext): void => {
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-identities-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
};

void test("startServer without identity contexts builds the default one only", async (t) => {
  useTempStateDir(t);
  const gh = await withHubot(t);
  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());

  const ids = identitiesOf(server);
  assert.ok(ids);
  assert.notEqual(ids, gh.identities);
  assert.equal(ids.default.account, gh.account);
  assert.equal(ids.default.github, gh.github);
  assert.deepEqual(ids.live(), [ids.default]);
  assert.throws(() => ids.contextFor(asHubot), UnknownIdentityError);
});

void test("startServer serves the identity contexts it is given, and refuses another account's", async (t) => {
  useTempStateDir(t);
  const gh = await withHubot(t);
  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    identities: gh.identities,
  });
  t.after(() => void server.close());
  assert.equal(identitiesOf(server), gh.identities);

  const other = gh.fakeAccount({ login: "monalisa", userId: "U_monalisa" });
  await assert.rejects(
    startServer({
      port: 0,
      open: false,
      github: githubFor(gh, other),
      connectivity: gh.connectivity,
      account: other,
      identities: gh.identities,
    }),
    /identity contexts must be built over the server's account/,
  );
});

void test("a signed-out pinned context is retired when its user is removed", async (t) => {
  const gh = await withHubot(t);
  const ids = gh.identities;
  const ctx = ids.contextFor(asHubot);
  await ctx.account.ready;
  const retired: IdentityContext[] = [];
  ids.onRetired((c) => retired.push(c));

  gh.account.ghLogout("hubot");
  gh.account.advance(TTL);
  await assert.rejects(ctx.account.lease(), SignedOutError);
  assert.deepEqual(retired, [], "signed out but still stored: kept");

  await gh.account.removeIdentity("U_hubot");
  gh.account.advance(TTL);
  await assert.rejects(ctx.account.lease(), SignedOutError);

  assert.deepEqual(ids.live(), [ids.default]);
  assert.deepEqual(retired, [ctx]);
  assert.throws(() => ids.contextFor(asHubot), UnknownIdentityError);
  assert.equal(retired.length, 1);
});

void test("contextFor refuses to build a pinned context once the default scope is disposed", async (t) => {
  const gh = await withHubot(t);
  const created: IdentityContext[] = [];
  gh.identities.onCreated((c) => created.push(c));
  gh.scope.dispose();

  assert.throws(() => gh.identities.contextFor(asHubot), DisposedError);
  assert.deepEqual(created, []);
  assert.deepEqual(gh.identities.live(), [gh.identities.default]);
  assert.equal(gh.identities.contextFor({ userId: "U_octocat" }), gh.identities.default);
});
