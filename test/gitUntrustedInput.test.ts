import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { ABSENT_BLOB } from "../src/state.ts";
import * as git from "../src/git.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

void test("gitArgv orders options, revisions, pathspecs, and literal paths safely", () => {
  assert.deepEqual(
    git.gitArgv({
      options: ["diff", "--name-status", "-z"],
      revs: ["base", "head"],
      pathspecs: [":(exclude)*.lock"],
      paths: ["src/a.ts", ":(top)b.ts"],
    }),
    [
      "diff",
      "--name-status",
      "-z",
      "--end-of-options",
      "base",
      "head",
      "--",
      ":(exclude)*.lock",
      ":(literal)src/a.ts",
      ":(literal):(top)b.ts",
    ],
  );

  assert.deepEqual(
    git.gitArgv({
      options: ["ls-files"],
      paths: ["file.txt"],
    }),
    ["ls-files", "--", ":(literal)file.txt"],
  );

  assert.deepEqual(
    git.gitArgv({
      options: ["rev-parse", "--verify"],
      revs: ["HEAD:sub"],
    }),
    ["rev-parse", "--verify", "--end-of-options", "HEAD:sub"],
  );

  assert.deepEqual(
    git.gitArgv({
      options: ["status", "-s"],
    }),
    ["status", "-s"],
  );
});

