// Request validation for the native-review routes: each body parser rejects
// malformed input with a 400-mapped BadRequest and normalizes valid input.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { eventBlockedReason } from "../src/changeWrites.ts";
import {
  asCommentDeleteBody,
  asCommentEditBody,
  asConversationBody,
  asDescriptionBody,
  asReactionBody,
  asReviewBodyBody,
  asReviewCommentBody,
  asReviewedBody,
  asSubmitBody,
  asThreadBody,
  asThreadReplyBody,
  asUndoBody,
} from "../src/writeBodies.ts";
import { asReviewerRequestBody } from "../src/engine.ts";
import type { ChangeKey } from "../src/providers/dispatch.ts";
import { BadRequest } from "../src/scope.ts";
import { startServer } from "../src/server.ts";
import { requireRepoPath } from "../src/routeReads.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { githubKey } from "./helpers/changeKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

void test("asReviewedBody carries the head the client saw, and rejects a malformed one", () => {
  assert.deepEqual(
    asReviewedBody({
      path: "a.ts",
      commit: "head",
      reviewed: true,
      expectedHead: "abc",
      mode: "shown",
    }),
    { path: "a.ts", commit: "head", reviewed: true, expectedHead: "abc", mode: "shown" },
  );
  assert.throws(() => asReviewedBody({ path: "a.ts", reviewed: false }), /expectedHead/);
  assert.throws(
    () => asReviewedBody({ path: "a.ts", reviewed: false, expectedHead: "" }),
    /expectedHead/,
  );
  assert.throws(
    () => asReviewedBody({ path: "a.ts", reviewed: true, expectedHead: 7 }),
    /expectedHead/,
  );
  assert.throws(() => asReviewedBody({ path: "a.ts", mode: "shown" }), /reviewed/);
  assert.throws(() => asReviewedBody(null), /object body/);
  assert.throws(
    () => asReviewedBody({ path: "a.ts", commit: "head", reviewed: true, expectedHead: "abc" }),
    /mode/,
  );
});

void test("requireRepoPath strips leading slashes and rejects empty, traversal, and NUL bytes", () => {
  // Strips leading slash
  assert.equal(requireRepoPath("/foo/bar.ts"), "foo/bar.ts");
  assert.equal(requireRepoPath("///foo/bar.ts"), "foo/bar.ts");
  assert.equal(requireRepoPath("foo/bar.ts"), "foo/bar.ts");

  // Drops `.` segments: a tree lists its paths without them
  assert.equal(requireRepoPath("./foo/bar.ts"), "foo/bar.ts");
  assert.equal(requireRepoPath("/./foo/./bar.ts"), "foo/bar.ts");
  assert.equal(requireRepoPath(".//foo/bar.ts"), "foo/bar.ts");
  assert.equal(requireRepoPath("./.github/x.yml"), ".github/x.yml");

  // Allows non-traversal names containing dots
  assert.equal(requireRepoPath("foo/..bar/baz.ts"), "foo/..bar/baz.ts");

  // Rejects empty string or slashes only
  assert.throws(() => requireRepoPath(""), BadRequest);
  assert.throws(() => requireRepoPath("/"), BadRequest);
  assert.throws(() => requireRepoPath("///"), BadRequest);
  assert.throws(() => requireRepoPath("."), BadRequest);
  assert.throws(() => requireRepoPath("./"), BadRequest);
  assert.throws(() => requireRepoPath(null), BadRequest);

  // Rejects NUL
  assert.throws(() => requireRepoPath("foo\0bar"), BadRequest);
  assert.throws(() => requireRepoPath("/foo\0bar"), BadRequest);

  // Rejects .. path segments
  assert.throws(() => requireRepoPath("../etc/passwd"), BadRequest);
  assert.throws(() => requireRepoPath("a/../b"), BadRequest);
  assert.throws(() => requireRepoPath("./../b"), BadRequest);
  assert.throws(() => requireRepoPath("/a/b/.."), BadRequest);
  assert.throws(() => requireRepoPath(".."), BadRequest);
});

