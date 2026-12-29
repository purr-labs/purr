// A server of two hosts: a request reaches the engine of the host it names and no other, whatever
// the engines' order, and one that names none is refused rather than given to one of them. Both
// hosts have an `octo/smoke#1`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  CLIENT_OUTDATED,
  prApiPath,
  PROVIDER_UNREACHABLE_CODE,
  type PrActivityPayload,
} from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { createDeepener } from "../src/deepen.ts";
import type { EngineOptions } from "../src/engine.ts";
import { slotOf } from "../src/hostSource.ts";
import { createIdentityContexts } from "../src/identityContexts.ts";
import { GitHubApiError, GitHubNetworkError } from "../src/githubErrors.ts";
import {
  identitiesOf,
  pollerOf,
  serverControllersOf,
  sessionIdentitiesOf,
  sessionsOf,
  slotsOf,
  startServer,
  startServerWith,
  type PurrServer,
  type TopLayerOptions,
} from "../src/server.ts";
import { formatLaunchLine } from "../src/cliLines.ts";
import { EventBroker, getActiveBrokers } from "../src/events.ts";
import { servedHosts } from "../src/hostAnswers.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./helpers/fakeGitHub.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { LOCAL_TEST_COLUMN } from "./helpers/localProvider.ts";
import { allReady } from "./helpers/twoEngines.ts";
import { tmpDir } from "./helpers/tmp.ts";

const DOTCOM = "github.com";
const GHE = "ghe.example.com";
type Host = typeof DOTCOM | typeof GHE;
const ORDERS: readonly (readonly [Host, Host])[] = [
  [DOTCOM, GHE],
  [GHE, DOTCOM],
];
const SMOKE = { owner: "octo", repo: "smoke", number: 1 };
const smokeOn = (host: string): string => builtLocator(host, SMOKE);
const ACCOUNT = "x-purr-account";

interface Setup {
  order?: readonly [Host, ...Host[]];
  top?: TopLayerOptions;
  engine?: Partial<EngineOptions>;
  github?: FakeGitHubOptions;
}

/** The options of an engine for `host`, whose sessions can't be built: `opened` notes each asked. */
const engineOn = (
  t: TestContext,
  host: string,
  opened: string[],
  { engine, github }: Pick<Setup, "engine" | "github"> = {},
): { gh: FakeGitHub; options: EngineOptions } => {
  const gh = fakeGitHub(t, { host, defaultDeny: true, ...github });
  const options: EngineOptions = {
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    identities: gh.identities,
    reachRefresh: false,
    openFn: () => {
      opened.push(host);
      throw new Error(`opened on ${host}`);
    },
    ...engine,
  };
  return { gh, options };
};

const ownDirectories = (t: TestContext): void => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-engine-choice-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-engine-choice-cache-"),
    PURR_POLL_INTERVAL_MS: "600000",
  });
};

/** Starts a server and waits for its launch, whose failure is the start's. */
const launching = async (options: Parameters<typeof startServerWith>[0]): Promise<void> => {
  const { opened } = await startServerWith(options);
  await opened;
};

const closing = (t: TestContext, server: PurrServer): (() => Promise<void>) => {
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closed ??= new Promise((resolve) => server.close(() => resolve())));
  t.after(close);
  return close;
};

/** A server of the hosts of `order`, one engine each. */
const startOn = async (t: TestContext, { order = ORDERS[0]!, top, ...each }: Setup = {}) => {
  ownDirectories(t);
  const opened: string[] = [];
  const made = order.map((host) => ({ host, ...engineOn(t, host, opened, each) }));
  const { server, opened: launched } = await startServerWith({
    port: 0,
    ...top,
    servers: made.map(({ options }) => slotOf(options)),
  });
  const close = closing(t, server);
  const outcome = await launched;
  await allReady(server);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const ghOf = (host: Host): FakeGitHub => {
    const found = made.find((one) => one.host === host);
    assert.ok(found, host);
    return found.gh;
  };
  /** Every request any host was sent. */
  const asked = () => made.flatMap(({ gh }) => gh.requests());
  const base = `http://127.0.0.1:${address.port}`;
  return { server, close, base, opened, outcome, ghOf, asked };
};

