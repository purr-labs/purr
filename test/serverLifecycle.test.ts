// What a server does as it starts and stops, seen from outside it: when its port answers, what
// it asks GitHub for on its own, and what it leaves behind once closed.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { Worker } from "node:worker_threads";
import { prApiPath, type BootPayload } from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { EventBroker } from "../src/events.ts";
import { HighlightService } from "../src/highlightService.ts";
import { githubServer, slotOf } from "../src/hostSource.ts";
import { launchWeb } from "../src/launch.ts";
import { MoveService } from "../src/moveService.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import { pollerOf, startServer, type PurrServer, type StartServerOptions } from "../src/server.ts";
import { ownerFileFor } from "../src/state.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  connecting,
  githubWithPr1,
  heldAccount,
  launched,
  ownDirectories,
  seedPr1,
} from "./helpers/launchedWeb.ts";
import { eventually, queryOf } from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";

const HOST = "github.com";
/** How long to wait for what the server does on its own: long, for a busy machine. */
const PATIENCE_MS = 20_000;
const PR_1 = { owner: "octo", repo: "smoke", number: 1 };
const OCTOCAT = { host: HOST, userId: "U_octocat", login: "octocat" };

/**
 * The timers started through the globals from now on, until the test ends. `quiet` waits on a
 * timer of its own, which is not among them.
 */
const watchTimers = (t: TestContext) => {
  const real = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const intervals = new Set<unknown>();
  const timeouts = new Set<unknown>();
  let armed: string[] = [];
  const setInterval = (...args: Parameters<typeof real.setInterval>) => {
    const timer = real.setInterval(...args);
    intervals.add(timer);
    return timer;
  };
  const setTimeout = (...[run, ms, ...args]: Parameters<typeof real.setTimeout>) => {
    const timer = real.setTimeout(() => {
      timeouts.delete(timer);
      run(...args);
    }, ms);
    timeouts.add(timer);
    armed.push(new Error(`a timeout of ${ms} ms`).stack ?? "");
    return timer;
  };
  // Either clear ends either kind of timer.
  const forget = (timer: unknown): void => {
    intervals.delete(timer);
    timeouts.delete(timer);
  };
  Object.assign(globalThis, {
    setInterval: Object.assign(setInterval, real.setInterval),
    setTimeout: Object.assign(setTimeout, real.setTimeout),
    clearInterval: (timer: Parameters<typeof real.clearInterval>[0]) => {
      forget(timer);
      real.clearInterval(timer);
    },
    clearTimeout: (timer: Parameters<typeof real.clearTimeout>[0]) => {
      forget(timer);
      real.clearTimeout(timer);
    },
  });
  t.after(() => Object.assign(globalThis, real));
  return {
    /** Repeating timers still running. */
    intervals: () => intervals.size,
    /** Timeouts neither fired nor cleared yet. */
    timeouts: () => timeouts.size,
    /** Waits `ms`, and answers where each timeout started meanwhile was started from. */
    quiet: async (ms: number): Promise<string[]> => {
      armed = [];
      await new Promise<void>((resolve) => real.setTimeout(resolve, ms));
      return armed;
    },
  };
};

const start = async (
  t: TestContext,
  gh: FakeGitHub,
  options: Partial<StartServerOptions> = {},
): Promise<{ server: PurrServer; base: string; pr: string; close: () => Promise<void> }> => {
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    identities: gh.identities,
    ...options,
  });
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closed ??= new Promise((resolve) => server.close(() => resolve())));
  t.after(close);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  return { server, base, pr: `${base}${prApiPath({ locator: builtLocator(HOST, PR_1) })}`, close };
};

