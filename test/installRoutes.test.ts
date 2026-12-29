// The routes the install answers, over two hosts made here: which host each is asked for, what it
// is told, and how their answers become one. Both hosts have an `octo/smoke#1`. With one host,
// `hostlessRoutes.test.ts` and each route's own tests pin the answers over HTTP.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type {
  PrActivityPayload,
  PrIdentitiesPayload,
  PrIdentity,
  RemoteSearchState,
} from "@purr/api-types";
import { accountIdentities, accountsIdentities, type ReportedAccount } from "../src/usage.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import type { HostAnswers } from "../src/hostAnswers.ts";
import { createHostSlots, type HostDescriptor, type SlotEngine } from "../src/hostSlots.ts";
import { createInstallRoutes, joinRoutes, type InstallDeps } from "../src/installRoutes.ts";
import { providerCapabilities } from "../src/providers/capabilities.ts";
import {
  changeKey,
  ChangeRefusedError,
  createChangeDispatch,
  githubChangeRef,
  type LocalProviders,
} from "../src/providers/dispatch.ts";
import { BadRequest } from "../src/scope.ts";
import { loadWhitespaceMode } from "../src/whitespaceMode.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { LOCAL_TEST_COLUMN, TEST_PROVIDER } from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";

const DOTCOM = "github.com";
const GHE = "ghe.example.com";
const SMOKE = { owner: "octo", repo: "smoke", number: 1 };
const ON_DOTCOM = builtLocator(DOTCOM, SMOKE);
const ON_GHE = builtLocator(GHE, SMOKE);
const BOTH = `${ON_DOTCOM},${ON_GHE}`;
const LOCAL = `${TEST_PROVIDER}:local:alone#1`;

/** The routes' clock. */
const NOW = Date.parse("2026-12-27T09:30:00.000Z");
const AS_OF = "2026-12-27T09:00:00.000Z";
const OK: RemoteSearchState = { status: "ok", remaining: 4000 };

const titled = (title: string): PrIdentity => ({
  title,
  author: "alice",
  state: "OPEN",
  isDraft: false,
  headRefName: "feature",
  baseRefName: "main",
  asOf: AS_OF,
});

const withHead = (headOid: string): PrActivityPayload => ({
  updatedAt: AS_OF,
  headOid,
  checksOverall: "none",
  events: [],
});

/** One provider of one change, `LOCAL`, that is never opened. */
const PROVIDERS: LocalProviders = new Map([
  [
    TEST_PROVIDER,
    {
      capabilities: LOCAL_TEST_COLUMN,
      lookup: async (_name: string, number: number) =>
        number === 1
          ? {
              display: { owner: "local", repo: "alone" },
              open: async () => assert.fail("the local change was opened"),
            }
          : null,
    },
  ],
]);

/** What a hand-made host was told, in order: the function, then what it was given. */
type Told = [asked: string, ...given: unknown[]];

/** A host named `host`, writing down what it is told; `over` replaces what it answers. */
const handMade = (host: string, told: Told[], over: Partial<HostAnswers> = {}): SlotEngine => ({
  host,
  openTarget: () => ({
    origin: `https://${host}`,
    currentRepo: async () => "octo/smoke",
    resolveArgument: async () => ({ ...SMOKE, number: 9 }),
  }),
  noteOpen: (refs) => told.push([`${host} noteOpen`, refs]),
  activity: (asked, active) => {
    told.push([`${host} activity`, asked.map(({ locator }) => locator), active]);
    return Object.fromEntries(asked.map(({ locator }) => [locator, withHead(`head on ${host}`)]));
  },
  identity: async (asked) => {
    told.push([`${host} identity`, asked.map(({ locator }) => locator)]);
    return {
      identities: Object.fromEntries(asked.map(({ locator }) => [locator, titled(`on ${host}`)])),
      remote: OK,
      nextAttemptAt: null,
    };
  },
  presence: (window, hints) => told.push([`${host} presence`, window, hints]),
  whitespaceModeChanged: (before, after) => told.push([`${host} whitespace`, before, after]),
  usageAccounts: () => [{ provider: "github", host, handle: null, company: null }],
  close: () => {},
  detach: () => {},
  ...over,
});

/** What is known of a hand-made host unasked: of the two, only github.com's PRs merge. */
const describing = (host: string): HostDescriptor => ({
  host,
  webOrigin: `https://${host}`,
  capabilities: { ...providerCapabilities(host), merge: host === DOTCOM },
});