void test("asReviewedBody rejects paths with NUL bytes or traversal", () => {
  assert.throws(
    () => asReviewedBody({ path: "a/../b", commit: "head", reviewed: true, expectedHead: "abc" }),
    BadRequest,
  );
  assert.throws(
    () =>
      asReviewedBody({
        path: "file.txt\0evil",
        commit: "head",
        reviewed: true,
        expectedHead: "abc",
      }),
    BadRequest,
  );
  assert.throws(
    () => asReviewedBody({ path: "", commit: "head", reviewed: true, expectedHead: "abc" }),
    BadRequest,
  );
});

void test("POST reviewed rejects request body with path traversal or NUL with 400", async (t) => {
  const { pr } = await openOwnPrSession(t);
  const traversalRes = await fetch(`${pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "a/../b",
      commit: "head",
      reviewed: true,
      expectedHead: "abc",
    }),
  });
  assert.equal(traversalRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const traversalBody = (await traversalRes.json()) as { error?: string };
  assert.equal(traversalBody.error, "invalid path: a/../b");

  const nulRes = await fetch(`${pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "file.txt\0evil",
      commit: "head",
      reviewed: true,
      expectedHead: "abc",
    }),
  });
  assert.equal(nulRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const nulBody = (await nulRes.json()) as { error?: string };
  assert.equal(nulBody.error, "invalid path: file.txt\0evil");
});

void test("asUndoBody takes an optional transactionId string", () => {
  assert.deepEqual(asUndoBody({ transactionId: "t", mode: "shown" }), {
    transactionId: "t",
    mode: "shown",
  });
  assert.deepEqual(asUndoBody({ mode: "shown" }), { mode: "shown" });
  assert.throws(() => asUndoBody({ transactionId: 3, mode: "shown" }), /transactionId/);
  assert.throws(() => asUndoBody(null), /object body/);
  assert.throws(() => asUndoBody({}), /mode/);
});

void test("asReviewCommentBody accepts a single-line comment", () => {
  assert.deepEqual(asReviewCommentBody({ path: "src/a.ts", line: 3, side: "RIGHT", body: "hi" }), {
    path: "src/a.ts",
    subjectType: "LINE",
    line: 3,
    side: "RIGHT",
    startSide: undefined,
    body: "hi",
    mode: undefined,
  });
});

void test("asReviewCommentBody accepts a file-level comment (subjectType FILE, no line fields)", () => {
  assert.deepEqual(
    asReviewCommentBody({ path: "src/a.ts", subjectType: "FILE", body: "whole file note" }),
    { path: "src/a.ts", subjectType: "FILE", body: "whole file note", mode: undefined },
  );
});

void test("asReviewCommentBody accepts a file-level SINGLE comment (subjectType FILE crossed with mode single)", () => {
  assert.deepEqual(
    asReviewCommentBody({
      path: "src/a.ts",
      subjectType: "FILE",
      body: "whole file note",
      mode: "single",
    }),
    { path: "src/a.ts", subjectType: "FILE", body: "whole file note", mode: "single" },
  );
});

void test("asReviewCommentBody rejects a file-level comment carrying line/side/startLine/startSide", () => {
  assert.throws(
    () => asReviewCommentBody({ path: "a", subjectType: "FILE", line: 3, body: "x" }),
    /file-level comment may not include/,
  );
  assert.throws(
    () => asReviewCommentBody({ path: "a", subjectType: "FILE", side: "RIGHT", body: "x" }),
    /file-level comment may not include/,
  );
  assert.throws(
    () => asReviewCommentBody({ path: "a", subjectType: "FILE", startLine: 1, body: "x" }),
    /file-level comment may not include/,
  );
  assert.throws(
    () => asReviewCommentBody({ path: "a", subjectType: "FILE", startSide: "RIGHT", body: "x" }),
    /file-level comment may not include/,
  );
});

void test("asReviewCommentBody rejects an unrecognized subjectType", () => {
  assert.throws(
    () => asReviewCommentBody({ path: "a", subjectType: "COMMIT", body: "x" }),
    /subjectType must be FILE/,
  );
});

