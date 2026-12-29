// The routes that name their server (`/api/hosts/<host>/…`) and the two snapshots of all of them
// (`GET /api/launch`, `GET /api/hosts`): each reaches the server it names and no other, waits for
// that one alone, and says whose answer it is. A snapshot waits for no server.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { delimiter, join } from "node:path";

import type { HostEntry, HostsPayload, LaunchPayload } from "@purr/api-types";

import { fingerprint } from "../src/account/fingerprints.ts";
import { BOOT_ID, EventBroker } from "../src/events.ts";
import { slotOf, type HostSource } from "../src/hostSource.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { REMOTES_LIMIT_MS } from "../src/github.ts";
import { addEntry } from "../src/outbox.ts";
import type { LocalProviders } from "../src/providers/dispatch.ts";
import { slotsOf, startServer, type PurrServer } from "../src/server.ts";
import { instanceKey } from "../src/uiState.ts";
import { prScopes } from "../src/scopes.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { hostWithPr1, launched, ownDirectories } from "./helpers/launchedWeb.ts";
import { sandboxProviders } from "./helpers/localProvider.ts";
import { eventually, hubot, queryOf } from "./helpers/multiAccountServer.ts";
import { openEvents, type SseClient } from "./helpers/sseClient.ts";
import { askActivity, askIdentities } from "./helpers/serverReads.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  HOSTS,
  otherThan,
  startTwoEngines,
  tokenOn,
  type Host,
  type TwoEngines,
} from "./helpers/twoEngines.ts";
import { scopesOf } from "./helpers/wireKeys.ts";

const [DOTCOM, GHE] = HOSTS;
const SMOKE = { owner: "octo", repo: "smoke", number: 1 };
const ACCOUNT = "x-purr-account";

const jsonOf = async <T>(res: Response): Promise<T> => {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  return JSON.parse(text) as T;
};

const hostsOf = async (base: string): Promise<HostsPayload> =>
  await jsonOf(await fetch(`${base}/api/hosts`));

const launchOf = async (base: string): Promise<LaunchPayload> =>
  await jsonOf(await fetch(`${base}/api/launch`));

/** Waits until what came of the launch is of `kind`. */
const launchIs = async (base: string, kind: LaunchPayload["launch"]["kind"]): Promise<void> => {
  let last = "";
  for (const started = performance.now(); last !== kind;) {
    assert.ok(performance.now() - started < 10_000, `the launch is ${last}, not ${kind}`);
    // oxlint-disable-next-line no-await-in-loop -- one read at a time
    last = (await launchOf(base)).launch.kind;
  }
};

const refusalOf = async (res: Response): Promise<Record<string, unknown>> => {
  const body: unknown = await res.json();
  assert.ok(typeof body === "object" && body !== null);
  return { status: res.status, ...body };
};

const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

/** `entry` as a server that is ready has it. */
const readyState = (
  entry: HostEntry | undefined,
): Extract<HostEntry["state"], { phase: "ready" }> => {
  assert.ok(entry);
  const { state } = entry;
  assert.ok(state.phase === "ready", `${entry.host} is ${state.phase}`);
  return state;
};

const entryOf = (answer: HostsPayload, host: string): HostEntry | undefined =>
  answer.hosts.find((entry) => entry.host === host);

/** How many events of `name` came, each one's data. */
const eventsOf = ({ events }: SseClient, name: string): unknown[] =>
  events.flatMap((event) => (event.name === name ? [event.data] : []));

/** The source of `given`, filled only once `open` is called. */
const heldBack = (given: HostSource, opened: Promise<void>): HostSource => ({
  descriptor: given.descriptor,
  deepen: given.deepen,
  make: async (signal, shared) => {
    await opened;
    return await given.make(signal, shared);
  },
});

/** The source of `given` whose first `failures` attempts fail. */
const failingAtFirst = (given: HostSource, failures = 1): HostSource => {
  let attempts = 0;
  return {
    descriptor: given.descriptor,
    make: async (signal, shared) => {
      attempts += 1;
      if (attempts <= failures) throw new Error("settings unreadable");
      return await given.make(signal, shared);
    },
  };
};

const phase = (two: TwoEngines, host: Host): string | undefined =>
  slotsOf(two.server)?.phaseOf(host).phase;

/** Has purr started in `directory`. */
const startedIn = (t: TestContext, directory: string): void => {
  const cwd = process.cwd();
  process.chdir(directory);
  t.after(() => process.chdir(cwd));
};

/** Has purr started in no clone, unlike this file. */
const outsideClones = (t: TestContext): void => startedIn(t, tmpDir(t, "purr-launch-cwd-"));

/** What an engine is given of `gh`. */
const ofFake = ({ github, connectivity, account, identities }: FakeGitHub) => ({
  github,
  connectivity,
  account,
  identities,
});

const addressOf = (server: http.Server): string => {
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
};

/** A server of `gh`'s host alone. */
const startAlone = async (
  t: TestContext,
  gh: FakeGitHub,
  options: Partial<Parameters<typeof startServer>[0]> = {},
) => {
  const server = await startServer({ port: 0, reachRefresh: false, ...ofFake(gh), ...options });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // A test that failed may have left a request waiting.
        server.closeAllConnections();
      }),
  );
  return { server, base: addressOf(server) };
};

/** `promise`, whose failure a test that failed before it awaited it leaves to nobody. */
const awaitedLater = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => {});
  return promise;
};

const answerProfile = (gh: FakeGitHub, name: string): void =>
  gh.respondAlways("user(login:$login)", () =>
    JSON.stringify({
      data: { user: { login: "alice", name, avatarUrl: "https://avatars.example/alice" } },
    }),
  );

// One server's routes ------------------------------------------------------------------------

void test("each server's routes answer for that server, with its revision", async (t) => {
  // One login and one user id on both: nothing but the path says which is meant.
  const two = await startTwoEngines(t, { sameLogin: true });
  for (const host of HOSTS) answerProfile(two.gh[host], `alice of ${host}`);
  for (const host of HOSTS) {
    const { account } = two.gh[host];
    const other = otherThan(host);
    const at = `${two.base}/api/hosts/${host}`;
    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    await two.open(host);
    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    const untouched = await two.record(other);

    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    await t.test(`${host}: its own entry`, async () => {
      const res = await fetch(at);
      assert.equal(res.headers.get(ACCOUNT), null, "a snapshot says each account's in itself");
      const answer = await jsonOf<HostsPayload>(res);
      assert.deepEqual(
        answer.hosts.map((entry) => entry.host),
        [host],
      );
      const { auth, connectivity } = readyState(answer.hosts[0]);
      assert.deepEqual([auth.host, auth.login], [host, "octocat"]);
      assert.equal(auth.revision, account.revision());
      assert.deepEqual(
        auth.identities.map(({ identityKey, revision }) => [identityKey, revision]),
        [[builtIdentityKey(host, "U_octocat"), account.revision()]],
      );
      assert.equal(connectivity.online, true);
      assert.equal(answer.hosts[0]?.webOrigin, `https://${host}`);
    });

    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    await t.test(`${host}: a user, a repository, its accounts`, async () => {
      const profile = await fetch(`${at}/user/alice`);
      assert.equal(profile.headers.get(ACCOUNT), account.revision());
      assert.equal((await jsonOf<{ name: string }>(profile)).name, `alice of ${host}`);

      const blob = await fetch(`${at}/repos/octo/smoke/blob?rev=${two.head}&path=a.ts`);
      assert.equal(blob.headers.get(ACCOUNT), account.revision());
      await jsonOf(blob);
      const unknown = await fetch(`${at}/repos/octo/other/blob?rev=${two.head}&path=a.ts`);
      assert.deepEqual([unknown.status, unknown.headers.get(ACCOUNT)], [404, account.revision()]);

      const listed = await fetch(`${at}/auth/gh-accounts`);
      assert.equal(listed.headers.get(ACCOUNT), account.revision());
      await jsonOf(listed);
    });

    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    await t.test(`${host}: what is written`, async () => {
      const identityKey = builtIdentityKey(host, "U_octocat");
      const label = `on ${host}`;
      const named = await post(`${at}/auth/identities/profile`, { identityKey, label });
      assert.equal(named.headers.get(ACCOUNT), account.revision());
      await jsonOf(named);
      const labels = HOSTS.map((each) => two.gh[each].account.identities()[0]?.label);
      assert.equal(labels[HOSTS.indexOf(host)], label);
      assert.notEqual(labels[HOSTS.indexOf(other)], label);

      // The other server's account is none of this one's: neither its key nor its revision.
      const foreign = await post(`${at}/auth/confirm`, {
        identityKey: builtIdentityKey(other, "U_octocat"),
      });
      assert.equal(foreign.status, 400);
      const before = account.revision();
      const stale = await post(
        `${at}/auth/sign-out`,
        {},
        { [ACCOUNT]: two.gh[other].account.revision() },
      );
      assert.equal(stale.status, 409);
      assert.equal(account.revision(), before);
    });
    // oxlint-disable-next-line no-await-in-loop -- each server in turn, the other left alone
    await two.untouched(untouched);
  }

  const kept = two.gh[DOTCOM].account.revision();
  const signedOut = await post(`${two.base}/api/hosts/${GHE}/auth/sign-out`);
  assert.equal(signedOut.headers.get(ACCOUNT), two.gh[GHE].account.revision());
  await jsonOf(signedOut);
  assert.equal(two.gh[GHE].account.state().kind, "signed-out");
  assert.deepEqual(
    [two.gh[DOTCOM].account.state().kind, two.gh[DOTCOM].account.revision()],
    ["signed-in", kept],
  );
  await two.close();
});

