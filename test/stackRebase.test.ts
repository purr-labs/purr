import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { cacheDir } from "../src/hostStorage.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";

const fixture = async (t: TestContext, conflict = false) => {
  const dir = tmpDir(t, "stack-test-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const commit = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git("add", file);
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  commit("common", "base");
  git("switch", "-qc", "lower");
  writeFileSync(join(dir, "parent-only"), "old value");
  git("add", "parent-only");
  const lower = commit("shared", "parent");
  git("switch", "-qc", "upper");
  const upper = commit(conflict ? "common" : "shared", "child");
  git("switch", "-q", "main");
  const trunk = commit("common", "new upstream");
  const gh = fakeGitHub(t);
  const bound = gh.github.withLease(await gh.account.lease());
  const layers = [
    { number: 1, changeId: "PR1", headName: "lower", baseName: "main", headOid: lower },
    { number: 2, changeId: "PR2", headName: "upper", baseName: "lower", headOid: upper },
  ];
  const pushes: string[][] = [];
  const transport: { beforeDispatch?: () => void } = {};
  const temporary = new Set<string>();
  t.after(
    setGitLauncherForTests((base) => ({
      ...base,
      spawn(args, opts) {
        const network =
          args.includes("fetch") || args.includes("push") || args.includes("ls-remote");
        if (!network || args.includes("--get-url")) {
          assert.equal(opts.env?.PURR_GIT_TOKEN, undefined);
          return base.spawn(args, opts);
        }
        assert.ok(args.includes("https://github.com/octo/smoke.git"));
        assert.equal(typeof opts.cwd, "string");
        assert.ok(opts.env?.PURR_GIT_TOKEN);
        assert.equal(opts.env?.GIT_DIR, undefined);
        assert.equal(opts.env?.GIT_WORK_TREE, undefined);
        temporary.add(String(opts.cwd));
        if (args.includes("push")) {
          pushes.push(args);
          transport.beforeDispatch?.();
        }
        // Only the test launcher can redirect a GitHub transport to this fixture.
        const cmd = args.map((x) => (x === "https://github.com/octo/smoke.git" ? dir : x));
        return base.spawn(["-c", "protocol.file.allow=always", ...cmd], {
          ...opts,
          env: { ...opts.env, GIT_ALLOW_PROTOCOL: "file", PURR_GIT_TOKEN: undefined },
        });
      },
    })),
  );
  const run = async (beforePush = async () => {}, cache?: string) => {
    try {
      return await bound.rebaseStack("octo/smoke", {
        layers,
        cacheDir: cache,
        beforePush,
        requireLiveWriter: () => {},
      });
    } finally {
      for (const cwd of temporary) assert.equal(existsSync(cwd), false);
    }
  };
  return { git, gh, layers, lower, upper, trunk, pushes, run, transport, commit, dir };
};

void test("replays just each layer and publishes both branches atomically without touching the checkout", async (t) => {
  const { git, run, pushes, trunk } = await fixture(t);
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("rev-parse", "lower^"), trunk);
  assert.equal(git("rev-parse", "upper^"), git("rev-parse", "lower"));
  assert.equal(git("show", "upper:shared"), "child");
  assert.equal(git("log", "--format=%s", "main..upper"), "child\nparent");
  assert.equal(git("status", "--porcelain", "--branch"), "## main");
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0]!.includes("--atomic"));
});

void test("a child of a rewritten branch uses the last verified old tip, never replays the old parent", async (t) => {
  const { git, run, layers, lower, gh, dir } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  // Changing the parent's patch defeats Git's patch-id deduplication. A
  // plain rebase would try to add this file again and conflict.
  writeFileSync(join(dir, "parent-only"), "amended");
  git("commit", "-qam", "changed parent", "--amend");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  gh.respondWhen(
    "StackPreviousBases",
    JSON.stringify({
      data: {
        node: {
          timelineItems: { nodes: [{ ref: { name: "lower" }, beforeCommit: { oid: lower } }] },
        },
      },
    }),
  );
  assert.deepEqual(await run(), [2]);
  assert.equal(git("show", "upper:parent-only"), "amended");
  assert.equal(git("rev-parse", "upper^"), layers[0]!.headOid);
  assert.equal(git("show", "upper:shared"), "child");
});

void test("a conflict in the last layer leaves even the clean first layer untouched", async (t) => {
  const { git, run, pushes, lower, upper } = await fixture(t, true);
  await assert.rejects(run(), { code: "update_conflict", failedAt: 2 });
  assert.deepEqual(pushes, []);
  assert.equal(git("rev-parse", "lower"), lower);
  assert.equal(git("rev-parse", "upper"), upper);
});

void test("a competing update at publication rejects the entire push", async (t) => {
  const { git, run, lower, trunk, transport, pushes } = await fixture(t);
  transport.beforeDispatch = () => {
    git("update-ref", "refs/heads/upper", trunk);
  };
  await assert.rejects(run(), { code: "head_moved" });
  assert.equal(pushes.length, 1);
  assert.equal(git("rev-parse", "lower"), lower);
  assert.equal(git("rev-parse", "upper"), trunk);
});

void test("an unverified old parent stops a rebase without publishing", async (t) => {
  const { git, run, layers, pushes, gh } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  gh.respondWhen(
    "StackPreviousBases",
    JSON.stringify({
      data: {
        node: {
          timelineItems: {
            nodes: [{ ref: { name: "other" }, beforeCommit: { oid: git("rev-parse", "main^") } }],
          },
        },
      },
    }),
  );
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
});

void test("a lease invalidated after preparation cannot publish the stack", async (t) => {
  const { run, gh, pushes } = await fixture(t);
  await assert.rejects(
    run(async () => {
      await gh.account.switchUser("token_other", { id: "U_other", login: "other" });
      gh.account.advance(60_000);
      await gh.account.lease();
    }),
    { name: "AccountChangedError" },
  );
  assert.deepEqual(pushes, []);
});

void test("a new commit on the parent can be picked up without replaying the shared history", async (t) => {
  const { git, run, layers, commit, gh } = await fixture(t);
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("extra", "another parent change");
  git("switch", "-q", "main");
  gh.respondWhen(
    "StackPreviousBases",
    JSON.stringify({ data: { node: { timelineItems: { nodes: [] } } } }),
  );
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("show", "upper:extra"), "another parent change");
  assert.equal(git("log", "--format=%s", "lower..upper"), "child");
});

void test("borrowing objects from Purr's complete cache leaves its refs untouched", async (t) => {
  const { git, dir, run, lower, upper } = await fixture(t);
  const root = join(cacheDir(), "repos");
  mkdirSync(root, { recursive: true });
  const cache = join(root, basename(dir));
  git("clone", "-q", "--bare", "--no-hardlinks", dir, cache);
  assert.deepEqual(await run(undefined, cache), [1, 2]);
  assert.equal(git("--git-dir=" + cache, "rev-parse", "lower"), lower);
  assert.equal(git("--git-dir=" + cache, "rev-parse", "upper"), upper);
});

void test("flattening a merge must not lose changes recorded only in its resolution", async (t) => {
  const { git, dir, run, commit, layers, pushes } = await fixture(t);
  git("switch", "-qc", "topic", "lower");
  commit("topic", "side change");
  git("switch", "-q", "upper");
  git("merge", "-q", "--no-ff", "--no-commit", "topic");
  writeFileSync(join(dir, "resolution"), "only in the merge");
  git("add", "resolution");
  git("commit", "-qm", "manual resolution");
  layers[1]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
  assert.equal(git("show", "upper:resolution"), "only in the merge");
});
