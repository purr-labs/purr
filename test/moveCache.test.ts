import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { MovesResponse } from "@purr/api-types";
import { tmpDir } from "./helpers/tmp.ts";
import { withEnv } from "./helpers/env.ts";
import { ensureLocalProvidersRoot, localChangeDir } from "../src/providers/local/namespace.ts";
import {
  defaultMoveCacheDeps,
  DETECTOR_VERSION,
  getMoveCacheFilePath,
  isMovesResponse,
  MoveCache,
} from "../src/moveCache.ts";

const sampleMovesResponse: MovesResponse = {
  base: "0123456789abcdef0123456789abcdef01234567",
  head: "abcdef0123456789abcdef0123456789abcdef01",
  moves: [
    {
      id: "move-1",
      source: { path: "src/old.ts", startLine: 1, endLine: 10 },
      target: { path: "src/new.ts", startLine: 5, endLine: 14 },
      kind: "exact",
    },
  ],
  limited: false,
  complete: true,
  skippedFiles: 0,
  skippedPaths: [],
};

void test("cache file path follows PURR_CACHE_DIR/moves/<repo>/<base>-<head>-<detectorVersion>.json", (t) => {
  const root = tmpDir(t, "purr-cache-path-");
  const filePath = getMoveCacheFilePath("octo/purr", "base123", "head456", "v2", {
    ...defaultMoveCacheDeps,
    cacheDir: () => root,
  });

  const expected = join(root, "moves", "octo", "purr", "base123-head456-v2.json");
  assert.equal(filePath, expected);
});

