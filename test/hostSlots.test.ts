// The servers purr is configured with while they load: purr listens before any is ready, each
// comes by itself, and what a server does on its own begins once, however late it is. First the
// slots alone, then a server of two hosts, one of them held up or failing.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { formatLaunchLine } from "../src/cliLines.ts";
import { createDeepener } from "../src/deepen.ts";
import { createEngine } from "../src/engine.ts";
import {
  createHostSlots,
  HostFailedError,
  HostsClosedError,
  type HostDescriptor,
  type HostSlots,
  type SlotEngine,
  type SlotSource,
} from "../src/hostSlots.ts";
import { slotOf, type HostSource } from "../src/hostSource.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { providerCapabilities } from "../src/providers/capabilities.ts";
import {
  identitiesOf,
  sessionIdentitiesOf,
  slotsOf,
  startServerWith,
  type PurrServer,
} from "../src/server.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./helpers/fakeGitHub.ts";
import { eventually, hubot, pullRequest, queryOf } from "./helpers/multiAccountServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  checkTokensOf,
  engineOn,
  githubOn,
  HOSTS,
  startTwoEngines,
  type Host,
  type TwoEngines,
} from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
const SMOKE = { owner: "octo", repo: "smoke", number: 1 };
const ACCOUNT = "x-purr-account";
/** What a server does by itself takes long on a busy machine. */
const PATIENCE_MS = 20_000;

// The slots alone ----------------------------------------------------------------------------

const descriptorOf = (host: string): HostDescriptor => ({
  host,
  webOrigin: `https://${host}`,
  capabilities: providerCapabilities(host),
});

/** An engine that answers nothing, and notes in `ended` how it is ended. */
const bareEngine = (host: string, ended: string[] = []): SlotEngine => ({
  host,
  openTarget: () => assert.fail("asked"),
  noteOpen: () => {},
  activity: () => ({}),
  identity: () => assert.fail("asked"),
  presence: () => {},
  whitespaceModeChanged: () => {},
  usageAccounts: () => [],
  close: () => void ended.push(`${host} close`),
  detach: () => void ended.push(`${host} detach`),
});

/** A source whose every attempt is settled by the test, in turn. */
const heldSource = (host: string) => {
  const attempts: PromiseWithResolvers<SlotEngine>[] = [];
  const signals: AbortSignal[] = [];
  const source: SlotSource = {
    descriptor: descriptorOf(host),
    make: (signal) => {
      const attempt = Promise.withResolvers<SlotEngine>();
      attempts.push(attempt);
      signals.push(signal);
      return attempt.promise;
    },
  };
  return { source, attempts, signals };
};

/** Lets what is settled already be heard of. */
const heard = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

void test("slots answer by name, in order, and name the only one when one is configured", async () => {
  const [dotcom, ghe] = [heldSource(DOTCOM), heldSource(GHE)];
  const both = createHostSlots([ghe.source, dotcom.source]);
  assert.deepEqual(both.names(), [GHE, DOTCOM]);
  assert.equal(both.only(), undefined, "no host stands for several");
  assert.deepEqual(
    [both.serves("GHE.example.com"), both.serves("elsewhere.example")],
    [true, false],
  );
  assert.equal(both.descriptor(GHE), ghe.source.descriptor, "before anything is loaded");
  for (const asked of [
    () => both.descriptor("elsewhere.example"),
    () => both.phaseOf("elsewhere.example"),
    () => both.retry("elsewhere.example"),
  ]) {
    assert.throws(asked, /no host elsewhere\.example is served/);
  }
  await assert.rejects(both.whenReady("elsewhere.example"), /no host elsewhere\.example is served/);
  await both.settled();

  both.load();
  const engine = bareEngine(DOTCOM);
  dotcom.attempts[0]?.resolve(engine);
  assert.equal(await both.whenReady(DOTCOM), engine);
  assert.deepEqual(both.ready(), [engine]);
  assert.equal(both.only(), undefined, "one that is ready is not the only one");
  assert.equal(createHostSlots([ghe.source]).only(), GHE);
});

void test("slots refuse two servers of one name, however it is spelled, and none at all", () => {
  const of = (...hosts: string[]) => createHostSlots(hosts.map((host) => heldSource(host).source));
  assert.throws(() => of(DOTCOM, "GitHub.com"), /github\.com is served twice/);
  assert.throws(() => of(GHE, `${GHE}:443`), /twice/);
  assert.throws(() => of(), /no host is served/);
  assert.deepEqual(of("GHE.example.com").names(), [GHE]);
});

