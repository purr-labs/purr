import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { defaultGitRunner } from "../src/git.ts";
import { REMOTES_LIMIT_MS } from "../src/github.ts";
import { resolveBaseRepo, findPullRequest, createRepoResolver } from "../src/repoResolve.ts";
import { createDisposerScope } from "../src/cache.ts";
import { selectHost } from "../src/account/hostSelection.ts";
import { mapGhPullRequestListItem } from "../src/prQueries.ts";
import { SubjectNotFoundError } from "../src/githubErrors.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const initGitRepo = (dir: string, defaultBranch = "main") => {
  execFileSync("git", ["-C", dir, "init", "-q", "-b", defaultBranch]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test User"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-qm", "initial"]);
};

/* ------------------------------------------------ resolveBaseRepo tests */

void test("resolveBaseRepo: GH_REPO wins over git remotes", async (t) => {
  const root = tmpDir(t, "purr-gh-repo-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/origin-owner/origin-repo.git",
  ]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: { GH_REPO: "acme/override" },
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );

  assert.deepEqual(res, { owner: "acme", repo: "override" });

  // With explicit host in GH_REPO
  const withHost = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: { GH_REPO: "github.com/acme/with-host" },
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(withHost, { owner: "acme", repo: "with-host" });
});

void test("resolveBaseRepo: GH_REPO bad format throws with gh message", async () => {
  await assert.rejects(
    async () => {
      await resolveBaseRepo(
        {
          git: defaultGitRunner,
          env: { GH_REPO: "invalid-format" },
          host: "github.com",
          sshHostOf: async (alias) => alias,
        },
        "/tmp",
      );
    },
    {
      message: 'expected the "[HOST/]OWNER/REPO" format, got "invalid-format"',
    },
  );
});

void test("resolveBaseRepo: GH_REPO host mismatch throws naming both hosts", async () => {
  await assert.rejects(
    async () => {
      await resolveBaseRepo(
        {
          git: defaultGitRunner,
          env: { GH_REPO: "ghe.example.com/acme/tool" },
          host: "github.com",
          sshHostOf: async (alias) => alias,
        },
        "/tmp",
      );
    },
    {
      message: 'GH_REPO host "ghe.example.com" does not match account host "github.com"',
    },
  );
});

void test("resolveBaseRepo: gh-resolved=base beats origin", async (t) => {
  const root = tmpDir(t, "purr-resolved-base-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/fork-owner/fork-repo.git",
  ]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "upstream",
    "https://github.com/base-owner/base-repo.git",
  ]);
  execFileSync("git", ["-C", root, "config", "remote.upstream.gh-resolved", "base"]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );

  assert.deepEqual(res, { owner: "base-owner", repo: "base-repo" });
});

void test("resolveBaseRepo: gh-resolved=acme/tool on existing remote -> acme/tool", async (t) => {
  const root = tmpDir(t, "purr-resolved-named-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/someone/other.git",
  ]);
  // Configured resolution on an existing remote pointing elsewhere
  execFileSync("git", ["-C", root, "config", "remote.origin.gh-resolved", "acme/tool"]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );

  assert.deepEqual(res, { owner: "acme", repo: "tool" });

  // A gh-resolved setting on a nonexistent remote is ignored (gh only reads remotes in git remote -v)
  execFileSync("git", ["-C", root, "config", "--unset", "remote.origin.gh-resolved"]);
  execFileSync("git", ["-C", root, "config", "remote.nonexistent.gh-resolved", "ignored/repo"]);
  const resIgnored = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(resIgnored, { owner: "someone", repo: "other" });
});

