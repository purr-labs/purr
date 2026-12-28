import { test } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { ChangeReplacedError } from "../src/providers/operations.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import {
  attachCommitChecks,
  churnBreakdown,
  commitChecksPayload,
  commitViews,
  diffFor,
  headView,
  importViewedStates,
  openSessionFor,
  buildRenameLookup,
  resolveDiffPaths,
  summary,
  syncViewed,
  migrateLocalDrafts,
} from "../src/review.ts";
import {
  applyReviewWrite,
  queuedReviewWrites,
  reviewKey,
  undoReviewWrite,
} from "../src/reviewWrites.ts";
import { fileReviewedAt } from "../src/coverage.ts";
import { resetForTests as resetUndo, stackDepth, topTransactionId } from "../src/reviewUndo.ts";
import type { ReviewDeps, GitHubSession } from "../src/review.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import type { CommitCheck } from "../src/providers/operations.ts";
import { setWhitespaceMode } from "../src/whitespaceMode.ts";
import * as connectivity from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  addNote,
  listSessions,
  load,
  save,
  ABSENT_BLOB,
  legacyLocalDrafts,
  type ReviewState,
} from "../src/state.ts";
import * as marks from "../src/marks.ts";
import { buildIncarnations, type RelationTarget } from "../src/incarnations.ts";
import { resolvedScope } from "../src/scopeResolver.ts";
import * as git from "../src/git.ts";
import { queueViewedChanges, resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import type { DiffFile, LineMapPayload } from "@purr/api-types";
import { testLedger, testOwners, withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { AccountUnconfirmedError } from "../src/githubTransport.ts";
import { createDisposerScope } from "../src/cache.ts";
import { pollerOf, sessionsOf } from "../src/server.ts";
import { startPrServer, boundOf } from "./helpers/prServer.ts";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import type { SessionPayload } from "@purr/api-types";
import { viewedTarget } from "./helpers/viewedTarget.ts";

const dummySession = (state: ReviewState): GitHubSession => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "pr_1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "base_sha",
    head: "head_sha",
    state,
    ledger: testLedger(state, { repo: "o/r", number: 1 }),
    dir: "",
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

const targetFor = (
  path: string,
  incarnation: string | null = null,
  claimed?: Set<string>,
): RelationTarget => ({
  incarnation,
  path,
  oldPath: null,
  claimed: claimed ?? new Set([path]),
});

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * `stable.ts` is written once and never touched again; `churn.ts` is
 * rewritten by every commit. That gives every test below both a file whose
 * commit-scope blob equals its head blob, and one where it doesn't.
 */
const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-review-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "stable.ts"), "export const stable = 1;\n");
  writeFileSync(join(root, "churn.ts"), "export const churn = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "stable.ts"), "export const stable = 2;\n");
  writeFileSync(join(root, "churn.ts"), "export const churn = 2;\n");
  commit("first");
  const first = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "churn.ts"), "export const churn = 3;\n");
  commit("second");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, first, head };
};

const fakeSession = (
  root: string,
  base: string,
  head: string,
  deps?: Partial<ReviewDeps>,
): GitHubSession => {
  const scope = deps?.scope ?? createDisposerScope();
  const account = deps?.github?.account ?? deps?.account ?? fakeAccount();
  return {
    repo: "o/r",
    // Only `.id` is read (for the GitHub Viewed push); the rest of the real
    // shape is irrelevant to a head-scope review write.
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_kwDO_fake", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: root,
    owner: { scope, account },
    account,
    deps: { youLogins: () => undefined, capabilities: PROVIDER_COLUMNS.github, ...deps, scope },
  };
};

const freshState = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
});

/** Like `fakeSession`, but with real commit oids too, for `commitViews`. */
const fakeSessionWithCommits = (
  root: string,
  base: string,
  head: string,
  commits: { oid: string }[],
  deps?: Partial<ReviewDeps>,
): GitHubSession => ({
  ...fakeSession(root, base, head, deps),
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  ...sessionChangeOf({ id: "PR_kwDO_fake", number: 1, commits } as unknown as Parameters<
    typeof sessionChangeOf
  >[0]),
});

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-review-state-") });
};

/** Checks or unchecks one file at `commit` (or head) through the one review write path. */
const check = async (
  session: GitHubSession,
  path: string,
  reviewed: boolean,
  commit?: string,
): Promise<{ path: string; reviewed: boolean; headChanged: boolean; transactionId: string }> => {
  const { response } = await applyReviewWrite(session, {
    scope: commit ?? "head",
    expectedHead: commit ?? session.head,
    changes: [],
    files: [{ path, reviewed }],
    mode: "shown",
  });
  const file = response.files[0]!;
  return {
    path,
    reviewed: file.reviewed,
    headChanged: file.headChanged,
    transactionId: response.transactionId,
  };
};

void test("marking a file reviewed at head flips headChanged true", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const result = await check(session, "stable.ts", true);
  assert.equal(result.headChanged, true);
});

void test("re-marking an already head-reviewed file reports no head change", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  await check(session, "stable.ts", true);
  const again = await check(session, "stable.ts", true);
  assert.equal(again.headChanged, false);
});

void test("marking reviewed at a commit a later commit rewrites leaves head-status untouched", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const session = fakeSessionWithCommits(root, base, head, [{ oid: first }, { oid: head }]);
  // churn.ts's blob at `first` differs from its blob at `head` — "second" rewrites it.
  const result = await check(session, "churn.ts", true, first);
  assert.equal(result.headChanged, false, "the head blob is still unreviewed");
});

void test("marking reviewed at a commit whose file is untouched afterward flips head status", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const session = fakeSessionWithCommits(root, base, head, [{ oid: first }, { oid: head }]);
  // stable.ts isn't touched by "second", so its blob at `first` equals its blob at head.
  const result = await check(session, "stable.ts", true, first);
  assert.equal(result.headChanged, true);
});

void test("unmarking a head-reviewed file flips headChanged back to true", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  await check(session, "stable.ts", true);
  const result = await check(session, "stable.ts", false);
  assert.equal(result.headChanged, true);
});

void test("unmarking a file whose commit-scope blob was never the head blob reports no head change", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const session = fakeSessionWithCommits(root, base, head, [{ oid: first }, { oid: head }]);
  await check(session, "churn.ts", true, first); // headChanged: false
  const result = await check(session, "churn.ts", false, first);
  assert.equal(result.headChanged, false);
});

void test("a bulk-style loop over several paths reports headChanged independently per path", async (t) => {
  isolateState(t);
  const { root, base, first, head } = buildFixture(t);
  const session = fakeSessionWithCommits(root, base, head, [{ oid: first }, { oid: head }]);
  const results = [
    await check(session, "stable.ts", true, first),
    await check(session, "churn.ts", true, first),
  ];
  assert.deepEqual(
    results.map((r) => [r.path, r.headChanged]),
    [
      ["stable.ts", true],
      ["churn.ts", false],
    ],
  );
});

/**
 * Regression coverage for the "marking a file reviewed is suddenly slow"
 * report: `summary`/`headView`/`churnBreakdown` used to redo the full
 * `git`-spawn-heavy head-diff shape (name-status, batched blob lookups,
 * numstat, check-attr, churn/suffix aggregation) on EVERY call, even though
 * none of that depends on reviewed state — only the review records do. A
 * review write replaces `session.state`'s records, so a naive per-call
 * rebuild paid that full cost on every single toggle. The fix caches the
 * reviewed-independent shape per `GitHubSession` object; these tests
 * pin that behavior by identity rather than by timing (which would be
 * flaky): a churn payload that survives a reviewed-state change unchanged,
 * by reference, proves it was reused rather than recomputed.
 */
void test("churnBreakdown's payload is the same cached object across a reviewed-state change", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const before = await churnBreakdown(session);
  await check(session, "stable.ts", true);
  const after = await churnBreakdown(session);
  assert.equal(
    after,
    before,
    "churn payload should be reused, not rebuilt, after a reviewed toggle",
  );
});

void test("summary still reflects a reviewed-state change even though the head shape is cached", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const before = await summary(session, "shown");
  const result = await check(session, "stable.ts", true);
  assert.equal(result.headChanged, true);
  const after = await summary(session, "shown");
  assert.equal(after.reviewed, before.reviewed + 1);
  assert.equal(after.total, before.total);
});

void test("headView's non-reviewed fields (additions/deletions/generated) are stable across a reviewed toggle", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const before = (await headView(session, "shown")).find((file) => file.path === "churn.ts");
  await check(session, "stable.ts", true);
  const after = (await headView(session, "shown")).find((file) => file.path === "churn.ts");
  assert.ok(before && after);
  assert.equal(after.additions, before.additions);
  assert.equal(after.deletions, before.deletions);
  assert.equal(after.generated, before.generated);
  assert.equal(after.blob, before.blob);
});

/**
 * A base..head range with one hand-written file (`app.ts`), one built-in
 * generated pattern (`pnpm-lock.yaml`), and one file whose `.gitattributes`
 * override flips it: `override.ts` matches no built-in pattern but is
 * declared `linguist-generated=true`.
 */
const buildChurnFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-churn-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "app.ts"), "export const app = 1;\n");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
  writeFileSync(join(root, "override.ts"), "export const o = 1;\n");
  writeFileSync(join(root, ".gitattributes"), "override.ts linguist-generated=true\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "app.ts"), "export const app = 1;\nexport const app2 = 2;\n");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\nfoo: bar\nbaz: qux\n");
  writeFileSync(join(root, "override.ts"), "export const o = 1;\nexport const o2 = 2;\n");
  commit("second");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, head };
};

void test("churnBreakdown splits hand-written from generated files", async (t) => {
  isolateState(t);
  const { root, base, head } = buildChurnFixture(t);
  const session = fakeSession(root, base, head);
  const churn = await churnBreakdown(session);
  assert.deepEqual(churn.handwritten, { additions: 1, deletions: 0 });
  assert.equal(churn.generated.additions, 3); // 2 (pnpm-lock.yaml) + 1 (override.ts)
  assert.equal(churn.generated.deletions, 0);
  assert.equal(churn.generated.totalFiles, 2);
  const paths = churn.generated.files.map((file) => file.path).toSorted();
  assert.deepEqual(paths, ["override.ts", "pnpm-lock.yaml"]);
  // suffixes span both hand-written and generated files: app.ts + override.ts
  // under ".ts", pnpm-lock.yaml alone under ".yaml".
  const suffixes = churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext));
  assert.deepEqual(suffixes, [
    { ext: ".ts", files: 2, additions: 2, deletions: 0 },
    { ext: ".yaml", files: 1, additions: 2, deletions: 0 },
  ]);
});

