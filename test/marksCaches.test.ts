/* oxlint-disable typescript/no-unsafe-type-assertion */
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { withLedger } from "./helpers/ledger.ts";
import { createDisposerScope, createWeakCache } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import type { Session } from "../src/review.ts";
import {
  peekBlobLineMap,
  getBlobLineMap,
  prefetchScopeDiff,
  scopeDiffLoad,
  cachedScopeDiff,
  projectMarks,
  markIndex,
  unplacedReviewCount,
  checkAttrForcesText,
} from "../src/marks.ts";
import {
  buildIncarnations,
  type RelatableRecord,
  type RecordIndex,
  type Incarnations,
} from "../src/incarnations.ts";

const recordLaunches = (t: TestContext): string[] => {
  const launches: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      launches.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      launches.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  t.after(restore);
  return launches;
};

const initRepo = (t: TestContext, prefix: string): string => {
  const dir = tmpDir(t, prefix);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "tester@example.com"]);
  return dir;
};

const commitFile = (
  dir: string,
  path: string,
  content: string,
  msg: string,
): { oid: string; blob: string } => {
  const full = join(dir, path);
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(full, content);
  execFileSync("git", ["-C", dir, "add", path]);
  execFileSync("git", ["-C", dir, "commit", "-qm", msg]);
  const [oid, blob] = execFileSync("git", ["-C", dir, "rev-parse", "HEAD", `HEAD:${path}`], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  return { oid: oid!, blob: blob! };
};

// getBlobLineMap & peekBlobLineMap
void test("getBlobLineMap & peekBlobLineMap: product path caches mapping and peeks synchronously", async (t) => {
  const dir = initRepo(t, "purr-bloblinemap-");
  const c1 = commitFile(dir, "f.txt", "1\n2\n", "c1");
  const c2 = commitFile(dir, "f.txt", "1\n2.5\n", "c2");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const lm1 = await getBlobLineMap(session, c1.blob, c2.blob, "f.txt");
  assert.equal(lm1.status, "mapped");
  const count1 = launches.length;
  assert.ok(count1 > 0);

  // Second getBlobLineMap is served from cache:
  const lm2 = await getBlobLineMap(session, c1.blob, c2.blob, "f.txt");
  assert.deepEqual(lm1, lm2);
  assert.equal(launches.length, count1, "second getBlobLineMap served from cache");

  // Synchronous peekBlobLineMap succeeds without git launches:
  const peeked = peekBlobLineMap(session, c1.blob, c2.blob, "f.txt");
  assert.ok(peeked);
  assert.equal(peeked.status, "mapped");
  assert.equal(launches.length, count1, "peekBlobLineMap runs no git launches");
});

// checkAttrForcesText
void test("checkAttrForcesText: product path caches check-attr per path", async (t) => {
  const dir = initRepo(t, "purr-attr-");
  commitFile(dir, ".gitattributes", "a.bin diff\n", "attrs");
  commitFile(dir, "a.bin", "content\n", "init");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const r1 = await checkAttrForcesText(session, "a.bin");
  assert.equal(r1, true);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const r2 = await checkAttrForcesText(session, "a.bin");
  assert.equal(r2, true);
  assert.equal(launches.length, count1, "served from diffAttrForcesTextCache");
});

// prefetchScopeDiff, scopeDiffLoad, cachedScopeDiff
void test("scopeDiffCache: prefetchScopeDiff warms cache, cachedScopeDiff peeks, and scopeDiffLoad reuses", async (t) => {
  const dir = initRepo(t, "purr-scopediff-");
  const c1 = commitFile(dir, "x.txt", "1\n", "c1");
  const c2 = commitFile(dir, "x.txt", "1\n2\n", "c2");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const revs = { base: c1.oid, head: c2.oid };

  // Prefetch warms cache
  await prefetchScopeDiff(session, revs, "shown");
  const count1 = launches.length;
  assert.ok(count1 > 0);

  // Synchronous peek
  const cached = cachedScopeDiff(session, revs, "shown");
  assert.ok(cached && cached.length > 0, "cachedScopeDiff returns cached files synchronously");
  assert.equal(launches.length, count1);

  // scopeDiffLoad uses cached files with 0 new git launches
  const load = await scopeDiffLoad(session, revs, "shown");
  assert.equal(load.cached, true);
  assert.equal(launches.length, count1, "scopeDiffLoad served from cache");
});

// projectMarks
void test("projectMarks: product path memoizes on immutable marks array reference", async (t) => {
  const dir = initRepo(t, "purr-project-");
  const c1 = commitFile(dir, "p.txt", "base\n", "c1");
  const c2 = commitFile(dir, "p.txt", "head\n", "c2");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({
      collapsed: [],
      notes: [],
      marks: [
        {
          id: "m1",
          path: "p.txt",
          newBlob: c2.blob,
          oldBlob: c1.blob,
          newRange: [1, 1],
          oldRange: null,
          markedAt: "2026-09-01T00:00:00Z",
        },
      ],
      acks: [],
    }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const res1 = await projectMarks(session, { kind: "head" }, "shown");
  assert.ok(res1.size > 0);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  // Second call with same session.state.marks reference hits cache:
  const res2 = await projectMarks(session, { kind: "head" }, "shown");
  assert.equal(res1, res2, "identical projection map reference served from cache");
  assert.equal(launches.length, count1, "0 new git launches on cache hit");

  // New marks reference causes cache miss and recomputes:
  session.state.marks = [...session.state.marks];
  const res3 = await projectMarks(session, { kind: "head" }, "shown");
  assert.notEqual(res1, res3, "new marks reference recomputes projection");
});

// markIndex
void test("markIndex: product path memoizes on immutable record array reference", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const cache = createWeakCache<
    readonly RelatableRecord[],
    { inc: Incarnations; index: RecordIndex }
  >(
    {
      name: "marks-mark-index",
      invalidation: {
        on: "never",
        why: "index memoized on immutable record array",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  );

  const records1: readonly RelatableRecord[] = [
    // oxlint-disable-next-line no-unsafe-type-assertion
    { id: "r1", markedAt: "2026-09-01T00:00:00Z" } as unknown as RelatableRecord,
  ];
  // oxlint-disable-next-line no-unsafe-type-assertion
  const records2: readonly RelatableRecord[] = [
    // oxlint-disable-next-line no-unsafe-type-assertion
    { id: "r1", markedAt: "2026-09-01T00:00:00Z" } as unknown as RelatableRecord,
  ];

  const inc = buildIncarnations("base", []);

  const idx1 = markIndex(inc, records1, cache);
  const idx2 = markIndex(inc, records1, cache);
  assert.equal(idx1, idx2, "same records array reference returns identical cached index");

  // New array reference recomputes
  const idx3 = markIndex(inc, records2, cache);
  assert.notEqual(idx1, idx3, "different records array reference computes fresh index");
});

// unplacedReviewCount
void test("unplacedReviewCount: product path caches known blobs per session", async (t) => {
  const dir = initRepo(t, "purr-unplaced-");
  const c1 = commitFile(dir, "f.txt", "base\n", "c1");
  const c2 = commitFile(dir, "f.txt", "head\n", "c2");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [{ oid: c2.oid }] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({
      collapsed: [],
      notes: [],
      marks: [
        {
          id: "m1",
          path: "f.txt",
          newBlob: c2.blob,
          oldBlob: c1.blob,
          newRange: [1, 1],
          oldRange: null,
          markedAt: "2026-09-01T00:00:00Z",
        },
      ],
      acks: [],
    }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const count1 = await unplacedReviewCount(session);
  assert.equal(count1, 0);
  const launchesFirst = launches.length;
  assert.ok(launchesFirst > 0);

  // Second call is served from cache with no new launches
  const count2 = await unplacedReviewCount(session);
  assert.equal(count2, 0);
  assert.equal(launches.length, launchesFirst, "second unplacedReviewCount served from cache");
});