void test("resolveBaseRepo: remote precedence upstream > github > origin", async (t) => {
  const root = tmpDir(t, "purr-remote-order-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/owner-origin/my-repo.git",
  ]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "github",
    "https://github.com/owner-github/my-repo.git",
  ]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "upstream",
    "https://github.com/owner-upstream/my-repo.git",
  ]);

  // 1. With upstream, github, origin -> upstream wins
  const res1 = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(res1, { owner: "owner-upstream", repo: "my-repo" });

  // 2. Remove upstream -> github wins over origin
  execFileSync("git", ["-C", root, "remote", "remove", "upstream"]);
  const res2 = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(res2, { owner: "owner-github", repo: "my-repo" });

  // 3. Remove github -> origin wins
  execFileSync("git", ["-C", root, "remote", "remove", "github"]);
  const res3 = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(res3, { owner: "owner-origin", repo: "my-repo" });
});

void test("resolveBaseRepo: SCP syntax without user github.com:owner/repo.git parses as SCP", async (t) => {
  const root = tmpDir(t, "purr-scp-nouser-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "github.com:Bob/SuperTool.git"]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );

  assert.deepEqual(res, { owner: "Bob", repo: "SuperTool" });
});

void test("resolveBaseRepo: SSH alias resolution via sshHostOf", async (t) => {
  const root = tmpDir(t, "purr-ssh-alias-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "git@work-alias:company/super-tool.git",
  ]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => (alias === "work-alias" ? "github.com" : alias),
    },
    root,
  );

  assert.deepEqual(res, { owner: "company", repo: "super-tool" });

  // When alias resolves to a different host, it does not match
  const resNonMatching = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => (alias === "work-alias" ? "gitlab.internal.corp" : alias),
    },
    root,
  );
  assert.equal(resNonMatching, null);
});

void test("resolveBaseRepo: git: scheme does not translate via sshHostOf", async (t) => {
  const root = tmpDir(t, "purr-git-proto-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "git://work-alias/company/super-tool.git",
  ]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => (alias === "work-alias" ? "github.com" : alias),
    },
    root,
  );

  // git:// protocol does not use SSH alias translation, so host remains work-alias (not matching github.com)
  assert.equal(res, null);
});

void test("resolveBaseRepo: falls back to push URL when fetch URL fails to parse", async (t) => {
  const root = tmpDir(t, "purr-push-fallback-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "file:///invalid/local/path"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "set-url",
    "--push",
    "origin",
    "https://github.com/push-owner/push-repo.git",
  ]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: {},
      host: "github.com",
      sshHostOf: async (alias) => alias,
    },
    root,
  );

  assert.deepEqual(res, { owner: "push-owner", repo: "push-repo" });
});

/* ------------------------------------------------ findPullRequest tests */

void test("findPullRequest: two forks with fix -> owner-qualified match with mixed-case owner Bob", async (t) => {
  const root = tmpDir(t, "purr-fork-finder-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "checkout", "-q", "-b", "fix"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/upstream/repo.git",
  ]);
  execFileSync("git", ["-C", root, "remote", "add", "bob", "https://github.com/Bob/repo.git"]);
  execFileSync("git", ["-C", root, "config", "branch.fix.remote", "bob"]);
  execFileSync("git", ["-C", root, "config", "branch.fix.merge", "refs/heads/fix"]);

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 10,
                state: "OPEN",
                baseRefName: "main",
                headRefName: "fix",
                isCrossRepository: true,
                headRepositoryOwner: { login: "alice" },
              },
              {
                number: 20,
                state: "OPEN",
                baseRefName: "main",
                headRefName: "fix",
                isCrossRepository: true,
                headRepositoryOwner: { login: "Bob" },
              },
            ],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "current" },
    { owner: "upstream", repo: "repo" },
  );

  assert.deepEqual(found, { number: 20 });
});

void test("findPullRequest: branch.<b>.remote / pushRemote can be a URL", async (t) => {
  const root = tmpDir(t, "purr-url-remote-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "checkout", "-q", "-b", "feature-url"]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "branch.feature-url.pushremote",
    "https://github.com/BobFork/repo.git",
  ]);

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 77,
                state: "OPEN",
                baseRefName: "main",
                headRefName: "feature-url",
                isCrossRepository: true,
                headRepositoryOwner: { login: "BobFork" },
              },
            ],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "current" },
    { owner: "upstream", repo: "repo" },
  );

  assert.deepEqual(found, { number: 77 });
});

