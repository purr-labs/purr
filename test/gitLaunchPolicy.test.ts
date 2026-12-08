// The git launcher's policy, decided by the directory a launch runs in: a GitHub repository's git
// runs exactly as its caller built it, and a local provider's git runs with an allowlisted
// environment and no transport, whatever its caller handed it. Every assertion reads what the
// launcher hands the child (`recordGitLaunches`), through the production functions that start it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";

import {
  commitMeta,
  commitTree,
  defaultGitRunner,
  filesInCommit,
  gitEnv,
  gitRaw,
  GitLaunchRefusedError,
  initCacheClone,
  localGitEnv,
  mergeTreeWriteTree,
  walkGit,
} from "../src/git.ts";
import { gitAuth, purrGitConfig, verifyUrlUnchanged } from "../src/gitAuth.ts";
import { createDisposerScope } from "../src/cache.ts";
import {
  ensureLocalChangeDir,
  ensureLocalProvidersRoot,
} from "../src/providers/local/namespace.ts";
import { fetchLocalRepository, initLocalRepository } from "../src/providers/local/git.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { withEnv } from "./helpers/env.ts";
import { recordGitLaunches, type GitLaunchRecord } from "./helpers/gitSpawnLog.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PROTOCOL_ARGS = ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always"];

/** Fresh, canonical state and cache dirs for one test. */
const storage = (t: TestContext): { state: string; cache: string } => {
  const state = realpathSync(tmpDir(t, "purr-policy-state-"));
  const cache = realpathSync(tmpDir(t, "purr-policy-cache-"));
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: cache });
  return { state, cache };
};

/** A repository at `dir` with two commits on `main`, the second on a `feature` branch. */
const repoAt = (dir: string): { base: string; head: string; side: string } => {
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-qm", "base");
  const base = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "checkout", "-qb", "feature");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  builderGit("-C", dir, "commit", "-qam", "change a");
  const head = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "checkout", "-q", "main");
  writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
  builderGit("-C", dir, "add", "b.ts");
  builderGit("-C", dir, "commit", "-qm", "side");
  const side = builderGit("-C", dir, "rev-parse", "HEAD");
  return { base, head, side };
};

/** Change 1's repository in the local namespace, with commits. */
const localRepo = (t: TestContext) => {
  storage(t);
  const dir = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  return { dir, ...repoAt(dir) };
};

/** Asserts `launch` ran under the local policy, with exactly `extra` beyond the allowlist. */
const assertLocal = (launch: GitLaunchRecord, extra: Record<string, string> = {}): void => {
  assert.deepEqual(launch.args.slice(0, 4), PROTOCOL_ARGS, launch.args.join(" "));
  assert.deepEqual(launch.env, { ...localGitEnv(), ...extra }, launch.args.join(" "));
};

/** Asserts `launch` ran exactly as its caller built it. */
const assertPassedThrough = (launch: GitLaunchRecord, env: NodeJS.ProcessEnv): void => {
  assert.ok(!launch.args.includes("protocol.allow=never"), launch.args.join(" "));
  assert.deepEqual(launch.env, env, launch.args.join(" "));
};

const SENTINEL = "sentinel-credential-value";

void test("an ordinary GitHub call runs exactly as its caller built it", async (t) => {
  storage(t);
  const dir = tmpDir(t, "purr-policy-github-");
  repoAt(dir);
  withEnv(t, { GH_TOKEN: SENTINEL });
  const launches = recordGitLaunches(t);
  const env = gitEnv();
  const result = await gitRaw(["-C", dir, "rev-parse", "HEAD"], { env });
  assert.equal(result.status, 0);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0]?.args, ["-C", dir, "rev-parse", "HEAD"]);
  assertPassedThrough(launches[0], env);
  assert.equal(launches[0]?.env?.GH_TOKEN, SENTINEL, "a GitHub launch keeps its caller's env");
});

void test("GitHub's authorized and no-token git keep gitAuth's environment, removals included", async (t) => {
  storage(t);
  const dir = tmpDir(t, "purr-policy-auth-");
  repoAt(dir);
  withEnv(t, {
    GIT_CONFIG_PARAMETERS: "'http.extraheader'='Authorization: Basic LEAKED'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Basic LEAKED",
  });
  const account = fakeAccount({ host: "github.com", token: SENTINEL });
  await account.ready;
  const lease = await account.lease();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const config = await purrGitConfig({ git: defaultGitRunner, scope });
  const url = "https://github.com/octo/widgets.git";

  for (const [label, auth] of [
    ["authorized", gitAuth(lease, url, config)],
    ["no token", gitAuth(null, url, config)],
  ] as const) {
    const launches = recordGitLaunches(t);
    // The URL check every authenticated fetch makes first: no network, git only reads config.
    await verifyUrlUnchanged(url, { cwd: dir, env: auth.env, args: auth.args });
    assert.equal(launches.length, 1, label);
    const launch = launches[0]!;
    assert.deepEqual(launch.args, ["-C", dir, ...auth.args, "ls-remote", "--get-url", url]);
    assertPassedThrough(launch, auth.env);
    for (const removed of [
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
    ]) {
      assert.equal(launch.env?.[removed], undefined, `${label}: ${removed}`);
    }
    assert.equal(launch.env?.GIT_CONFIG_GLOBAL, config, label);
    assert.equal(launch.env?.PURR_GIT_TOKEN, label === "authorized" ? SENTINEL : undefined, label);
  }
});

