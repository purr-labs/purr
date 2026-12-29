/* oxlint-disable typescript/no-unsafe-type-assertion */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { MoveService } from "../src/moveService.ts";
import {
  producerFor,
  type ProducerDeps,
  type ProducerSession,
} from "../src/lineHistoryProducer.ts";
import { createCorrespondenceService } from "../src/correspondenceService.ts";
import {
  createHighlightSides,
  type Highlighter,
  type HighlightSidesDeps,
} from "../src/highlightSides.ts";
import { HighlightService } from "../src/highlightService.ts";
import { createStorageJanitor, savePolicy } from "../src/storage.ts";
import { createDeepener } from "../src/deepen.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { startServer } from "../src/server.ts";
import { defaultConnectivity } from "../src/connectivity.ts";
import { launchWeb } from "../src/launch.ts";
import { slotOf } from "../src/hostSource.ts";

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

const dummyEntry = (n: number) => ({
  commit: {
    oid: `${n}`.padStart(40, "0"),
    short: "0000000",
    author: "a",
    authorTime: "2020-01-01T00:00:00Z",
    summary: `step ${n}`,
    inPr: false,
  },
  kind: "change" as const,
  parent: null,
  before: null,
  after: { oid: "x", path: "f.ts", exists: true, focusLine: 1 },
  predecessor: null,
  whitespaceOnly: false,
  ignoredByBlame: false,
  rows: [],
  trackedRow: 0,
  truncated: false,
  index: 0,
});

// ---------------------------------------------------------------------------
// 1. MoveService memory cache
// ---------------------------------------------------------------------------
void test("moveService: memory cache serves complete moves; peek returns cached answer", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const service = new MoveService({ scope, maxCacheEntries: 50 });
  t.after(() => service.terminate());

  const dir = initRepo(t, "purr-moves-service-");
  const c1 = commitFile(dir, "a.ts", "content 1\n", "c1");
  const c2 = commitFile(dir, "b.ts", "content 1\n", "c2");

  const pair = { repoDir: dir, baseRev: c1.oid, headRev: c2.oid };

  // First getMoves computes Phase A
  await service.getMoves(pair);
  while (service.hasActivePhaseB) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const completeMoves = await service.getMoves(pair);
  assert.equal(completeMoves.complete, true);

  // Subsequent peek reads from in-memory cache directly
  const peeked = await service.peek(pair);
  assert.equal(peeked, completeMoves, "peek returns identical in-memory cached MovesResponse");
});

// ---------------------------------------------------------------------------
// 2. LineHistoryProducer caches
// ---------------------------------------------------------------------------
void test("lineHistoryProducer: caches producer per session and walk id; shared steps", async (t) => {
  const dir = initRepo(t, "purr-linehist-prod-");
  commitFile(dir, "f.ts", "v1\n", "c1");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: ProducerSession = {
    dir,
    pr: { commits: [] },
    owner: { scope, account: fakeAccount() },
  };

  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());

  let stepCount = 0;
  const producerDeps: ProducerDeps = {
    correspond,
    historyStateOf: async () => "full",
    step: async (_state) => {
      stepCount++;
      return {
        kind: "entry",
        entry: {
          commit: {
            oid: "1".repeat(40),
            short: "1111111",
            author: "a",
            authorTime: "2020-01-01T00:00:00Z",
            summary: "step",
            inPr: false,
          },
          kind: "change",
          parent: null,
          before: null,
          after: { oid: "x", path: "f.ts", exists: true, focusLine: 1 },
          predecessor: null,
          whitespaceOnly: false,
          ignoredByBlame: false,
          rows: [],
          trackedRow: 0,
          truncated: false,
          index: 0,
        },
        next: null,
        ending: "first-seen",
      };
    },
  };

  const start = { rev: "HEAD", path: "f.ts", line: 1, side: "RIGHT" as const };
  const p1 = await producerFor(session, { start, deep: false }, producerDeps);
  const p2 = await producerFor(session, { start, deep: false }, producerDeps);

  assert.equal(p1, p2, "subsequent producerFor returns identical cached producer");

  const sub = p1.subscribe();
  const outcome = await sub.at(0);
  assert.equal(outcome.kind, "entry");
  assert.equal(stepCount, 1, "step ran exactly once");
});