void test("nothing is made before the slots are loaded, and then each server once", () => {
  const [dotcom, ghe] = [heldSource(DOTCOM), heldSource(GHE)];
  const slots = createHostSlots([dotcom.source, ghe.source]);
  void slots.whenReady(GHE);
  assert.deepEqual([dotcom.attempts.length, ghe.attempts.length], [0, 0]);
  slots.load();
  assert.deepEqual([dotcom.attempts.length, ghe.attempts.length], [1, 1]);
});

void test("a slot tells its phases, to its listeners before whoever waits for it", async (t) => {
  t.mock.method(console, "error", () => {});
  const [dotcom, ghe] = [heldSource(DOTCOM), heldSource(GHE)];
  const slots = createHostSlots([dotcom.source, ghe.source]);
  const told: string[] = [];
  slots.onChange(() => {
    throw new Error("a listener that fails keeps no other from hearing");
  });
  const stop = slots.onChange((host) => told.push(`${host} ${slots.phaseOf(host).phase}`));
  slots.load();
  const waiting = slots.whenReady(GHE).then(() => told.push("waited"));
  assert.throws(() => slots.retry(GHE), /ghe\.example\.com is loading/);
  ghe.attempts[0]?.resolve(bareEngine(GHE));
  await waiting;
  assert.throws(() => slots.retry(GHE), /ghe\.example\.com is ready/);

  dotcom.attempts[0]?.reject(new Error("settings unreadable"));
  await assert.rejects(slots.whenReady(DOTCOM), (error: unknown) => {
    assert.ok(error instanceof HostFailedError);
    assert.deepEqual([error.code, error.host], ["host-failed", DOTCOM]);
    return /settings unreadable/.test(error.message);
  });
  assert.deepEqual(slots.phaseOf(DOTCOM), { phase: "failed", error: "settings unreadable" });
  await assert.rejects(slots.whenReady(DOTCOM), HostFailedError, "also who asks later");

  slots.retry(DOTCOM);
  const later = slots.whenReady(DOTCOM);
  const engine = bareEngine(DOTCOM);
  dotcom.attempts[1]?.resolve(engine);
  assert.equal(await later, engine);
  assert.deepEqual(told, [
    `${GHE} ready`,
    "waited",
    `${DOTCOM} failed`,
    `${DOTCOM} loading`,
    `${DOTCOM} ready`,
  ]);
  stop();
});

void test("who stops waiting for a server is let go, and the server still loads", async () => {
  const ghe = heldSource(GHE);
  const slots = createHostSlots([ghe.source]);
  slots.load();
  const client = new AbortController();
  const [gone, waiting] = [slots.whenReady(GHE, client.signal), slots.whenReady(GHE)];
  client.abort(new Error("hung up"));
  await assert.rejects(gone, /hung up/);
  await assert.rejects(slots.whenReady(GHE, client.signal), /hung up/, "one gone before it asked");
  assert.equal(ghe.signals[0]?.aborted, false);
  const engine = bareEngine(GHE);
  ghe.attempts[0]?.resolve(engine);
  assert.equal(await waiting, engine);
});

void test("closed slots reject who waits, end what is made late, and try nothing again", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const ended: string[] = [];
  const held = ["ready.example", "late.example", "failed.example", "failing.example"].map(
    heldSource,
  );
  const [ready, late, failed, failing] = held;
  assert.ok(ready && late && failed && failing);
  const slots = createHostSlots(held.map(({ source }) => source));
  slots.load();
  const engine = bareEngine("ready.example", ended);
  ready.attempts[0]?.resolve(engine);
  failed.attempts[0]?.reject(new Error("no"));
  await heard();
  logged.mock.resetCalls();
  const waiting = slots.whenReady("late.example");

  slots.close();
  await assert.rejects(waiting, HostsClosedError);
  await assert.rejects(slots.whenReady("late.example"), HostsClosedError);
  assert.equal(late.signals[0]?.aborted, true);
  late.attempts[0]?.resolve(bareEngine("late.example", ended));
  failing.attempts[0]?.reject(new Error("purr is closing"));
  await heard();
  assert.deepEqual(ended, ["late.example close", "late.example detach"]);
  assert.deepEqual(slots.ready(), [engine], "its caller ends what was ready");
  assert.throws(() => slots.retry("failed.example"), HostsClosedError);
  assert.equal(logged.mock.callCount(), 0, "what closing cut short is no failure");
});

// A server of two hosts ----------------------------------------------------------------------

/** A gate the sources of a test wait behind. */
const createGate = () => {
  const asked = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  /** `source`, filling its slot once the gate opens. `heedless`: also when nobody waits for it. */
  const behind = (source: HostSource, { heedless = false } = {}): HostSource => ({
    descriptor: source.descriptor,
    deepen: source.deepen,
    make: async (signal, shared) => {
      asked.resolve();
      await opened.promise;
      return await source.make(heedless ? new AbortController().signal : signal, shared);
    },
  });
  return { asked: asked.promise, open: () => opened.resolve(), behind };
};

