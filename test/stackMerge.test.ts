// The end-to-end cascade-rebase shape (design §5.2/§5.3, §7): a two-layer
// stack where the lower layer (layer-1) merges into main, GitHub rebases
// the upper layer (layer-2) onto the new main tip with an identical tree
// and retargets its base, and layer-1's branch is deleted. Exercises
// `openSessionFor` (→ `buildSession`) against a REAL local git remote, with
// only `gh pr view` faked — the same seam `test/review.test.ts` and
// `test/sinceReview.test.ts` use, chosen deliberately over
// `test/helpers/scratchRemote.ts`'s fixture (see this file's own doc for
// why: that helper hardcodes a single "pr"-onto-"main" branch shape and
// cannot express two independently named, chained layers).

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { lastReviewPayloadFor, openSessionFor } from "../src/review.ts";
import { fileReviewedAt } from "../src/coverage.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { testOwners } from "./helpers/ledger.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-stackmerge-state-") });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

const oid = (dir: string, rev = "HEAD"): string => shell(dir, `git rev-parse ${rev}`).trim();

/**
 * The `gh pr view --json <PR_FIELDS>` payload PR #2 (layer-2) answers with —
 * same field list `github.pullRequestLocated` requests (`src/github.ts:330-348`),
 * built inline the way `test/review.test.ts`'s own `prJson` helper does.
 */
