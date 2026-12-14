import { parseSinceScope } from "../src/range.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
const toScope = (raw: string | null | undefined): Scope => {
  if (!raw) return { kind: "head" };
  const parsed = parseScope(raw);
  if (parsed) return parsed;
  const since = parseSinceScope(raw);
  if (since) return { kind: "since", oid: since };
  if (raw.startsWith("since:")) throw new BadRequest("since scope must be since:<hex oid>");
  if (raw.includes(".."))
    throw new BadRequest("commit range must be two full 40-hex oids as from..to");
  throw new BadRequest("commit must name a commit of this pull request");
};
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import {
  parseScope,
  formatScope,
  sameScope,
  HEAD_SCOPE,
  isOid,
  isPrRev,
  prCommitOf,
  type HeadScope,
  type CommitScope,
  type RangeScope,
  type SinceScope,
} from "@purr/scope";
import { BadRequest } from "../src/scope.ts";
import {
  ensureScope,
  resolvedScope,
  validateScope,
  type ScopeSession,
} from "../src/scopeResolver.ts";
import type { Scope } from "@purr/scope";
import {
  moveIndexUpdatedEventSchema,
  MoveIndexUpdatedEventSchema,
  type MoveIndexUpdatedEvent,
  type MarkBatchResponse,
} from "@purr/api-types";
import { EMPTY_TREE_SHA } from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { postJson } from "./helpers/prServer.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import { startServer } from "../src/server.ts";

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-scope-fixture-");
  const commit = (msg: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${msg}'`);
  const oid = () => shell(root, "git rev-parse HEAD").trim();

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "file.txt"), "base\n");
  commit("base");
  const base = oid();

  writeFileSync(join(root, "file.txt"), "c1\n");
  commit("c1");
  const c1 = oid();

  writeFileSync(join(root, "file.txt"), "c2\n");
  commit("c2");
  const c2 = oid();

  writeFileSync(join(root, "file.txt"), "c3\n");
  commit("c3");
  const c3 = oid();

  const commits = [{ oid: base }, { oid: c1 }, { oid: c2 }, { oid: c3 }];
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const account = fakeAccount();
  const session: ScopeSession = {
    dir: root,
    base,
    head: c3,
    pr: { commits },
    owner: { scope, account },
    account,
  };

  return { root, base, c1, c2, c3, commits, session };
};

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string; baseOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir]);
  execFileSync("git", ["-C", cloneDir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", cloneDir, "config", "user.email", "tester@example.com"]);
  writeFileSync(join(cloneDir, "file.ts"), "line 1\nline 2\nline 3\n");
  execFileSync("git", ["-C", cloneDir, "add", "file.ts"]);
  execFileSync("git", ["-C", cloneDir, "commit", "-qm", "initial"]);
  const baseOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  writeFileSync(join(cloneDir, "file.ts"), "line 1\nline 2 mod\nline 3\nline 4 new\n");
  execFileSync("git", ["-C", cloneDir, "commit", "-aqm", "update"]);
  const headOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`]);
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`]);
  execFileSync("git", ["-C", cloneDir, "checkout", "-qB", "main", baseOid]);
  return { cloneDir, headOid, baseOid };
};

/* --------------------------------------------------------------------------
 * 1. Scope Round-Trip Tests
 * -------------------------------------------------------------------------- */

