import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { OpStepReviewResponse, ScopeOpsListPayload } from "@purr/api-types";
import { createWasmGrammarProvider, executeOpInWorktree, sealWorktreeCommit } from "@purr/ops";
import { createDisposerScope } from "../src/cache.ts";
import { carryOverVerifiedOps } from "../src/carryOver.ts";
import * as marks from "../src/marks.ts";
import { resolveScopeOps } from "../src/ops.ts";
import * as review from "../src/review.ts";
import { markOpStepReviewed } from "../src/reviewWrites.ts";
import { createScopeDeps, ensureScope } from "../src/scopeResolver.ts";
import type { ReviewState } from "../src/state.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { testLedger } from "./helpers/ledger.ts";
import { startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const grammarsPromise = createWasmGrammarProvider();

const makeSession = (
  dir: string,
  base: string,
  head: string,
  commits: { oid: string }[],
  state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] },
  scope = createDisposerScope(),
): review.Session => {
  const account = fakeAccount({ host: "github.com" });
  const ledger = testLedger(state);
  const session: review.Session = {
    snapshotId: "snap-ops-marks-1",
    repo: "owner/repo",
    pr: {
      id: "PR_ops_marks",
      number: 21,
      title: "Ops Marks PR",
      body: "",
      url: "https://github.com/owner/repo/pull/21",
      author: { login: "alice", is_bot: false, url: "https://github.com/alice" },
      baseRefName: "main",
      headRefName: "feat",
      headRefOid: head,
      isDraft: false,
      state: "OPEN",
      additions: 50,
      deletions: 10,
      changedFiles: 10,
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

const isFullyCovered = async (
  session: review.Session,
  scopeArg: marks.ScopeArg,
  path: string,
): Promise<boolean> => {
  const revs = await marks.scopeRevs(session, scopeArg);
  const files = await marks.scopeDiffFiles(session, revs, "shown");
  const file = files.find((f) => (f.path ?? f.oldPath) === path);
  if (!file) return true;
  const changed = marks.changedLinesOf(file);
  const projected = await marks.projectMarks(session, scopeArg, "shown");
  const cov = projected.get(path);
  if (!cov) return changed.add.size === 0 && changed.del.size === 0;
  for (const ln of changed.add) {
    if (!cov.newLines.has(ln)) return false;
  }
  for (const ln of changed.del) {
    if (!cov.oldLines.has(ln)) return false;
  }
  return true;
};

void test("composition: marking all files reviewed in step=op_1, step=op_2, and step=residual causes projectMarks on the parent commit, commit-range, Since my review, and All changes to report 100% reviewed", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-compose-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "mod.ts"),
    [
      "export function one(Session: string) {",
      "  return Session;",
      "}",
      "export function two(Token: string) {",
      "  return Token;",
      "}",
      "export function tail() {",
      "  return 1;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 0 (anchor for Since my review)
  writeFileSync(join(repo, "anchor.ts"), "export const anchor = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c0 anchor");
  const c0 = git(repo, "rev-parse", "HEAD");

  // Commit 1: op_1 + op_2 + manual residual in mod.ts!
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "mod.ts" }] },
    grammars,
  );
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Token", newName: "Credential", targets: [{ path: "mod.ts" }] },
    grammars,
  );
  const modText = readFileSync(join(repo, "mod.ts"), "utf8").replace("return 1;", "return 2;");
  writeFileSync(join(repo, "mod.ts"), modText);

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1 two ops + residual");
  const c1 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c1);

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(repo, base, c1, [{ oid: c0 }, { oid: c1 }], undefined, scopeDisposer);
  const sDeps = createScopeDeps({ account: session.account, scope: scopeDisposer });
  await ensureScope(session, { kind: "commit", oid: c1 }, sDeps);
  await ensureScope(session, { kind: "range", from: c0, to: c1 }, sDeps);
  await ensureScope(session, { kind: "since", oid: c0 }, sDeps);
  await ensureScope(session, { kind: "head" }, sDeps);

  const opsList = await resolveScopeOps(session, { kind: "commit", oid: c1 });
  const opSteps = opsList.steps.filter((s) => s.kind === "op");
  assert.equal(opSteps.length, 2);
  assert.equal(opsList.hasResidual, true);

  // Before residual is reviewed, mod.ts is NOT 100% reviewed in c1
  await markOpStepReviewed(session, {
    scope: c1,
    stepId: opSteps[0]!.stepId,
    reviewed: true,
    mode: "shown",
  });
  await markOpStepReviewed(session, {
    scope: c1,
    stepId: opSteps[1]!.stepId,
    reviewed: true,
    mode: "shown",
  });
  assert.equal(await isFullyCovered(session, { kind: "commit", oid: c1 }, "mod.ts"), false);

  // Mark residual reviewed -> 100% reviewed across ALL 4 scopes!
  await markOpStepReviewed(session, {
    scope: c1,
    stepId: "residual",
    reviewed: true,
    mode: "shown",
  });

  assert.equal(await isFullyCovered(session, { kind: "commit", oid: c1 }, "mod.ts"), true);
  assert.equal(await isFullyCovered(session, { kind: "range", from: c0, to: c1 }, "mod.ts"), true);
  assert.equal(await isFullyCovered(session, { kind: "since", oid: c0 }, "mod.ts"), true);
  assert.equal(await isFullyCovered(session, { kind: "head" }, "mod.ts"), true);
});

