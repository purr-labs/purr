import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor, buildSinceScenarios } from "./helpers/sinceScenarios.ts";
import * as git from "../src/git.ts";
import { BadRequest } from "../src/scope.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { commitViews, lastReviewPayloadFor, rangeView, warmMergeCommits } from "../src/review.ts";
import { reconcileScopes } from "../src/reconcileScopes.ts";
import { defaultPrRelativeDeps } from "../src/prRelative.ts";
import {
  createScopeResolver,
  ensureScope,
  ensureScopes,
  entryStateOf,
  isSettledScope,
  knownScopeRevs,
  resolutionOf,
  resolvedScope,
  resolverOf,
  ScopeNotResolvedError,
  type ScopeDeps,
  type ScopeSession,
} from "../src/scopeResolver.ts";

const p2Session = (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "purr-scope-resolver-");
  const p2 = buildShapes(dir).p2;
  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, commits) as ScopeSession;
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  return { dir, p2, session };
};

const isSession = (s: unknown): s is ScopeSession =>
  typeof s === "object" && s !== null && "head" in s;

const testScopeDeps = (
  sessionOrExtra?: ScopeSession | Partial<ScopeDeps>,
  maybeExtra?: Partial<ScopeDeps>,
): ScopeDeps => {
  const session = isSession(sessionOrExtra) ? sessionOrExtra : undefined;
  const extra = isSession(sessionOrExtra) ? maybeExtra : sessionOrExtra;
  const account = session?.account ?? extra?.account ?? fakeAccount();
  const scope = session?.owner.scope ?? extra?.scope ?? createDisposerScope();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const base = (session as unknown as { deps?: { scopeDeps?: ScopeDeps } })?.deps?.scopeDeps;
  const resolver =
    extra?.resolver ??
    base?.resolver ??
    (account && scope ? createScopeResolver({ account, scope }) : undefined);
  const result: ScopeDeps = {
    mergeTree: defaultPrRelativeDeps.mergeTree,
    fetchOid: () => Promise.resolve(false),
    isOnline: () => true,
    account,
    scope,
    ...(resolver ? { resolver } : {}),
  };
  if (extra) {
    Object.defineProperties(result, Object.getOwnPropertyDescriptors(extra));
  }
  return result;
};

const countingDeps = (session?: ScopeSession): ScopeDeps & { calls: string[] } => {
  const calls: string[] = [];
  return {
    ...testScopeDeps(session),
    calls,
    mergeTree: async (ours, theirs, dir, options) => {
      calls.push(`${ours}..${theirs}`);
      return git.mergeTreeWriteTree(ours, theirs, dir, options);
    },
  };
};

void test("the head scope and a one-parent commit resolve without ensure", async (t) => {
  const { p2, session } = p2Session(t);
  const head = await resolvedScope(session, null);
  assert.equal(head.left, p2.base);
  assert.equal(head.right, p2.change3);
  assert.equal(head.baseline, "exact");
  const one = await resolvedScope(session, p2.change3);
  assert.equal(one.left, p2.merge);
  assert.equal(one.baseline, "exact");
});

void test("a merge commit throws until ensured, then reads replayed", async (t) => {
  const { p2, session } = p2Session(t);
  await assert.rejects(() => resolvedScope(session, p2.merge), ScopeNotResolvedError);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  assert.equal((await resolvedScope(session, p2.merge)).baseline, "replayed");
});

void test("a range and a since scope with the same (X, Y) replay once", async (t) => {
  const { p2, session } = p2Session(t);
  const deps = countingDeps(session);
  await ensureScope(session, { kind: "range", from: p2.change2, to: p2.change3 }, deps);
  await ensureScope(session, { kind: "since", oid: p2.change1 }, deps);
  assert.deepEqual(deps.calls, [`${p2.change1}..${p2.base}`]);
  const range = await resolvedScope(session, `${p2.change2}..${p2.change3}`);
  const since = await resolvedScope(session, `since:${p2.change1}`);
  assert.equal(range.left, since.left);
});

void test("an abbreviated since expands to the full oid", async (t) => {
  const { p2, session } = p2Session(t);
  const resolved = await ensureScope(session, { kind: "since", oid: p2.change1.slice(0, 7) });
  assert.deepEqual(resolved.scope, { kind: "since", oid: p2.change1 });
  assert.equal(
    (await resolvedScope(session, `since:${p2.change1.slice(0, 7)}`)).reviewed,
    p2.change1,
  );
});