/** Two hosts, the Enterprise server's slot filled only once `open` is called. */
const startWithGheHeld = async (
  t: TestContext,
  options: Parameters<typeof startTwoEngines>[1] & { heedless?: boolean } = {},
) => {
  const gate = createGate();
  t.after(gate.open);
  const { heedless = false, ...rest } = options;
  const two = await startTwoEngines(t, {
    ...rest,
    source: (host, source) => (host === GHE ? gate.behind(source, { heedless }) : source),
  });
  const slots = slotsOf(two.server);
  assert.ok(slots);
  await slots.whenReady(DOTCOM);
  await gate.asked;
  assert.equal(slots.phaseOf(GHE).phase, "loading");
  const open = async (): Promise<void> => {
    gate.open();
    await slots.whenReady(GHE);
  };
  return { two, slots, open, letGo: gate.open };
};

/** The signals of the requests that come to wait for `host` from now on. */
const waitersOf = (t: TestContext, slots: HostSlots, host: Host) => {
  const { mock } = t.mock.method(slots, "whenReady");
  const signals = (): (AbortSignal | undefined)[] =>
    mock.calls.flatMap(({ arguments: [asked, signal] }) => (asked === host ? [signal] : []));
  const arrived = (count: number): Promise<void> =>
    eventually(() => signals().length >= count, `${count} requests waiting for ${host}`);
  return { arrived, signals };
};

const bodyOf = async (res: Response): Promise<Record<string, unknown>> => {
  const body: unknown = await res.json();
  assert.ok(typeof body === "object" && body !== null);
  return { ...body };
};

const post = (url: string, body: unknown, method = "POST"): Promise<Response> =>
  fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL,
    },
    body: JSON.stringify(body),
  });

/** Whether `promise` has settled by now. */
const settledBy = (promise: Promise<unknown>) => {
  let settled = false;
  const note = (): void => void (settled = true);
  promise.then(note, note);
  return () => settled;
};

/** Queues a conversation comment on `octo/smoke#<number>` of `host`, as an earlier run left it. */
const queueOn = (host: Host, number: number, by = "octocat"): void => {
  const owner = { host, userId: `U_${by}`, login: by };
  const body = `queued by ${by} on ${number}`;
  const entry = { kind: "conversation", body } as const;
  addEntry("octo/smoke", number, `PR_smoke${number}`, entry, owner, storageRoot("state", host));
};

const stillQueued = (host: Host, number: number): boolean =>
  loadOutbox("octo/smoke", number, storageRoot("state", host)) !== null;

const acceptComments = (gh: FakeGitHub): void =>
  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "IC_new" } } } } }),
  );

/** The queued comments `gh` was sent, by their text. */
const commentsSent = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .map(queryOf)
    .flatMap((query) =>
      query.includes("addComment(") ? [/queued by \w+ on \d/.exec(query)?.[0] ?? query] : [],
    )
    .toSorted();

/** A server of both hosts over plain fakes, which open no session. */
const startPlain = async (
  t: TestContext,
  github: Partial<Record<Host, FakeGitHubOptions>>,
  sourceOf: (host: Host, source: HostSource) => HostSource = (_host, source) => source,
) => {
  const fakes = new Map(
    HOSTS.map((host) => [host, fakeGitHub(t, { host, defaultDeny: true, ...github[host] })]),
  );
  const ghOf = (host: Host): FakeGitHub => {
    const gh = fakes.get(host);
    assert.ok(gh);
    return gh;
  };
  const servers = HOSTS.map((host) => {
    const { github: client, connectivity, account, identities } = ghOf(host);
    return sourceOf(
      host,
      slotOf({ github: client, connectivity, account, identities, reachRefresh: false }),
    );
  });
  return { ghOf, servers };
};

const ownDirectories = (t: TestContext): void => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-slots-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-slots-cache-"),
    PURR_POLL_INTERVAL_MS: "600000",
  });
};

const closing = (t: TestContext, server: PurrServer): (() => Promise<void>) => {
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closed ??= new Promise((resolve) => server.close(() => resolve())));
  t.after(close);
  return close;
};