void test("churnBreakdown: a linguist-generated=false override wins over a built-in match", async (t) => {
  isolateState(t);
  const { root, base } = buildChurnFixture(t);
  // Force the lockfile back to hand-written via an explicit override, added
  // *after* the range's commits — checkAttrGenerated reads it at `head`.
  writeFileSync(
    join(root, ".gitattributes"),
    "override.ts linguist-generated=true\npnpm-lock.yaml linguist-generated=false\n",
  );
  shell(
    root,
    "git add -A && git -c user.email=t@t -c user.name=t commit -qm attrs --amend --no-edit",
  );
  const newHead = shell(root, "git rev-parse HEAD").trim();
  const session = fakeSession(root, base, newHead);
  const churn = await churnBreakdown(session);
  const paths = churn.generated.files.map((file) => file.path);
  assert.deepEqual(paths, ["override.ts"]);
  // app.ts (+1) + pnpm-lock.yaml (+2, now hand-written) + .gitattributes' own
  // +1 line (the override itself, amended into the diffed commit).
  assert.equal(churn.handwritten.additions, 1 + 2 + 1);
  assert.equal(churn.generated.additions, 1); // override.ts alone
});

void test("churnBreakdown caps generated.files at 50 while totalFiles reports the true count", async (t) => {
  isolateState(t);
  const root = tmpDir(t, "purr-churn-cap-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "README.md"), "placeholder\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  // 55 built-in-pattern generated files (*.min.js), well past the 50 cap.
  for (let i = 0; i < 55; i++) {
    writeFileSync(join(root, `file-${i}.min.js`), `console.log(${i});\n`);
  }
  commit("second");
  const head = shell(root, "git rev-parse HEAD").trim();

  const session = fakeSession(root, base, head);
  const churn = await churnBreakdown(session);
  assert.equal(churn.generated.totalFiles, 55);
  assert.equal(churn.generated.files.length, 50);
  // The totals still reflect all 55 files, not just the capped list.
  assert.equal(churn.generated.additions, 55);
});

/**
 * A two-commit PR that gives each commit a DIFFERENT churn split: the first
 * commit touches only a hand-written file, the second touches both a
 * hand-written file and a generated one (`pnpm-lock.yaml`) — so a per-commit
 * churn bug that reused the head (or the other commit's) split would show up
 * as a mismatch here.
 */
const buildCommitChurnFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-commit-churn-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "app.ts"), "export const app = 1;\n");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  // First commit: hand-written only.
  writeFileSync(join(root, "app.ts"), "export const app = 1;\nexport const app2 = 2;\n");
  commit("first");
  const first = shell(root, "git rev-parse HEAD").trim();

  // Second commit: hand-written + generated.
  writeFileSync(
    join(root, "app.ts"),
    "export const app = 1;\nexport const app2 = 2;\nexport const app3 = 3;\n",
  );
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\nfoo: bar\n");
  commit("second");
  const second = shell(root, "git rev-parse HEAD").trim();

  return { root, base, first, second };
};

void test("commitViews splits each commit's OWN churn hand-written vs generated", async (t) => {
  isolateState(t);
  const { root, base, first, second } = buildCommitChurnFixture(t);
  const session = fakeSessionWithCommits(root, base, second, [{ oid: first }, { oid: second }]);
  const [firstView, secondView] = await commitViews(session, "shown");
  if (!firstView || !secondView) throw new Error("expected two commit views");

  // The first commit touched only app.ts — no generated churn.
  assert.deepEqual(firstView.churn.handwritten, { additions: 1, deletions: 0 });
  assert.equal(firstView.churn.generated.totalFiles, 0);

  // The second touched app.ts (+1, hand-written) and pnpm-lock.yaml
  // (+1, generated) — a split distinct from the first commit's.
  assert.deepEqual(secondView.churn.handwritten, { additions: 1, deletions: 0 });
  assert.equal(secondView.churn.generated.totalFiles, 1);
  assert.deepEqual(
    secondView.churn.generated.files.map((f) => f.path),
    ["pnpm-lock.yaml"],
  );
  assert.equal(secondView.churn.generated.additions, 1);
  // Each commit's own payload gets its own suffix breakdown too, not just
  // the head diff's.
  assert.deepEqual(firstView.churn.suffixes, [
    { ext: ".ts", files: 1, additions: 1, deletions: 0 },
  ]);
  const secondSuffixes = secondView.churn.suffixes.toSorted((a, b) => a.ext.localeCompare(b.ext));
  assert.deepEqual(secondSuffixes, [
    { ext: ".ts", files: 1, additions: 1, deletions: 0 },
    { ext: ".yaml", files: 1, additions: 1, deletions: 0 },
  ]);
});

void test("commitViews' per-file churn matches each commit's own diff, not the cumulative range", async (t) => {
  isolateState(t);
  const { root, base, first, second } = buildCommitChurnFixture(t);
  const session = fakeSessionWithCommits(root, base, second, [{ oid: first }, { oid: second }]);
  const [firstView, secondView] = await commitViews(session, "shown");
  if (!firstView || !secondView) throw new Error("expected two commit views");

  const firstAppFile = firstView.files.find((f) => f.path === "app.ts");
  assert.ok(firstAppFile);
  assert.equal(firstAppFile.additions, 1);
  assert.equal(firstAppFile.generated, false);

  const secondLockFile = secondView.files.find((f) => f.path === "pnpm-lock.yaml");
  assert.ok(secondLockFile);
  assert.equal(secondLockFile.additions, 1);
  assert.equal(secondLockFile.generated, true);
});

void test("commitViews' checks is null for every commit when nothing was ever fetched", async (t) => {
  isolateState(t);
  const { root, base, first, second } = buildCommitChurnFixture(t);
  const session = fakeSessionWithCommits(root, base, second, [{ oid: first }, { oid: second }]);
  // `commitChecks` left undefined — the "built offline, never resolved" case.
  const [firstView, secondView] = await commitViews(session, "shown");
  assert.equal(firstView!.checks, undefined);
  assert.equal(secondView!.checks, undefined);
  const payload = await commitChecksPayload(session);
  assert.deepEqual(payload.checks, {});
});

void test("commitViews' checks normalizes a mixed-state commit through the SAME logic as the header chip", async (t) => {
  isolateState(t);
  const { root, base, first, second } = buildCommitChurnFixture(t);
  const session = fakeSessionWithCommits(root, base, second, [{ oid: first }, { oid: second }]);
  const mixed: CommitCheck[] = [
    {
      kind: "run",
      name: "lint",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: "https://github.com/o/r/actions/runs/1",
    },
    {
      kind: "run",
      name: "build",
      status: "IN_PROGRESS",
    },
    { kind: "status", context: "ci/legacy", state: "SUCCESS" },
  ];
  session.commitChecks = new Map([
    [first, mixed],
    // No rollup at all for the second commit — GitHub's own "no CI ever ran"
    // shape, distinct from "never fetched" but rendered the same (null).
    [second, null],
  ]);
  session.commitChecksGeneration = session.account?.generation();
  const [firstView, secondView] = await commitViews(session, "shown");
  assert.equal(firstView!.checks, undefined);
  assert.equal(secondView!.checks, undefined);
  const payload = await commitChecksPayload(session);
  assert.equal(payload.checks[first]?.overall, "failure");
  assert.equal(payload.checks[first]?.checks.length, 3);
  assert.deepEqual(
    payload.checks[first]?.checks.map((c) => c.name),
    ["lint", "build", "ci/legacy"],
  );
  assert.equal(payload.checks[second], undefined);
});

void test("commitViews' checks carries every context it's given, honestly — no second truncation on top of the query's own first:100 cap", async (t) => {
  isolateState(t);
  const { root, base, first, second } = buildCommitChurnFixture(t);
  const session = fakeSessionWithCommits(root, base, second, [{ oid: first }, { oid: second }]);
  // Simulates the query's own cap already having been applied upstream
  // (`first:100`) — this many distinct contexts must all still show up; the
  // mapping layer must never clip further on its own.
  const many: CommitCheck[] = Array.from({ length: 100 }, (_, i) => ({
    kind: "run",
    name: `check-${i}`,
    status: "COMPLETED",
    conclusion: "SUCCESS",
  }));
  session.commitChecks = new Map([[first, many]]);
  session.commitChecksGeneration = session.account?.generation();
  const [firstView] = await commitViews(session, "shown");
  assert.equal(firstView!.checks, undefined);
  const payload = await commitChecksPayload(session);
  assert.equal(payload.checks[first]?.checks.length, 100);
  assert.equal(payload.checks[first]?.overall, "success");
});

void test("attachCommitChecks is a no-op while offline, carrying the previous map forward", async (t) => {
  isolateState(t);
  connectivity.resetForTests();
  connectivity.reportGitHubFailure(
    new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"),
  );
  t.after(() => connectivity.resetForTests());
  const { root, base, second } = buildCommitChurnFixture(t);
  const session = fakeSession(root, base, second);
  const previous = new Map([["abc", null]]) as GitHubSession["commitChecks"];
  await attachCommitChecks(session, previous);
  assert.equal(session.commitChecks, previous);
});

void test("headView enriches each file with its own additions/deletions/generated flag", async (t) => {
  isolateState(t);
  const { root, base, second } = buildCommitChurnFixture(t);
  const session = fakeSession(root, base, second);
  const files = await headView(session, "shown");
  const app = files.find((f) => f.path === "app.ts");
  const lock = files.find((f) => f.path === "pnpm-lock.yaml");
  assert.ok(app && lock);
  assert.equal(app.additions, 2); // both commits' +1 lines, cumulative base..head
  assert.equal(app.generated, false);
  assert.equal(lock.additions, 1);
  assert.equal(lock.generated, true);
});

/* -------------------------------------------- buildSession's persist gate
 *
 * `openSessionFor` (→ the private `buildSession`) writes `repoPath`/`title`
 * metadata on every open whose title or clone path differs from what's
 * stored — that write must NEVER bump the recents MRU signal
 * (`lastInteractionAt`), because it fires on ordinary opens, not just real
 * review interactions. Exercises the REAL function (not `listSessions`/
 * `mergeRecentPrs` on hand-built objects) against a real local git remote —
 * a bare origin with a `refs/pull/1/head` ref, fetched exactly as
 * `git.fetchPullRequest` does in production — with only `gh pr view` faked
 * (the codebase's own established seam for this, per
 * `test/helpers/fakeGitHub.ts` and every other *Route.test.ts file), so the
 * PR's title differing between the two opens is under direct control.
 */