void test("lineHistoryProducer: a subscribed producer is not evicted when 100 other keys are added", async (t) => {
  const dir = initRepo(t, "purr-linehist-sub-");
  commitFile(dir, "f.ts", "v1\n", "c1");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const session: ProducerSession = {
    dir,
    pr: { commits: [] },
    owner: { scope, account: fakeAccount() },
  };

  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());

  const targetStart = { rev: "HEAD", path: "f.ts", line: 9999, side: "RIGHT" as const };
  const targetProducer = await producerFor(
    session,
    { start: targetStart, deep: false },
    {
      correspond,
      historyStateOf: async () => "full",
      maxBytes: 100,
      step: async () => ({
        kind: "entry",
        entry: dummyEntry(9999),
        next: null,
        ending: "first-seen",
      }),
    },
  );

  const sub = targetProducer.subscribe();
  await sub.at(0); // target now has entries and bytes > 0

  // Create 100 other producers that publish entries and close, under maxBytes: 100
  for (let i = 0; i < 100; i++) {
    const other = await producerFor(
      session,
      { start: { rev: "HEAD", path: "f.ts", line: i, side: "RIGHT" as const }, deep: false },
      {
        correspond,
        historyStateOf: async () => "full",
        maxBytes: 100,
        step: async () => ({
          kind: "entry",
          entry: dummyEntry(i),
          next: null,
          ending: "first-seen",
        }),
      },
    );
    const page = other.subscribe();
    await page.at(0);
    page.close();
  }

  // targetProducer must NOT have been evicted
  const reacquired = await producerFor(
    session,
    { start: targetStart, deep: false },
    {
      correspond,
      historyStateOf: async () => "full",
      maxBytes: 100,
      step: async () => {
        throw new Error("must not be called");
      },
    },
  );
  assert.equal(
    reacquired,
    targetProducer,
    "subscribed producer survived 100 intervening additions",
  );

  sub.close();
});

// ---------------------------------------------------------------------------
// 3. HighlightSides resolved cache
// ---------------------------------------------------------------------------
void test("highlightSides: resolved cache caches blob and generated flag; git runs once", async (t) => {
  const dir = initRepo(t, "purr-highsides-");
  const c1 = commitFile(dir, "code.ts", "const x = 1;\n", "c1");

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const mockHighlighter: Highlighter = {
    highlight: async (_blob, _language, load) => {
      const text = await load();
      return text ? text.split("\n") : null;
    },
  };

  let blobsAtCalls = 0;
  const sidesDeps: HighlightSidesDeps = {
    resolveRev: async (rev) => rev,
    blobsAt: async (_rev, paths, _repoDir) => {
      blobsAtCalls++;
      return { [paths[0]!]: c1.blob };
    },
    generatedAttrs: async () => ({}),
    blobContents: () => Promise.resolve(new Map()),
    blobContent: async () => "const x = 1;\n",
  };

  const sidesService = createHighlightSides(mockHighlighter, sidesDeps, { scope });
  const sides = [{ rev: c1.oid, path: "code.ts" }];

  const res1 = await sidesService.highlight(dir, sides);
  assert.equal(res1.length, 1);
  assert.equal(res1[0]?.blob, c1.blob);
  assert.equal(blobsAtCalls, 1, "first call asks git for blobsAt");

  // Subsequent call hits resolved cache: 0 blobsAt calls
  const res2 = await sidesService.highlight(dir, sides);
  assert.equal(res2.length, 1);
  assert.equal(
    blobsAtCalls,
    1,
    "subsequent highlight serves blob from resolved cache without blobsAt",
  );
});

// ---------------------------------------------------------------------------
// 4. HighlightService memory cache
// ---------------------------------------------------------------------------
void test("highlightService: memory cache returns highlighted HTML lines; load called once", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const cacheDir = tmpDir(t, "purr-highserv-");
  const service = new HighlightService({ cacheDir, poolSize: 1, scope });
  t.after(() => service.stop());

  let loadCount = 0;
  const load = async () => {
    loadCount++;
    return "const a = 1;";
  };

  const lines1 = await service.highlight("blob1", "typescript", load);
  assert.ok(lines1);
  assert.equal(loadCount, 1);

  // Subsequent highlight for same blob and language is served from memory cache
  const lines2 = await service.highlight("blob1", "typescript", load);
  assert.equal(lines1, lines2, "served from memory cache with identical array");
  assert.equal(loadCount, 1, "load is not called again");
});