void test("findPullRequest: reject owner:branch selectors with more than one colon", async (t) => {
  const gh = fakeGitHub(t);

  await assert.rejects(
    async () => {
      await findPullRequest(
        { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
        { kind: "branch", branch: "foo:bar:baz" },
        { owner: "upstream", repo: "repo" },
      );
    },
    {
      message: "invalid qualified head ref format 'foo:bar:baz'",
    },
  );
});

void test("findPullRequest: tracking refs/pull/42/head -> 42, no search request", async (t) => {
  const root = tmpDir(t, "purr-pr-ref-tracking-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "checkout", "-q", "-b", "pr-branch"]);
  execFileSync("git", ["-C", root, "config", "branch.pr-branch.merge", "refs/pull/42/head"]);

  const gh = fakeGitHub(t);

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "current" },
    { owner: "upstream", repo: "repo" },
  );

  assert.deepEqual(found, { number: 42 });
  // Ensure no network or GraphQL requests were made
  assert.equal(gh.requests().length, 0);
});

void test("findPullRequest: renamed local branch uses upstream name", async (t) => {
  const root = tmpDir(t, "purr-renamed-branch-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "checkout", "-q", "-b", "local-branch-name"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/upstream/repo.git",
  ]);
  execFileSync("git", ["-C", root, "config", "branch.local-branch-name.remote", "origin"]);
  execFileSync("git", [
    "-C",
    root,
    "config",
    "branch.local-branch-name.merge",
    "refs/heads/upstream-feature-branch",
  ]);
  execFileSync("git", ["-C", root, "config", "push.default", "upstream"]);

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 101,
                state: "OPEN",
                baseRefName: "main",
                headRefName: "upstream-feature-branch",
                isCrossRepository: false,
                headRepositoryOwner: { login: "upstream" },
              },
            ],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "current" },
    { owner: "upstream", repo: "repo" },
  );

  assert.deepEqual(found, { number: 101 });
  const gql = gh.requests().find((r) => r.endpoint === "graphql");
  assert.ok(gql, "GraphQL query was dispatched");
  const body = gql?.body;
  const variables =
    body &&
    typeof body === "object" &&
    "variables" in body &&
    typeof body.variables === "object" &&
    body.variables !== null
      ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        (body.variables as Record<string, unknown>)
      : undefined;
  assert.equal(variables?.headRefName, "upstream-feature-branch");
});

void test("findPullRequest: non-default branch with only a merged PR -> returns it", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 55,
                state: "MERGED",
                baseRefName: "main",
                headRefName: "feature-done",
                isCrossRepository: false,
                headRepositoryOwner: { login: "upstream" },
              },
            ],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "branch", branch: "feature-done" },
    { owner: "upstream", repo: "repo" },
  );

  assert.deepEqual(found, { number: 55 });
});

void test("findPullRequest: default branch with only a historical merged PR -> returns null", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 1,
                state: "MERGED",
                baseRefName: "main",
                headRefName: "main",
                isCrossRepository: false,
                headRepositoryOwner: { login: "upstream" },
              },
            ],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  const found = await findPullRequest(
    { git: defaultGitRunner, github: gh.github, sshHostOf: async (a) => a },
    { kind: "branch", branch: "main" },
    { owner: "upstream", repo: "repo" },
  );

  assert.equal(found, null);
});

