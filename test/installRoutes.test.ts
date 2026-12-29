// The routes the install answers, over two hosts made here: which host each is asked for, what it
// is told, and how their answers become one. Both hosts have an `octo/smoke#1`. With one host,
// `hostlessRoutes.test.ts` and each route's own tests pin the answers over HTTP.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type {
  ListsActivityPayload,
  ListsIdentityPayload,
  PrActivityPayload,
  PrIdentity,
  RemoteSearchState,
} from "@purr/api-types";
import { accountIdentities, accountsIdentities, type ReportedAccount } from "../src/usage.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import type { HostAnswers } from "../src/hostAnswers.ts";
import { createHostSlots, type HostDescriptor, type SlotEngine } from "../src/hostSlots.ts";
import { createInstallRoutes, type InstallDeps } from "../src/installRoutes.ts";
import { providerCapabilities } from "../src/providers/capabilities.ts";
import {
  changeKey,
  ChangeRefusedError,
  createChangeDispatch,
  describePr,
  githubChangeId,
  githubChangeRef,
  wireRef,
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

/** The key of the account every PR of `host` is read as. */
const readerOn = (host: string): [string] => [builtIdentityKey(host, "U_octocat")];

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
    };
  },
  readAs: (asked) => {
    const [identityKey] = readerOn(host);
    return () => ({
      as: Object.fromEntries(asked.map(({ locator }) => [locator, identityKey])),
      moved: new Set(),
      stamps: asked.length === 0 ? [] : [{ host, identityKey, revision: `${host} now` }],
    });
  },
  search: async (query, scope) => {
    told.push([`${host} search`, query, scope]);
    return () => ({ prs: [], remote: OK, stamps: [] });
  },
  recents: async () => () => ({ cwd: [], saved: [], stamps: [] }),
  presence: (window, hints) => told.push([`${host} presence`, window, hints]),
  whitespaceModeChanged: (before, after) => told.push([`${host} whitespace`, before, after]),
  browse: async (request, { after, tagged }) => {
    told.push([`${host} browse`, request.scope, request.identities, after, tagged]);
    return () => ({ rows: [], sources: [], stamps: [], total: 0, remote: OK });
  },
  accountCount: () => 1,
  canAct: () => false,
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

/** The one local change there is. */
const LOCAL_CHANGES: InstallDeps["localChanges"] = {
  describe: () => ({
    needsAccount: false,
    capabilities: LOCAL_TEST_COLUMN,
    providerName: TEST_PROVIDER,
  }),
  activity: async () => withHead("local head"),
  identity: async () => titled("local"),
};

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
    localChanges: LOCAL_CHANGES,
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

/** `SMOKE` on `host` as an answer names it. */
const wiredOn = (host: string) => {
  const id = githubChangeId(host, SMOKE);
  return wireRef(id, describePr(describing(host).capabilities, { several: true }));
};

const badRequest = (message: RegExp) => (error: unknown) =>
  error instanceof BadRequest && message.test(error.message);

/** A tab batch's activity, as the route answers it. */
const activityOf = (payload: unknown): ListsActivityPayload => {
  assert.ok(typeof payload === "object" && payload !== null && "activity" in payload);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own answer
  return payload as ListsActivityPayload;
};

/** A tab batch's titles, as the route answers them. */
const titlesOf = (payload: unknown): ListsIdentityPayload => {
  assert.ok(typeof payload === "object" && payload !== null && "identities" in payload);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own answer
  return payload as ListsIdentityPayload;
};

/** The locators an answer has something of. */
const listedIn = (entries: readonly { locator: string }[]): string[] =>
  entries.map(({ locator }) => locator);

void test("activity: each host is told and asked of its own PRs, and a local change of neither", async (t) => {
  const { ask, told } = install(t);
  const { activity } = activityOf(
    await ask("GET /api/lists/activity", {
      query: { prs: [ON_GHE, LOCAL, ON_DOTCOM].join(","), active: ON_GHE },
    }),
  );
  assert.deepEqual(told, [
    [`${DOTCOM} noteOpen`, [SMOKE]],
    [`${GHE} noteOpen`, [SMOKE]],
    [`${DOTCOM} activity`, [ON_DOTCOM], null],
    [`${GHE} activity`, [ON_GHE], SMOKE],
  ]);
  // In the order asked.
  assert.deepEqual(
    activity.map(({ locator, host, activity: entry }) => [
      locator,
      host,
      entry.headOid,
      entry.ref?.locator,
      entry.ref?.capabilities?.merge,
    ]),
    [
      [ON_GHE, GHE, `head on ${GHE}`, ON_GHE, false],
      [LOCAL, undefined, "local head", undefined, undefined],
      [ON_DOTCOM, DOTCOM, `head on ${DOTCOM}`, ON_DOTCOM, true],
    ],
  );
});