void test("reopening a PR whose title changed upstream does not promote it in recents", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-review-mtime-");
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  shell(cloneDir, "git config user.email s@s && git config user.name smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  shell(cloneDir, "git add -A && git commit -qm base");
  const baseOid = shell(cloneDir, "git rev-parse HEAD").trim();
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  shell(cloneDir, "git commit -aqm change");
  const headOid = shell(cloneDir, "git rev-parse HEAD").trim();
  shell(cloneDir, `git push -q origin ${baseOid}:refs/heads/main`);
  shell(cloneDir, `git push -q origin ${headOid}:refs/pull/1/head`);
  shell(cloneDir, `git checkout -qB main ${baseOid}`);

  const prJson = (title: string): string =>
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      title,
      body: "",
      url: "https://github.com/octo/smoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      commits: [
        {
          oid: headOid,
          messageHeadline: "change",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [{ path: "file.txt", additions: 1, deletions: 1 }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      updatedAt: "2026-09-01T00:00:00Z",
    });

  gh.respond(prJson("Original title"));
  await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: cloneDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/smoke", 1),
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const afterFirstOpen = load("octo/smoke", 1, "github.com");
  assert.equal(afterFirstOpen.title, "Original title");
  const stampAfterFirstOpen = afterFirstOpen.lastInteractionAt;
  assert.ok(stampAfterFirstOpen, "the first-ever open of a session seeds a stamp");

  // A real interaction on a SECOND, unrelated session, strictly after the
  // first open above — control for "did the order change" below.
  save(
    "other/repo",
    2,
    {
      collapsed: [],
      notes: [],
      marks: [],
      acks: [],
      lastInteractionAt: new Date(Date.now() + 1000).toISOString(),
    },
    "github.com",
  );
  assert.deepEqual(
    listSessions("github.com").map((s) => s.repo),
    ["other/repo", "octo/smoke"],
    "the control session, interacted with more recently, sorts first",
  );

  // Reopen with a DIFFERENT title — the exact shape of a PR renamed
  // upstream between two opens. Metadata updates; recents order must not.
  gh.respond(prJson("Renamed upstream"));
  await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: cloneDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/smoke", 1),
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const afterSecondOpen = load("octo/smoke", 1, "github.com");
  assert.equal(afterSecondOpen.title, "Renamed upstream", "the title itself still refreshes");
  assert.equal(
    afterSecondOpen.lastInteractionAt,
    stampAfterFirstOpen,
    "a metadata-only reopen must not bump the interaction stamp",
  );
  assert.deepEqual(
    listSessions("github.com").map((s) => s.repo),
    ["other/repo", "octo/smoke"],
    "reopening a renamed PR must not promote it in recents",
  );
});

void test("openSessionFor shares one review state across sessions of the PR", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-review-shared-state-");
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  shell(cloneDir, "git config user.email s@s && git config user.name smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  shell(cloneDir, "git add -A && git commit -qm base");
  const baseOid = shell(cloneDir, "git rev-parse HEAD").trim();
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  shell(cloneDir, "git commit -aqm change");
  const headOid = shell(cloneDir, "git rev-parse HEAD").trim();
  shell(cloneDir, `git push -q origin ${baseOid}:refs/heads/main`);
  shell(cloneDir, `git push -q origin ${headOid}:refs/pull/1/head`);
  shell(cloneDir, `git checkout -qB main ${baseOid}`);

  const prJson = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "change",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

  const ledger = await testOwners().forHost("github.com").acquire("octo/smoke", 1);
  gh.respond(prJson);
  const a = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: cloneDir,
    ledger,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  gh.respond(prJson);
  const b = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: cloneDir,
    ledger,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.equal(a.state, b.state, "one state per PR");
});

void test("openSessionFor lists all 300 commits from the local clone when GitHub's first page has 100 nodes and totalCount 300", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const root = tmpDir(t, "purr-review-300-commits-");
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);

  const totalCommits = 300;
  const stream: string[] = [];
  for (let i = 0; i <= totalCommits; i++) {
    const content = `line ${i}\n`;
    const ref = i === 0 ? "refs/heads/main" : "refs/heads/feature";
    const msg = `commit ${i}`;
    stream.push(
      `commit ${ref}`,
      `mark :${i + 1}`,
      `committer smoke <s@s> ${1700000000 + i} +0000`,
      `data ${Buffer.byteLength(msg)}`,
      msg,
      ...(i === 1 ? ["from :1"] : []),
      `M 100644 inline file.txt`,
      `data ${Buffer.byteLength(content)}`,
      content,
    );
  }
  execFileSync("git", ["-C", originDir, "fast-import", "--quiet"], {
    input: `${stream.join("\n")}\n`,
  });
  const baseOid = execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/main"], {
    encoding: "utf8",
  }).trim();
  const headOid = execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/feature"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", originDir, "update-ref", "refs/pull/1/head", headOid]);
  const expectedOids = execFileSync(
    "git",
    ["-C", originDir, "rev-list", "--reverse", `${baseOid}..${headOid}`],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  assert.equal(expectedOids.length, 300);

  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });

  const prJson = rawPrResponse({
    id: "PR_smoke_300",
    number: 1,
    title: "300-commit PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    baseTip: baseOid,
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: expectedOids.slice(0, 100).map((oid) => ({ oid })),
    totalCommits: 300,
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

  gh.respond(prJson);
  const session = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: cloneDir,
    ledger: await testOwners().forHost("github.com").acquire("octo/smoke", 1),
    github: gh.github,
    connectivity: gh.connectivity,
  });

  assert.equal(session.pr.commits.length, 300);
  assert.deepEqual(
    session.pr.commits.map((c) => c.oid),
    expectedOids,
  );
  assert.equal(session.pr.commits.at(-1)?.oid, headOid);
  const gqlRequests = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(gqlRequests.length, 1, "opens with a single PR GraphQL request and no paging");
});

/**
 * Mode 2 ("size") vs mode 3 ("size, excluding generated") consistency.
 * Owner report: mode 3 showed a LOWER percentage than mode 2, which looked
 * impossible under "mode 3 is mode 2 without generated files". It is in
 * fact the correct ratio behaviour, pinned here: both modes share the same
 * reviewed-set semantics, and excluding generated files removes them from
 * BOTH the numerator and the denominator. Reviewing only generated files
 * therefore raises mode 2 while mode 3 legitimately stays at 0.
 */
void test("size modes share reviewed-set semantics; generated-only reviews move only mode 2", async (t) => {
  isolateState(t);
  const root = tmpDir(t, "purr-review-gen-");
  const commit = (message: string): void => {
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  };
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "app.ts"), "export const app = 1;\n");
  writeFileSync(join(root, "bundle.min.js"), "var bundle=1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "app.ts"), "export const app = 2;\n");
  writeFileSync(join(root, "bundle.min.js"), "var bundle=2;\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();
  const session = fakeSession(root, base, head);

  const files = await headView(session, "shown");
  const generated = files.find((file) => file.path === "bundle.min.js");
  const hand = files.find((file) => file.path === "app.ts");
  assert.ok(generated?.generated, "bundle.min.js must count as generated");
  assert.equal(hand?.generated, false);
  const genChurn = (generated?.additions ?? 0) + (generated?.deletions ?? 0);
  assert.ok(genChurn > 0);

  const s0 = await summary(session, "shown");
  // Excluding generated removes exactly the generated file's churn
  // from both sides of the fraction.
  assert.equal(s0.sizeExcludingGenerated.total, s0.size.total - genChurn);
  assert.equal(s0.sizeExcludingGenerated.reviewed, 0);
  assert.equal(s0.size.reviewed, 0);

  // Review ONLY the generated file: mode 2 rises, mode 3 stays put.
  await check(session, "bundle.min.js", true);
  const s1 = await summary(session, "shown");
  assert.equal(s1.size.reviewed, genChurn);
  assert.equal(s1.sizeExcludingGenerated.reviewed, 0);

  // Review the hand-written file too: both modes agree on its credit.
  await check(session, "app.ts", true);
  const s2 = await summary(session, "shown");
  assert.equal(
    s2.sizeExcludingGenerated.reviewed,
    s2.size.reviewed - genChurn,
    "mode 3 reviewed must equal mode 2 reviewed minus generated credit",
  );
  assert.equal(s2.sizeExcludingGenerated.total, s2.size.total - genChurn);
});

