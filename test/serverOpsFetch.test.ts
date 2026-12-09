import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:https";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  OPS_NOTES_REF,
  createWasmGrammarProvider,
  executeOpInWorktree,
  sealWorktreeCommit,
} from "@purr/ops";
import { fetchPullRequest, type GitRunner, defaultGitRunner } from "../src/git.ts";
import { resolveScopeOps } from "../src/ops.ts";
import { createDisposerScope } from "../src/cache.ts";
import type { ReviewState } from "../src/state.ts";
import type { Session } from "../src/review.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { testLedger } from "./helpers/ledger.ts";
import { tmpDir } from "./helpers/tmp.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const grammarsPromise = createWasmGrammarProvider();

const buildRemoteWithOps = async (
  root: string,
  withOps: boolean,
): Promise<{
  bare: string;
  clone: string;
  baseOid: string;
  headOid: string;
  c1Oid: string;
  c2Oid: string;
  c3Oid: string;
}> => {
  const grammars = await grammarsPromise;
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  const clone = join(root, "clone");
  mkdirSync(bare, { recursive: true });
  mkdirSync(work, { recursive: true });

  git(bare, "init", "--bare", "-q", "-b", "main");
  git(work, "init", "-q", "-b", "main");
  writeFileSync(
    join(work, "srv.ts"),
    "export function run(Session: string) {\n  return Session;\n}\n",
  );
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  const baseOid = git(work, "rev-parse", "HEAD");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "-q", "-u", "origin", "main");

  git(work, "checkout", "-qb", "pr");

  // Commit 1: rename Session -> Lease
  await executeOpInWorktree(
    work,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "srv.ts" }] },
    grammars,
  );
  git(work, "add", "-A");
  git(work, "commit", "-qm", "c1 rename");
  const c1Oid = git(work, "rev-parse", "HEAD");
  if (withOps) await sealWorktreeCommit(work, c1Oid);

  // Commit 2: revert rename Lease -> Session (net-zero vs base in multi-commit scope!)
  await executeOpInWorktree(
    work,
    { kind: "rename_id", oldName: "Lease", newName: "Session", targets: [{ path: "srv.ts" }] },
    grammars,
  );
  git(work, "add", "-A");
  git(work, "commit", "-qm", "c2 revert rename");
  const c2Oid = git(work, "rev-parse", "HEAD");
  if (withOps) await sealWorktreeCommit(work, c2Oid);

  // Commit 3: manual edit adding tail helper (residual) + new op
  writeFileSync(
    join(work, "srv.ts"),
    "export function run(Session: string) {\n  return Session;\n}\nexport function extra(x: number) {\n  return x;\n}\n",
  );
  await executeOpInWorktree(
    work,
    { kind: "rename_id", oldName: "x", newName: "val", targets: [{ path: "srv.ts" }] },
    grammars,
  );
  git(work, "add", "-A");
  git(work, "commit", "-qm", "c3 extra + rename");
  const c3Oid = git(work, "rev-parse", "HEAD");
  if (withOps) await sealWorktreeCommit(work, c3Oid);

  git(work, "push", "-q", "origin", `${c3Oid}:refs/pull/7/head`);
  if (withOps) {
    git(work, "push", "-q", "origin", `${OPS_NOTES_REF}:${OPS_NOTES_REF}`);
  }

  git(root, "clone", "-q", "--bare", bare, clone);
  // Reset clone so it does NOT have pull/7/head or refs/notes/ops yet, only main
  git(clone, "update-ref", "-d", "refs/pull/7/head");
  return { bare, clone, baseOid, headOid: c3Oid, c1Oid, c2Oid, c3Oid };
};

