// GET .../blame and GET .../history: request validation (pure unit tests on
// the exported validators) plus the full route through the real server
// (startServer) against a scratch git origin/clone — same shape as
// offlineRefresh.test.ts's fixture, since blame/history need real commit
// history rather than the one-file-one-commit PR fakeGh normally sets up.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";
import { writeStateFile } from "./helpers/stateFile.ts";
import { buildSinceScenarios, sessionFor } from "./helpers/sinceScenarios.ts";
import { requireKnownPath, requireKnownRev, requireLineRange } from "../src/routeReads.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { ensureScope, resolvedScope } from "../src/scopeResolver.ts";
import { commitViews, diffsFor, isKnownPath, warmMergeCommits } from "../src/review.ts";
import { EMPTY_TREE_SHA } from "../src/git.ts";
import type {
  BlamePayload,
  BlobPayload,
  CommitDetailPayload,
  DiffResponse,
  HistoryPayload,
} from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import type { GitHubSession } from "../src/review.ts";
import type { SessionEntry } from "../src/sessions.ts";
import { withLedger } from "./helpers/ledger.ts";

/** A `GET blob` answer within the file view's size limit. */
type ShownBlob = Extract<BlobPayload, { content: string }>;

/* ------------------------------------------------------------- validators */

void test("requireLineRange: rejects missing/reversed/oversized ranges, accepts a good one", () => {
  assert.throws(() => requireLineRange(null, "3"), /required/);
  assert.throws(() => requireLineRange("3", null), /required/);
  assert.throws(() => requireLineRange("5", "3"), /less than or equal/);
  assert.throws(() => requireLineRange("1", "9999"), /2000 lines or fewer/);
  assert.deepEqual(requireLineRange("2", "4"), { from: 2, to: 4 });
  assert.deepEqual(requireLineRange("7", "7"), { from: 7, to: 7 });
});

// NIT (c) regression: `Number.isInteger(1e21)` is true (a large round
// double with no fractional part, despite having lost integer precision),
// and with from === to the span check never fires — so this used to sail
// through validation and reach git's own argv as `-L 1e+21,1e+21`, with
// git's usage-message text leaking through as the "clean" 400 body.
void test("requireLineRange: rejects exponential-notation garbage before it reaches git's argv", () => {
  assert.throws(() => requireLineRange("1e21", "1e21"), /10000000 or less/);
  assert.throws(() => requireLineRange("1", "1e21"), /10000000 or less/);
});

void test("requireKnownRev: head/base/PR-commit oids pass; anything else rejects", async () => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  const session: GitHubSession = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ commits: [{ oid: "commit-oid" }] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "base-oid",
    head: "head-oid",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: process.cwd(),
    owner: { scope, account },
    account,
  };
  assert.equal(await requireKnownRev(session, null), "head-oid");
  assert.equal(await requireKnownRev(session, "head"), "head-oid");
  assert.equal(await requireKnownRev(session, "base-oid"), "base-oid");
  assert.equal(await requireKnownRev(session, "commit-oid"), "commit-oid");
  await assert.rejects(
    () => requireKnownRev(session, "some-other-oid"),
    /commit of this pull request/,
  );
});

void test("requireKnownRev: accepts <oid>^ for a known PR commit (LEFT-side blame's parent rev)", async () => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  const session: GitHubSession = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_kwDO_fake",
      commits: [{ oid: "commit-oid" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: "base-oid",
    head: "head-oid",
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: process.cwd(),
    owner: { scope, account },
    account,
  };
  assert.equal(await requireKnownRev(session, "commit-oid^"), "commit-oid^");
  await assert.rejects(
    () => requireKnownRev(session, "unknown-oid^"),
    /commit of this pull request/,
  );
});