void test("diffFor with path filter: renamed+extracted file preserves rename status and source deleted lines", async (t) => {
  isolateState(t);
  const root = tmpDir(t, "purr-rename-diff-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");

  // Create base with a substantive file
  const baseLines = [
    ...Array.from({ length: 15 }, (_, i) => `export const prefixLine${i} = ${i};`),
    "export function createOrderSlug(id: string): string {",
    "  const clean = id.trim().toLowerCase();",
    "  return `order-${clean}-${Date.now()}`;",
    "}",
    ...Array.from({ length: 15 }, (_, i) => `export const suffixLine${i} = ${i};`),
  ];
  writeFileSync(join(root, "orders.ts"), baseLines.join("\n") + "\n");
  writeFileSync(join(root, "renameOnly.ts"), "export const immutableValue = 42;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  // Commit 1: rename orders.ts to fulfillment/orders.ts, extract createOrderSlug to fulfillment/orderSlug.ts
  mkdirSync(join(root, "fulfillment"), { recursive: true });
  shell(root, "git mv orders.ts fulfillment/orders.ts");
  shell(root, "git mv renameOnly.ts fulfillment/renameOnly.ts");

  const remainingLines = baseLines.filter(
    (line) =>
      !line.includes("createOrderSlug") &&
      !line.includes("clean =") &&
      !line.includes("order-${clean}"),
  );
  writeFileSync(join(root, "fulfillment/orders.ts"), remainingLines.join("\n") + "\n");
  writeFileSync(
    join(root, "fulfillment/orderSlug.ts"),
    `export function createOrderSlug(id: string): string {
  const clean = id.trim().toLowerCase();
  return \`order-\${clean}-\${Date.now()}\`;
}
`,
  );
  commit("rename and extract");
  const head = shell(root, "git rev-parse HEAD").trim();

  const session: GitHubSession = {
    snapshotId: "snapshot-test",
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_1", number: 1, commits: [{ oid: head }] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head,
    base,
    state: { collapsed: [], notes: [], marks: [], acks: [] },
    ledger: testLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };

  // 1. Requesting the renamed file by its new path in commit scope
  const commitDiff = await diffFor(session, {
    scope: await resolvedScope(session, head),
    path: "fulfillment/orders.ts",
  });
  assert.equal(commitDiff.files.length, 1);
  const file1 = commitDiff.files[0]!;
  assert.equal(file1.status, "renamed");
  assert.equal(file1.oldPath, "orders.ts");
  assert.equal(file1.path, "fulfillment/orders.ts");

  // The deleted source lines from orders.ts must appear in hunks
  const delLines = file1.hunks.flatMap((h) => h.lines).filter((l) => l.type === "del");
  assert.ok(delLines.length >= 3, `Expected at least 3 deleted lines, found ${delLines.length}`);
  assert.ok(delLines.some((l) => l.text.includes("export function createOrderSlug")));

  // 2. Requesting a rename-only file by its new path
  const renameOnlyDiff = await diffFor(session, {
    scope: await resolvedScope(session, head),
    path: "fulfillment/renameOnly.ts",
  });
  assert.equal(renameOnlyDiff.files.length, 1);
  const file2 = renameOnlyDiff.files[0]!;
  assert.equal(file2.status, "renamed");
  assert.equal(file2.oldPath, "renameOnly.ts");
  assert.equal(file2.path, "fulfillment/renameOnly.ts");
  assert.equal(file2.hunks.length, 0, "Rename-only file should have no diff hunks");

  // 3. Requesting the renamed file in head scope (without commit param)
  const headDiff = await diffFor(session, {
    scope: await resolvedScope(session, null),
    path: "fulfillment/orders.ts",
  });
  assert.equal(headDiff.files.length, 1);
  const file3 = headDiff.files[0]!;
  assert.equal(file3.status, "renamed");
  assert.equal(file3.oldPath, "orders.ts");
  assert.equal(file3.path, "fulfillment/orders.ts");
  const headDelLines = file3.hunks.flatMap((h) => h.lines).filter((l) => l.type === "del");
  assert.ok(headDelLines.some((l) => l.text.includes("export function createOrderSlug")));
});

void test("diffFor names each side's blob oid, null for a side that is absent", async (t) => {
  isolateState(t);
  const root = tmpDir(t, "purr-diff-blobs-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "kept.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "gone.ts"), "export const g = 1;\n");
  writeFileSync(join(root, "moved.ts"), "export const m = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "kept.ts"), "export const a = 2;\n");
  writeFileSync(join(root, "new.ts"), "export const n = 1;\n");
  rmSync(join(root, "gone.ts"));
  shell(root, "git mv moved.ts renamed.ts");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();
  const session: GitHubSession = {
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_1", number: 1, commits: [{ oid: head }] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };
  const blob = (rev: string, path: string): string =>
    shell(root, `git rev-parse ${rev}:${path}`).trim();
  const baseScope = await resolvedScope(session, null);
  const headScope = await resolvedScope(session, head);
  for (const diff of await Promise.all([
    diffFor(session, { scope: baseScope }),
    diffFor(session, { scope: headScope }),
  ])) {
    const byPath = new Map(diff.files.map((file) => [file.displayPath, file]));
    assert.deepEqual(
      [byPath.get("kept.ts")?.oldBlob, byPath.get("kept.ts")?.newBlob],
      [blob(base, "kept.ts"), blob(head, "kept.ts")],
    );
    assert.deepEqual(
      [byPath.get("new.ts")?.oldBlob, byPath.get("new.ts")?.newBlob],
      [null, blob(head, "new.ts")],
    );
    assert.deepEqual(
      [byPath.get("gone.ts")?.oldBlob, byPath.get("gone.ts")?.newBlob],
      [blob(base, "gone.ts"), null],
    );
    // A rename without changes prints no index line: both sides still name their blob.
    assert.deepEqual(
      [byPath.get("renamed.ts")?.oldBlob, byPath.get("renamed.ts")?.newBlob],
      [blob(base, "moved.ts"), blob(head, "renamed.ts")],
    );
  }
});

/* ----------------------------------------------------------- marks & rollup */

void test("file rollup: full coverage makes a file reviewed, partial coverage leaves it unreviewed", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  // churn.ts modified: 1 deletion, 1 addition = 2 churn
  const headBlob = await git.blobAt(head, "churn.ts", root);
  const baseBlob = await git.blobAt(base, "churn.ts", root);

  // 1. Initially unreviewed
  const f0 = (await headView(session, "shown")).find((f) => f.path === "churn.ts");
  assert.equal(f0?.reviewed, false);
  assert.deepEqual(f0?.coverage, { covered: 0, total: 2 });
  assert.equal((await summary(session, "shown")).reviewed, 0);

  // 2. Mark only the addition (RIGHT line 1) -> partial coverage
  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: baseBlob,
    newBlob: headBlob,
    changes: [{ side: "RIGHT", start: 1, end: 1, on: true }],
    markedAt: head,
    path: "churn.ts",
    context: "all",
    target: targetFor("churn.ts"),
  });

  const f1 = (await headView(session, "shown")).find((f) => f.path === "churn.ts");
  assert.equal(f1?.reviewed, false);
  assert.deepEqual(f1?.coverage, { covered: 1, total: 2 });
  // files mode stays all-or-nothing
  assert.equal((await summary(session, "shown")).reviewed, 0);
  // size mode reflects partial covered changed lines
  assert.equal((await summary(session, "shown")).size.reviewed, 1);

  // 3. Mark deletion line on LEFT as well -> all 2 churn lines covered
  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: baseBlob,
    newBlob: headBlob,
    changes: [{ side: "LEFT", start: 1, end: 1, on: true }],
    markedAt: head,
    path: "churn.ts",
    context: "all",
    target: targetFor("churn.ts"),
  });

  const f2 = (await headView(session, "shown")).find((f) => f.path === "churn.ts");
  assert.equal(f2?.reviewed, true);
  assert.deepEqual(f2?.coverage, { covered: 2, total: 2 });
  // now reviewed count in files mode is 1
  assert.equal((await summary(session, "shown")).reviewed, 1);
  assert.equal((await summary(session, "shown")).size.reviewed, 2);
});

void test("checking a file covers every changed line; unchecking removes that coverage", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const headBlob = await git.blobAt(head, "churn.ts", root);
  const baseBlob = await git.blobAt(base, "churn.ts", root);

  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: baseBlob,
    newBlob: headBlob,
    changes: [{ side: "RIGHT", start: 1, end: 1, on: true }],
    markedAt: head,
    path: "churn.ts",
    context: "all",
    target: targetFor("churn.ts"),
  });
  assert.equal(session.state.marks.length, 1);

  // Check file: the marks cover both changed lines.
  await check(session, "churn.ts", true);
  assert.deepEqual(
    (await headView(session, "shown")).find((f) => f.path === "churn.ts")?.coverage,
    {
      covered: 2,
      total: 2,
    },
  );

  // Uncheck file: the coverage is gone.
  await check(session, "churn.ts", false);
  assert.equal(session.state.marks.length, 0);
  assert.equal(
    (await headView(session, "shown")).find((f) => f.path === "churn.ts")?.reviewed,
    false,
  );
});

void test("unmarking one line of a checked file preserves the remaining coverage", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);

  await check(session, "churn.ts", true);
  assert.equal(
    (await headView(session, "shown")).find((f) => f.path === "churn.ts")?.reviewed,
    true,
  );

  await applyReviewWrite(session, {
    scope: "head",
    expectedBase: base,
    expectedHead: head,
    changes: [{ path: "churn.ts", side: "RIGHT", start: 1, end: 1, on: false }],
    mode: "shown",
  });

  const f = (await headView(session, "shown")).find((entry) => entry.path === "churn.ts");
  assert.equal(f?.reviewed, false, "file must be unreviewed after unmarking a line");
  assert.deepEqual(f?.coverage, { covered: 1, total: 2 });
  assert.equal((await summary(session, "shown")).reviewed, 0);
  assert.equal((await summary(session, "shown")).size.reviewed, 1);
});

void test("a write whose persist fails restores the exact prior records and records no transaction", async (t) => {
  resetUndo();
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  // A regular file where the state directory should be: nothing can be saved beneath it.
  const blocker = join(tmpDir(t, "purr-review-blocked-"), "not-a-dir");
  writeFileSync(blocker, "");
  withEnv(t, { PURR_STATE_DIR: blocker });
  const priorMarks = session.state.marks;
  const priorAcks = session.state.acks;

  await assert.rejects(() => check(session, "churn.ts", true));
  assert.equal(session.state.marks, priorMarks, "the exact prior marks array is back");
  assert.equal(session.state.acks, priorAcks, "the exact prior acks array is back");
  assert.equal(
    (await headView(session, "shown")).find((f) => f.path === "churn.ts")?.reviewed,
    false,
  );
  assert.equal(topTransactionId(reviewKey(session)), null, "a failed write is not undoable");
});

void test("an undo whose persist fails leaves the records and the transaction intact for a retry", async (t) => {
  resetUndo();
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);
  const { transactionId } = await check(session, "churn.ts", true);
  const marksBefore = session.state.marks;
  const acksBefore = session.state.acks;

  const goodDir = process.env.PURR_STATE_DIR;
  const blocker = join(tmpDir(t, "purr-review-undo-blocked-"), "not-a-dir");
  writeFileSync(blocker, "");
  process.env.PURR_STATE_DIR = blocker;
  await assert.rejects(() => undoReviewWrite(session, transactionId, "shown"));
  assert.equal(session.state.marks, marksBefore, "the check's records are still applied");
  assert.equal(session.state.acks, acksBefore);
  assert.equal(
    (await headView(session, "shown")).find((f) => f.path === "churn.ts")?.reviewed,
    true,
  );
  assert.equal(topTransactionId(reviewKey(session)), transactionId, "Undo is still offered");

  process.env.PURR_STATE_DIR = goodDir;
  assert.equal((await undoReviewWrite(session, transactionId, "shown")).undone, true);
  assert.deepEqual(session.state.marks, []);
  assert.equal(topTransactionId(reviewKey(session)), null);
});

void test("cross-file move marks: unmarking one endpoint does not erase the other", async (t) => {
  isolateState(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);

  // Source deletion mark on file A (LEFT only)
  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: "source_old_blob",
    newBlob: ABSENT_BLOB,
    changes: [{ side: "LEFT", start: 10, end: 20, on: true }],
    markedAt: head,
    path: "src/source.ts",
    context: "all",
    target: targetFor("src/source.ts"),
  });

  // Destination addition mark on file B (RIGHT only)
  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: ABSENT_BLOB,
    newBlob: "dest_new_blob",
    changes: [{ side: "RIGHT", start: 30, end: 40, on: true }],
    markedAt: head,
    path: "src/dest.ts",
    context: "all",
    target: targetFor("src/dest.ts"),
  });

  assert.equal(session.state.marks.length, 2);

  // Unmark source
  await marks.updateMarksForBlobPair(session.state, {
    oldBlob: "source_old_blob",
    newBlob: ABSENT_BLOB,
    changes: [{ side: "LEFT", start: 10, end: 20, on: false }],
    markedAt: head,
    path: "src/source.ts",
    context: "all",
    target: targetFor("src/source.ts"),
  });

  assert.equal(session.state.marks.length, 1);
  assert.equal(session.state.marks[0]?.path, "src/dest.ts");
  assert.deepEqual(session.state.marks[0]?.newRange, [30, 40]);
});

void test("push projection: destination edit invalidates only modified lines, unchanged lines survive", async () => {
  const state = freshState();
  // Mark on lines 1..10 of the file commit1 added; the push that follows
  // edits the same file, so the record relates by its identity (the two
  // versions share no blob).
  state.marks.push({
    id: "m1",
    oldBlob: ABSENT_BLOB,
    newBlob: "dest_v1",
    oldRange: null,
    newRange: [1, 10],
    markedAt: "commit1",
    path: "src/dest.ts",
    identityAt: "commit1",
  });
  const incarnations = buildIncarnations("base_sha", [
    { oid: "commit1", files: [{ path: "src/dest.ts", status: "added" }] },
    { oid: "head_sha", files: [{ path: "src/dest.ts", status: "modified" }] },
  ]);

  const session = dummySession(state);
  // Later push replaces lines 5..6 with a 3-line edit (+5..7)
  const lineMapPayload: LineMapPayload = {
    status: "mapped",
    hunks: [{ fromStart: 5, fromCount: 2, toStart: 5, toCount: 3 }],
  };

  const diffFiles: DiffFile[] = [
    {
      path: "src/dest.ts",
      oldPath: null,
      oldBlob: null,
      newBlob: null,
      status: "added",
      binary: false,
      additions: 11,
      deletions: 0,
      displayPath: "src/dest.ts",
      hunks: [
        {
          header: "@@ -0,0 +1,11 @@",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: 11 }, (_, i) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: i + 1,
            text: `+line ${i + 1}`,
          })),
        },
      ],
    },
  ];

  const coverage = await marks.projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "dest_v2", oldBlob: ABSENT_BLOB }],
    incarnations,
    lineMapFn: (from, to) => {
      if (from === "dest_v1" && to === "dest_v2") return lineMapPayload;
      return { status: "absent", hunks: [] };
    },
  });

  const fileCov = coverage.get("src/dest.ts");
  assert.ok(fileCov);
  // Lines 1..4 unchanged (mapped to 1..4)
  // Lines 5..6 modified (null, lost)
  // Lines 7..10 shifted by +1 (mapped to 8..11)
  assert.deepEqual(Array.from(fileCov.newLines), [1, 2, 3, 4, 8, 9, 10, 11]);
});