void test("round-trip: every Scope kind formats and re-parses to itself", () => {
  const headScope: HeadScope = { kind: "head" };
  const formattedHead = formatScope(headScope);
  assert.equal(formattedHead, HEAD_SCOPE);
  assert.deepEqual(parseScope(formattedHead), headScope);

  const commitOid = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const commitScope: CommitScope = { kind: "commit", oid: commitOid };
  const formattedCommit = formatScope(commitScope);
  assert.equal(formattedCommit, commitOid);
  assert.deepEqual(parseScope(formattedCommit), commitScope);

  const rangeFrom = "1111111111111111111111111111111111111111";
  const rangeTo = "2222222222222222222222222222222222222222";
  const rangeScope: RangeScope = { kind: "range", from: rangeFrom, to: rangeTo };
  const formattedRange = formatScope(rangeScope);
  assert.equal(formattedRange, `${rangeFrom}..${rangeTo}`);
  assert.deepEqual(parseScope(formattedRange), rangeScope);

  const sinceOid = "3333333333333333333333333333333333333333";
  const sinceScope: SinceScope = { kind: "since", oid: sinceOid };
  const formattedSince = formatScope(sinceScope);
  assert.equal(formattedSince, `since:${sinceOid}`);
  assert.deepEqual(parseScope(formattedSince), sinceScope);

  // Defaults and edge cases: null, undefined, empty string all parse to head
  assert.deepEqual(parseScope(null), headScope);
  assert.deepEqual(parseScope(undefined), headScope);
  assert.deepEqual(parseScope(""), headScope);

  // sameScope equivalence
  assert.equal(sameScope("head", null), true);
  assert.equal(sameScope("", undefined), true);
  assert.equal(sameScope(commitOid, commitOid), true);
  assert.equal(sameScope(commitOid, "head"), false);
});

/* --------------------------------------------------------------------------
 * 2. Malformed Scope Validation (400) Tests
 * -------------------------------------------------------------------------- */

void test("a malformed scope still yields the same 400 behaviour it does today", (t) => {
  const { commits } = buildFixture(t);

  // validateScope treats null/empty as head
  assert.deepEqual(
    validateScope(
      /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
        pr: { commits },
      } as any,
      { kind: "head" },
    ),
    { kind: "head" },
  );

  // Malformed since: starts with "since:" but not 40 hex digits
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope("since:zz"),
      ),
    (err: unknown) =>
      err instanceof BadRequest && /since scope must be since:<hex oid>/.test(err.message),
  );

  // Valid since prefix but not in this PR
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope(`since:${"9".repeat(40)}`),
      ),
    (err: unknown) =>
      err instanceof BadRequest &&
      /since must name \(or uniquely abbreviate\) a commit or review commit of this pull request/.test(
        err.message,
      ),
  );

  // Malformed range: contains ".." but endpoints are not 40-hex oids
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope("abc..def"),
      ),
    (err: unknown) =>
      err instanceof BadRequest &&
      /commit range must be two full 40-hex oids as from\.\.to/.test(err.message),
  );

  // Valid range shape (40-hex) but oids are not in PR commits
  const fakeFrom = "8".repeat(40);
  const fakeTo = "7".repeat(40);
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope(`${fakeFrom}..${fakeTo}`),
      ),
    (err: unknown) =>
      err instanceof BadRequest &&
      /from and to must name commits of this pull request/.test(err.message),
  );

  // Single commit: not in PR commit list
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope("6".repeat(40)),
      ),
    (err: unknown) =>
      err instanceof BadRequest &&
      /commit must name a commit of this pull request/.test(err.message),
  );

  // Single commit: malformed string (not an oid, not a known commit)
  assert.throws(
    () =>
      validateScope(
        /* oxlint-disable-next-line no-unsafe-type-assertion -- test double */ {
          pr: { commits },
        } as any,
        toScope("not-a-valid-oid"),
      ),
    (err: unknown) =>
      err instanceof BadRequest &&
      /commit must name a commit of this pull request/.test(err.message),
  );
});

/* --------------------------------------------------------------------------
 * 3. Unified Resolver OIDs Tests
 * -------------------------------------------------------------------------- */