void test("requireKnownRev accepts the session's since baselines (R and T) and rejects an unrelated tree", async (t) => {
  const root = tmpDir(t, "purr-known-rev-since-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, [s2.reviewed]);
  const resolved = await ensureScope(session, { kind: "since", oid: s2.reviewed });
  assert.equal(await requireKnownRev(session, resolved.left), resolved.left);
  assert.equal(await requireKnownRev(session, s2.reviewed), s2.reviewed);
  const unrelated = execFileSync("git", ["-C", root, "write-tree"], { encoding: "utf8" }).trim();
  await assert.rejects(
    () => requireKnownRev(session, unrelated),
    /rev must be a commit of this pull request/,
  );
});

void test("isKnownPath accepts a path that exists only in a since view", async (t) => {
  const root = tmpDir(t, "purr-known-path-since-");
  const sh = (command: string): string =>
    execFileSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8" }).trim();
  const commit = (message: string): string => {
    sh(`git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
    return sh("git rev-parse HEAD");
  };
  sh("git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  const init = commit("init");
  sh("git checkout -q -b pr");
  writeFileSync(join(root, "obsolete.ts"), "export {};\n");
  const reviewed = commit("add obsolete");
  rmSync(join(root, "obsolete.ts"));
  const head = commit("drop obsolete");
  const session = sessionFor(root, { base: init, head }, [reviewed]);
  assert.equal(await isKnownPath(session, [], "obsolete.ts"), false, "unknown before resolution");
  await ensureScope(session, { kind: "since", oid: reviewed });
  assert.equal(await isKnownPath(session, [], "obsolete.ts"), true);
  assert.equal(await isKnownPath(session, [], "never-existed.ts"), false);
});

void test("requireKnownPath: rejects a path this PR never touched", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const scope = createDisposerScope();
  const account = fakeAccount();
  const session: GitHubSession = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_kwDO_fake",
      commits: [] as { oid: string }[],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: head,
    head,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: process.cwd(),
    owner: { scope, account },
    account,
  };
  const entry: SessionEntry = {
    session,
    commitViews: async () => [],
    reviewStaleGen: 0,
    reviewEpoch: 1,
    reviewAdoptedSeq: 0,
  };
  await assert.rejects(requireKnownPath(entry, "nowhere.ts"), /not part of this pull request/);
});

/* -------------------------------------------------------- the full route */

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/**
 * A scratch origin + clone with real commit history: base, a first commit
 * that adds `src/app.ts`, and a second commit that edits one line of it —
 * enough for blame to have two distinct authoring commits and for history
 * to list both.
 */
const makeScratchRepos = (
  root: string,
): { cloneDir: string; baseOid: string; midOid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "blamesmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "README.md"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  mkdirSync(join(cloneDir, "src"));
  writeFileSync(join(cloneDir, "src/app.ts"), "line one\nline two\nline three\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add app.ts");
  const midOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(join(cloneDir, "src/app.ts"), "line one\nCHANGED\nline three\n");
  git(cloneDir, "commit", "-aqm", "edit line two");
  const headOid = git(cloneDir, "rev-parse", "HEAD");

  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, midOid, headOid };
};

const prJson = (midOid: string, headOid: string): string =>
  rawPrResponse({
    id: "PR_blamesmoke1",
    number: 1,
    title: "Blame smoke PR",
    body: "",
    url: "https://github.com/octo/blamesmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 4,
    deletions: 0,
    changedFiles: 1,
    commits: [
      {
        oid: midOid,
        messageHeadline: "add app.ts",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
      {
        oid: headOid,
        messageHeadline: "edit line two",
        messageBody: "",
        authoredDate: "2026-09-01T00:01:00Z",
        committedDate: "2026-09-01T00:01:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "src/app.ts", additions: 4, deletions: 0 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("GET .../blame and GET .../history: success, and validation of path/rev/range", async (t) => {
  const root = tmpDir(t, "purr-blame-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, midOid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/blamesmoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "blamesmoke", number: 1 }) })}`;

  gh.respond(prJson(midOid, headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200);

  // Blame at head, line 2 (the line the second commit rewrote).
  const blameRes = await fetch(`${pr}/blame?path=src%2Fapp.ts&from=2&to=2`);
  assert.equal(blameRes.status, 200);
  const blame = await json<BlamePayload>(blameRes);
  assert.equal(blame.rev, headOid);
  assert.equal(blame.lines.length, 1);
  assert.equal(blame.lines[0]!.oid, headOid);
  assert.equal(blame.lines[0]!.summary, "edit line two");

  // Blame at the earlier PR commit — line 2 there is still the original.
  const blameAtMid = await fetch(`${pr}/blame?path=src%2Fapp.ts&from=2&to=2&rev=${midOid}`);
  assert.equal(blameAtMid.status, 200);
  const blameMidBody = await json<BlamePayload>(blameAtMid);
  assert.equal(blameMidBody.lines[0]!.oid, midOid);

  // History: both commits that ever touched src/app.ts, newest first.
  const historyRes = await fetch(`${pr}/history?path=src%2Fapp.ts`);
  assert.equal(historyRes.status, 200);
  const history = await json<HistoryPayload>(historyRes);
  assert.deepEqual(
    history.commits.map((c) => c.oid),
    [headOid, midOid],
  );

  // Whole file blame using all=true
  const blameAllRes = await fetch(`${pr}/blame?path=src%2Fapp.ts&all=true`);
  assert.equal(blameAllRes.status, 200);
  const blameAll = await json<BlamePayload>(blameAllRes);
  assert.equal(blameAll.lines.length, 3);
  assert.equal(blameAll.from, 1);
  assert.equal(blameAll.to, 3);

  // Blob endpoint in PR route
  const blobRes = await fetch(`${pr}/blob?path=src%2Fapp.ts&rev=${midOid}`);
  assert.equal(blobRes.status, 200);
  const blob = await json<ShownBlob>(blobRes);
  assert.equal(blob.lines.length, 3);
  assert.equal(blob.lines[1], "line two");
  assert.equal(blob.binary, false);
  assert.equal(blob.tooLarge, false, "a file under the limit is shown whole");

  // Commit endpoint in PR route
  const commitRes = await fetch(`${pr}/commit?oid=${midOid}`);
  assert.equal(commitRes.status, 200);
  const commitDetail = await json<CommitDetailPayload>(commitRes);
  assert.equal(commitDetail.oid, midOid);
  assert.equal(commitDetail.subject, "add app.ts");
  assert.equal(commitDetail.files.length, 1);

  // Commit diff endpoint in PR route
  const commitDiffRes = await fetch(`${pr}/commit/diff?oid=${midOid}`);
  assert.equal(commitDiffRes.status, 200);
  const commitDiff = await json<DiffResponse>(commitDiffRes);
  assert.equal(commitDiff.files.length, 1);
  assert.equal(commitDiff.files[0]?.path, "src/app.ts");
  // Its revs are identities (the parent's oid, never `<oid>^`).
  assert.deepEqual(commitDiff.revs, {
    left: git(cloneDir, "rev-parse", `${midOid}^`),
    right: midOid,
  });

  // Next commit: its own request, toward the PR's head.
  const nextOf = async (url: string) => {
    const response = await fetch(url);
    assert.equal(response.status, 200, url);
    return (await json<{ next: string | null }>(response)).next;
  };
  assert.equal(await nextOf(`${pr}/commit/next?oid=${midOid}`), headOid);
  assert.equal(await nextOf(`${pr}/commit/next?oid=${headOid}`), null);
  assert.equal(
    await nextOf(`${base}/api/hosts/github.com/repos/octo/blamesmoke/commits/${headOid}/next`),
    null,
    "the repository route walks toward the clone's HEAD",
  );

  // Repository-scoped routes
  const repoBlobRes = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/blob?path=src%2Fapp.ts&rev=${headOid}`,
  );
  assert.equal(repoBlobRes.status, 200);
  const repoBlob = await json<ShownBlob>(repoBlobRes);
  assert.equal(repoBlob.lines[1], "CHANGED");

  // Path traversal, NUL, and empty paths in blob route are rejected with 400
  const nulBlob = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/blob?path=src%2Fapp.ts%00evil&rev=${headOid}`,
  );
  assert.equal(nulBlob.status, 400);
  const traversalBlob = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/blob?path=a%2F..%2Fb&rev=${headOid}`,
  );
  assert.equal(traversalBlob.status, 400);
  const emptyBlob = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/blob?path=&rev=${headOid}`,
  );
  assert.equal(emptyBlob.status, 400);

  const repoCommitRes = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/commits/${headOid}`,
  );
  assert.equal(repoCommitRes.status, 200);
  const repoCommit = await json<CommitDetailPayload>(repoCommitRes);
  assert.equal(repoCommit.subject, "edit line two");

  const repoCommitDiffRes = await fetch(
    `${base}/api/hosts/github.com/repos/octo/blamesmoke/commits/${headOid}/diff`,
  );
  assert.equal(repoCommitDiffRes.status, 200);
  const repoCommitDiff = await json<DiffResponse>(repoCommitDiffRes);
  assert.equal(repoCommitDiff.files.length, 1);

  // Blame before this change: a commit, a file it has, a line inside it.
  const before = (query: string) =>
    fetch(`${base}/api/hosts/github.com/repos/octo/blamesmoke/line-before?${query}`);
  const lineBefore = await before(`rev=${headOid}&path=src%2Fapp.ts&line=2`);
  assert.equal(lineBefore.status, 200);
  assert.equal((await json<{ kind: string; parent: string }>(lineBefore)).parent, midOid);
  const tree = git(cloneDir, "rev-parse", `${headOid}^{tree}`);
  for (const query of [
    `rev=${tree}&path=src%2Fapp.ts&line=2`,
    `rev=${headOid}&path=src%2Fapp.ts&line=4`,
    `rev=${headOid}&path=src%2Fapp.ts&line=1e21`,
    `rev=${headOid}&path=src%2Fnope.ts&line=1`,
    `rev=${headOid}&path=..%2Fapp.ts&line=1`,
    `rev=${headOid}&path=src%2Fapp.ts%00x&line=1`,
  ]) {
    const refused = await before(query);
    assert.equal(refused.status, 400, query);
  }

  // A path this PR never touched: 400, not a git spawn on an untrusted path.
  const badPath = await fetch(`${pr}/blame?path=README.md&from=1&to=1`);
  assert.equal(badPath.status, 400);

  // A rev outside the PR's own commits: 400.
  const badRev = await fetch(`${pr}/blame?path=src%2Fapp.ts&from=1&to=1&rev=deadbeef`);
  assert.equal(badRev.status, 400);

  // A reversed range: 400.
  const badRange = await fetch(`${pr}/blame?path=src%2Fapp.ts&from=3&to=1`);
  assert.equal(badRange.status, 400);
});

void test("every commit view names the commit holding each file's left side, and a root commit none", async (t) => {
  // A PR that merges in an unrelated history: its root commit is one of the
  // PR's commits, and that commit's scope has the empty tree on its left.
  const root = tmpDir(t, "purr-root-blame-");
  const sh = (command: string): string =>
    execFileSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8" }).trim();
  const G = "git -c user.email=t@t -c user.name=t";
  sh("git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(`git add -A && ${G} commit -qm base`);
  const base = sh("git rev-parse HEAD");
  sh("git checkout -q --orphan other && git rm -rqf .");
  writeFileSync(join(root, "o.txt"), "one\ntwo\n");
  sh(`git add -A && ${G} commit -qm orphan`);
  const orphan = sh("git rev-parse HEAD");
  writeFileSync(join(root, "o.txt"), "one\nTWO\n");
  sh(`git add -A && ${G} commit -qm edit`);
  const edit = sh("git rev-parse HEAD");
  sh("git checkout -q -b pr main");
  sh(`${G} merge -q --no-edit --allow-unrelated-histories other`);
  const session = sessionFor(root, { base, head: sh("git rev-parse HEAD") }, []);
  session.pr.commits = [{ oid: orphan }, { oid: edit }, { oid: session.head }];
  await warmMergeCommits(session);
  for (const oid of [orphan, edit]) await ensureScope(session, { kind: "commit", oid });

  const views = await commitViews(session, "shown");
  const fileAt = (oid: string) => views.find((view) => view.oid === oid)?.files[0];
  // An ordinary commit's modified file: its left side is the parent's blob.
  assert.equal(fileAt(edit)?.leftCommit, orphan);
  // A root commit's left side is the empty tree, which no commit holds: the
  // view says so, and nothing asks for blame there.
  assert.equal((await resolvedScope(session, orphan)).left, EMPTY_TREE_SHA);
  assert.equal((await resolvedScope(session, orphan)).leftCommit, null);
  assert.equal(fileAt(orphan)?.leftCommit, undefined);
  // The diff each scope's rows come from states the same, per file.
  const [editDiff] = await diffsFor(session, {
    scope: await resolvedScope(session, edit),
    paths: ["o.txt"],
  });
  assert.equal(editDiff?.files[0]?.leftCommit, orphan);
  const [rootDiff] = await diffsFor(session, {
    scope: await resolvedScope(session, orphan),
    paths: ["o.txt"],
  });
  assert.equal(rootDiff?.files[0]?.leftCommit, undefined);
  // The blame route still takes only the PR's own revs.
  await assert.rejects(
    () => requireKnownRev(session, EMPTY_TREE_SHA),
    /rev must be a commit of this pull request/,
  );
});