void test("importViewedStates checks files marked VIEWED on GitHub in All changes and persists them", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "stable.ts", viewerViewedState: "VIEWED" },
                { path: "churn.ts", viewerViewedState: "UNVIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);

  assert.ok(session.state.marks.length > 0);
  assert.ok(session.state.marks.every((m) => m.context === "all"));
  assert.equal(await fileReviewedAt(session, undefined, "stable.ts", "shown"), true);
  assert.equal(await fileReviewedAt(session, undefined, "churn.ts", "shown"), false);
  assert.equal((await summary(session, "shown")).reviewed, 1);

  // Persisted as marks in All changes.
  const persisted = load(session.repo, session.pr.number, "github.com");
  assert.ok(persisted.marks.length > 0);
  assert.ok(persisted.marks.every((m) => m.path === "stable.ts" && m.context === "all"));
});

// The upgrade case of design 2026-12-09 §7: records an earlier purr wrote
// finished hidden.ts under `-w`'s hidden set, which put `b` at old 2 and
// new 4. They are hidden-only, so they are dropped where records load; the
// file reads reviewed in neither mode, and GitHub's Viewed checks it in the
// current mode.
void test("importViewedStates checks, in the current mode, a file legacy hidden-only records had finished", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  t.after(async () => {
    await setWhitespaceMode("shown");
  });

  const root = tmpDir(t, "purr-review-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  // `e`'s re-indent is hidden but shown, so the two modes differ on this file.
  writeFileSync(join(root, "hidden.ts"), "x\nb\n  c\n  d\nm\n  e\n");
  writeFileSync(join(root, "plain.ts"), "export const plain = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "hidden.ts"), "x\nc\nd\nb\nm\n    e\n");
  writeFileSync(join(root, "plain.ts"), "export const plain = 2;\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();

  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const legacy = {
    oldBlob: shell(root, `git rev-parse ${base}:hidden.ts`).trim(),
    newBlob: shell(root, `git rev-parse ${head}:hidden.ts`).trim(),
    markedAt: head,
    identityAt: head,
    path: "hidden.ts",
    context: "head",
    hiddenOnly: true as const,
  };
  save(
    session.repo,
    session.pr.number,
    {
      ...session.state,
      marks: [
        { ...legacy, id: "legacy-left", oldRange: [2, 2], newRange: null },
        { ...legacy, id: "legacy-right", oldRange: null, newRange: [4, 4] },
      ],
    },
    "github.com",
  );

  await setWhitespaceMode("hidden");
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "hidden.ts", viewerViewedState: "VIEWED" },
                { path: "plain.ts", viewerViewedState: "VIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  const reopened = {
    ...fakeSession(root, base, head, { github: gh.github, connectivity: gh.connectivity }),
    ...withLedger(load(session.repo, session.pr.number, "github.com"), {
      repo: session.repo,
      number: session.pr.number,
    }),
  };
  assert.equal(reopened.state.marks.length, 0, "legacy records are dropped where they load");
  assert.equal(await fileReviewedAt(reopened, undefined, "hidden.ts", "hidden"), false);

  await importViewedStates(reopened);

  for (const path of ["hidden.ts", "plain.ts"]) {
    assert.equal(await fileReviewedAt(reopened, undefined, path, "hidden"), true, path);
    assert.ok(
      reopened.state.marks.some((m) => m.path === path),
      path,
    );
  }
  assert.ok(reopened.state.marks.every((m) => m.hiddenOnly === undefined));
  // Checked in the current (hidden) mode: the shown-only re-indent stays open.
  assert.equal(await fileReviewedAt(reopened, undefined, "hidden.ts", "shown"), false);
  assert.equal((await summary(reopened, "hidden")).reviewed, 2);
});

void test("importViewedStates is a background write: it leaves the reviewer's Undo in place", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const { transactionId } = await check(session, "churn.ts", true);
  const depth = stackDepth(reviewKey(session));

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  await importViewedStates(session);
  assert.equal((await summary(session, "shown")).reviewed, 2);
  assert.equal(stackDepth(reviewKey(session)), depth, "the import pushes nothing");

  assert.equal((await undoReviewWrite(session, transactionId, "shown")).undone, true);
  const files = await headView(session, "shown");
  assert.equal(files.find((f) => f.path === "churn.ts")?.reviewed, false, "the check is undone");
  assert.equal(files.find((f) => f.path === "stable.ts")?.reviewed, true, "the import stays");
});

void test("importViewedStates does not unmark already checked files when remote is UNVIEWED", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  // Check stable.ts locally in purr first
  await check(session, "stable.ts", true);
  assert.equal((await summary(session, "shown")).reviewed, 1);

  // GitHub reports stable.ts as UNVIEWED
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);

  const files = await headView(session, "shown");
  const stable = files.find((file) => file.path === "stable.ts");
  assert.equal(
    stable?.reviewed,
    true,
    "locally checked file must not be unmarked by UNVIEWED remote state",
  );
  assert.equal((await summary(session, "shown")).reviewed, 1);
});

void test("importViewedStates preserves lastInteractionAt and does not bump recents order", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  const oldStamp = "2026-08-01T00:00:00.000Z";
  session.state.lastInteractionAt = oldStamp;
  save(session.repo, session.pr.number, session.state, "github.com");

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);

  const persisted = load(session.repo, session.pr.number, "github.com");
  assert.equal(
    persisted.lastInteractionAt,
    oldStamp,
    "importViewedStates must not bump lastInteractionAt",
  );
});

void test("importViewedStates is a no-op when offline", async (t) => {
  isolateState(t);
  connectivity.resetForTests();
  connectivity.reportGitHubFailure(
    new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"),
  );
  t.after(() => connectivity.resetForTests());

  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head);

  await importViewedStates(session);

  assert.equal((await summary(session, "shown")).reviewed, 0, "no changes when offline");
});

void test("importViewedStates gracefully handles empty or failing GitHub responses without throwing", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  gh.respondWhen("viewerViewedState", "!error:API error");
  await importViewedStates(session);
  assert.equal((await summary(session, "shown")).reviewed, 0);
});

void test("importViewedStates does not resurrect a file with a pending unmark intent", async (t) => {
  isolateState(t);
  resetViewedSync();
  t.after(resetViewedSync);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  // Buffer a pending unmark for stable.ts via viewedSync
  const sessionKey = `${session.repo}#${session.pr.number}`.toLowerCase();
  void queueViewedChanges(
    sessionKey,
    viewedTarget(session.pr.id),
    [{ path: "stable.ts", reviewed: false }],
    {
      admit: () => () => {},
      sessionHeadOid: head,
      fetchHeadOid: async () => head,
      push: async () => {},
      debounceMs: 5000,
    },
  );

  // GitHub still returns VIEWED because the unmark hasn't settled yet
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);

  const files = await headView(session, "shown");
  const stable = files.find((file) => file.path === "stable.ts");
  assert.equal(
    stable?.reviewed,
    false,
    "file with a pending unmark push must not be resurrected by stale remote VIEWED state",
  );
  assert.equal((await summary(session, "shown")).reviewed, 0);
});

/** GitHub's Viewed states for the fixture: stable.ts VIEWED. */
const stableViewed = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        files: {
          nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  },
});

/**
 * Runs `importViewedStates(session)` with its GitHub fetch held open, and
 * calls `during` while it is pending — the window in which the session still
 * serving the PR keeps saving gestures.
 */
const importWhile = async (
  gh: FakeGitHub,
  session: GitHubSession,
  during: () => Promise<void>,
): Promise<void> => {
  const gate = gh.respondWhenGated("viewerViewedState", stableViewed);
  const importing = importViewedStates(session);
  await gate.reached();
  await during();
  gate.release();
  await importing;
};

void test("importViewedStates keeps a gesture the serving session makes during the fetch", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  // Both sessions of the PR hold its one state, as `stateFor` gives it.
  const state = freshState();
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const serving = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  const building = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  await importWhile(gh, building, async () => {
    await check(serving, "churn.ts", true);
    addNote(serving.state, {
      blobSha: "blob123",
      line: 10,
      side: "RIGHT",
      name: "Important note",
      note: "Please review carefully",
    });
  });
  for (const session of [serving, building]) {
    assert.equal(await fileReviewedAt(session, undefined, "churn.ts", "shown"), true);
    assert.equal(await fileReviewedAt(session, undefined, "stable.ts", "shown"), true);
    assert.equal(session.state.notes.length, 1);
  }
  const persisted = load(serving.repo, serving.pr.number, "github.com");
  assert.ok(persisted.marks.some((m) => m.path === "churn.ts"));
  assert.ok(persisted.marks.some((m) => m.path === "stable.ts"));
  assert.equal(persisted.notes.length, 1);
});

void test("importViewedStates does not re-check a file the serving session unchecked during the fetch", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const state = freshState();
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const serving = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  const building = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  await check(serving, "stable.ts", true);
  await importWhile(gh, building, async () => {
    await check(serving, "stable.ts", false);
  });
  assert.equal(await fileReviewedAt(serving, undefined, "stable.ts", "shown"), false);
});

void test("importViewedStates still checks a Viewed file nobody touched during the fetch", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const state = freshState();
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const serving = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  const building = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  await importWhile(gh, building, async () => {
    await check(serving, "churn.ts", true);
  });
  assert.equal(
    await fileReviewedAt(serving, undefined, "stable.ts", "shown"),
    true,
    "a gesture elsewhere does not block the import",
  );
  assert.equal(await fileReviewedAt(serving, undefined, "churn.ts", "shown"), true);
});