void test("asReviewCommentBody accepts a multi-line range with startLine < line", () => {
  const parsed = asReviewCommentBody({
    path: "src/a.ts",
    line: 9,
    startLine: 4,
    side: "RIGHT",
    startSide: "RIGHT",
    body: "range",
  });
  assert.equal(parsed.subjectType, "LINE");
  assert.equal(parsed.subjectType === "LINE" && parsed.startLine, 4);
  assert.equal(parsed.subjectType === "LINE" && parsed.line, 9);
});

void test("asReviewCommentBody accepts a cross-side LEFT to RIGHT range with startLine >= line and rejects same-side non-increasing ranges (Review Focus #4)", () => {
  assert.deepEqual(
    asReviewCommentBody({
      path: "docs/deploying.md",
      line: 10,
      side: "RIGHT",
      startLine: 10,
      startSide: "LEFT",
      body: "1-line edited block",
    }),
    {
      path: "docs/deploying.md",
      subjectType: "LINE",
      line: 10,
      side: "RIGHT",
      startLine: 10,
      startSide: "LEFT",
      body: "1-line edited block",
      mode: undefined,
    },
  );
  const decreasing = asReviewCommentBody({
    path: "docs/deploying.md",
    line: 10,
    side: "RIGHT",
    startLine: 12,
    startSide: "LEFT",
    body: "decreasing line numbers across LEFT->RIGHT",
  });
  assert.equal(decreasing.subjectType === "LINE" && decreasing.startSide, "LEFT");
  assert.throws(
    () =>
      asReviewCommentBody({
        path: "docs/deploying.md",
        line: 10,
        side: "RIGHT",
        startLine: 10,
        startSide: "RIGHT",
        body: "same-side equal",
      }),
    /startLine must be less than line/,
  );
});

void test("asReviewCommentBody defaults mode to undefined and accepts single or review", () => {
  assert.equal(
    asReviewCommentBody({ path: "a", line: 3, body: "x" }).mode,
    undefined, // the route itself defaults an absent mode to "review"
  );
  assert.equal(
    asReviewCommentBody({ path: "a", line: 3, body: "x", mode: "single" }).mode,
    "single",
  );
  assert.equal(
    asReviewCommentBody({ path: "a", line: 3, body: "x", mode: "review" }).mode,
    "review",
  );
  assert.throws(
    () => asReviewCommentBody({ path: "a", line: 3, body: "x", mode: "pending" }),
    /mode must be single or review/,
  );
});

void test("asReviewCommentBody rejects a range that does not increase", () => {
  const body = { path: "a", line: 4, startLine: 4, body: "x" };
  assert.throws(() => asReviewCommentBody(body), /startLine must be less than line/);
  assert.throws(
    () => asReviewCommentBody({ ...body, startLine: 9 }),
    /startLine must be less than line/,
  );
});

void test("asReviewCommentBody rejects missing or malformed fields", () => {
  assert.throws(() => asReviewCommentBody(null), /object body/);
  assert.throws(() => asReviewCommentBody({ line: 3, body: "x" }), /path must be a string/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 0, body: "x" }), /positive integer/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 1.5, body: "x" }), /positive integer/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 3 }), /body must be a string/);
  assert.throws(
    () => asReviewCommentBody({ path: "a", line: 3, side: "UP", body: "x" }),
    /LEFT or RIGHT/,
  );
});

void test("asCommentEditBody and asCommentDeleteBody require node-id strings", () => {
  assert.deepEqual(asCommentEditBody({ id: "PRRC_1", body: "b" }), { id: "PRRC_1", body: "b" });
  assert.throws(() => asCommentEditBody({ id: 4, body: "b" }), /id must be a string/);
  assert.throws(() => asCommentEditBody({ id: "PRRC_1" }), /body must be a string/);
  assert.deepEqual(asCommentDeleteBody({ id: "PRRC_1" }), { id: "PRRC_1" });
  assert.throws(() => asCommentDeleteBody({}), /id must be a string/);
});

