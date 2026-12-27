// The engines of two hosts in one process, made with no server: each hears of its own host's
// PRs only, though both watch the one registry of who owns what, and ending one leaves the other.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createArtifactService } from "../src/artifacts/service.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createChangeOperations } from "../src/changeOperations.ts";
import { createChangeServices } from "../src/changeServices.ts";
import { createEngine, type Engine, type SharedServices } from "../src/engine.ts";
import { EventBroker } from "../src/events.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createHighlightSides } from "../src/highlightSides.ts";
import { MoveService } from "../src/moveService.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { changeKey, githubChangeRef, type ChangeRef } from "../src/providers/dispatch.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";

const GHE = "ghe.example.com";
/** The PR both hosts have one of, by the same name. */
const PR = { owner: "octo", repo: "smoke", number: 1 };
const onGitHub = githubChangeRef("github.com", PR);
const onGhe = githubChangeRef(GHE, PR);

/** What the process has once, as the server makes it. */
const sharedServices = (t: TestContext): SharedServices => {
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
      artifacts: createArtifactService({ scope }),
      insightFor: () => assert.fail("a package was looked up"),
      scope,
    }),
    operations: createChangeOperations({ owners, scope, unresolved: () => false }),
    storage: undefined,
    localSubjects: {},
  };
};

/** An engine for `host`, the PRs it was told are let go, and its calls that end something. */
const engineFor = async (t: TestContext, host: string, shared: SharedServices) => {
  const gh = fakeGitHub(t, { host });
  const engine: Engine = await createEngine(
    {
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      identities: gh.identities,
      reachRefresh: false,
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
    dropped,
    pollerStops: t.mock.method(poller, "stop").mock,
    mergeStops: t.mock.method(mergeOps, "stop").mock,
  };
};

const twoHosts = async (t: TestContext) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-engines-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-engines-cache-"),
  });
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

void test("stopping an engine ends its polling and leaves its merges to its close", async (t) => {
  const { github } = await twoHosts(t);
  github.engine.start();

  github.engine.stop();
  assert.equal(github.pollerStops.callCount(), 1);
  assert.equal(github.mergeStops.callCount(), 0);
  github.engine.close();
  assert.equal(github.mergeStops.callCount(), 1);
});
