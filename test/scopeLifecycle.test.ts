// oxlint-disable typescript/no-unsafe-type-assertion
// oxlint-disable typescript/no-unnecessary-type-assertion
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { shallowP2 } from "./helpers/shallowP2.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import * as git from "../src/git.ts";
import { advanceHistoryGeneration, historyGeneration } from "../src/historyGeneration.ts";
import { parentEntryOf } from "../src/parentMap.ts";
import { defaultPrRelativeDeps } from "../src/prRelative.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import {
  createScopeResolver,
  ensureScope,
  hasProvisionalScopes,
  isSettledScope,
  reresolveScopes,
  resolutionOf,
  resolvedScope,
  resolverOf,
  type ScopeDeps,
  type ScopeSession,
  ScopeNotResolvedError,
} from "../src/scopeResolver.ts";

const testScopeDeps = (session?: ScopeSession, extra?: Partial<ScopeDeps>): ScopeDeps => {
  const base = (session as unknown as { deps?: { scopeDeps?: ScopeDeps } })?.deps?.scopeDeps;
  if (base) {
    const result = { ...base };
    if (extra) {
      Object.defineProperties(result, Object.getOwnPropertyDescriptors(extra));
    }
    return result;
  }
  const account = extra?.account ?? fakeAccount();
  const scope = extra?.scope ?? createDisposerScope();
  const resolver = extra?.resolver ?? createScopeResolver({ account, scope });
  const result: ScopeDeps = {
    mergeTree: defaultPrRelativeDeps.mergeTree,
    fetchOid: () => Promise.resolve(false),
    isOnline: () => true,
    account,
    scope,
    resolver,
  };
  if (extra) {
    Object.defineProperties(result, Object.getOwnPropertyDescriptors(extra));
  }
  return result;
};
import { reconcileScopes, resolveShallowScopes, resetReconciles } from "../src/reconcileScopes.ts";
import { commitShapes, warmMergeCommits } from "../src/review.ts";
import type { PurrEventPayloadMap } from "../src/events.ts";

/** A scope-baseline event as the server publishes it (the PR's ref; the broker adds the locator). */
type ScopeBaselineChangedEvent = PurrEventPayloadMap["scope-baseline-changed"];

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

void test("a shallow completion re-resolves one scope of each kind and publishes one event per moved scope", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  await ensureScope(session, { kind: "range", from: p2.change2, to: p2.change3 });
  await ensureScope(session, { kind: "since", oid: p2.change1 });
  for (const raw of [p2.merge, `${p2.change2}..${p2.change3}`, `since:${p2.change1}`]) {
    assert.equal((await resolvedScope(session, raw)).reason, "shallow", raw);
  }

  sh(clone, "git fetch -q --unshallow origin");
  const events: ScopeBaselineChangedEvent[] = [];
  await resolveShallowScopes([session], clone, (event) => events.push(event));

  const scopes = events.map((e) => e.scope).toSorted();
  assert.deepEqual(
    scopes,
    [p2.merge, `${p2.change2}..${p2.change3}`, `since:${p2.change1}`].toSorted(),
  );
  for (const event of events) {
    assert.equal(event.from, (await resolvedScope(session, event.scope)).left, event.scope);
    assert.notEqual((await resolvedScope(session, event.scope)).reason, "shallow", event.scope);
  }
  assert.equal((await commitShapes(session)).find((c) => c.oid === p2.merge)?.baseline, "replayed");
});

void test("reresolveScopes re-reads the parent map", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  // change2 is the shallow boundary: its parent change1 is not in the clone.
  sh(clone, `git fetch -q --depth=1 origin ${p2.change2}`);
  assert.equal((await parentEntryOf(session, p2.change2)).shallow, true);
  await ensureScope(session, { kind: "range", from: p2.change2, to: p2.change3 });

  sh(clone, "git fetch -q --unshallow origin");
  await reresolveScopes(session, (r) => r.reason === "shallow");

  assert.deepEqual((await parentEntryOf(session, p2.change2)).parents, [p2.change1]);
  const range = await resolvedScope(session, `${p2.change2}..${p2.change3}`);
  assert.notEqual(range.reason, "shallow");
});