/** Waits until a server answers on `port`. */
const listeningOn = async (port: number): Promise<void> => {
  const deadline = Date.now() + PATIENCE_MS;
  // oxlint-disable-next-line no-await-in-loop -- one try at a time
  while ((await connecting(port)) !== "connected") {
    assert.ok(Date.now() < deadline, "timed out waiting for a server that listens");
    // oxlint-disable-next-line no-await-in-loop -- one try at a time
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/**
 * A free port below the range systems hand out for port 0, so no other server a test starts
 * meanwhile is given it.
 */
const freePort = async (): Promise<number> => {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const probe = createServer();
    // oxlint-disable-next-line no-await-in-loop -- one port is tried at a time
    const free = await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
};

const named = (gh: FakeGitHub, operation: string): FakeRecordedRequest[] =>
  gh.requests().filter((request) => queryOf(request).includes(`query ${operation}(`));

/** The conversation comments GitHub was sent: the PR and the text of each. */
const commentsPosted = (gh: FakeGitHub): unknown[] =>
  gh
    .requests()
    .filter((request) => queryOf(request).includes("addComment("))
    .map(({ body }) =>
      typeof body === "object" && body !== null && "variables" in body ? body.variables : body,
    );

void test("the server answers while an account check is still open", async (t) => {
  ownDirectories(t);
  const account = heldAccount();
  t.after(account.settle);
  const port = await freePort();
  let started = false;
  const starting = start(t, fakeGitHub(t, account.options), { port }).then((server) => {
    started = true;
    return server;
  });
  await account.asked;
  await listeningOn(port);

  // What asks no account is answered; what does waits for it, and so does whoever started purr.
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/whitespace-mode`)).status, 200);
  let booted = false;
  const booting = fetch(`${base}/api/boot`).then((res) => {
    booted = true;
    return res;
  });
  // One with a body waits as well: that it was read in full is no client gone.
  const written = fetch(`${base}/api/usage`, {
    method: "PUT",
    body: JSON.stringify({ optOut: true }),
    signal: AbortSignal.timeout(PATIENCE_MS),
  });
  assert.equal((await fetch(`${base}/api/ui-state`)).status, 200);
  assert.deepEqual([booted, started], [false, false]);

  account.settle();
  assert.equal((await starting).base, base);
  assert.equal((await written).status, 200);
  const boot = await booting;
  assert.equal(boot.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const { state, login } = (await boot.json()) as BootPayload;
  assert.deepEqual({ state, login }, { state: "signed-in", login: OCTOCAT.login });
});

void test("startup work runs once: queued comments, launch target, first poll", async (t) => {
  const stateDirectory = ownDirectories(t);
  const { headOid } = seedPr1(t, stateDirectory);
  // PR 1's comment has two triggers, the startup sweep and the launch taking the PR; PR 2's,
  // which nothing opens, has the sweep alone.
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "Queued on PR 1" },
    OCTOCAT,
    stateDirectory,
  );
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "Queued on PR 2" },
    OCTOCAT,
    stateDirectory,
  );
  const account = heldAccount();
  const gh = githubWithPr1(t, headOid, account.options);
  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );

  const starting = start(t, gh, { launchTarget: "octo/smoke#1" });
  await account.asked;
  account.settle();
  const { base, pr, close } = await starting;

  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
  const boot = (await (await fetch(`${base}/api/boot`)).json()) as BootPayload;
  assert.equal(boot.initialPr?.locator, builtLocator(HOST, PR_1));
  // The tab the launch opens joins the PR the server is already opening.
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await eventually(
    () =>
      loadOutbox("octo/smoke", 1, stateDirectory) === null &&
      loadOutbox("octo/smoke", 2, stateDirectory) === null,
    "both queued comments posted",
    PATIENCE_MS,
  );
  await eventually(
    () => named(gh, "PurrPullRequestStatus").length > 0,
    "the first poll",
    PATIENCE_MS,
  );
  // Closing waits for the work the server admitted, so nothing is counted too early.
  await close();
  await gh.idle();

  assert.deepEqual(
    commentsPosted(gh).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    [
      { subjectId: "PR_smoke1", body: "Queued on PR 1" },
      { subjectId: "PR_smoke2", body: "Queued on PR 2" },
    ],
  );
  assert.equal(named(gh, "PurrPullRequest").length, 1, "PR 1 is read once to open it");
  assert.equal(named(gh, "PurrPullRequestStatus").length, 1, "and polled once");
});

void test("a start that fails once it listens ends all it began, and sends nothing", async (t) => {
  const stateDirectory = ownDirectories(t);
  const { headOid } = seedPr1(t, stateDirectory);
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "Queued on PR 2" },
    OCTOCAT,
    stateDirectory,
  );
  const gh = githubWithPr1(t, headOid);
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const highlightService = new HighlightService();
  t.after(() => highlightService.stop());
  const moveService = new MoveService({ scope: createDisposerScope() });
  t.after(() => moveService.terminate());
  const kept = [
    t.mock.method(storage, "dispose").mock,
    t.mock.method(highlightService, "stop").mock,
    t.mock.method(moveService, "terminate").mock,
  ];
  const ownerFile = ownerFileFor("octo/smoke", 1, HOST);
  let owned = false;
  const port = await freePort();
  await assert.rejects(
    start(t, gh, {
      port,
      storage,
      highlightService,
      moveService,
      initial: PR_1,
      openFn: () => {
        owned = existsSync(ownerFile);
        throw new Error("no such pull request");
      },
    }),
    /no such pull request/,
  );
  assert.equal(await connecting(port), "ECONNREFUSED");
  assert.deepEqual([owned, existsSync(ownerFile)], [true, false], "the PR is let go");
  assert.deepEqual(commentsPosted(gh), []);
  assert.ok(loadOutbox("octo/smoke", 2, stateDirectory) !== null);
  const ended = kept.map((end) => end.callCount());
  assert.deepEqual(ended, [0, 0, 0], "what the caller gave is its own to end");
});

/** The worker threads the test's servers have made, and those of them that still run. */
const watchWorkers = (t: TestContext) => {
  // Every service unrefs a worker as it makes it.
  const { mock } = t.mock.method(Worker.prototype, "unref");
  const made = (): Worker[] => [
    ...new Set(
      mock.calls.flatMap(({ this: worker }) => (worker instanceof Worker ? [worker] : [])),
    ),
  ];
  // An ended worker has no thread.
  const running = (): Worker[] => made().filter(({ threadId }) => threadId !== -1);
  return { made: () => made().length, running: () => running().length };
};

void test("a launch that can't listen leaves none of its workers running", async (t) => {
  ownDirectories(t);
  const workers = watchWorkers(t);
  const gh = fakeGitHub(t);
  const first = await launched(t, { servers: [githubServer(HOST, () => gh)] });
  await first.opened;
  const before = { made: workers.made(), running: workers.running() };
  const second = launchWeb({
    servers: [githubServer(HOST, () => assert.fail("no server is read"))],
    asked: null,
    port: Number(new URL(first.address).port),
  });
  await assert.rejects(second, /EADDRINUSE|in use/);
  assert.ok(workers.made() > before.made, "its workers were warmed");
  await eventually(() => workers.running() === before.running, "its workers gone", PATIENCE_MS);
});

void test("a launch that fails leaves nothing of it running", async (t) => {
  const stateDirectory = ownDirectories(t);
  // The clones' sweep is scheduled as for a user, unless the launch fails.
  withEnv(t, { PURR_GC: undefined });
  const { headOid } = seedPr1(t, stateDirectory);
  const gh = githubWithPr1(t, headOid);
  const timers = watchTimers(t);
  const workers = watchWorkers(t);
  const contextClosed = t.mock.method(gh.scope, "dispose").mock;
  const ownerFile = ownerFileFor("octo/smoke", 1, HOST);
  const opening = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<never>();
  const { github, connectivity, account, identities } = gh;
  const openFn = async (): Promise<never> => {
    opening.resolve();
    return await answer.promise;
  };
  const { address, opened } = await launched(t, {
    servers: [slotOf({ github, connectivity, account, identities, openFn })],
    asked: { target: "octo/smoke#1" },
  });
  await opening.promise;
  assert.ok(existsSync(ownerFile), "the PR is this purr's while it opens");
  const stream = await openEvents(address, { window: "w1" });
  answer.reject(new Error("Pull request octo/smoke#1 not found"));

  await assert.rejects(opened, { message: "Pull request octo/smoke#1 not found" });
  assert.equal(await connecting(Number(new URL(address).port)), "ECONNREFUSED");
  assert.ok(!existsSync(ownerFile), "its lock is let go");
  assert.equal(contextClosed.callCount(), 1);
  assert.ok(workers.made() > 0);
  await eventually(() => workers.running() === 0, "its workers gone", PATIENCE_MS);
  assert.deepEqual([timers.intervals(), timers.timeouts()], [0, 0]);
  await stream.ended;
});

void test("closing releases every lock and leaves no timer or stream", async (t) => {
  const stateDirectory = ownDirectories(t);
  const pollMs = 50;
  // A Viewed push waits far longer than the test takes from its mark to the close.
  withEnv(t, { PURR_POLL_INTERVAL_MS: String(pollMs), PURR_VIEWED_DEBOUNCE_MS: "5000" });
  const { baseOid, headOid } = seedPr1(t, stateDirectory);
  const gh = githubWithPr1(t, headOid);
  const timers = watchTimers(t);
  const owners = createPrOwners();
  const eventBroker = new EventBroker();
  const first = await start(t, gh, { owners, eventBroker });
  const stream = await openEvents(first.base, { window: "w1" });
  assert.equal((await fetch(`${first.pr}/session`)).status, 200);
  const polls = (): number => named(gh, "PurrPullRequestStatus").length;
  // The first poll comes with the open; the second is the timer's.
  await eventually(() => polls() >= 2, "PR 1 polled on its timer", PATIENCE_MS);
  assert.deepEqual(owners.held(), ["octo/smoke#1"]);
  assert.equal(eventBroker.heartbeatCount, 1);
  assert.ok(timers.intervals() >= 2, "the poll and the stream's heartbeat repeat while it serves");

  // The file's Viewed mark now waits to be sent to GitHub.
  const marked = await fetch(`${first.pr}/marks/batch`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({
      mode: "shown",
      scope: "head",
      expectedBase: baseOid,
      expectedHead: headOid,
      changes: [{ path: "file.txt", side: "RIGHT", start: 2, end: 2, on: true }],
    }),
  });
  assert.equal(marked.status, 200, await marked.clone().text());

  const stopMerges = t.mock.method(first.server.mergeOps, "stop");
  await first.close();
  assert.equal(stopMerges.mock.callCount(), 1, "the merges left unsettled are followed no more");
  assert.ok(
    !gh.requests().some((request) => queryOf(request).includes("markFileAsViewed(")),
    "a push still waiting goes with the server",
  );
  assert.deepEqual(owners.held(), []);
  assert.equal(eventBroker.heartbeatCount, 0);
  assert.equal(eventBroker.connectionCount, 0);
  assert.equal(timers.intervals(), 0, "no repeating timer outlives the server");
  await stream.ended;
  await gh.idle();
  const requestsAtClose = gh.requests().length;
  const started = await timers.quiet(5 * pollMs);
  assert.deepEqual(started, [], "a closed server starts no timeout");
  assert.equal(timers.timeouts(), 0, "and has none left to fire");
  assert.equal(gh.requests().length, requestsAtClose, "a closed server asks GitHub for nothing");
  // What the server's own scope holds, its listeners among it, went with it.
  const authTold = t.mock.method(eventBroker, "publishAuthChanged");
  await gh.account.switchUser("gho_hubot", { id: "U_hubot", login: "hubot" });
  assert.equal(gh.account.identities().length, 2, "a second identity is stored");
  assert.equal(authTold.mock.callCount(), 0, "a closed server hears of no account change");

  const second = await start(t, githubWithPr1(t, headOid));
  const reopened = await fetch(`${second.pr}/session`);
  assert.equal(reopened.status, 200, await reopened.clone().text());
});

void test("a PR that cannot be let go does not keep a closing server from ending", async (t) => {
  const stateDirectory = ownDirectories(t);
  const { headOid } = seedPr1(t, stateDirectory);
  const owners = createPrOwners();
  const { pr, close } = await start(t, githubWithPr1(t, headOid), { owners });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  assert.deepEqual(owners.held(), ["octo/smoke#1"]);
  // Its owner file is a directory now: the release that removes it fails.
  const owner = ownerFileFor("octo/smoke", 1, HOST);
  rmSync(owner);
  mkdirSync(owner);
  const logged = t.mock.method(console, "error", () => {});

  // Its failure is told, and left to nobody: an unhandled rejection would fail the test.
  await close();
  assert.ok(
    logged.mock.calls.some(
      ({ arguments: [line] }) => line === "purr: releasing octo/smoke#1 failed",
    ),
  );
});

void test("closing the only host's server frees its locks, also when each step of its engine fails", async (t) => {
  const stateDirectory = ownDirectories(t);
  const { headOid } = seedPr1(t, stateDirectory);
  const owners = createPrOwners();
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  const stuck = (): never => {
    throw new Error("still in use");
  };
  const addUser = storage.addUser.bind(storage);
  t.mock.method(storage, "addUser", (...[user]: Parameters<typeof addUser>) => {
    const remove = addUser(user);
    return () => {
      remove();
      stuck();
    };
  });
  const storageEnds = t.mock.method(storage, "dispose").mock;
  const { server, pr, close } = await start(t, githubWithPr1(t, headOid), { owners, storage });
  const poller = pollerOf(server);
  assert.ok(poller);
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const stop = poller.stop.bind(poller);
  t.mock.method(poller, "stop", () => {
    stop();
    stuck();
  });
  const logged = t.mock.method(console, "error", () => {});

  await close();
  assert.deepEqual(owners.held(), []);
  assert.equal(storageEnds.callCount(), 1, "what ends after the engine ends too");
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [line, host] }): unknown => [line, host]),
    [
      ["purr: %s could not stop", HOST],
      ["purr: %s could not close", HOST],
      ["purr: %s could not let go of its clones", "AI"],
      ["purr: %s could not let go of its clones", HOST],
    ],
  );
});

void test("closing stops the polling at once, while an answer is still being written", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t);
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<null>();
  // Registered before the server's own close, which waits for the answer: a failed assertion is
  // then reported as itself, not as a close that never ends.
  t.after(() => answer.resolve(null));
  t.mock.method(gh.github, "currentRepoOrNull", () => {
    asked.resolve();
    return answer.promise;
  });
  const { server, base, close } = await start(t, gh);
  const poller = pollerOf(server);
  assert.ok(poller);
  const stopPolling = t.mock.method(poller, "stop");
  let answered = false;
  const boot = fetch(`${base}/api/boot`).then((res) => {
    answered = true;
    return res.status;
  });
  await asked.promise;

  const closed = close();
  assert.equal(stopPolling.mock.callCount(), 1);
  assert.equal(answered, false, "its answer is still open");

  answer.resolve(null);
  assert.equal(await boot, 200);
  await closed;
});

/** `owners`, with how many of the listeners added through each way in are still there. */
const countingListeners = (owners: PrOwners) => {
  const live = { ofHosts: 0, ofAll: 0 };
  const counted =
    <L>(way: keyof typeof live, add: (listener: L) => () => void) =>
    (listener: L): (() => void) => {
      const remove = add(listener);
      live[way] += 1;
      let there = true;
      return () => {
        remove();
        if (there) live[way] -= 1;
        there = false;
      };
    };
  const counting: PrOwners = {
    ...owners,
    onRelease: counted("ofAll", (listener) => owners.onRelease(listener)),
    forHost: (host) => {
      const ofHost = owners.forHost(host);
      return {
        ...ofHost,
        onAcquire: counted("ofHosts", (listener) => ofHost.onAcquire(listener)),
        onRelease: counted("ofHosts", (listener) => ofHost.onRelease(listener)),
      };
    },
  };
  return { owners: counting, live };
};

void test("a closed server's engine follows the ownership of its host's PRs no more", async (t) => {
  ownDirectories(t);
  const { owners, live } = countingListeners(createPrOwners());
  const { close } = await start(t, fakeGitHub(t), { owners });
  assert.equal(live.ofHosts, 2, "it follows what is taken and what is let go");
  await close();
  assert.equal(live.ofHosts, 0);
});

void test("what a closed server had once hears of no released change", async (t) => {
  ownDirectories(t);
  const { owners, live } = countingListeners(createPrOwners());
  const { close } = await start(t, fakeGitHub(t), { owners });
  assert.ok(live.ofAll > 0, "the server itself follows what is let go");
  await close();
  assert.equal(live.ofAll, 0);
});
