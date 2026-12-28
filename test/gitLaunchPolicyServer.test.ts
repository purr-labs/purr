// The git launcher's policy where the server picks a repository: a GitHub clone being made
// follows its destination, never the process's working directory, and a clone the server
// selects is classified by where it really is. And the move worker's git, which runs in its
// own thread, gets the same policy.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Server } from "node:http";
import { prApiPath } from "@purr/api-types";

import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { createDeepener, spawnDeepenStep } from "../src/deepen.ts";
import { savePolicy } from "../src/storage.ts";
import { createDisposerScope } from "../src/cache.ts";
import { localGitEnv } from "../src/git.ts";
import { MoveService } from "../src/moveService.ts";
import type { MoveWorkerDetectRequest } from "../src/moveWorker.ts";
import { githubChangeRef } from "../src/providers/dispatch.ts";
import { ensureLocalChangeDir } from "../src/providers/local/namespace.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { makeScratchRemote, prJson, type ScratchRemote } from "./helpers/scratchRemote.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { withEnv } from "./helpers/env.ts";
import { recordGitLaunches, type GitLaunchRecord } from "./helpers/gitSpawnLog.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

const isLocal = (launch: GitLaunchRecord): boolean => launch.args.includes("protocol.allow=never");

/** Temp state and cache dirs (canonical), a scratch remote, and the server's fake GitHub. */
const world = async (
  t: TestContext,
  options: { shallow?: boolean; repoPath?: (fixture: ScratchRemote) => string } = {},
) => {
  const root = realpathSync(tmpDir(t, "purr-policy-server-"));
  const state = join(root, "state");
  const cache = join(root, "cache");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(cache, "repos"), { recursive: true });
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: cache, PURR_HISTORY: undefined });
  resetConnectivity();
  t.after(() => resetConnectivity());
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 5, prCommits: 2 });
  savePolicy({ idleDays: 30, maxBytes: 0, history: "after-open" });
  if (options.repoPath) {
    writeStateFile(state, `${fixture.owner}/${fixture.repo}`, fixture.number, {
      repoPath: options.repoPath(fixture),
    });
  }
  const gh = fakeGitHub(t, { defaultDeny: true });
  const deepen = options.shallow
    ? createDeepener({
        github: gh.github,
        commitsTotal: () => Promise.resolve(7),
        spawn: spawnDeepenStep,
        scope: createDisposerScope(),
      })
    : undefined;
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    ...(deepen ? { deepen } : {}),
    cloneRemoteUrl: () => fixture.originDir,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const open = async (): Promise<number> => {
    gh.respondWhen("PurrPullRequest", prJson(fixture));
    gh.respondWhen(
      "compare/",
      JSON.stringify({ merge_base_commit: { sha: fixture.mergeBase }, files: [] }),
    );
    const { owner, repo, number } = fixture;
    const locator = builtLocator("github.com", { owner, repo, number });
    const response = await fetch(
      `http://127.0.0.1:${address.port}${prApiPath({ locator })}/session`,
    );
    await response.text();
    return response.status;
  };
  const base = `http://127.0.0.1:${address.port}`;
  return { base, cache, fixture, open };
};

/** Runs the rest of the test with the process's working directory inside the namespace. */
const startedInsideNamespace = (t: TestContext): void => {
  const inside = ensureLocalChangeDir("state", "demo", "sandbox", 1);
  const previous = process.cwd();
  process.chdir(inside);
  t.after(() => process.chdir(previous));
};