const bodyOf = async (res: Response): Promise<Record<string, unknown>> => {
  const body: unknown = await res.json();
  assert.ok(typeof body === "object" && body !== null);
  return { ...body };
};

void test("a change goes to the engine its locator names, whatever the order of engines", async (t) => {
  for (const order of ORDERS) {
    const { base, opened, ghOf } = await startOn(t, { order });
    for (const host of order) {
      opened.length = 0;
      const res = await fetch(`${base}${prApiPath({ locator: smokeOn(host) })}/session`);
      assert.deepEqual(opened, [host]);
      assert.equal((await bodyOf(res)).error, `opened on ${host}`);
      assert.equal(res.headers.get(ACCOUNT), ghOf(host).account.revision());
    }
  }
});

void test("a change's refusal, too, is stamped as its own host's account", async (t) => {
  for (const order of ORDERS) {
    const { base, opened, ghOf } = await startOn(t, { order });
    for (const host of order) {
      // An outdated page's write is refused before any engine is handed it.
      const res = await fetchWithoutClient(
        `${base}${prApiPath({ locator: smokeOn(host) })}/refresh`,
        { method: "POST" },
      );
      assert.equal(res.status, 409);
      assert.equal((await bodyOf(res)).code, CLIENT_OUTDATED);
      assert.equal(res.headers.get(ACCOUNT), ghOf(host).account.revision());
    }
    assert.deepEqual(opened, []);
  }
});

void test("a locator for a host without an engine is refused as unserved-host, and nothing is asked", async (t) => {
  const elsewhere = `${prApiPath({ locator: smokeOn("elsewhere.example") })}/session`;
  const both = await startOn(t);
  const refused = await fetch(`${both.base}${elsewhere}`);
  assert.equal(refused.status, 404);
  assert.deepEqual(await bodyOf(refused), {
    error: `this purr serves ${DOTCOM} and ${GHE}, not elsewhere.example`,
    code: "unserved-host",
  });
  assert.equal(refused.headers.get(ACCOUNT), null, "it is no host's answer");
  assert.deepEqual([both.opened, both.asked()], [[], []]);

  const alone = await startOn(t, { order: [GHE] });
  const res = await fetch(`${alone.base}${elsewhere}`);
  assert.equal(res.status, 404);
  assert.deepEqual(await bodyOf(res), {
    error: `this purr serves ${GHE}, not elsewhere.example`,
    code: "unserved-host",
  });
  assert.equal(res.headers.get(ACCOUNT), alone.ghOf(GHE).account.revision());
  assert.deepEqual([alone.opened, alone.asked()], [[], []]);
});

/** Requests one host answers and that name none, of each kind: by route and by a path's pattern. */
const OF_ONE_HOST: readonly (readonly [method: string, path: string, body?: unknown])[] = [
  ["GET", "/api/boot"],
  ["GET", "/api/auth"],
  ["GET", "/api/connectivity"],
  ["GET", "/api/prs/recent"],
  ["GET", "/api/prs/browse"],
  ["POST", "/api/auth/token", { token: "ghp_of_no_host" }],
  ["POST", "/api/auth/sign-out"],
  ["GET", "/api/user/octocat"],
  ["GET", "/api/storage/clone/octo/smoke"],
  ["POST", "/api/storage/clone/octo/smoke/deepen"],
  ["GET", "/api/repos/octo/smoke/clone"],
  ["POST", "/api/repos/octo/smoke/clone/deepen"],
  ["GET", "/api/repos/octo/smoke/file"],
];