void test("importViewedStates waiting behind an uncheck does not re-check the file", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const state = freshState();
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const building = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  // One reviewed line: the file isn't reviewed yet, so GitHub's Viewed would
  // check it.
  await applyReviewWrite(building, {
    scope: "head",
    expectedHead: head,
    changes: [{ path: "stable.ts", side: "RIGHT", start: 1, end: 1, on: true }],
    mode: "shown",
  });
  // A session that hasn't read the diff yet: its uncheck takes the PR's write
  // turn and holds it on that read.
  const serving = {
    ...fakeSession(root, base, head, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  serving.ledger.replace(serving);
  const held = installGitBarrier(t, "*diff*");
  const unchecking = check(serving, "stable.ts", false);
  await held.captured();
  // The import decides while the uncheck holds the turn, then queues behind it.
  gh.respondWhen("viewerViewedState", stableViewed);
  const importing = importViewedStates(building);
  // The import has reached the write queue, behind the uncheck.
  while (queuedReviewWrites(serving) < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  held.release();
  assert.equal((await unchecking).reviewed, false);
  await importing;
  assert.equal(await fileReviewedAt(serving, undefined, "stable.ts", "shown"), false);
});

void test("importViewedStates keeps an acknowledgement committed to disk during the fetch", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, first, head: second } = buildFixture(t);
  // A mode-only commit: churn.ts is line-less in that commit's view, so a
  // check there writes an ack.
  shell(root, "chmod +x churn.ts && git add -A");
  shell(root, "git -c user.email=t@t -c user.name=t commit -qm 'mode'");
  const head = shell(root, "git rev-parse HEAD").trim();
  const commits = [{ oid: first }, { oid: second }, { oid: head }];
  const state = freshState();
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const session = {
    ...fakeSessionWithCommits(root, base, head, commits, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  const serving = {
    ...fakeSessionWithCommits(root, base, head, commits, deps),
    ...withLedger(state, { repo: "o/r", number: 1 }),
  };
  await importWhile(gh, session, async () => {
    await check(serving, "churn.ts", true, head);
  });

  const persisted = load(session.repo, session.pr.number, "github.com");
  assert.equal(persisted.acks.length, 1, "the concurrent ack must survive the import's save");
  assert.equal(
    await fileReviewedAt(session, { kind: "commit", oid: head }, "churn.ts", "shown"),
    true,
  );
  assert.equal(await fileReviewedAt(session, undefined, "stable.ts", "shown"), true);
});

void test("importViewedStates exits early and touches nothing if remote has no VIEWED files", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "stable.ts", viewerViewedState: "UNVIEWED" },
                { path: "churn.ts", viewerViewedState: "UNVIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);
  assert.equal((await summary(session, "shown")).reviewed, 0);
  const persisted = load(session.repo, session.pr.number, "github.com");
  assert.deepEqual(persisted.marks, []);
  assert.deepEqual(persisted.acks, []);
});

void test("importViewedStates in hidden mode imports an ordinary file and adds no mark/ack for a whitespace-only file", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  t.after(async () => {
    await setWhitespaceMode("shown");
  });

  const root = tmpDir(t, "purr-review-ws-import-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "ws.ts"), "a\n  b\n");
  writeFileSync(join(root, "ord.ts"), "x\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "ws.ts"), "a\n    b\n");
  writeFileSync(join(root, "ord.ts"), "x\ny\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();

  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  await setWhitespaceMode("hidden");

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "ws.ts", viewerViewedState: "VIEWED" },
                { path: "ord.ts", viewerViewedState: "VIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  await importViewedStates(session);

  assert.equal(await fileReviewedAt(session, undefined, "ord.ts", "hidden"), true);
  assert.equal(session.state.marks.filter((m) => m.path === "ws.ts").length, 0);
  assert.equal(
    session.state.acks.filter((a) => a.change.newPath === "ws.ts" || a.change.oldPath === "ws.ts")
      .length,
    0,
  );
});

void test("importViewedStates does not load hidden scope diff when every VIEWED file is reviewed in shown", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: head,
    mode: "shown",
    changes: [],
    files: [{ path: "stable.ts", reviewed: true }],
  });

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "stable.ts", viewerViewedState: "VIEWED" },
                { path: "churn.ts", viewerViewedState: "UNVIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  const revs = { base, head };
  assert.equal(marks.cachedScopeDiff(session, revs, "hidden"), null);

  await importViewedStates(session);

  assert.equal(marks.cachedScopeDiff(session, revs, "hidden"), null);
});

void test("syncViewed pushes local unreviewed state to GitHub even when remote is VIEWED", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  // File is unreviewed locally in session
  assert.equal((await summary(session, "shown")).reviewed, 0);

  // GitHub currently has it as VIEWED
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  const result = await syncViewed(session);
  assert.equal(result.pushed, 1);

  const mutationReq = gh.requests().find(
    (r) =>
      r.endpoint === "graphql" &&
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (r.body as { query: string }).query.includes("unmarkFileAsViewed"),
  );
  assert.ok(mutationReq, "syncViewed must push unmark to GitHub when local file is unreviewed");
});

void test("a diff git fails to give changes no Viewed flag and imports none", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const deps = { github: gh.github, connectivity: gh.connectivity };
  const reviewed = fakeSession(root, base, head, deps);
  await applyReviewWrite(reviewed, {
    scope: "head",
    expectedHead: head,
    mode: "shown",
    changes: [],
    files: [{ path: "stable.ts", reviewed: true }],
  });
  const nodes = ["stable.ts", "churn.ts"].map((path) => ({ path, viewerViewedState: "VIEWED" }));
  const files = { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
  const answerViewed = () =>
    gh.respondWhen(
      "viewerViewedState",
      JSON.stringify({ data: { repository: { pullRequest: { files } } } }),
    );
  answerViewed();
  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );
  const unmarks = () =>
    gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("unmarkFileAsViewed")).length;

  // A new session over the same records, as after a restart, whose diff can't be read.
  const session = fakeSession(root, base, head, deps);
  session.state.marks = reviewed.state.marks;
  const records = session.state.marks;
  const gits = flakyGit(t, "diff", undefined, { glob: "*--unified=1*" });
  gits.fail();
  await assert.rejects(syncViewed(session), /could not read the diff/);
  await importViewedStates(session);
  assert.equal(unmarks(), 0);
  assert.equal(session.state.marks, records);

  gits.heal();
  answerViewed();
  assert.equal((await syncViewed(session)).pushed, 1);
  assert.equal(unmarks(), 1);
});

void test("syncViewed where the address now names another PR reads nothing as its flags and pushes nothing", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  // The number was reused: the address answers for another PR, whose file is Viewed.
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: `${session.pr.id}_replacement`,
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  await assert.rejects(syncViewed(session), ChangeReplacedError);
  const mutations = gh.requests().filter(
    (r) =>
      r.endpoint === "graphql" &&
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      /FileAsViewed/.test((r.body as { query?: string } | undefined)?.query ?? ""),
  );
  assert.deepEqual(mutations, [], "no Viewed flag is pushed against the bound PR");
});

void test("syncViewed where the address names another PR from its second page reads nothing and pushes nothing", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  const page = (id: string, viewed: string, next: string | null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id,
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: viewed }],
              pageInfo: { hasNextPage: next !== null, endCursor: next },
            },
          },
        },
      },
    });
  // The first page answers for the PR under review; the number is reused before the second.
  gh.respondWhen("viewerViewedState", page(session.pr.id, "VIEWED", "c1"));
  gh.respondWhen("viewerViewedState", page(`${session.pr.id}_replacement`, "UNVIEWED", null));
  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );
  gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );

  await assert.rejects(syncViewed(session), ChangeReplacedError);
  const mutations = gh.requests().filter(
    (r) =>
      r.endpoint === "graphql" &&
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      /FileAsViewed/.test((r.body as { query?: string } | undefined)?.query ?? ""),
  );
  assert.deepEqual(mutations, [], "no Viewed flag is pushed against the bound PR");
});

void test("syncViewed: account switch between remote read and writes sends no writes as B", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  const gate = gh.respondWhenGated(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "stable.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  const p = syncViewed(session);
  await gate.reached();
  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  await gh.account.lease();
  gate.release();
  await p;

  const mutationReqs = gh.requests().filter(
    (r) =>
      r.endpoint === "graphql" &&
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (r.body as { query: string }).query.includes("unmarkFileAsViewed"),
  );
  assert.equal(mutationReqs.length, 0, "must not push Viewed write under account B");
});

void test("an explicit syncViewed (purr sync) refuses at once while the identity is unconfirmed", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false })],
    }),
  });
  await gh.account.ready;
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("syncViewed waited for confirmation")), 2000);
  });
  t.after(() => clearTimeout(timer));
  await assert.rejects(Promise.race([syncViewed(session), hung]), (err: unknown) => {
    assert.ok(err instanceof AccountUnconfirmedError, String(err));
    assert.match(err.message, /Settings/);
    return true;
  });
  assert.equal(
    gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("viewerViewedState")).length,
    0,
  );
});

void test("syncViewed reports skipped when no writable lease ran", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  await gh.account.ready;
  await gh.account.signOut();
  const { root, base, head } = buildFixture(t);
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.deepEqual(await syncViewed(session), { pushed: 0, total: 0, skipped: true });
});

void test("syncViewed in hidden mode ignores nothingToReview files: a whitespace-only file VIEWED on GitHub is left alone", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);

  const root = tmpDir(t, "purr-review-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "ws.ts"), "a\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "ws.ts"), " a\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();

  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });
  await setWhitespaceMode("hidden", join(root, "state"));

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "ws.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  const result = await syncViewed(session);
  assert.equal(result.pushed, 0, "must skip nothingToReview files");
  assert.equal(result.total, 0, "must exclude them from total");

  const unmarkCall = gh
    .requests()
    .find(
      (r) =>
        typeof r.body === "object" &&
        r.body !== null &&
        JSON.stringify(r.body).includes("unmarkFileAsViewed"),
    );
  assert.equal(unmarkCall, undefined, "must not push unmark");
});

/* --------------------------------------------------- resolveDiffPaths caching */

void test("buildRenameLookup keeps the first entry when a path collides", () => {
  const rename = { path: "b.ts", oldPath: "a.ts" };
  const added = { path: "a.ts" };
  const lookup = buildRenameLookup([rename, added]);
  // "a.ts" matches the rename (as its oldPath) and the add (as its path);
  // the first-listed entry wins, as the `.find` this replaced did.
  assert.equal(lookup.get("a.ts"), rename);
  assert.equal(lookup.get("b.ts"), rename);
  // Reversed input order flips the winner the same way `.find` would.
  assert.equal(buildRenameLookup([added, rename]).get("a.ts"), added);
});