for (const shallow of [false, true]) {
  void test(`started inside a local namespace, purr opens an uncached GitHub PR through the ${shallow ? "shallow init" : "eager clone"} with GitHub's git`, async (t) => {
    const { cache, open } = await world(t, { shallow });
    startedInsideNamespace(t);
    const launches = recordGitLaunches(t);
    assert.equal(await open(), 200);

    // The working directory really was local: a cwd launch got the local policy.
    assert.ok(launches.some(isLocal), "some cwd launch ran under the local policy");
    const made = launches.find((launch) =>
      shallow ? launch.args.includes("init") : launch.args.includes("clone"),
    );
    assert.ok(made, "the clone was made");
    assert.equal(isLocal(made), false, made.args.join(" "));
    assert.equal(made.env?.GIT_ASKPASS, "", "gitEnv's environment, as the caller built it");
    // Both start in GitHub's own directory, their argv as before.
    assert.equal(made.cwd, cache);
    assert.notEqual(made.args[0], "-C");
    if (!shallow) {
      assert.notEqual(made.env?.GIT_CONFIG_GLOBAL, localGitEnv().GIT_CONFIG_GLOBAL);
      const verify = launches.find((launch) => launch.args.includes("ls-remote"));
      assert.deepEqual(verify?.args.slice(0, 2), ["-C", cache], "the URL check ran from there too");
    }
    // And purr's git config read the user's settings from there, not the namespace.
    const configRead = launches.find((launch) => launch.args.includes("--show-scope"));
    if (configRead) assert.equal(isLocal(configRead), false, configRead.args.join(" "));
  });
}

/**
 * Asserts no launch ran at `alias` (the path as selected), and every launch at `real` (where
 * it leads, inside a namespace) ran under the local policy.
 */
const assertGitFollowsCanonical = (
  launches: GitLaunchRecord[],
  alias: string,
  real: string,
): void => {
  const atAlias = launches.filter((launch) => launch.args.some((arg) => arg.startsWith(alias)));
  assert.deepEqual(
    atAlias.map((launch) => launch.args.join(" ")),
    [],
    "no git ran at the selected alias",
  );
  const atReal = launches.filter((launch) => launch.args.some((arg) => arg.startsWith(real)));
  assert.ok(atReal.length > 0, "git ran at the canonical path");
  for (const launch of atReal) assert.ok(isLocal(launch), launch.args.join(" "));
};

/** A clone of `fixture`'s origin inside the namespace; `bare` for a cache clone's shape. */
const cloneInNamespace = (fixture: ScratchRemote, bare: boolean): string => {
  const real = join(ensureLocalChangeDir("repos", "demo", "sandbox", 1), fixture.repo);
  builderGit("clone", "-q", ...(bare ? ["--bare"] : []), fixture.originDir, real);
  return real;
};

void test("a saved clone path that is a symlink into a local namespace runs no git before it is canonical", async (t) => {
  let real = "";
  let alias = "";
  const { open } = await world(t, {
    repoPath: (fixture) => {
      real = cloneInNamespace(fixture, false);
      alias = join(tmpDir(t, "purr-policy-alias-"), "clone");
      symlinkSync(real, alias);
      return alias;
    },
  });
  const launches = recordGitLaunches(t);
  assert.equal(await open(), 200);
  assertGitFollowsCanonical(launches, alias, real);
});

void test("a cache slot under a symlink into a local namespace is probed and read canonical", async (t) => {
  const { cache, fixture, open } = await world(t);
  const real = cloneInNamespace(fixture, true);
  // The slot's owner directory is a symlink: the slot itself is a real bare clone.
  const owner = join(cache, "repos", fixture.owner);
  symlinkSync(join(real, ".."), owner);
  const slot = join(owner, fixture.repo);
  const launches = recordGitLaunches(t);
  assert.equal(await open(), 200);
  assertGitFollowsCanonical(launches, slot, real);
});

void test("a repo read with no session reads a symlinked cache slot at its canonical path", async (t) => {
  const { base, fixture } = await world(t);
  const real = cloneInNamespace(fixture, true);
  const slot = cloneDirFor({ host: "github.com", owner: fixture.owner, repo: fixture.repo });
  mkdirSync(join(slot, ".."), { recursive: true });
  symlinkSync(real, slot);
  const launches = recordGitLaunches(t);
  const response = await fetch(
    `${base}/api/repos/${fixture.owner}/${fixture.repo}/blob?path=f.txt&rev=${fixture.mainTip}`,
  );
  assert.equal(response.status, 200, await response.text());
  assertGitFollowsCanonical(launches, slot, real);
});