void test("asThreadReplyBody and asThreadBody require a threadId", () => {
  assert.deepEqual(asThreadReplyBody({ threadId: "T", body: "b" }), { threadId: "T", body: "b" });
  assert.throws(() => asThreadReplyBody({ body: "b" }), /threadId must be a string/);
  assert.deepEqual(asThreadBody({ threadId: "T" }), { threadId: "T" });
  assert.throws(() => asThreadBody({}), /threadId must be a string/);
});

void test("asReviewerRequestBody requires a login string", () => {
  assert.deepEqual(asReviewerRequestBody({ login: "alice" }), { login: "alice" });
  assert.throws(() => asReviewerRequestBody({}), /login must be a string/);
  assert.throws(() => asReviewerRequestBody({ login: 5 }), /login must be a string/);
  assert.throws(() => asReviewerRequestBody(null), /object body/);
});

void test("asReviewerRequestBody rejects a malformed login, same as asLoginBody", () => {
  // Was missing entirely — a syntactically-valid-string-but-not-a-real-login
  // (spaces, punctuation) skipped straight past this validator to `gh`
  // instead of 400ing here, unlike the newer `asLoginBody` beside it.
  assert.throws(
    () => asReviewerRequestBody({ login: "not a login!" }),
    /login must be a valid GitHub username/,
  );
});

void test("asReactionBody accepts only GitHub's eight reactions", () => {
  assert.deepEqual(asReactionBody({ subjectId: "C", content: "ROCKET" }), {
    subjectId: "C",
    content: "ROCKET",
    remove: false,
  });
  assert.equal(asReactionBody({ subjectId: "C", content: "EYES", remove: true }).remove, true);
  assert.throws(() => asReactionBody({ subjectId: "C", content: "SPARKLES" }), /must be one of/);
  assert.throws(() => asReactionBody({ content: "EYES" }), /subjectId must be a string/);
  assert.throws(
    () => asReactionBody({ subjectId: "C", content: "EYES", remove: "yes" }),
    /remove must be a boolean/,
  );
});

void test("asSubmitBody accepts the three review events and nothing else", () => {
  assert.deepEqual(asSubmitBody({ event: "APPROVE" }), { event: "APPROVE", body: undefined });
  assert.deepEqual(asSubmitBody({ event: "REQUEST_CHANGES", body: "no" }), {
    event: "REQUEST_CHANGES",
    body: "no",
  });
  assert.throws(() => asSubmitBody({ event: "MERGE" }), /COMMENT, APPROVE, REQUEST_CHANGES/);
});

void test("asReviewBodyBody and asConversationBody validate their body fields", () => {
  assert.deepEqual(asReviewBodyBody({}), { body: undefined });
  assert.deepEqual(asReviewBodyBody({ body: "text" }), { body: "text" });
  assert.throws(() => asReviewBodyBody({ body: 4 }), /body must be a string/);
  assert.deepEqual(asConversationBody({ body: "hello" }), { body: "hello" });
  assert.throws(() => asConversationBody({}), /body must be a string/);
});

void test("dropStalePendingComments removes pending comments when no pending review exists", async () => {
  const { dropStalePendingComments } = await import("../src/engine.ts");
  const thread = {
    id: "T1",
    path: "a.ts",
    subjectType: "LINE" as const,
    line: 3,
    startLine: null,
    originalLine: 3,
    originalStartLine: null,
    originalCommit: null,
    commit: null,
    diffHunk: "",
    side: "RIGHT" as const,
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    commentsTruncated: false,
    comments: [
      {
        id: "c1",
        databaseId: 1,
        body: "published",
        createdAt: "t",
        pending: false,
        viewerCanUpdate: false,
        viewerCanDelete: false,
        url: null,
        reactions: [],
      },
      {
        id: "c2",
        databaseId: 2,
        body: "stale pending",
        createdAt: "t",
        pending: true,
        viewerCanUpdate: true,
        viewerCanDelete: true,
        url: null,
        reactions: [],
      },
    ],
  };
  const stale = { ...thread, id: "T2", comments: [thread.comments[1]!] };

  // No pending review: the lagging pending comment (and the thread it left
  // empty) disappear; published comments stay.
  const cleaned = dropStalePendingComments({
    pending: null,
    threads: [thread, stale],
    conversation: [],
    timeline: [],
  });
  assert.deepEqual(
    cleaned.threads.map((entry) => [entry.id, entry.comments.map((comment) => comment.id)]),
    [["T1", ["c1"]]],
  );

  // With a pending review the payload passes through untouched.
  const kept = dropStalePendingComments({
    pending: { id: "PRR_1", body: "" },
    threads: [thread, stale],
    conversation: [],
    timeline: [],
  });
  assert.equal(kept.threads.length, 2);
});