void test("listPullRequests: purr list uses GraphQL repository.pullRequests with exact author mapping", async (t) => {
  const root = tmpDir(t, "purr-list-repo-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({
      data: {
        repository: {
          nameWithOwner: "octo/smoke",
        },
      },
    }),
  );
  gh.respondWhen(
    "PurrPullRequestList",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 10,
                title: "Fix bug",
                author: {
                  login: "octo",
                  id: "U_1",
                  name: "Octocat",
                },
                updatedAt: "2026-10-18T00:00:00Z",
                isDraft: false,
                headRefName: "bugfix",
                additions: 12,
                deletions: 3,
                changedFiles: 2,
              },
              {
                number: 11,
                title: "Bot update",
                author: {
                  login: "dependabot",
                },
                updatedAt: "2026-10-18T01:00:00Z",
                isDraft: false,
                headRefName: "deps",
                additions: 5,
                deletions: 1,
                changedFiles: 1,
              },
              {
                number: 12,
                title: "Ghost author",
                author: null,
                updatedAt: "2026-10-18T02:00:00Z",
                isDraft: false,
                headRefName: "ghost-pr",
                additions: 0,
                deletions: 0,
                changedFiles: 0,
              },
            ],
            pageInfo: {
              hasNextPage: false,
              endCursor: null,
            },
          },
        },
      },
    }),
  );

  const list = await gh.github.listPullRequests(PROVIDER_COLUMNS.github);
  assert.equal(list.length, 3);
  assert.deepEqual(list[0]?.author, {
    id: "U_1",
    is_bot: false,
    login: "octo",
    name: "Octocat",
  });
  assert.deepEqual(list[1]?.author, {
    is_bot: true,
    login: "app/dependabot",
  });
  assert.equal(list[2]?.author, null);

  assert.equal(gh.requests().length, 2);
});

void test("mapGhPullRequestListItem: maps bot and null authors correctly", () => {
  const botItem = mapGhPullRequestListItem({
    number: 1,
    title: "bot pr",
    author: { login: "github-actions" },
  });
  assert.deepEqual(botItem.author, {
    is_bot: true,
    login: "app/github-actions",
  });

  const nullItem = mapGhPullRequestListItem({
    number: 2,
    title: "null author pr",
    author: null,
  });
  assert.equal(nullItem.author, null);
});

void test("listPullRequests: no draft state where the provider has none", async (t) => {
  const root = tmpDir(t, "purr-list-drafts-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);
  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondWhen(
    "PurrPullRequestList",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 10,
                title: "A draft",
                author: { login: "octo" },
                updatedAt: "2026-10-18T00:00:00Z",
                isDraft: true,
                headRefName: "wip",
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    }),
  );
  const list = await gh.github.listPullRequests({ ...PROVIDER_COLUMNS.github, draftState: false });
  assert.equal(list[0]?.isDraft, false);
});

void test("listPullRequests: pages at min(limit, 100) and deduplicates", async (t) => {
  const root = tmpDir(t, "purr-list-paged-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({
      data: {
        repository: {
          nameWithOwner: "octo/smoke",
        },
      },
    }),
  );

  const page1Nodes = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    title: `PR ${i + 1}`,
    author: { login: `user${i + 1}`, id: `U_${i + 1}` },
  }));

  const page2Nodes = Array.from({ length: 50 }, (_, i) => ({
    number: i + 101,
    title: `PR ${i + 101}`,
    author: { login: `user${i + 101}`, id: `U_${i + 101}` },
  }));

  gh.respondWhen(
    "PurrPullRequestList",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: page1Nodes,
            pageInfo: {
              hasNextPage: true,
              endCursor: "cursor_100",
            },
          },
        },
      },
    }),
  );

  gh.respondWhen(
    "PurrPullRequestList",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: page2Nodes,
            pageInfo: {
              hasNextPage: false,
              endCursor: null,
            },
          },
        },
      },
    }),
  );

  const list = await gh.github.listPullRequests(PROVIDER_COLUMNS.github, 150);
  assert.equal(list.length, 150);
  assert.equal(list[0]?.number, 1);
  assert.equal(list[149]?.number, 150);

  // 1 canonical repo query + 2 pull request list pages = 3 total GraphQL requests
  const gqlRequests = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(gqlRequests.length, 3);
});