void test("read misses on non-existent entry", (t) => {
  const root = tmpDir(t, "purr-cache-miss-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  const res = cache.read("octo/purr", "b1", "h1", DETECTOR_VERSION);
  assert.equal(res, null);
});

void test("write persists atomically and read restores exact entry", (t) => {
  const root = tmpDir(t, "purr-cache-rw-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  cache.write(
    "octo/purr",
    sampleMovesResponse.base,
    sampleMovesResponse.head,
    DETECTOR_VERSION,
    sampleMovesResponse,
  );

  const restored = cache.read(
    "octo/purr",
    sampleMovesResponse.base,
    sampleMovesResponse.head,
    DETECTOR_VERSION,
  );
  assert.deepEqual(restored, sampleMovesResponse);
});

void test("corrupt or truncated JSON is treated as a miss, never a crash", (t) => {
  const root = tmpDir(t, "purr-cache-corrupt-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  // Write truncated / half-written file (e.g. after sudden kill)
  const targetFile = join(root, "moves", "octo", "purr", `b1-h1-${DETECTOR_VERSION}.json`);
  mkdirSync(dirname(targetFile), { recursive: true });
  writeFileSync(targetFile, '{"base":"b1","head":"h1","moves":[{"id":');

  const res = cache.read("octo/purr", "b1", "h1", DETECTOR_VERSION);
  assert.equal(res, null);

  // Write invalid schema (missing required complete field)
  writeFileSync(targetFile, JSON.stringify({ base: "b1", head: "h1", moves: [] }));
  const resInvalid = cache.read("octo/purr", "b1", "h1", DETECTOR_VERSION);
  assert.equal(resInvalid, null);
});

void test("incomplete entry is tagged with complete: false and differentiated from complete: true", (t) => {
  const root = tmpDir(t, "purr-cache-incomplete-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  const phaseAEntry: MovesResponse = {
    ...sampleMovesResponse,
    complete: false,
    limited: false,
  };

  cache.write("octo/purr", phaseAEntry.base, phaseAEntry.head, DETECTOR_VERSION, phaseAEntry);

  const restored = cache.read("octo/purr", phaseAEntry.base, phaseAEntry.head, DETECTOR_VERSION);
  assert.ok(restored !== null);
  assert.equal(restored.complete, false);
  assert.equal(restored.limited, false);

  // When phase B completes, write complete: true
  const phaseBEntry: MovesResponse = {
    ...sampleMovesResponse,
    complete: true,
    limited: false,
  };

  cache.write("octo/purr", phaseBEntry.base, phaseBEntry.head, DETECTOR_VERSION, phaseBEntry);

  const restoredComplete = cache.read(
    "octo/purr",
    phaseBEntry.base,
    phaseBEntry.head,
    DETECTOR_VERSION,
  );
  assert.ok(restoredComplete !== null);
  assert.equal(restoredComplete.complete, true);
});

void test("DETECTOR_VERSION change does not serve stale entries", (t) => {
  const root = tmpDir(t, "purr-cache-version-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  // Write with v1
  cache.write("octo/purr", "b1", "h1", "v1", sampleMovesResponse);

  // Read with v1 matches
  const v1Match = cache.read("octo/purr", "b1", "h1", "v1");
  assert.ok(v1Match !== null);

  // Read with v2 is a miss
  const v2Miss = cache.read("octo/purr", "b1", "h1", "v2");
  assert.equal(v2Miss, null);
});

void test("size-capped LRU eviction removes oldest files when exceeding maxBytes", (t) => {
  const root = tmpDir(t, "purr-cache-lru-");
  const movesDir = join(root, "moves", "octo", "purr");
  mkdirSync(movesDir, { recursive: true });

  const file1 = join(movesDir, `b1-h1-${DETECTOR_VERSION}.json`);
  const file2 = join(movesDir, `b2-h2-${DETECTOR_VERSION}.json`);
  const file3 = join(movesDir, `b3-h3-${DETECTOR_VERSION}.json`);

  const payload = JSON.stringify(sampleMovesResponse, null, 2);
  writeFileSync(file1, payload);
  writeFileSync(file2, payload);
  writeFileSync(file3, payload);

  // Set distinct mtimes: file1 oldest (1000s ago), file2 medium (500s ago), file3 newest (now)
  const now = Date.now() / 1000;
  utimesSync(file1, now - 1000, now - 1000);
  utimesSync(file2, now - 500, now - 500);
  utimesSync(file3, now, now);

  const singleFileSize = Buffer.byteLength(payload);
  // Allow at most 2 files in cache
  const maxBytes = singleFileSize * 2 + 10;

  const cache = new MoveCache({
    skipStartupSweep: true,
    maxBytes,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  const sweepRes = cache.sweep(maxBytes);
  assert.equal(sweepRes.freedBytes, singleFileSize);
  assert.deepEqual(sweepRes.evictedFiles, [file1]);

  // file1 was evicted, file2 and file3 remain
  assert.equal(existsSync(file1), false);
  assert.equal(existsSync(file2), true);
  assert.equal(existsSync(file3), true);
});

void test("moveCache.write enforces sequence-based ordering and complete protection, rejecting count-based filtering", (t) => {
  const root = tmpDir(t, "purr-cache-sequence-");
  const cache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => root,
    },
  });

  const partial1: MovesResponse & { seq: number } = {
    ...sampleMovesResponse,
    complete: false,
    seq: 1,
    moves: [
      {
        id: "move-1",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        target: { path: "src/new.ts", startLine: 5, endLine: 14 },
        kind: "exact",
      },
      {
        id: "move-2",
        source: { path: "src/old2.ts", startLine: 1, endLine: 10 },
        target: { path: "src/new2.ts", startLine: 5, endLine: 14 },
        kind: "exact",
      },
    ],
  };

  // Write run 1 partial with 2 moves at seq: 1
  const written1 = cache.write(
    "octo/purr",
    partial1.base,
    partial1.head,
    DETECTOR_VERSION,
    partial1,
  );
  assert.equal(written1, true);

  // A newer run (seq: 2) with FEWER moves (e.g. 1 consolidated move) MUST be accepted!
  const consolidatedNewer: MovesResponse & { seq: number } = {
    ...sampleMovesResponse,
    complete: false,
    seq: 2,
    moves: [partial1.moves[0]!],
  };
  const writeAccepted = cache.write(
    "octo/purr",
    partial1.base,
    partial1.head,
    DETECTOR_VERSION,
    consolidatedNewer,
  );
  assert.equal(writeAccepted, true, "Newer sequence with fewer moves must be accepted");

  const readBackNewer = cache.read("octo/purr", partial1.base, partial1.head, DETECTOR_VERSION);
  assert.equal(readBackNewer?.moves.length, 1);

  // A stale write from an older sequence (seq: 1) is rejected
  const staleWrite = cache.write(
    "octo/purr",
    partial1.base,
    partial1.head,
    DETECTOR_VERSION,
    partial1,
  );
  assert.equal(staleWrite, false, "Stale write with older sequence must be rejected");

  // A complete final write at seq: 3 flips to complete: true
  const finalComplete: MovesResponse & { seq: number } = {
    ...consolidatedNewer,
    complete: true,
    seq: 3,
  };
  const writeComplete = cache.write(
    "octo/purr",
    partial1.base,
    partial1.head,
    DETECTOR_VERSION,
    finalComplete,
  );
  assert.equal(writeComplete, true);

  // Once complete, an incomplete write (even with a higher sequence number) cannot revert complete: true
  const incompleteAttempt: MovesResponse & { seq: number } = {
    ...partial1,
    complete: false,
    seq: 99,
  };
  const revertRejected = cache.write(
    "octo/purr",
    partial1.base,
    partial1.head,
    DETECTOR_VERSION,
    incompleteAttempt,
  );
  assert.equal(revertRejected, false, "Incomplete entry must not overwrite complete entry");
});

void test("isMovesResponse validator validates complete schema", () => {
  assert.equal(isMovesResponse(sampleMovesResponse), true);
  assert.equal(isMovesResponse(null), false);
  assert.equal(isMovesResponse({}), false);
  assert.equal(isMovesResponse({ ...sampleMovesResponse, complete: undefined }), false);
  assert.equal(isMovesResponse({ ...sampleMovesResponse, limited: undefined }), false);
  assert.equal(isMovesResponse({ ...sampleMovesResponse, moves: "not-an-array" }), false);
  const [move] = sampleMovesResponse.moves;
  assert.ok(move);
  const at = { path: "a.ts", startLine: 2, endLine: 3 };
  assert.equal(isMovesResponse({ ...sampleMovesResponse, moves: [{ ...move, source: at }] }), true);
  for (const wrong of [
    {},
    { ...move, source: null },
    { ...move, target: { path: "a.ts" } },
    { ...move, target: { ...at, path: "" } },
    { ...move, source: { ...at, startLine: 4 } },
    { ...move, source: { ...at, startLine: 0 } },
    { ...move, target: { ...at, endLine: 3.5 } },
  ]) {
    assert.equal(isMovesResponse({ ...sampleMovesResponse, moves: [move, wrong] }), false);
  }
});

void test("a local change's cache directory planted as a link is neither read nor written", (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-cache-link-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-cache-link-cache-"),
  });
  ensureLocalProvidersRoot("cache");
  const dir = localChangeDir("cache", "testlocal", "sandbox", 1);
  // The change's cache directory leads elsewhere, where an entry is waiting to be read.
  const elsewhere = tmpDir(t, "purr-cache-link-elsewhere-");
  mkdirSync(dirname(dir), { recursive: true });
  symlinkSync(elsewhere, dir);
  const { base, head } = sampleMovesResponse;
  const planted = join(elsewhere, "moves", `${base}-${head}-${DETECTOR_VERSION}.json`);
  mkdirSync(dirname(planted), { recursive: true });
  writeFileSync(planted, JSON.stringify(sampleMovesResponse));
  const cache = new MoveCache({ skipStartupSweep: true });

  assert.equal(cache.read({ dir }, base, head), null);
  rmSync(planted);
  assert.equal(cache.write({ dir }, base, head, DETECTOR_VERSION, sampleMovesResponse), false);
  assert.deepEqual(readdirSync(dirname(planted)), []);
});