/** Every route of one server, by method and what follows its name. */
const ONE_SERVER_ROUTES = [
  "GET ",
  "POST /retry",
  "POST /auth/keychain-retry",
  "POST /auth/device",
  "DELETE /auth/device",
  "GET /auth/gh-accounts",
  "POST /auth/gh",
  "POST /auth/token",
  "POST /auth/identities/activate",
  "POST /auth/identities/remove",
  "POST /auth/identities/reach-refresh",
  "POST /auth/identities/load",
  "POST /auth/identities/profile",
  "POST /auth/confirm",
  "POST /auth/sign-out",
  "GET /user/alice",
  "GET /repos/octo/smoke/blob",
  "GET /repos/octo/smoke/clone",
  "POST /repos/octo/smoke/clone/deepen",
  "POST /repos/octo/smoke/clone/cancel",
  "POST /repos/octo/smoke/highlight/bulk",
  "POST /storage/clones/an-id/deepen",
  "POST /storage/clones/an-id/cancel",
] as const;

void test("a server that isn't served is 404 unserved-host on every one-server route", async (t) => {
  const two = await startTwoEngines(t);
  const before = HOSTS.map((host) => two.gh[host].requests().length);
  // As the path spells it, and as the answer names it.
  const unserved: [spelled: string, named: string][] = [
    ["elsewhere.example", "elsewhere.example"],
    [`${GHE}:8443`, `${GHE}:8443`],
    [`${GHE}%2F..%2F${DOTCOM}`, `${GHE}/../${DOTCOM}`],
    [`user@${GHE}`, `user@${GHE}`],
    [`${GHE}.`, `${GHE}.`],
    ["__proto__", "__proto__"],
    ["%zz", "%zz"],
    ["%20", " "],
  ];
  for (const route of ONE_SERVER_ROUTES) {
    const [method, tail] = route.split(" ");
    for (const [spelled, named] of route === "GET " ? unserved : unserved.slice(0, 3)) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time, so a failure names its route
      const res = await fetch(`${two.base}/api/hosts/${spelled}${tail}`, {
        method,
        ...(method === "POST" ? { body: "{" } : {}),
      });
      assert.equal(res.headers.get(ACCOUNT), null, `${route} of ${spelled}`);
      // oxlint-disable-next-line no-await-in-loop -- one at a time, so a failure names its route
      const { status, code, host, error } = await refusalOf(res);
      assert.deepEqual([status, code, host], [404, "unserved-host", named], route);
      assert.equal(typeof error, "string");
    }
  }
  assert.deepEqual(
    HOSTS.map((host) => two.gh[host].requests().length),
    before,
    "nobody was asked anything",
  );
  await two.close();
});