void test("scopes naming commits outside the PR are BadRequest with today's messages", async (t) => {
  const { p2, session } = p2Session(t);
  await assert.rejects(
    () => resolvedScope(session, p2.base),
    (error: unknown) =>
      error instanceof BadRequest &&
      error.message === "commit must name a commit of this pull request",
  );
  await assert.rejects(
    () => resolvedScope(session, `${p2.base}..${p2.change3}`),
    (error: unknown) =>
      error instanceof BadRequest &&
      error.message === "from and to must name commits of this pull request",
  );
});

void test("a since R that can't be found is unavailable with left = base", async (t) => {
  const { p2, session } = p2Session(t);
  session.reviewCommits = ["3".repeat(40)];
  const deps = testScopeDeps({ isOnline: () => false });
  const resolved = await ensureScope(session, { kind: "since", oid: "3".repeat(40) }, deps);
  assert.equal(resolved.baseline, "unavailable");
  assert.equal(resolved.reason, "offline");
  assert.equal(resolved.left, p2.base);
});

void test("since status: at-head, unchanged, changes", async (t) => {
  const { p2, session } = p2Session(t);
  assert.equal((await ensureScope(session, { kind: "since", oid: p2.change3 })).status, "at-head");
  assert.equal((await ensureScope(session, { kind: "since", oid: p2.change2 })).status, "changes");
});

void test("a pruned replayed left is regenerated on the next request", async (t) => {
  const { dir, p2, session } = p2Session(t);
  const first = await ensureScope(session, { kind: "commit", oid: p2.merge });
  execFileSync(
    "/bin/sh",
    ["-c", `rm -f .git/objects/${first.left.slice(0, 2)}/${first.left.slice(2)}`],
    { cwd: dir },
  );
  assert.equal(await git.hasObject(first.left, dir), false);
  await ensureScopes(session, [{ kind: "commit", oid: p2.merge }]);
  assert.equal((await resolvedScope(session, p2.merge)).left, first.left);
  assert.equal(await git.hasObject(first.left, dir), true);
});

void test("a since scope with a pruned R that is re-fetched successfully recovers", async (t) => {
  const root = tmpDir(t, "purr-scope-pruned-r-ok-");
  const s4 = buildSinceScenarios(root)[3]!;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const account = fakeAccount();
  const session = {
    dir: root,
    base: s4.base,
    head: s4.head,
    pr: { commits: [] },
    reviewCommits: [s4.reviewed],
    owner: { scope, account },
    account,
    scope,
  } as ScopeSession;

  const objectPath = join(root, ".git", "objects", s4.reviewed.slice(0, 2), s4.reviewed.slice(2));
  const saved = readFileSync(objectPath);
  let fetched = 0;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    fetchOid: async () => {
      fetched += 1;
      writeFileSync(objectPath, saved);
      return true;
    },
  });

  const first = await ensureScope(session, { kind: "since", oid: s4.reviewed }, deps);
  rmSync(objectPath);
  await ensureScopes(session, [{ kind: "since", oid: s4.reviewed }], deps);

  const second = await resolvedScope(session, `since:${s4.reviewed}`);
  assert.equal(fetched, 1);
  assert.equal(second.baseline, "replayed");
  assert.equal(second.left, first.left);
  assert.equal(second.leftCommits.get("d.txt"), s4.reviewed, "R is back, so its provenance stays");
});

void test("known revs are since R and left, replayed lefts, and a named base point", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  await ensureScope(session, { kind: "since", oid: p2.change1 });
  const known = knownScopeRevs(session);
  assert.ok(known.has((await resolvedScope(session, p2.merge)).left));
  assert.ok(known.has(p2.change1));
  assert.ok(known.has((await resolvedScope(session, `since:${p2.change1}`)).left));
});

/** A commit only a sibling clone has, and a fetch that brings it in from there. */
const elsewhere = (t: import("node:test").TestContext, dir: string) => {
  const other = tmpDir(t, "purr-scope-resolver-other-");
  execFileSync("git", ["clone", "-q", dir, other]);
  writeFileSync(join(other, "later.txt"), "later\n");
  execFileSync(
    "/bin/sh",
    ["-c", "git add -A && git -c user.email=t@t -c user.name=t commit -qm later"],
    { cwd: other },
  );
  const oid = execFileSync("git", ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
  const fetchOid = async (want: string, into: string): Promise<boolean> => {
    execFileSync("git", ["fetch", "-q", other, want], { cwd: into });
    return git.hasCommit(want, into);
  };
  return { oid, fetchOid };
};

void test("a since R that couldn't load while offline resolves once purr is back online", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  let online = false;
  const deps = testScopeDeps(session, { fetchOid, isOnline: () => online });
  const offline = await ensureScope(session, { kind: "since", oid }, deps);
  assert.equal(offline.reason, "offline");

  online = true;
  const back = await ensureScope(session, { kind: "since", oid }, deps);
  assert.notEqual(back.baseline, "unavailable");
  assert.equal(back.reviewed, oid);
});

