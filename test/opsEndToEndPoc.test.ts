import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
import { tmpDir } from "./helpers/tmp.ts";

/**
 * POC showcase: a realistic 25-file agent refactor, verified end to end.
 *
 * One agent commit carries a module split (`move_span`), a multi-file symbol
 * rename (`rename_id`), a dead-class removal (`delete_span`) and a 12-line
 * hand-written bugfix. The server must explain everything but the bugfix
 * from the recorded ops (so the reviewer reads 12 lines, not 25 files), keep
 * the residual isolated, and keep the reviewer's marks through a follow-up
 * op plus a squash that rewrites every commit.
 */

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const grammarsPromise = createWasmGrammarProvider();

const MOD_COUNT = 21;
const modPath = (i: number): string => `src/mod${String(i).padStart(2, "0")}.ts`;
const BUG_PATH = "src/bug.ts";
const CORE_PATH = "src/core.ts";
const HELPERS_PATH = "src/helpers.ts";
const LEGACY_PATH = "src/legacy.ts";
/** core + helpers + legacy + bug + the renamed modules = the 25 files of the refactor. */
const REFACTOR_FILES = 4 + MOD_COUNT;

const bugLines = (fixed: boolean): string[] => {
  const lines = ["export function total(items: number[]): number {", "  let sum = 0;"];
  for (let i = 0; i < 12; i++) {
    lines.push(fixed ? `  sum += items[${i}] ?? 0;` : `  sum += items[${i}];`);
  }
  lines.push("  return sum;", "}", "");
  return lines;
};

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
    snapshotId: "snap-ops-poc-1",
    repo: "owner/repo",
    pr: {
      id: "PR_ops_poc",
      number: 25,
      title: "Agent refactor",
      body: "",
      url: "https://github.com/owner/repo/pull/25",
      author: { login: "agent", is_bot: true, url: "https://github.com/agent" },
      baseRefName: "main",
      headRefName: "feat",
      headRefOid: head,
      isDraft: false,
      state: "OPEN",
      additions: 100,
      deletions: 100,
      changedFiles: REFACTOR_FILES,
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
  for (const ln of changed.add) if (!cov.newLines.has(ln)) return false;
  for (const ln of changed.del) if (!cov.oldLines.has(ln)) return false;
  return true;
};