void test("a server is named in any spelling of it, its port and an encoded colon included", async (t) => {
  const two = await startTwoEngines(t);
  for (const spelled of ["GHE.Example.COM", "%67he.example.com"]) {
    // oxlint-disable-next-line no-await-in-loop -- one spelling at a time
    const res = await fetch(`${two.base}/api/hosts/${spelled}/auth/gh-accounts`);
    assert.equal(res.headers.get(ACCOUNT), two.gh[GHE].account.revision(), spelled);
    assert.equal(res.status, 200);
  }
  // What only looks like a path of a server is none, and names no engine by accident.
  for (const path of [
    `/api/hosts/${GHE}/boot`,
    `/api/hosts/${GHE}/connectivity`,
    `/api/hosts/${GHE}/prs/browse`,
    `/api/hosts/${GHE}/storage`,
    `/api/hosts/${GHE}/storage/cleanup`,
    `/api/hosts/${GHE}/storage/clone/octo/smoke`,
    `/api/hosts/${GHE}/storage/clones/an-id/deepen`,
    `/api/hosts/${GHE}/auth`,
    `/api/hosts/${GHE}/`,
    `/api/hosts/${GHE}/retry`,
    "/api/hosts/",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one path at a time
    assert.equal((await fetch(two.base + path)).status, 404, path);
  }
  await two.close();

  ownDirectories(t);
  const ported = fakeGitHub(t, { host: "ghe.example.com:8443" });
  const { base } = await startAlone(t, ported);
  for (const spelled of [
    "ghe.example.com:8443",
    "ghe.example.com%3A8443",
    "GHE.example.com:8443",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one spelling at a time
    const { hosts } = await jsonOf<HostsPayload>(await fetch(`${base}/api/hosts/${spelled}`));
    assert.deepEqual([hosts.length, hosts[0]?.host], [1, "ghe.example.com:8443"], spelled);
  }
  const portless = await fetch(`${base}/api/hosts/ghe.example.com`);
  assert.equal((await refusalOf(portless)).code, "unserved-host", "another port is another server");
});

void test("a page of another origin reaches no route of a server, nor a snapshot", async (t) => {
  t.mock.method(console, "error", () => {});
  const two = await startTwoEngines(t, {
    source: (host, given) => (host === GHE ? failingAtFirst(given) : given),
  });
  await eventually(() => phase(two, GHE) === "failed", "the failed server");
  const foreign: Record<string, string>[] = [
    { origin: "https://evil.example" },
    { "sec-fetch-site": "cross-site" },
  ];
  const revision = two.gh[DOTCOM].account.revision();
  for (const headers of foreign) {
    for (const [method, path] of [
      ["GET", "/api/launch"],
      ["GET", "/api/hosts"],
      ["GET", `/api/hosts/${DOTCOM}`],
      ["GET", `/api/hosts/${DOTCOM}/auth/gh-accounts`],
      ["POST", `/api/hosts/${DOTCOM}/auth/sign-out`],
      ["POST", `/api/hosts/${GHE}/retry`],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const res = await fetch(two.base + path, { method, headers });
      assert.deepEqual([res.status, res.headers.get(ACCOUNT)], [403, null], `${method} ${path}`);
    }
  }
  assert.equal(two.gh[DOTCOM].account.revision(), revision);
  assert.equal(phase(two, GHE), "failed", "it was not tried again");
  await two.close();
});

// The snapshots ------------------------------------------------------------------------------

void test("the launch answer does not wait for a server that is loading", async (t) => {
  // No repository to be told of meanwhile.
  outsideClones(t);
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const two = await startTwoEngines(t, {
    source: (host, given) => (host === GHE ? heldBack(given, gate.promise) : given),
    top: () => ({ launchTarget: builtLocator(GHE, SMOKE) }),
  });
  await eventually(() => phase(two, DOTCOM) === "ready", "github.com");
  const first = await launchOf(two.base);
  assert.deepEqual(first.launch, { kind: "pending" });
  assert.deepEqual(
    first.hosts.map(({ host, state }) => [host, state.phase]),
    [
      [DOTCOM, "ready"],
      [GHE, "loading"],
    ],
  );
  const loading = entryOf(first, GHE);
  assert.equal(loading?.webOrigin, `https://${GHE}`, "what is known of it unasked");
  assert.equal(typeof loading?.capabilities.merge, "boolean");
  assert.deepEqual((await hostsOf(two.base)).hosts, first.hosts);
  const alone = await jsonOf<HostsPayload>(await fetch(`${two.base}/api/hosts/${GHE}`));
  assert.deepEqual(alone, { bootId: BOOT_ID, seq: first.seq, hosts: [loading] });
  // Each says which process it is of, as an event stream does.
  assert.deepEqual([first.bootId, (await hostsOf(two.base)).bootId], [BOOT_ID, BOOT_ID]);

  // A route of the server itself waits for it.
  let answered = false;
  const waiting = fetch(`${two.base}/api/hosts/${GHE}/auth/gh-accounts`).then((res) => {
    answered = true;
    return res;
  });
  const beside = await fetch(`${two.base}/api/hosts/${DOTCOM}/auth/gh-accounts`);
  assert.equal(beside.status, 200);
  assert.equal(answered, false);
  assert.deepEqual(two.gh[GHE].requests(), []);

  gate.resolve();
  const late = await waiting;
  assert.deepEqual([late.status, late.headers.get(ACCOUNT)], [200, two.gh[GHE].account.revision()]);
  await eventually(() => eventsOf(two.events, "hosts-changed").length > 0, "hosts-changed");
  assert.deepEqual(eventsOf(two.events, "hosts-changed")[0], {});
  const then = await launchOf(two.base);
  assert.ok(then.seq > first.seq);
  assert.equal(readyState(entryOf(then, GHE)).auth.host, GHE);
  assert.ok(then.launch.kind === "open");
  assert.equal(then.launch.ref.locator, builtLocator(GHE, SMOKE));
  assert.equal(then.launch.ref.host, GHE);
  await two.close();
});

void test("a server that failed says why, and its routes answer 503 host-failed", async (t) => {
  t.mock.method(console, "error", () => {});
  const two = await startTwoEngines(t, {
    source: (host, given) => (host === GHE ? failingAtFirst(given) : given),
    top: () => ({ launchTarget: builtLocator(GHE, SMOKE) }),
  });
  await two.opened;
  const { hosts, launch } = await launchOf(two.base);
  assert.deepEqual(hosts.find(({ host }) => host === GHE)?.state, {
    phase: "failed",
    error: "settings unreadable",
  });
  assert.deepEqual(launch, { kind: "host-failed", host: GHE, error: "settings unreadable" });
  for (const res of [
    await fetch(`${two.base}/api/hosts/${GHE}/user/alice`),
    await fetch(`${two.base}/api/hosts/${GHE}/repos/octo/smoke/blob`),
    await post(`${two.base}/api/hosts/${GHE}/auth/sign-out`),
  ]) {
    assert.equal(res.headers.get(ACCOUNT), null);
    const { status, code, host } = await refusalOf(res);
    assert.deepEqual([status, code, host], [503, "host-failed", GHE]);
  }
  await two.close();
});

void test("Try again over HTTP starts a failed server, and is refused for a ready one", async (t) => {
  t.mock.method(console, "error", () => {});
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const two = await startTwoEngines(t, {
    source: (host, given) => (host === GHE ? failingAtFirst(heldBack(given, gate.promise)) : given),
  });
  await two.opened;
  await eventually(() => phase(two, GHE) === "failed", "the failed server");
  const failed = await hostsOf(two.base);
  const told = eventsOf(two.events, "hosts-changed").length;
  const retry = (host: string) => post(`${two.base}/api/hosts/${host}/retry`);

  const begun = await retry(GHE);
  assert.equal(begun.headers.get(ACCOUNT), null);
  const answer = await jsonOf<HostsPayload>(begun);
  assert.deepEqual(
    answer.hosts.map(({ host, state }) => [host, state]),
    [[GHE, { phase: "loading" }]],
  );
  assert.ok(answer.seq > failed.seq);

  const refused = async (host: Host, is: string): Promise<void> => {
    const res = await retry(host);
    assert.equal(res.headers.get(ACCOUNT), null);
    const { status, code, error } = await refusalOf(res);
    assert.deepEqual([status, code], [409, "not-failed"]);
    assert.equal(error, `${host} is ${is}: only a server that failed is tried again`);
  };
  await refused(GHE, "loading");
  await refused(DOTCOM, "ready");
  gate.resolve();
  await eventually(() => phase(two, GHE) === "ready", "the server tried again");
  await refused(GHE, "ready");
  await eventually(
    () => eventsOf(two.events, "hosts-changed").length >= told + 2,
    "loading, then ready",
  );
  assert.equal((await fetch(`${two.pr[GHE]}/session`)).status, 200);
  await two.close();
});

void test("a snapshot's seq grows with everything it shows, and with nothing else", async (t) => {
  ownDirectories(t);
  outsideClones(t);
  // hubot's credential is in the keychain, whose prompt waits until released.
  const secrets = createInMemorySecretStore();
  const gh = fakeGitHub(t, { secrets, others: [{ ...hubot, source: "app" }] });
  const prompt = Promise.withResolvers<void>();
  t.after(() => prompt.resolve());
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) await prompt.promise;
    return await read(name);
  };
  const { base } = await startAlone(t, gh);
  await launchIs(base, "none");
  let last = await hostsOf(base);
  const grew = async (what: string): Promise<HostsPayload> => {
    const next = await hostsOf(base);
    assert.ok(next.seq > last.seq, `${what}: ${next.seq} after ${last.seq}`);
    assert.notDeepEqual(next.hosts, last.hosts, what);
    const { bootId, seq, hosts } = await launchOf(base);
    assert.deepEqual({ bootId, seq, hosts }, next, `${what}: both snapshots say one thing`);
    return (last = next);
  };
  assert.deepEqual(await hostsOf(base), last, "nothing changed");
  await jsonOf(await fetch(`${base}/api/ui-state`));
  assert.deepEqual(await hostsOf(base), last, "still nothing");

  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("no route"));
  assert.equal(readyState((await grew("offline")).hosts[0]).connectivity.online, false);
  gh.connectivity.reportGitHubSuccess();
  await grew("online");

  // Written with no word to anyone, as another purr on this computer writes it.
  const [first] = gh.account.identities();
  assert.ok(first);
  await gh.account.updateIdentityProfile(first.userId, { label: "Work" });
  await grew("a label");

  // An account that isn't the default is read for the first time, then signed out.
  const hubotIn = (answer: HostsPayload) => {
    const { identities } = readyState(answer.hosts[0]).auth;
    const said = identities.find(({ login }) => login === hubot.login);
    assert.ok(said);
    return { revision: said.revision, loading: said.loading };
  };
  assert.deepEqual(hubotIn(last), { revision: null, loading: undefined }, "never read as");
  const pinned = gh.identities.contextFor({ userId: hubot.userId });
  const revision = pinned.account.revision();
  assert.deepEqual(hubotIn(await grew("loading")), { revision, loading: true });
  prompt.resolve();
  await pinned.account.ready;
  assert.deepEqual(hubotIn(await grew("loaded")), { revision, loading: undefined });
  await gh.account.signOut();
  await grew("the default account signed out");
});

void test("an answer held up by a local provider carries the seq of what it says", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t, {});
  const local = { name: "sandbox", viewer: "me", display: { owner: "local", repo: "sandbox" } };
  const providers: LocalProviders = sandboxProviders(local);
  const [[name, registration] = []] = [...providers];
  assert.ok(name && registration);
  const asked = Promise.withResolvers<void>();
  const offers = Promise.withResolvers<[]>();
  t.after(() => offers.resolve([]));
  let held = false;
  const slow: LocalProviders = new Map([
    [
      name,
      {
        ...registration,
        offers: async () => {
          if (!held) return [];
          held = false;
          asked.resolve();
          return await offers.promise;
        },
      },
    ],
  ]);
  const { base } = await startAlone(t, gh, { providers: slow });
  const before = await hostsOf(base);
  held = true;
  const waiting = launchOf(base);
  await asked.promise;
  await gh.account.signOut();
  const after = await launchOf(base);
  offers.resolve([]);
  const late = await waiting;
  assert.equal(readyState(after.hosts[0]).auth.state, "signed-out");
  // Whatever it says of the account, a page that holds `after` never takes the older for newer.
  const { state } = readyState(late.hosts[0]).auth;
  assert.equal(state, "signed-in");
  assert.ok(late.seq >= before.seq && late.seq < after.seq);
});

// What came of the launch --------------------------------------------------------------------

void test("the page is told by the launch answer what came of the launch, each time it asks", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  const local = { name: "sandbox", viewer: "me", display: { owner: "local", repo: "sandbox" } };
  const providers = sandboxProviders(local);
  const sandbox = "testlocal:local:sandbox#1";
  const unknown = "nobody:local:sandbox#1";
  const message = "invalid PR locator";
  // What it is, then the change it opens.
  const cases: [target: string | undefined, launch: object, locator?: string][] = [
    ["octo/smoke#1", { kind: "open" }, builtLocator("github.com", SMOKE)],
    [builtLocator("github.com", SMOKE), { kind: "open" }, builtLocator("github.com", SMOKE)],
    [sandbox, { kind: "open" }, sandbox],
    [unknown, { kind: "failed", target: unknown, message }],
    [undefined, { kind: "none" }],
  ];
  // So that no target is no pull request.
  outsideClones(t);
  for (const [target, came, locator] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    const { address, opened, close } = await launched(t, {
      servers: [slotOf({ ...ofFake(gh), reachRefresh: false })],
      asked: { target },
      providers,
    });
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await opened;
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    const { launch, historyPolicy, localChanges } = await launchOf(address);
    const { ref, ...said } = { ref: undefined, ...launch };
    assert.deepEqual([said, ref?.locator], [came, locator], target);
    assert.equal(historyPolicy, "after-open");
    assert.deepEqual(localChanges, []);
    // Not said once and forgotten: a snapshot changes nothing by being read.
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    assert.deepEqual((await launchOf(address)).launch, launch);
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await close();
  }
});