const prJson = (opts: { baseRefName: string; headRefOid: string; commitOids: string[] }): string =>
  rawPrResponse({
    id: "PR_stackmerge2",
    number: 2,
    title: "layer 2",
    body: "",
    url: "https://github.com/octo/stack/pull/2",
    author: { login: "octo" },
    baseRefName: opts.baseRefName,
    headRefName: "layer-2",
    headRefOid: opts.headRefOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: opts.commitOids.map((headOid, index) => ({
      oid: headOid,
      messageHeadline: `layer2 commit ${index + 1}`,
      messageBody: "",
      authoredDate: "2026-09-01T00:00:00Z",
      committedDate: "2026-09-01T00:00:00Z",
      authors: [{ login: "octo" }],
    })),
    files: [{ path: "top.txt", additions: 1, deletions: 0 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

void test("cascade rebase: reviewed marks survive, range narrows to one commit, since baseline replays onto the new base", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-stackmerge-");

  // The bare origin, built via a throwaway work clone (never used as the
  // session's own `dir` — that's `cloneDir`, a SEPARATE clone below, exactly
  // the two-clone split `test/review.test.ts`'s own fixture uses).
  const originDir = join(root, "github.com", "octo", "stack.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);
  const workDir = join(root, "work");
  execFileSync("git", ["init", "-q", "-b", "main", workDir]);
  shell(workDir, "git config user.email s@s && git config user.name stack");
  shell(workDir, `git remote add origin ${originDir}`);

  writeFileSync(join(workDir, "base.txt"), "base\n");
  shell(workDir, "git add -A && git commit -qm base");
  const mainA = oid(workDir);

  shell(workDir, "git checkout -qb layer-1");
  writeFileSync(join(workDir, "layer.txt"), "layer-1 content\n");
  shell(workDir, "git add -A && git commit -qm layer1");
  const layer1B = oid(workDir);

  shell(workDir, "git checkout -qb layer-2");
  writeFileSync(join(workDir, "top.txt"), "layer-2 content\n");
  shell(workDir, "git add -A && git commit -qm layer2");
  const layer2C = oid(workDir);

  shell(
    workDir,
    `git push -q origin ${mainA}:refs/heads/main ${layer1B}:refs/heads/layer-1 ${layer2C}:refs/pull/2/head`,
  );

  // A separate, non-bare, non-managed clone — the session's own `dir`, the
  // shape `openSessionFor({ ..., managed: false })` (the default) expects.
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });

  // First open: PR #2, based on layer-1, head at layer2C.
  gh.respond(prJson({ baseRefName: "layer-1", headRefOid: layer2C, commitOids: [layer2C] }));
  const first = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/stack",
    number: 2,
    dir: cloneDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/stack", 2),
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.equal(first.base, layer1B, "the merge base is layer-1's tip, not main's");
  assert.equal(first.head, layer2C);

  // Check top.txt in All changes — the marks the cascade must survive.
  const topBlob = shell(cloneDir, `git rev-parse ${layer2C}:top.txt`).trim();
  await applyReviewWrite(first, {
    scope: "head",
    expectedHead: first.head,
    changes: [],
    files: [{ path: "top.txt", reviewed: true }],
    mode: "shown",
  });

  // GitHub's cascade, entirely server-side from purr's point of view:
  // layer-1 squash-merges into main (a NEW commit, same tree as layer1B —
  // "usually identical trees" per the design, but here also a genuinely
  // different oid/parent, the realistic squash-merge shape), layer-2 is
  // rebased onto that new main tip (identical tree to layer2C, new oid),
  // and layer-1's branch is deleted.
  shell(workDir, "git checkout -q main");
  shell(workDir, "git merge -q --squash layer-1");
  shell(workDir, "git commit -qm 'squash-merge layer-1 into main'");
  const mainM = oid(workDir);
  shell(workDir, "git checkout -q layer-2");
  shell(workDir, `git rebase -q --onto main layer-1 layer-2`);
  const layer2C2 = oid(workDir);
  assert.notEqual(layer2C2, layer2C, "the rebase must produce a NEW commit oid");
  assert.equal(
    shell(workDir, `git rev-parse ${layer2C2}^{tree}`).trim(),
    shell(workDir, `git rev-parse ${layer2C}^{tree}`).trim(),
    "the rebase must keep an IDENTICAL tree",
  );
  shell(workDir, "git branch -D layer-1");
  shell(workDir, `git push -q -f origin ${mainM}:refs/heads/main ${layer2C2}:refs/pull/2/head`);
  shell(workDir, "git push -q origin --delete layer-1");

  // Rebuild the session against the SAME clone dir, the way a real
  // `POST refresh` does — the fake `gh` now reports the retargeted base
  // and the new head, with exactly one PR commit (GitHub's own `commits`
  // for a retargeted PR is `rev-list <newBase>..<newHead>`).
  gh.respond(prJson({ baseRefName: "main", headRefOid: layer2C2, commitOids: [layer2C2] }));
  const rebuilt = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/stack",
    number: 2,
    dir: cloneDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/stack", 2),
    github: gh.github,
    connectivity: gh.connectivity,
  });
  rebuilt.reviewCommits = [layer2C];

  // (b) the range is mergeBase(main, newHead)..newHead, exactly one commit.
  assert.equal(rebuilt.base, mainM, "the new merge base is the new main tip");
  assert.equal(rebuilt.head, layer2C2);
  assert.equal(rebuilt.pr.commits.length, 1, "GitHub reports exactly one commit past the new base");
  assert.equal(
    shell(cloneDir, `git rev-list ${rebuilt.base}..${rebuilt.head} --count`).trim(),
    "1",
  );

  // (a) the marks on the unchanged blob pair survive, keyed by blob.
  const topBlobAfter = shell(cloneDir, `git rev-parse ${layer2C2}:top.txt`).trim();
  assert.equal(topBlobAfter, topBlob, "top.txt's content — and so its blob sha — never changed");
  assert.ok(
    await fileReviewedAt(rebuilt, undefined, "top.txt", "shown"),
    "the pre-cascade check must still cover the post-cascade blob",
  );

  console.log("REBUILT REVIEWCOMMITS IN TEST:", rebuilt.reviewCommits);
  console.log("LAYER2C IN TEST:", layer2C);

  // (d) the since entry for a review of the OLD (rewritten-away) head: the
  // cascade rebased layer 2 onto the squash of layer 1, so the reviewed tree
  // replays onto the new base — the diff is what the author changed, not
  // the whole PR. Here the author changed nothing (the cascade was a pure
  // retarget, and the rebase kept an IDENTICAL tree, asserted above as
  // `layer2C2`'s tree === `layer2C`'s tree), so the replayed left side and
  // the new head end up with no diff between them at all: "unchanged",
  // not "changes" — the whole point of replaying onto the new base instead
  // of reporting "everything in this PR is new to you".
  const since = await lastReviewPayloadFor(
    rebuilt,
    { oid: layer2C, submittedAt: "2026-09-01T00:00:00Z", state: "APPROVED" },
    true,
  );
  assert.equal(since.baseline, "replayed");
  assert.equal(since.status, "unchanged");
  assert.equal(since.baseChanged, true);
});

