// The engines of two hosts in one process, made with no server: each hears of its own host's
// PRs only, though both watch the one registry of who owns what, and ending one leaves the other.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ClonePayload } from "@purr/api-types";
import { createDeviceFlow } from "../src/account/deviceFlow.ts";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createChangeOperations } from "../src/changeOperations.ts";
import { createChangeServices } from "../src/changeServices.ts";
import { clonePlaces } from "../src/cloneLayout.ts";
import { createDeepener } from "../src/deepen.ts";
import {
  createEngine,
  type Engine,
  type EngineOptions,
  type SharedServices,
} from "../src/engine.ts";
import { EventBroker } from "../src/events.ts";
import type { GitHub } from "../src/github.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { MoveService } from "../src/moveService.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { changeKey, githubChangeRef, type ChangeRef } from "../src/providers/dispatch.ts";
import { createStorageJanitor, type StorageUser } from "../src/storage.ts";
import { noConversations } from "./helpers/fakeAi.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { tmpDir } from "./helpers/tmp.ts";

const GHE = "ghe.example.com";
/** The PR both hosts have one of, by the same name. */
const PR = { owner: "octo", repo: "smoke", number: 1 };
const onGitHub = githubChangeRef("github.com", PR);
const onGhe = githubChangeRef(GHE, PR);

/** What the process has once, as the server makes it. */
const sharedServices = (t: TestContext, storage?: SharedServices["storage"]): SharedServices => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const events = new EventBroker();
  t.after(() => events.close());
  const highlight = new HighlightService({ scope, poolSize: 1 });
  t.after(() => highlight.stop());
  const moves = new MoveService({ scope });
  t.after(() => moves.terminate());
  return {
    owners,
    events,
    moves,
    services: createChangeServices({
      moves,
      highlight,
      highlightSides: createHighlightSides(highlight, undefined, { scope }),
      aheadSides: createHighlightSides(highlight, undefined, { scope }),
      artifacts: createArtifactService({ scope }),
      insightFor: () => assert.fail("a package was looked up"),
      scope,
    }),
    conversations: noConversations(),
    operations: createChangeOperations({ owners, scope, unresolved: () => false }),
    storage,
    deepenerFor: undefined,
    localSubjects: {},
    prLabel: (host, { owner, repo, number }) => `${host}/${owner}/${repo}#${number}`,
    logPrefix: (host) => `${host}/`,
    several: () => true,
    launchChanged: () => {},
  };
};

/** What an engine reads `gh`'s GitHub with. */
const ofFake = ({ github, connectivity, account, identities }: FakeGitHub) => ({
  github,
  connectivity,
  account,
  identities,
});

/** An engine for `host`, the PRs it was told are let go, and its calls that end something. */
const engineFor = async (
  t: TestContext,
  host: string,
  shared: SharedServices,
  options: Partial<EngineOptions> = {},
) => {
  const gh = fakeGitHub(t, { host });
  const engine: Engine = await createEngine(
    {
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      identities: gh.identities,
      reachRefresh: false,
      ...options,
    },
    shared,
  );
  t.after(() => {
    engine.close();
    engine.detach();
  });
  const dropped: string[] = [];
  const { sessions, poller, mergeOps } = engine.test;
  const drop = sessions.drop.bind(sessions);
  t.mock.method(sessions, "drop", (ref: typeof PR) => {
    dropped.push(`${ref.owner}/${ref.repo}#${ref.number}`);
    return drop(ref);
  });
  return {
    engine,
    gh,
    dropped,
    pollerStops: t.mock.method(poller, "stop").mock,
    mergeStops: t.mock.method(mergeOps, "stop").mock,
    mergeStarts: t.mock.method(mergeOps, "start").mock,
  };
};

/** A whole clone, as the downloads describe it. */
const FULL: Omit<ClonePayload, "repo"> = {
  state: "full",
  progress: null,
  error: null,
  failure: null,
  bytes: 0,
  remoteBytes: null,
  finishing: false,
  updatedAt: null,
};

const ownDirectories = (t: TestContext): void => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-engines-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-engines-cache-"),
  });
};

const twoHosts = async (t: TestContext) => {
  ownDirectories(t);
  const shared = sharedServices(t);
  const github = await engineFor(t, "github.com", shared);
  const ghe = await engineFor(t, GHE, shared);
  /** The PRs the windows were told a publication of, once for each engine that told them. */
  const published: string[] = [];
  t.mock.method(shared.events, "publishReviewPublished", (change: ChangeRef) => {
    published.push(changeKey(change));
  });
  /** Takes `change`, publishes on it and lets it go. */
  const takeAndRelease = async (change: ChangeRef): Promise<void> => {
    const ledger = await shared.owners.acquireChange(change);
    await ledger.publish({ install: () => {} });
    await shared.owners.release(changeKey(change));
  };
  return { published, github, ghe, takeAndRelease };
};

