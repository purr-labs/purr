// The resolver's lifecycle (design 2026-09-29 §2): every cached result holds
// exactly one state, and only named transitions move it. This file pins the
// transition table, including the transitions that must never happen.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { shallowP2 } from "./helpers/shallowP2.ts";
import * as git from "../src/git.ts";
import { parentMapOf } from "../src/parentMap.ts";
import { defaultPrRelativeDeps } from "../src/prRelative.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import {
  createScopeResolver,
  ensureScope,
  ensureScopes,
  entryStateOf,
  FETCH_RETRY_MS,
  knownScopeRevs,
  resolvedScope,
  ScopeNotResolvedError,
  type ScopeDeps,
  type ScopeSession,
} from "../src/scopeResolver.ts";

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
  const resolver =
    extra?.resolver ?? (account && scope ? createScopeResolver({ account, scope }) : undefined);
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

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

const p2Session = (t: TestContext) => {
  const dir = tmpDir(t, "purr-states-");
  const p2 = buildShapes(dir).p2;
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, []);
  session.pr = { ...session.pr, commits: p2.commits.map((oid) => ({ oid })) };
  return { dir, p2, session };
};

/** A commit only a sibling clone has, and a fetch that brings it in from there. */
const elsewhere = (t: TestContext, dir: string) => {
  const other = tmpDir(t, "purr-states-other-");
  execFileSync("git", ["clone", "-q", dir, other]);
  writeFileSync(join(other, "later.txt"), "later\n");
  sh(other, "git add -A && git -c user.email=t@t -c user.name=t commit -qm later");
  const oid = sh(other, "git rev-parse HEAD");
  const fetchOid = async (want: string, into: string): Promise<boolean> => {
    execFileSync("git", ["fetch", "-q", other, want], { cwd: into });
    return git.hasCommit(want, into);
  };
  return { oid, fetchOid };
};

const looseObject = (dir: string, oid: string): string =>
  join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2));

void test("pending settles, or stays provisional while history is shallow", async (t) => {
  const { p2, session } = p2Session(t);
  const merge = { kind: "commit", oid: p2.merge } as const;
  // With the parents held, the entry is claimed before ensureScope returns.
  await parentMapOf(session);
  const landing = ensureScope(session, merge);
  assert.equal(entryStateOf(session, merge), "pending");
  await landing;
  assert.equal(entryStateOf(session, merge), "settled");

  const shallow = shallowP2(t);
  await ensureScope(shallow.session, { kind: "commit", oid: shallow.p2.merge });
  assert.equal(
    entryStateOf(shallow.session, { kind: "commit", oid: shallow.p2.merge }),
    "provisional",
  );
});

void test("a computation that throws leaves no entry behind", async (t) => {
  const { p2, session } = p2Session(t);
  const range = { kind: "range", from: p2.merge, to: p2.change3 } as const;
  const failing = testScopeDeps(session, { mergeTree: () => Promise.reject(new Error("boom")) });
  await assert.rejects(ensureScope(session, range, failing));
  assert.equal(entryStateOf(session, range), undefined);
});

void test("an unavailable result retries once due, serving the old answer meanwhile, never twice", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  const since = { kind: "since", oid } as const;
  let online = false;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const deps = testScopeDeps(session, {
    isOnline: () => online,
    fetchOid: async (want: string, into: string) => {
      await gate;
      return fetchOid(want, into);
    },
  });
  await ensureScope(session, since, deps);
  assert.equal(entryStateOf(session, since), "settled");
  online = true;
  const retry = ensureScope(session, since, deps);
  assert.equal(entryStateOf(session, since), "retrying");
  assert.equal(
    (await resolvedScope(session, `since:${oid}`)).reason,
    "offline",
    "the old answer is served",
  );
  assert.equal(ensureScope(session, since, deps), retry, "a retry never starts a second one");
  release();
  await retry;
  assert.equal(entryStateOf(session, since), "settled");
  assert.notEqual((await resolvedScope(session, `since:${oid}`)).baseline, "unavailable");
});

