import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createWasmGrammarProvider, executeOpInWorktree, sealWorktreeCommit } from "@purr/ops";
import { createDisposerScope } from "../src/cache.ts";
import { resolveScopeOps } from "../src/ops.ts";
import { projectOpLineToScope } from "../src/opsView.ts";
import * as review from "../src/review.ts";
import { createScopeDeps, ensureScope } from "../src/scopeResolver.ts";
import type { ReviewState } from "../src/state.ts";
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

const makeSession = (
  dir: string,
  base: string,
  head: string,
  commits: { oid: string }[],
  scope = createDisposerScope(),
): review.Session => {
  const account = fakeAccount({ host: "github.com" });
  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const ledger = testLedger(state);
  const session: review.Session = {
    snapshotId: "snap-ops-view-1",
    repo: "owner/repo",
    pr: {
      id: "PR_ops_view",
      number: 11,
      title: "Ops View PR",
      body: "",
      url: "https://github.com/owner/repo/pull/11",
      author: { login: "alice", is_bot: false, url: "https://github.com/alice" },
      baseRefName: "main",
      headRefName: "feat",
      headRefOid: head,
      isDraft: false,
      state: "OPEN",
      additions: 100,
      deletions: 20,
      changedFiles: 3,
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

void test("isolated op diff: requesting step=op_2 in All changes (or a 3-commit range) returns ONLY the files touched by op_2 and diffs exact op_2.inputs -> op_2.outputs without noise from commits 1 or 3", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-isolated-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "alpha.ts"),
    "export function alpha(Session: string) {\n  return Session;\n}\n",
  );
  writeFileSync(join(repo, "beta.ts"), "export const beta = 1;\n");
  writeFileSync(join(repo, "gamma.ts"), "export const gamma = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: edit beta.ts manually
  writeFileSync(join(repo, "beta.ts"), "export const beta = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1 beta");
  const c1 = git(repo, "rev-parse", "HEAD");

  // Commit 2: op rename Session -> Lease ONLY in alpha.ts
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "alpha.ts" }] },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 op rename alpha");
  const c2 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c2);

  // Commit 3: manual edits to alpha.ts (adds line at bottom) AND gamma.ts
  writeFileSync(
    join(repo, "alpha.ts"),
    "export function alpha(Lease: string) {\n  return Lease;\n}\nexport const extra = 99;\n",
  );
  writeFileSync(join(repo, "gamma.ts"), "export const gamma = 3;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c3 noise");
  const c3 = git(repo, "rev-parse", "HEAD");

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(
    repo,
    base,
    c3,
    [{ oid: c1 }, { oid: c2 }, { oid: c3 }],
    scopeDisposer,
  );

  const opsList = await resolveScopeOps(session, { kind: "head" });
  const opStep = opsList.steps.find((s) => s.kind === "op");
  assert.ok(opStep && opStep.kind === "op");

  const resolved = await ensureScope(
    session,
    { kind: "head" },
    createScopeDeps({ account: session.account, scope: scopeDisposer }),
  );
  const isolated = await review.diffsFor(session, {
    scope: resolved,
    paths: ["alpha.ts", "beta.ts", "gamma.ts"],
    context: 3,
    ignoreWhitespace: false,
    step: opStep.stepId,
  });

  // alpha.ts has exact op_2 diff (no extra=99 from commit 3!)
  assert.equal(isolated[0]!.files.length, 1);
  const alphaDiff = isolated[0]!.files[0]!;
  assert.equal(alphaDiff.path, "alpha.ts");
  assert.equal(alphaDiff.oldBlob, opStep.files[0]!.oldBlob);
  assert.equal(alphaDiff.newBlob, opStep.files[0]!.newBlob);
  const allDiffText = alphaDiff.hunks.flatMap((h) => h.lines.map((l) => l.text)).join("\n");
  assert.equal(allDiffText.includes("extra = 99"), false);
  assert.ok(allDiffText.includes("Lease"));

  // beta.ts and gamma.ts were NOT touched by op_2 -> empty files
  assert.equal(isolated[1]!.files.length, 0);
  assert.equal(isolated[2]!.files.length, 0);
});