void test("pullRequest: throws gh compatible not-found message when no PR found", async (t) => {
  const root = tmpDir(t, "purr-not-found-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/smoke.git"]);

  const origCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(origCwd));

  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({
      data: {
        repository: {
          nameWithOwner: "octo/smoke",
        },
      },
    }),
  );
  gh.respondWhen(
    "PullRequestForBranch",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [],
          },
          defaultBranchRef: { name: "main" },
        },
      },
    }),
  );

  await assert.rejects(
    async () => {
      await gh.github.pullRequest("missing-branch", { capabilities: PROVIDER_COLUMNS.github });
    },
    (err: unknown) =>
      err instanceof SubjectNotFoundError &&
      err.message === 'no pull requests found for branch "missing-branch"',
  );
});

void test("resolveBaseRepo: GH_REPO with https port resolves end to end", async (t) => {
  const root = tmpDir(t, "purr-gh-repo-port-");
  initGitRepo(root);

  const env = { GH_REPO: "https://ghe.example:8443/o/r" };
  const hostSelection = selectHost({ env });
  if ("error" in hostSelection) assert.fail(hostSelection.error);
  const host = hostSelection.host;
  assert.equal(host, "ghe.example:8443");

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env,
      host,
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(res, { owner: "o", repo: "r" });
});

void test("resolveBaseRepo: https origin with port matches GH_HOST with port", async (t) => {
  const root = tmpDir(t, "purr-origin-port-");
  initGitRepo(root);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://ghe.example:8443/origin-owner/origin-repo.git",
  ]);

  const res = await resolveBaseRepo(
    {
      git: defaultGitRunner,
      env: { GH_HOST: "ghe.example:8443" },
      host: "ghe.example:8443",
      sshHostOf: async (alias) => alias,
    },
    root,
  );
  assert.deepEqual(res, { owner: "origin-owner", repo: "origin-repo" });
});

void test("resolveBaseRepo: `:443` is no port, in GH_HOST, GH_REPO or a remote", async (t) => {
  const root = tmpDir(t, "purr-default-port-");
  initGitRepo(root);
  const remote = (url: string) =>
    execFileSync("git", ["-C", root, "config", "remote.origin.url", url]);
  const resolve = (host: string, env: NodeJS.ProcessEnv = {}) =>
    resolveBaseRepo({ git: defaultGitRunner, env, host, sshHostOf: async (alias) => alias }, root);
  const found = { owner: "acme", repo: "tool" };

  remote("https://ghe.example/acme/tool.git");
  // Pushed elsewhere: the URL fetched from names it.
  execFileSync("git", ["-C", root, "config", "remote.origin.pushurl", "https://push.example/a/b"]);
  assert.deepEqual(await resolve("ghe.example:443"), found);
  assert.equal(await resolve("ghe.example:8443"), null);
  remote("https://ghe.example:443/acme/tool.git");
  assert.deepEqual(await resolve("ghe.example"), found);
  assert.deepEqual(await resolve("ghe.example:443"), found);

  assert.deepEqual(
    await resolve("ghe.example", { GH_REPO: "https://ghe.example:443/acme/tool" }),
    found,
  );
  assert.deepEqual(await resolve("ghe.example:443", { GH_REPO: "ghe.example/acme/tool" }), found);
  await assert.rejects(
    resolve("ghe.example", { GH_REPO: "https://ghe.example:8443/acme/tool" }),
    /GH_REPO/,
  );
});