void test("reresolveScopes advances the history only once per change", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  sh(clone, `git fetch -q --depth=1 origin ${p2.change2}`);
  await parentEntryOf(session, p2.change2);
  await ensureScope(session, { kind: "range", from: p2.change2, to: p2.change3 });
  sh(clone, "git fetch -q --unshallow origin");
  // The history completing already advanced the generation…
  advanceHistoryGeneration(session);
  const completed = historyGeneration(session);
  await reresolveScopes(session, (r) => r.reason === "shallow");
  // …so re-resolving reads the parents again without dropping every cache twice.
  assert.equal(historyGeneration(session), completed);
  assert.deepEqual((await parentEntryOf(session, p2.change2)).parents, [p2.change1]);
});

void test("a request mid-swap reads the provisional result", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  const provisional = await ensureScope(session, { kind: "commit", oid: p2.merge });
  sh(clone, "git fetch -q --unshallow origin");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const deps = testScopeDeps(session, {
    mergeTree: async (...args: Parameters<typeof git.mergeTreeWriteTree>) => {
      await gate;
      return git.mergeTreeWriteTree(...args);
    },
  });
  const running = reresolveScopes(session, (r) => r.reason === "shallow", deps);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal((await resolvedScope(session, p2.merge)).left, provisional.left);
  await assert.doesNotReject(() => commitShapes(session));

  release();
  const moved = await running;
  assert.equal(moved.length, 1);
  assert.equal((await resolvedScope(session, p2.merge)).baseline, "replayed");
});

void test("the reconcile step spawns nothing when no resolution is provisional", async (t) => {
  const dir = tmpDir(t, "purr-scope-reconcile-");
  const p2 = buildShapes(dir).p2;
  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, commits);
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  assert.equal(hasProvisionalScopes(session), false);
  let asked = 0;
  await reconcileScopes(
    session,
    () => {
      asked += 1;
      return true;
    },
    () => assert.fail("no event"),
  );
  assert.equal(asked, 1);
  await reconcileScopes(
    session,
    () => {
      asked += 1;
      return true;
    },
    () => assert.fail("no event"),
  );
  assert.equal(asked, 1);
});

void test("an unresolved merge commit throws in commitShapes", async (t) => {
  const dir = tmpDir(t, "purr-scope-shapes-");
  const p2 = buildShapes(dir).p2;
  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, commits);
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  await assert.rejects(() => commitShapes(session), ScopeNotResolvedError);
  await warmMergeCommits(session);
  assert.equal((await commitShapes(session)).find((c) => c.oid === p2.merge)?.baseline, "replayed");
});

const ignoreEvent = (): void => {};

void test("reconcileScopes reports a moved baseline once, so the caller drops its served views", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  assert.equal(await reconcileScopes(session, () => true, ignoreEvent), false, "still shallow");

  sh(clone, "git fetch -q --unshallow origin");
  assert.equal(await reconcileScopes(session, () => true, ignoreEvent), true);
  assert.equal(
    await reconcileScopes(session, () => true, ignoreEvent),
    false,
    "nothing left to move",
  );
});

void test("a shallow result that falls back for another reason once history lands still counts as moved", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  const before = await resolvedScope(session, { kind: "commit", oid: p2.merge });
  assert.equal(before.reason, "shallow");

  sh(clone, "git fetch -q --unshallow origin");
  // The replay now runs and hits a structural conflict: the same left (X),
  // a different reason. The "may update" note must give way to it.
  const conflicting = testScopeDeps(session, {
    mergeTree: () => Promise.resolve({ kind: "conflict" as const }),
  });
  const events: ScopeBaselineChangedEvent[] = [];
  assert.equal(
    await reconcileScopes(
      session,
      () => true,
      (event) => events.push(event),
      conflicting,
    ),
    true,
  );
  const after = await resolvedScope(session, { kind: "commit", oid: p2.merge });
  assert.equal(after.reason, "conflict");
  assert.equal(after.left, before.left, "the left side did not move");
  assert.equal(events.length, 1);
  assert.equal(
    (await commitShapes(session)).find((c) => c.oid === p2.merge)?.baselineReason,
    "conflict",
  );
});