void test("reconcilePendingComments only strips within a recent own-discard window", async () => {
  const { reconcilePendingComments, recordPendingDiscard, PENDING_DISCARD_WINDOW_MS } =
    await import("../src/engine.ts");
  const thread = {
    id: "T1",
    path: "a.ts",
    subjectType: "LINE" as const,
    line: 3,
    startLine: null,
    originalLine: 3,
    originalStartLine: null,
    originalCommit: null,
    commit: null,
    diffHunk: "",
    side: "RIGHT" as const,
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    commentsTruncated: false,
    comments: [
      {
        id: "c2",
        databaseId: 2,
        body: "stale pending",
        createdAt: "t",
        pending: true,
        viewerCanUpdate: true,
        viewerCanDelete: true,
        url: null,
        reactions: [],
      },
    ],
  };
  const payload = { pending: null, threads: [thread], conversation: [], timeline: [] };
  const discards = new Map<ChangeKey, number>();

  // No discard evidence at all: a plain GET racing another client's pending
  // review must not strip anything — this is the reported regression.
  const noEvidence = reconcilePendingComments(payload, githubKey("octo/repo#1"), discards, 1_000);
  assert.equal(noEvidence.threads.length, 1);

  // A recorded discard, read immediately after (the DELETE .../review
  // handler's own refetch): strips the lagging pending comment.
  recordPendingDiscard(githubKey("octo/repo#2"), discards, 1_000);
  const immediate = reconcilePendingComments(payload, githubKey("octo/repo#2"), discards, 1_000);
  assert.equal(immediate.threads.length, 0);

  // Non-consuming TTL: a second read still inside the window (e.g. a
  // concurrent GET racing the DELETE handler's own refetch) reuses the same
  // evidence rather than losing it to whichever read happened first — a
  // consume-on-use design would let that race pass lagging pending comments
  // through to the discarder's own refetch.
  const secondRead = reconcilePendingComments(payload, githubKey("octo/repo#2"), discards, 1_000);
  assert.equal(secondRead.threads.length, 0);

  // Outside the window, expired evidence restores normal (non-stripping)
  // behavior.
  recordPendingDiscard(githubKey("octo/repo#3"), discards, 1_000);
  const expired = reconcilePendingComments(
    payload,
    githubKey("octo/repo#3"),
    discards,
    1_000 + PENDING_DISCARD_WINDOW_MS + 1,
  );
  assert.equal(expired.threads.length, 1);

  // And once expired, the entry is pruned — a later read at the SAME PR key
  // (window elapsed) still behaves as "no evidence", not a stale hit.
  const afterExpiry = reconcilePendingComments(payload, githubKey("octo/repo#3"), discards, 1_000);
  assert.equal(afterExpiry.threads.length, 1);
});