void test("carry-over: reviewing file A at commit 1, then pushing commit 2 with a verified 0-residual RenameIdentifier across 10 files keeps file A reviewed while listing the Rename op in Since my review", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-carry-rename-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "file0.ts"),
    "export function f0(Session: string) { return Session; }\n",
  );
  for (let i = 1; i < 10; i++) {
    writeFileSync(
      join(repo, `file${i}.ts`),
      `export function f${i}(Session: string) { return Session; }\n`,
    );
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: edit file0.ts
  writeFileSync(
    join(repo, "file0.ts"),
    "export function f0(Session: string) {\n  return Session.trim();\n}\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1");
  const c1 = git(repo, "rev-parse", "HEAD");

  // Reviewer marks file0.ts reviewed at commit 1 (All changes = c1)
  const scope1 = createDisposerScope();
  t.after(() => scope1.dispose());
  const session1 = makeSession(repo, base, c1, [{ oid: c1 }], undefined, scope1);
  const r1 = await ensureScope(
    session1,
    { kind: "head" },
    createScopeDeps({ account: session1.account, scope: scope1 }),
  );
  const f1 = (
    await marks.scopeDiffFiles(session1, { base: r1.left, head: r1.right }, "shown")
  ).find((f) => f.path === "file0.ts")!;
  await marks.updateMarksForBlobPair(
    session1.state,
    {
      oldBlob: f1.oldBlob!,
      newBlob: f1.blob!,
      changes: [
        { side: "RIGHT", start: 1, end: 3, on: true },
        { side: "LEFT", start: 1, end: 1, on: true },
      ],
      markedAt: c1,
      path: "file0.ts",
      context: "",
      target: { oldPath: "file0.ts", path: "file0.ts", incarnation: null, claimed: new Set() },
      identityAt: c1,
    },
    session1,
  );

  // Commit 2: RenameIdentifier Session -> Lease across all 10 files
  const targets = Array.from({ length: 10 }, (_, i) => ({ path: `file${i}.ts` }));
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 rename across 10 files");
  const c2 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c2);

  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const session2 = makeSession(repo, base, c2, [{ oid: c1 }, { oid: c2 }], session1.state, scope2);
  const sDeps2 = createScopeDeps({ account: session2.account, scope: scope2 });
  await ensureScope(session2, { kind: "head" }, sDeps2);
  await ensureScope(session2, { kind: "since", oid: c1 }, sDeps2);

  await carryOverVerifiedOps(session2);

  // file0.ts stays 100% reviewed at head AND Since my review still lists the Rename op!
  assert.equal(await isFullyCovered(session2, { kind: "head" }, "file0.ts"), true);
  const sinceOps = await resolveScopeOps(session2, { kind: "since", oid: c1 });
  assert.equal(sinceOps.verifiedOpsCount, 1);
  assert.equal(sinceOps.steps[0]!.kind, "op");
});