void test("a hostRoutes request with several engines is refused, not sent to one of them", async (t) => {
  const { base, asked, ghOf } = await startOn(t);
  const signedIn = [DOTCOM, GHE] as const;
  const before = signedIn.map((host) => ghOf(host).account.revision());
  const repoReads = signedIn.map(
    (host) => t.mock.method(ghOf(host).github, "currentRepoOrNull").mock,
  );
  for (const [method, path, body] of OF_ONE_HOST) {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(res.status, 501, `${method} ${path}`);
    assert.equal((await bodyOf(res)).code, "several-hosts", path);
    assert.equal(res.headers.get(ACCOUNT), null, path);
  }
  assert.deepEqual(asked(), []);
  assert.deepEqual(
    repoReads.map((read) => read.callCount()),
    [0, 0],
  );
  assert.deepEqual(
    signedIn.map((host) => ghOf(host).account.revision()),
    before,
    "no account was signed out or changed",
  );

  // What is refused whoever would serve it still is, first, and a method no pattern has is a miss.
  const foreign = await fetch(`${base}/api/auth/sign-out`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(foreign.status, 403);
  assert.equal((await fetch(`${base}/api/user/octocat`, { method: "POST" })).status, 404);
  assert.equal(
    (await fetch(`${base}/api/storage/clone/octo/smoke`, { method: "POST" })).status,
    404,
  );
  assert.equal((await fetch(`${base}/api/nowhere`)).status, 404);
});

void test("a clone's path is judged alike by one engine and for several", async (t) => {
  const alone = await startOn(t, { order: [DOTCOM] });
  const both = await startOn(t);
  const refused: readonly (readonly [method: string, path: string, alone: number])[] = [
    // A name no repository has is refused as that first, also where the method has no route.
    ["GET", "/api/storage/clone/-a/b/deepen", 400],
    ["POST", "/api/storage/clone/-a/b", 400],
    ["PUT", "/api/storage/clone/-a/b", 404],
    ["GET", "/api/storage/clone/octo/smoke/deepen", 404],
    ["POST", "/api/storage/clone/octo/smoke", 404],
  ];
  // By its older path and by the one of its repository.
  const paths = refused.flatMap(([method, path, status]) => [
    [method, path, status] as const,
    [
      method,
      path.replace(/^\/api\/storage\/clone\/(-a\/b|octo\/smoke)/, "/api/repos/$1/clone"),
      status,
    ] as const,
  ]);
  for (const [method, path, status] of paths) {
    assert.equal((await fetch(`${alone.base}${path}`, { method })).status, status, path);
    const several = status === 404 ? 404 : 501;
    assert.equal((await fetch(`${both.base}${path}`, { method })).status, several, path);
  }
});

void test("an answer of the install's own names no account when several hosts are served", async (t) => {
  const { base, ghOf } = await startOn(t);
  const both = encodeURIComponent(`${smokeOn(DOTCOM)},${smokeOn(GHE)}`);
  const activity = await fetch(`${base}/api/activity?prs=${both}`);
  assert.equal(activity.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const observed = (await activity.json()) as Record<string, PrActivityPayload>;
  assert.deepEqual(Object.keys(observed), [smokeOn(DOTCOM), smokeOn(GHE)]);
  const answers = [
    activity,
    await fetch(`${base}/api/ui-state`),
    await fetch(`${base}/api/activity?prs=${encodeURIComponent(smokeOn(GHE))}`),
    // Refused before its route: a failure is answered as no account's either.
    await fetch(`${base}/api/pr/open`, { method: "POST", body: "{" }),
  ];
  assert.deepEqual(
    answers.map((res) => [res.status, res.headers.get(ACCOUNT)]),
    [
      [200, null],
      [200, null],
      [200, null],
      [400, null],
    ],
  );

  const alone = await startOn(t, { order: [GHE] });
  assert.equal(
    (await fetch(`${alone.base}/api/ui-state`)).headers.get(ACCOUNT),
    alone.ghOf(GHE).account.revision(),
  );
  assert.notEqual(alone.ghOf(GHE).account.revision(), ghOf(GHE).account.revision());
});

/** The parts of a server whose `GET /api/storage`, a route of the install's own, fails. */
const failingStorage = (t: TestContext, error: Error): TopLayerOptions => {
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  t.mock.method(storage, "payload", () => Promise.reject(error));
  return { storage };
};

void test("a failure that names no host is worded as no account's of several", async (t) => {
  const sso = "https://github.com/orgs/acme/sso?authorization_request=one";
  const refused = new GitHubApiError("Resource protected by organization SAML enforcement", {
    status: 403,
    headers: new Headers({ "x-github-sso": `required; url=${sso}` }),
    body: null,
  });
  const both = await startOn(t, { top: failingStorage(t, refused) });
  const told = await (await fetch(`${both.base}/api/storage`)).text();
  assert.ok(!told.includes(sso), told);

  const alone = await startOn(t, { order: [DOTCOM], top: failingStorage(t, refused) });
  assert.ok((await (await fetch(`${alone.base}/api/storage`)).text()).includes(sso));
});

void test("a network failure that names no host takes none of several offline", async (t) => {
  const failing = () => failingStorage(t, new GitHubNetworkError("no route"));
  const { base, ghOf } = await startOn(t, { top: failing() });
  const res = await fetch(`${base}/api/storage`);
  assert.equal(res.status, 503);
  const body = await bodyOf(res);
  assert.equal(body.code, PROVIDER_UNREACHABLE_CODE);
  assert.equal(body.offline, undefined);
  assert.ok(ghOf(DOTCOM).connectivity.isOnline() && ghOf(GHE).connectivity.isOnline());

  const alone = await startOn(t, { order: [DOTCOM], top: failing() });
  assert.equal((await bodyOf(await fetch(`${alone.base}/api/storage`))).offline, true);
});

/** An account whose check is never answered: what waits for an engine never ends. */
const neverChecked: FakeGitHubOptions = {
  fingerprintKnown: false,
  fetchViewer: () => new Promise(() => {}),
};

void test("two engines on one host are refused at startup", async (t) => {
  ownDirectories(t);
  const servers = [DOTCOM, GHE, "www.github.com"].map((host) =>
    slotOf(engineOn(t, host, [], { github: neverChecked }).options),
  );
  // At once: no engine was made, or it would wait for its account.
  await assert.rejects(startServerWith({ port: 0, servers }), /github\.com.*twice/);
  await assert.rejects(startServerWith({ port: 0, servers: [] }), /no host/);
});

void test("two spellings of one server are refused at startup, in either order", async (t) => {
  ownDirectories(t);
  const start = (hosts: readonly string[]) =>
    startServerWith({
      port: 0,
      servers: hosts.map((host) => slotOf(engineOn(t, host, [], { github: neverChecked }).options)),
    });
  for (const names of [
    [GHE, `${GHE}:443`],
    [DOTCOM, `${DOTCOM}:443`],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await assert.rejects(start(names), /twice/, names.join());
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await assert.rejects(start(names.toReversed()), /twice/, names.toReversed().join());
  }
  assert.deepEqual([...servedHosts([GHE, `${GHE}:8443`])], [GHE, `${GHE}:8443`]);
});

void test("two engines with one downloader between them are refused at startup", async (t) => {
  ownDirectories(t);
  const one = engineOn(t, DOTCOM, [], { github: neverChecked });
  const deepen = createDeepener({ github: one.gh.github, scope: createDisposerScope() });
  const servers = [one.options, engineOn(t, GHE, [], { github: neverChecked }).options].map(
    (options) => slotOf({ ...options, deepen }),
  );
  await assert.rejects(startServerWith({ port: 0, servers }), /downloads/);
});

void test("an engine is refused a client that reads as another account than its own", async (t) => {
  ownDirectories(t);
  const [one, other] = [engineOn(t, DOTCOM, []), engineOn(t, GHE, [])];
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const addUser = t.mock.method(storage, "addUser").mock;
  const { identities: _, ...plain } = one.options;
  const crossed: [string, EngineOptions][] = [
    ["its account", { ...plain, github: other.gh.github }],
    [
      "its default identity's",
      {
        ...one.options,
        identities: createIdentityContexts({
          default: {
            account: one.gh.account,
            github: other.gh.github,
            scope: createDisposerScope(),
          },
        }),
      },
    ],
  ];
  for (const [what, options] of crossed) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await assert.rejects(
      launching({ port: 0, storage, servers: [slotOf(options)] }),
      /client must read as its own account/,
      what,
    );
  }
  assert.deepEqual(
    addUser.calls.map(({ arguments: [user] }) => user.host),
    crossed.map(() => "AI"),
    "refused before it takes part in anything: only what the server has once does",
  );
  assert.deepEqual([...one.gh.requests(), ...other.gh.requests()], []);
});

/** A janitor of the test's own, with who protects clones from it now. */
const countedStorage = (t: TestContext) => {
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const users: string[] = [];
  const addUser = storage.addUser.bind(storage);
  t.mock.method(storage, "addUser", (...[user]: Parameters<typeof addUser>) => {
    const remove = addUser(user);
    users.push(user.host);
    return () => {
      users.splice(users.indexOf(user.host), 1);
      remove();
    };
  });
  return { storage, users: () => users };
};

/** The URL of `path` on the smoke PR of `host`, at a server. */
const smokeUrl = (server: PurrServer, host: string, path: string): string => {
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}${prApiPath({ locator: smokeOn(host) })}/${path}`;
};

void test("where one engine cannot be made, its host is 503 host-failed and the other is served", async (t) => {
  ownDirectories(t);
  const logged = t.mock.method(console, "error", () => {});
  const opened: string[] = [];
  const [good, bad] = [engineOn(t, DOTCOM, opened), engineOn(t, GHE, opened)];
  const crossed = { ...bad.options, identities: good.gh.identities };
  const why = "identity contexts must be built over the server's account";
  for (const options of [
    [good.options, crossed],
    [crossed, good.options],
  ]) {
    logged.mock.resetCalls();
    opened.length = 0;
    const { storage, users } = countedStorage(t);
    const servers = options.map(slotOf);
    const { server } = await startServerWith({ port: 0, storage, servers });
    const close = closing(t, server);
    const failed = await fetch(smokeUrl(server, GHE, "session"));
    assert.equal(failed.status, 503);
    assert.deepEqual(await bodyOf(failed), {
      error: `${GHE} could not be started: ${why}`,
      code: "host-failed",
      host: GHE,
    });
    assert.equal(failed.headers.get(ACCOUNT), null, "no account answered");
    await fetch(smokeUrl(server, DOTCOM, "session"));
    assert.deepEqual(opened, [DOTCOM]);
    assert.deepEqual(users(), ["AI", DOTCOM], "what failed protects no clone");
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [GHE],
    );
    await close();
    assert.deepEqual(users(), []);
  }
});

void test("where the only engine cannot be made, the start fails with that error itself", async (t) => {
  ownDirectories(t);
  // What `purr` prints is read off the error: its class, and a git failure's `stderr`.
  const why = new Error("no engine for this host");
  const source = slotOf(engineOn(t, DOTCOM, []).options);
  const failing = { ...source, make: () => Promise.reject(why) };
  await assert.rejects(launching({ port: 0, servers: [failing] }), (error) => error === why);
});

void test("a start that fails ends the event broker it made, and nothing it was given", async (t) => {
  ownDirectories(t);
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => taken.close());
  const address = taken.address();
  assert.ok(address !== null && typeof address === "object");
  const { port } = address;
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const { gh, options } = engineOn(t, DOTCOM, []);
  const deepen = createDeepener({ github: gh.github, scope: createDisposerScope() });
  const given = [
    t.mock.method(gh.scope, "dispose"),
    t.mock.method(deepen, "stopAll"),
    t.mock.method(storage, "dispose"),
  ];
  const brokers = getActiveBrokers().size;
  const broker = new EventBroker();
  t.after(() => broker.close());
  const start = (top: Partial<TopLayerOptions>, engine: Partial<EngineOptions> = {}) =>
    launching({
      storage,
      ...top,
      servers: [slotOf({ ...options, deepen, ...engine })],
    });

  const other = engineOn(t, DOTCOM, []).options.identities;
  await assert.rejects(start({}, { identities: other }), /identity contexts must be built/);
  assert.equal(getActiveBrokers().size, brokers + 1, "before the engines are made");
  // What a provider keeps for its server is in the server's own scope.
  const ended = t.mock.fn();
  const providers: TopLayerOptions["providers"] = new Map([
    [
      "local",
      {
        capabilities: LOCAL_TEST_COLUMN,
        lookup: async () => null,
        dependencyInsight: (scope) => {
          scope.add(ended);
          return { insight: () => assert.fail("asked"), screen: () => assert.fail("asked") };
        },
      },
    ],
  ]);
  await assert.rejects(start({ port, providers }), /EADDRINUSE|in use/);
  assert.equal(getActiveBrokers().size, brokers + 1, "after they are");
  assert.equal(ended.mock.callCount(), 1);
  await assert.rejects(start({ port, eventBroker: broker }), /EADDRINUSE|in use/);
  assert.ok(getActiveBrokers().has(broker), "one it was given goes on");
  assert.deepEqual(
    given.map(({ mock }) => mock.callCount()),
    [0, 0, 0],
  );
});

void test("closing ends every engine that was made, beside those that could not be", async (t) => {
  ownDirectories(t);
  const logged = t.mock.method(console, "error", () => {});
  const { storage, users } = countedStorage(t);
  const [stuck, good] = [engineOn(t, DOTCOM, []), engineOn(t, GHE, [])];
  const deepen = createDeepener({ github: stuck.gh.github, scope: createDisposerScope() });
  t.mock.method(deepen, "stopAll", () => {
    throw new Error("still in use");
  });
  const disposed = t.mock.method(good.gh.scope, "dispose").mock;
  const bad = ["one.example", "two.example"].map((host) => ({
    ...engineOn(t, host, []).options,
    identities: good.gh.identities,
  }));
  const servers = [{ ...stuck.options, deepen }, ...bad, good.options].map(slotOf);
  const { server } = await startServerWith({ port: 0, storage, servers });
  const close = closing(t, server);
  const slots = slotsOf(server);
  assert.ok(slots);
  await Promise.allSettled(slots.names().map((host) => slots.whenReady(host)));
  assert.deepEqual(
    slots.names().map((host) => slots.phaseOf(host).phase),
    ["ready", "failed", "failed", "ready"],
  );
  await close();
  assert.deepEqual(users(), [], "none protects a clone any more");
  assert.ok(disposed.callCount() > 0, "one that fails to end keeps no other open");
  const lines = logged.mock.calls.map(({ arguments: [, host, error] }) => [host, String(error)]);
  assert.deepEqual(
    lines.map(([host]) => host),
    ["one.example", "two.example", DOTCOM],
  );
  assert.match(lines[2]?.[1] ?? "", /still in use/);
});

void test("several hosts open no PR that names none, also beside one that names its host", async (t) => {
  const opened: string[] = [];
  const engine: Partial<EngineOptions> = {
    openFn: (ref) => {
      opened.push(JSON.stringify(ref));
      throw new Error("not opened");
    },
  };
  const initial = { ...SMOKE, number: 2 };
  const top = { initial, launchTarget: smokeOn(GHE) };
  const { close, outcome } = await startOn(t, { top, engine });
  await eventually(() => opened.length > 0, "the locator's PR is opened");
  await close();
  assert.ok(
    opened.every((ref) => !ref.includes("2")),
    opened.join(),
  );
  assert.equal(outcome.kind, "refused");
  assert.match(formatLaunchLine(outcome), /several servers/);
});

void test("a launch opens its change on the host it names, and none when it names none of several", async (t) => {
  for (const order of ORDERS) {
    const { opened, close } = await startOn(t, { order, top: { launchTarget: smokeOn(GHE) } });
    await eventually(() => opened.length > 0, "the launch's PR is opened");
    await close();
    assert.deepEqual([...new Set(opened)], [GHE]);
  }
  for (const top of [{ launchTarget: "octo/smoke#1" }, { initial: SMOKE }]) {
    const { opened, asked, close, outcome } = await startOn(t, { top });
    await close();
    assert.deepEqual([opened, asked()], [[], []]);
    assert.match(formatLaunchLine(outcome), /several servers/);
  }
  const { close, outcome } = await startOn(t, {
    top: { launchTarget: smokeOn("elsewhere.example") },
  });
  await close();
  assert.match(formatLaunchLine(outcome), /not elsewhere\.example/);
});

void test("a server's hooks name their host when it has several", async (t) => {
  const { server, ghOf } = await startOn(t);
  const hooks = [
    sessionsOf,
    pollerOf,
    identitiesOf,
    sessionIdentitiesOf,
    serverControllersOf,
  ] as const;
  for (const hook of hooks) {
    assert.throws(() => hook(server), /several hosts/);
    assert.ok(hook(server, DOTCOM) !== hook(server, GHE));
    assert.throws(() => hook(server, "elsewhere.example"), /no host elsewhere\.example/);
  }
  assert.equal(identitiesOf(server, GHE), ghOf(GHE).identities);
  assert.throws(() => server.mergeOps, /several hosts/);
  assert.throws(() => server.mergeService, /several hosts/);
  assert.throws(() => server.mergesInFlight, /several hosts/);

  const one = engineOn(t, GHE, []);
  const alone = await startServer({ port: 0, ...one.options });
  closing(t, alone);
  assert.equal(identitiesOf(alone), one.gh.identities);
  assert.equal(identitiesOf(alone, GHE), one.gh.identities);
  assert.ok(alone.mergeOps && alone.mergeService && alone.mergesInFlight);
});

void test("an engine that fails to start its background work keeps no other from serving", async (t) => {
  for (const order of ORDERS) {
    ownDirectories(t);
    const logged = t.mock.method(console, "error", () => {});
    const made = order.map((host) => engineOn(t, host, []));
    const heard = made.map(({ gh }) => t.mock.method(gh.connectivity, "onTransition").mock);
    heard[0]?.mockImplementation(() => {
      throw new Error("no connection to follow");
    });
    const servers = made.map(({ options }) => slotOf(options));
    const { server } = await startServerWith({ port: 0, servers });
    const close = closing(t, server);
    await allReady(server);
    assert.ok(server.listening);
    assert.ok((heard[1]?.callCount() ?? 0) > 0, "the other's work was started");
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [order[0]],
    );
    logged.mock.restore();
    await close();
  }
});

void test("closing ends every engine, also after one that fails to", async (t) => {
  for (const order of ORDERS) {
    const { server, close } = await startOn(t, { order });
    const logged = t.mock.method(console, "error", () => {});
    const stops = order.map((host) => {
      const poller = pollerOf(server, host);
      assert.ok(poller);
      return t.mock.method(poller, "stop").mock;
    });
    stops[0]?.mockImplementationOnce(() => {
      throw new Error("still polling");
    });
    await close();
    assert.ok(stops.every((stop) => stop.callCount() > 0));
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      [order[0]],
    );
    logged.mock.restore();
  }
});