void test("a request on a PR waits for its own server only", async (t) => {
  const { two, slots, open } = await startWithGheHeld(t);
  const { arrived } = waitersOf(t, slots, GHE);
  const read = fetch(`${two.pr[GHE]}/session`);
  // A body read in full is no client gone.
  const write = post(`${two.pr[GHE]}/reviewed`, { file: "file.txt", reviewed: true });
  const settled = [settledBy(read), settledBy(write)];
  await arrived(2);
  assert.equal((await fetch(`${two.pr[DOTCOM]}/session`)).status, 200);
  assert.equal((await post(`${two.pr[DOTCOM]}/refresh`, {})).status, 200);
  assert.deepEqual(
    settled.map((is) => is()),
    [false, false],
  );
  assert.deepEqual(two.gh[GHE].requests(), []);

  await open();
  const answer = await read;
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get(ACCOUNT), two.gh[GHE].account.revision(), "as its own account");
  const written = await write;
  assert.notEqual(written.status, 503, await written.text());
  await two.close();
});

void test("a server's PRs are named in full while it loads", async (t) => {
  const { two, open } = await startWithGheHeld(t);
  const named = async (): Promise<unknown> => {
    const res = await post(`${two.base}/api/prs/resolve`, {
      text: `https://${GHE}/octo/smoke/pull/1`,
    });
    return (await bodyOf(res)).ref;
  };
  const loading = await named();
  assert.ok(typeof loading === "object" && loading !== null && "capabilities" in loading);
  assert.ok("locator" in loading && loading.locator === two.locator(GHE));
  await open();
  assert.deepEqual(loading, await named(), "as once it is ready");
  await two.close();
});

void test("a log line about a PR names its server when purr has several", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const two = await startTwoEngines(t, {
    top: () => {
      queueOn(GHE, 2);
      // The server's own registry of owners, for what it logs.
      return { owners: undefined };
    },
    engine: (_host, gh) => {
      acceptComments(gh);
      return {};
    },
  });
  await eventually(() => !stillQueued(GHE, 2), "the queue", PATIENCE_MS);
  assert.equal((await fetch(`${two.pr[GHE]}/session`)).status, 200);
  // Its owner file can't be removed: letting go of the PR fails.
  const owner = two.fileOf(GHE, ".owner.json");
  rmSync(owner, { force: true });
  mkdirSync(owner);
  await two.close();
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [line] }): unknown => line),
    [`purr: releasing ${GHE}/octo/smoke#1 failed`],
  );
});

/** The read of `octo/smoke#<number>` that lists every commit the origin has of it. */
const readWithCommits = (
  two: TwoEngines,
  number: number,
  more: { totalCommits?: number; commitsEndCursor?: string } = {},
): string => {
  const range = `${two.baseOid}..${two.head}`;
  const oids = builderGit("-C", two.originOf(GHE), "rev-list", "--reverse", range).split("\n");
  return rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    baseRefName: "main",
    headRefOid: two.head,
    state: "OPEN",
    commits: oids.map((oid) => ({ oid })),
    ...more,
  });
};

/** What a server says while it opens `octo/smoke#1` of the Enterprise server, each line once. */
const saidOpening = async (
  t: TestContext,
  hosts: readonly Host[],
  prepare: (two: TwoEngines, gh: FakeGitHub) => void,
  count: number,
  options: Parameters<typeof startTwoEngines>[1] = {},
): Promise<string[]> => {
  const said: string[] = [];
  for (const method of ["error", "log"] as const) {
    t.mock.method(console, method, (line: unknown) => void said.push(String(line)));
  }
  const two = await startTwoEngines(t, { ...options, hosts });
  prepare(two, two.gh[GHE]);
  said.length = 0;
  await two.open(GHE);
  const lines = (): string[] => [...new Set(said)].toSorted();
  await eventually(() => lines().length >= count, `${count} lines`);
  await two.close();
  return lines();
};