void test("a process working directory inside the namespace makes a cwd launch local", async (t) => {
  const { dir } = localRepo(t);
  withEnv(t, { GH_TOKEN: SENTINEL, GIT_CONFIG_PARAMETERS: "'core.hookspath'='/nowhere'" });
  const previous = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(previous));
  const launches = recordGitLaunches(t);
  const result = await gitRaw(["rev-parse", "--is-bare-repository"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(launches.length, 1);
  assertLocal(launches[0]!);
  assert.deepEqual(launches[0]?.args.slice(4), ["rev-parse", "--is-bare-repository"]);
});

void test("a symlink alias into the namespace is local once canonicalized, as a selected clone is", async (t) => {
  const { dir } = localRepo(t);
  const alias = join(tmpDir(t, "purr-policy-alias-"), "clone");
  symlinkSync(dir, alias);
  const launches = recordGitLaunches(t);
  await gitRaw(["-C", realpathSync(alias), "rev-parse", "HEAD"]);
  assertLocal(launches[0]!);
});

void test("the directory is read from -C past leading -c settings, each -C relative to the last", async (t) => {
  const { dir } = localRepo(t);
  const parent = join(dir, "..");
  const launches = recordGitLaunches(t);
  await gitRaw(["-c", "core.quotepath=off", "-C", parent, "-c", "x.y=z", "-C", "repos", "status"]);
  await gitRaw(["-C", tmpDir(t, "purr-policy-plain-"), "-C", dir, "rev-parse", "HEAD"]);
  await gitRaw(["-C", dir, "-C", "", "rev-parse", "HEAD"]);
  for (const launch of launches) assertLocal(launch);
  // Past the global options, a -C is an argument, not where git runs.
  launches.splice(0);
  const plain = tmpDir(t, "purr-policy-plain-");
  await gitRaw(["-C", plain, "status", "-C", dir]);
  assert.equal(launches.length, 1);
  assert.equal(launches[0]?.args.includes("protocol.allow=never"), false);
});

void test("a launch whose environment points GIT_DIR into the namespace is refused before it starts", async (t) => {
  const { dir } = localRepo(t);
  const elsewhere = tmpDir(t, "purr-policy-elsewhere-");
  repoAt(elsewhere);
  const launches = recordGitLaunches(t);
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
  ]) {
    // Inherited, by a GitHub launch that passes no env of its own.
    withEnv(t, { [name]: dir });
    await assert.rejects(
      () => gitRaw(["-C", elsewhere, "status"], { env: undefined }),
      GitLaunchRefusedError,
      name,
    );
    withEnv(t, { [name]: undefined });
    // Supplied, relative to the launch's directory.
    const relative = join("..", ...Array(8).fill(".."), dir);
    await assert.rejects(
      () => gitRaw(["-C", elsewhere, "status"], { env: { ...gitEnv(), [name]: relative } }),
      GitLaunchRefusedError,
      `${name} relative`,
    );
  }
  assert.deepEqual(launches, [], "no child started");
  // Pointing elsewhere is not the policy's business.
  withEnv(t, { GIT_DIR: join(elsewhere, ".git") });
  assert.equal((await gitRaw(["-C", elsewhere, "status"], { env: undefined })).status, 0);
});

void test("a local launch handed gitAuth's token variables is refused, not stripped", async (t) => {
  const { dir } = localRepo(t);
  const launches = recordGitLaunches(t);
  for (const name of ["PURR_GIT_TOKEN", "PURR_GIT_HOST"]) {
    await assert.rejects(
      () => gitRaw(["-C", dir, "rev-parse", "HEAD"], { env: { ...gitEnv(), [name]: SENTINEL } }),
      GitLaunchRefusedError,
      name,
    );
  }
  assert.deepEqual(launches, []);
});