void test("resolveDiffPaths caches a span's lookup per session", async (t) => {
  const root = tmpDir(t, "purr-resolve-paths-cache-");
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", root, "config", "user.email", "tester@example.com"]);
  writeFileSync(join(root, "other.txt"), "untouched\n");
  execFileSync("git", ["-C", root, "add", "other.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "base"]);
  const baseOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  writeFileSync(join(root, "old.ts"), "one\ntwo\nthree\n");
  execFileSync("git", ["-C", root, "add", "old.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "add old.ts"]);
  const c1Oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  execFileSync("git", ["-C", root, "mv", "old.ts", "new.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "rename"]);
  const headOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const session: GitHubSession = {
    snapshotId: "snapshot-test",
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [
        { oid: c1Oid, messageHeadline: "c1" },
        { oid: headOid, messageHeadline: "c2" },
      ],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: headOid,
    state: { collapsed: [], notes: [], marks: [], acks: [] },
    ledger: testLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };
  const span: [string, string] = [c1Oid, headOid];

  assert.deepEqual(
    await resolveDiffPaths(session, span, "new.ts"),
    ["old.ts", "new.ts"],
    "the rename resolves inside the c1..head span",
  );

  // Make every further git spawn in this repo fail. The answer can only still
  // be right if the first call's lookup was cached — a second spawn would
  // throw, and the documented fallback is the bare path.
  rmSync(join(root, ".git"), { recursive: true, force: true });

  assert.deepEqual(
    await resolveDiffPaths(session, span, "new.ts"),
    ["old.ts", "new.ts"],
    "the cached span lookup answers without spawning git again",
  );
  // A different span was never cached, so it degrades to the fallback rather
  // than borrowing this span's answer.
  assert.deepEqual(await resolveDiffPaths(session, [baseOid, c1Oid], "new.ts"), ["new.ts"]);
});

void test("syncViewed sends path @.env over GraphQL as a string", async (t) => {
  isolateState(t);
  const gh = fakeGitHub(t);
  const { root, base } = buildFixture(t);
  writeFileSync(join(root, "@.env"), "SECRET=true\n");
  shell(root, "git add @.env && git -c user.email=t@t -c user.name=t commit -qm 'add @.env'");
  const head = shell(root, "git rev-parse HEAD").trim();
  const session = fakeSession(root, base, head, {
    github: gh.github,
    connectivity: gh.connectivity,
  });

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "@.env", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  const result = await syncViewed(session);
  assert.equal(result.pushed, 1);

  const mutationReq = gh.requests().find(
    (r) =>
      r.endpoint === "graphql" &&
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (r.body as { query: string }).query.includes("unmarkFileAsViewed"),
  );
  if (!mutationReq) {
    assert.fail("syncViewed must push unmark to GitHub for @.env");
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = mutationReq.body as { variables?: { input?: { path?: unknown } } };
  assert.equal(body.variables?.input?.path, "@.env");
  assert.equal(typeof body.variables?.input?.path, "string");
});

void test("migrateLocalDrafts: account switch during initial pending-review read sends no writes as B and keeps local drafts", async (t) => {
  isolateState(t);
  const stateDir = tmpDir(t, "purr-migrate-switch-");
  const origStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    if (origStateDir === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = origStateDir;
  });

  writeFileSync(
    join(stateDir, "octo__widgets__7.json"),
    JSON.stringify({
      drafts: [{ id: "d1", path: "a", line: 1, side: "RIGHT", body: "A old private draft" }],
      reviewBody: "A body",
    }),
  );

  const gh = fakeGitHub(t);
  await gh.account.ready;
  const state = load("octo/widgets", 7, "github.com");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const session = {
    repo: "octo/widgets",
    pr: { id: "PR", number: 7 },
    source: { provider: "github" },
    head: "h",
    base: "b",
    dir: "/tmp",
    state,
    ledger: testLedger(state, { repo: "octo/widgets", number: 7 }),
    account: gh.account,
    deps: {
      github: gh.github,
      connectivity: gh.connectivity,
      capabilities: PROVIDER_COLUMNS.github,
    },
  } as unknown as GitHubSession;

  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  gh.respondWhen(
    "addPullRequestReview",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "REVIEW_B", body: "A body" } } },
    }),
  );

  const p = migrateLocalDrafts(session);
  await gate.reached();

  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  await gh.account.lease();

  gate.release();
  await p;

  const reviewMutations = gh
    .requests()
    .filter((x) => JSON.stringify(x.body).includes("addPullRequestReview"));
  assert.equal(reviewMutations.length, 0, "must not send legacy drafts as B");
  const remaining = legacyLocalDrafts(state);
  assert.ok(remaining !== null, "legacy drafts must remain locally");
  assert.equal(remaining.drafts.length, 1);
  assert.equal(remaining.drafts[0]?.body, "A old private draft");
  assert.equal(remaining.reviewBody, "A body");
});

const fastImportLine = (
  mark: number,
  ref: string,
  msg: string,
  sec: number,
  from: number[],
  file: string,
): string[] => {
  const who = `scratch <s@s> ${sec} +0000`;
  const content = `${msg}\n`;
  const lines = [
    `commit ${ref}`,
    `mark :${mark}`,
    `author ${who}`,
    `committer ${who}`,
    `data ${Buffer.byteLength(msg)}`,
    msg,
  ];
  if (from.length > 0) lines.push(`from :${from[0]}`);
  for (const m of from.slice(1)) lines.push(`merge :${m}`);
  lines.push(`M 100644 inline ${file}`, `data ${Buffer.byteLength(content)}`, content);
  return lines;
};

/**
 * Reviewer probe shape: 50 base commits up to fork + 300 more on upstream, and
 * 110 linear PR commits + a merged 2-commit sibling branch + a merge of the
 * 300-commit advance + 3 trailing PR commits = 117 PR commits.
 * Setting `main` at `fork` makes `local` (`fork..head`) have 417 commits
 * (!== 117), forcing `prCommitsOf` into its GitHub `listed` fallback.
 */
const buildFallback117Repo = (
  t: TestContext,
  prefix: string,
): {
  cloneDir: string;
  forkOid: string;
  headOid: string;
  order: string[];
} => {
  const root = tmpDir(t, prefix);
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);

  const T = 1700000000;
  const FORK = 50;
  const UPSTREAM = FORK + 300;
  const stream: string[] = [];
  for (let i = 0; i < FORK; i++) {
    stream.push(
      ...fastImportLine(
        i + 1,
        "refs/heads/main",
        `base${i + 1}`,
        T - 200000 + i,
        i === 0 ? [] : [i],
        "base.txt",
      ),
    );
  }
  for (let i = FORK; i < UPSTREAM; i++) {
    stream.push(
      ...fastImportLine(
        i + 1,
        "refs/heads/upstream",
        `up${i + 1}`,
        T - 100000 + i,
        [i],
        "base.txt",
      ),
    );
  }
  // 110 linear PR commits off FORK (marks UPSTREAM + 1 .. UPSTREAM + 110)
  for (let i = 1; i <= 110; i++) {
    stream.push(
      ...fastImportLine(
        UPSTREAM + i,
        "refs/heads/pr",
        `c${i}`,
        T + i,
        [i === 1 ? FORK : UPSTREAM + i - 1],
        "pr.txt",
      ),
    );
  }
  // 2-commit sibling branch off c1 (marks UPSTREAM + 111, UPSTREAM + 112)
  stream.push(
    ...fastImportLine(UPSTREAM + 111, "refs/heads/side", "s1", T + 111, [UPSTREAM + 1], "side.txt"),
    ...fastImportLine(
      UPSTREAM + 112,
      "refs/heads/side",
      "s2",
      T + 112,
      [UPSTREAM + 111],
      "side.txt",
    ),
    // Merge sibling into c110 (mark UPSTREAM + 113)
    ...fastImportLine(
      UPSTREAM + 113,
      "refs/heads/pr",
      "Ms",
      T + 113,
      [UPSTREAM + 110, UPSTREAM + 112],
      "ms.txt",
    ),
    // Merge upstream (300-commit advance) into Ms (mark UPSTREAM + 114)
    ...fastImportLine(
      UPSTREAM + 114,
      "refs/heads/pr",
      "Mb",
      T + 114,
      [UPSTREAM + 113, UPSTREAM],
      "mb.txt",
    ),
    // 3 trailing commits (marks UPSTREAM + 115 .. UPSTREAM + 117)
    ...fastImportLine(UPSTREAM + 115, "refs/heads/pr", "c111", T + 115, [UPSTREAM + 114], "pr.txt"),
    ...fastImportLine(UPSTREAM + 116, "refs/heads/pr", "c112", T + 116, [UPSTREAM + 115], "pr.txt"),
    ...fastImportLine(UPSTREAM + 117, "refs/heads/pr", "c113", T + 117, [UPSTREAM + 116], "pr.txt"),
  );
  execFileSync("git", ["-C", originDir, "fast-import", "--quiet"], {
    input: `${stream.join("\n")}\n`,
  });
  const forkOid = execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/main"], {
    encoding: "utf8",
  }).trim();
  const upstreamTip = execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/upstream"], {
    encoding: "utf8",
  }).trim();
  const headOid = execFileSync("git", ["-C", originDir, "rev-parse", "refs/heads/pr"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", originDir, "update-ref", "refs/pull/1/head", headOid]);
  const order = execFileSync(
    "git",
    ["-C", originDir, "rev-list", "--reverse", `${upstreamTip}..${headOid}`],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  assert.equal(order.length, 117);

  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return { cloneDir, forkOid, headOid, order };
};

const commitsFollowUpPage = (oids: string[], endCursor: string | null): string =>
  JSON.stringify({
    data: {
      node: {
        commits: {
          nodes: oids.map((oid) => ({ commit: { oid } })),
          pageInfo: { hasNextPage: endCursor !== null, endCursor },
        },
      },
    },
  });

void test("commits background paging: serves first 100 commits immediately with commitsLoading:true, then drains 2 follow-up pages and rebuilds with all 117 commits", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-");

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 110), "COMMITS_CUR_2"),
  );
  t.after(() => page2Gate.release());
  gh.respondWhen("COMMITS_CUR_2", commitsFollowUpPage(order.slice(110, 117), null));

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });

  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as SessionPayload;
  assert.equal(initialBody.commitsLoading, true);
  assert.equal(initialBody.commitsTotal, 117);
  assert.equal(initialBody.commits.length, 100);
  assert.deepEqual(
    initialBody.commits.map((c) => c.oid),
    order.slice(0, 100),
  );

  await page2Gate.reached();
  sse.events.length = 0;
  page2Gate.release();
  await waitForEvent(sse.events, "review-published");

  const finalRes = await fetch(`${server.pr}/session`);
  assert.equal(finalRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const finalBody = (await finalRes.json()) as SessionPayload;
  assert.equal(finalBody.commitsLoading, false);
  assert.equal(finalBody.commitsTotal, 117);
  assert.equal(finalBody.commits.length, 117);
  assert.deepEqual(
    finalBody.commits.map((c) => c.oid),
    order,
  );

  // A subsequent rebuild for the same head reuses the drained commit list
  // without falling back to the first 100 commits or re-draining.
  server.answerOpen();
  const rebuilt = await sessionsOf(server.server)!.rebuild(server.ref, {
    bound: boundOf(server.server, server.ref),
  });
  assert.equal(rebuilt.session.commitsPaging, undefined);
  assert.deepEqual(
    rebuilt.session.pr.commits.map((c) => c.oid),
    order,
  );
});

void test("commits background paging: a cursor wins over a commit count that says the first page is all", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-count-");
  const pageGate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => pageGate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    // The count disagrees with the cursor: more commits remain.
    totalCommits: 100,
    commitsEndCursor: "COMMITS_CUR_1",
  });
  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());

  const initialRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as SessionPayload;
  assert.equal(initialBody.commitsLoading, true);

  await pageGate.reached();
  sse.events.length = 0;
  pageGate.release();
  await waitForEvent(sse.events, "review-published");
  const finalRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const finalBody = (await finalRes.json()) as SessionPayload;
  assert.equal(finalBody.commitsLoading, false);
  assert.deepEqual(
    finalBody.commits.map((c) => c.oid),
    order,
  );
});