void test("isRecentPendingDiscard is a non-consuming TTL: repeated reads inside the window all hit", async () => {
  const { isRecentPendingDiscard, recordPendingDiscard, PENDING_DISCARD_WINDOW_MS } =
    await import("../src/engine.ts");
  const discards = new Map<ChangeKey, number>();
  recordPendingDiscard(githubKey("octo/repo#4"), discards, 1_000);
  assert.equal(isRecentPendingDiscard(githubKey("octo/repo#4"), discards, 1_000), true);
  assert.equal(
    isRecentPendingDiscard(githubKey("octo/repo#4"), discards, 1_000 + PENDING_DISCARD_WINDOW_MS),
    true,
  );
  assert.equal(
    isRecentPendingDiscard(
      githubKey("octo/repo#4"),
      discards,
      1_000 + PENDING_DISCARD_WINDOW_MS + 1,
    ),
    false,
  );
  assert.equal(isRecentPendingDiscard(githubKey("octo/repo#5"), discards), false);
});

void test("eventBlockedReason: blocks self-approval and self-change-request", () => {
  assert.equal(eventBlockedReason("octocat", "octocat", "COMMENT"), null);
  assert.equal(
    eventBlockedReason("octocat", "octocat", "APPROVE"),
    "GitHub does not allow approving your own pull request. Leave a comment review instead.",
  );
  assert.equal(
    eventBlockedReason("octocat", "octocat", "REQUEST_CHANGES"),
    "GitHub does not allow requesting changes on your own pull request. Leave a comment review instead.",
  );
  // Case-insensitive comparison
  assert.equal(
    eventBlockedReason("OctoCat", "octocat", "APPROVE"),
    "GitHub does not allow approving your own pull request. Leave a comment review instead.",
  );
  // Different user
  assert.equal(eventBlockedReason("reviewer-bob", "octocat", "APPROVE"), null);
  assert.equal(eventBlockedReason("reviewer-bob", "octocat", "REQUEST_CHANGES"), null);
  // Offline session / unknown viewer or author
  assert.equal(eventBlockedReason(null, "octocat", "APPROVE"), null);
  assert.equal(eventBlockedReason(undefined, "octocat", "APPROVE"), null);
  assert.equal(eventBlockedReason("octocat", undefined, "APPROVE"), null);
});

void test("eventBlockedReason: never blocks when author is a bot even if logins match", () => {
  assert.equal(eventBlockedReason("dependabot", "dependabot", "APPROVE", true), null);
  assert.equal(eventBlockedReason("dependabot", "dependabot", "REQUEST_CHANGES", true), null);
});

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  execFileSync("git", ["-C", cloneDir, "config", "user.email", "s@s"]);
  execFileSync("git", ["-C", cloneDir, "config", "user.name", "smoke"]);
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  execFileSync("git", ["-C", cloneDir, "add", "."]);
  execFileSync("git", ["-C", cloneDir, "commit", "-qm", "base"]);
  const baseOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  execFileSync("git", ["-C", cloneDir, "commit", "-aqm", "pr change"]);
  const headOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`]);
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`]);
  execFileSync("git", ["-C", cloneDir, "checkout", "-qB", "main", baseOid]);
  return { cloneDir, headOid };
};

/** A live server with octo/smoke#1's session open — authored by the viewer, "smoke". */
const openOwnPrSession = async (
  t: TestContext,
): Promise<{ pr: string; gh: FakeGitHub; cloneDir: string }> => {
  const root = tmpDir(t, "purr-submit-own-pr-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;

  // Respond to session boot: author = "smoke", viewer = "smoke"
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "smoke" },
        repository: { pullRequest: { id: "PR_smoke1", reviews: { nodes: [] } } },
      },
    }),
  );
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login: "smoke" },
        rateLimit: { remaining: 5000, resetAt: "2026-09-01T01:00:00Z" },
      },
    }),
  );
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  const prPayload = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "PR 1",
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
        messageHeadline: "c1",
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
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });
  gh.respondWhen("PurrPullRequest", prPayload);
  gh.respond(prPayload, "{}");

  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200, await sessionRes.text());
  return { pr, gh, cloneDir };
};