void test("a since R whose fetch failed is asked again only after the cooldown", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  let clock = 0;
  let fetches = 0;
  let fails = true;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    now: () => clock,
    fetchOid: async (want: string, into: string) => {
      fetches++;
      return fails ? false : fetchOid(want, into);
    },
  });
  assert.equal((await ensureScope(session, { kind: "since", oid }, deps)).reason, "fetch");
  fails = false;
  clock += 1000;
  assert.equal((await ensureScope(session, { kind: "since", oid }, deps)).reason, "fetch");
  assert.equal(fetches, 1, "within the cooldown, the failure stands");
  clock += 10 * 60 * 1000;
  assert.notEqual(
    (await ensureScope(session, { kind: "since", oid }, deps)).baseline,
    "unavailable",
  );
  assert.equal(fetches, 2);
});

void test("the session's since entry follows a since R that loads once back online", async (t) => {
  const { dir, p2, session: base } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  const s = sessionFor(dir, { base: p2.base, head: p2.change3 }, [oid]);
  s.pr = { ...s.pr, commits: base.pr.commits.map((c) => ({ ...c })) };
  let online = false;
  const deps = testScopeDeps(s, { fetchOid, isOnline: () => online });
  const review = { oid, submittedAt: "2026-09-01T00:00:00Z", state: "COMMENTED" };
  s.lastReview = await lastReviewPayloadFor(s, review, false, deps);
  assert.equal(s.lastReview.baseline, "unavailable");

  online = true;
  const events: unknown[] = [];
  await reconcileScopes(
    s,
    () => false,
    (event) => events.push(event),
    deps,
  );
  assert.notEqual(s.lastReview?.baseline, "unavailable");
  assert.equal(events.length, 1, "the client is told");
});

void test("an exact since whose R was pruned resolves again instead of diffing a missing commit", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  let canFetch = true;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    fetchOid: async (want: string, into: string) => canFetch && fetchOid(want, into),
  });
  const first = await ensureScope(session, { kind: "since", oid }, deps);
  assert.equal(first.left, oid, "R is its own left side");

  // Unreferenced after the fetch, so a gc may prune it.
  rmSync(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
  assert.equal(await git.hasCommit(oid, dir), false);
  canFetch = false;
  await ensureScopes(session, [{ kind: "since", oid }], deps);
  const again = await resolvedScope(session, `since:${oid}`);
  assert.equal(again.baseline, "unavailable");
  assert.equal(again.reason, "fetch");
});

void test("an abbreviated since link's view names its reviewed commit in full", async (t) => {
  const { dir, p2, session: base } = p2Session(t);
  const s = sessionFor(dir, { base: p2.base, head: p2.change3 }, []);
  s.pr = { ...s.pr, commits: base.pr.commits.map((c) => ({ ...c })) };
  await ensureScope(s, { kind: "since", oid: p2.change1.slice(0, 7) });
  const view = await rangeView(
    s,
    await resolvedScope(s, `since:${p2.change1.slice(0, 7)}`),
    "shown",
  );
  assert.equal(view.reviewed, p2.change1);
});

void test("a retry keeps the previous answer readable until the new one lands", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  let online = false;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const deps = testScopeDeps(session, {
    isOnline: () => online,
    fetchOid: async (want: string, into: string) => {
      await gate;
      return fetchOid(want, into);
    },
  });
  await ensureScope(session, { kind: "since", oid }, deps);
  online = true;
  const retry = ensureScope(session, { kind: "since", oid }, deps);
  // Mid-fetch: the old answer, not ScopeNotResolvedError, and one retry only.
  assert.equal((await resolvedScope(session, `since:${oid}`)).reason, "offline");
  assert.equal(ensureScope(session, { kind: "since", oid }, deps), retry);
  release();
  assert.notEqual((await retry).baseline, "unavailable");
});

void test("another reviewer's since link that loads once back online tells the client", async (t) => {
  const { dir, p2, session: base } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  const s = sessionFor(dir, { base: p2.base, head: p2.change3 }, [oid]);
  s.pr = { ...s.pr, commits: base.pr.commits.map((c) => ({ ...c })) };
  let online = false;
  const deps = testScopeDeps(s, { fetchOid, isOnline: () => online });
  await ensureScope(s, { kind: "since", oid }, deps);
  assert.equal(s.lastReview, undefined, "not the viewer's own review");

  online = true;
  const events: { scope: string }[] = [];
  const moved = await reconcileScopes(
    s,
    () => false,
    (event) => events.push(event),
    deps,
  );
  assert.deepEqual(
    events.map((event) => event.scope),
    [`since:${oid}`],
  );
  assert.equal(moved, true, "the served views are dropped too");
  assert.notEqual((await resolvedScope(s, `since:${oid}`)).baseline, "unavailable");
});