interface Setup {
  /** What each host answers in place of `handMade`'s, by its name, in the order it is served. */
  hosts?: Readonly<Record<string, Partial<HostAnswers>>>;
  /** What is known of a host, in place of `describing`'s. */
  described?: (host: string) => HostDescriptor;
  /** Hosts that load until `release`, which gives their name. */
  held?: readonly string[];
  deps?: Partial<InstallDeps>;
}

/** The install's routes over hand-made hosts, both by default; `ask` runs one of them. */
const install = (
  t: TestContext,
  { hosts = { [DOTCOM]: {}, [GHE]: {} }, described = describing, held = [], deps }: Setup = {},
) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-install-routes-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-install-routes-cache-"),
  });
  const told: Told[] = [];
  const leases: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  const slots = createHostSlots(
    Object.entries(hosts).map(([host, over]) => ({
      descriptor: described(host),
      make: async () => {
        if (held.includes(host)) await gate.promise;
        return handMade(host, told, over);
      },
    })),
  );
  const routes = createInstallRoutes({
    hosts: slots,
    dispatch: createChangeDispatch({ providers: PROVIDERS, hosts: new Set(Object.keys(hosts)) }),
    localChanges: {
      describe: () => ({
        needsAccount: false,
        capabilities: LOCAL_TEST_COLUMN,
        providerName: TEST_PROVIDER,
      }),
      activity: async () => withHead("local head"),
      identity: async () => titled("local"),
    },
    owners: {
      connect: () => () => {},
      lease: (...update) => {
        leases.push(update);
        return true;
      },
      windowLive: () => true,
    },
    events: { isClosed: false, handleConnection: () => {} },
    storage: undefined,
    openChanges: { listed: async () => {} },
    mermaidFrame: async () => null,
    shell: undefined,
    onThemeChange: undefined,
    now: () => NOW,
    ...deps,
  });
  slots.load();
  let released = false;
  const ready = () => slots.names().filter((host) => released || !held.includes(host));
  const release = async (): Promise<void> => {
    released = true;
    gate.resolve();
    await Promise.all(slots.names().map((host) => slots.whenReady(host)));
  };
  const ask = async (
    route: string,
    {
      query = {},
      body = {},
      signal = new AbortController().signal,
    }: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<unknown> => {
    await Promise.all(ready().map((host) => slots.whenReady(host)));
    const handler = routes[route];
    assert.ok(handler, `no route ${route}`);
    const url = new URL(`http://localhost${route.slice(route.indexOf(" ") + 1)}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const req = new IncomingMessage(new Socket());
    return await handler(url, body, signal, req, new ServerResponse(req));
  };
  return { ask, told, leases, release };
};

const badRequest = (message: RegExp) => (error: unknown) =>
  error instanceof BadRequest && message.test(error.message);

void test("a route both the install and a host answer is refused by name", () => {
  const answer = () => ({});
  assert.throws(
    () => joinRoutes({ "GET /api/a": answer, "GET /api/b": answer }, { "GET /api/b": answer }),
    /GET \/api\/b is both an install route and a host route/,
  );
  const joined = joinRoutes({ "GET /api/a": answer }, { "GET /api/b": answer });
  assert.deepEqual([...joined.keys()], ["GET /api/a", "GET /api/b"]);
});

void test("activity: each host is told and asked of its own PRs, and a local change of neither", async (t) => {
  const { ask, told } = install(t);
  const answered = await ask("GET /api/activity", {
    query: { prs: [ON_GHE, LOCAL, ON_DOTCOM].join(","), active: ON_GHE },
  });
  assert.deepEqual(told, [
    [`${DOTCOM} noteOpen`, [SMOKE]],
    [`${GHE} noteOpen`, [SMOKE]],
    [`${DOTCOM} activity`, [ON_DOTCOM], null],
    [`${GHE} activity`, [ON_GHE], SMOKE],
  ]);
  assert.ok(typeof answered === "object" && answered !== null);
  assert.deepEqual(Object.keys(answered), [ON_GHE, LOCAL, ON_DOTCOM], "in the order asked");
  const heads = Object.fromEntries(
    Object.entries(answered).map(([key, entry]) => [
      key,
      [entry.headOid, entry.ref?.locator, entry.ref?.capabilities?.merge],
    ]),
  );
  assert.deepEqual(heads, {
    [ON_GHE]: [`head on ${GHE}`, ON_GHE, false],
    [LOCAL]: ["local head", undefined, undefined],
    [ON_DOTCOM]: [`head on ${DOTCOM}`, ON_DOTCOM, true],
  });
});

void test("activity: a host the request names nothing of is told of an empty strip", async (t) => {
  for (const { query, active } of [
    { query: { prs: LOCAL }, active: undefined },
    { query: { prs: LOCAL, active: LOCAL }, active: null },
    { query: { prs: LOCAL, active: "" }, active: null },
  ]) {
    const { ask, told } = install(t);
    await ask("GET /api/activity", { query });
    assert.deepEqual(told, [
      [`${DOTCOM} noteOpen`, []],
      [`${GHE} noteOpen`, []],
      [`${DOTCOM} activity`, [], active],
      [`${GHE} activity`, [], active],
    ]);
  }
});

void test("activity: an active that is no locator is refused after the strip is noted, before any host hears of it", async (t) => {
  const { ask, told } = install(t);
  await assert.rejects(
    ask("GET /api/activity", { query: { prs: ON_GHE, active: "nonsense" } }),
    badRequest(/invalid active PR locator/),
  );
  assert.deepEqual(told, [
    [`${DOTCOM} noteOpen`, []],
    [`${GHE} noteOpen`, [SMOKE]],
  ]);
});

const activityOf = (payload: unknown): Record<string, PrActivityPayload> => {
  assert.ok(typeof payload === "object" && payload !== null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own answer
  return payload as Record<string, PrActivityPayload>;
};

const identitiesOf = (payload: unknown): PrIdentitiesPayload => {
  assert.ok(typeof payload === "object" && payload !== null && "identities" in payload);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own answer
  return payload as PrIdentitiesPayload;
};

void test("identity: the same owner, repo and number on two hosts are two answers", async (t) => {
  const { ask, told } = install(t);
  const answered = identitiesOf(
    await ask("GET /api/prs/identity", { query: { prs: [ON_GHE, LOCAL, ON_DOTCOM].join(",") } }),
  );
  assert.deepEqual(told, [
    [`${GHE} identity`, [ON_GHE]],
    [`${DOTCOM} identity`, [ON_DOTCOM]],
  ]);
  const titles = Object.fromEntries(
    Object.entries(answered.identities).map(([key, { title, ref }]) => [
      key,
      [title, ref?.locator, ref?.capabilities?.merge],
    ]),
  );
  assert.deepEqual(titles, {
    [ON_GHE]: [`on ${GHE}`, ON_GHE, false],
    [LOCAL]: ["local", undefined, undefined],
    [ON_DOTCOM]: [`on ${DOTCOM}`, ON_DOTCOM, true],
  });
});

void test("identity: with no PR of any host, none is read", async (t) => {
  const { ask, told } = install(t);
  const answered = identitiesOf(await ask("GET /api/prs/identity", { query: { prs: LOCAL } }));
  assert.deepEqual(told, []);
  assert.deepEqual(answered.remote, { status: "ok", remaining: null });
});

/** A host whose identity batch is answered with `answer`'s fields over an empty one. */
const saying = (answer: Partial<PrIdentitiesPayload>): Partial<HostAnswers> => ({
  identity: async () => ({ identities: {}, remote: OK, ...answer }),
});

void test("identity: remote is the first that is not ok, in the order the request named the hosts", async (t) => {
  const offline: RemoteSearchState = { status: "offline", remaining: 7 };
  const limited: RemoteSearchState = { status: "rate-limited", remaining: 0 };
  const remoteOf = async (dotcom: RemoteSearchState, ghe: RemoteSearchState, prs: string[]) => {
    const { ask } = install(t, {
      hosts: { [DOTCOM]: saying({ remote: dotcom }), [GHE]: saying({ remote: ghe }) },
    });
    return identitiesOf(await ask("GET /api/prs/identity", { query: { prs: prs.join(",") } }))
      .remote;
  };
  assert.deepEqual(await remoteOf(offline, limited, [ON_DOTCOM, ON_GHE]), offline);
  assert.deepEqual(await remoteOf(offline, limited, [ON_GHE, ON_DOTCOM]), limited);
  assert.deepEqual(await remoteOf(OK, limited, [ON_DOTCOM, ON_GHE]), limited);
  // All ok: the fewest requests left, one that doesn't know its own saying nothing.
  const low: RemoteSearchState = { status: "ok", remaining: 12 };
  const unknown: RemoteSearchState = { status: "ok", remaining: null };
  assert.deepEqual(await remoteOf(OK, low, [ON_DOTCOM, ON_GHE]), low);
  assert.deepEqual(await remoteOf(low, OK, [ON_DOTCOM, ON_GHE]), low);
  assert.deepEqual(await remoteOf(unknown, OK, [ON_DOTCOM, ON_GHE]), OK);
});

void test("identity: what cannot be read is listed of both hosts, and tried again at the earliest", async (t) => {
  const [early, late] = ["2026-12-27T10:00:00.000Z", "2026-12-27T11:00:00.000Z"];
  const joined = async (
    dotcom: Partial<PrIdentitiesPayload>,
    ghe: Partial<PrIdentitiesPayload>,
  ): Promise<PrIdentitiesPayload> => {
    const { ask } = install(t, { hosts: { [DOTCOM]: saying(dotcom), [GHE]: saying(ghe) } });
    return identitiesOf(
      await ask("GET /api/prs/identity", { query: { prs: `${ON_DOTCOM},${ON_GHE}` } }),
    );
  };
  assert.deepEqual(
    await joined(
      { inaccessible: [ON_DOTCOM], nextAttemptAt: late },
      { inaccessible: [ON_GHE], nextAttemptAt: early },
    ),
    { identities: {}, remote: OK, inaccessible: [ON_DOTCOM, ON_GHE], nextAttemptAt: early },
  );
  assert.equal(
    (await joined({ nextAttemptAt: null }, { nextAttemptAt: late })).nextAttemptAt,
    late,
  );
  assert.equal(
    (await joined({ nextAttemptAt: null }, { nextAttemptAt: null })).nextAttemptAt,
    null,
  );
  assert.ok(!("nextAttemptAt" in (await joined({ nextAttemptAt: null }, {}))));
});

void test("identity: a host that fails is its own remote; the request fails only when every one does", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const broken: Partial<HostAnswers> = {
    identity: async () => {
      throw new Error("broken");
    },
  };
  const query = { prs: `${ON_DOTCOM},${ON_GHE}` };
  const one = install(t, { hosts: { [DOTCOM]: broken, [GHE]: {} } });
  const answered = identitiesOf(await one.ask("GET /api/prs/identity", { query }));
  assert.deepEqual(Object.keys(answered.identities), [ON_GHE]);
  assert.deepEqual(answered.remote, { status: "error", remaining: null });
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0]?.arguments[1], DOTCOM);
  // The other host has nothing to try again for: the one that failed is asked soon all the same.
  assert.equal(answered.nextAttemptAt, new Date(NOW + 30_000).toISOString());

  const both = install(t, { hosts: { [DOTCOM]: broken, [GHE]: broken } });
  await assert.rejects(both.ask("GET /api/prs/identity", { query }), /broken/);
});

void test("tab batches: a host that cannot say how it serves its PRs is left out, the other answered", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const brokenAt =
    (bad: string) =>
    (host: string): HostDescriptor => ({
      ...describing(host),
      get capabilities() {
        if (host === bad) throw new Error("broken");
        return describing(host).capabilities;
      },
    });
  const query = { prs: `${ON_DOTCOM},${ON_GHE}` };
  for (const [bad, good, onGood] of [
    [DOTCOM, GHE, ON_GHE],
    [GHE, DOTCOM, ON_DOTCOM],
  ] as const) {
    logged.mock.resetCalls();
    const { ask } = install(t, { described: brokenAt(bad) });
    const observed = activityOf(await ask("GET /api/activity", { query }));
    assert.deepEqual(Object.keys(observed), [onGood]);
    assert.equal(observed[onGood]?.headOid, `head on ${good}`);
    const answered = identitiesOf(await ask("GET /api/prs/identity", { query }));
    assert.deepEqual(Object.keys(answered.identities), [onGood]);
    assert.equal(answered.remote.status, "error");
    assert.ok(answered.nextAttemptAt, "asked again soon");
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [bad, bad],
    );
  }
  // The only host's failure is the request's.
  const alone = install(t, { hosts: { [DOTCOM]: {} }, described: brokenAt(DOTCOM) });
  for (const route of ["GET /api/activity", "GET /api/prs/identity"]) {
    await assert.rejects(alone.ask(route, { query: { prs: ON_DOTCOM } }), /broken/, route);
  }
});

void test("identity: a reference without a host goes to the only host, and to none of several", async (t) => {
  const query = { prs: ON_GHE, refs: "octo/smoke#2" };
  const alone = install(t, { hosts: { [GHE]: {} } });
  await alone.ask("GET /api/prs/identity", { query });
  assert.deepEqual(alone.told, [[`${GHE} identity`, [ON_GHE, "octo/smoke#2"]]]);

  const several = install(t);
  const answered = identitiesOf(await several.ask("GET /api/prs/identity", { query }));
  assert.deepEqual(several.told, [[`${GHE} identity`, [ON_GHE]]]);
  assert.deepEqual(Object.keys(answered.identities), [ON_GHE]);
});

void test("presence: one lease for every change, and each host its own tabs' identities", async (t) => {
  const { ask, told, leases } = install(t);
  const [asOctocat, asHubot] = [
    builtIdentityKey(DOTCOM, "U_octocat"),
    builtIdentityKey(GHE, "U_hubot"),
  ];
  await ask("PUT /api/presence", {
    body: {
      window: "w1",
      seq: 3,
      prs: [ON_DOTCOM, LOCAL, ON_GHE],
      acting: { [ON_DOTCOM]: asOctocat, [ON_GHE]: asHubot, [LOCAL]: asHubot },
    },
  });
  const keys = [
    changeKey(githubChangeRef(DOTCOM, SMOKE)),
    LOCAL,
    changeKey(githubChangeRef(GHE, SMOKE)),
  ];
  assert.deepEqual(leases, [["w1", 3, keys]]);
  assert.deepEqual(told, [
    [`${DOTCOM} presence`, "w1", [{ ref: SMOKE, identityKey: asOctocat }]],
    [`${GHE} presence`, "w1", [{ ref: SMOKE, identityKey: asHubot }]],
  ]);
});

void test("presence: hints are replaced on every host, or stand on every host", async (t) => {
  const key = builtIdentityKey(DOTCOM, "U_octocat");
  const prs = [ON_DOTCOM, ON_GHE, LOCAL];
  const hintsAfter = async (
    acting: Record<string, string> | undefined,
    accepted = true,
  ): Promise<unknown[]> => {
    const { ask, told } = install(t, {
      deps: { owners: { connect: () => () => {}, lease: () => accepted, windowLive: () => true } },
    });
    await ask("PUT /api/presence", {
      body: { window: "w1", seq: 1, prs, ...(acting && { acting }) },
    });
    assert.deepEqual(
      told.map(([asked]) => asked),
      [`${DOTCOM} presence`, `${GHE} presence`],
      "each host is told of every update, to let idle bindings go",
    );
    return told.map(([, , hints]) => hints);
  };
  const hint = { ref: SMOKE, identityKey: key };
  assert.deepEqual(await hintsAfter({ [ON_DOTCOM]: key }), [[hint], []], "none left on the other");
  assert.deepEqual(await hintsAfter(undefined), [[], []], "naming none clears them");
  assert.deepEqual(await hintsAfter({ [LOCAL]: key }), [null, null], "local alone: they stand");
  assert.deepEqual(await hintsAfter({ [ON_DOTCOM]: key }, false), [null, null], "an older update");
  assert.deepEqual(await hintsAfter(undefined, false), [null, null], "an older one naming none");
});

void test("presence: an identity on a PR no host serves still replaces the hints", async (t) => {
  const { ask, told } = install(t);
  const elsewhere = builtLocator("elsewhere.example", SMOKE);
  await ask("PUT /api/presence", {
    body: {
      window: "w1",
      seq: 1,
      prs: [elsewhere],
      acting: { [elsewhere]: builtIdentityKey(DOTCOM, "U_octocat") },
    },
  });
  assert.deepEqual(told, [
    [`${DOTCOM} presence`, "w1", []],
    [`${GHE} presence`, "w1", []],
  ]);
});

void test("presence: a host that loads hears, once ready, what each window still there last said", async (t) => {
  const gone = new Set<string>();
  let accepted = true;
  const { ask, told, release } = install(t, {
    held: [GHE],
    deps: {
      owners: {
        connect: () => () => {},
        lease: () => accepted,
        windowLive: (window) => !gone.has(window),
      },
    },
  });
  const [asHubot, asMona] = [builtIdentityKey(GHE, "U_hubot"), builtIdentityKey(GHE, "U_mona")];
  const show = (window: string, identityKey?: string) =>
    ask("PUT /api/presence", {
      body: {
        window,
        seq: 1,
        prs: [ON_GHE],
        acting: identityKey === undefined ? {} : { [ON_GHE]: identityKey },
      },
    });
  await show("changing", asHubot);
  await show("steady", asHubot);
  await show("closed", asHubot);
  await show("changing", asMona);
  // Said again, it is no change: of two windows naming one PR the last to change counts.
  await show("steady", asHubot);
  accepted = false;
  await show("steady", asMona);
  gone.add("closed");
  assert.deepEqual([...new Set(told.map(([line]) => line))], [`${DOTCOM} presence`]);

  told.length = 0;
  await release();
  assert.deepEqual(told, [
    [`${GHE} presence`, "steady", [{ ref: SMOKE, identityKey: asHubot }]],
    [`${GHE} presence`, "changing", [{ ref: SMOKE, identityKey: asMona }]],
  ]);
});

void test("tab batches: the only host is waited for, one of several is not", async (t) => {
  const alone = install(t, { hosts: { [GHE]: {} }, held: [GHE] });
  const waiting = ["GET /api/activity", "GET /api/prs/identity"].map((route) =>
    alone.ask(route, { query: { prs: ON_GHE } }),
  );
  // What asks nothing of the host is answered all the same.
  await alone.ask("GET /api/activity", { query: { prs: LOCAL } });
  await alone.ask("GET /api/prs/identity", { query: { prs: LOCAL } });
  assert.deepEqual(alone.told, []);
  await alone.release();
  const [activity, identity] = await Promise.all(waiting);
  assert.deepEqual(Object.keys(activityOf(activity)), [ON_GHE]);
  assert.deepEqual(Object.keys(identitiesOf(identity).identities), [ON_GHE]);

  const several = install(t, { held: [GHE] });
  const query = { prs: BOTH };
  const answered = identitiesOf(await several.ask("GET /api/prs/identity", { query }));
  assert.deepEqual(Object.keys(answered.identities), [ON_DOTCOM]);
  assert.deepEqual(answered.remote, { status: "error", remaining: null });
  assert.equal(answered.nextAttemptAt, new Date(NOW + 2000).toISOString(), "asked again soon");
  await several.release();
  const later = identitiesOf(await several.ask("GET /api/prs/identity", { query }));
  assert.deepEqual(Object.keys(later.identities).toSorted(), [ON_DOTCOM, ON_GHE].toSorted());
});

void test("the usage report shown waits for the only host, and names the ready of several", async (t) => {
  const hostsIn = (shown: unknown): string[] =>
    [DOTCOM, GHE].filter((host) => JSON.stringify(shown).includes(`"${host}"`));
  const alone = install(t, { hosts: { [GHE]: {} }, held: [GHE] });
  const waiting = alone.ask("GET /api/usage");
  await alone.release();
  assert.deepEqual(hostsIn(await waiting), [GHE]);
  assert.deepEqual(hostsIn(await install(t, { held: [GHE] }).ask("GET /api/usage")), [DOTCOM]);
  assert.deepEqual(hostsIn(await install(t, { held: [DOTCOM, GHE] }).ask("GET /api/usage")), []);
});

void test("identity: a window that went away is no host's failure in the log", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { ask } = install(t, { held: [GHE] });
  await ask("GET /api/prs/identity", { query: { prs: BOTH }, signal: AbortSignal.abort() });
  assert.equal(logged.mock.callCount(), 0);
});

void test("a host whose web origin is not known yet says it once it is ready", async (t) => {
  const described = (host: string): HostDescriptor => ({ ...describing(host), webOrigin: null });
  const { ask } = install(t, { hosts: { [GHE]: {} }, described });
  const text = `https://${GHE}/octo/smoke/pull/1`;
  assert.equal(locatorOf(await ask("POST /api/prs/resolve", { body: { text } })), ON_GHE);
  const several = install(t, { described });
  await assert.rejects(several.ask("POST /api/pr/open", { body: { ref: text } }), BadRequest);
});

const locatorOf = (payload: unknown): unknown =>
  typeof payload === "object" &&
  payload !== null &&
  "ref" in payload &&
  typeof payload.ref === "object" &&
  payload.ref !== null &&
  "locator" in payload.ref
    ? payload.ref.locator
    : payload;

/** Text that says which host its PR is on, and the PR it names. */
const HOSTED: readonly (readonly [text: string, locator: string])[] = [
  [ON_DOTCOM, ON_DOTCOM],
  [ON_GHE, ON_GHE],
  [LOCAL, LOCAL],
  [`https://${DOTCOM}/octo/smoke/pull/1`, ON_DOTCOM],
  [` https://${GHE}/octo/smoke/pull/1/files `, ON_GHE],
];
/** Text that names a PR on no host in particular. */
const HOSTLESS = ["octo/smoke#1", "1", "feature/x"];
const ELSEWHERE = "https://elsewhere.example/octo/smoke/pull/1";

void test("pr/open: a locator and a URL go to their host; other text is refused with several", async (t) => {
  const { ask } = install(t);
  for (const [text, locator] of HOSTED) {
    assert.equal(locatorOf(await ask("POST /api/pr/open", { body: { ref: text } })), locator);
  }
  const issue = `https://${GHE}/octo/smoke/issues/1`;
  assert.equal(locatorOf(await ask("POST /api/pr/open", { body: { ref: issue } })), ON_GHE);
  for (const text of [...HOSTLESS, ELSEWHERE]) {
    await assert.rejects(
      ask("POST /api/pr/open", { body: { ref: text } }),
      badRequest(/^cannot parse PR reference: /),
      text,
    );
  }
  await assert.rejects(
    ask("POST /api/pr/open", { body: { ref: builtLocator("elsewhere.example", SMOKE) } }),
    ChangeRefusedError,
  );
});

void test("prs/resolve: a locator and a URL go to their host; other text is refused with several", async (t) => {
  const { ask } = install(t);
  const resolve = (text: string) => ask("POST /api/prs/resolve", { body: { text } });
  for (const [text, locator] of [...HOSTED, [`#pr=${encodeURIComponent(ON_GHE)}`, ON_GHE]]) {
    assert.equal(locatorOf(await resolve(text)), locator);
  }
  const refusalOf = async (text: string): Promise<unknown> => {
    const answered = await resolve(text);
    assert.ok(typeof answered === "object" && answered !== null && "refusal" in answered, text);
    return answered.refusal;
  };
  for (const text of [...HOSTLESS, "#pr=octo/smoke/1"]) {
    assert.equal(await refusalOf(text), "unresolved", text);
  }
  assert.equal(await refusalOf(ELSEWHERE), "not-on-host");
  assert.equal(await refusalOf("  "), "empty");
});

void test("text without a host is read on the only one", async (t) => {
  const { ask } = install(t, { hosts: { [GHE]: {} } });
  for (const text of ["octo/smoke#1", "1"]) {
    assert.equal(locatorOf(await ask("POST /api/pr/open", { body: { ref: text } })), ON_GHE);
    assert.equal(locatorOf(await ask("POST /api/prs/resolve", { body: { text } })), ON_GHE);
  }
  assert.equal(
    locatorOf(await ask("POST /api/prs/resolve", { body: { text: "feature/x" } })),
    builtLocator(GHE, { ...SMOKE, number: 9 }),
  );
});

/** A host whose `ask` throws. */
const failingAt = (ask: keyof HostAnswers): Partial<HostAnswers> => ({
  [ask]: () => {
    throw new Error("broken");
  },
});

/** What the routes ask of every host in turn: a request that does, and what a host that was notes. */
const ASKED_OF_EVERY_HOST = [
  { ask: "noteOpen", notes: "noteOpen", route: "GET /api/activity", query: { prs: BOTH } },
  { ask: "activity", notes: "activity", route: "GET /api/activity", query: { prs: BOTH } },
  {
    ask: "presence",
    notes: "presence",
    route: "PUT /api/presence",
    body: { window: "w1", seq: 1, prs: [] },
  },
  {
    ask: "whitespaceModeChanged",
    notes: "whitespace",
    route: "PUT /api/whitespace-mode",
    body: { mode: "hidden" },
  },
  { ask: "usageAccounts", notes: undefined, route: "GET /api/usage" },
] as const;

for (const { ask: asked, notes, route, ...given } of ASKED_OF_EVERY_HOST) {
  void test(`${asked}: of several hosts one that fails is logged and left out, the only one fails the request`, async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    t.after(() => loadWhitespaceMode());
    for (const order of [
      [DOTCOM, GHE],
      [GHE, DOTCOM],
    ]) {
      logged.mock.resetCalls();
      const { ask, told } = install(t, {
        hosts: Object.fromEntries(
          order.map((host) => [host, host === DOTCOM ? failingAt(asked) : {}]),
        ),
      });
      loadWhitespaceMode();
      const answered = JSON.stringify(await ask(route, given));
      assert.deepEqual(
        logged.mock.calls.map(({ arguments: [, host] }) => host),
        [DOTCOM],
      );
      if (notes !== undefined) {
        assert.ok(
          told.some(([line]) => line === `${GHE} ${notes}`),
          "the other is asked",
        );
      }
      if (asked === "activity") {
        assert.ok(answered.includes(`head on ${GHE}`) && !answered.includes(ON_DOTCOM), answered);
      }
      if (asked === "usageAccounts") {
        assert.ok(answered.includes(`"${GHE}"`) && !answered.includes(`"${DOTCOM}"`), answered);
      }
    }

    logged.mock.resetCalls();
    const alone = install(t, { hosts: { [DOTCOM]: failingAt(asked) } });
    loadWhitespaceMode();
    await assert.rejects(alone.ask(route, given), /broken/);
    assert.equal(logged.mock.callCount(), 0);
  });
}