void test("a launch that waits for a sign-in says so, then what came of it, each told", async (t) => {
  ownDirectories(t);
  const gh = hostWithPr1(t, "github.com");
  await gh.account.ready;
  await gh.account.signOut();
  const { address, opened } = await launched(t, {
    servers: [slotOf({ ...ofFake(gh), reachRefresh: false })],
    asked: { target: "https://github.com/Octo/Smoke/pull/1" },
  });
  await opened;
  const signIn = await launchOf(address);
  assert.deepEqual(signIn.launch, { kind: "sign-in", host: "github.com" });
  const events = await openEvents(address);
  t.after(() => events.close());
  await gh.account.useGh(null);
  await launchIs(address, "open");
  await eventually(() => eventsOf(events, "hosts-changed").length > 0, "hosts-changed");
  const open = await launchOf(address);
  assert.ok(open.launch.kind === "open" && open.seq > signIn.seq);
  assert.equal(open.launch.ref.locator, builtLocator("github.com", SMOKE));
});

void test("a branch looked up after the sign-in is pending until it has a pull request, or has none", async (t) => {
  ownDirectories(t);
  const clone = tmpDir(t, "purr-launch-clone-");
  execFileSync("git", ["init", "-q", clone]);
  startedIn(t, clone);
  for (const [found, kind] of [
    [true, "open"],
    [false, "none"],
  ] as const) {
    const gh = hostWithPr1(t, "github.com");
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await gh.account.signOut();
    const answer = Promise.withResolvers<{ pr: { number: number } }>();
    t.after(() => answer.resolve({ pr: { number: 1 } }));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the look-up reads of it
    const asked = (() => answer.promise) as unknown as typeof gh.github.pullRequest;
    t.mock.method(gh.github, "pullRequest", asked);
    t.mock.method(gh.github, "currentRepo", async () => "octo/smoke");
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    const { address, opened, close } = await launched(t, {
      servers: [slotOf({ ...ofFake(gh), reachRefresh: false })],
      asked: { target: undefined },
    });
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await opened;
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    assert.equal((await launchOf(address)).launch.kind, "sign-in");
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    const events = await openEvents(address);
    const told = () => eventsOf(events, "hosts-changed").length;
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await gh.account.useGh(null);
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await eventually(() => told() === 1, "told that it is looked up");
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    assert.equal((await launchOf(address)).launch.kind, "pending");
    if (found) answer.resolve({ pr: { number: 1 } });
    else answer.reject(new Error("no pull requests found"));
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await eventually(() => told() === 2, "told what was found");
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    assert.equal((await launchOf(address)).launch.kind, kind);
    events.close();
    // oxlint-disable-next-line no-await-in-loop -- one launch at a time
    await close();
  }
});