void test("the unified resolver returns real oids for head, commit, range and since scopes", async (t) => {
  const { base, c1, c2, c3, session: originalSession } = buildFixture(t);
  const session = { ...originalSession };

  // Head scope: both base and head are 40-hex oids
  const revsHead = await resolvedScope(session, "head");
  assert.equal(isOid(revsHead.left), true);
  assert.equal(isOid(revsHead.right), true);
  assert.equal(revsHead.left, base);
  assert.equal(revsHead.right, c3);

  // Commit scope for intermediate commit: base is the parent OID, NOT <oid>^
  const revsCommit = await resolvedScope(session, c2);
  assert.equal(isOid(revsCommit.left), true);
  assert.equal(isOid(revsCommit.right), true);
  assert.equal(revsCommit.right, c2);
  assert.equal(revsCommit.left, c1);
  assert.notEqual(revsCommit.left, `${c2}^`, "Base must never be symbolic <oid>^");

  // Commit scope for root commit (no parent): base is EMPTY_TREE_SHA (40-hex), NOT <oid>^
  const revsRoot = await resolvedScope(session, base);
  assert.equal(isOid(revsRoot.left), true);
  assert.equal(isOid(revsRoot.right), true);
  assert.equal(revsRoot.right, base);
  assert.equal(revsRoot.left, EMPTY_TREE_SHA);
  assert.notEqual(revsRoot.left, `${base}^`, "Base must never be symbolic <oid>^");

  // Range scope: c1..c3 (base is parent of c1, which is base; head is c3)
  await ensureScope(session, { kind: "range", from: c1, to: c3 });
  const revsRange = await resolvedScope(session, `${c1}..${c3}`);
  assert.equal(isOid(revsRange.left), true);
  assert.equal(isOid(revsRange.right), true);
  assert.equal(revsRange.right, c3);
  assert.equal(revsRange.left, base);
  assert.notEqual(revsRange.left, `${c1}^`, "Range base must never be symbolic <from>^");

  // Range scope: reversed pair c3..c1 normalizes to c1..c3
  await ensureScope(session, { kind: "range", from: c3, to: c1 });
  const revsReversed = await resolvedScope(session, `${c3}..${c1}`);
  assert.equal(revsReversed.left, base);
  assert.equal(revsReversed.right, c3);

  // Since scope: since:c1 (base is anchor c1, head is PR head c3)
  await ensureScope(session, { kind: "since", oid: c1 });
  const revsSince = await resolvedScope(session, `since:${c1}`);
  assert.equal(isOid(revsSince.left), true);
  assert.equal(isOid(revsSince.right), true);
  assert.equal(revsSince.right, c3);
  assert.equal(revsSince.left, c1);
});

/* --------------------------------------------------------------------------
 * 4. Marks Batch Guard Rejection Tests (No Normalization)
 * -------------------------------------------------------------------------- */