void test("two engines hear only their own host's PRs, whose names both hosts have", async (t) => {
  const { published, github, ghe, takeAndRelease } = await twoHosts(t);
  await takeAndRelease(onGhe);
  assert.deepEqual(published, [changeKey(onGhe)], "told once, by the engine of its host");
  assert.deepEqual([github.dropped, ghe.dropped], [[], ["octo/smoke#1"]]);

  await takeAndRelease(onGitHub);
  assert.deepEqual([github.dropped, ghe.dropped], [["octo/smoke#1"], ["octo/smoke#1"]]);
});

void test("an engine that never started closes once, and leaves the other running", async (t) => {
  const { published, github, ghe, takeAndRelease } = await twoHosts(t);

  github.engine.close();
  github.engine.close();
  assert.equal(github.pollerStops.callCount(), 1);
  assert.equal(github.mergeStops.callCount(), 1);
  assert.equal(ghe.pollerStops.callCount(), 0);
  assert.equal(ghe.mergeStops.callCount(), 0);

  // The PRs are released after the engine closes: it follows them until it is detached.
  await takeAndRelease(onGitHub);
  assert.deepEqual(github.dropped, ["octo/smoke#1"]);
  github.engine.detach();
  published.length = 0;
  await takeAndRelease(onGitHub);
  await takeAndRelease(onGhe);
  assert.deepEqual(published, [changeKey(onGhe)]);
  assert.deepEqual([github.dropped, ghe.dropped], [["octo/smoke#1"], ["octo/smoke#1"]]);
});

void test("each step of an engine's close runs, also after one that keeps failing", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  ownDirectories(t);
  const deepen = createDeepener({
    github: fakeGitHub(t).github,
    scope: createDisposerScope(),
  });
  let unfollowed = 0;
  const onComplete = deepen.onComplete.bind(deepen);
  t.mock.method(deepen, "onComplete", (listener: Parameters<typeof onComplete>[0]) => {
    const stopFollowing = onComplete(listener);
    return () => {
      unfollowed += 1;
      stopFollowing();
    };
  });
  const signIn = createDeviceFlow({ account: fakeGitHub(t).account });
  const signInEnds = t.mock.method(signIn, "dispose").mock;
  const { engine, gh, pollerStops, mergeStops } = await engineFor(t, GHE, sharedServices(t), {
    deepen,
    deviceFlow: signIn,
  });
  const stillPolling = new Error("still polling");
  const stillDownloading = new Error("still downloading");
  pollerStops.mockImplementation(() => {
    throw stillPolling;
  });
  const downloadStops = t.mock.method(deepen, "stopAll", () => {
    throw stillDownloading;
  }).mock;
  const scopeEnds = t.mock.method(gh.scope, "dispose").mock;

  assert.throws(() => engine.close(), stillPolling, "the first failure is the caller's");
  assert.deepEqual(
    [signInEnds, scopeEnds, downloadStops, mergeStops].map((step) => step.callCount()),
    [1, 1, 1, 1],
  );
  assert.equal(unfollowed, 1);
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [, host, error] }) => [host, error]),
    [[GHE, stillDownloading]],
    "and any other is logged",
  );
  engine.close();
  assert.equal(downloadStops.callCount(), 1, "a second close does nothing");
});

void test("stopping an engine ends its polling and leaves its merges to its close", async (t) => {
  const { github } = await twoHosts(t);
  github.engine.start();

  github.engine.stop();
  assert.equal(github.pollerStops.callCount(), 1);
  assert.equal(github.mergeStops.callCount(), 0);
  github.engine.close();
  assert.equal(github.mergeStops.callCount(), 1);
});

void test("an engine's clones are left alone until its PRs are let go, and no longer", async (t) => {
  ownDirectories(t);
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const users = new Set<StorageUser>();
  const addUser = storage.addUser.bind(storage);
  t.mock.method(storage, "addUser", (user: StorageUser) => {
    const remove = addUser(user);
    users.add(user);
    return () => {
      users.delete(user);
      remove();
    };
  });
  const { engine } = await engineFor(t, GHE, sharedServices(t, storage));
  // Its session of the PR is open, or being opened, all along.
  t.mock.method(engine.test.sessions, "openRefs", () => [PR]);
  const clone = clonePlaces({ host: GHE, owner: PR.owner, repo: PR.repo }).usual;
  const leftAlone = (): boolean => [...users].some((user) => user.protectedDirs().has(clone));

  assert.ok(leftAlone());
  engine.stop();
  engine.close();
  assert.ok(leftAlone(), "the PR is let go only after the engine closes");
  engine.detach();
  assert.equal(users.size, 0);
});