void test("a changed whitespace mode is told to every host, an unchanged one to none", async (t) => {
  const { ask, told } = install(t);
  loadWhitespaceMode();
  t.after(() => loadWhitespaceMode());
  await ask("PUT /api/whitespace-mode", { body: { mode: "shown" } });
  assert.deepEqual(told, []);
  await ask("PUT /api/whitespace-mode", { body: { mode: "hidden" } });
  assert.deepEqual(told, [
    [`${DOTCOM} whitespace`, "shown", "hidden"],
    [`${GHE} whitespace`, "shown", "hidden"],
  ]);
});

void test("no usage report is shown when no host of several can name its accounts", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const failing = failingAt("usageAccounts");
  const { ask } = install(t, { hosts: { [DOTCOM]: failing, [GHE]: failing } });
  await assert.rejects(ask("GET /api/usage"), /broken/);
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [, host] }) => host),
    [DOTCOM, GHE],
  );
});

void test("of several hosts the only one ready failing its accounts is logged by name, not the request's failure", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { ask } = install(t, {
    hosts: { [DOTCOM]: failingAt("usageAccounts"), [GHE]: {} },
    held: [GHE],
  });
  for (const [route, body] of [
    ["GET /api/usage", {}],
    ["PUT /api/usage", { optOut: true }],
  ] as const) {
    logged.mock.resetCalls();
    const shown = JSON.stringify(await ask(route, { body }));
    assert.ok(shown.includes('"identities":[]'), shown);
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [DOTCOM],
      route,
    );
  }
});