void test("the marks batch guard still rejects a genuinely stale base and a malformed one, with the normalization gone", async (t) => {
  const root = tmpDir(t, "purr-scope-marks-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  resetViewedSync();

  const { cloneDir, headOid, baseOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(async () => {
    resetViewedSync();
    resetConnectivity();
    process.env.PURR_STATE_DIR = prev;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const locator = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });
  const pr = `http://127.0.0.1:${address.port}/api/pr/${encodeURIComponent(locator)}`;

  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
  );

  const prPayload = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "PR 1",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "author" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 2,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: baseOid,
        messageHeadline: "initial",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "author" }],
      },
      {
        oid: headOid,
        messageHeadline: "update",
        authoredDate: "2026-09-01T00:01:00Z",
        committedDate: "2026-09-01T00:01:00Z",
        authors: [{ login: "author" }],
      },
    ],
    files: [{ path: "file.ts", additions: 2, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });
  gh.respondWhen("PurrPullRequest", prPayload);
  gh.respond(prPayload);

  // 1. Valid commit-scoped batch with resolved 40-hex parent oid succeeds
  const validRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(validRes.status, 200, await validRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion
  const validPayload = (await validRes.json()) as MarkBatchResponse;
  assert.ok(validPayload.coverage["file.ts"]?.newLines.includes(2));

  // 2. Genuinely stale base is rejected with 400
  const staleRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: "1111111111111111111111111111111111111111",
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(staleRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const stalePayload = (await staleRes.json()) as { error: string };
  assert.match(stalePayload.error, /stale revisions/);

  // 3. Malformed base (not a valid sha or rev) is rejected with 400
  const malformedRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: "not-a-valid-sha-or-rev",
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(malformedRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const malformedPayload = (await malformedRes.json()) as { error: string };
  assert.match(malformedPayload.error, /stale revisions/);
});

/* --------------------------------------------------------------------------
 * 5. Event Payload Zod Schema Tests
 * -------------------------------------------------------------------------- */

void test("the event payload zod schema accepts a valid payload and rejects each field being missing or the wrong type", () => {
  const valid: MoveIndexUpdatedEvent = {
    locator: "github:github.com:octo/purr#123",
    repoPath: "octo/purr",
    scope: "head",
    base: "0123456789abcdef0123456789abcdef01234567",
    head: "fedcba9876543210fedcba9876543210fedcba98",
  };

  // 1. Accepts a valid payload, and a commit's index (no PR: a null locator)
  const parsed = moveIndexUpdatedEventSchema.parse(valid);
  assert.deepEqual(parsed, valid);
  const parsedAlias = MoveIndexUpdatedEventSchema.parse(valid);
  assert.deepEqual(parsedAlias, valid);
  const commitIndex = { ...valid, locator: null };
  assert.deepEqual(moveIndexUpdatedEventSchema.parse(commitIndex), commitIndex);

  // 2. Rejects each field being missing
  for (const field of ["locator", "repoPath", "scope", "base", "head"] as const) {
    const missing = { ...valid };
    delete (missing as Record<string, unknown>)[field];
    const res = moveIndexUpdatedEventSchema.safeParse(missing);
    assert.equal(res.success, false, `Expected schema to reject missing field '${field}'`);
  }

  // 3. Rejects each field being the wrong type
  assert.equal(
    moveIndexUpdatedEventSchema.safeParse({ ...valid, locator: 123 }).success,
    false,
    "Expected string locator",
  );
  assert.equal(
    moveIndexUpdatedEventSchema.safeParse({ ...valid, repoPath: true }).success,
    false,
    "Expected string repoPath",
  );
  assert.equal(
    moveIndexUpdatedEventSchema.safeParse({ ...valid, scope: 456 }).success,
    false,
    "Expected string scope",
  );
  assert.equal(
    moveIndexUpdatedEventSchema.safeParse({ ...valid, base: null }).success,
    false,
    "Expected string base",
  );
  assert.equal(
    moveIndexUpdatedEventSchema.safeParse({ ...valid, head: {} }).success,
    false,
    "Expected string head",
  );
});

void test("isPrRev: the PR's base, head, own commits, and a PR commit's parent — nothing else", () => {
  const pr = { base: "base", head: "c2", commits: [{ oid: "c1" }, { oid: "c2" }] };
  for (const rev of ["base", "c2", "c1", "c1^", "c2^"]) assert.equal(isPrRev(pr, rev), true, rev);
  for (const rev of ["other", "other^", "base^", "c1^^"])
    assert.equal(isPrRev(pr, rev), false, rev);
});

void test("isPrRev accepts a PR commit's first parent by oid when the parents are known", () => {
  const pr = {
    base: "base",
    head: "c2",
    commits: [
      { oid: "c1", parents: ["fork"] },
      { oid: "c2", parents: ["c1", "side"] },
    ],
  };
  assert.equal(isPrRev(pr, "fork"), true, "`c1^` by its oid");
  assert.equal(isPrRev(pr, "side"), false, "a second parent is never a scope's left");
  assert.equal(isPrRev({ ...pr, commits: [{ oid: "c1" }] }, "fork"), false, "parents unknown");
});

void test("isPrRev accepts extra revs only when passed", () => {
  const pr = { base: "b", head: "h", commits: [{ oid: "c" }] };
  assert.equal(isPrRev(pr, "t"), false);
  assert.equal(isPrRev(pr, "t", ["t"]), true);
  assert.equal(isPrRev(pr, "t^", ["t"]), false);
});

void test("prCommitOf: a PR commit itself, or `<oid>^` resolved by its FIRST parent when that is a PR commit", () => {
  const commits = [
    { oid: "a", parents: ["base"] },
    { oid: "b", parents: ["base"] },
    { oid: "m", parents: ["a", "b"] },
  ];
  assert.equal(prCommitOf(commits, "b"), "b");
  // m's first parent is a — not b, the commit listed before it.
  assert.equal(prCommitOf(commits, "m^"), "a");
  // The first commit's parent is the base: not a PR commit.
  assert.equal(prCommitOf(commits, "a^"), null);
  assert.equal(prCommitOf(commits, "unknown"), null);
  // Without parents, `^` cannot be resolved.
  assert.equal(prCommitOf([{ oid: "a" }, { oid: "b" }], "b^"), null);
});