/** A `git` first on PATH that logs each call's argv and environment, then runs the real git. */
const loggingGit = (
  t: TestContext,
  /** Calls naming `dir` wait, once logged, while `dir` is there and `gate` isn't. */
  held?: { dir: string; gate: string },
): (() => { args: string; env: Record<string, string> }[]) => {
  const bin = tmpDir(t, "purr-policy-bin-");
  const log = join(bin, "log");
  mkdirSync(log);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(bin, "git");
  writeFileSync(
    script,
    // One file per call, renamed when whole: calls run at once, and a shared log would mix them.
    `#!/bin/sh\nf=$(mktemp "${log}/XXXXXX")\n{ printf 'ARGS %s\\n' "$*"; env; } > "$f"\nmv "$f" "$f.call"\n${
      held
        ? `case " $* " in *" -C ${held.dir} "*) while [ -d "${held.dir}" ] && [ ! -e "${held.gate}" ]; do sleep 0.05; done;; esac\n`
        : ""
    }exec "${real}" "$@"\n`,
  );
  chmodSync(script, 0o755);
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
  // Variables the logging shell itself sets.
  const shell = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
  return () =>
    readdirSync(log)
      .filter((name) => name.endsWith(".call"))
      .map((name) => {
        const [first = "", ...lines] = readFileSync(join(log, name), "utf8").split("\n");
        const env: Record<string, string> = {};
        for (const line of lines) {
          const at = line.indexOf("=");
          if (at > 0 && !shell.has(line.slice(0, at))) env[line.slice(0, at)] = line.slice(at + 1);
        }
        return { args: first.slice("ARGS ".length), env };
      });
};