void test("resolveBaseRepo: a remote of a scheme git does not fetch with names no repository", async (t) => {
  const root = tmpDir(t, "purr-unknown-scheme-");
  initGitRepo(root);
  const add = (name: string, url: string) =>
    execFileSync("git", ["-C", root, "remote", "add", name, url]);
  const deps = {
    git: defaultGitRunner,
    env: {},
    host: "github.com",
    sshHostOf: async (alias: string) => alias,
  };
  add("upstream", "evil://github.com/acme/tool.git");
  assert.equal(await resolveBaseRepo(deps, root), null);
  add("origin", "https://github.com/acme/fork.git");
  assert.deepEqual(await resolveBaseRepo(deps, root), { owner: "acme", repo: "fork" });
});

void test("repoResolve: a failed ssh -G is not remembered", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  let calls = 0;
  const runner = async () => {
    calls++;
    if (calls === 1) {
      throw new Error("ssh connection failed");
    }
    return {
      stdout: "hostname github.com\nuser git\n",
      stderr: "",
    };
  };
  const resolver = createRepoResolver({ scope, runner });

  // First call: ssh -G fails, returns alias fallback, but must NOT be remembered
  const first = await resolver.sshHostOf("failed-alias");
  assert.equal(first, "failed-alias");
  assert.equal(calls, 1);

  // Second call: runner succeeds, returns resolved hostname because failed call was not remembered
  const second = await resolver.sshHostOf("failed-alias");
  assert.equal(second, "github.com");
  assert.equal(calls, 2);
});

void test("repoResolve: an alias ssh would read as an option never reaches ssh", async () => {
  const asked: string[][] = [];
  const { sshHostOf } = createRepoResolver({
    runner: async (_file, args) => {
      asked.push(args);
      return { stdout: "hostname github.com\n", stderr: "" };
    },
  });
  assert.equal(await sshHostOf("-Fconfig.github.com"), "-Fconfig.github.com");
  assert.deepEqual(asked, []);
  assert.equal(await sshHostOf("work"), "github.com");
  assert.deepEqual(asked, [["-G", "work"]]);
});

void test("a read of the clone's remotes that takes too long ends its children, and may be repeated", async (t) => {
  const root = tmpDir(t, "purr-remotes-limit-");
  initGitRepo(root);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "git@work:octo/smoke.git"]);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  const bin = tmpDir(t, "purr-remotes-bin-");
  const hangs = join(bin, "hangs");
  const pid = join(bin, "pid");
  writeFileSync(hangs, "");
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\necho $$ > "${pid}"\nwhile [ -e "${hangs}" ]; do sleep 0.02; done\necho "hostname github.com"\n`,
  );
  chmodSync(join(bin, "ssh"), 0o755);
  withEnv(t, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    GH_HOST: undefined,
    GH_REPO: undefined,
  });
  const { github } = fakeGitHub(t);
  const later = setTimeout;
  const started = async (): Promise<void> => {
    while (!existsSync(pid) || readFileSync(pid, "utf8") === "") {
      // oxlint-disable-next-line no-await-in-loop -- polls for the child
      await new Promise((resolve) => later(resolve, 5));
    }
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = github.readRemoteRepo();
  await started();
  t.mock.timers.tick(REMOTES_LIMIT_MS);
  await assert.rejects(read, /took too long/);
  t.mock.timers.reset();
  await eventually(() => {
    try {
      return !process.kill(Number(readFileSync(pid, "utf8")), 0);
    } catch {
      return true;
    }
  }, "ssh has ended");
  rmSync(hangs);
  assert.equal(await github.readRemoteRepo(), "octo/smoke");
});

void test("the clone's remotes are read again when none was found", async (t) => {
  const root = tmpDir(t, "purr-remotes-none-");
  initGitRepo(root);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  withEnv(t, { GH_HOST: undefined, GH_REPO: undefined });
  const { github } = fakeGitHub(t);
  assert.equal(await github.readRemoteRepo(), null);
  const remote = "https://github.com/octo/smoke.git";
  execFileSync("git", ["-C", root, "remote", "add", "origin", remote]);
  assert.equal(await github.readRemoteRepo(), "octo/smoke");
});