void test("POST review/submit rejects self-approval with 400 before creating pending review", async (t) => {
  const { pr, gh } = await openOwnPrSession(t);

  // POST review/submit with APPROVE: should reject with 400
  const submitRes = await fetch(`${pr}/review/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ event: "APPROVE", body: "self approval attempt" }),
  });
  assert.equal(submitRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const submitBody = (await submitRes.json()) as { error?: string };
  assert.match(submitBody.error ?? "", /GitHub does not allow approving your own pull request/);

  // Assert ensurePendingReview / submitPullRequestReview never ran
  const reqs = gh.requests();
  assert.ok(!reqs.some((r) => JSON.stringify(r.body ?? "").includes("submitPullRequestReview")));
  assert.ok(!reqs.some((r) => JSON.stringify(r.body ?? "").includes("addPullRequestReview")));
});

void test("POST review/submit names GitHub's refusal of a review with nothing in it", async (t) => {
  const { pr, gh } = await openOwnPrSession(t);
  gh.respondWhen(
    "states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
        },
      },
    }),
  );
  // GitHub's wording (verified live) talks about requested changes even when
  // the event is COMMENT.
  gh.respondWhen(
    "submitPullRequestReview",
    JSON.stringify({
      data: null,
      errors: [
        {
          message:
            "Could not comment for pull request review. You need to leave a comment indicating the requested changes.",
        },
      ],
    }),
  );

  const submitRes = await fetch(`${pr}/review/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ event: "COMMENT", body: "" }),
  });
  assert.equal(submitRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const submitBody = (await submitRes.json()) as { error?: string; detail?: string };
  assert.equal(submitBody.detail, undefined);
  assert.match(submitBody.error ?? "", /write an overall comment or add an inline comment/i);
});