void test("a target several servers can't place is told, never with a link's credentials", async (t) => {
  for (const [launchTarget, target] of [
    ["octo/smoke#1", "octo/smoke#1"],
    ["https://user:secret@github.com/octo/smoke/pull/1", "the PR URL given"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    const two = await startTwoEngines(t, { top: () => ({ launchTarget }) });
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    const { launch } = await launchOf(two.base);
    assert.ok(launch.kind === "failed");
    assert.equal(launch.target, target);
    assert.ok(!JSON.stringify(launch).includes("secret"));
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await two.close();
  }
});

/** Has purr started in a clone whose one remote is octo/smoke on github.com. */
const startedInClone = (t: TestContext): void => {
  const clone = tmpDir(t, "purr-launch-clone-");
  execFileSync("git", ["init", "-q", clone]);
  const remote = "https://github.com/octo/smoke.git";
  execFileSync("git", ["-C", clone, "remote", "add", "origin", remote]);
  startedIn(t, clone);
  withEnv(t, { GH_HOST: undefined, GH_REPO: undefined });
};

/** The query that asks GitHub what it calls a repository. */
const NAME_LOOKUP = "PurrCanonicalRepository";
const lookupsOf = (gh: FakeGitHub): number =>
  gh.requests().filter((request) => queryOf(request).includes(NAME_LOOKUP)).length;
/** GitHub's answer to it, for a repository it calls `nameWithOwner`. */
const calledNow = (nameWithOwner: string): string =>
  JSON.stringify({ data: { repository: { nameWithOwner } } });
const UNKNOWN_REPOSITORY = JSON.stringify({
  data: { repository: null },
  errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve" }],
});
const repoOf = async (base: string): Promise<string | undefined> =>
  (await launchOf(base)).currentRepo?.nameWithOwner;
/** Waits until the engine of `server`'s `host` has read the clone's remotes; asks no route. */
const remotesRead = async (server: PurrServer, host: Host = DOTCOM): Promise<void> => {
  const engine = await slotsOf(server)?.whenReady(host);
  await eventually(() => engine?.startedIn() === "octo/smoke", "the clone's remotes");
};

void test("the repository purr was started in is there with its server, and a renamed one's present name after it", async (t) => {
  startedInClone(t);
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const two = await startTwoEngines(t, {
    source: (host, given) => (host === DOTCOM ? heldBack(given, gate.promise) : given),
  });
  const gh = two.gh[DOTCOM];
  const lookup = gh.respondWhenGated(NAME_LOOKUP, calledNow("Octo/Renamed"));
  await eventually(() => phase(two, GHE) === "ready", "the other server");
  assert.equal((await launchOf(two.base)).currentRepo, null, "the other server has none");
  gate.resolve();
  await remotesRead(two.server);
  const before = await hostsOf(two.base);
  await jsonOf(await fetch(`${two.base}/api/hosts/${DOTCOM}`));
  assert.deepEqual(gh.requests(), [], "nothing but the launch answer has GitHub asked");

  // Two pages at once, neither of which waits for GitHub: one request.
  const answers = await Promise.all([launchOf(two.base), launchOf(two.base)]);
  for (const { currentRepo, seq } of answers) {
    const { scope, ...repo } = currentRepo ?? {};
    assert.deepEqual(repo, { host: DOTCOM, nameWithOwner: "octo/smoke" });
    assert.equal(scope?.scope, "repo:github.com/octo/smoke");
    assert.equal(scope.label, "octo/smoke · github.com", "one of two servers");
    assert.equal(seq, before.seq);
  }
  await lookup.reached();
  const told = eventsOf(two.events, "hosts-changed").length;
  lookup.release();
  await eventually(() => eventsOf(two.events, "hosts-changed").length > told, "hosts-changed");

  // A page reads the launch again when told: that asks for nothing, and tells nobody.
  for (let read = 0; read < 3; read += 1) {
    // oxlint-disable-next-line no-await-in-loop -- read again and again, as a page would
    const then = await launchOf(two.base);
    assert.equal(then.currentRepo?.nameWithOwner, "Octo/Renamed");
    assert.equal(then.currentRepo.scope?.scope, "repo:github.com/octo/renamed");
    assert.ok(then.seq > before.seq);
  }
  assert.equal(lookupsOf(gh), 1);
  assert.deepEqual(two.gh[GHE].requests(), [], "a server without the repository is not asked");
  await gh.account.signOut();
  // Told of the name, then of the sign-out, which shows the remotes' name again: no more.
  await eventually(() => eventsOf(two.events, "hosts-changed").length >= told + 2, "the sign-out");
  assert.equal(eventsOf(two.events, "hosts-changed").length, told + 2);
  assert.equal(await repoOf(two.base), "octo/smoke");
  assert.equal(lookupsOf(gh), 1, "nobody is signed in to ask");
  await two.close();
});

void test("a repository GitHub doesn't know for the account is none, until another account asks", async (t) => {
  ownDirectories(t);
  startedInClone(t);
  const gh = fakeGitHub(t, {});
  gh.respondWhen(NAME_LOOKUP, UNKNOWN_REPOSITORY);
  const { server, base } = await startAlone(t, gh);
  await remotesRead(server);
  const events = await openEvents(base);
  t.after(() => events.close());
  assert.equal(await repoOf(base), "octo/smoke");
  await eventually(() => eventsOf(events, "hosts-changed").length === 1, "hosts-changed");
  for (let read = 0; read < 3; read += 1) {
    // oxlint-disable-next-line no-await-in-loop -- read again and again, as a page would
    assert.equal(await repoOf(base), undefined);
  }
  assert.equal(lookupsOf(gh), 1);

  const asHubot = gh.respondWhenGated(NAME_LOOKUP, calledNow("Octo/Smoke"));
  await gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  await asHubot.reached();
  assert.equal(await repoOf(base), "octo/smoke", "what the other was told is not this one's");
  asHubot.release();
  await eventually(() => gh.github.knownRepo() !== null, "asked as the other account");
  assert.equal(await repoOf(base), "Octo/Smoke");
  assert.equal(lookupsOf(gh), 2);
});

void test("GitHub's answer to an account no longer signed in says nothing to the next one", async (t) => {
  ownDirectories(t);
  startedInClone(t);
  const gh = fakeGitHub(t, {});
  const asFirst = gh.respondWhenGated(NAME_LOOKUP, UNKNOWN_REPOSITORY);
  const { mock } = t.mock.method(gh.github, "currentRepo");
  const { server, base } = await startAlone(t, gh);
  await remotesRead(server);
  await launchOf(base);
  await asFirst.reached();
  const asHubot = gh.respondWhenGated(NAME_LOOKUP, calledNow("Octo/Smoke"));
  await gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  await asHubot.reached();
  asFirst.release();
  await assert.rejects(Promise.resolve(mock.calls[0]?.result));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await repoOf(base), "octo/smoke");
  asHubot.release();
  await eventually(() => gh.github.knownRepo() !== null, "its own answer");
  assert.equal(await repoOf(base), "Octo/Smoke");
});

void test("a look-up that fails keeps the remotes' name, and is not tried at each launch answer", async (t) => {
  ownDirectories(t);
  startedInClone(t);
  const gh = fakeGitHub(t, {});
  let at = Date.now();
  // Counted as each is begun, so one not sent yet counts too.
  const { mock } = t.mock.method(gh.github, "currentRepo");
  const { server, base } = await startAlone(t, gh, { now: () => at });
  await remotesRead(server);
  const launchedAgain = async (): Promise<void> => {
    for (let read = 0; read < 3; read += 1) {
      // oxlint-disable-next-line no-await-in-loop -- read again and again, as a page would
      assert.equal(await repoOf(base), "octo/smoke");
    }
    await Promise.allSettled(mock.calls.map((call) => Promise.resolve(call.result)));
  };
  // GitHub can't be reached.
  gh.engine.unplug(true);
  await launchedAgain();
  await eventually(() => !gh.connectivity.isOnline(), "offline");
  await launchedAgain();
  assert.equal(mock.callCount(), 1, "offline, it isn't asked again and again");

  // Reached again, it is asked at once; and when it fails to answer, not for a minute.
  gh.engine.unplug(false);
  gh.respondWhen(NAME_LOOKUP, "!error");
  gh.connectivity.reportGitHubSuccess();
  await launchedAgain();
  assert.equal(mock.callCount(), 2);
  at += 59_000;
  await launchedAgain();
  assert.equal(mock.callCount(), 2);
  at += 1_000;
  gh.respondWhen(NAME_LOOKUP, calledNow("Octo/Renamed"));
  assert.equal(await repoOf(base), "octo/smoke");
  await eventually(() => gh.github.knownRepo() !== null, "GitHub's name");
  assert.equal(await repoOf(base), "Octo/Renamed");
  assert.equal(mock.callCount(), 3);
});

void test("a look-up still out when purr closes tells nobody", async (t) => {
  ownDirectories(t);
  startedInClone(t);
  const gh = fakeGitHub(t, {});
  const lookup = gh.respondWhenGated(NAME_LOOKUP, calledNow("Octo/Renamed"));
  const eventBroker = new EventBroker();
  t.after(() => eventBroker.close());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { server, base } = await startAlone(t, gh, { eventBroker });
  await remotesRead(server);
  assert.equal(await repoOf(base), "octo/smoke");
  await lookup.reached();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  const told = t.mock.method(eventBroker, "publishHostsChanged");
  lookup.release();
  await gh.idle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(told.mock.callCount(), 0);
  assert.deepEqual(unhandled, []);
});

void test("a directory that is a clone of a repository on two servers is of neither", async (t) => {
  const clone = tmpDir(t, "purr-launch-clone-");
  execFileSync("git", ["init", "-q", clone]);
  for (const host of HOSTS) {
    const remote = `https://${host}/octo/smoke.git`;
    execFileSync("git", ["-C", clone, "remote", "add", host.replaceAll(".", "-"), remote]);
  }
  startedIn(t, clone);
  withEnv(t, { GH_HOST: undefined, GH_REPO: undefined });
  const two = await startTwoEngines(t);
  await Promise.all(HOSTS.map((host) => remotesRead(two.server, host)));
  assert.equal((await launchOf(two.base)).currentRepo, null);
  await two.close();
});

/**
 * Has every `git` and `ssh` purr starts noted: what each was given, in order. `ssh` says an alias
 * is of github.com, once the file `gate` is there when it is held.
 */
const notedChildren = (t: TestContext, { held = false } = {}) => {
  const bin = tmpDir(t, "purr-launch-bin-");
  const log = join(bin, "log");
  const pids = join(bin, "pids");
  const gate = join(bin, "gate");
  writeFileSync(log, "");
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const scripts = {
    git: `echo "git $*" >> "${log}"\nexec "${git}" "$@"\n`,
    ssh:
      `echo "ssh $*" >> "${log}"\necho $$ >> "${pids}"\n` +
      (held ? `while [ -d "${bin}" ] && [ ! -e "${gate}" ]; do sleep 0.02; done\n` : "") +
      `echo "hostname github.com"\n`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}`);
    chmodSync(join(bin, name), 0o755);
  }
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
  const linesOf = (file: string): string[] =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  return {
    /** Without the directory git is told to run in. */
    calls: () => linesOf(log).map((line) => line.replace(/ -C \S+/, "")),
    /** The ssh children still running. */
    running: () =>
      linesOf(pids).filter((pid) => {
        try {
          return process.kill(Number(pid), 0);
        } catch {
          return false;
        }
      }),
    open: () => writeFileSync(gate, ""),
  };
};

/** Has purr started in a clone whose one remote is octo/smoke, reached over ssh by an alias. */
const startedInSshClone = (t: TestContext): void => {
  const clone = tmpDir(t, "purr-launch-clone-");
  execFileSync("git", ["init", "-q", clone]);
  execFileSync("git", ["-C", clone, "remote", "add", "origin", "git@work:octo/smoke.git"]);
  startedIn(t, clone);
  withEnv(t, { GH_HOST: undefined, GH_REPO: undefined });
};

void test("the clone's remotes are read once, whether a page asks before they are read or after", async (t) => {
  ownDirectories(t);
  startedInSshClone(t);
  for (const asksFirst of [true, false]) {
    const children = notedChildren(t);
    const gh = fakeGitHub(t, {});
    gh.respondWhen(NAME_LOOKUP, calledNow("Octo/Smoke"));
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    const { server, base } = await startAlone(t, gh);
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    if (!asksFirst) await remotesRead(server);
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await launchOf(base);
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await eventually(() => gh.github.knownRepo() !== null, "GitHub's name");
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    assert.equal(await repoOf(base), "Octo/Smoke");
    assert.deepEqual(children.calls(), [
      "git rev-parse --git-dir",
      "git config --get-regexp ^remote\\..*\\.gh-resolved$",
      "git remote -v",
      "ssh -G work",
    ]);
  }
});

void test("a server is ready before the clone's remotes are read, and the pages are told of them", async (t) => {
  ownDirectories(t);
  startedInSshClone(t);
  const children = notedChildren(t, { held: true });
  const gh = fakeGitHub(t, {});
  const lookup = gh.respondWhenGated(NAME_LOOKUP, calledNow("Octo/Renamed"));
  const { base } = await startAlone(t, gh);
  await eventually(() => children.running().length === 1, "ssh");
  const events = await openEvents(base);
  t.after(() => events.close());
  const told = (): number => eventsOf(events, "hosts-changed").length;
  const { hosts, currentRepo } = await launchOf(base);
  readyState(hosts[0]);
  assert.equal(currentRepo, null);
  assert.equal(told(), 0);

  children.open();
  await eventually(() => told() === 1, "told of the remotes' name");
  // A page has read the answer: GitHub's name is looked up with no other one read.
  await lookup.reached();
  assert.equal(await repoOf(base), "octo/smoke");
  lookup.release();
  await eventually(() => told() === 2, "told of GitHub's name");
  assert.equal(await repoOf(base), "Octo/Renamed");
  assert.equal(lookupsOf(gh), 1);
});

void test("what reads the clone's remotes ends with its server", async (t) => {
  ownDirectories(t);
  startedInSshClone(t);
  const children = notedChildren(t, { held: true });
  const { server, base } = await startAlone(t, fakeGitHub(t, {}));
  await launchOf(base);
  await eventually(() => children.running().length === 1, "ssh");
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await eventually(() => children.running().length === 0, "ssh has ended");
});

/** Has the clone purr was started in point at another repository, as its reader corrects it. */
const pointedAt = (repo: string): void => {
  // Not with git, whose calls are counted.
  const config = join(process.cwd(), ".git", "config");
  writeFileSync(config, readFileSync(config, "utf8").replace(/work:\S+/, `work:${repo}.git`));
};

/** GitHub as one that knows octo/right alone. */
const knowsRight = (gh: FakeGitHub): void =>
  gh.respondAlways(NAME_LOOKUP, (request) =>
    JSON.stringify(request.body).includes('"right"') ? calledNow("Octo/Right") : UNKNOWN_REPOSITORY,
  );

void test("a remote corrected after GitHub didn't know its repository is read by a page's launch, a minute on", async (t) => {
  ownDirectories(t);
  startedInSshClone(t);
  const children = notedChildren(t);
  const gh = fakeGitHub(t, {});
  knowsRight(gh);
  let at = Date.now();
  const { mock } = t.mock.method(gh.github, "currentRepo");
  const { server, base } = await startAlone(t, gh, { now: () => at });
  await remotesRead(server);
  const events = await openEvents(base);
  t.after(() => events.close());
  const told = (): number => eventsOf(events, "hosts-changed").length;
  await launchOf(base);
  await eventually(() => told() === 1, "told that GitHub knows none");
  /** Three pages open, one after the other, and what they set going ends. */
  const pagesOpen = async (): Promise<void> => {
    for (let read = 0; read < 3; read += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      assert.equal(await repoOf(base), undefined);
    }
    await Promise.allSettled(mock.calls.map((call) => Promise.resolve(call.result)));
  };
  at += 59_999;
  await pagesOpen();
  assert.deepEqual([children.calls().length, lookupsOf(gh)], [4, 1], "nothing for a minute");
  at += 1;
  await pagesOpen();
  assert.deepEqual([children.calls().length, lookupsOf(gh)], [8, 2], "read and asked once more");

  pointedAt("octo/right");
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("no route"));
  gh.connectivity.reportGitHubSuccess();
  await pagesOpen();
  assert.deepEqual([children.calls().length, lookupsOf(gh)], [8, 2], "held again");
  assert.equal(told(), 1, "still none: there was nothing to tell");
  at += 60_000;
  await launchOf(base);
  await eventually(() => gh.github.knownRepo() !== null, "the right one");
  await eventually(() => told() > 1, "told of it");
  assert.equal(await repoOf(base), "Octo/Right");
  assert.deepEqual([children.calls().length, lookupsOf(gh)], [12, 3]);
  // Signed out, the remotes' name is shown: the new one.
  await gh.account.signOut();
  assert.equal(await repoOf(base), "octo/right");
});

void test("remotes that took too long to read are read again by a page's launch, a minute on", async (t) => {
  ownDirectories(t);
  startedInSshClone(t);
  const children = notedChildren(t, { held: true });
  const gh = fakeGitHub(t, {});
  gh.respondWhen(NAME_LOOKUP, calledNow("Octo/Smoke"));
  // The limit alone is over at once, when `late` says so.
  const real = globalThis.setTimeout;
  const late = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one form purr's own code calls
  const limited = ((run: () => void, ms?: number) => {
    if (ms === REMOTES_LIMIT_MS) void late.promise.then(run);
    return real(run, ms);
  }) as typeof setTimeout;
  t.mock.method(globalThis, "setTimeout", limited);
  let at = Date.now();
  const { base } = await startAlone(t, gh, { now: () => at });
  await eventually(() => children.running().length === 1, "ssh");
  const events = await openEvents(base);
  t.after(() => events.close());
  assert.equal(await repoOf(base), undefined);
  late.resolve();
  await eventually(() => children.running().length === 0, "ssh is ended");
  t.mock.restoreAll();
  children.open();

  at += 59_000;
  assert.equal(await repoOf(base), undefined);
  assert.equal(await repoOf(base), undefined);
  assert.equal(children.calls().length, 4, "nothing for a minute");
  at += 2_000;
  assert.deepEqual(await Promise.all([repoOf(base), repoOf(base)]), [undefined, undefined]);
  await eventually(() => gh.github.knownRepo() !== null, "read, and GitHub asked");
  await eventually(() => eventsOf(events, "hosts-changed").length > 0, "told");
  assert.equal(await repoOf(base), "Octo/Smoke");
  assert.deepEqual([children.calls().length, lookupsOf(gh)], [8, 1]);
});

void test("a directory without a repository of the server is read once, however many pages open", async (t) => {
  for (const remote of [null, "https://elsewhere.example/octo/smoke.git"]) {
    // oxlint-disable-next-line no-await-in-loop -- one directory at a time
    await t.test(remote ?? "no clone", async (st) => {
      ownDirectories(st);
      if (remote === null) {
        outsideClones(st);
        withEnv(st, { GH_HOST: undefined, GH_REPO: undefined });
      } else {
        startedInClone(st);
        execFileSync("git", ["remote", "set-url", "origin", remote]);
      }
      const children = notedChildren(st);
      const gh = fakeGitHub(st, {});
      let at = Date.now();
      const { base } = await startAlone(st, gh, { now: () => at });
      const commands = remote === null ? 1 : 3;
      await eventually(() => children.calls().length === commands, "the first read");
      for (let read = 0; read < 3; read += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one page after the other
        assert.equal(await repoOf(base), undefined);
        // oxlint-disable-next-line no-await-in-loop -- time for a git it should not start
        await new Promise((resolve) => setTimeout(resolve, 30));
        at += 60_000;
      }
      assert.equal(children.calls().length, commands);
      assert.deepEqual(gh.requests(), []);
    });
  }
});

void test("a repository's name still missing is looked up again after a sign-in and once GitHub is reached", async (t) => {
  for (const pageRead of [true, false]) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await t.test(pageRead ? "for a page" : "not where no page has read the launch", async (st) => {
      ownDirectories(st);
      startedInClone(st);
      const gh = fakeGitHub(st, {});
      const { mock } = st.mock.method(gh.github, "currentRepo");
      await gh.account.ready;
      await gh.account.signOut();
      const { server, base } = await startAlone(st, gh);
      await remotesRead(server);
      const events = await openEvents(base);
      st.after(() => events.close());
      if (pageRead) assert.equal(await repoOf(base), "octo/smoke");
      await hostsOf(base);
      assert.equal(mock.callCount(), 0);

      const asked = async (times: number, what: string): Promise<void> => {
        if (pageRead) await eventually(() => mock.callCount() === times, what);
        await Promise.allSettled(mock.calls.map((call) => Promise.resolve(call.result)));
        // The next turn, in which whatever the change set going has begun.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(mock.callCount(), pageRead ? times : 0, what);
      };
      // Signed in, but GitHub can't be reached.
      gh.engine.unplug(true);
      await gh.account.useGh(null);
      await asked(1, "after the sign-in");
      gh.connectivity.reportGitHubFailure(new GitHubNetworkError("unplugged"));
      assert.equal(gh.connectivity.isOnline(), false);

      gh.engine.unplug(false);
      gh.respondWhen(NAME_LOOKUP, calledNow("Octo/Renamed"));
      const told = eventsOf(events, "hosts-changed").length;
      gh.connectivity.reportGitHubSuccess();
      await asked(2, "once GitHub is reached");
      if (!pageRead) return;
      await eventually(() => eventsOf(events, "hosts-changed").length > told, "told of the name");
      assert.equal(await repoOf(base), "Octo/Renamed");
      assert.equal(mock.callCount(), 2);
    });
  }
});

// A branch without a pull request ------------------------------------------------------------

/**
 * A server launched in a clone on a branch, kept to be looked up. `lookUps` counts the look-ups;
 * each is answered as `answer` says then.
 */
const launchedOnBranch = async (t: TestContext, now?: () => number) => {
  ownDirectories(t);
  startedInClone(t);
  const gh = hostWithPr1(t, DOTCOM);
  const answer = { of: async (): Promise<number | null> => null };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the look-up reads of it
  const pullRequest = (async () => {
    const number = await answer.of();
    if (number === null) throw new Error("no pull requests found");
    return { pr: { number } };
  }) as unknown as typeof gh.github.pullRequest;
  const lookUps = t.mock.method(gh.github, "pullRequest", pullRequest).mock;
  t.mock.method(gh.github, "currentRepo", async () => "octo/smoke");
  const { server, base } = await startAlone(t, gh, { launchTarget: "", ...(now ? { now } : {}) });
  await remotesRead(server);
  await launchIs(base, "none");
  assert.equal(lookUps.callCount(), 1);
  const events = await openEvents(base);
  t.after(() => events.close());
  return { base, answer, lookUps, told: () => eventsOf(events, "hosts-changed").length };
};

void test("a launch looked up again says it is pending, then that it is not", async (t) => {
  const { base, answer, lookUps, told } = await launchedOnBranch(t);
  const gate = Promise.withResolvers<null>();
  t.after(() => gate.resolve(null));
  answer.of = () => gate.promise;
  // An auth route has it looked up, and ends as before.
  const retried = awaitedLater(post(`${base}/api/hosts/${DOTCOM}/auth/keychain-retry`));
  await eventually(() => lookUps.callCount() === 2, "looked up again");
  await eventually(() => told() === 1, "told that it is pending");
  assert.equal((await launchOf(base)).launch.kind, "pending");
  gate.resolve(null);
  await jsonOf(await retried);
  await eventually(() => told() === 2, "told that it has ended");
  assert.equal((await launchOf(base)).launch.kind, "none");
});

void test("a branch without a pull request is looked up again by a page's launch, ten seconds on", async (t) => {
  let at = Date.now();
  const { base, answer, lookUps, told } = await launchedOnBranch(t, () => at);
  /** Reads the launch as a page does: again each time it is told, until it isn't any more. */
  const pageReads = async (): Promise<string> => {
    let { kind } = (await launchOf(base)).launch;
    for (let heard = -1; heard !== told();) {
      heard = told();
      assert.ok(heard < 20, "each answer has the page told again");
      // oxlint-disable-next-line no-await-in-loop -- one read at a time
      ({ kind } = (await launchOf(base)).launch);
      // oxlint-disable-next-line no-await-in-loop -- time for what was told to come
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return kind;
  };
  assert.equal(await pageReads(), "none");
  at += 9_999;
  assert.equal(await pageReads(), "none");
  assert.equal(lookUps.callCount(), 1, "one ended less than ten seconds ago");
  await hostsOf(base);
  at += 1;
  await hostsOf(base);
  assert.equal(lookUps.callCount(), 1, "only a page's launch has it looked up");

  // Two pages at once, neither of which waits for it: one look-up.
  const gate = Promise.withResolvers<null>();
  t.after(() => gate.resolve(null));
  answer.of = () => gate.promise;
  const answers = await Promise.all([launchOf(base), launchOf(base)]);
  assert.deepEqual(
    answers.map(({ launch }) => launch.kind),
    ["pending", "pending"],
  );
  at += 60_000;
  assert.equal((await launchOf(base)).launch.kind, "pending");
  gate.resolve(null);
  await launchIs(base, "none");
  assert.equal(await pageReads(), "none");
  assert.equal(lookUps.callCount(), 2, "told of its end, the pages start no other");

  // A pull request created since opens on a reload.
  answer.of = async () => 1;
  at += 10_000;
  await launchIs(base, "open");
  assert.equal(lookUps.callCount(), 3);
});

// What one server can't read -----------------------------------------------------------------

/** Runs `run` while the files in `directory` can be opened, but not listed. */
const whileUnlisted = async (directory: string, run: () => Promise<void>): Promise<void> => {
  chmodSync(directory, 0o300);
  try {
    assert.throws(() => readdirSync(directory));
    await run();
  } finally {
    chmodSync(directory, 0o700);
  }
};

void test("a server whose queued comments can't be counted keeps no answer from being sent", async (t) => {
  const two = await startTwoEngines(t);
  const logged = t.mock.method(console, "error", () => {}).mock;
  const counted = async (): Promise<number> =>
    readyState(entryOf(await hostsOf(two.base), GHE)).connectivity.outboxCount;
  const directory = storageRoot("state", GHE);
  mkdirSync(directory, { recursive: true });
  await whileUnlisted(directory, async () => assert.equal(await counted(), 0, "none is known"));
  const entry = { kind: "conversation", body: "queued" } as const;
  const owner = { host: GHE, userId: "U_octocat", login: "octo-ent" };
  addEntry("octo/smoke", 1, "PR_smoke1", entry, owner, directory);
  assert.equal(await counted(), 1);
  assert.equal(logged.callCount(), 1);

  await whileUnlisted(directory, async () => {
    assert.equal(await counted(), 1, "the last count known");
    await launchOf(two.base);
    for (const host of HOSTS) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time
      const own = await jsonOf<HostsPayload>(await fetch(`${two.base}/api/hosts/${host}`));
      readyState(own.hosts[0]);
    }
  });
  assert.equal(logged.callCount(), 2, "logged once until it works again");
  assert.ok(logged.calls.every(({ arguments: [, host] }) => host === GHE));
  logged.restore();
  await two.close();
});

// Events -------------------------------------------------------------------------------------

/** Two servers, the Enterprise one with hubot stored beside its default account. */
const startWithSecondAccount = async (t: TestContext) => {
  const secrets = createInMemorySecretStore();
  const several = fakeGitHub(t, {
    host: GHE,
    login: "octo-ent",
    token: tokenOn(GHE),
    others: [{ ...hubot, source: "app" }],
    secrets,
  });
  const two = await startTwoEngines(t, {
    engine: (host) => (host === GHE ? ofFake(several) : {}),
  });
  return { two, several, secrets };
};

void test("an account that isn't the default says so when it changes", async (t) => {
  const { two, several, secrets } = await startWithSecondAccount(t);
  const changes = (): unknown[] => eventsOf(two.events, "auth-changed");
  const revisionOfHubot = async (): Promise<string | null | undefined> =>
    readyState(entryOf(await hostsOf(two.base), GHE)).auth.identities.find(
      ({ login }) => login === hubot.login,
    )?.revision;
  assert.equal(await revisionOfHubot(), null);

  // Read for the first time: it has a revision from now on.
  const pinned = several.identities.contextFor({ userId: hubot.userId });
  await pinned.account.ready;
  await eventually(() => changes().length === 1, "told that it is loaded");
  assert.deepEqual(changes(), [{ host: GHE }]);
  const loaded = await revisionOfHubot();
  assert.equal(loaded, pinned.account.revision());

  // GitHub refuses its token: it is signed out.
  const defaultRevision = several.account.revision();
  const refused = fingerprint(`token_${hubot.login}`);
  await pinned.account.reportUnauthorized(await pinned.account.lease(), refused);
  await eventually(() => changes().length === 2, "told that it is signed out");
  const signedOut = await revisionOfHubot();
  assert.notEqual(signedOut, loaded);

  // Another purr replaced its credential, which can't be found: signed out as before, with the
  // same status and choices, and another revision.
  const { settings } = several.account;
  const saved = settings.get();
  const identities = (saved.identities ?? []).map((stored) =>
    stored.userId === hubot.userId ? { ...stored, credentialAt: "elsewhere" } : stored,
  );
  settings.set({ ...saved, identities });
  secrets.data.delete(`${GHE}:${hubot.userId}`);
  await assert.rejects(pinned.account.lease());
  await eventually(() => changes().length === 3, "told that its revision moved");
  assert.deepEqual(changes(), [{ host: GHE }, { host: GHE }, { host: GHE }]);
  assert.notEqual(await revisionOfHubot(), signedOut);
  assert.equal(await revisionOfHubot(), pinned.account.revision());
  assert.equal(several.account.revision(), defaultRevision);

  // Reading the answer again, as each page does, tells nobody anything.
  await jsonOf(await fetch(`${two.base}/api/hosts/${GHE}/auth/gh-accounts`));
  await hostsOf(two.base);
  await two.gh[DOTCOM].account.signOut();
  await eventually(() => changes().length >= 4, "github.com's own change");
  assert.deepEqual(changes().slice(3), [{ host: DOTCOM }], "one event, for that server");
});

void test("a server's only account says so once when it changes, and reading it says nothing", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t, {});
  const { base } = await startAlone(t, gh);
  const events = await openEvents(base);
  t.after(() => events.close());
  await jsonOf(await post(`${base}/api/hosts/${DOTCOM}/auth/sign-out`));
  await eventually(() => eventsOf(events, "auth-changed").length > 0, "auth-changed");
  for (let read = 0; read < 3; read += 1) {
    // oxlint-disable-next-line no-await-in-loop -- read again and again, as a page would
    await hostsOf(base);
  }
  await gh.account.useGh(null);
  await eventually(() => eventsOf(events, "auth-changed").length > 1, "signed in again");
  assert.deepEqual(eventsOf(events, "auth-changed"), [
    { host: "github.com" },
    { host: "github.com" },
  ]);
});

/** An `EventBroker`, and an event of its own to send after others: they have come once it has. */
const markedBroker = (t: TestContext) => {
  const broker = new EventBroker();
  t.after(() => broker.close());
  let marks = 0;
  /** The servers `auth-changed` named so far on `events`. */
  const changesBefore = async (events: SseClient): Promise<unknown[]> => {
    const mark = `mark-${(marks += 1)}.example`;
    broker.publishAuthChanged(mark);
    const hosts = (): unknown[] =>
      eventsOf(events, "auth-changed").map((data) =>
        typeof data === "object" && data !== null && "host" in data ? data.host : data,
      );
    await eventually(() => hosts().includes(mark), "the mark");
    return hosts().filter((host) => !String(host).startsWith("mark-"));
  };
  return { broker, changesBefore };
};

void test("auth-changed comes after the answer of the sign-in or sign-out it is of", async (t) => {
  const at = `/api/hosts/${DOTCOM}/auth`;
  for (const route of ["gh", "sign-out"]) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await t.test(route, async (st) => {
      ownDirectories(st);
      const secrets = createInMemorySecretStore();
      const gh = fakeGitHub(st, { secrets });
      const { broker, changesBefore } = markedBroker(st);
      const { base } = await startAlone(st, gh, { eventBroker: broker });
      await jsonOf(await post(`${base}${at}/token`, { token: "token_octocat" }));
      const events = await openEvents(base);
      st.after(() => events.close());
      // The keychain is slow to forget the credential the account no longer uses.
      const forgetting = Promise.withResolvers<void>();
      const forgotten = Promise.withResolvers<void>();
      st.after(() => forgotten.resolve());
      st.mock.method(secrets, "delete", async () => {
        forgetting.resolve();
        await forgotten.promise;
      });
      const before = gh.account.revision();
      const [listed] = (await gh.account.ghAccounts()).accounts;
      const body = route === "gh" ? { ghAccount: listed?.name } : {};
      const answer = awaitedLater(post(`${base}${at}/${route}`, body));
      await forgetting.promise;
      assert.notEqual(gh.account.revision(), before, "the account has moved");
      assert.deepEqual(await changesBefore(events), []);
      forgotten.resolve();
      const answered = await answer;
      assert.equal(answered.headers.get(ACCOUNT), gh.account.revision());
      await jsonOf(answered);
      await eventually(() => eventsOf(events, "auth-changed").length > 1, "auth-changed");
      assert.deepEqual(await changesBefore(events), [DOTCOM], "once");
    });
  }
});

void test("auth-changed waits only for that server's routes, and for none that failed or lost its client", async (t) => {
  const gates = [Promise.withResolvers<never>(), Promise.withResolvers<never>()];
  for (const { promise, reject } of gates) {
    promise.catch(() => {});
    t.after(() => reject(new Error("over")));
  }
  const { broker, changesBefore } = markedBroker(t);
  const two = await startTwoEngines(t, { top: () => ({ eventBroker: broker }) });
  const { account } = two.gh[GHE];
  const listing = t.mock.method(account, "ghAccounts", () => {
    const gate = gates[listing.mock.callCount()];
    assert.ok(gate);
    return gate.promise;
  });
  const leaving = new AbortController();
  const list = (signal?: AbortSignal) =>
    awaitedLater(fetch(`${two.base}/api/hosts/${GHE}/auth/gh-accounts`, signal ? { signal } : {}));
  const failing = list();
  await eventually(() => listing.mock.callCount() === 1, "the first route");
  const left = list(leaving.signal);
  await eventually(() => listing.mock.callCount() === 2, "the second route");

  await account.signOut();
  await two.gh[DOTCOM].account.signOut();
  assert.deepEqual(await changesBefore(two.events), [DOTCOM]);
  gates[0]?.reject(new Error("no list"));
  assert.equal((await failing).status, 500);
  assert.deepEqual(await changesBefore(two.events), [DOTCOM], "the other route is still running");
  leaving.abort();
  await assert.rejects(left);
  await eventually(() => eventsOf(two.events, "auth-changed").length === 4, "auth-changed");
  assert.deepEqual(await changesBefore(two.events), [DOTCOM, GHE]);

  // None is running: each change is told at once.
  await account.useGh(null);
  assert.deepEqual(await changesBefore(two.events), [DOTCOM, GHE, GHE]);
  await two.close();
});

// Saved tabs ---------------------------------------------------------------------------------

void test("saved tabs from before are answered with their server and scopes", async (t) => {
  const stateDirectory = ownDirectories(t);
  const onGhe = "ghe.example.com:8443";
  const [dotcom, ghe] = [builtLocator("github.com", SMOKE), builtLocator(onGhe, SMOKE)];
  const first = { locator: dotcom, repoPath: "octo/smoke", number: 1 };
  const tabs = [
    first,
    { locator: ghe },
    // What its locator says counts, whatever was saved beside it.
    { locator: dotcom, host: "elsewhere.example" },
    { locator: "testlocal:local:sandbox#1" },
    { locator: "octo/smoke#1" },
    { locator: "github:not a host:octo/smoke#1" },
    { locator: 7 },
    { repoPath: "octo/smoke" },
    null,
    "octo/smoke#1",
  ];
  const file = join(stateDirectory, "ui", "ui-state.v2.json");
  mkdirSync(join(stateDirectory, "ui"), { recursive: true });
  const session = { tabs, activeTab: ghe };
  const saved = JSON.stringify({
    version: 2,
    global: { theme: "dark" },
    prs: { [dotcom]: { path: "a.ts" } },
    sessions: { [instanceKey(undefined)]: session },
    touched: {},
    sessionTouched: {},
  });
  writeFileSync(file, saved);
  const { base } = await startAlone(t, fakeGitHub(t, {}));
  // A tab of a server purr doesn't have says which that is.
  const elsewhere = prScopes(onGhe, SMOKE, { several: true, unserved: true });
  assert.equal(elsewhere?.repo.unserved, true, "nothing is read under it");
  assert.equal(elsewhere?.repo.label, `octo/smoke · ${onGhe}`);
  const read = async () =>
    await jsonOf<{ global: unknown; prs: unknown; session: Record<string, unknown> }>(
      await fetch(`${base}/api/ui-state`),
    );
  const answer = await read();
  assert.deepEqual(answer.session, {
    tabs: [
      { ...first, host: "github.com", scopes: scopesOf("octo", "smoke") },
      { locator: ghe, host: onGhe, scopes: elsewhere },
      { locator: dotcom, host: "github.com", scopes: scopesOf("octo", "smoke") },
      ...tabs.slice(3),
    ],
    activeTab: ghe,
  });
  assert.deepEqual(
    [answer.global, answer.prs],
    [{ theme: "dark" }, { [dotcom]: { path: "a.ts" } }],
  );
  assert.equal(readFileSync(file, "utf8"), saved, "nothing on disk changes");

  // A strip that isn't a list of tabs is answered as it is.
  writeFileSync(file, saved.replace(JSON.stringify(tabs), '"none"'));
  assert.equal((await read()).session.tabs, "none");
});

void test("a ref names its server, on every answer that carries one", async (t) => {
  const two = await startTwoEngines(t);
  for (const host of HOSTS) {
    const locator = two.locator(host);
    const url = `https://${host}/octo/smoke/pull/1`;
    const answers = [
      await post(`${two.base}/api/pr/open`, { ref: locator }),
      await post(`${two.base}/api/prs/resolve`, { text: url }),
      await askIdentities(two.base, [locator]),
      await askActivity(two.base, [locator]),
      await fetch(`${two.pr[host]}/session`),
    ];
    for (const res of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time
      const text = JSON.stringify(await jsonOf(res));
      assert.ok(text.includes(`{"host":"${host}","locator":"${locator}"`), `${res.url}: ${text}`);
    }
  }
  assert.ok(two.gh[DOTCOM].requests().every((request) => !queryOf(request).includes(GHE)));
  await two.close();
});