void test("fetchPullRequest: fetches and union-merges refs/notes/ops when present on remote without altering FETCH_HEAD", async (t) => {
  const root = tmpDir(t, "purr-srv-ops-fetch-");
  const { clone, headOid, c1Oid, c2Oid, c3Oid } = await buildRemoteWithOps(root, true);

  const range = await fetchPullRequest(
    {
      number: 7,
      baseRefName: "main",
      commits: [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    },
    {
      dir: clone,
      managed: false,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  assert.equal(range.head, headOid);
  const fetchHeadOid = git(clone, "rev-parse", "FETCH_HEAD");
  assert.notEqual(fetchHeadOid, git(clone, "rev-parse", OPS_NOTES_REF));
  const notesOid = git(clone, "rev-parse", "--verify", OPS_NOTES_REF);
  assert.match(notesOid, /^[0-9a-f]{40}$/);
});

void test("fetchPullRequest: succeeds with zero error or extra retry when remote has no refs/notes/ops", async (t) => {
  const root = tmpDir(t, "purr-srv-ops-no-notes-");
  const { clone, headOid, c1Oid, c2Oid, c3Oid } = await buildRemoteWithOps(root, false);

  const fetchArgs: string[][] = [];
  const spyRunner: GitRunner = {
    run: (args) => defaultGitRunner.run(args),
    tryRun: (args) => {
      if (args.includes("fetch")) fetchArgs.push(args);
      return defaultGitRunner.tryRun(args);
    },
    runWithInput: (args, input, env) => defaultGitRunner.runWithInput(args, input, env),
  };

  const range = await fetchPullRequest(
    {
      number: 7,
      baseRefName: "main",
      commits: [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    },
    {
      dir: clone,
      managed: false,
      runner: spyRunner,
      account: fakeAccount({ host: "github.com" }),
    },
  );

  assert.equal(range.head, headOid);
  // Primary pull/7/head fetch must NEVER combine refs/notes/ops onto its argv!
  for (const args of fetchArgs) {
    if (args.includes("pull/7/head")) {
      assert.equal(
        args.some((a) => a.includes("refs/notes/ops")),
        false,
        "refs/notes/ops must not be combined onto primary pull/N/head fetch",
      );
    }
  }
});

void test("fetchPullRequest: uses the Lease-authorized effectiveRunner (no unauthenticated or raw-URL fallback)", async (t) => {
  const root = tmpDir(t, "purr-srv-ops-auth-");
  const keyPath = join(root, "key.pem");
  const certPath = join(root, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-sha256",
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ]);

  const requests: { url: string; auth?: string }[] = [];
  const prevProto = process.env.GIT_ALLOW_PROTOCOL;
  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_ALLOW_PROTOCOL = "file:https";
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevProto === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = prevProto;
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const server: Server = createServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    (req, res) => {
      requests.push({ url: req.url ?? "", auth: req.headers.authorization });
      res.writeHead(404);
      res.end();
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const host = `127.0.0.1:${addr.port}`;
  const cloneDir = join(root, "managed");
  mkdirSync(cloneDir, { recursive: true });
  git(cloneDir, "init", "-q", "--bare");
  git(cloneDir, "config", "remote.origin.url", `https://${host}/owner/repo.git`);

  const account = fakeAccount({ host, token: "ops_lease_secret" });
  await account.ready;
  const lease = await account.lease();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // Make pull/1/head + main tips appear absent? Wait: simulate fetch succeeding via runner spy
  // OR verify HTTPS requests go through Lease-authorized effectiveRunner.
  const recordedAuthCalls: string[][] = [];
  const spyBase: GitRunner = {
    run: async (args) => {
      recordedAuthCalls.push(args);
      if (args.includes("FETCH_HEAD")) return "a".repeat(40);
      if (args.some((a) => a.includes("^"))) return "b".repeat(40);
      return "";
    },
    tryRun: async (args) => {
      recordedAuthCalls.push(args);
      if (args.includes("check-ref-format")) return "main";
      if (args.includes("ls-remote")) return `${"c".repeat(40)}\trefs/notes/ops\n`;
      if (args.includes("fetch")) return "";
      if (args.includes("merge-base")) return "b".repeat(40);
      return null;
    },
    runWithInput: async (args) => {
      recordedAuthCalls.push(args);
      return "";
    },
  };

  await fetchPullRequest(
    { number: 1, baseRefName: "main", commits: [{ oid: "a".repeat(40) }] },
    { dir: cloneDir, managed: true, runner: spyBase, account, lease, scope },
  );

  const notesLsRemote = recordedAuthCalls.find(
    (c) => c.includes("ls-remote") && c.includes("refs/notes/ops"),
  );
  const notesFetch = recordedAuthCalls.find(
    (c) => c.includes("fetch") && c.includes("refs/notes/ops:refs/notes/ops-fetched"),
  );
  assert.ok(notesLsRemote, "notes ls-remote ran through effectiveRunner");
  assert.ok(notesFetch, "notes fetch ran through effectiveRunner");
  // effectiveRunner prepends purrGitConfig -c args and canonical URL!
  assert.ok(
    notesFetch.some((a) => a === `https://${host}/owner/repo.git`),
    "notes fetch used canonicalHttpsUrl",
  );
  assert.ok(
    notesFetch.some((a) => a.startsWith("http.extraHeader=") || a.startsWith("credential.")),
    "notes fetch carried Lease auth config",
  );
  void requests;
});

const makeOpsSession = (
  dir: string,
  base: string,
  head: string,
  commits: { oid: string }[],
  account = fakeAccount({ host: "github.com" }),
  scope = createDisposerScope(),
): Session => {
  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const ledger = testLedger(state);
  const session: Session = {
    snapshotId: "snap-ops-1",
    repo: "owner/repo",
    pr: {
      id: "PR_ops_1",
      number: 7,
      title: "Ops PR",
      body: "",
      url: "https://github.com/owner/repo/pull/7",
      author: { login: "alice", is_bot: false, url: "https://github.com/alice" },
      baseRefName: "main",
      headRefName: "pr",
      headRefOid: head,
      isDraft: false,
      state: "OPEN",
      additions: 10,
      deletions: 2,
      changedFiles: 1,
      commits,
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-12-09T00:00:00Z",
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      closedAt: null,
    },
    head,
    base,
    state,
    ledger,
    dir,
    clone: { managed: false, history: "full" },
    viewerLogin: "alice",
    lastReview: null,
    owner: { scope, account },
    account,
  };
  ledger.attach(session);
  return session;
};

void test("scope ops resolution: returns ordered ops + residual for All changes (head), single commit, commit-range (A..B), and Since my review (since:oid), flagging reverted net-zero ops as superseded in multi-commit spans", async (t) => {
  const root = tmpDir(t, "purr-srv-ops-scopes-");
  const { clone, baseOid, headOid, c1Oid, c2Oid, c3Oid } = await buildRemoteWithOps(root, true);

  await fetchPullRequest(
    {
      number: 7,
      baseRefName: "main",
      commits: [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    },
    { dir: clone, managed: false, account: fakeAccount({ host: "github.com" }) },
  );

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = makeOpsSession(
    clone,
    baseOid,
    headOid,
    [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    fakeAccount({ host: "github.com" }),
    scope,
  );

  // 1. All changes (head): 3 ops across c1, c2, c3 + residual from manual extra() edit in c3
  const headOps = await resolveScopeOps(session, { kind: "head" });
  assert.equal(headOps.verifiedOpsCount, 3);
  assert.equal(headOps.hasResidual, true);
  const opStepsHead = headOps.steps.filter((s) => s.kind === "op");
  assert.equal(opStepsHead[0]!.commitOid, c1Oid);
  assert.equal(opStepsHead[0]!.superseded, true, "c1 rename reverted by c2 must be superseded");
  assert.equal(opStepsHead[1]!.commitOid, c2Oid);
  assert.equal(opStepsHead[1]!.superseded, true, "c2 revert rename must be superseded");
  assert.equal(opStepsHead[2]!.commitOid, c3Oid);
  assert.equal(opStepsHead[2]!.superseded, false, "c3 rename survives to head");

  // 2. Single commit (c1): NOT superseded when inspecting c1 on its own!
  const c1Ops = await resolveScopeOps(session, { kind: "commit", oid: c1Oid });
  assert.equal(c1Ops.verifiedOpsCount, 1);
  assert.equal(c1Ops.hasResidual, false);
  const c1Step = c1Ops.steps[0]!;
  assert.equal(c1Step.kind, "op");
  if (c1Step.kind === "op") {
    assert.equal(c1Step.superseded, false);
    assert.equal(c1Step.commitOid, c1Oid);
  }

  // 3. Commit range (c2..c3 = inclusive c2 and c3)
  const rangeOps = await resolveScopeOps(session, { kind: "range", from: c2Oid, to: c3Oid });
  assert.equal(rangeOps.verifiedOpsCount, 2);
  assert.equal(rangeOps.hasResidual, true);
  const rangeOpSteps = rangeOps.steps.filter((s) => s.kind === "op");
  assert.deepEqual(
    rangeOpSteps.map((s) => s.commitOid),
    [c2Oid, c3Oid],
  );

  // 4. Since my review (since:c2 -> c3 only)
  const sinceOps = await resolveScopeOps(session, { kind: "since", oid: c2Oid });
  assert.equal(sinceOps.verifiedOpsCount, 1);
  assert.equal(sinceOps.hasResidual, true);
  const sinceOpSteps = sinceOps.steps.filter((s) => s.kind === "op");
  assert.equal(sinceOpSteps[0]!.commitOid, c3Oid);
  assert.equal(sinceOpSteps[0]!.superseded, false);
});

void test("ops cache: survives viewer account switch ({ on: 'shared' })", async (t) => {
  const root = tmpDir(t, "purr-srv-ops-cache-");
  const { clone, baseOid, headOid, c1Oid, c2Oid, c3Oid } = await buildRemoteWithOps(root, true);

  await fetchPullRequest(
    {
      number: 7,
      baseRefName: "main",
      commits: [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    },
    { dir: clone, managed: false, account: fakeAccount({ host: "github.com" }) },
  );

  let generation = 1;
  const baseAccount = fakeAccount({ host: "github.com" });
  const switchingAccount: typeof baseAccount = {
    ...baseAccount,
    generation: () => generation,
  };
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = makeOpsSession(
    clone,
    baseOid,
    headOid,
    [{ oid: c1Oid }, { oid: c2Oid }, { oid: c3Oid }],
    switchingAccount,
    scope,
  );

  let loaderRuns = 0;
  const first = await resolveScopeOps(session, { kind: "head" }, { onCompute: () => loaderRuns++ });
  assert.equal(loaderRuns, 1);

  // Simulate viewer account switch advancing generation
  generation = 2;
  const second = await resolveScopeOps(
    session,
    { kind: "head" },
    { onCompute: () => loaderRuns++ },
  );
  assert.equal(loaderRuns, 1, "shared ops cache must survive account generation switch");
  assert.equal(second.verifiedOpsCount, first.verifiedOpsCount);
});