void test("an engine and its downloads are one user of the clones, for its own host's alone", async (t) => {
  ownDirectories(t);
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  const added = t.mock.method(storage, "addUser").mock;
  const shared = sharedServices(t, storage);
  const described: string[] = [];
  /** Downloads into the clone `dir`, which describe any clone they are asked about. */
  const downloadsInto = (host: string, dir: string) => ({
    ...createDeepener({ github: fakeGitHub(t, { host }).github, scope: createDisposerScope() }),
    activeDirs: () => new Set([dir]),
    state: async (asked: string, repo: string): Promise<ClonePayload> => {
      described.push(`${host} ${repo}`);
      return { ...FULL, repo };
    },
  });
  const cloneOn = (host: string): string =>
    clonePlaces({ host, owner: PR.owner, repo: PR.repo }).usual;
  for (const host of ["github.com", GHE]) {
    await engineFor(t, host, shared, { deepen: downloadsInto(host, cloneOn(host)) });
  }

  const users = added.calls.map(({ arguments: [user] }) => user);
  assert.equal(users.length, 2, "one for each engine");
  assert.deepEqual(
    users.map((user) => [...user.protectedDirs()]),
    [[cloneOn("github.com")], [cloneOn(GHE)]],
  );
  const id = { host: GHE, owner: PR.owner, repo: PR.repo };
  const states = users.map((user) => user.cloneState?.(cloneOn(GHE), id));
  assert.equal(states[0], undefined, "another host's clone is not its to describe");
  assert.equal((await states[1])?.state, "full");
  assert.deepEqual(described, [`${GHE} octo/smoke`]);
});

void test("an engine that can't be made leaves nothing behind, and what it was given to its caller", async (t) => {
  ownDirectories(t);
  const storage = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => storage.dispose());
  let users = 0;
  t.mock.method(storage, "addUser", () => {
    users += 1;
    return () => void (users -= 1);
  });
  const shared = sharedServices(t, storage);
  const gh = fakeGitHub(t, { host: GHE });
  const deepen = createDeepener({ github: gh.github, scope: createDisposerScope() });
  let following = 0;
  t.mock.method(deepen, "onComplete", () => {
    following += 1;
    return () => void (following -= 1);
  });
  const given = [t.mock.method(gh.scope, "dispose"), t.mock.method(deepen, "stopAll")];
  const heard = t.mock.method(shared.events, "publishReviewPublished").mock;
  let held: number[] = [];
  const onRetired = gh.identities.onRetired.bind(gh.identities);
  t.mock.method(gh.identities, "onRetired", (...[listener]: Parameters<typeof onRetired>) => {
    // Once it follows the PRs and the clones: one of the last things done as an engine is made.
    held = [users, following];
    if (users > 0) throw new Error("no more");
    return onRetired(listener);
  });
  await assert.rejects(engineFor(t, GHE, shared, { ...ofFake(gh), deepen }), /no more/);
  assert.deepEqual(held, [1, 1]);
  assert.deepEqual([users, following], [0, 0]);
  const ledger = await shared.owners.forHost(GHE).acquire("octo/smoke", 1);
  await ledger.publish({ install: () => {} });
  assert.equal(heard.callCount(), 0, "it hears of no PR");
  assert.deepEqual(
    given.map(({ mock }) => mock.callCount()),
    [0, 0],
  );
});

void test("an engine whose account is still being read is given up at once", async (t) => {
  ownDirectories(t);
  const gh = fakeGitHub(t, {
    host: GHE,
    fingerprintKnown: false,
    fetchViewer: () => new Promise(() => {}),
  });
  const giving = new AbortController();
  const making = createEngine(
    { ...ofFake(gh), reachRefresh: false },
    sharedServices(t),
    giving.signal,
  );
  giving.abort(new Error("purr is closing"));
  await assert.rejects(making, /purr is closing/);
});

void test("an engine that closed starts nothing", async (t) => {
  ownDirectories(t);
  const { engine, gh, mergeStarts } = await engineFor(t, "github.com", sharedServices(t), {
    reachRefresh: true,
  });
  const followed = t.mock.method(gh.connectivity, "onTransition");
  const refreshed = t.mock.method(gh.identities, "onCreated");

  engine.close();
  engine.start();
  engine.listening();
  assert.equal(followed.mock.callCount(), 0, "no replay waits for the connection");
  assert.equal(refreshed.mock.callCount(), 0, "no reach refresh follows the identities");
  assert.equal(mergeStarts.callCount(), 0);
});

const CANONICAL = JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } });

/**
 * An engine launched on `1` while signed out, and the sign-in its pending launch waits for.
 * Its client outlives it, as one its caller made may; `answer` is what that says `1` is.
 */
const launchedSignedOut = async (t: TestContext, answer: () => Promise<void>) => {
  ownDirectories(t);
  withEnv(t, { GH_REPO: "octo/smoke" });
  const made = fakeGitHub(t);
  made.respondAlways("PurrCanonicalRepository", CANONICAL);
  made.respondAlways("PurrPullRequest", rawPrResponse({ number: 1 }));
  await made.account.signOut();
  const asked = t.mock.fn(async (...args: Parameters<GitHub["pullRequest"]>) => {
    await answer();
    return await made.github.pullRequest(...args);
  });
  const github: GitHub = { ...made.github, scope: createDisposerScope(), pullRequest: asked };
  const { account, connectivity } = made;
  let followers = 0;
  const onChange = account.onChange.bind(account);
  t.mock.method(account, "onChange", (listener: Parameters<typeof onChange>[0]) => {
    followers += 1;
    const unfollow = onChange(listener);
    return () => {
      followers -= 1;
      unfollow();
    };
  });
  const { engine } = await engineFor(t, "github.com", sharedServices(t), {
    github,
    account,
    connectivity,
    identities: undefined,
  });
  await engine.prepareLaunch({ initial: null, target: "1", error: null });
  const signIn = async (): Promise<void> => {
    await account.useGh(null);
    await account.switchUser("token_A", { id: "U_A", login: "userA" });
    account.advance(60_000);
    await account.lease();
    // What a sign-in sets going has run by then.
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { engine, asked: asked.mock, signIn, followers: () => followers };
};

void test("a launch still pending when its engine closes is never resolved", async (t) => {
  for (const closes of [false, true]) {
    const launched = await launchedSignedOut(t, () => Promise.resolve());
    const { engine, asked, signIn } = launched;
    if (closes) {
      engine.close();
      engine.detach();
      assert.equal(launched.followers(), 0, "nothing follows the account");
    }
    await signIn();
    assert.equal(asked.callCount() === 0, closes);
    // A page's launch still being answered as the engine closed asks for the launch's PR too.
    if (closes) {
      engine.lookUpForPage();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(asked.callCount() === 0, closes);
  }
});

void test("a launch being resolved when its engine closes opens nothing", async (t) => {
  for (const closes of [false, true]) {
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const { engine, asked, signIn } = await launchedSignedOut(t, () => answered);
    const opens = t.mock.method(engine.test.sessions, "open", () =>
      Promise.reject(new Error("not opened here")),
    ).mock;
    await signIn();
    assert.ok(asked.callCount() > 0);
    if (closes) engine.close();
    answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(opens.callCount(), closes ? 0 : 1);
  }
});

void test("a launch whose engine ends while its identity is chosen opens nothing", async (t) => {
  const opened = t.mock.fn(() => Promise.reject(new Error("not opened here")));
  let endedBeforeOpen = 0;
  // Every turn from the launch's start until its PR is opened, for either way an engine ends.
  for (const end of ["stop", "close"] as const) {
    ownDirectories(t);
    const shared = sharedServices(t);
    for (let turns = 0, reached = false; !reached; turns += 1) {
      assert.ok(turns < 500, "the launch opens its PR");
      const { engine } = await engineFor(t, "github.com", shared, { openFn: opened });
      const opens = t.mock.method(engine.test.sessions, "open").mock;
      await engine.prepareLaunch({ initial: null, target: "octo/smoke#1", error: null });
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      reached = opens.callCount() > 0;
      engine[end]();
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (reached) continue;
      endedBeforeOpen += 1;
      assert.equal(opens.callCount(), 0, `${end} after ${turns} turns`);
      assert.deepEqual(shared.owners.held(), []);
    }
  }
  assert.ok(endedBeforeOpen > 2);
});

void test("an engine that ends while its launch is opened starts nothing more on it", async (t) => {
  ownDirectories(t);
  for (const ends of [false, true]) {
    const { engine } = await engineFor(t, "github.com", sharedServices(t));
    const { promise: opening, resolve: open } = Promise.withResolvers<void>();
    // What is started on an opened PR first reads its session.
    const read = t.mock.fn();
    const entry = {
      get session() {
        read();
        throw new Error("read");
      },
    };
    const opens = t.mock.method(engine.test.sessions, "open", async () => {
      await opening;
      return entry;
    }).mock;
    await engine.prepareLaunch({ initial: null, target: "octo/smoke#1", error: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(opens.callCount(), 1);
    if (ends) engine.stop();
    open();
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(read.mock.callCount(), ends ? 0 : 1);
  }
});
