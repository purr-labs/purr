// What a server does as it starts and stops, seen from outside it: when its port answers, what
// it asks GitHub for on its own, and what it leaves behind once closed.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { prApiPath, type BootPayload } from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { EventBroker } from "../src/events.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import { pollerOf, startServer, type PurrServer, type StartServerOptions } from "../src/server.ts";
import { ownerFileFor } from "../src/state.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  answerReviews,
  eventually,
  prReadAnswer,
  queryOf,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";
import { commitFile, initRepo } from "./helpers/prServer.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

const HOST = "github.com";
/** How long to wait for what the server does on its own: long, for a busy machine. */
const PATIENCE_MS = 20_000;
const PR_1 = { owner: "octo", repo: "smoke", number: 1 };
const OCTOCAT = { host: HOST, userId: "U_octocat", login: "octocat" };

/** A state directory and a cache of the test's own, used by every server it starts. */
const ownDirectories = (t: TestContext): string => {
  const root = tmpDir(t, "purr-lifecycle-");
  const stateDirectory = join(root, "state");
  withEnv(t, { PURR_STATE_DIR: stateDirectory, PURR_CACHE_DIR: join(root, "cache") });
  return stateDirectory;
};

/** `octo/smoke#1` on a scratch origin, its clone known to the state in `stateDirectory`. */
const seedPr1 = (t: TestContext, stateDirectory: string): { baseOid: string; headOid: string } => {
  const repoPath = initRepo(t, "purr-lifecycle-repo-");
  const base = commitFile(repoPath, "file.txt", "line1\n", "base");
  const head = commitFile(repoPath, "file.txt", "line1\nline2\n", "head");
  const push = (oid: string, ref: string): void => {
    execFileSync("git", ["-C", repoPath, "push", "-qf", "origin", `${oid}:${ref}`]);
  };
  push(base.oid, "refs/heads/main");
  push(head.oid, "refs/pull/1/head");
  writeStateFile(stateDirectory, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath,
  });
  return { baseOid: base.oid, headOid: head.oid };
};

/** A GitHub that answers every read of PR 1, however often it is asked. */
const githubWithPr1 = (
  t: TestContext,
  headOid: string,
  options?: FakeGitHubOptions,
): FakeGitHub => {
  const gh = fakeGitHub(t, options);
  answerReviews(gh);
  gh.respondAlways("PurrPullRequest", prReadAnswer(1, headOid));
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, headOid));
  return gh;
};

/** An account whose check with GitHub stays unanswered until `settle`. */
const heldAccount = () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const options: FakeGitHubOptions = {
    fingerprintKnown: false,
    fetchViewer: async () => {
      asked.resolve();
      await answer.promise;
      return { id: OCTOCAT.userId, login: OCTOCAT.login };
    },
  };
  return { options, asked: asked.promise, settle: () => answer.resolve() };
};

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
    open: false,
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

/** What connecting to `port` answers: `connected`, or the error's code. */
const connecting = (port: number): Promise<string> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });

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

void test("the server listens only after the account check has settled", async (t) => {
  ownDirectories(t);
  const account = heldAccount();
  const port = await freePort();
  const starting = start(t, fakeGitHub(t, account.options), { port });
  await account.asked;

  // A server started later, with nothing to wait for, is up: the first would be too by now.
  const other = await start(t, fakeGitHub(t));
  assert.equal((await fetch(`${other.base}/api/boot`)).status, 200);
  assert.equal(await connecting(port), "ECONNREFUSED");

  account.settle();
  const { base } = await starting;
  assert.equal(base, `http://127.0.0.1:${port}`);
  const boot = await fetch(`${base}/api/boot`);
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
