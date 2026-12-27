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

import { escapeRegexLiteral } from "@purr/symbols";

import {
  commitMeta,
  commitTree,
  defaultGitRunner,
  execGit,
  filesInCommit,
  gitEnv,
  gitRaw,
  GitLaunchRefusedError,
  initCacheClone,
  localGitEnv,
  GitError,
  mergeTreeWriteTree,
} from "../src/git.ts";
import { createCorrespondenceService } from "../src/correspondenceService.ts";
import { producerFor } from "../src/lineHistoryProducer.ts";
import { gitAuth, purrGitConfig, verifyUrlUnchanged } from "../src/gitAuth.ts";
import { createDisposerScope } from "../src/cache.ts";
import { importLegacy } from "../src/hostStorage.ts";
import {
  ensureLocalChangeDir,
  localChangeDir,
  localOriginDir,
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

/** Whether `launch` ran under the local policy (its transport closed). */
const isLocalLaunch = (launch: GitLaunchRecord): boolean =>
  launch.args.includes("protocol.allow=never");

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

void test("a repository variable is resolved on every launch, so a link made since is seen", async (t) => {
  const { dir } = localRepo(t);
  const outside = realpathSync(tmpDir(t, "purr-policy-later-"));
  repoAt(outside);
  const link = join(outside, "later");
  withEnv(t, { GIT_DIR: link });
  // Nothing there yet: not the policy's business, git itself fails.
  await gitRaw(["-C", outside, "status"], { env: undefined });
  symlinkSync(dir, link);
  await assert.rejects(
    () => gitRaw(["-C", outside, "status"], { env: undefined }),
    GitLaunchRefusedError,
  );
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
    // Inherited by a launch that supplies no environment: refused too, never dropped.
    withEnv(t, { [name]: SENTINEL });
    await assert.rejects(
      () => execGit(["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }),
      GitLaunchRefusedError,
      `${name} inherited`,
    );
    withEnv(t, { [name]: undefined });
  }
  withEnv(t, { GIT_INDEX_FILE: join(dir, "index") });
  await assert.rejects(
    () => execGit(["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }),
    GitLaunchRefusedError,
    "an inherited repository variable on a local launch",
  );
  assert.deepEqual(launches, []);
});

void test("a .. after a symlink is resolved the way the OS resolves it, in -C and in repository variables", async (t) => {
  const { dir } = localRepo(t);
  // `outside/alias` is a symlink to the change's repository: `alias/..` is the change's
  // directory inside the namespace, though `outside/alias/..` reads lexically as `outside`.
  const outside = realpathSync(tmpDir(t, "purr-policy-dotdot-"));
  repoAt(outside);
  symlinkSync(dir, join(outside, "alias"));
  const launches = recordGitLaunches(t);
  await gitRaw(["-C", join(outside, "alias") + "/..", "rev-parse", "--git-dir"]);
  await gitRaw(["-C", outside, "-C", "alias/..", "rev-parse", "--git-dir"]);
  assert.equal(launches.length, 2);
  for (const launch of launches) assert.ok(isLocalLaunch(launch), launch.args.join(" "));
  launches.splice(0);

  withEnv(t, { GIT_DIR: `${join(outside, "alias")}/../repos` });
  await assert.rejects(
    () => gitRaw(["-C", outside, "status"], { env: undefined }),
    GitLaunchRefusedError,
  );
  withEnv(t, { GIT_DIR: undefined });
  await assert.rejects(
    () => gitRaw(["-C", outside, "status"], { env: { ...gitEnv(), GIT_DIR: "alias/../repos" } }),
    GitLaunchRefusedError,
  );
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
  const reads = launches.splice(0);
  assert.ok(reads.length >= 2);
  for (const launch of reads) assertLocal(launch);

  // The line-history producer, account-free: its walk's reads add only GIT_NO_LAZY_FETCH.
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  const producer = await producerFor(
    { dir, pr: { commits: [] }, owner: { scope, account: fakeAccount() } },
    { start: { rev: head, path: "a.ts", line: 1, side: "RIGHT" }, deep: false },
    { correspond },
  );
  const page = producer.subscribe();
  t.after(() => page.close());
  assert.equal((await page.at(0)).kind, "entry");
  const walked = launches.splice(0);
  const walks = walked.filter((launch) => launch.env?.GIT_NO_LAZY_FETCH !== undefined);
  assert.ok(walks.length > 0, "the walk ran git");
  for (const launch of walks) assertLocal(launch, { GIT_NO_LAZY_FETCH: "1" });
  for (const launch of walked.filter((l) => !walks.includes(l))) assertLocal(launch);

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

void test("local init and fetch run in the change's namespace under the local policy, from its own provider's origin alone", async (t) => {
  storage(t);
  /** An origin at `localOriginDir(provider, name)` whose `feature` carries `label`. */
  const originOf = (provider: string, name: string, label: string): string => {
    const origin = localOriginDir(provider, name);
    mkdirSync(origin, { recursive: true });
    builderGit("init", "-q", "-b", "main", origin);
    writeFileSync(join(origin, "label.txt"), `${label}\n`);
    builderGit("-C", origin, "add", "label.txt");
    builderGit("-C", origin, "commit", "-qm", label);
    builderGit("-C", origin, "branch", "feature");
    return builderGit("-C", origin, "rev-parse", "HEAD");
  };
  const own = originOf("demo", "sandbox", "own");
  const otherName = originOf("demo", "other", "other name");
  const otherProvider = originOf("alt", "sandbox", "other provider");
  withEnv(t, { GH_TOKEN: SENTINEL });
  const launches = recordGitLaunches(t);

  const dir = await fetchLocalRepository("demo", "sandbox", 1, [
    "+refs/heads/*:refs/local-provider/*",
  ]);
  assert.equal(dir, localChangeDir("repos", "demo", "sandbox", 1));
  assert.equal(launches.length, 2);
  assert.deepEqual(launches[0]?.args.slice(4), ["-C", dir, "init", "-q", "--bare", "."]);
  assert.deepEqual(launches[1]?.args.slice(4), [
    "-C",
    dir,
    "fetch",
    "-q",
    "--no-tags",
    "--end-of-options",
    localOriginDir("demo", "sandbox"),
    "+refs/heads/*:refs/local-provider/*",
  ]);
  for (const launch of launches) assertLocal(launch);
  assert.equal(builderGit("-C", dir, "rev-parse", "refs/local-provider/feature"), own);
  const objects = builderGit("-C", dir, "rev-list", "--all").split("\n");
  assert.ok(!objects.includes(otherName), "another name's origin is never fetched");
  assert.ok(!objects.includes(otherProvider), "another provider's origin is never fetched");

  launches.splice(0);
  for (const [provider, name, number] of [
    ["github", "sandbox", 1],
    ["demo", "..", 1],
    ["demo", "sandbox", 0],
  ] as const) {
    await assert.rejects(
      () => fetchLocalRepository(provider, name, number, ["+refs/heads/*:refs/x/*"]),
      /invalid local/,
    );
  }
  assert.deepEqual(launches, []);
});

void test("local init and fetch refuse a planted link on the change's repository or its origin", async (t) => {
  storage(t);
  const outside = realpathSync(tmpDir(t, "purr-policy-planted-"));
  repoAt(outside);
  const launches = recordGitLaunches(t);
  const refspecs = ["+refs/heads/*:refs/x/*"];

  // The origin, a link to a repository outside the namespace.
  const origin = localOriginDir("demo", "sandbox");
  mkdirSync(join(origin, ".."), { recursive: true });
  symlinkSync(outside, origin);
  await assert.rejects(
    () => fetchLocalRepository("demo", "sandbox", 1, refspecs),
    /does not lead where expected/,
  );
  assert.deepEqual(launches, [], "linked origin");

  // The change's repository directory, a link to a directory outside the namespace.
  const target = realpathSync(tmpDir(t, "purr-policy-planted-repos-"));
  const repos = localChangeDir("repos", "demo", "sandbox", 2);
  mkdirSync(join(repos, ".."), { recursive: true });
  symlinkSync(target, repos);
  await assert.rejects(
    () => initLocalRepository("demo", "sandbox", 2),
    /does not lead where expected/,
  );
  assert.deepEqual(launches, [], "linked repository directory");
  assert.deepEqual(readdirSync(target), [], "nothing is made where the link leads");
});

void test("a legacy import probes a saved path where it really leads", async (t) => {
  const { dir } = localRepo(t);
  const cache = process.env.PURR_CACHE_DIR ?? "";
  const outside = realpathSync(tmpDir(t, "purr-policy-legacy-"));
  symlinkSync(dir, join(outside, "saved"));
  mkdirSync(join(cache, "sessions"));
  writeFileSync(
    join(cache, "sessions", "o-r-1.json"),
    JSON.stringify({ dir: join(outside, "saved") }),
  );
  const launches = recordGitLaunches(t);
  await importLegacy("ghes.example.com");
  const probe = launches.find((launch) => launch.args.includes("remote.origin.url"));
  assert.ok(probe);
  assertLocal(probe);
});

void test("a cache clone's init starts in GitHub's own directory, local process cwd or not, and fails as before", async (t) => {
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
  assert.deepEqual(init.args, ["init", "-q", "--bare", dir]);
  assert.equal(init.cwd, cache);
  assertPassedThrough(init, init.env ?? {});
  assert.equal(init.env?.GIT_ASKPASS, "", "the init keeps gitEnv's environment");

  // A destination git cannot create fails with git's own words, the argv as before.
  writeFileSync(join(cache, "repos", "blocked"), "");
  const blocked = join(cache, "repos", "blocked", "widgets");
  await assert.rejects(
    () => initCacheClone("blocked/widgets", blocked, "https://github.com/blocked/widgets.git"),
    (error: unknown) =>
      error instanceof GitError &&
      error.message.startsWith(`git init -q --bare ${blocked} exited `),
  );
});

void test("purr's git config keeps a conditional include matching the checkout it starts in", async (t) => {
  storage(t);
  const home = tmpDir(t, "purr-policy-home-");
  const checkout = realpathSync(tmpDir(t, "purr-policy-checkout-"));
  builderGit("init", "-q", checkout);
  const included = join(home, "work.gitconfig");
  writeFileSync(included, "[http]\n\tproxy = http://work-proxy.invalid:3128\n");
  const global = join(home, "gitconfig");
  writeFileSync(global, `[includeIf "gitdir:${checkout}/"]\n\tpath = ${included}\n`);
  withEnv(t, { GIT_CONFIG_GLOBAL: global });
  const previous = process.cwd();
  process.chdir(checkout);
  t.after(() => process.chdir(previous));
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const config = await purrGitConfig({ git: defaultGitRunner, scope });
  assert.match(readFileSync(config, "utf8"), /proxy = http:\/\/work-proxy\.invalid:3128/);
});

void test("purr's git config copies the user's global settings when started inside a namespace", async (t) => {
  storage(t);
  const home = tmpDir(t, "purr-policy-home-");
  const global = join(home, "gitconfig");
  writeFileSync(global, "[http]\n\tproxy = http://proxy.invalid:3128\n");
  withEnv(t, { GIT_CONFIG_GLOBAL: global });
  const inside = ensureLocalChangeDir("state", "demo", "sandbox", 1);
  const previous = process.cwd();
  process.chdir(inside);
  t.after(() => process.chdir(previous));
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const launches = recordGitLaunches(t);
  const config = await purrGitConfig({ git: defaultGitRunner, scope });
  assert.match(readFileSync(config, "utf8"), /proxy = http:\/\/proxy\.invalid:3128/);
  assert.ok(launches.length > 0);
  for (const launch of launches) assert.equal(isLocalLaunch(launch), false, launch.args.join(" "));
});

/**
 * The names a source binds to child-process launchers: each `node:child_process` import
 * (aliases included), a namespace import's members, and a `promisify` of any of them.
 */
const launcherNames = (source: string): string[] => {
  const names = new Set<string>();
  const imports = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/g;
  for (const [, list = ""] of source.matchAll(imports)) {
    for (const item of list.split(",")) {
      const local = item
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .at(-1)
        ?.trim();
      if (local) names.add(local);
    }
  }
  const namespaces = /import\s*\*\s*as\s+(\w+)\s+from\s*["'](?:node:)?child_process["']/g;
  for (const [, ns = ""] of source.matchAll(namespaces)) {
    for (const member of [
      "spawn",
      "spawnSync",
      "execFile",
      "execFileSync",
      "exec",
      "execSync",
      "fork",
    ]) {
      names.add(`${ns}.${member}`);
    }
  }
  for (const [, wrapped = "", inner = ""] of source.matchAll(
    /(\w+)\s*=\s*promisify\(\s*([\w.]+)\s*\)/g,
  )) {
    if (names.has(inner)) names.add(wrapped);
  }
  return [...names];
};

/**
 * Each launch in `source` that names git as a literal "git" in one of the forms below, as
 * written. A command held in a constant, or an imported `$`, is not seen.
 */
const gitLaunchesIn = (source: string): string[] => {
  const forms = [
    // Bun's array and object forms, and its shell.
    /\bBun\s*\.\s*(?:spawn|spawnSync)\s*\(\s*\[\s*["'`]git["'`]/g,
    /\bBun\s*\.\s*(?:spawn|spawnSync)\s*\(\s*\{[^}]*?\bcmd\s*:\s*\[\s*["'`]git["'`]/g,
    /\bBun\s*\.\s*\$\s*`\s*git\b/g,
    ...launcherNames(source).map(
      (name) => new RegExp(`(?<![\\w.])${escapeRegexLiteral(name)}\\s*\\(\\s*["'\`]git["'\`]`, "g"),
    ),
  ];
  return forms.flatMap((form) => [...source.matchAll(form)].map((match) => match[0]));
};

void test('no server source launches a literal "git" outside the launcher', () => {
  const root = join(import.meta.dirname, "..", "src");
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .flatMap((path) =>
      gitLaunchesIn(readFileSync(join(root, path), "utf8")).map(
        (launch) => `${path.split(sep).join("/")}: ${launch}`,
      ),
    );
  // The launcher's own two methods, and nothing else.
  assert.deepEqual(found.toSorted(), ['git.ts: execFileAsync("git"', 'git.ts: spawn("git"']);
});

void test('the launcher census sees a literal "git" in each listed launch form', () => {
  const caught = [
    `import { spawn as run } from "node:child_process";\nrun("git", ["status"]);`,
    `import { execFile as ef } from "child_process";\nconst p = promisify(ef);\np("git", []);`,
    `import * as cp from "node:child_process";\ncp.spawn("git", []);`,
    `import { execFileSync } from "node:child_process";\nexecFileSync('git', []);`,
    'Bun.spawn(["git", "status"]);',
    'Bun.spawn({ cwd: dir, cmd: ["git", "status"] });',
    "await Bun.$`git status`;",
  ];
  for (const source of caught) assert.equal(gitLaunchesIn(source).length, 1, source);
  // Another command, or a git string that is no launch, is not.
  assert.deepEqual(
    gitLaunchesIn(`import { spawn } from "node:child_process";\nspawn("gh", []);\nlog("git");`),
    [],
  );
});