void test("a resolution token names left, right, baseline and reason, and nothing else", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScope(session, { kind: "commit", oid: p2.merge });
  const merge = await resolvedScope(session, p2.merge);
  const token = resolutionOf(merge);
  assert.match(token, /^[0-9a-f]{16}$/);
  assert.equal(resolutionOf({ ...merge, paths: new Set(), leftCommits: new Map() }), token);
  assert.notEqual(resolutionOf({ ...merge, left: p2.change2 }), token);
  assert.notEqual(resolutionOf({ ...merge, right: p2.change3 }), token);
  assert.notEqual(resolutionOf({ ...merge, baseline: "approximate", reason: "conflict" }), token);
  const approximate = { ...merge, baseline: "approximate" as const };
  assert.notEqual(
    resolutionOf({ ...approximate, reason: "shallow" }),
    resolutionOf({ ...approximate, reason: "conflict" }),
    "a reason alone is a move",
  );
});

void test("range views and commit views carry their scope's resolution token", async (t) => {
  const { dir, p2, session: base } = p2Session(t);
  const s = sessionFor(dir, { base: p2.base, head: p2.change3 }, []);
  s.pr = { ...s.pr, commits: base.pr.commits.map((c) => ({ ...c })) };
  await ensureScope(s, { kind: "range", from: p2.merge, to: p2.change3 });
  const range = await resolvedScope(s, `${p2.merge}..${p2.change3}`);
  assert.equal((await rangeView(s, range, "shown")).resolution, resolutionOf(range));
  await warmMergeCommits(s);
  const merge = (await commitViews(s, "shown")).find((view) => view.oid === p2.merge);
  assert.equal(merge?.resolution, resolutionOf(await resolvedScope(s, p2.merge)));
});