void test("commits background paging: a refresh over a saved first-page list without a cursor pages again", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-legacy-");
  // One follow-up answer per drain: the open's, then the refresh's.
  gh.respondWhen("COMMITS_CUR_1", commitsFollowUpPage(order.slice(100, 117), null));
  gh.respondWhen("COMMITS_CUR_1", commitsFollowUpPage(order.slice(100, 117), null));
  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });
  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  await waitForEvent(sse.events, "review-published");

  // The shape a session saved before commit paging existed has: GitHub's first
  // page, no cursor, no total.
  const sessions = sessionsOf(server.server)!;
  const saved = sessions.peek(server.ref)!;
  saved.pr = {
    ...saved.pr,
    commits: order.slice(0, 100).map((oid) => ({ oid })),
    commitsCursor: undefined,
    totalCommits: undefined,
  };
  saved.commitsPaging = undefined;

  sse.events.length = 0;
  server.answerOpen();
  const refreshed = await sessions.rebuild(server.ref, {
    bound: boundOf(server.server, server.ref),
  });
  assert.equal(refreshed.session.commitsPaging, "loading");
  // The refresh publishes too; the drain's own rebuild publishes after it.
  while (sessions.peek(server.ref)!.pr.commits.length < order.length) {
    await waitForEvent(sse.events, "review-published");
  }
  assert.deepEqual(
    sessions.peek(server.ref)!.pr.commits.map((c) => c.oid),
    order,
  );
});

void test("commits background paging: an account switch mid-drain ends loading and leaves the drain for the poller to retry", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-switch-");
  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());
  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  await page2Gate.reached();

  await gh.account.replaceUser("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  page2Gate.release();
  await gh.idle();

  const sessions = sessionsOf(server.server)!;
  assert.equal(sessions.peek(server.ref)!.commitsPaging, "failed");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const during = (await (await fetch(`${server.pr}/session`)).json()) as SessionPayload;
  assert.equal(during.commitsLoading, false);
});

void test("commits background paging: an account switch during the open hands the drain to the poller", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(
    t,
    "purr-commits-bg-switch-open-",
  );
  // The open awaits the last-review read: holding it puts the switch inside
  // the build, before the swap.
  const reviewGate = gh.respondWhenGated(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  t.after(() => reviewGate.release());
  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });
  const opened = fetch(`${server.pr}/session`);
  await reviewGate.reached();
  await gh.account.replaceUser("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();
  reviewGate.release();
  await opened;

  const session = sessionsOf(server.server)!.peek(server.ref)!;
  assert.equal(session.commitsPaging, "failed");
});

void test("commits background paging: a replaced session drops the in-flight drain result", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-replace-");

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  await page2Gate.reached();

  // Replace the session with a 2-commit PR response while page2Gate is held.
  gh.respondWhen(
    "query PurrPullRequest(",
    rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      title: "Replaced PR",
      body: "",
      url: "https://github.com/octo/smoke/pull/1",
      author: { login: "author" },
      baseRefName: "main",
      baseTip: forkOid,
      headRefName: "feature",
      headRefOid: order[1]!,
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: order.slice(0, 2).map((oid) => ({ oid })),
      totalCommits: 2,
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:10:00Z",
    }),
  );
  const sessions = sessionsOf(server.server)!;
  const rebuilt = await sessions.rebuild(server.ref, {
    bound: boundOf(server.server, server.ref),
  });
  assert.equal(rebuilt.session.pr.commits.length, 2);

  page2Gate.release();
  await gh.idle();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sessions.peek(server.ref), rebuilt.session);
  assert.deepEqual(
    sessions.peek(server.ref)?.pr.commits.map((c) => c.oid),
    order.slice(0, 2),
  );
});

void test("commits background paging: an account generation change mid-drain drops the stale drain result", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-stale-");

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  await page2Gate.reached();

  // Switch account generation while page2Gate is held.
  await gh.account.replaceUser("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  page2Gate.release();
  await gh.idle();
  await new Promise((r) => setTimeout(r, 30));

  const sessions = sessionsOf(server.server)!;
  assert.equal(
    sessions.peek(server.ref)?.pr.commits.length,
    100,
    "stale generation drain must not install commits",
  );
});

void test("commits background paging: a failed follow-up page logs once, ends commitsLoading, keeps first page, and retries on the next poll", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-fail-");

  const failGate = gh.respondWhenGated("COMMITS_CUR_1", "!error:HTTP 502 Bad Gateway");
  t.after(() => failGate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
  });

  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());

  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  t.after(() => {
    console.error = origError;
  });

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as SessionPayload;
  assert.equal(initialBody.commitsLoading, true);

  await failGate.reached();
  sse.events.length = 0;
  failGate.release();
  await waitForEvent(sse.events, "review-published");

  const commitErrors = errors.filter((e) => e.includes("loading remaining PR commits failed"));
  assert.equal(commitErrors.length, 1, "failed page logs once");

  const afterFailRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const afterFailBody = (await afterFailRes.json()) as SessionPayload;
  assert.equal(afterFailBody.commitsLoading, false);
  assert.equal(afterFailBody.commitsTotal, 117);
  assert.equal(afterFailBody.commits.length, 100);

  // Queue valid follow-up pages and trigger the next poller tick.
  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({ id: "PR_smoke1", number: 1, headRefOid: headOid, state: "OPEN" }),
  );
  gh.respondWhen("COMMITS_CUR_1", commitsFollowUpPage(order.slice(100, 110), "COMMITS_CUR_2"));
  gh.respondWhen("COMMITS_CUR_2", commitsFollowUpPage(order.slice(110, 117), null));

  await pollerOf(server.server)!.pollNow(server.ref);

  const afterPollRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const afterPollBody = (await afterPollRes.json()) as SessionPayload;
  assert.equal(afterPollBody.commitsLoading, false);
  assert.equal(afterPollBody.commitsTotal, 117);
  assert.equal(afterPollBody.commits.length, 117);
  assert.deepEqual(
    afterPollBody.commits.map((c) => c.oid),
    order,
  );
});

void test("commits background paging: a PR with >250 commits ends with GitHub's 250 cap and commitsTotal from totalCount", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-cap-");

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 312,
    commitsEndCursor: "COMMITS_CUR_1",
  });

  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  await page2Gate.reached();
  sse.events.length = 0;
  page2Gate.release();
  await waitForEvent(sse.events, "review-published");

  const finalRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const finalBody = (await finalRes.json()) as SessionPayload;
  assert.equal(finalBody.commitsLoading, false);
  assert.equal(finalBody.commits.length, 117);
  assert.equal(finalBody.commitsTotal, 312);
});

void test("commits background paging: carry-over waits for the commit drain before settling so a rebase onto a commit past the first 100 carries over", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-carry-");

  // Create a pre-rebase commit `oldOid` off `forkOid` in `cloneDir` with the
  // same author, message ("c111"), and `pr.txt` blob ("c111\n") as `order[114]`
  // (commit 115, which sits in the second page past the initial 100).
  const oldStream = [...fastImportLine(1, "refs/heads/old-pr", "c111", 1699999000, [], "pr.txt")];
  // Use `from <forkOid>` so `oldOid` is a 1-commit chain off `forkOid`.
  oldStream.splice(6, 0, `from ${forkOid}`);
  execFileSync("git", ["-C", cloneDir, "fast-import", "--quiet"], {
    input: `${oldStream.join("\n")}\n`,
  });
  const oldOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "refs/heads/old-pr"], {
    encoding: "utf8",
  }).trim();
  const c111Blob = execFileSync("git", ["-C", cloneDir, "rev-parse", `${oldOid}:pr.txt`], {
    encoding: "utf8",
  }).trim();
  const c111Commit = order[114]!;

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
    state: {
      heads: [oldOid],
      marks: [
        {
          id: "m_c111",
          path: "pr.txt",
          oldBlob: "0".repeat(40),
          newBlob: c111Blob,
          oldRange: null,
          newRange: [1, 1],
          context: `pair:${forkOid}..${oldOid}`,
          markedAt: oldOid,
        },
      ],
    },
  });

  const sse = await openEvents(new URL(server.pr).origin);
  t.after(() => sse.close());

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  await page2Gate.reached();

  const sessions = sessionsOf(server.server)!;
  assert.equal(
    sessions.peek(server.ref)?.state.carryOvers?.length ?? 0,
    0,
    "carry-over must not settle while commitsPaging is loading",
  );
  assert.equal(sessions.peek(server.ref)?.state.marks[0]?.markedAt, oldOid);

  sse.events.length = 0;
  page2Gate.release();
  await waitForEvent(sse.events, "review-records-updated");

  const finalRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const finalBody = (await finalRes.json()) as SessionPayload;
  assert.equal(finalBody.commits.length, 117);
  assert.equal(
    sessions.peek(server.ref)?.state.marks[0]?.markedAt,
    c111Commit,
    "mark carries over onto commit 115 (c111) once the full commit list is drained",
  );
  const entry = finalBody.summary.carryOver;
  assert.ok(entry);
  assert.deepEqual(
    [entry.mode, entry.matched, entry.unmatched, entry.keptLines, entry.lostLines],
    ["commits", 1, 0, 1, 0],
  );
});

void test("commits background paging: a session restored from disk while commitsEndCursor is still set restores as failed and heals on the next poll", async (t) => {
  const gh = fakeGitHub(t);
  const { cloneDir, forkOid, headOid, order } = buildFallback117Repo(t, "purr-commits-bg-restore-");

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    commitsFollowUpPage(order.slice(100, 117), null),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: cloneDir,
    baseOid: forkOid,
    headOid,
    commits: order.slice(0, 100).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
    totalCommits: 117,
    commitsEndCursor: "COMMITS_CUR_1",
    sessionCache: true,
  });

  const initialRes = await fetch(`${server.pr}/session`);
  assert.equal(initialRes.status, 200);
  await page2Gate.reached();

  // Drop the in-memory session while the initial drain is still in flight so
  // the next open restores the cached session from disk (whose saved `pr`
  // still has `commitsEndCursor: "COMMITS_CUR_1"` and 100 commits).
  const sessions = sessionsOf(server.server)!;
  sessions.drop(server.ref);
  page2Gate.release();
  await gh.idle();

  const restoredRes = await fetch(`${server.pr}/session`);
  assert.equal(restoredRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const restoredBody = (await restoredRes.json()) as SessionPayload;
  assert.equal(restoredBody.commits.length, 100);
  assert.equal(restoredBody.commitsLoading, false);
  assert.equal(restoredBody.commitsTotal, 117);
  assert.equal(sessions.peek(server.ref)?.commitsPaging, "failed");

  // Queue follow-up page and trigger a poller tick: the restored session
  // retries the commit drain and rebuilds with all 117 commits.
  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({ id: "PR_smoke1", number: 1, headRefOid: headOid, state: "OPEN" }),
  );
  gh.respondWhen("COMMITS_CUR_1", commitsFollowUpPage(order.slice(100, 117), null));

  await pollerOf(server.server)!.pollNow(server.ref);

  const healedRes = await fetch(`${server.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const healedBody = (await healedRes.json()) as SessionPayload;
  assert.equal(healedBody.commitsLoading, false);
  assert.equal(healedBody.commitsTotal, 117);
  assert.equal(healedBody.commits.length, 117);
  assert.deepEqual(
    healedBody.commits.map((c) => c.oid),
    order,
  );
  assert.equal(sessions.peek(server.ref)?.commitsPaging, undefined);
});