void test("activity: a host the request names nothing of is told of an empty strip", async (t) => {
  for (const { query, active } of [
    { query: { prs: LOCAL }, active: undefined },
    { query: { prs: LOCAL, active: LOCAL }, active: null },
    { query: { prs: LOCAL, active: "" }, active: null },
  ]) {
    const { ask, told } = install(t);
    await ask("GET /api/lists/activity", { query });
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
    ask("GET /api/lists/activity", { query: { prs: ON_GHE, active: "nonsense" } }),
    badRequest(/invalid active PR locator/),
  );
  assert.deepEqual(told, [
    [`${DOTCOM} noteOpen`, []],
    [`${GHE} noteOpen`, [SMOKE]],
  ]);
});

void test("identity: the same owner, repo and number on two hosts are two answers", async (t) => {
  const { ask, told } = install(t);
  const { identities } = titlesOf(
    await ask("POST /api/lists/identity", {
      body: { prs: [ON_GHE, LOCAL, ON_DOTCOM], refs: [] },
    }),
  );
  assert.deepEqual(told, [
    [`${DOTCOM} identity`, [ON_DOTCOM]],
    [`${GHE} identity`, [ON_GHE]],
  ]);
  const titles = identities.map(({ locator, host, identity: { title, ref } }) => [
    locator,
    [host, title, ref?.locator, ref?.capabilities?.merge],
  ]);
  assert.deepEqual(Object.fromEntries(titles), {
    [ON_GHE]: [GHE, `on ${GHE}`, ON_GHE, false],
    [LOCAL]: [undefined, "local", undefined, undefined],
    [ON_DOTCOM]: [DOTCOM, `on ${DOTCOM}`, ON_DOTCOM, true],
  });
});

/** A host whose identity batch is empty, with `remote` for its state. */
const saying = (remote: RemoteSearchState): Partial<HostAnswers> => ({
  identity: async () => ({ identities: {}, remote }),
});

void test("identity: each host's state is its own, none standing for the other's", async (t) => {
  const offline: RemoteSearchState = { status: "offline", remaining: 7 };
  const limited: RemoteSearchState = {
    status: "rate-limited",
    remaining: 0,
    nextAttemptAt: "2026-12-27T10:00:00.000Z",
  };
  for (const [dotcom, ghe] of [
    [offline, limited],
    [OK, limited],
    [limited, OK],
  ] as const) {
    const { ask } = install(t, { hosts: { [DOTCOM]: saying(dotcom), [GHE]: saying(ghe) } });
    for (const prs of [
      [ON_DOTCOM, ON_GHE],
      [ON_GHE, ON_DOTCOM],
    ]) {
      const { hosts } = titlesOf(
        await ask("POST /api/lists/identity", { body: { prs, refs: [] } }),
      );
      assert.deepEqual(hosts, [
        { host: DOTCOM, status: "ok", remote: dotcom },
        { host: GHE, status: "ok", remote: ghe },
      ]);
    }
  }
});