void test("comment projection: lines in an intermediate op that survive to Scope.head map to exact Scope.head line coordinates; lines overwritten by a later residual step report supersededByResidual: true", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-proj-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "f.ts"),
    [
      "export function keep(Session: string) {",
      "  const a = Session;",
      "  const b = 'will_be_overwritten';",
      "  return a + b;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Commit 1: op_rename Session -> Lease
  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "f.ts" }] },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1 rename");
  const c1 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c1);

  // Commit 2: prepend 2 header lines AND overwrite line 3 (`b = 'will_be_overwritten'`)
  writeFileSync(
    join(repo, "f.ts"),
    [
      "// inserted header 1",
      "// inserted header 2",
      "export function keep(Lease: string) {",
      "  const a = Lease;",
      "  const b = 'overwritten_in_c2';",
      "  return a + b;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 residual shift + overwrite");
  const c2 = git(repo, "rev-parse", "HEAD");

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(repo, base, c2, [{ oid: c1 }, { oid: c2 }], scopeDisposer);

  const opsList = await resolveScopeOps(session, { kind: "head" });
  const opStep = opsList.steps.find((s) => s.kind === "op");
  assert.ok(opStep && opStep.kind === "op");

  // Line 2 (`const a = Lease;`) survived and shifted down by +2 -> Scope.head line 4!
  const surviving = await projectOpLineToScope(
    session,
    { kind: "head" },
    {
      stepId: opStep.stepId,
      path: "f.ts",
      side: "RIGHT",
      line: 2,
    },
  );
  assert.equal(surviving.supersededByResidual, false);
  assert.equal(surviving.projectedSide, "RIGHT");
  assert.equal(surviving.projectedPath, "f.ts");
  assert.equal(surviving.projectedLine, 4);

  // Line 3 (`const b = 'will_be_overwritten';`) was overwritten by Commit 2 residual!
  const overwritten = await projectOpLineToScope(
    session,
    { kind: "head" },
    {
      stepId: opStep.stepId,
      path: "f.ts",
      side: "RIGHT",
      line: 3,
    },
  );
  assert.equal(overwritten.supersededByResidual, true);
  assert.equal(overwritten.projectedLine, null);
});

void test("residual step & hideVerifiedOps: in-place RenameIdentifier pairs become context rows without realigning neighboring unchanged lines; 100% 0-residual files become emptied (opsOnly: true)", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-residual-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "pure_op.ts"),
    "export function onlyRename(Session: string) {\n  return Session;\n}\n",
  );
  writeFileSync(
    join(repo, "mixed.ts"),
    [
      "const anchor1 = 1;",
      "const anchor2 = 2;",
      "export function mixed(Session: string) {",
      "  const x = Session;",
      "  const y = 10;",
      "  return x + y;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Op: rename Session -> Lease across both files
  await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "pure_op.ts" }, { path: "mixed.ts" }],
    },
    grammars,
  );
  // Manual edit on mixed.ts line 5 (`const y = 10;` -> `const y = 20;`)
  const mixedAfter = readFileSync(join(repo, "mixed.ts"), "utf8").replace(
    "const y = 10;",
    "const y = 20;",
  );
  writeFileSync(join(repo, "mixed.ts"), mixedAfter);

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "op + 1 residual line");
  const head = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, head);

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(repo, base, head, [{ oid: head }], scopeDisposer);
  const resolved = await ensureScope(
    session,
    { kind: "head" },
    createScopeDeps({ account: session.account, scope: scopeDisposer }),
  );

  const diffs = await review.diffsFor(session, {
    scope: resolved,
    paths: ["pure_op.ts", "mixed.ts"],
    context: 3,
    ignoreWhitespace: false,
    hideVerifiedOps: true,
  });

  // pure_op.ts had 0 residual -> emptied with opsOnly: true!
  assert.equal(diffs[0]!.files.length, 0);
  assert.equal(diffs[0]!.opsOnly, true);

  // mixed.ts shows ONLY the residual line (`const y = 10;` -> `const y = 20;`),
  // while `export function mixed(Lease: string)` and `const x = Lease;` became context rows!
  assert.equal(diffs[1]!.files.length, 1);
  const mixedDiff = diffs[1]!.files[0]!;
  assert.equal(mixedDiff.additions, 1);
  assert.equal(mixedDiff.deletions, 1);
  const changedLines = mixedDiff.hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.type === "add" || l.type === "del");
  assert.deepEqual(
    changedLines.map((l) => `${l.type}:${l.text}`),
    ["del:  const y = 10;", "add:  const y = 20;"],
  );
  const contextTexts = mixedDiff.hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.type === "context")
    .map((l) => l.text);
  assert.ok(contextTexts.includes("export function mixed(Lease: string) {"));
  assert.ok(contextTexts.includes("  const x = Lease;"));
});

