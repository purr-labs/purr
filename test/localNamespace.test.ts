// The local provider namespace: where a local change's state, cache and repositories live,
// beside GitHub's storage and never inside it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import {
  ensureLocalChangeDir,
  ensureLocalProvidersRoot,
  isInsideLocalNamespace,
  localChangeDir,
  localProvidersRoot,
} from "../src/providers/local/namespace.ts";
import { scanCache, scanState, sweepOrphanViewedRecords } from "../src/storage.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** Fresh state and cache dirs for one test; answers them canonical. */
const storage = (t: TestContext): { state: string; cache: string } => {
  const state = realpathSync(tmpDir(t, "purr-ns-state-"));
  const cache = realpathSync(tmpDir(t, "purr-ns-cache-"));
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: cache });
  return { state, cache };
};

void test("a local change's directories sit under @providers in the state and cache roots", (t) => {
  const { state, cache } = storage(t);
  assert.equal(localProvidersRoot("state"), join(state, "@providers"));
  assert.equal(localProvidersRoot("cache"), join(cache, "@providers"));
  assert.equal(localProvidersRoot("repos"), join(cache, "@providers"));
  assert.equal(
    localChangeDir("state", "demo", "sandbox", 1),
    join(state, "@providers", "demo", "sandbox", "1"),
  );
  // Caches and repositories under the key of the state directory that owns them.
  const owned = relative(join(cache, "@providers"), localChangeDir("cache", "demo", "sandbox", 1));
  assert.match(owned, /^[0-9a-f]{16}\/demo\/sandbox\/1\/cache$/);
  assert.equal(
    localChangeDir("repos", "demo", "sandbox", 1),
    join(dirname(localChangeDir("cache", "demo", "sandbox", 1)), "repos"),
  );
});

void test("two state directories sharing one cache directory keep their changes' caches apart", (t) => {
  const { cache } = storage(t);
  const first = localChangeDir("repos", "demo", "sandbox", 1);
  withEnv(t, {
    PURR_STATE_DIR: realpathSync(tmpDir(t, "purr-ns-other-state-")),
    PURR_CACHE_DIR: cache,
  });
  const second = localChangeDir("repos", "demo", "sandbox", 1);
  assert.notEqual(first, second);
  assert.equal(isInsideLocalNamespace(second), true);
});

void test("a provider, name or number outside its grammar is refused", (t) => {
  storage(t);
  const refused: [string, string, number][] = [
    ["github", "sandbox", 1],
    ["Demo", "sandbox", 1],
    ["1demo", "sandbox", 1],
    ["d".repeat(33), "sandbox", 1],
    ["", "sandbox", 1],
    ["demo/x", "sandbox", 1],
    ["demo", "..", 1],
    ["demo", "a/b", 1],
    ["demo", "Sandbox", 1],
    ["demo", "-sandbox", 1],
    ["demo", "", 1],
    ["demo", "s".repeat(65), 1],
    ["demo", "sandbox", 0],
    ["demo", "sandbox", -1],
    ["demo", "sandbox", 1.5],
    ["demo", "sandbox", 1_000_000_000],
    ["demo", "sandbox", Number.NaN],
  ];
  for (const [provider, name, number] of refused) {
    assert.throws(
      () => localChangeDir("state", provider, name, number),
      /invalid local/,
      `${provider} ${name} ${number}`,
    );
  }
  assert.ok(localChangeDir("state", "d".repeat(32), "s".repeat(64), 999_999_999));
});

void test("the roots are canonical: a state dir reached through a symlink answers its real path", (t) => {
  const real = realpathSync(tmpDir(t, "purr-ns-real-"));
  const link = join(tmpDir(t, "purr-ns-link-"), "state");
  symlinkSync(real, link);
  withEnv(t, { PURR_STATE_DIR: link, PURR_CACHE_DIR: tmpDir(t, "purr-ns-cache-") });
  assert.equal(ensureLocalProvidersRoot("state"), join(real, "@providers"));
  assert.equal(
    localChangeDir("state", "demo", "sandbox", 2),
    join(real, "@providers/demo/sandbox/2"),
  );
  const made = ensureLocalChangeDir("repos", "demo", "sandbox", 2);
  assert.equal(realpathSync(made), made, "a created directory is canonical as answered");
});