void test("the size sweep counts local changes' moves beside GitHub's, and only theirs", (t) => {
  const cacheRoot = realpathSync(tmpDir(t, "purr-cache-local-sweep-"));
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-cache-local-sweep-state-"),
    PURR_CACHE_DIR: cacheRoot,
  });
  ensureLocalProvidersRoot("cache");
  const payload = JSON.stringify(sampleMovesResponse);
  const size = Buffer.byteLength(payload);
  const now = Date.now() / 1000;
  const entry = (path: string, age: number): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, payload);
    utimesSync(path, now - age, now - age);
    return path;
  };
  const github = entry(join(cacheRoot, "moves", "octo", "smoke", "a-b-v1.json"), 100);
  const change = localChangeDir("cache", "testlocal", "sandbox", 1);
  const local = entry(join(change, "moves", "a-b-v1.json"), 1000);
  // Another file of the change's cache is not a move entry: never the move sweep's.
  const session = entry(join(change, "session.json"), 2000);
  // A change whose cache leads elsewhere through a link is not swept.
  const elsewhere = realpathSync(tmpDir(t, "purr-cache-local-sweep-elsewhere-"));
  const linked = localChangeDir("cache", "testlocal", "other", 1);
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(elsewhere, linked);
  const outside = entry(join(elsewhere, "moves", "a-b-v1.json"), 3000);
  // Another state directory's change, sharing the cache directory, is that purr's to sweep.
  const others = join(
    dirname(dirname(dirname(dirname(dirname(change))))),
    "0123456789abcdef",
    "testlocal",
    "sandbox",
    "1",
    "cache",
  );
  const another = entry(join(others, "moves", "a-b-v1.json"), 4000);

  const cache = new MoveCache({ skipStartupSweep: true });
  const swept = cache.sweep(size + 10);
  assert.deepEqual(swept.evictedFiles, [local]);
  assert.equal(existsSync(local), false);
  assert.equal(existsSync(github), true);
  assert.equal(existsSync(session), true);
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(another), true);
});