void test("the move worker's diff gets the local policy in a namespace and GitHub's env elsewhere, in either order and on a replacement worker", async (t) => {
  const root = realpathSync(tmpDir(t, "purr-policy-moves-"));
  withEnv(t, { PURR_STATE_DIR: join(root, "state"), PURR_CACHE_DIR: join(root, "cache") });
  const build = (dir: string, salt: string): { base: string; head: string } => {
    builderGit("init", "-q", "-b", "main", dir);
    const body = Array.from({ length: 12 }, (_, i) => `export const ${salt}${i} = ${i};`).join(
      "\n",
    );
    writeFileSync(join(dir, "a.ts"), `${body}\n`);
    builderGit("-C", dir, "add", "a.ts");
    builderGit("-C", dir, "commit", "-qm", "base");
    const base = builderGit("-C", dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "b.ts"), `${body}\n`);
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    builderGit("-C", dir, "add", "a.ts", "b.ts");
    builderGit("-C", dir, "commit", "-qm", "move");
    return { base, head: builderGit("-C", dir, "rev-parse", "HEAD") };
  };
  const local = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  const localRevs = build(local, "first");
  const github = join(root, "github");
  const githubRevs = build(github, "second");
  const later = ensureLocalChangeDir("repos", "demo", "sandbox", 2);
  const laterRevs = build(later, "third");
  const retried = ensureLocalChangeDir("repos", "demo", "sandbox", 4);
  const retriedRevs = build(retried, "fourth");
  const slow = join(root, "slow");
  const slowRevs = build(slow, "fifth");
  const slowJobFailed = join(root, "slow-job-failed");
  const logged = loggingGit(t, { dir: retried, gate: slowJobFailed });
  /** The worker each move job was sent to, in order. */
  const sent: { worker: Worker; id: number; dir: string }[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- called with its own worker below
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(
    Worker.prototype,
    "postMessage",
    function (this: Worker, message: MoveWorkerDetectRequest) {
      if (message.type === "detect")
        sent.push({ worker: this, id: message.id, dir: message.repoDir });
      postMessage.call(this, message);
    },
  );
  withEnv(t, { GH_TOKEN: "sentinel-credential-value" });

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const service = new MoveService({ scope });
  t.after(() => service.terminate());
  const jobs = [
    { dir: local, revs: localRevs, number: 1 },
    { dir: github, revs: githubRevs, number: 2 },
    { dir: later, revs: laterRevs, number: 3 },
  ];
  for (const job of jobs) {
    const moves = await service.getMoves({
      repoDir: job.dir,
      baseRev: job.revs.base,
      headRev: job.revs.head,
      prRef: githubChangeRef("github.com", { owner: "octo", repo: "widgets", number: job.number }),
      whitespaceMode: "shown",
    });
    assert.ok(Array.isArray(moves.moves));
  }
  // A GitHub job that outlives its timeout takes its worker down; the local job sent while
  // that worker is busy is retried on the replacement worker, under the local policy there too.
  // Its git waits for that timeout, so the first worker can't finish it however slow the machine.
  const timedOut = service.getMoves({
    repoDir: slow,
    baseRev: slowRevs.base,
    headRev: slowRevs.head,
    prRef: githubChangeRef("github.com", { owner: "octo", repo: "widgets", number: 5 }),
    options: { cpuBurnMs: 5000 },
    timeoutMs: 1500,
  });
  const diffedAt = (dir: string): number =>
    logged().filter((call) => call.args.includes(`-C ${dir} `) && / diff /.test(call.args)).length;
  while (diffedAt(slow) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  const replaced = service.getMoves({
    repoDir: retried,
    baseRev: retriedRevs.base,
    headRev: retriedRevs.head,
    prRef: githubChangeRef("github.com", { owner: "octo", repo: "widgets", number: 4 }),
    timeoutMs: 15_000,
  });
  const settled: string[] = [];
  await Promise.allSettled([
    timedOut.catch((error: unknown) => {
      settled.push(`timed out: ${String(error)}`);
      writeFileSync(slowJobFailed, "");
    }),
    replaced.then(() => settled.push("replaced")),
  ]);
  assert.equal(settled.length, 2, JSON.stringify(settled));
  assert.match(settled[0] ?? "", /^timed out: .*timed out/i, "the slow job failed first");
  assert.equal(settled[1], "replaced", "then the local job finished, on the replacement worker");
  const diffs = logged().filter((call) => / diff /.test(` ${call.args} `));
  // Sent once to the worker the slow job held, then once to its replacement. A retry keeps the
  // job's id; the background pass over the same change, once the job is done, has its own.
  const slowWorker = sent.find((job) => job.dir === slow)?.worker;
  const localJob = sent.find((job) => job.dir === retried)?.id;
  const sentTo = sent.filter((job) => job.id === localJob).map((job) => job.worker);
  assert.equal(sentTo.length, 2);
  assert.equal(sentTo[0], slowWorker);
  assert.notEqual(sentTo[1], slowWorker);
  const atLocal = diffs.filter((call) =>
    [local, later, retried].some((dir) => call.args.includes(`-C ${dir} `)),
  );
  const atGitHub = diffs.filter((call) =>
    [github, slow].some((dir) => call.args.includes(`-C ${dir} `)),
  );
  assert.deepEqual(
    [local, later, retried, github, slow].map(
      (dir) => diffs.filter((call) => call.args.includes(`-C ${dir} `)).length > 0,
    ),
    [true, true, true, true, true],
    JSON.stringify(diffs.map((d) => d.args)),
  );
  for (const call of atLocal) {
    assert.ok(call.args.startsWith("-c protocol.allow=never -c protocol.file.allow=always "));
    assert.deepEqual(call.env, localGitEnv());
  }
  for (const call of atGitHub) {
    assert.ok(!call.args.includes("protocol.allow=never"));
    assert.equal(call.env.GH_TOKEN, "sentinel-credential-value");
    assert.equal(call.env.GIT_ASKPASS, "");
  }
});