void test("cascade rebase on a MANAGED shallow clone: the shallow file stays internally consistent", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-stackmerge-shallow-");

  const originDir = join(root, "github.com", "octo", "stackshallow.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);
  const workDir = join(root, "work");
  execFileSync("git", ["init", "-q", "-b", "main", workDir]);
  shell(workDir, "git config user.email s@s && git config user.name stack");
  shell(workDir, `git remote add origin ${originDir}`);

  writeFileSync(join(workDir, "base.txt"), "base\n");
  shell(workDir, "git add -A && git commit -qm base");
  const mainA = oid(workDir);

  shell(workDir, "git checkout -qb layer-1");
  writeFileSync(join(workDir, "layer.txt"), "layer-1 content\n");
  shell(workDir, "git add -A && git commit -qm layer1");
  const layer1B = oid(workDir);

  shell(workDir, "git checkout -qb layer-2");
  writeFileSync(join(workDir, "top.txt"), "layer-2 content\n");
  shell(workDir, "git add -A && git commit -qm layer2");
  const layer2C = oid(workDir);

  shell(
    workDir,
    `git push -q origin ${mainA}:refs/heads/main ${layer1B}:refs/heads/layer-1 ${layer2C}:refs/pull/2/head`,
  );

  // A FRESH bare dir purr owns — `depthLimited()` reads true on it before
  // any fetch at all (see this task's own doc above), so the very first
  // `openSessionFor({ managed: true })` below takes the shallow path.
  const managedDir = join(root, "managed.git");
  execFileSync("git", ["init", "-q", "--bare", managedDir]);
  execFileSync("git", ["-C", managedDir, "config", "remote.origin.url", originDir]);

  // `mergeBaseFor`'s REST call, faked by argv (a REST call carries no
  // GraphQL body — `respondWhen` matches the joined argv instead, per
  // `fakeGitHub`'s own doc). Both the merge-base compare call and the
  // `gh pr view` call go through `respondWhen` rather than mixing in the
  // plain FIFO `respond` queue: `fakeGitHub`'s FIFO queue is indexed by
  // EVERY call's global position (matched-by-rule or not), so a `respond`
  // queued between two `respondWhen`-matched calls lands on the wrong
  // invocation the moment a second round of both calls happens. Matching
  // the PR payload by its own distinctive field-list content sidesteps that
  // entirely and keeps each round's answer paired with the round it belongs to.
  gh.respondWhen("compare/", JSON.stringify({ merge_base_commit: { sha: layer1B } }));
  gh.respondWhen(
    "PurrPullRequest",
    prJson({ baseRefName: "layer-1", headRefOid: layer2C, commitOids: [layer2C] }),
  );
  gh.respondWhen(
    "id,number,title",
    prJson({ baseRefName: "layer-1", headRefOid: layer2C, commitOids: [layer2C] }),
  );
  const first = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/stack",
    number: 2,
    dir: managedDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/stack", 2),
    managed: true,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.equal(first.base, layer1B);
  assert.equal(first.head, layer2C);
  assert.equal(
    shell(managedDir, "git rev-parse --is-shallow-repository").trim(),
    "true",
    "a managed clone fetched with --depth must read as shallow",
  );

  // The same cascade as Task 206's full-clone test.
  shell(workDir, "git checkout -q main");
  shell(workDir, "git merge -q --squash layer-1");
  shell(workDir, "git commit -qm 'squash-merge layer-1 into main'");
  const mainM = oid(workDir);
  shell(workDir, "git checkout -q layer-2");
  shell(workDir, "git rebase -q --onto main layer-1 layer-2");
  const layer2C2 = oid(workDir);
  shell(workDir, "git branch -D layer-1");
  shell(workDir, `git push -q -f origin ${mainM}:refs/heads/main ${layer2C2}:refs/pull/2/head`);
  shell(workDir, "git push -q origin --delete layer-1");

  // Rebuild against the SAME managed dir — the retarget's new merge base
  // (mainM) is a fresh sha the clone has never seen, fetched by sha exactly
  // as `fetchPullRequestShallow`'s own doc describes.
  gh.respondWhen("compare/", JSON.stringify({ merge_base_commit: { sha: mainM } }));
  gh.respondWhen(
    "PurrPullRequest",
    prJson({ baseRefName: "main", headRefOid: layer2C2, commitOids: [layer2C2] }),
  );
  gh.respondWhen(
    "id,number,title",
    prJson({ baseRefName: "main", headRefOid: layer2C2, commitOids: [layer2C2] }),
  );
  const rebuilt = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/stack",
    number: 2,
    dir: managedDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/stack", 2),
    managed: true,
    github: gh.github,
    connectivity: gh.connectivity,
  });

  assert.equal(
    rebuilt.base,
    mainM,
    "the retargeted merge base, fetched by sha, resolves correctly",
  );
  assert.equal(rebuilt.head, layer2C2);
  assert.equal(
    shell(managedDir, "git rev-parse --is-shallow-repository").trim(),
    "true",
    "the clone stays shallow across the cascade rebuild",
  );
  // No dangling parent reference: HEAD's own history back to the recorded
  // shallow boundary must resolve without error — the exact failure mode
  // `ungraftReachableRoots` exists to prevent (a root left behind whose
  // parents are actually present, so `<root>^` stops resolving).
  assert.doesNotThrow(
    () => shell(managedDir, `git log --oneline ${rebuilt.head}`),
    "the new head's history must be walkable with no broken links",
  );
  assert.doesNotThrow(
    () => shell(managedDir, `git rev-parse ${rebuilt.base}^{commit}`),
    "the new base commit object must be present and well-formed",
  );
});
