import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { resolveLaunchTarget } from "../src/launchTarget.ts";
import { SubjectNotFoundError } from "../src/githubErrors.ts";

void test("resolveLaunchTarget: no argument inside a clone on a branch without a PR returns null", async (t) => {
  const root = tmpDir(t, "launch-target-no-arg-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);
  execFileSync("git", ["-C", root, "checkout", "-qb", "no-pr-branch"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  // No PR for current branch throws SubjectNotFoundError on pullRequest()
  gh.respondAlways("pullRequest", {
    status: 404,
    body: { message: "Not Found", errors: [{ type: "NOT_FOUND" }] },
  });

  const resolved = await resolveLaunchTarget(gh.github);
  assert.equal(resolved, null, "inferred branch without PR must resolve to null");
});

void test("resolveLaunchTarget: explicit number target with no PR throws", async (t) => {
  const root = tmpDir(t, "launch-target-num-no-pr-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways("PurrPullRequest", {
    status: 404,
    body: { message: "Not Found" },
  });

  await assert.rejects(
    resolveLaunchTarget(gh.github, "999"),
    (err: unknown) =>
      err instanceof SubjectNotFoundError ||
      (err instanceof Error && /not found/i.test(err.message)),
  );
});

void test("resolveLaunchTarget: explicit branch target with no PR throws", async (t) => {
  const root = tmpDir(t, "launch-target-branch-no-pr-");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "test"]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@test"]);
  writeFileSync(join(root, "file.txt"), "hello\n");
  execFileSync("git", ["-C", root, "add", "file.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);

  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways("pullRequest", {
    status: 404,
    body: { message: "no pull requests found for branch 'feature-without-pr'" },
  });

  await assert.rejects(
    resolveLaunchTarget(gh.github, "feature-without-pr"),
    (err: unknown) =>
      err instanceof SubjectNotFoundError ||
      (err instanceof Error && /no pull requests found/i.test(err.message)),
  );
});

void test("resolveLaunchTarget: bare number outside a clone throws cannot resolve message", async (t) => {
  const nonCloneDir = tmpDir(t, "launch-target-outside-clone-");

  const prevCwd = process.cwd();
  process.chdir(nonCloneDir);
  t.after(() => process.chdir(prevCwd));

  const gh = fakeGitHub(t);

  await assert.rejects(
    resolveLaunchTarget(gh.github, "123"),
    /cannot resolve "123" — pass a PR URL or owner\/repo#N, or run inside a clone/,
  );
});

void test("resolveLaunchTarget: PR URL resolves anywhere without clone", async (t) => {
  const nonCloneDir = tmpDir(t, "launch-target-url-");

  const prevCwd = process.cwd();
  process.chdir(nonCloneDir);
  t.after(() => process.chdir(prevCwd));

  const gh = fakeGitHub(t);

  const res = await resolveLaunchTarget(gh.github, "https://github.com/octo/smoke/pull/42");
  assert.deepEqual(res, { owner: "octo", repo: "smoke", number: 42 });
});
