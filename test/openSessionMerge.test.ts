// `review.openSession` is the CLI's way in. It builds no session
// through `sessions.ts`, so it must resolve merge commits itself: the commit
// list reads every merge commit's resolved scope synchronously.

import {
  PROVIDER_COLUMNS,
  providerCapabilities,
  type CapabilitySource,
} from "../src/providers/capabilities.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { commitViews, openSession, syncCommand } from "../src/review.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { testOwners } from "./helpers/ledger.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

const commit = (oid: string) => ({
  oid,
  messageHeadline: oid.slice(0, 7),
  messageBody: "",
  authoredDate: "2026-09-01T00:00:00Z",
  committedDate: "2026-09-01T00:00:00Z",
  authors: [{ login: "smoke" }],
});

void test("openSession resolves merge commits, so a PR that merged its base lists its commits", async (t) => {
  const previousState = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-open-merge-state-");
  t.after(() => {
    if (previousState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previousState;
  });
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-open-merge-");
  const originDir = join(root, "origin.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, clone], { stdio: "ignore" });
  shell(clone, "git config user.email s@s && git config user.name smoke");
  writeFileSync(join(clone, "a.txt"), "a\n");
  shell(clone, "git add -A && git commit -qm base");
  shell(clone, "git branch -M main");
  shell(clone, "git checkout -qb feature");
  writeFileSync(join(clone, "b.txt"), "b\n");
  shell(clone, "git add -A && git commit -qm change");
  const change = shell(clone, "git rev-parse HEAD");
  shell(clone, "git checkout -q main");
  writeFileSync(join(clone, "up.txt"), "up\n");
  shell(clone, "git add -A && git commit -qm upstream");
  const mainTip = shell(clone, "git rev-parse HEAD");
  shell(clone, "git checkout -q feature && git merge -q --no-edit main");
  const merge = shell(clone, "git rev-parse HEAD");
  shell(clone, `git push -q origin ${mainTip}:refs/heads/main ${merge}:refs/pull/1/head`);
  shell(clone, "git remote add upstream https://github.com/octo/smoke.git");

  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  const prPayload = rawPrResponse({
    id: "PR_1",
    number: 1,
    title: "t",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: merge,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: [commit(change), commit(merge)],
    files: [{ path: "b.txt", additions: 1, deletions: 0 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });
  gh.respondWhen("PurrPullRequest", prPayload);
  const cwd = process.cwd();
  process.chdir(clone);
  t.after(() => process.chdir(cwd));

  const session = await openSession(
    "1",
    testOwners(),
    {
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
    providerCapabilities,
  );
  const views = await commitViews(session, "shown");
  assert.deepEqual(
    views.map((view) => view.oid),
    [change, merge],
  );
  assert.equal(views[1]?.baseline, "replayed");
  assert.deepEqual(views[1]?.files, [], "the merge adds nothing of the PR's own");
});

void test("openSession on a GHES host scopes the ledger and state files to the GHES host", async (t) => {
  const stateDir = tmpDir(t, "purr-open-ghes-state-");
  const previousState = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    if (previousState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previousState;
  });

  const ghesHost = "ghes.corp.internal";
  const gh = fakeGitHub(t, { host: ghesHost });
  const root = tmpDir(t, "purr-open-ghes-");
  const originDir = join(root, "origin.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, clone], { stdio: "ignore" });
  shell(clone, "git config user.email s@s && git config user.name smoke");
  writeFileSync(join(clone, "a.txt"), "a\n");
  shell(clone, "git add -A && git commit -qm base");
  shell(clone, "git branch -M main");
  const mainTip = shell(clone, "git rev-parse HEAD");
  shell(clone, `git push -q origin ${mainTip}:refs/heads/main ${mainTip}:refs/pull/1/head`);
  shell(clone, `git remote add upstream https://${ghesHost}/octo/smoke.git`);

  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  const prPayload = rawPrResponse({
    id: "PR_1",
    number: 1,
    title: "t",
    body: "",
    url: `https://${ghesHost}/octo/smoke/pull/1`,
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "main",
    headRefOid: mainTip,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: [commit(mainTip)],
    files: [{ path: "a.txt", additions: 1, deletions: 0 }],
    updatedAt: "2026-09-01T00:00:00Z",
  });
  gh.respondWhen("PurrPullRequest", prPayload);
  const cwd = process.cwd();
  process.chdir(clone);
  t.after(() => process.chdir(cwd));

  const session = await openSession(
    "1",
    testOwners(),
    {
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
    providerCapabilities,
  );

  assert.equal(session.account?.host().host, ghesHost);
  assert.equal(session.ledger.key, githubKey("octo/smoke#1", ghesHost));
  const ghesStateFile = join(stateDir, ghesHost, "octo__smoke__1.json");
  assert.equal(existsSync(ghesStateFile), true, "state file written under GHES host folder");
  const defaultStateFile = join(stateDir, "octo__smoke__1.json");
  assert.equal(
    existsSync(defaultStateFile),
    false,
    "state file not written under default host folder",
  );
});

void test("purr sync opens with the provider's column: no Viewed flags read or sent where it has none", async (t) => {
  const previousState = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-sync-state-");
  t.after(() => {
    if (previousState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previousState;
  });
  const root = tmpDir(t, "purr-sync-");
  const originDir = join(root, "origin.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, clone], { stdio: "ignore" });
  shell(clone, "git config user.email s@s && git config user.name smoke");
  writeFileSync(join(clone, "a.txt"), "a\n");
  shell(clone, "git add -A && git commit -qm base && git branch -M main");
  const base = shell(clone, "git rev-parse HEAD");
  writeFileSync(join(clone, "b.txt"), "b\n");
  shell(clone, "git add -A && git commit -qm change");
  const change = shell(clone, "git rev-parse HEAD");
  shell(clone, `git push -q origin ${base}:refs/heads/main ${change}:refs/pull/1/head`);
  shell(clone, "git remote add upstream https://github.com/octo/smoke.git");
  const cwd = process.cwd();
  process.chdir(clone);
  t.after(() => process.chdir(cwd));

  const answering = () => {
    const gh = fakeGitHub(t);
    gh.respondAlways(
      "PurrCanonicalRepository",
      JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
    );
    gh.respondAlways(
      "PurrPullRequest",
      rawPrResponse({
        id: "PR_1",
        number: 1,
        title: "t",
        body: "",
        url: "https://github.com/octo/smoke/pull/1",
        author: { login: "smoke" },
        baseRefName: "main",
        headRefName: "feature",
        headRefOid: change,
        // A draft: where the provider has none, the session's PR is not one.
        isDraft: true,
        state: "OPEN",
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        commits: [commit(change)],
        files: [{ path: "b.txt", additions: 1, deletions: 0 }],
        reviewDecision: null,
        statusCheckRollup: [],
        reviewRequests: [],
        latestReviews: [],
        updatedAt: "2026-09-01T00:00:00Z",
      }),
    );
    gh.respondAlways(
      "viewerViewedState",
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              files: {
                nodes: [{ path: "b.txt", viewerViewedState: "UNVIEWED" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      }),
    );
    return gh;
  };
  type Answering = ReturnType<typeof answering>;
  const deps = (gh: Answering) => ({
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const viewedRequests = (gh: Answering) =>
    gh
      .requests()
      .filter((r) => /viewerViewedState|markFileAsViewed/.test(JSON.stringify(r.body ?? "")));
  const sync = async (source: CapabilitySource, target = "1") => {
    const gh = answering();
    const opened = await openSession(target, testOwners(), deps(gh), source);
    const result = await syncCommand(target, testOwners(), deps(gh), source);
    return {
      draft: opened.pr.draft,
      skipped: result.skipped === true,
      viewedReads: viewedRequests(gh).length,
    };
  };
  assert.deepEqual(await sync(() => ({ ...PROVIDER_COLUMNS.github, reviewedFiles: false })), {
    draft: true,
    skipped: true,
    viewedReads: 0,
  });
  assert.deepEqual(await sync(providerCapabilities), {
    draft: true,
    skipped: false,
    viewedReads: 1,
  });
  assert.equal(
    (await sync(() => ({ ...PROVIDER_COLUMNS.github, draftState: false }))).draft,
    undefined,
  );
  // A PR of another repo is not this clone's: refused before any Viewed read or write, which
  // would otherwise read the clone's repo and write with the other PR's node id.
  const other = answering();
  await assert.rejects(
    syncCommand(
      "https://github.com/octo/other/pull/1",
      testOwners(),
      deps(other),
      providerCapabilities,
    ),
    /pull request 1 is in octo\/other, not in this clone's repo \(octo\/smoke\)/,
  );
  assert.deepEqual(viewedRequests(other), []);
});