void test("partial residual: pushing commit 2 with RenameIdentifier PLUS a 3-line residual edit keeps renamed lines reviewed and leaves only the 3 residual lines unreviewed", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-partial-carry-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "a.ts"),
    [
      "export function run(Session: string) {",
      "  const x = Session;",
      "  const r1 = 1;",
      "  const r2 = 2;",
      "  const r3 = 3;",
      "  return x;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: modify line 2 (uses Session)
  writeFileSync(
    join(repo, "a.ts"),
    [
      "export function run(Session: string) {",
      "  const x = Session.trim();",
      "  const r1 = 1;",
      "  const r2 = 2;",
      "  const r3 = 3;",
      "  return x;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1");
  const c1 = git(repo, "rev-parse", "HEAD");

  const scope1 = createDisposerScope();
  t.after(() => scope1.dispose());
  const session1 = makeSession(repo, base, c1, [{ oid: c1 }], undefined, scope1);
  await ensureScope(
    session1,
    { kind: "head" },
    createScopeDeps({ account: session1.account, scope: scope1 }),
  );
  const c1File = (await marks.scopeDiffFiles(session1, { base, head: c1 }, "shown"))[0]!;
  await marks.updateMarksForBlobPair(
    session1.state,
    {
      oldBlob: c1File.oldBlob!,
      newBlob: c1File.blob!,
      changes: [{ side: "RIGHT", start: 2, end: 2, on: true }],
      markedAt: c1,
      path: "a.ts",
      context: "",
      target: { oldPath: "a.ts", path: "a.ts", incarnation: null, claimed: new Set() },
      identityAt: c1,
    },
    session1,
  );

  // Commit 2: RenameIdentifier Session -> Lease PLUS 3-line residual edit on lines 3..5
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "a.ts" }] },
    grammars,
  );
  const edited = readFileSync(join(repo, "a.ts"), "utf8")
    .replace("const r1 = 1;", "const r1 = 101;")
    .replace("const r2 = 2;", "const r2 = 102;")
    .replace("const r3 = 3;", "const r3 = 103;");
  writeFileSync(join(repo, "a.ts"), edited);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 rename + 3 residual lines");
  const c2 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c2);

  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const session2 = makeSession(repo, base, c2, [{ oid: c1 }, { oid: c2 }], session1.state, scope2);
  await ensureScope(
    session2,
    { kind: "head" },
    createScopeDeps({ account: session2.account, scope: scope2 }),
  );
  await carryOverVerifiedOps(session2);

  const projected = await marks.projectMarks(session2, { kind: "head" }, "shown");
  const cov = projected.get("a.ts")!;
  // Renamed line 2 stays covered, while residual lines 3, 4, 5 are NOT covered!
  assert.equal(cov.newLines.has(2), true);
  assert.equal(cov.newLines.has(3), false);
  assert.equal(cov.newLines.has(4), false);
  assert.equal(cov.newLines.has(5), false);
});

void test("cross-file move: MoveSpan carries reviewed marks from srcPath@commit1 onto dstPath@commit2 for 0-residual lines", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-carry-move-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src.ts"), "export const keep = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: add helper() lines 2..4 in src.ts and mark them reviewed
  writeFileSync(
    join(repo, "src.ts"),
    "export const keep = 1;\nexport function helper() {\n  return 42;\n}\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1 add helper");
  const c1 = git(repo, "rev-parse", "HEAD");

  const scope1 = createDisposerScope();
  t.after(() => scope1.dispose());
  const session1 = makeSession(repo, base, c1, [{ oid: c1 }], undefined, scope1);
  await ensureScope(
    session1,
    { kind: "head" },
    createScopeDeps({ account: session1.account, scope: scope1 }),
  );
  const f1 = (await marks.scopeDiffFiles(session1, { base, head: c1 }, "shown"))[0]!;
  await marks.updateMarksForBlobPair(
    session1.state,
    {
      oldBlob: f1.oldBlob!,
      newBlob: f1.blob!,
      changes: [{ side: "RIGHT", start: 2, end: 4, on: true }],
      markedAt: c1,
      path: "src.ts",
      context: "",
      target: { oldPath: "src.ts", path: "src.ts", incarnation: null, claimed: new Set() },
      identityAt: c1,
    },
    session1,
  );

  // Commit 2: MoveSpan moves lines 2..4 from src.ts -> dst.ts
  await executeOpInWorktree(
    repo,
    {
      kind: "move_span",
      srcPath: "src.ts",
      srcRange: [2, 4],
      dstPath: "dst.ts",
      dstInsertLine: 1,
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 move helper to dst.ts");
  const c2 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c2);

  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const session2 = makeSession(repo, base, c2, [{ oid: c1 }, { oid: c2 }], session1.state, scope2);
  await ensureScope(
    session2,
    { kind: "head" },
    createScopeDeps({ account: session2.account, scope: scope2 }),
  );
  await carryOverVerifiedOps(session2);

  // dst.ts@commit2 lines 1..3 are carried over and 100% reviewed!
  assert.equal(await isFullyCovered(session2, { kind: "head" }, "dst.ts"), true);
});

