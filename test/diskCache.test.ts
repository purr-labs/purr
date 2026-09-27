import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { defaultDiskCacheDeps, sweepCacheDir, writeFileAtomic } from "../src/diskCache.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("an atomic write that fails leaves neither a partial entry nor its temporary file", (t) => {
  const dir = tmpDir(t, "purr-disk-cache-");
  const target = join(dir, "sub", "entry.json");
  assert.throws(() =>
    writeFileAtomic(target, "{}", {
      ...defaultDiskCacheDeps,
      renameSync: () => {
        throw new Error("disk full");
      },
    }),
  );
  assert.deepEqual(readdirSync(join(dir, "sub")), []);
  writeFileAtomic(target, '{"ok":true}');
  assert.equal(readFileSync(target, "utf8"), '{"ok":true}');
  assert.deepEqual(readdirSync(join(dir, "sub")), ["entry.json"]);
});

const past = (seconds: number): number => Date.now() / 1000 - seconds;

void test("a sweep evicts the least recently used entries down to the cap and clears stale temporaries", (t) => {
  const dir = tmpDir(t, "purr-disk-sweep-");
  for (const [name, age] of [
    ["old.json", 300],
    ["mid.json", 200],
    ["new.json", 100],
  ] as const) {
    writeFileSync(join(dir, name), "x".repeat(1000));
    utimesSync(join(dir, name), past(age), past(age));
  }
  writeFileSync(join(dir, "crashed.json.1.tmp"), "partial");
  utimesSync(join(dir, "crashed.json.1.tmp"), past(120), past(120));
  const result = sweepCacheDir(dir, 2000);
  assert.deepEqual(readdirSync(dir).toSorted(), ["mid.json", "new.json"]);
  assert.equal(result.totalBytes, 2000);
  assert.equal(result.freedBytes, statSync(join(dir, "mid.json")).size);
});