for (const [hosts, name] of [
  [HOSTS, `${GHE}/octo/smoke#1`],
  [[GHE], "octo/smoke#1"],
] as const) {
  const served = hosts.length === 1 ? "one server" : "two servers";

  void test(`lines about loading the rest of a PR name it as ${name} with ${served}`, async (t) => {
    const said = await saidOpening(
      t,
      hosts,
      (two, gh) => {
        gh.respondAlways(
          "query PurrPullRequest(",
          readWithCommits(two, 1, { totalCommits: 100, commitsEndCursor: "MORE_COMMITS" }),
        );
        const pageInfo = { hasNextPage: true, endCursor: "MORE_CHECKS" };
        gh.respondAlways(
          "commits(first:100,after:$endCursor)",
          pullRequest({ commits: { pageInfo, nodes: [] } }),
        );
        gh.respondAlways("MORE_COMMITS", "!error:no more commits");
        gh.respondAlways("MORE_CHECKS", "!error:no more checks");
      },
      2,
    );
    assert.deepEqual(
      said.map((line) => line.replace(/: [^:]*$/, "")),
      [
        `purr: loading remaining PR commits failed for ${name}`,
        `purr: loading remaining per-commit checks failed for ${name}`,
      ],
    );
  });

  void test(`lines about migrating a PR's drafts name it as ${name} with ${served}`, async (t) => {
    const draft = { path: "a.ts", line: 1, side: "RIGHT", body: "a draft" };
    const legacy = { approved: {}, drafts: [{ id: "d1", ...draft }], reviewBody: "overall" };
    const pending = (nodes: unknown[]): string =>
      pullRequest({ id: "PR_smoke1", reviews: { nodes } });
    const opened = async (prepare: (gh: FakeGitHub) => void, count: number): Promise<string[]> =>
      await saidOpening(
        t,
        hosts,
        (two, gh) => {
          mkdirSync(dirname(two.fileOf(GHE, ".json")), { recursive: true });
          writeFileSync(two.fileOf(GHE, ".json"), JSON.stringify(legacy));
          prepare(gh);
        },
        count,
      );

    const refused = await opened((gh) => {
      gh.respondAlways("reviews(states:[PENDING]", "!error:no reviews");
    }, 1);
    assert.deepEqual(refused, [
      `could not migrate local drafts for ${name} (kept locally): no reviews`,
    ]);

    const joined = await opened((gh) => {
      gh.respondAlways("reviews(states:[PENDING]", pending([{ id: "PRR_live", body: "" }]));
      gh.respondAlways(
        "updatePullRequestReview(",
        "!error:Could not edit a review with a missing body",
      );
      gh.respondAlways(
        "addPullRequestReviewThread(",
        JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T1" } } } }),
      );
    }, 2);
    assert.deepEqual(joined, [
      `could not carry the saved review body onto the existing pending review (${name})`,
      `migrated 1 local drafts to a GitHub pending review (${name})`,
    ]);
  });
}

void test("a line about a merge base that is refused names the PR's server", async (t) => {
  withEnv(t, { PURR_HISTORY: "on-demand" });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const two = await startTwoEngines(t, {
    engine: (_host, { github }) => ({ deepen: createDeepener({ github, scope }) }),
  });
  const gh = two.gh[GHE];
  const mergeBaseIs = (sha: string): void =>
    gh.respondAlways("compare/", JSON.stringify({ merge_base_commit: { sha } }));
  mergeBaseIs(two.baseOid);
  gh.respondAlways("query PurrPullRequest(", readWithCommits(two, 1));
  await two.open(GHE);
  // main moves on, and the clone has its new tip: no merge base of a PR that is not on it.
  const origin = two.originOf(GHE);
  const tree = `${two.baseOid}^{tree}`;
  const tip = builderGit("-C", origin, "commit-tree", tree, "-p", two.baseOid, "-m", "later");
  builderGit("-C", origin, "update-ref", "refs/heads/main", tip);
  builderGit("-C", two.cloneOf(GHE), "fetch", "-q", "--depth=2", "origin", "main");
  mergeBaseIs(tip);
  gh.respondAlways("query PurrPullRequest(", readWithCommits(two, 2));
  const logged = t.mock.method(console, "error", () => {});

  assert.equal((await fetch(`${two.prUrl(GHE, 2)}/session`)).status, 200);
  const lines = logged.mock.calls.map(({ arguments: [line] }) => String(line));
  assert.match(
    lines.find((line) => line.includes("is not an ancestor of")) ?? lines.join("; "),
    / for ghe\.example\.com\/octo\/smoke#2 \(their common ancestor /,
  );
  await two.close();
});

void test("a client that hangs up while it waits for a server leaves nothing waiting", async (t) => {
  const { two, slots, open } = await startWithGheHeld(t);
  const { arrived, signals } = waitersOf(t, slots, GHE);
  const logged = t.mock.method(console, "error", () => {});
  const client = new AbortController();
  const read = fetch(`${two.pr[GHE]}/session`, { signal: client.signal });
  await arrived(1);
  client.abort();
  await assert.rejects(read);
  await eventually(() => signals()[0]?.aborted === true, "the server to hear of it");
  await open();
  await fetch(`${two.base}/api/ui-state`);
  assert.deepEqual(two.gh[GHE].requests(), [], "its PR is not opened for nobody");
  assert.equal(logged.mock.callCount(), 0);
  logged.mock.restore();
  await two.close();
});