void test("a PR commit at the shallow boundary is provisional, never an exact root", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  sh(clone, `git fetch -q --depth=1 origin ${p2.change2}`);
  assert.deepEqual((await parentEntryOf(session, p2.change2)).parents, []);
  await warmMergeCommits(session);
  const provisional = await resolvedScope(session, { kind: "commit", oid: p2.change2 });
  // Its parent is only missing: diffing from the empty tree as "exact" would
  // show the whole tree as the commit's own change.
  assert.equal(provisional.reason, "shallow");
  assert.ok((await commitShapes(session)).length > 0, "the commit list still builds");

  sh(clone, "git fetch -q --unshallow origin");
  await reconcileScopes(session, () => true, ignoreEvent);
  const settled = await resolvedScope(session, { kind: "commit", oid: p2.change2 });
  assert.equal(settled.baseline, "exact");
  assert.equal(settled.left, p2.change1);
});

void test("a since R re-resolved after history completes can still be retried after a failed fetch", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  const missing = "7".repeat(40);
  session.reviewCommits = [...(session.reviewCommits ?? []), missing];
  let clock = 0;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    now: () => clock,
    fetchOid: async () => false,
  });
  await ensureScope(session, { kind: "since", oid: missing }, deps);
  assert.equal((await resolvedScope(session, `since:${missing}`)).reason, "shallow");
  sh(clone, "git fetch -q --unshallow origin");
  await reresolveScopes(session, (r) => r.reason === "shallow", deps);
  assert.equal((await resolvedScope(session, `since:${missing}`)).reason, "fetch");
  clock += 10 * 60 * 1000;
  assert.equal(isSettledScope(session, { kind: "since", oid: missing }, deps), false, "due again");
  void p2;
});

void test("a baseline-changed event carries the moved scope's resolution token", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  sh(clone, "git fetch -q --unshallow origin");
  const events: ScopeBaselineChangedEvent[] = [];
  await reconcileScopes(
    session,
    () => true,
    (event) => events.push(event),
  );
  assert.equal(events.length, 1);
  assert.equal(
    events[0]?.resolution,
    resolutionOf(await resolvedScope(session, { kind: "commit", oid: p2.merge })),
  );
});

const countingMergeTree = (session?: ScopeSession) => {
  const calls: string[] = [];
  const deps = testScopeDeps(session, {
    mergeTree: ((ours, theirs, dir, options) => {
      calls.push(`${ours}..${theirs}`);
      return git.mergeTreeWriteTree(ours, theirs, dir, options);
    }) as typeof git.mergeTreeWriteTree,
  });
  return { calls, deps };
};

void test("concurrent reconciles after history completes re-resolve once and publish once", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  sh(clone, "git fetch -q --unshallow origin");
  const { calls, deps } = countingMergeTree(session);
  const events: ScopeBaselineChangedEvent[] = [];
  await Promise.all(
    Array.from({ length: 5 }, () =>
      reconcileScopes(
        session,
        () => true,
        (event) => events.push(event),
        deps,
      ),
    ),
  );
  assert.equal(calls.length, 1, `one replay: ${calls.join(" | ")}`);
  assert.equal(events.length, 1);
});

void test("a re-resolution that throws settles the provisional results as git, once", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  sh(clone, "git fetch -q --unshallow origin");
  let replays = 0;
  const throwing = testScopeDeps(session, {
    mergeTree: () => {
      replays++;
      return Promise.reject(new Error("merge-tree crashed"));
    },
  });
  const errors = t.mock.method(console, "error", () => {});
  const events: ScopeBaselineChangedEvent[] = [];
  assert.equal(
    await reconcileScopes(
      session,
      () => true,
      (event) => events.push(event),
      throwing,
    ),
    true,
  );
  const merge = await resolvedScope(session, { kind: "commit", oid: p2.merge });
  assert.equal(merge.baseline, "approximate");
  assert.equal(merge.reason, "git");
  assert.equal(events.length, 1, "the client is told the note won't update");
  const before = replays;
  await reconcileScopes(
    session,
    () => true,
    () => {},
    throwing,
  );
  assert.equal(replays, before, "nothing provisional is left to redo");
  assert.ok(errors.mock.callCount() >= 1);
});