void test("delete policy: DeleteSpan is NEVER auto-carried-over silently, and marks its target reviewed when reviewed in the op sublist", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-delete-policy-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "legacy.ts"),
    "export const a = 1;\nexport const dead1 = 2;\nexport const dead2 = 3;\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: edit dead1/dead2 in legacy.ts and review it
  writeFileSync(
    join(repo, "legacy.ts"),
    "export const a = 1;\nexport const dead1 = 20;\nexport const dead2 = 30;\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1");
  const c1 = git(repo, "rev-parse", "HEAD");

  const scope1 = createDisposerScope();
  t.after(() => scope1.dispose());
  const session1 = makeSession(repo, base, c1, [{ oid: c1 }], undefined, scope1);
  await ensureScope(
    session1,
    { kind: "head" },
    createScopeDeps({ account: session1.account, scope: scope1 }),
  );
  const f1 = (await marks.scopeDiffFiles(session1, { base, head: c1 }, "shown"))[0]!;
  await marks.updateMarksForBlobPair(
    session1.state,
    {
      oldBlob: f1.oldBlob!,
      newBlob: f1.blob!,
      changes: [
        { side: "RIGHT", start: 2, end: 3, on: true },
        { side: "LEFT", start: 2, end: 3, on: true },
      ],
      markedAt: c1,
      path: "legacy.ts",
      context: "",
      target: { oldPath: "legacy.ts", path: "legacy.ts", incarnation: null, claimed: new Set() },
      identityAt: c1,
    },
    session1,
  );

  // Commit 2: DeleteSpan removes lines 2..3
  await executeOpInWorktree(
    repo,
    { kind: "delete_span", path: "legacy.ts", range: [2, 3] },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 delete dead lines");
  const c2 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c2);

  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const session2 = makeSession(repo, base, c2, [{ oid: c1 }, { oid: c2 }], session1.state, scope2);
  const sDeps2 = createScopeDeps({ account: session2.account, scope: scope2 });
  await ensureScope(session2, { kind: "commit", oid: c2 }, sDeps2);
  await ensureScope(session2, { kind: "head" }, sDeps2);

  await carryOverVerifiedOps(session2);

  // DeleteSpan commit 2 MUST NOT be auto-carried-over silently!
  assert.equal(await isFullyCovered(session2, { kind: "commit", oid: c2 }, "legacy.ts"), false);

  // Explicit 1-click review of the DeleteSpan op in the sublist marks it reviewed!
  const c2Ops = await resolveScopeOps(session2, { kind: "commit", oid: c2 });
  const delStep = c2Ops.steps[0]!;
  assert.equal(delStep.kind, "op");
  await markOpStepReviewed(session2, {
    scope: c2,
    stepId: delStep.stepId,
    reviewed: true,
    mode: "shown",
  });
  assert.equal(await isFullyCovered(session2, { kind: "commit", oid: c2 }, "legacy.ts"), true);
});

void test("POST ops/review route: enforces X-Purr-Account revision and updates GET ops reviewedCount", async (t) => {
  const grammars = await grammarsPromise;
  const root = tmpDir(t, "purr-ops-review-route-");
  const origin = join(root, "origin.git");
  const repo = join(root, "work");
  git(root, "init", "--bare", "-q", origin);
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "remote", "add", "origin", origin);

  writeFileSync(
    join(repo, "rename.ts"),
    "export function fn(Session: string) { return Session; }\n",
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "rename.ts" }] },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "rename Session");
  const c1 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c1);
  git(repo, "push", "-qf", "origin", "refs/notes/ops:refs/notes/ops");

  const srv = await startPrServer(t, {
    repoDir: repo,
    baseOid: base,
    headOid: c1,
    commits: [{ oid: c1, headline: "rename Session" }],
    cloneRemoteUrl: () => origin,
    launch: true,
  });

  const opsRes0 = await fetch(`${srv.pr}/ops?scope=${c1}`);
  assert.equal(opsRes0.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route JSON payload in test
  const ops0 = (await opsRes0.json()) as ScopeOpsListPayload;
  const opStep = ops0.steps[0]!;
  assert.equal(opStep.kind, "op");
  assert.equal(opStep.reviewedCount, 0);

  const reqBody = JSON.stringify({
    scope: c1,
    stepId: opStep.stepId,
    reviewed: true,
    expectedHead: c1,
    mode: "shown",
  });

  // 1. Missing X-Purr-Account -> 400 account-revision-required
  const missingAcct = await fetch(`${srv.pr}/ops/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: reqBody,
  });
  assert.equal(missingAcct.status, 400);

  // 2. Stale X-Purr-Account -> 409
  const staleAcct = await fetch(`${srv.pr}/ops/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Purr-Account": "stale.rev.999" },
    body: reqBody,
  });
  assert.equal(staleAcct.status, 409);

  // 3. Valid X-Purr-Account -> 200 and reviewedCount becomes 1
  const okRes = await fetch(`${srv.pr}/ops/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Purr-Account": srv.gh.account.revision() },
    body: reqBody,
  });
  assert.equal(okRes.status, 200, await okRes.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route JSON payload in test
  const payload = (await okRes.json()) as OpStepReviewResponse;
  assert.equal(payload.reviewed, true);
  assert.equal(payload.ops.steps[0]!.reviewedCount, 1);

  const opsRes1 = await fetch(`${srv.pr}/ops?scope=${c1}`);
  assert.equal(opsRes1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- route JSON payload in test
  const ops1 = (await opsRes1.json()) as ScopeOpsListPayload;
  assert.equal(ops1.steps[0]!.reviewedCount, 1);
});