void test("residual inside move: a 200-line MoveSpan followed by a 2-line edit isolates the 200-line move under step=op_1 and shows only the 2 edited lines at exact destination coordinates under step=residual", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-move-res-");
  git(repo, "init", "-q", "-b", "main");

  const blockLines = Array.from(
    { length: 200 },
    (_, i) => `export const item_${i + 1} = ${i + 1};`,
  );
  writeFileSync(join(repo, "src.ts"), ["export const stay = 0;", ...blockLines, ""].join("\n"));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // Op 1: move 200 lines [2..201] from src.ts -> dst.ts
  await executeOpInWorktree(
    repo,
    {
      kind: "move_span",
      srcPath: "src.ts",
      srcRange: [2, 201],
      dstPath: "dst.ts",
      dstInsertLine: 1,
    },
    grammars,
  );
  // Manual 2-line edit inside moved dst.ts at lines 50 and 150!
  const dstLines = readFileSync(join(repo, "dst.ts"), "utf8").split("\n");
  dstLines[49] = "export const item_50 = 9999; // edited";
  dstLines[149] = "export const item_150 = 8888; // edited";
  writeFileSync(join(repo, "dst.ts"), dstLines.join("\n"));

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "move 200 lines + edit 2 lines");
  const head = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, head);

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(repo, base, head, [{ oid: head }], scopeDisposer);
  const resolved = await ensureScope(
    session,
    { kind: "head" },
    createScopeDeps({ account: session.account, scope: scopeDisposer }),
  );

  const opsList = await resolveScopeOps(session, { kind: "head" });
  const moveStep = opsList.steps.find((s) => s.kind === "op");
  assert.ok(moveStep && moveStep.kind === "op");

  // step=op_1 isolates the exact 200-line MoveSpan (without the 2 manual edits!)
  const op1Diffs = await review.diffsFor(session, {
    scope: resolved,
    paths: ["src.ts", "dst.ts"],
    context: 3,
    ignoreWhitespace: false,
    step: moveStep.stepId,
  });
  assert.equal(op1Diffs[1]!.files[0]!.additions, 200);
  const op1Text = op1Diffs[1]!.files[0]!.hunks.flatMap((h) => h.lines.map((l) => l.text)).join(
    "\n",
  );
  assert.equal(op1Text.includes("9999"), false);

  // step=residual shows ONLY the 2 edited lines at exact destination coordinates 50 and 150!
  const resDiffs = await review.diffsFor(session, {
    scope: resolved,
    paths: ["src.ts", "dst.ts"],
    context: 2,
    ignoreWhitespace: false,
    step: "residual",
  });
  // src.ts had 0 residual -> emptied with opsOnly: true
  assert.equal(resDiffs[0]!.files.length, 0);
  assert.equal(resDiffs[0]!.opsOnly, true);

  // dst.ts shows only the 2 edited lines at newNumber 50 and 150!
  assert.equal(resDiffs[1]!.files.length, 1);
  const dstRes = resDiffs[1]!.files[0]!;
  assert.equal(dstRes.additions, 2);
  const added = dstRes.hunks.flatMap((h) => h.lines).filter((l) => l.type === "add");
  assert.deepEqual(
    added.map((l) => ({ line: l.newNumber, text: l.text })),
    [
      { line: 50, text: "export const item_50 = 9999; // edited" },
      { line: 150, text: "export const item_150 = 8888; // edited" },
    ],
  );
});

void test("composes cleanly when both hideWhitespace and hideVerifiedOps are enabled", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-ws-compose-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "f.ts"),
    [
      "export function f(Session: string) {",
      "  const wsOnly = 1;",
      "  const realEdit = 2;",
      "  return Session + wsOnly + realEdit;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  await executeOpInWorktree(
    repo,
    { kind: "rename_id", oldName: "Session", newName: "Lease", targets: [{ path: "f.ts" }] },
    grammars,
  );
  // Add whitespace-only indent change on line 2 AND real change on line 3
  const afterOp = readFileSync(join(repo, "f.ts"), "utf8")
    .replace("  const wsOnly = 1;", "    const wsOnly = 1;")
    .replace("  const realEdit = 2;", "  const realEdit = 99;");
  writeFileSync(join(repo, "f.ts"), afterOp);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "op + ws + real");
  const head = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, head);

  const scopeDisposer = createDisposerScope();
  t.after(() => scopeDisposer.dispose());
  const session = makeSession(repo, base, head, [{ oid: head }], scopeDisposer);
  const resolved = await ensureScope(
    session,
    { kind: "head" },
    createScopeDeps({ account: session.account, scope: scopeDisposer }),
  );

  const composed = await review.diffsFor(session, {
    scope: resolved,
    paths: ["f.ts"],
    context: 3,
    ignoreWhitespace: true,
    hideVerifiedOps: true,
  });

  assert.equal(composed[0]!.files.length, 1);
  const fDiff = composed[0]!.files[0]!;
  const changed = fDiff.hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.type === "add" || l.type === "del");
  assert.deepEqual(
    changed.map((l) => `${l.type}:${l.text}`),
    ["del:  const realEdit = 2;", "add:  const realEdit = 99;"],
  );
});