void test("POST review/submit does not read GitHub's empty-review wording out of the review body", async (t) => {
  const { pr, gh } = await openOwnPrSession(t);
  gh.respondWhen(
    "states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
        },
      },
    }),
  );
  gh.respondWhen("submitPullRequestReview", {
    status: 422,
    body: { message: "Something else broke" },
  });

  // The failed command's message carries its arguments, body included.
  const submitRes = await fetch(`${pr}/review/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ event: "COMMENT", body: "You need to leave a comment here." }),
  });
  assert.notEqual(submitRes.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const submitBody = (await submitRes.json()) as { error?: string; detail?: string };
  assert.doesNotMatch(submitBody.error ?? "", /empty review/);
  assert.match(submitBody.error ?? "", /Something else broke/);
});

void test("asDescriptionBody accepts an empty or non-empty string body", () => {
  assert.deepEqual(asDescriptionBody({ body: "New description" }), { body: "New description" });
  assert.deepEqual(asDescriptionBody({ body: "" }), { body: "" });
});

void test("asDescriptionBody rejects non-object or non-string body", () => {
  assert.throws(() => asDescriptionBody(null), /expected an object body/);
  assert.throws(() => asDescriptionBody({ body: 123 }), /expected string property 'body'/);
  assert.throws(() => asDescriptionBody({}), /expected string property 'body'/);
});

void test("PATCH review/reviews updates a submitted PullRequestReview body via updatePullRequestReview", async (t) => {
  const { pr, gh } = await openOwnPrSession(t);
  gh.respondWhen(
    "updatePullRequestReview",
    JSON.stringify({
      data: { updatePullRequestReview: { pullRequestReview: { id: "PRR_sub" } } },
    }),
  );
  gh.respondWhen(
    "states:[PENDING]",
    JSON.stringify({
      data: { repository: { pullRequest: { id: "PR_smoke1", reviews: { nodes: [] } } } },
    }),
  );
  gh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "comments(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  __typename: "PullRequestReview",
                  id: "PRR_sub",
                  state: "COMMENTED",
                  body: "updated review summary",
                  url: "https://github.com/octo/purr/pull/1#pullrequestreview-1",
                  submittedAt: "2026-01-01T00:00:00Z",
                  viewerCanUpdate: true,
                  author: { login: "octo", __typename: "User", url: "https://github.com/octo" },
                  comments: { totalCount: 0 },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const res = await fetch(`${pr}/review/reviews`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ id: "PRR_sub", body: "updated review summary" }),
  });
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const payload = (await res.json()) as {
    timeline: Array<{ type: string; id: string; body?: string; viewerCanUpdate?: boolean }>;
  };
  assert.equal(payload.timeline[0]?.body, "updated review summary");
  assert.equal(payload.timeline[0]?.viewerCanUpdate, true);
});

void test("a write's own status read, at an address that now names another PR, follows the PR under review by its id", async (t) => {
  const { pr, gh } = await openOwnPrSession(t);
  gh.respondWhen(
    "updatePullRequestReview",
    JSON.stringify({
      data: { updatePullRequestReview: { pullRequestReview: { id: "PRR_sub" } } },
    }),
  );
  // The number was reused: the address answers for another PR.
  gh.respondAlways(
    "PurrPullRequestStatus",
    rawPrResponse({ id: "PR_replacement", number: 1, headRefOid: "f".repeat(40) }),
  );
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  const res = await fetch(`${pr}/review/reviews`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ id: "PRR_sub", body: "edited" }),
  });
  await res.text();
  const located = gh
    .requests()
    .filter((r) => r.endpoint === "graphql" && JSON.stringify(r.body).includes("nameWithOwner"))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side read of the GraphQL variables
    .map((r) => (r.body as { variables?: { id?: unknown } }).variables?.id);
  assert.ok(located.length > 0, "the status read looked the PR up by its id");
  assert.ok(located.every((id) => typeof id === "string" && id !== "PR_replacement"));
});

void test("GET range?since=<oid> resolves a force-pushed thread originalCommit not in PullRequestReview.commit", async (t) => {
  const { pr, gh, cloneDir } = await openOwnPrSession(t);

  // Create a detached commit in the repo representing a pre-rebase version that
  // was force-pushed off the PR and wasn't recorded in `reviews(last:100)`.
  execFileSync("git", ["-C", cloneDir, "checkout", "-q", "--detach", "main"]);
  writeFileSync(join(cloneDir, "file.txt"), "draft before rebase\n");
  execFileSync("git", ["-C", cloneDir, "commit", "-aqm", "pre-rebase commit"]);
  const rewrittenOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", cloneDir, "checkout", "-q", "main"]);

  gh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "PRRT_rewritten",
                  isResolved: false,
                  isOutdated: true,
                  path: "file.txt",
                  line: null,
                  startLine: null,
                  originalLine: 1,
                  diffSide: "RIGHT",
                  startDiffSide: null,
                  viewerCanResolve: true,
                  viewerCanUnresolve: true,
                  comments: {
                    nodes: [
                      {
                        id: "PRRC_rewritten",
                        databaseId: 101,
                        body: "nit before rebase",
                        createdAt: "2026-01-01T00:00:00Z",
                        url: "https://github.com/octo/smoke/pull/1#discussion_r101",
                        state: "COMMENTED",
                        viewerCanUpdate: true,
                        viewerCanDelete: true,
                        author: {
                          login: "smoke",
                          __typename: "User",
                          url: "https://github.com/smoke",
                        },
                        originalCommit: { oid: rewrittenOid },
                        commit: null,
                        diffHunk: "@@ -1 +1 @@\n+draft before rebase",
                        reactionGroups: [],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  gh.respondWhen(
    "states:[PENDING]",
    JSON.stringify({
      data: { repository: { pullRequest: { id: "PR_smoke1", reviews: { nodes: [] } } } },
    }),
  );
  gh.respondWhen(
    "comments(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "timelineItems(first:100",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
  );

  const reviewRes = await fetch(`${pr}/review`);
  assert.equal(reviewRes.status, 200);

  const rangeRes = await fetch(`${pr}/range?since=${rewrittenOid}`);
  assert.equal(rangeRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for server JSON response
  const rangePayload = (await rangeRes.json()) as {
    sinceRevs?: string[];
    files: Array<{ path: string }>;
  };
  assert.ok(rangePayload.sinceRevs?.includes(rewrittenOid));
  assert.deepEqual(
    rangePayload.files.map((f) => f.path),
    ["file.txt"],
  );
});