void test("inside the namespace is decided at a path-component boundary", (t) => {
  const { state, cache } = storage(t);
  ensureLocalProvidersRoot("state");
  assert.equal(isInsideLocalNamespace(join(state, "@providers")), true);
  assert.equal(isInsideLocalNamespace(join(state, "@providers", "demo", "sandbox", "1")), true);
  assert.equal(isInsideLocalNamespace(join(cache, "@providers", "x", "repos")), true);
  assert.equal(isInsideLocalNamespace(join(state, "@providers-backup")), false);
  assert.equal(isInsideLocalNamespace(join(state, "@providers-backup", "demo")), false);
  assert.equal(isInsideLocalNamespace(join(cache, "repos", "octo", "widgets")), false);
  assert.equal(isInsideLocalNamespace(state), false);
  assert.equal(isInsideLocalNamespace(join(state, "@providers", "..", "x")), false);
});

void test("a populated cache namespace leaves GitHub's storage inventory unchanged", (t) => {
  const { cache } = storage(t);
  // One GitHub clone the inventory does see.
  const clone = join(cache, "repos", "octo", "widgets");
  mkdirSync(clone, { recursive: true });
  builderGit("init", "-q", "--bare", clone);
  const before = scanCache();
  assert.equal(before.repos.length, 1);

  const repos = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  builderGit("init", "-q", "--bare", repos);
  const cached = ensureLocalChangeDir("cache", "demo", "sandbox", 1);
  writeFileSync(join(cached, "session.json"), "{}");
  ensureLocalChangeDir("repos", "demo", "other", 3);

  const after = scanCache();
  assert.deepEqual(after, before);
});

void test("a populated state namespace leaves Settings → Storage's review-state count unchanged", (t) => {
  const { state } = storage(t);
  writeFileSync(join(state, "octo__widgets__1.json"), JSON.stringify({ repo: "octo/widgets" }));
  const before = scanState();
  assert.equal(before.files, 1);

  const change = ensureLocalChangeDir("state", "demo", "sandbox", 1);
  writeFileSync(join(change, "octo__widgets__1.json"), JSON.stringify({ repo: "octo/widgets" }));
  writeFileSync(join(change, "octo__widgets__1.outbox.json"), "[]");

  assert.deepEqual(scanState(), before);
});

void test("a configured state dir holding link/.. resolves the way the OS does", (t) => {
  const real = realpathSync(tmpDir(t, "purr-ns-dotdot-real-"));
  mkdirSync(join(real, "sub"));
  const holder = realpathSync(tmpDir(t, "purr-ns-dotdot-link-"));
  symlinkSync(join(real, "sub"), join(holder, "link"));
  // `holder/link/..` is `real` to the OS, though it reads lexically as `holder`.
  withEnv(t, { PURR_STATE_DIR: `${join(holder, "link")}/..`, PURR_CACHE_DIR: holder });
  assert.equal(ensureLocalProvidersRoot("state"), join(real, "@providers"));
  assert.equal(localProvidersRoot("state"), join(real, "@providers"));
  assert.equal(
    ensureLocalChangeDir("state", "demo", "sandbox", 1),
    join(real, "@providers/demo/sandbox/1"),
  );
});

void test("a relative configured root follows the working directory it is resolved from", (t) => {
  const first = realpathSync(tmpDir(t, "purr-ns-cwd-a-"));
  const second = realpathSync(tmpDir(t, "purr-ns-cwd-b-"));
  withEnv(t, { PURR_STATE_DIR: "state", PURR_CACHE_DIR: "cache" });
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  process.chdir(first);
  assert.equal(ensureLocalProvidersRoot("state"), join(first, "state", "@providers"));
  process.chdir(second);
  assert.equal(localProvidersRoot("state"), join(second, "state", "@providers"));
  assert.equal(ensureLocalProvidersRoot("cache"), join(second, "cache", "@providers"));
  process.chdir(first);
  assert.equal(localProvidersRoot("cache"), join(first, "cache", "@providers"));
});

void test("the owed-Viewed sweep leaves the local namespace alone", async (t) => {
  const { state } = storage(t);
  // An owed-Viewed record whose PR state file is gone: the sweep's to remove at the top level.
  const orphan = join(state, "octo__widgets__1.viewed.json");
  writeFileSync(orphan, "{}");
  const root = ensureLocalProvidersRoot("state");
  const shaped = join(root, "octo__widgets__1.viewed.json");
  writeFileSync(shaped, "{}");

  assert.equal(await sweepOrphanViewedRecords(), 1);
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(shaped), true);
});