void test("a result that lands shallow after history completed is re-resolved by the next reconcile", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  const merge = { kind: "commit", oid: p2.merge } as const;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const slow = testScopeDeps(session, {
    mergeTree: (async (...args: Parameters<typeof git.mergeTreeWriteTree>) => {
      await gate;
      return git.mergeTreeWriteTree(...args);
    }) as typeof git.mergeTreeWriteTree,
  });
  const landing = ensureScope(session, merge, slow);
  sh(clone, "git fetch -q --unshallow origin");
  await reconcileScopes(session, () => true, ignoreEvent);
  release();
  await landing;
  const events: ScopeBaselineChangedEvent[] = [];
  await reconcileScopes(
    session,
    () => true,
    (event) => events.push(event),
  );
  assert.notEqual((await resolvedScope(session, merge)).reason, "shallow");
  assert.ok(events.length <= 1);
});

void test("reconcileScopes: epoch change during invalidateCommitShapes suppresses event publication", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  assert.ok(session.ledger);
  session.ledger.attach(session);
  await reconcileScopes(
    session,
    () => true,
    () => {},
  );
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  sh(clone, "git fetch -q --unshallow origin");

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const orig = session.ledger.publish.bind(session.ledger);
  session.ledger.publish = async (c) => {
    if (String(c.install).includes("commitShapeCache.delete")) {
      entered.resolve();
      await release.promise;
    }
    return orig(c);
  };

  const account = fakeAccount();
  const events: ScopeBaselineChangedEvent[] = [];
  const work = reconcileScopes(
    session,
    () => true,
    (e) => events.push(e),
    testScopeDeps(session, { account }),
  );
  await entered.promise;
  resetReconciles({ account, sessions: [session] });
  release.resolve();
  await work;
  assert.equal(events.length, 0);
});

void test("reconcileScopes: epoch change during resolvedScope suppresses event publication", async (t) => {
  const { clone, p2, session } = shallowP2(t);
  assert.ok(session.ledger);
  session.ledger.attach(session);
  sh(clone, "git fetch -q --unshallow origin");

  session.lastReview = {
    anchor: "old",
    reviewedOid: p2.change1,
    reviewedShort: p2.change1.slice(0, 7),
    submittedAt: "2026-09-01T00:00:00Z",
    state: "APPROVED",
    status: "changes",
    baseline: "approximate",
    baselineReason: "shallow",
    baseChanged: false,
  };

  let lastReviewPublished = false;
  let finalResolvedScopeEntered = false;
  const orig = session.ledger.publish.bind(session.ledger);
  session.ledger.publish = async (c) => {
    if (String(c.install).includes("lastReview = rebuilt")) {
      lastReviewPublished = true;
    }
    return orig(c);
  };

  const ownedResolver = resolverOf(session);
  const account = fakeAccount();
  const customDeps: ScopeDeps = testScopeDeps(session, {
    account,
    get resolver() {
      if (lastReviewPublished) {
        finalResolvedScopeEntered = true;
        resetReconciles({ account, sessions: [session] });
      }
      return ownedResolver;
    },
  });

  const events: ScopeBaselineChangedEvent[] = [];
  await reconcileScopes(
    session,
    () => true,
    (e) => events.push(e),
    customDeps,
  );

  assert.equal(lastReviewPublished, true, "lastReview update was published");
  assert.equal(
    finalResolvedScopeEntered,
    true,
    "resolvedScope was evaluated during final reconcile path",
  );
  assert.equal(events.length, 0, "event publication suppressed due to epoch change during await");
});