void test("POC: 25-file agent refactor verifies from recorded ops, isolates the 12-line residual, and keeps reviewed marks through a follow-up op and squash", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-poc-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "checkout", "-qb", "feat");
  mkdirSync(join(repo, "src"), { recursive: true });

  // ---- base ---------------------------------------------------------------
  writeFileSync(
    join(repo, CORE_PATH),
    [
      "export function open(Session: string) {",
      "  return Session;",
      "}",
      "export function formatName(name: string) {",
      "  return name.trim().toLowerCase();",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(repo, LEGACY_PATH),
    [
      "export const live = 1;",
      "export class DeadWidget {",
      "  render() {",
      "    return 0;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(repo, BUG_PATH), bugLines(false).join("\n"));
  for (let i = 1; i <= MOD_COUNT; i++) {
    writeFileSync(
      join(repo, modPath(i)),
      `export function use${i}(Session: string, Token: string) {\n  return [Session, Token];\n}\n`,
    );
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");

  // ---- the agent's commit: 3 recorded ops + a hand-written bugfix ---------
  const ops = [
    {
      kind: "move_span" as const,
      srcPath: CORE_PATH,
      srcRange: [4, 6] as [number, number],
      dstPath: HELPERS_PATH,
      dstInsertLine: 1,
    },
    {
      kind: "rename_id" as const,
      oldName: "Session",
      newName: "Lease",
      targets: [CORE_PATH, ...Array.from({ length: MOD_COUNT }, (_, i) => modPath(i + 1))].map(
        (path) => ({ path }),
      ),
    },
    { kind: "delete_span" as const, path: LEGACY_PATH, range: [2, 6] as [number, number] },
  ];
  for (const op of ops) {
    const res = await executeOpInWorktree(repo, op, grammars);
    assert.equal(res.ok, true, `${op.kind} must apply: ${JSON.stringify(res)}`);
  }
  writeFileSync(join(repo, BUG_PATH), bugLines(true).join("\n")); // the 12-line residual
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "agent: split module, rename Session, drop DeadWidget, fix total()");
  const c1 = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, c1);

  const scope1 = createDisposerScope();
  t.after(() => scope1.dispose());
  const session1 = makeSession(repo, base, c1, [{ oid: c1 }], undefined, scope1);
  await ensureScope(
    session1,
    { kind: "head" },
    createScopeDeps({ account: session1.account, scope: scope1 }),
  );

  // ---- server verification: every op explained, only the bugfix residual ---
  const cold = performance.now();
  const list = await resolveScopeOps(session1, { kind: "head" });
  const coldMs = performance.now() - cold;
  const warm = performance.now();
  await resolveScopeOps(session1, { kind: "head" });
  const warmMs = performance.now() - warm;
  assert.ok(
    warmMs < 50,
    `warm op verification took ${warmMs.toFixed(1)}ms (cold ${coldMs.toFixed(1)}ms)`,
  );

  const opSteps = list.steps.filter((s) => s.kind === "op");
  assert.deepEqual(
    opSteps
      .map((s) => s.kind === "op" && s.opKind)
      .toSorted((a, b) => String(a).localeCompare(String(b))),
    ["delete_span", "move_span", "rename_id"],
  );
  assert.equal(list.verifiedOpsCount, 3);
  assert.equal(list.hasResidual, true);

  const residual = list.steps.find((s) => s.kind === "residual");
  assert.ok(residual, "a residual step lists what the ops do not explain");
  assert.deepEqual(
    residual.files.map((f) => f.path),
    [BUG_PATH],
    "only the hand-written bugfix remains for human review",
  );
  assert.equal(residual.additions, 12);
  assert.equal(residual.deletions, 12);

  const touched = new Set(list.steps.flatMap((s) => s.files.map((f) => f.path)));
  assert.equal(touched.size, REFACTOR_FILES, "the refactor spans 25 files across its steps");

  // ---- reviewer marks the three ops; the bugfix stays unreviewed ----------
  for (const step of opSteps) {
    await markOpStepReviewed(session1, {
      scope: "head",
      stepId: step.stepId,
      reviewed: true,
      mode: "shown",
    });
  }
  assert.equal(await isFullyCovered(session1, { kind: "head" }, modPath(1)), true);
  assert.equal(await isFullyCovered(session1, { kind: "head" }, HELPERS_PATH), true);
  assert.equal(
    await isFullyCovered(session1, { kind: "head" }, BUG_PATH),
    false,
    "marking the ops never reviews the residual",
  );
  await markOpStepReviewed(session1, {
    scope: "head",
    stepId: "residual",
    reviewed: true,
    mode: "shown",
  });
  assert.equal(await isFullyCovered(session1, { kind: "head" }, BUG_PATH), true);

  // ---- follow-up: another verified rename, then a squash that rewrites history
  await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Token",
      newName: "Credential",
      targets: [1, 2, 3].map((i) => ({ path: modPath(i) })),
    },
    grammars,
  );
  // An unrecorded hand edit rides along in the same commit: no op explains it.
  const edited = modPath(10);
  writeFileSync(
    join(repo, edited),
    `${readFileSync(join(repo, edited), "utf8")}export const note = 1;\n`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "agent: rename Token -> Credential");
  await sealWorktreeCommit(repo, "HEAD");
  const finalTrees = new Map(
    [BUG_PATH, HELPERS_PATH, CORE_PATH, modPath(1), modPath(2), modPath(3), edited].map(
      (p) => [p, readFileSync(join(repo, p), "utf8")] as const,
    ),
  );
  git(repo, "reset", "-q", "--soft", base);
  git(repo, "commit", "-qm", "Squashed PR #25 (#25)\n\nrewritten body");
  const squashed = git(repo, "rev-parse", "HEAD");
  for (const [p, text] of finalTrees) {
    assert.equal(readFileSync(join(repo, p), "utf8"), text, `${p} unchanged by the squash`);
  }

  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const session2 = makeSession(repo, base, squashed, [{ oid: squashed }], session1.state, scope2);
  // The squash replaced c1, but it is still the commit the reviewer last reviewed.
  session2.reviewCommits = [c1];
  const deps2 = createScopeDeps({ account: session2.account, scope: scope2 });
  await ensureScope(session2, { kind: "head" }, deps2);
  await ensureScope(session2, { kind: "since", oid: c1 }, deps2);
  await carryOverVerifiedOps(session2);

  // Marks survive: untouched-by-follow-up files keep their marks verbatim, files the
  // follow-up op rewrote keep them through the verified rename, the residual stays reviewed.
  for (const path of [modPath(9), HELPERS_PATH, BUG_PATH, modPath(2)]) {
    assert.equal(
      await isFullyCovered(session2, { kind: "head" }, path),
      true,
      `${path} stays reviewed across the follow-up op and the squash`,
    );
  }

  assert.equal(
    await isFullyCovered(session2, { kind: "head" }, edited),
    false,
    "an unexplained edit after review is not covered by the carried marks",
  );

  // Since my review (anchored at the old c1) lists exactly the follow-up rename, with
  // nothing left unexplained.
  const since = await resolveScopeOps(session2, { kind: "since", oid: c1 });
  assert.equal(since.verifiedOpsCount, 1);
  assert.equal(since.steps[0]?.kind === "op" && since.steps[0].opKind, "rename_id");
  const sinceResidual = since.steps.find((s) => s.kind === "residual");
  assert.deepEqual(
    sinceResidual?.files.map((f) => f.path),
    [edited],
    "only the hand edit is left unexplained since the last review",
  );
});