void test("local reads get exactly the allowlist plus their operation's own variables", async (t) => {
  const { dir, base, head, side } = localRepo(t);
  // Everything a caller might leak, inherited.
  withEnv(t, {
    GH_TOKEN: SENTINEL,
    GIT_CONFIG_PARAMETERS: "'core.hookspath'='/nowhere'",
    HOME: tmpDir(t, "purr-policy-home-"),
  });
  const launches = recordGitLaunches(t);

  // Commit views' helpers.
  assert.equal((await commitMeta(head, dir)).subject, "change a");
  assert.deepEqual(
    (await filesInCommit(head, dir)).map((file) => file.path),
    ["a.ts"],
  );
  // A line-history walk.
  assert.equal((await walkGit(["log", "--format=%H", "-1", head], { dir })).status, 0);
  const reads = launches.splice(0);
  assert.ok(reads.length >= 3);
  for (const launch of reads.filter((l) => !l.args.includes("log"))) assertLocal(launch);
  for (const launch of reads.filter((l) => l.args.includes("log"))) {
    assertLocal(launch, { GIT_NO_LAZY_FETCH: "1" });
  }

  // merge-tree, then commit-tree with its fixed dates.
  const merged = await mergeTreeWriteTree(head, side, dir);
  assert.equal(merged.kind, "clean");
  assertLocal(launches.splice(0)[0]!);
  assert.ok(merged.kind === "clean");
  const commit = await commitTree(merged.tree, [head, side], dir);
  assert.match(commit ?? "", /^[0-9a-f]{40}$/);
  const commitLaunches = launches.splice(0);
  assert.equal(commitLaunches.length, 1);
  assertLocal(commitLaunches[0]!, {
    GIT_AUTHOR_DATE: "@0 +0000",
    GIT_COMMITTER_DATE: "@0 +0000",
  });
  // The same inputs give the same commit as a GitHub clone's, where the env carries the values.
  assert.equal(
    builderGit("-C", dir, "show", "-s", "--format=%an %ae %at %cn %ce %ct", commit!),
    "purr purr@localhost 0 purr purr@localhost 0",
  );
  assert.equal(base.length, 40);
});

void test("local init and fetch run in the namespace under the local policy, and refuse outside it", async (t) => {
  const { state } = storage(t);
  const origin = join(ensureLocalProvidersRoot("state"), "demo", "sandbox", "origin");
  mkdirSync(origin, { recursive: true });
  const { head } = repoAt(origin);
  const dir = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  withEnv(t, { GH_TOKEN: SENTINEL });
  const launches = recordGitLaunches(t);

  await initLocalRepository(dir);
  await fetchLocalRepository(dir, origin, ["+refs/heads/*:refs/local-provider/*"]);
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0]?.args.slice(4), ["-C", dir, "init", "-q", "--bare", "."]);
  assert.deepEqual(launches[1]?.args.slice(4, 9), ["-C", dir, "fetch", "-q", "--no-tags"]);
  for (const launch of launches) assertLocal(launch);
  assert.equal(builderGit("-C", dir, "rev-parse", "refs/local-provider/feature"), head);

  const outside = tmpDir(t, "purr-policy-outside-");
  repoAt(outside);
  launches.splice(0);
  await assert.rejects(
    () => initLocalRepository(join(outside, "x")),
    /outside the local provider namespace/,
  );
  await assert.rejects(
    () => fetchLocalRepository(dir, outside, ["+refs/heads/*:refs/x/*"]),
    /outside the local provider namespace/,
  );
  await assert.rejects(
    () => initLocalRepository(join(state, "@providers-backup", "x")),
    /outside the local provider namespace/,
  );
  assert.deepEqual(launches, []);
});

void test("a cache clone's init runs from its destination's parent, local process cwd or not", async (t) => {
  const { cache } = storage(t);
  const nsDir = ensureLocalChangeDir("state", "demo", "sandbox", 1);
  const previous = process.cwd();
  process.chdir(nsDir);
  t.after(() => process.chdir(previous));
  const launches = recordGitLaunches(t);
  const dir = join(cache, "repos", "octo", "widgets");
  await initCacheClone("octo/widgets", dir, "https://github.com/octo/widgets.git");
  const init = launches.find((launch) => launch.args.includes("init"));
  assert.ok(init);
  assert.deepEqual(init.args, ["-C", join(cache, "repos", "octo"), "init", "-q", "--bare", dir]);
  assertPassedThrough(init, init.env ?? {});
  assert.equal(init.env?.GIT_ASKPASS, "", "the init keeps gitEnv's environment");
});

void test("every git child in the server starts at the launcher", () => {
  const root = join(import.meta.dirname, "..", "src");
  // A child-process or Bun launch whose command is git, in any form the server could write it.
  const launch =
    /\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|exec|execSync|fork)\s*\(\s*["'`]git["'`]|\bBun\s*\.\s*(?:spawn|spawnSync)\s*\(\s*\[\s*["'`]git["'`]|\bBun\s*\.\s*\$\s*`\s*git\b/g;
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .flatMap((path) =>
      [...readFileSync(join(root, path), "utf8").matchAll(launch)].map(
        (match) => `${path.split(sep).join("/")}: ${match[0]}`,
      ),
    );
  // The launcher's own two methods, and nothing else.
  assert.deepEqual(found, ['git.ts: spawn("git"', 'git.ts: execFileAsync("git"']);
});
