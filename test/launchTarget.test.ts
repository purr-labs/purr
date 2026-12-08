import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { launchIntent, resolveLaunchTarget } from "../src/launchTarget.ts";
import { SubjectNotFoundError } from "../src/githubErrors.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const GITHUB = { origin: "https://github.com", capabilities: PROVIDER_COLUMNS.github };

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

  const resolved = await resolveLaunchTarget(gh.github, undefined, GITHUB);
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
    resolveLaunchTarget(gh.github, "999", GITHUB),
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
    resolveLaunchTarget(gh.github, "feature-without-pr", GITHUB),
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
    resolveLaunchTarget(gh.github, "123", GITHUB),
    /cannot resolve "123" — pass a PR URL or owner\/repo#N, or run inside a clone/,
  );
});

void test("resolveLaunchTarget: PR URL resolves anywhere without clone", async (t) => {
  const nonCloneDir = tmpDir(t, "launch-target-url-");

  const prevCwd = process.cwd();
  process.chdir(nonCloneDir);
  t.after(() => process.chdir(prevCwd));

  const gh = fakeGitHub(t);

  const res = await resolveLaunchTarget(gh.github, "https://github.com/octo/smoke/pull/42", GITHUB);
  assert.deepEqual(res, { owner: "octo", repo: "smoke", number: 42 });
});

/** A git clone of octo/smoke as the cwd, for the in-clone paths. */
const insideClone = (t: TestContext, name: string): void => {
  const root = tmpDir(t, name);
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
};

void test("resolveLaunchTarget: an Enterprise PR URL on :8443 opens outside a clone", async (t) => {
  const prevCwd = process.cwd();
  process.chdir(tmpDir(t, "launch-target-ghe-url-"));
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t, { host: "ghe.example:8443" });
  const res = await resolveLaunchTarget(gh.github, "https://ghe.example:8443/o/r/pull/1", {
    origin: "https://ghe.example:8443",
    capabilities: GITHUB.capabilities,
  });
  assert.deepEqual(res, { owner: "o", repo: "r", number: 1 });
});

void test("resolveLaunchTarget: a URL that is not a PR on the origin is refused as such, even outside a clone", async (t) => {
  const prevCwd = process.cwd();
  process.chdir(tmpDir(t, "launch-target-foreign-outside-"));
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t);
  await assert.rejects(
    resolveLaunchTarget(gh.github, "https://ghe.example/o/r/pull/1", GITHUB),
    /the PR URL given is not a pull request on https:\/\/github\.com/,
  );
});

void test("resolveLaunchTarget: inside a clone, a credential-bearing or foreign PR URL is refused with no branch query", async (t) => {
  insideClone(t, "launch-target-foreign-in-clone-");
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  for (const url of [
    "https://user:PURR-SECRET-PW@github.com/octo/smoke/pull/1",
    "https://alice@example.test:secret@host.test/o/r",
    "https://u:secret@host.test/private report",
    "repo://host/path",
    "https:///github.com/octo/smoke/pull/4",
    "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a",
    "https://ghe.example:8443/octo/smoke/pull/1",
    "http://github.com/octo/smoke/pull/1",
    "HTTPS://ghe.example/octo/smoke/pull/1",
    "https:/private.example/o/r/pull/7",
    "mailto:team@example.test?subject=private",
    "javascript:alert(1)",
  ]) {
    await assert.rejects(resolveLaunchTarget(gh.github, url, GITHUB), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /is not a pull request on/, url);
      assert.doesNotMatch(err.message, /PURR-SECRET-PW|secret|host\.test/, url);
      return true;
    });
    // github.pullRequest refuses it too, should anything reach it: never a branch lookup.
    await assert.rejects(
      gh.github.pullRequest(url, { capabilities: PROVIDER_COLUMNS.github }),
      /is not a pull request on/,
    );
  }
  assert.deepEqual(
    gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("PullRequestForBranch")),
    [],
  );
});

void test("resolveLaunchTarget: inside a clone, owner:branch still resolves through the branch lookup", async (t) => {
  insideClone(t, "launch-target-owner-branch-");
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: { name: "main" },
          pullRequests: {
            nodes: [
              {
                number: 77,
                state: "OPEN",
                headRefName: "feature",
                isCrossRepository: true,
                headRepositoryOwner: { login: "fork-owner" },
              },
            ],
          },
        },
      },
    }),
  );
  gh.respondAlways("PurrPullRequest", rawPrResponse({ number: 77 }));
  const res = await resolveLaunchTarget(gh.github, "fork-owner:feature", GITHUB);
  assert.deepEqual(res, { owner: "octo", repo: "smoke", number: 77 });
});

void test("launchIntent: a locator is left to the server's dispatcher, with no account read or lookup", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const reads: string[] = [];
  const account = new Proxy(gh.account, {
    get: (target, property) => {
      reads.push(String(property));
      return Reflect.get(target, property, target);
    },
  });
  for (const locator of ["testlocal:local:sandbox#1", "github:github.com:octo/smoke#1"]) {
    assert.deepEqual(
      await launchIntent(locator, {
        account,
        github: gh.github,
        capabilities: () => assert.fail("a capability column was read"),
      }),
      { initial: null, launchTarget: locator },
    );
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(gh.requests(), []);
});