void test("identity: a host that fails is its own failure, and the only host's is the request's", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const broken: Partial<HostAnswers> = {
    identity: async () => {
      throw new Error("broken");
    },
  };
  // What it threw may name anything: only that it failed is said, and that it is asked soon again.
  const failed = (host: string) => ({
    host,
    status: "failed",
    retryAfterMs: 30_000,
    remote: { status: "error", message: "answered no tab titles" },
  });
  const body = { prs: [ON_DOTCOM, ON_GHE], refs: [] };
  const one = install(t, { hosts: { [DOTCOM]: broken, [GHE]: {} } });
  const answered = titlesOf(await one.ask("POST /api/lists/identity", { body }));
  assert.deepEqual(listedIn(answered.identities), [ON_GHE]);
  assert.deepEqual(answered.hosts, [failed(DOTCOM), { host: GHE, status: "ok", remote: OK }]);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0]?.arguments[1], DOTCOM);

  const both = install(t, { hosts: { [DOTCOM]: broken, [GHE]: broken } });
  assert.deepEqual(titlesOf(await both.ask("POST /api/lists/identity", { body })), {
    identities: [],
    refs: [],
    hosts: [failed(DOTCOM), failed(GHE)],
    stamps: [],
  });

  const alone = install(t, { hosts: { [DOTCOM]: broken } });
  await assert.rejects(alone.ask("POST /api/lists/identity", { body }), /broken/);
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
  for (const [bad, good, onGood] of [
    [DOTCOM, GHE, ON_GHE],
    [GHE, DOTCOM, ON_DOTCOM],
  ] as const) {
    logged.mock.resetCalls();
    const { ask } = install(t, { described: brokenAt(bad) });
    const observed = activityOf(await ask("GET /api/lists/activity", { query: { prs: BOTH } }));
    assert.deepEqual(listedIn(observed.activity), [onGood]);
    assert.equal(observed.activity[0]?.activity.headOid, `head on ${good}`);
    const answered = titlesOf(
      await ask("POST /api/lists/identity", { body: { prs: [ON_DOTCOM, ON_GHE], refs: [] } }),
    );
    assert.deepEqual(listedIn(answered.identities), [onGood]);
    for (const { hosts } of [observed, answered]) {
      const states = hosts.map(({ host, status, retryAfterMs }) => [host, status, retryAfterMs]);
      assert.deepEqual(Object.fromEntries(states.map(([host, ...state]) => [host, state])), {
        [bad]: ["failed", 30_000],
        [good]: ["ok", undefined],
      });
    }
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [bad, bad],
    );
  }
  // The only host's failure is the request's.
  const alone = install(t, { hosts: { [DOTCOM]: {} }, described: brokenAt(DOTCOM) });
  for (const route of ["GET /api/lists/activity", "POST /api/lists/identity"]) {
    const asked = { query: { prs: ON_DOTCOM }, body: { prs: [ON_DOTCOM], refs: [] } };
    await assert.rejects(alone.ask(route, asked), /broken/, route);
  }
});

void test("identity: a text from a pull request is looked up on its server, and on none purr has not", async (t) => {
  const { ask, told } = install(t);
  const { refs } = titlesOf(
    await ask("POST /api/lists/identity", {
      body: {
        prs: [ON_DOTCOM],
        refs: [
          { host: GHE, texts: ["octo/smoke#2"] },
          { host: "elsewhere.example", texts: ["octo/smoke#3"] },
        ],
      },
    }),
  );
  assert.deepEqual(told, [
    [`${DOTCOM} identity`, [ON_DOTCOM]],
    [`${GHE} identity`, ["octo/smoke#2"]],
  ]);
  assert.deepEqual(refs, [{ host: GHE, text: "octo/smoke#2", as: readerOn(GHE) }]);
});

void test("tab titles and activity say whom they were read as, taken before they are read", async (t) => {
  let reads = 0;
  const revision = (): string => `after ${reads} reads`;
  const moving: Partial<HostAnswers> = {
    readAs: (asked) => {
      const readers = {
        as: Object.fromEntries(asked.map(({ locator }) => [locator, readerOn(GHE)[0]])),
        moved: new Set<string>(),
        stamps: asked
          .map(() => ({ host: GHE, identityKey: readerOn(GHE)[0], revision: revision() }))
          .slice(0, 1),
      };
      return () => readers;
    },
    identity: async (asked) => {
      reads += 1;
      return {
        identities: Object.fromEntries(asked.map(({ locator }) => [locator, titled("read")])),
        remote: OK,
      };
    },
  };
  const { ask } = install(t, { hosts: { [DOTCOM]: {}, [GHE]: moving } });
  const body = { prs: [ON_GHE, LOCAL], refs: [{ host: GHE, texts: ["octo/smoke#2"] }] };
  const REF = { host: GHE, as: readerOn(GHE) };
  assert.deepEqual(await ask("POST /api/lists/identity", { body }), {
    identities: [
      { ...REF, locator: ON_GHE, identity: { ...titled("read"), ref: wiredOn(GHE) } },
      { locator: LOCAL, identity: titled("local") },
    ],
    refs: [{ ...REF, text: "octo/smoke#2" }],
    hosts: [{ host: GHE, status: "ok", remote: OK }],
    stamps: [{ host: GHE, identityKey: readerOn(GHE)[0], revision: "after 0 reads" }],
  });
  assert.deepEqual(
    await ask("GET /api/lists/activity", { query: { prs: [ON_DOTCOM, LOCAL].join(",") } }),
    {
      activity: [
        {
          locator: ON_DOTCOM,
          host: DOTCOM,
          as: readerOn(DOTCOM),
          activity: { ...withHead(`head on ${DOTCOM}`), ref: wiredOn(DOTCOM) },
        },
        { locator: LOCAL, activity: withHead("local head") },
      ],
      hosts: [{ host: DOTCOM, status: "ok" }],
      stamps: [{ host: DOTCOM, identityKey: readerOn(DOTCOM)[0], revision: `${DOTCOM} now` }],
    },
  );
});

