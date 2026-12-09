import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  ABSENT_BLOB_OID,
  MAX_BUNDLE_BYTES,
  MAX_CHAIN_STEPS,
  canonicalizeBundleJson,
  createRepoBlobStore,
  createWasmGrammarProvider,
  executeOpInWorktree,
  gitBlobOid,
  hashObjectWrite,
  readWipJournal,
  resolveJournalPath,
  verifyBundleBytes,
  verifyChain,
  type OpBundleV1,
} from "@purr/ops";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const initRepo = (dir: string): void => {
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(
    join(dir, "src.ts"),
    [
      "export function alpha(Session: string) {",
      "  return Session.trim();",
      "}",
      "export function helper(x: number) {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
};

const grammarsPromise = createWasmGrammarProvider();

void test("journal: interleaving manual file edit -> op_move -> manual file edit -> op_rename -> manual file edit verifies both ops with 0 residual and isolates the 3 manual residual steps", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-journal-");
  initRepo(repo);

  const baseOid = await hashObjectWrite(repo, readFileSync(join(repo, "src.ts")));

  // Manual edit 1: add a leading comment in src.ts
  writeFileSync(
    join(repo, "src.ts"),
    [
      "// manual edit 1",
      "export function alpha(Session: string) {",
      "  return Session.trim();",
      "}",
      "export function helper(x: number) {",
      "  return x + 1;",
      "}",
      "",
    ].join("\n"),
  );

  // Op 1: op_move helper() to helper.ts
  const moveRes = await executeOpInWorktree(
    repo,
    {
      kind: "move_span",
      srcPath: "src.ts",
      srcRange: [5, 7],
      dstPath: "helper.ts",
      dstInsertLine: 1,
    },
    grammars,
  );
  assert.equal(moveRes.ok, true);
  if (!moveRes.ok) return;

  // Manual edit 2: edit src.ts after op_move
  const afterMoveSrc = readFileSync(join(repo, "src.ts"), "utf8");
  writeFileSync(join(repo, "src.ts"), `${afterMoveSrc}// manual edit 2\n`);

  // Op 2: op_rename Session -> Lease in src.ts
  const renameRes = await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "src.ts" }],
    },
    grammars,
  );
  assert.equal(renameRes.ok, true);
  if (!renameRes.ok) return;

  // Manual edit 3: edit src.ts after op_rename
  const afterRenameSrc = readFileSync(join(repo, "src.ts"), "utf8");
  writeFileSync(join(repo, "src.ts"), `${afterRenameSrc}// manual edit 3\n`);

  const finalSrcOid = await hashObjectWrite(repo, readFileSync(join(repo, "src.ts")));
  const finalHelperOid = await hashObjectWrite(repo, readFileSync(join(repo, "helper.ts")));

  const journal = await readWipJournal(repo);
  assert.equal(journal.steps.length, 2);

  const blobStore = createRepoBlobStore(repo);
  const verification = await verifyChain(
    {
      baseBlobs: { "src.ts": baseOid, "helper.ts": ABSENT_BLOB_OID },
      headBlobs: { "src.ts": finalSrcOid, "helper.ts": finalHelperOid },
      steps: journal.steps,
    },
    blobStore,
    grammars,
  );

  assert.equal(verification.verified, true);
  assert.equal(verification.verifiedSteps.length, 2);
  assert.equal(verification.rejectedSteps.length, 0);
  assert.equal(verification.residuals.length, 3);
  assert.equal(verification.residuals[0]!.position, "leading");
  assert.equal(verification.residuals[1]!.position, "between");
  assert.equal(verification.residuals[2]!.position, "trailing");
});