void test("highlightService: 201 one-byte values evicts oldest to memoryBytes 200", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const cacheDir = tmpDir(t, "purr-highserv-mem-");
  const service = new HighlightService({ cacheDir, poolSize: 1, scope });
  t.after(() => service.stop());

  // Insert 201 1-byte entries into memory cache
  for (let i = 0; i < 201; i++) {
    (
      service as unknown as {
        remember: (key: string, lines: string[] | null, bytes: number) => void;
      }
    ).remember(`key-${i}`, ["line"], 1);
  }

  const memoryBytes = (service as unknown as { memoryBytes: number }).memoryBytes;
  const memorySize = (service as unknown as { memory: Map<string, unknown> }).memory.size;
  assert.equal(memorySize, 200, "memory map is capped at 200 entries");
  assert.equal(memoryBytes, 200, "memoryBytes is 200 after evicting oldest 1-byte entry");
});

// ---------------------------------------------------------------------------
// 5. StorageJanitor cached payload
// ---------------------------------------------------------------------------
void test("storageJanitor: cached inventory payload served within TTL; invalidate clears it", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let currentTime = 1_000_000;
  const janitor = createStorageJanitor({
    now: () => currentTime,
    payloadTtlMs: 5_000,
    scope,
  });

  const p1 = await janitor.payload();
  const originalIdle = p1.policy.idleDays;

  // Modify policy directly on disk (without going through janitor.setPolicy)
  savePolicy({ ...p1.policy, idleDays: originalIdle + 5 });

  // Within TTL: cached payload is returned, so policy still reflects originalIdle
  const p2 = await janitor.payload();
  assert.equal(p2.policy.idleDays, originalIdle, "payload served from cache within TTL");

  // Advance time past TTL: cache misses and re-reads disk
  currentTime += 10_000;
  const p3 = await janitor.payload();
  assert.equal(p3.policy.idleDays, originalIdle + 5, "payload recomputed after TTL expiration");

  // invalidatePayload causes immediate cache clearance
  savePolicy({ ...p1.policy, idleDays: originalIdle + 10 });
  janitor.invalidatePayload();
  const p4 = await janitor.payload();
  assert.equal(p4.policy.idleDays, originalIdle + 10, "payload recomputed after invalidatePayload");
});

// ---------------------------------------------------------------------------
// 6. Deepener reads cache
// ---------------------------------------------------------------------------
void test("deepener: reads cache serves clone size and shallow status within TTL", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const dir = initRepo(t, "purr-deepen-reads-");
  const gh = fakeGitHub(t);

  let sizeOfCalls = 0;
  const deepener = createDeepener({
    github: gh.github,
    readCacheTtlMs: 5_000,
    sizeOf: () => {
      sizeOfCalls++;
      return 1024;
    },
    scope,
  });
  t.after(() => deepener.stopAll());

  const s1 = await deepener.state(dir, "owner/repo");
  assert.equal(sizeOfCalls, 1, "first state read computes sizeOf");

  // Second state read within TTL is cached
  const s2 = await deepener.state(dir, "owner/repo");
  assert.equal(sizeOfCalls, 1, "second state read is served from cache");
  assert.equal(s1.bytes, s2.bytes);
});

// ---------------------------------------------------------------------------
// 7. Server close cleanup of storage, deepener, highlightSides
// ---------------------------------------------------------------------------
void test("server close cleans up storage via explicit dispose", async (t) => {
  let storageDisposed = false;

  const storageScope = createDisposerScope();
  storageScope.add(() => {
    storageDisposed = true;
  });
  const storage = createStorageJanitor({ scope: storageScope });

  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    github: gh.github,
    connectivity: defaultConnectivity,
    storage,
  });

  assert.equal(storageDisposed, false);

  await new Promise<void>((resolve) => server.close(() => resolve()));

  assert.equal(storageDisposed, true, "storage disposed on server close");
});

void test("launchWeb: server close cleans up server-owned scope", async (t) => {
  const gh = fakeGitHub(t);
  const launched = await launchWeb({
    servers: [slotOf({ github: gh.github, connectivity: defaultConnectivity })],
    asked: null,
    port: 0,
  });
  await launched.opened;

  await new Promise<void>((resolve) => launched.server.close(() => resolve()));
  launched.stopBackground();
});