void test("activity: a tab whose account changed while a local provider was asked is left out", async (t) => {
  let moved = false;
  const other = `${ON_DOTCOM.slice(0, -1)}2`;
  const readAs: HostAnswers["readAs"] = () => () => ({
    as: { [ON_DOTCOM]: "octocat", ...(moved ? {} : { [other]: "hubot" }) },
    moved: new Set(moved ? [other] : []),
    stamps: [{ host: DOTCOM, identityKey: "octocat", revision: "now" }],
  });
  const { ask } = install(t, {
    hosts: { [DOTCOM]: { readAs } },
    deps: {
      localChanges: {
        ...LOCAL_CHANGES,
        activity: async () => {
          moved = true;
          return withHead("local head");
        },
      },
    },
  });
  const { activity, hosts, stamps } = activityOf(
    await ask("GET /api/lists/activity", { query: { prs: [ON_DOTCOM, other, LOCAL].join(",") } }),
  );
  assert.deepEqual(listedIn(activity), [ON_DOTCOM, LOCAL]);
  assert.deepEqual(hosts, [{ host: DOTCOM, status: "loading", retryAfterMs: 1000 }]);
  assert.deepEqual(
    stamps.map(({ identityKey }) => identityKey),
    ["octocat"],
  );
});

void test("tab titles of local changes alone are read of no host", async (t) => {
  const { ask, told } = install(t, { hosts: { [GHE]: {} }, held: [GHE] });
  assert.deepEqual(await ask("POST /api/lists/identity", { body: { prs: [LOCAL], refs: [] } }), {
    identities: [{ locator: LOCAL, identity: titled("local") }],
    refs: [],
    hosts: [],
    stamps: [],
  });
  assert.deepEqual(told, []);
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
  const waiting = ["GET /api/lists/activity", "POST /api/lists/identity"].map((route) =>
    alone.ask(route, { query: { prs: ON_GHE }, body: { prs: [ON_GHE], refs: [] } }),
  );
  // What asks nothing of the host is answered all the same.
  await alone.ask("GET /api/lists/activity", { query: { prs: LOCAL } });
  await alone.ask("POST /api/lists/identity", { body: { prs: [LOCAL], refs: [] } });
  assert.deepEqual(alone.told, []);
  await alone.release();
  const [activity, identity] = await Promise.all(waiting);
  assert.deepEqual(listedIn(activityOf(activity).activity), [ON_GHE]);
  assert.deepEqual(listedIn(titlesOf(identity).identities), [ON_GHE]);

  const several = install(t, { held: [GHE] });
  const body = { prs: [ON_DOTCOM, ON_GHE], refs: [] };
  const answered = titlesOf(await several.ask("POST /api/lists/identity", { body }));
  assert.deepEqual(listedIn(answered.identities), [ON_DOTCOM]);
  assert.deepEqual(answered.hosts, [
    { host: DOTCOM, status: "ok", remote: OK },
    { host: GHE, status: "loading", retryAfterMs: 2000 },
  ]);
  await several.release();
  const later = titlesOf(await several.ask("POST /api/lists/identity", { body }));
  assert.deepEqual(listedIn(later.identities), [ON_DOTCOM, ON_GHE]);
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
  const { ask } = install(t, {
    hosts: { [DOTCOM]: {}, [GHE]: { identity: () => Promise.reject(new Error("given up")) } },
  });
  const asked = ask("POST /api/lists/identity", {
    body: { prs: [ON_DOTCOM, ON_GHE], refs: [] },
    signal: AbortSignal.abort(),
  });
  await assert.rejects(asked, /given up/);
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
  { ask: "noteOpen", notes: "noteOpen", route: "GET /api/lists/activity", query: { prs: BOTH } },
  { ask: "activity", notes: "activity", route: "GET /api/lists/activity", query: { prs: BOTH } },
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