void test("scopeResolver: every entry is cleared and an old computation cannot publish after an account reset", async (t) => {
  const { p2, session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const resolver = createScopeResolver({ account: session.account, scope: scopeDisposer });
  const customDeps: ScopeDeps = testScopeDeps({
    resolver,
    mergeTree: async (ours, theirs, dir, options) => {
      entered.resolve();
      await gate.promise;
      return git.mergeTreeWriteTree(ours, theirs, dir, options);
    },
  });

  const scope: import("@purr/scope").Scope = { kind: "commit", oid: p2.merge };
  // Start background scope resolution
  const resolving = ensureScope(session, scope, customDeps);
  await entered.promise;

  // While mergeTree computation is in flight, trigger account reset
  const at = session.ledger.revision;
  resolver.reset();

  // Release the mergeTree computation
  gate.resolve();
  await resolving;

  // The computation completed after reset, so it must NOT publish into entries or ledger
  assert.equal(session.ledger.revision, at, "old computation did not publish to ledger");
  assert.equal(isSettledScope(session, scope, customDeps), false);
  assert.equal(entryStateOf(session, scope), undefined);
});

void test("scope: reset while scope publication is parked at ledger gate does not publish", async (t) => {
  const { p2, session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const entered = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  let starts = 0;
  const reader = session.ledger.read(async () => {
    if (++starts <= 3) await session.ledger!.publish({ install: () => {} });
    else {
      entered.resolve();
      await releaseRead.promise;
    }
  });
  await entered.promise;
  const orig = session.ledger.publish.bind(session.ledger);
  const waiting = Promise.withResolvers<void>();
  session.ledger.publish = (change) => {
    waiting.resolve();
    return orig(change);
  };
  const at = session.ledger.revision;
  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const resolver = createScopeResolver({ account: session.account, scope: scopeDisposer });
  const deps = testScopeDeps({ resolver });
  const resolving = ensureScope(session, { kind: "commit", oid: p2.merge }, deps);
  await waiting.promise;
  resolver.reset();
  releaseRead.resolve();
  await Promise.all([reader, resolving]);
  assert.equal(session.ledger.revision, at, "stale scope publication advanced ledger after gate");
});

void test("scope: disposing resolver owner abandons its entries", async (t) => {
  const { p2, session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const { createScopeDeps } = await import("../src/scopeResolver.ts");
  const scope = createDisposerScope();
  const account = fakeAccount();
  await account.ready;
  const deps = createScopeDeps({ account, scope });
  const query: import("@purr/scope").Scope = { kind: "commit", oid: p2.merge };
  await ensureScope(session, query, deps);
  assert.ok(entryStateOf(session, query, deps));
  scope.dispose();
  assert.equal(entryStateOf(session, query, deps), undefined);
});

void test("scope: a fetched since R still publishes after an account switch at the gate", async (t) => {
  const { session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const { createScopeDeps, recoverReviewed } = await import("../src/scopeResolver.ts");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const account = fakeAccount();
  await account.ready;
  const deps = {
    ...createScopeDeps({ account, scope }),
    isOnline: () => true,
    fetchOid: async () => true,
  };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = session.ledger.read(async () => {
    if (++starts <= 3) await session.ledger!.publish({ install: () => {} });
    else {
      entered.resolve();
      await release.promise;
    }
  });
  await entered.promise;
  const at = session.ledger.revision;
  const orig = session.ledger.publish.bind(session.ledger);
  const waiting = Promise.withResolvers<void>();
  session.ledger.publish = (c) => {
    waiting.resolve();
    return orig(c);
  };
  const work = recoverReviewed(session, "d".repeat(40), deps);
  await waiting.promise;
  await account.switchUser("tokenB", { id: "U_B", login: "bob" });
  account.advance(60000);
  await account.lease();
  release.resolve();
  await Promise.all([reader, work]);
  // The fetched object is in the clone whoever is signed in, so its history advance lands.
  assert.ok(session.ledger.revision > at);
});

void test("scope: resolved entries survive an account switch and stay readable", async (t) => {
  const { p2, session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const { createScopeDeps } = await import("../src/scopeResolver.ts");
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  const deps = createScopeDeps({ account, scope });
  const query = { kind: "commit" as const, oid: p2.merge };
  await ensureScope(session, query, deps);
  assert.ok(entryStateOf(session, query, deps));
  await account.switchUser("tokenB", { id: "U_B", login: "bob" });
  account.advance(60000);
  await account.lease();
  assert.ok(entryStateOf(session, query, deps));
  const resolved = await resolvedScope(session, query, deps);
  assert.equal(resolved.right, p2.merge);
});

void test("scope: a resolution in flight across an account switch still lands", async (t) => {
  const { p2, session } = p2Session(t);
  assert.ok(session.ledger);
  // oxlint-disable-next-line no-unsafe-type-assertion
  session.ledger.attach(session as unknown as import("../src/review.ts").GitHubSession);
  const { createScopeDeps } = await import("../src/scopeResolver.ts");
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const deps: ScopeDeps = {
    ...createScopeDeps({ account, scope }),
    mergeTree: async (ours, theirs, dir, options) => {
      entered.resolve();
      await gate.promise;
      return git.mergeTreeWriteTree(ours, theirs, dir, options);
    },
  };
  const query = { kind: "commit" as const, oid: p2.merge };
  const resolving = ensureScope(session, query, deps);
  await entered.promise;
  await account.switchUser("tokenB", { id: "U_B", login: "bob" });
  account.advance(60000);
  await account.lease();
  gate.resolve();
  await resolving;
  assert.equal(isSettledScope(session, query, deps), true);
  assert.equal((await resolvedScope(session, query, deps)).right, p2.merge);
});

void test("disposed owner releases resolver/account even while scope object stays alive", async () => {
  const scope = createDisposerScope();
  let accountRef!: WeakRef<object>, resolverRef!: WeakRef<object>;
  await (async () => {
    const account = fakeAccount();
    await account.ready;
    accountRef = new WeakRef(account);
    const resolver = createScopeResolver({ account, scope });
    resolverRef = new WeakRef(resolver);
  })();
  scope.dispose();
  await new Promise<void>((r) => setImmediate(r));
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  await new Promise<void>((r) => setImmediate(r));
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  assert.equal(resolverRef.deref(), undefined, "disposed owner index still holds resolver");
  assert.equal(accountRef.deref(), undefined, "disposed owner index still holds account");
});

void test("ownerless resolver is not retained and cannot shadow later owner; repeated unowned calls do not shadow", async () => {
  // oxlint-disable-next-line typescript/no-explicit-any
  const session: any = {};
  const first = resolverOf(session);
  const second = resolverOf(session);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-explicit-any
  first.entriesOf(session).set("marker", {} as any);

  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  session.account = account;
  session.owner = { scope, account };

  const next = resolverOf(session);
  assert.notEqual(next, first, "uncached fallback must not shadow a real owner");
  assert.notEqual(next, second, "repeated unowned calls must not shadow a real owner");
  scope.dispose();
  assert.equal(next.isDisposed(), true, "disposing real scope disposes real resolver");
});