void test("a server's startup work runs once, however late, for every account that can act", async (t) => {
  ownDirectories(t);
  const gate = createGate();
  t.after(gate.open);
  const begun: string[] = [];
  const { ghOf, servers } = await startPlain(t, { [GHE]: { others: [hubot] } }, (host, source) => {
    const noted: HostSource = {
      descriptor: source.descriptor,
      make: async (signal, shared) => {
        const engine = await source.make(signal, shared);
        return {
          ...engine,
          prepareLaunch: (launch) => {
            begun.push(`${host} prepareLaunch`);
            return engine.prepareLaunch(launch);
          },
          start: () => {
            begun.push(`${host} start`);
            engine.start();
          },
          listening: () => {
            begun.push(`${host} listening`);
            engine.listening();
          },
        };
      },
    };
    return host === GHE ? gate.behind(noted) : noted;
  });
  for (const host of HOSTS) acceptComments(ghOf(host));
  queueOn(DOTCOM, 1);
  queueOn(GHE, 1);
  queueOn(GHE, 2, hubot.login);
  const { server } = await startServerWith({ port: 0, servers });
  const close = closing(t, server);
  await eventually(() => !stillQueued(DOTCOM, 1), "the ready server's queue", PATIENCE_MS);
  await gate.asked;
  assert.deepEqual(ghOf(GHE).requests(), [], "nothing is sent for one that is loading");
  assert.deepEqual([stillQueued(GHE, 1), stillQueued(GHE, 2)], [true, true]);

  const slots = slotsOf(server);
  assert.ok(slots);
  gate.open();
  await slots.whenReady(GHE);
  await eventually(
    () => !stillQueued(GHE, 1) && !stillQueued(GHE, 2),
    "the late server's queue",
    PATIENCE_MS,
  );
  // Closing waits for the work the server admitted, so nothing is counted too early.
  await close();
  await ghOf(GHE).idle();
  assert.deepEqual(commentsSent(ghOf(DOTCOM)), ["queued by octocat on 1"]);
  assert.deepEqual(commentsSent(ghOf(GHE)), ["queued by hubot on 2", "queued by octocat on 1"]);
  const asHubot = ghOf(GHE).requestsAs(hubot.login).map(queryOf);
  assert.ok(asHubot.some((query) => query.includes("queued by hubot on 2")));
  assert.deepEqual(
    begun,
    HOSTS.flatMap((host) => [`${host} prepareLaunch`, `${host} start`, `${host} listening`]),
  );
});

void test("nothing is sent when the port can't be bound", async (t) => {
  ownDirectories(t);
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => taken.close());
  const address = taken.address();
  assert.ok(address !== null && typeof address === "object");
  let made = 0;
  const { ghOf, servers } = await startPlain(t, {}, (_host, source) => ({
    descriptor: source.descriptor,
    make: (signal, shared) => {
      made += 1;
      return source.make(signal, shared);
    },
  }));
  for (const host of HOSTS) {
    acceptComments(ghOf(host));
    queueOn(host, 1);
  }
  for (const some of [servers, servers.slice(0, 1)]) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time
    await assert.rejects(
      startServerWith({ port: address.port, servers: some }),
      /EADDRINUSE|in use/,
    );
  }
  await heard();
  assert.equal(made, 0, "no account is even asked for");
  for (const host of HOSTS) {
    assert.deepEqual(ghOf(host).requests(), []);
    assert.ok(stillQueued(host, 1), "and the comment is still queued");
  }
});

/** The Enterprise server from attempts of its own: the first fails, each has a new account. */
const failingFirst = (t: TestContext) => {
  const attempts: FakeGitHub[] = [];
  const ended: number[] = [];
  let head = "";
  const source = (host: Host, given: HostSource): HostSource => {
    if (host !== GHE) return given;
    return {
      descriptor: given.descriptor,
      make: async (signal, shared) => {
        const gh = githubOn(t, GHE, head);
        acceptComments(gh);
        const at = attempts.push(gh);
        gh.scope.add(() => ended.push(at));
        const root = dirname(process.env.PURR_STATE_DIR ?? "");
        try {
          if (at === 1) throw new Error("settings unreadable");
          return await createEngine(engineOn(root, GHE, gh), shared, signal);
        } catch (error) {
          gh.scope.dispose();
          throw error;
        }
      },
    };
  };
  return { source, attempts, ended, setHead: (oid: string) => void (head = oid) };
};

const failedSlot = async (two: TwoEngines) => {
  const slots = slotsOf(two.server);
  assert.ok(slots);
  await slots.whenReady(DOTCOM);
  await assert.rejects(slots.whenReady(GHE), HostFailedError);
  return slots;
};