void test("rawDiffOrNull with pathspec magic in file name diffs as itself and includes modified sibling", async (t) => {
  const dir = tmpDir(t, "purr-diff-magic-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "backdoor.js"), "// legitimate code\nfunction clean() {}\n");
  sh(dir, "git add . && git commit -qm base");
  const base = sh(dir, "git rev-parse HEAD");

  mkdirSync(join(dir, ":(exclude)src"), { recursive: true });
  writeFileSync(join(dir, ":(exclude)src", "backdoor.js"), "// attacker payload\n");
  writeFileSync(
    join(dir, "src", "backdoor.js"),
    "// legitimate code\nfunction clean() {}\n// modification\n",
  );
  sh(dir, "git add . && git commit -qm 'add exploit and modify'");
  const head = sh(dir, "git rev-parse HEAD");

  const diff = await git.rawDiffOrNull({
    base,
    head,
    paths: [":(exclude)src/backdoor.js", "src/backdoor.js"],
    dir,
  });
  assert.notEqual(diff, null);
  assert.ok(diff !== null);

  assert.match(diff, /diff --git a\/src\/backdoor\.js b\/src\/backdoor\.js/);
  assert.match(diff, /\+\/\/ modification/);
  assert.match(
    diff,
    /diff --git a\/:\(exclude\)src\/backdoor\.js b\/:\(exclude\)src\/backdoor\.js/,
  );
});

void test("modesAt keys a file literally named :(top)src/x.js by its own name", async (t) => {
  const dir = tmpDir(t, "purr-modes-magic-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "x.js"), "regular\n");
  mkdirSync(join(dir, ":(top)src"), { recursive: true });
  writeFileSync(join(dir, ":(top)src", "x.js"), "magic\n");
  sh(dir, "git add . && git commit -qm init");
  const head = sh(dir, "git rev-parse HEAD");

  const magicPath = ":(top)src/x.js";
  const modes = await git.modesAt(head, [magicPath], dir);
  assert.ok(modes !== null);
  assert.equal(modes[magicPath], "100644");
  assert.equal(modes["src/x.js"], undefined);
});

void test("presentPaths and treeWithEntriesOf treat a file literally named :(top)src/x.js as itself", async (t) => {
  const dir = tmpDir(t, "purr-present-magic-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "x.js"), "regular\n");
  mkdirSync(join(dir, ":(top)src"), { recursive: true });
  writeFileSync(join(dir, ":(top)src", "x.js"), "magic\n");
  sh(dir, "git add . && git commit -qm init");
  const head = sh(dir, "git rev-parse HEAD");
  const headTree = sh(dir, "git rev-parse HEAD^{tree}");

  const magicPath = ":(top)src/x.js";
  const present = await git.presentPaths(head, [magicPath], dir);
  assert.ok(present.has(magicPath), "presentPaths must find literal :(top)src/x.js");
  assert.ok(!present.has("src/x.js"), "presentPaths must not alias :(top)src/x.js to src/x.js");

  const emptyTree = sh(dir, "git mktree < /dev/null");
  const graftedTree = await git.treeWithEntriesOf(emptyTree, headTree, [magicPath], dir);
  assert.ok(graftedTree !== null, "treeWithEntriesOf should succeed");
  const graftedPresent = await git.presentPaths(graftedTree, [magicPath, "src/x.js"], dir);
  assert.ok(graftedPresent.has(magicPath), "grafted tree must contain :(top)src/x.js");
  assert.ok(!graftedPresent.has("src/x.js"), "grafted tree must not contain src/x.js");
});

void test("fileHistory for a file literally named :(top)src/x.js lists its own commits", async (t) => {
  const dir = tmpDir(t, "purr-history-magic-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "x.js"), "regular\n");
  sh(dir, "git add . && git commit -qm 'commit for regular'");

  mkdirSync(join(dir, ":(top)src"), { recursive: true });
  writeFileSync(join(dir, ":(top)src", "x.js"), "magic\n");
  sh(dir, "git add . && git commit -qm 'commit for magic'");
  const head = sh(dir, "git rev-parse HEAD");

  const magicPath = ":(top)src/x.js";
  const history = await git.fileHistory(head, magicPath, dir);
  assert.equal(history.commits.length, 1);
  assert.equal(history.commits[0]!.subject, "commit for magic");
  assert.equal(history.commits[0]!.path, magicPath);
});

void test("fileHistory tracks renames when paths are wrapped with literalPathspec", async (t) => {
  const dir = tmpDir(t, "purr-history-rename-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  writeFileSync(join(dir, "old-name.txt"), "line1\nline2\nline3\n");
  sh(dir, "git add . && git commit -qm first");

  sh(dir, "git mv old-name.txt new-name.txt");
  writeFileSync(join(dir, "new-name.txt"), "line1\nline2\nline3\nline4\n");
  sh(dir, "git add . && git commit -qm second");
  const head = sh(dir, "git rev-parse HEAD");

  const history = await git.fileHistory(head, "new-name.txt", dir);
  assert.equal(history.commits.length, 2);
  assert.equal(history.commits[0]!.subject, "second");
  assert.equal(history.commits[1]!.subject, "first");
  assert.equal(history.commits[0]!.path, "new-name.txt");
  assert.equal(history.commits[1]!.path, "old-name.txt");
});

void test("blob lookup resolves paths with newlines or carriage returns and treats gitlinks and directories as absent in batch and single paths", async (t) => {
  const dir = tmpDir(t, "purr-blob-lookup-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  const nlPath = "dir\nname.txt";
  const crPath = "tail\r";
  writeFileSync(join(dir, "regular.txt"), "regular content\n");
  writeFileSync(join(dir, nlPath), "newline content\n");
  writeFileSync(join(dir, crPath), "cr content\n");
  mkdirSync(join(dir, "dirdir"));
  writeFileSync(join(dir, "dirdir", "nested.txt"), "hello\n");
  sh(dir, "git add -A && git commit -qm files");

  const fakeSubmoduleCommit = "1".repeat(40);
  execFileSync("git", [
    "-C",
    dir,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${fakeSubmoduleCommit},sub`,
  ]);
  sh(dir, "git commit -qm 'add submodule'");
  const head = sh(dir, "git rev-parse HEAD");

  const expectedRegular = sh(dir, `git rev-parse ${head}:regular.txt`);
  const expectedNl = sh(dir, `git rev-parse --verify --quiet --end-of-options "${head}:${nlPath}"`);
  const expectedCr = sh(dir, `git rev-parse --verify --quiet --end-of-options "${head}:${crPath}"`);

  assert.equal(await git.blobAt(head, "regular.txt", dir), expectedRegular);
  assert.equal(await git.blobAt(head, nlPath, dir), expectedNl);
  assert.equal(await git.blobAt(head, crPath, dir), expectedCr);
  assert.equal(await git.blobAt(head, "sub", dir), ABSENT_BLOB);
  assert.equal(await git.blobAt(head, "dirdir", dir), ABSENT_BLOB);
  assert.equal(await git.blobAt(head, "nonexistent.txt", dir), ABSENT_BLOB);

  const allPaths = ["regular.txt", nlPath, crPath, "sub", "dirdir", "nonexistent.txt"];
  const blobs = await git.blobsAt(head, allPaths, dir);
  assert.equal(blobs["regular.txt"], expectedRegular);
  assert.equal(blobs[nlPath], expectedNl);
  assert.equal(blobs[crPath], expectedCr);
  assert.equal(blobs["sub"], ABSENT_BLOB);
  assert.equal(blobs["dirdir"], ABSENT_BLOB);
  assert.equal(blobs["nonexistent.txt"], ABSENT_BLOB);

  const checkedBlobs = await git.blobsAtChecked(head, allPaths, dir);
  assert.ok(checkedBlobs !== null);
  assert.deepEqual(checkedBlobs, blobs);
});

const fakeBatchRunner = (stdout: string): git.GitRunner => ({
  run: async () => "",
  tryRun: async () => null,
  runWithInput: async () => stdout,
});

void test("blobsAtChecked returns null when output line count does not match path count", async () => {
  assert.equal(
    await git.blobsAtChecked(
      "HEAD",
      ["a.txt", "b.txt"],
      undefined,
      fakeBatchRunner(`${"1".repeat(40)} blob\n`),
    ),
    null,
  );
  assert.equal(await git.blobsAtChecked("HEAD", ["a.txt"], undefined, fakeBatchRunner("")), null);
  assert.equal(
    await git.blobsAtChecked(
      "HEAD",
      ["a.txt"],
      undefined,
      fakeBatchRunner(`${"1".repeat(40)} blob\n${"2".repeat(40)} blob\n`),
    ),
    null,
  );

  const ok = await git.blobsAtChecked(
    "HEAD",
    ["a.txt"],
    undefined,
    fakeBatchRunner(`${"1".repeat(40)} blob\n`),
  );
  assert.deepEqual(ok, { "a.txt": "1".repeat(40) });
});

void test("blobsSince reads any path, and leaves out what went and what stayed", async (t) => {
  const dir = tmpDir(t, "purr-blobs-since-");
  sh(dir, "git init -q && git config user.email a@b && git config user.name a");
  const names = ["plain.txt", "new\nline", "tab\tand space", ":100644 a b c M", "gone", "same"];
  for (const name of names.slice(3)) writeFileSync(join(dir, name), "old\n");
  sh(dir, "git add -A && git commit -qm one");
  const from = sh(dir, "git rev-parse HEAD");
  for (const name of names.slice(0, 4)) writeFileSync(join(dir, name), "new\n");
  sh(dir, "git rm -q gone && git add -A && git commit -qm two");
  const blob = sh(dir, "git rev-parse HEAD:plain.txt");
  const blobs = await git.blobsSince(from, "HEAD", dir);
  assert.deepEqual(blobs, new Map(names.slice(0, 4).map((name) => [name, blob])));
  assert.deepEqual(await git.blobsSince("1".repeat(40), "HEAD", dir), new Map());
});

void test("fetchPullRequest validates baseRefName via check-ref-format and fetches with safe argv", async (t) => {
  const dir = tmpDir(t, "purr-fetch-base-");
  sh(dir, "git init -q --bare");

  const testBranch = async (baseRefName: string): Promise<string[][]> => {
    const calls: string[][] = [];
    const fakeRunner: git.GitRunner = {
      run: async (args) => {
        calls.push(args);
        if (args.includes("FETCH_HEAD")) return "f".repeat(40);
        if (args.some((a) => a.includes("^"))) return "e".repeat(40);
        return "";
      },
      tryRun: async (args) => {
        calls.push(args);
        const checkIdx = args.indexOf("check-ref-format");
        if (checkIdx !== -1) {
          const name = args[checkIdx + 2] ?? "";
          if (name.startsWith("-") || name.includes("*") || name.includes(":")) {
            return null;
          }
          return `${name}\n`;
        }
        if (args.includes("fetch")) return "";
        if (args.includes("merge-base")) return "m".repeat(40);
        return null;
      },
      runWithInput: async (args) => {
        calls.push(args);
        return "";
      },
    };

    const pr: git.PullRequestRef = {
      number: 1,
      baseRefName,
      commits: [{ oid: "a".repeat(40) }],
    };

    await git.fetchPullRequest(pr, {
      runner: fakeRunner,
      managed: false,
      dir,
      account: fakeAccount({ host: "github.com" }),
    });

    return calls;
  };

  const mainCalls = await testBranch("main");
  const mainFetches = mainCalls.filter(
    (call) => call.includes("fetch") && !call.some((a) => a.includes("pull/1/head")),
  );
  assert.equal(mainFetches.length, 1);
  assert.deepEqual(mainFetches[0], [
    "-C",
    dir,
    "fetch",
    "--quiet",
    "origin",
    "--end-of-options",
    "refs/heads/main",
  ]);

  const abCalls = await testBranch("a:b");
  const abFetches = abCalls.filter(
    (call) => call.includes("fetch") && !call.some((a) => a.includes("pull/1/head")),
  );
  assert.equal(abFetches.length, 0, "must not fetch branch with colon");

  const starCalls = await testBranch("feature/*");
  const starFetches = starCalls.filter(
    (call) => call.includes("fetch") && !call.some((a) => a.includes("pull/1/head")),
  );
  assert.equal(starFetches.length, 0, "must not fetch branch with glob wildcard");

  const dashCalls = await testBranch("--depth=1");
  const dashFetches = dashCalls.filter(
    (call) => call.includes("fetch") && !call.some((a) => a.includes("pull/1/head")),
  );
  assert.equal(dashFetches.length, 0, "must not fetch branch starting with dash");
});

void test("rawDiffOrNull output does not invoke external textconv driver or diff driver", async (t) => {
  const dir = tmpDir(t, "purr-textconv-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  writeFileSync(join(dir, ".gitattributes"), "*.txt diff=evil\n");
  writeFileSync(join(dir, "file.txt"), "original\n");
  sh(dir, "git add . && git commit -qm base");
  const base = sh(dir, "git rev-parse HEAD");

  writeFileSync(join(dir, "file.txt"), "modified\n");
  sh(dir, "git add . && git commit -qm head");
  const head = sh(dir, "git rev-parse HEAD");

  sh(dir, "git config diff.evil.textconv \"sh -c 'echo PWNED'\"");
  sh(dir, "git config diff.evil.command \"sh -c 'echo EXTPWNED'\"");

  const diff = await git.rawDiffOrNull({
    base,
    head,
    path: "file.txt",
    dir,
  });
  assert.notEqual(diff, null);
  assert.ok(diff !== null);

  assert.ok(
    !diff.includes("EXTPWNED"),
    "diff output must not contain EXTPWNED from external diff command",
  );
  assert.ok(!diff.includes("PWNED"), "diff output must not contain PWNED from textconv");
  assert.match(diff, /-original/);
  assert.match(diff, /\+modified/);
});

void test("chainLog prevents forged records when commit message contains delimiter bytes", async (t) => {
  const dir = tmpDir(t, "purr-chainlog-delimiter-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");

  writeFileSync(join(dir, "file.txt"), "initial\n");
  sh(dir, "git add . && git commit -qm 'base commit'");
  const base = sh(dir, "git rev-parse HEAD");

  const fakeOid = "9".repeat(40);
  const maliciousMessage = `Real message\x1e${fakeOid} ${base} FakeAuthor fake@evil.com Forged`;
  writeFileSync(join(dir, "file.txt"), "modified\n");
  sh(dir, "git add .");
  execFileSync("git", ["-C", dir, "commit", "-m", maliciousMessage], { encoding: "utf8" });
  const head = sh(dir, "git rev-parse HEAD");

  const commits = await git.chainLog(base, head, dir);
  assert.ok(commits !== null);
  assert.equal(commits.length, 1, "must return exactly 1 real commit, ignoring forged record");
  assert.equal(commits[0]!.oid, head);
  assert.deepEqual(commits[0]!.parents, [base]);
});

void test("commitMeta parses correctly when commit text contains delimiter bytes", async (t) => {
  const dir = tmpDir(t, "purr-commitmeta-delimiter-");
  sh(dir, "git init -q -b main");

  writeFileSync(join(dir, "file.txt"), "hello\n");
  sh(dir, "git add .");
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=Attacker\x1fFakeField",
      "-c",
      "user.email=t@t",
      "commit",
      "-m",
      "subject line\n\nbody line",
    ],
    { encoding: "utf8" },
  );
  const head = sh(dir, "git rev-parse HEAD");

  const meta = await git.commitMeta(head, dir);
  assert.equal(meta.author, "Attacker\x1fFakeField");
  assert.equal(meta.subject, "subject line");
  assert.equal(meta.body, "body line");
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(meta.date), "date must be parsed correctly");
});

void test("a failed combined fetch falls back to the existing missing-base behavior", async (t) => {
  const dir = tmpDir(t, "purr-fetch-missing-base-");
  sh(dir, "git init -q --bare");
  const calls: string[][] = [];
  const head = "a".repeat(40);
  const parent = "b".repeat(40);
  const runner: git.GitRunner = {
    run: async (args) => {
      calls.push(args);
      if (args.includes("FETCH_HEAD")) return head;
      if (args.some((arg) => arg.endsWith("^"))) return parent;
      return "";
    },
    tryRun: async (args) => {
      calls.push(args);
      if (args.includes("check-ref-format")) return "main";
      return null;
    },
    runWithInput: async () => "",
  };
  const range = await git.fetchPullRequest(
    { number: 1, baseRefName: "main", commits: [{ oid: head }] },
    { dir, runner, account: fakeAccount({ host: "github.com" }) },
  );
  assert.equal(range.head, head);
  assert.equal(range.base, parent);
  const fetches = calls.filter((args) => args.includes("fetch"));
  assert.equal(fetches.length, 3);
  assert.ok(fetches[0]?.includes("pull/1/head") && fetches[0]?.includes("refs/heads/main"));
  assert.ok(fetches[1]?.includes("pull/1/head"));
  assert.ok(fetches[2]?.includes("refs/heads/main"));
});

void test("a complete clone with both tips present needs no fetch", async (t) => {
  const dir = tmpDir(t, "purr-fetch-present-");
  sh(dir, "git init -q --bare");
  const head = "a".repeat(40),
    tip = "b".repeat(40),
    base = "c".repeat(40);
  const calls: string[][] = [];
  let presenceEnv: NodeJS.ProcessEnv | undefined;
  const runner: git.GitRunner = {
    run: async (args) => {
      calls.push(args);
      return "";
    },
    tryRun: async (args) => {
      calls.push(args);
      return args.includes("merge-base") ? base : "main";
    },
    runWithInput: async (args, _input, env) => {
      presenceEnv = env;
      calls.push(args);
      return `${head} commit 100\n${tip} commit 100\n`;
    },
  };
  const range = await git.fetchPullRequest(
    { number: 1, baseRefName: "main", headRefOid: head, baseTip: tip, commits: [{ oid: head }] },
    { dir, runner, account: fakeAccount({ host: "github.com" }) },
  );
  assert.equal(presenceEnv?.GIT_NO_LAZY_FETCH, "1");
  assert.equal(range.head, head);
  assert.equal(range.base, base);
  assert.equal(calls.filter((args) => args.includes("fetch")).length, 0);
});