void test("the usage report shown names what one sent now would, also when an account fails", async (t) => {
  t.mock.method(console, "error", () => {});
  let failing: string | null = null;
  const accountOn = (host: string, logins: readonly string[]): ReportedAccount => ({
    onChange: () => () => {},
    state: () => ({ kind: "signed-out", reason: "none" }),
    host: () => hostProfile(host),
    identities: () => {
      if (failing === host) throw new Error("settings unreadable");
      return logins.map((login) => ({
        userId: login,
        login,
        source: "token",
        confirmed: true,
        addedAt: "2026-12-01T00:00:00.000Z",
        color: "purple",
      }));
    },
    legacyUnrecorded: () => false,
  });
  // More than a report may carry, so both must also leave out the same.
  const many = Array.from({ length: 9 }, (_, at) => `user-${at}`);
  const accounts = [accountOn(DOTCOM, many), accountOn(GHE, ["mona"])];
  const { ask } = install(t, {
    hosts: Object.fromEntries(
      accounts.map((account) => [
        account.host().host,
        { usageAccounts: () => accountIdentities(account) },
      ]),
    ),
  });
  const named: string[] = [];
  for (failing of [null, GHE, DOTCOM]) {
    const shown = await ask("GET /api/usage");
    assert.ok(typeof shown === "object" && shown !== null && "payload" in shown);
    const { payload } = shown;
    assert.ok(typeof payload === "object" && payload !== null && "identities" in payload);
    const sent = accountsIdentities(accounts);
    assert.deepEqual(payload.identities, sent);
    named.push(sent.map(({ host, handle }) => handle ?? host).join(" "));
  }
  assert.deepEqual(named, [
    `user-0 ${GHE} user-1 user-2 user-3 user-4 user-5 user-6`,
    "user-0 user-1 user-2 user-3 user-4 user-5 user-6 user-7",
    GHE,
  ]);
});

void test("the usage report shown holds the accounts of every host", async (t) => {
  const { ask } = install(t);
  const shown = await ask("GET /api/usage");
  assert.ok(typeof shown === "object" && shown !== null && "payload" in shown);
  const { payload } = shown;
  assert.ok(typeof payload === "object" && payload !== null && "identities" in payload);
  assert.deepEqual(payload.identities, [
    { provider: "github", host: DOTCOM, handle: null, company: null },
    { provider: "github", host: GHE, handle: null, company: null },
  ]);
});
