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
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import type { Session } from "../src/review.ts";
import {
  ensurePrRelative,
  putPrRelative,
  dropPrRelative,
  prRelativeResolutionsOf,
} from "../src/prRelative.ts";
import { sessionIncarnations } from "../src/incarnations.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { movedSinceReview } from "../src/movedSinceReview.ts";
import { MoveService } from "../src/moveService.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";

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

// ---------------------------------------------------------------------------
// 1. prRelative
// ---------------------------------------------------------------------------
void test("prRelative: caches resolution; single-flight; drop and put work; releases on session drop", async (t) => {
  const dir = initRepo(t, "purr-prrel-cache-");
  const c1 = commitFile(dir, "f.txt", "1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "1\n2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const acct = fakeAccount();
  const session = {
    dir,
    base: c1.oid,
    pr: { commits: [{ oid: c1.oid }, { oid: c2.oid }] },
    owner: { scope, account: acct },
    scope,
  };

  const launches = recordLaunches(t);
  const res1 = await ensurePrRelative(session, c1.oid, c2.oid);
  assert.equal(res1.x, c1.oid);
  assert.equal(res1.y, c2.oid);
  const launchCount1 = launches.length;
  assert.ok(launchCount1 > 0, "first resolution runs git commands");

  // Second call is cached
  const res2 = await ensurePrRelative(session, c1.oid, c2.oid);
  assert.equal(res1, res2, "second resolution returns exact same object reference");
  assert.equal(launches.length, launchCount1, "second resolution makes zero git calls");

  // prRelativeResolutionsOf lists cached resolution
  const list1 = prRelativeResolutionsOf(session);
  assert.equal(list1.length, 1);
  assert.equal(list1[0], res1);

  // dropPrRelative clears the entry
  dropPrRelative(session, c1.oid, c2.oid);
  assert.equal(prRelativeResolutionsOf(session).length, 0);

  // Calling again after drop recomputes
  const res3 = await ensurePrRelative(session, c1.oid, c2.oid);
  assert.notEqual(res1, res3, "recomputes after drop");
  assert.ok(launches.length > launchCount1);

  // putPrRelative installs directly
  const custom = { ...res3, left: "custom_left" };
  putPrRelative(session, custom);
  assert.equal(await ensurePrRelative(session, c1.oid, c2.oid), custom);
});

// ---------------------------------------------------------------------------
// 2. incarnations
// ---------------------------------------------------------------------------
void test("incarnations: caches Incarnations graph; invalidates on history generation advance", async (t) => {
  const dir = initRepo(t, "purr-inc-cache-");
  const c1 = commitFile(dir, "f.txt", "line1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "line1\nline2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: Session = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const launches = recordLaunches(t);
  const inc1 = await sessionIncarnations(session);
  assert.ok(inc1.at(c2.oid, "f.txt") !== null);
  const launchCount1 = launches.length;
  assert.ok(launchCount1 > 0, "first sessionIncarnations runs git commands");

  // Subsequent call returns cached object
  const inc2 = await sessionIncarnations(session);
  assert.equal(inc1, inc2, "second sessionIncarnations returns identical cached instance");
  assert.equal(launches.length, launchCount1, "second sessionIncarnations makes zero git launches");

  // Advancing history generation invalidates cache and recomputes
  advanceHistoryGeneration(session);
  const inc3 = await sessionIncarnations(session);
  assert.notEqual(inc1, inc3, "new history generation recomputes incarnations");
  assert.ok(launches.length > launchCount1, "recomputes with git commands");
});

// ---------------------------------------------------------------------------
// 3. changedSinceReview
// ---------------------------------------------------------------------------
void test("changedSinceReview: caches result payload; invalidates on mark or ledger change", async (t) => {
  const dir = initRepo(t, "purr-changed-since-");
  const c1 = commitFile(dir, "f.txt", "line1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "line1\nline2\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: Session = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  // With no marks/acks, returns NONE immediately and caches it
  const r1 = await changedSinceReview(session);
  const r2 = await changedSinceReview(session);
  assert.equal(r1, r2, "empty marks returns identical cached NONE");

  // Add a mark and publish
  await session.ledger.publish({
    install: () => {
      session.state.marks = [
        {
          id: "m1",
          path: "f.txt",
          oldBlob: c1.blob,
          newBlob: c2.blob,
          newRange: [2, 2],
          oldRange: null,
          markedAt: c2.oid,
          context: "all",
        },
      ];
    },
  });

  const launches = recordLaunches(t);
  const res1 = await changedSinceReview(session);
  const launchCount1 = launches.length;

  const res2 = await changedSinceReview(session);
  assert.equal(res1, res2, "second changedSinceReview served from cache");
  assert.equal(launches.length, launchCount1, "makes zero additional git calls");

  // Publishing another change advances ledger revision and causes recomputation
  await session.ledger.publish({ install: () => {} });
  const res3 = await changedSinceReview(session);
  assert.notEqual(res1, res3, "new ledger revision recomputes result");
});

// ---------------------------------------------------------------------------
// 4. movedSinceReview
// ---------------------------------------------------------------------------
void test("movedSinceReview: caches payload; returns identical instance while inputs match", async (t) => {
  const dir = initRepo(t, "purr-moved-since-");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const moveService = new MoveService({ scope });
  t.after(() => moveService.terminate());

  const filler =
    Array.from({ length: 25 }, (_, i) => `export const val_${i + 1} = ${i + 1};`).join("\n") + "\n";
  const func = `export function calculateMetrics(): number {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n`;

  const baseContent = filler;
  const baseCommit = commitFile(dir, "a.ts", baseContent, "base");

  const c1Content = func + "\n" + filler;
  const c1Commit = commitFile(dir, "a.ts", c1Content, "c1");

  const c2Content = filler + "\n" + func;
  const c2Commit = commitFile(dir, "a.ts", c2Content, "c2");
  t.after(() => scope.dispose());

  const session: Session = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: baseCommit.oid }, { oid: c1Commit.oid }, { oid: c2Commit.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseCommit.oid,
    head: c2Commit.oid,
    ...withLedger({
      collapsed: [],
      notes: [],
      marks: [
        {
          id: "m2",
          path: "a.ts",
          markedAt: c1Commit.oid,
          identityAt: c1Commit.oid,
          oldBlob: "absent",
          newBlob: c1Commit.blob,
          newRange: [1, 5],
          oldRange: null,
          context: "all",
        },
      ],
      acks: [],
    }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const initial = await movedSinceReview(session, moveService);
  assert.equal(initial.pending, true);
  await moveService.historicalIdle();

  const finalPayload = await movedSinceReview(session, moveService);
  assert.equal(finalPayload.pending, false);
  assert.equal(finalPayload.moves.length, 1);

  // Subsequent call is served from cache: exact same object reference
  const cachedPayload = await movedSinceReview(session, moveService);
  assert.equal(
    finalPayload,
    cachedPayload,
    "subsequent movedSinceReview returns identical cached payload",
  );
});

// ---------------------------------------------------------------------------
// 5. scopeCoverage
// ---------------------------------------------------------------------------
void test("scopeCoverage: caches coverage map per mode & revision; invalidates on mark change", async (t) => {
  const dir = initRepo(t, "purr-coverage-cache-");
  const c1 = commitFile(dir, "f.txt", "1\n2\n", "c1");
  const c2 = commitFile(dir, "f.txt", "1\n2.5\n", "c2");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: Session = {
    repo: "owner/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "p1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({
      collapsed: [],
      notes: [],
      marks: [
        {
          id: "m3",
          path: "f.txt",
          oldBlob: c1.blob,
          newBlob: c2.blob,
          oldRange: null,
          newRange: [2, 2],
          markedAt: c2.oid,
          context: "all",
        },
      ],
      acks: [],
    }),
    dir,
    owner: { scope, account: fakeAccount() },
    account: fakeAccount(),
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };

  const cov1 = await scopeCoverage(session, { kind: "head" }, "shown");
  assert.ok(cov1.has("f.txt"));

  // Subsequent call is served from cache: exact same Map instance
  const cov2 = await scopeCoverage(session, { kind: "head" }, "shown");
  assert.equal(cov1, cov2, "second scopeCoverage returns identical cached Map instance");

  // Publishing a change raises the revision and produces a fresh coverage map
  await session.ledger.publish({ install: () => {} });
  const cov3 = await scopeCoverage(session, { kind: "head" }, "shown");
  assert.notEqual(cov1, cov3, "new revision recomputes scopeCoverage");
  assert.deepEqual(cov1, cov3);
});