void test("a retry that throws goes back to its old answer, with a fresh settle time", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  const since = { kind: "since", oid } as const;
  let clock = 0;
  let throwing = false;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    now: () => clock,
    fetchOid: async () => {
      if (throwing) throw new Error("network exploded");
      return false;
    },
  });
  assert.equal((await ensureScope(session, since, deps)).reason, "fetch");
  clock += FETCH_RETRY_MS;
  throwing = true;
  await assert.rejects(ensureScope(session, since, deps));
  assert.equal(entryStateOf(session, since), "settled");
  throwing = false;
  clock += 1000;
  let fetched = false;
  await ensureScope(session, since, {
    ...deps,
    fetchOid: async () => {
      fetched = true;
      return false;
    },
  });
  assert.equal(fetched, false, "the failed retry restarted the cooldown");
});

void test("a since R the old account could not fetch is fetched again once the account changes", async (t) => {
  const { dir, session } = p2Session(t);
  const { oid, fetchOid } = elsewhere(t, dir);
  session.reviewCommits = [oid];
  const since = { kind: "since", oid } as const;
  let reachable = false;
  const deps = testScopeDeps(session, {
    isOnline: () => true,
    now: () => 0,
    fetchOid: async (want, into) => (reachable ? fetchOid(want, into) : false),
  });
  assert.equal((await ensureScope(session, since, deps)).reason, "fetch");
  reachable = true;
  assert.equal((await ensureScope(session, since, deps)).reason, "fetch", "same account: cooldown");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test session's account is a fake
  const account = session.account as unknown as ReturnType<typeof fakeAccount>;
  await account.switchUser("tokenB", { id: "U_B", login: "bob" });
  account.advance(60000);
  await account.lease();
  await ensureScope(session, since, deps);
  assert.notEqual((await resolvedScope(session, `since:${oid}`)).baseline, "unavailable");
});

void test("a missing replayed tree makes readers wait for the rebuild, never read the gone tree", async (t) => {
  const { dir, p2, session } = p2Session(t);
  const range = { kind: "range", from: p2.merge, to: p2.change3 } as const;
  // Hold the actual replay. Counting event loop turns can miss the entire
  // pending state or race the child process that checks the missing tree.
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let rebuilding = false;
  const deps = testScopeDeps(session, {
    mergeTree: async (...args) => {
      if (rebuilding) {
        entered.resolve();
        await gate.promise;
      }
      return defaultPrRelativeDeps.mergeTree(...args);
    },
  });
  const { left } = await ensureScope(session, range, deps);
  rmSync(looseObject(dir, left));
  rebuilding = true;
  const rebuilt = ensureScopes(session, [range], deps);
  try {
    await Promise.race([entered.promise, rebuilt]);
    assert.equal(entryStateOf(session, range, deps), "pending");
    await assert.rejects(
      () => resolvedScope(session, `${p2.merge}..${p2.change3}`, deps),
      ScopeNotResolvedError,
    );
  } finally {
    gate.resolve();
    await rebuilt;
  }
  assert.equal(entryStateOf(session, range, deps), "settled");
  assert.equal(
    (await resolvedScope(session, `${p2.merge}..${p2.change3}`, deps)).left,
    left,
    "the replay is deterministic",
  );
});

void test("a missing R under a readable left degrades once, and R stops being a known rev", async (t) => {
  const { dir, p2, session } = p2Session(t);
  // A since R whose replay onto the base is needed, so its left is tree T.
  session.reviewCommits = [p2.change1];
  const since = { kind: "since", oid: p2.change1 } as const;
  let online = true;
  const deps = testScopeDeps({ isOnline: () => online, fetchOid: async () => false });
  const resolved = await ensureScope(session, since, deps);
  assert.equal(resolved.baseline, "replayed");
  assert.ok(knownScopeRevs(session, deps).has(p2.change1));
  // R vanishes while T stays readable; the one re-fetch fails.
  const object = looseObject(dir, p2.change1);
  const hidden = `${object}.hidden`;
  renameSync(object, hidden);
  t.after(() => {
    if (existsSync(hidden)) renameSync(hidden, object);
  });
  online = false;
  await ensureScopes(session, [since], deps);
  assert.equal(entryStateOf(session, since, deps), "degraded");
  assert.equal(
    (await resolvedScope(session, `since:${p2.change1}`, deps)).baseline,
    "replayed",
    "the baseline stands",
  );
  assert.equal(knownScopeRevs(session, deps).has(p2.change1), false);

  // Degraded while offline: due again once back online.
  online = true;
  renameSync(hidden, object);
  await ensureScope(session, since, deps);
  assert.equal(entryStateOf(session, since, deps), "settled");
  assert.ok(knownScopeRevs(session, deps).has(p2.change1));
});