void test("journal: two linked git worktrees keep isolated wip.json files under .git/worktrees/<wt>/purr-ops", async (t) => {
  const grammars = await grammarsPromise;
  const root = tmpDir(t, "purr-ops-wt-");
  const mainRepo = join(root, "main");
  const wt2 = join(root, "wt2");
  mkdirSync(mainRepo, { recursive: true });
  initRepo(mainRepo);
  git(mainRepo, "worktree", "add", "-q", "-b", "feature-wt2", wt2);

  const r1 = await executeOpInWorktree(
    mainRepo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "MainSession",
      targets: [{ path: "src.ts" }],
    },
    grammars,
  );
  assert.equal(r1.ok, true);

  const r2 = await executeOpInWorktree(
    wt2,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Wt2Session",
      targets: [{ path: "src.ts" }],
    },
    grammars,
  );
  assert.equal(r2.ok, true);

  const j1Path = await resolveJournalPath(mainRepo);
  const j2Path = await resolveJournalPath(wt2);
  assert.notEqual(j1Path, j2Path);
  assert.ok(j2Path.includes(join(".git", "worktrees")));
  assert.ok(existsSync(j1Path));
  assert.ok(existsSync(j2Path));

  const j1 = await readWipJournal(mainRepo);
  const j2 = await readWipJournal(wt2);
  assert.equal(j1.steps.length, 1);
  assert.equal(j2.steps.length, 1);
  assert.equal(j1.steps[0]!.op.kind, "rename_id");
  assert.equal(j2.steps[0]!.op.kind, "rename_id");
  if (j1.steps[0]!.op.kind === "rename_id" && j2.steps[0]!.op.kind === "rename_id") {
    assert.equal(j1.steps[0]!.op.newName, "MainSession");
    assert.equal(j2.steps[0]!.op.newName, "Wt2Session");
  }
});

void test("verify: a 1-byte tampering of PostBlob causes verifyChain to reject the forged op and surface the full diff as residual", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-tamper-");
  initRepo(repo);

  const baseOid = await hashObjectWrite(repo, readFileSync(join(repo, "src.ts")));
  const res = await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "src.ts" }],
    },
    grammars,
  );
  assert.equal(res.ok, true);

  // Tamper 1 byte in the working file and pretend the forged blob OID is the op's output!
  const cleanText = readFileSync(join(repo, "src.ts"), "utf8");
  const tamperedBytes = new TextEncoder().encode(cleanText.replace("Lease.trim()", "Lease.hide()"));
  const tamperedOid = await hashObjectWrite(repo, tamperedBytes);

  const journal = await readWipJournal(repo);
  const forgedStep = {
    ...journal.steps[0]!,
    outputs: { "src.ts": tamperedOid },
  };

  const blobStore = createRepoBlobStore(repo);
  const verification = await verifyChain(
    {
      baseBlobs: { "src.ts": baseOid },
      headBlobs: { "src.ts": tamperedOid },
      steps: [forgedStep],
    },
    blobStore,
    grammars,
  );

  assert.equal(verification.verified, false);
  assert.equal(verification.verifiedSteps.length, 0);
  assert.equal(verification.rejectedSteps.length, 1);
  assert.deepEqual(verification.residuals, [
    {
      path: "src.ts",
      beforeOid: baseOid,
      afterOid: tamperedOid,
      position: "full_fallback",
      afterStepIndex: -1,
    },
  ]);
});

void test("verify: enforces MAX_CHAIN_STEPS (64) and MAX_BUNDLE_BYTES (512 KB) budgets cleanly", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-budget-");
  initRepo(repo);
  const baseOid = await hashObjectWrite(repo, readFileSync(join(repo, "src.ts")));
  const blobStore = createRepoBlobStore(repo);

  const tooManySteps = Array.from({ length: MAX_CHAIN_STEPS + 1 }, () => ({
    op: { kind: "delete_span" as const, path: "src.ts", range: [1, 1] as [number, number] },
    inputs: { "src.ts": baseOid },
    outputs: { "src.ts": baseOid },
  }));

  const stepBudgetRes = await verifyChain(
    {
      baseBlobs: { "src.ts": baseOid },
      headBlobs: { "src.ts": gitBlobOid(new Uint8Array([1])) },
      steps: tooManySteps,
    },
    blobStore,
    grammars,
  );
  assert.equal(stepBudgetRes.verified, false);
  assert.ok(stepBudgetRes.budgetExceeded?.includes("MAX_CHAIN_STEPS"));
  assert.equal(stepBudgetRes.residuals.length, 1);
  assert.equal(stepBudgetRes.residuals[0]!.position, "full_fallback");

  const validSmallBundle: OpBundleV1 = {
    v: 1,
    steps: [],
    boundary: { baseBlobs: { "src.ts": baseOid }, headBlobs: { "src.ts": baseOid } },
  };
  const oversized = canonicalizeBundleJson(validSmallBundle) + " ".repeat(MAX_BUNDLE_BYTES + 1);
  const byteBudgetRes = await verifyBundleBytes(oversized, blobStore, grammars);
  assert.equal(byteBudgetRes.verified, false);
  assert.ok(byteBudgetRes.budgetExceeded?.includes("MAX_BUNDLE_BYTES"));
});