void test("a server that could not start is 503 host-failed, and the others work", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { source } = failingFirst(t);
  const two = await startTwoEngines(t, { source });
  await failedSlot(two);
  for (const res of [
    await fetch(`${two.pr[GHE]}/session`),
    await post(`${two.pr[GHE]}/refresh`, {}),
  ]) {
    assert.equal(res.status, 503);
    assert.equal(res.headers.get(ACCOUNT), null);
    const { code, host, error } = await bodyOf(res);
    assert.deepEqual([code, host], ["host-failed", GHE]);
    assert.match(String(error), /settings unreadable/);
  }
  assert.equal((await fetch(`${two.pr[DOTCOM]}/session`)).status, 200);
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [, host] }) => host),
    [GHE],
    "told once, not at each request",
  );
  logged.mock.restore();
  await two.close();
});

void test("a launch on a server that could not start is told, and purr serves the others", async (t) => {
  t.mock.method(console, "error", () => {});
  const { source } = failingFirst(t);
  const top = () => ({ launchTarget: builtLocator(GHE, SMOKE) });
  const two = await startTwoEngines(t, { source, top });
  const outcome = await two.opened;
  assert.deepEqual(outcome, { kind: "host-failed", host: GHE, error: "settings unreadable" });
  assert.match(
    formatLaunchLine(outcome),
    /ghe\.example\.com could not be started: settings unreadable/,
  );
  assert.equal((await fetch(`${two.pr[DOTCOM]}/session`)).status, 200);
  await two.close();
});

void test("Try again makes a new account and engine, and closes the failed ones", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { source, attempts, ended, setHead } = failingFirst(t);
  const top = () => {
    queueOn(GHE, 2);
    return {};
  };
  const two = await startTwoEngines(t, { source, top });
  setHead(two.head);
  const slots = await failedSlot(two);
  logged.mock.restore();
  assert.deepEqual(ended, [1], "the failed attempt's context is closed");
  assert.ok(stillQueued(GHE, 2));

  slots.retry(GHE);
  assert.throws(() => slots.retry(GHE), /is loading/, "one attempt at a time");
  assert.equal((await fetch(`${two.pr[GHE]}/session`)).status, 200);
  assert.equal(attempts.length, 2);
  const [failed, second] = attempts;
  assert.ok(failed && second);
  assert.equal(identitiesOf(two.server, GHE), second.identities);
  await eventually(() => !stillQueued(GHE, 2), "the queue", PATIENCE_MS);
  await second.idle();
  assert.deepEqual(commentsSent(second), ["queued by octocat on 2"], "its work began, once");
  assert.deepEqual(failed.requests(), []);
  assert.deepEqual(ended, [1]);
  checkTokensOf(GHE, second);
  await two.close();
  assert.deepEqual(ended, [1, 2]);
});

