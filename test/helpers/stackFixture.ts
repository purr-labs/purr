import { pathToFileURL } from "node:url";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setGitLauncherForTests } from "../../src/git.ts";
import { fakeGitHub, type FakeGitHub } from "./fakeGitHub.ts";
import { tmpDir } from "./tmp.ts";

export const rewrite = (before: string, after: string, name = "lower") => ({
  ref: { name },
  beforeCommit: { oid: before },
  afterCommit: { oid: after },
});
export const historyPage = (nodes: unknown[], startCursor: string | null = null) =>
  JSON.stringify({
    data: {
      node: {
        timelineItems: {
          nodes,
          pageInfo: { hasPreviousPage: startCursor !== null, startCursor },
        },
      },
    },
  });
export const answerHistory = (gh: FakeGitHub, id: string, ...nodes: unknown[]) => {
  gh.respondWhen(`"id":"${id}"`, historyPage(nodes));
};

export const stackFixture = async (t: TestContext, conflict = false) => {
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
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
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
  gh.respondAlways("StackPreviousBases", historyPage([]));
  gh.respondAlways(
    "StackCommitter",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat", databaseId: 101 } } }),
  );
  const bound = gh.github.withLease(await gh.account.lease());
  const layers = [
    {
      number: 1,
      historyDepth: 8,
      changeId: "PR1",
      headName: "lower",
      baseName: "main",
      headOid: lower,
    },
    {
      number: 2,
      historyDepth: 8,
      changeId: "PR2",
      headName: "upper",
      baseName: "lower",
      headOid: upper,
    },
  ];
  const pushes: string[][] = [];
  const transport: { beforeDispatch?: () => void; failure?: string } = {};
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
          if (transport.failure) {
            return spawn(
              process.execPath,
              ["-e", "process.stdout.write(process.argv[1]);process.exitCode=1", transport.failure],
              { stdio: "pipe" },
            );
          }
        }
        // Only the test launcher can redirect a GitHub transport to this fixture.
        const cmd = args.map((x) =>
          x === "https://github.com/octo/smoke.git" ? pathToFileURL(dir).href : x,
        );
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