void test("a ready-made context fills its slot once: trying it again is refused", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  ownDirectories(t);
  const { servers } = await startPlain(t, {}, (host, source) => {
    if (host !== GHE) return source;
    const { github, connectivity, account } = fakeGitHub(t, { host });
    const other = fakeGitHub(t, { host }).identities;
    return slotOf({ github, connectivity, account, identities: other });
  });
  const { server } = await startServerWith({ port: 0, servers });
  closing(t, server);
  const slots = slotsOf(server);
  assert.ok(slots);
  await assert.rejects(slots.whenReady(GHE), /must be built over the server's account/);
  slots.retry(GHE);
  await assert.rejects(slots.whenReady(GHE), /can't be tried again: restart purr/);
  assert.equal(logged.mock.callCount(), 2);
});

for (const heedless of [false, true]) {
  const how = heedless ? "one whose start can't be cut short" : "one whose start is cut short";
  void test(`closing purr rejects who waits, and closes a server that is ready later (${how})`, async (t) => {
    const { two, slots, letGo } = await startWithGheHeld(t, {
      heedless,
      top: () => {
        queueOn(GHE, 2);
        return {};
      },
    });
    let ended = 0;
    two.gh[GHE].scope.add(() => (ended += 1));
    assert.equal((await fetch(`${two.pr[DOTCOM]}/session`)).status, 200);
    const lock = two.fileOf(DOTCOM, ".owner.json");
    assert.ok(existsSync(lock));

    const { arrived } = waitersOf(t, slots, GHE);
    const waiting = fetch(`${two.pr[GHE]}/session`, { keepalive: false });
    await arrived(1);
    const close = two.close();
    const refused = await waiting;
    assert.equal(refused.status, 503);
    assert.match(String((await bodyOf(refused)).error), /closing/);
    await assert.rejects(slots.whenReady(GHE), HostsClosedError);
    await close;
    assert.ok(!existsSync(lock), "no lock is left");

    letGo();
    await eventually(() => ended > 0, "the late server's end");
    await heard();
    assert.equal(ended, 1);
    assert.deepEqual(
      slots.ready().map(({ host }) => host),
      [DOTCOM],
    );
    assert.deepEqual(two.gh[GHE].requests(), [], "it sent nothing");
    assert.ok(stillQueued(GHE, 2));
    assert.ok(!existsSync(two.fileOf(GHE, ".owner.json")));
  });
}

void test("a server that is ready late follows the whitespace mode and the tabs of now", async (t) => {
  ownDirectories(t);
  const gate = createGate();
  t.after(gate.open);
  const { ghOf, servers } = await startPlain(t, { [GHE]: { others: [hubot] } }, (host, source) =>
    host === GHE ? gate.behind(source) : source,
  );
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const users: string[] = [];
  const addUser = storage.addUser.bind(storage);
  t.mock.method(storage, "addUser", (...[user]: Parameters<typeof addUser>) => {
    users.push(user.host);
    return addUser(user);
  });
  // A hint counts for an identity in use: hubot's is.
  const inUse = ghOf(GHE).identities.contextFor({ userId: hubot.userId });
  await inUse.account.ready;
  const { server } = await startServerWith({ port: 0, servers, storage });
  closing(t, server);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  await gate.asked;
  const slots = slotsOf(server);
  assert.ok(slots);
  await slots.whenReady(DOTCOM);
  assert.deepEqual(users, ["AI", DOTCOM]);

  const locator = builtLocator(GHE, SMOKE);
  const show = async (seq: number, acting: Record<string, string>): Promise<void> => {
    const body = { window: "w1", seq, prs: [locator], acting };
    assert.equal((await post(`${base}/api/presence`, body, "PUT")).status, 200);
  };
  await show(1, {});
  await show(2, { [locator]: builtIdentityKey(GHE, hubot.userId) });
  const mode = await post(`${base}/api/whitespace-mode`, { mode: "hidden" }, "PUT");
  assert.equal(mode.status, 200);
  t.after(() => post(`${base}/api/whitespace-mode`, { mode: "shown" }, "PUT").catch(() => {}));

  gate.open();
  await slots.whenReady(GHE);
  assert.deepEqual(users, ["AI", DOTCOM, GHE], "its clones are protected");
  assert.equal(sessionIdentitiesOf(server, GHE)?.contextOf(SMOKE), inUse, "the tab's identity");
  assert.deepEqual(await bodyOf(await fetch(`${base}/api/whitespace-mode`)), { mode: "hidden" });
});

void test("with two servers, one of them loading, purr does not act as if there were one", async (t) => {
  const { two, open } = await startWithGheHeld(t);
  const { base, server } = two;
  const refusals = async (): Promise<unknown[]> => {
    const answers = [
      await fetch(`${base}/api/boot`),
      await fetch(`${base}/api/auth`),
      await fetch(`${base}/api/user/octocat`),
      await fetch(`${base}/api/storage/clone/octo/smoke`),
      await post(`${base}/api/pr/open`, { ref: "octo/smoke#1" }),
      await post(`${base}/api/prs/resolve`, { text: "octo/smoke#1" }),
      await fetch(`${base}/api/prs/identity?refs=${encodeURIComponent("octo/smoke#1")}`),
      await fetch(`${base}/api/ui-state`),
    ];
    return await Promise.all(
      answers.map(async (res) => {
        const { code, refusal, identities } = await bodyOf(res);
        return [res.status, code ?? refusal ?? identities, res.headers.get(ACCOUNT)];
      }),
    );
  };
  const loading = await refusals();
  assert.deepEqual(loading, [
    ...Array.from({ length: 4 }, () => [501, "several-hosts", null]),
    [400, undefined, null],
    [200, "unresolved", null],
    [200, {}, null],
    [200, undefined, null],
  ]);
  assert.throws(() => server.mergeOps, /several hosts/);

  // A tab batch is answered for the server that is ready, and asked again soon for the other.
  const both = encodeURIComponent(`${two.locator(DOTCOM)},${two.locator(GHE)}`);
  const batch = await bodyOf(await fetch(`${base}/api/prs/identity?prs=${both}`));
  assert.deepEqual(Object.keys(batch.identities ?? {}), [two.locator(DOTCOM)]);
  assert.deepEqual(batch.remote, { status: "error", remaining: null });
  assert.equal(typeof batch.nextAttemptAt, "string");
  const activity = await bodyOf(await fetch(`${base}/api/activity?prs=${both}`));
  assert.deepEqual(Object.keys(activity), [two.locator(DOTCOM)]);
  assert.equal((await fetch(`${base}/api/usage`)).status, 200);

  await open();
  assert.deepEqual(await refusals(), loading, "nor once both are ready");
  await two.close();
});
