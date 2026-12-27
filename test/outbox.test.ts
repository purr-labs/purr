// The offline comment outbox: persistence in the state dir, merging into the
// review payload as local comments, in-order replay through the normal gh
// mutations, partial-failure semantics, and local edits/deletes.

import { stateDir } from "../src/hostStorage.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { serverSources } from "./helpers/serverSources.ts";
import { tmpDir } from "./helpers/tmp.ts";

import {
  addEntry,
  fromLocalId,
  isLocalId,
  isReplaying,
  listOutboxes,
  loadOutbox,
  mergeOutbox,
  outboxCount,
  replayAllOutboxes,
  replayOutbox,
  resetReplayForTests,
  toLocalId,
  updateEntryBody,
  adoptEntries,
  outboxOf,
  OutboxBodyChangedError,
  OutboxUnreadableError,
  removeEntries,
  requeueEntries,
  settleAbandonedSending,
  type Outbox,
  type ReplayDeps,
} from "../src/outbox.ts";
import { onlySignedIn } from "./helpers/accountFakes.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { PrTarget } from "../src/github.ts";
import type { Principal } from "../src/account/account.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { OutboxSyncResult, ReviewPayload, ReviewThreadPayload } from "@purr/api-types";

const TEST_OWNER: Principal = { host: "github.com", userId: "U_octo", login: "octo" };

const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-outbox-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
    resetReplayForTests();
    resetConnectivity();
  });
  return dir;
};

const REPO = "octo/repo";
const PR = 7;
const PR_ID = "PR_node1";

const queueComment = (body = "a comment"): ReturnType<typeof addEntry> =>
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "LINE", line: 5, side: "RIGHT", body },
    },
    TEST_OWNER,
    stateDir(),
  );

const queueFileComment = (body = "a file comment"): ReturnType<typeof addEntry> =>
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "FILE", body },
    },
    TEST_OWNER,
    stateDir(),
  );

const EMPTY: ReviewPayload = { pending: null, threads: [], conversation: [], timeline: [] };

/** A minimal real thread for reply-merging, GitHub-shaped. */
const realThread = (id: string): ReviewThreadPayload => ({
  id,
  path: "src/a.ts",
  subjectType: "LINE",
  line: 3,
  startLine: null,
  originalLine: 3,
  originalStartLine: null,
  originalCommit: null,
  commit: null,
  diffHunk: "",
  side: "RIGHT",
  startSide: null,
  isResolved: false,
  isOutdated: false,
  viewerCanResolve: true,
  viewerCanUnresolve: true,
  commentsTruncated: false,
  comments: [
    {
      id: `${id}-c1`,
      databaseId: 1,
      author: "someone",
      body: "root",
      createdAt: "2026-01-01T00:00:00Z",
      pending: false,
      viewerCanUpdate: false,
      viewerCanDelete: false,
      url: null,
      reactions: [],
    },
  ],
});

/* ------------------------------------------------------------ persistence */

void test("addEntry persists to the state dir and survives a reload", (t) => {
  const dir = useTempStateDir(t);
  const entry = queueComment("survives restarts");
  assert.ok(entry.id);
  assert.ok(entry.createdAt);
  // One outbox file, lowercased repo key, .outbox.json suffix.
  assert.deepEqual(readdirSync(dir), ["octo__repo__7.outbox.json"]);

  // A fresh load (what a restarted server does) sees the same entry.
  const loaded = loadOutbox(REPO, PR, stateDir());
  assert.ok(loaded);
  assert.equal(loaded.entries[0]!.changeId, PR_ID);
  assert.equal(loaded.entries.length, 1);
  assert.equal(loaded.entries[0]!.id, entry.id);
  assert.equal(outboxCount(dir, onlySignedIn(TEST_OWNER)), 1);
  assert.equal(listOutboxes(stateDir()).length, 1);
});

void test("listOutboxes survives repo names containing '__' (contents, not filename, carry identity)", (t) => {
  useTempStateDir(t);
  // GitHub allows "__" in repo names; a filename reverse-parse by "__" would
  // reconstruct "some/dunder" and orphan this outbox forever.
  const repo = "some/dunder__repo";
  addEntry(repo, 12, "PR_dunder", { kind: "conversation", body: "queued" }, TEST_OWNER, stateDir());
  const listed = listOutboxes(stateDir());
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.repo, repo);
  assert.equal(listed[0]!.number, 12);
  assert.equal(listed[0]!.entries[0]!.changeId, "PR_dunder");
  // The identity round-trips into the direct loader and removal too.
  const loaded = loadOutbox(repo, 12, stateDir());
  assert.ok(loaded);
  assert.equal(
    removeEntries({ repo, number: 12, changeId: "PR_dunder" }, [loaded.entries[0]!.id], stateDir()),
    1,
  );
  assert.equal(listOutboxes(stateDir()).length, 0);
});

void test("removeEntries deletes the file once the outbox empties", (t) => {
  const dir = useTempStateDir(t);
  const entry = queueComment();
  assert.equal(
    removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [entry.id], stateDir()),
    1,
  );
  assert.equal(
    removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [entry.id], stateDir()),
    0,
  );
  assert.equal(existsSync(join(dir, "octo__repo__7.outbox.json")), false);
  assert.equal(outboxCount(dir, onlySignedIn(TEST_OWNER)), 0);
});

void test("updateEntryBody edits a queued entry in place and clears its syncError", (t) => {
  useTempStateDir(t);
  const comment = queueComment("first draft");
  const reply = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "reply", threadId: "T1", body: "re" },
    TEST_OWNER,
    stateDir(),
  );

  assert.equal(
    updateEntryBody({ repo: REPO, number: PR, changeId: PR_ID }, comment.id, "edited", stateDir()),
    true,
  );
  assert.equal(
    updateEntryBody(
      { repo: REPO, number: PR, changeId: PR_ID },
      reply.id,
      "re, edited",
      stateDir(),
    ),
    true,
  );
  assert.equal(
    updateEntryBody({ repo: REPO, number: PR, changeId: PR_ID }, "nope", "x", stateDir()),
    false,
  );

  const loaded = loadOutbox(REPO, PR, stateDir())!;
  const storedComment = loaded.entries.find((entry) => entry.id === comment.id)!;
  assert.equal(storedComment.kind === "comment" && storedComment.comment.body, "edited");
  const storedReply = loaded.entries.find((entry) => entry.id === reply.id)!;
  assert.equal(storedReply.kind === "reply" && storedReply.body, "re, edited");
});

void test("local ids round-trip through the prefix helpers", () => {
  assert.equal(isLocalId("local:abc"), true);
  assert.equal(isLocalId("PRRC_abc"), false);
  assert.equal(fromLocalId(toLocalId("abc")), "abc");
});

/* ---------------------------------------------------------------- merging */

void test("mergeOutbox renders queued comments as local pending threads", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "LINE",
        line: 9,
        side: "RIGHT",
        startLine: 4,
        startSide: "RIGHT",
        body: "range note",
      },
    },
    TEST_OWNER,
    stateDir(),
  );
  const merged = mergeOutbox(
    EMPTY,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );
  assert.equal(merged.threads.length, 1);
  const thread = merged.threads[0]!;
  assert.equal(isLocalId(thread.id), true);
  assert.equal(thread.path, "src/a.ts");
  assert.equal(thread.line, 9);
  assert.equal(thread.startLine, 4);
  assert.equal(thread.viewerCanResolve, false);
  const comment = thread.comments[0]!;
  assert.equal(comment.local, true);
  assert.equal(comment.pending, true); // counts in the ReviewBar pending list
  assert.equal(comment.body, "range note");
  assert.equal(comment.viewerCanUpdate, true);
  assert.equal(comment.viewerCanDelete, true);
  // The input payload is untouched.
  assert.equal(EMPTY.threads.length, 0);
});

void test("mergeOutbox renders a queued single comment as NOT pending — it never joins a review", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "LINE",
        line: 9,
        side: "RIGHT",
        body: "single note",
        mode: "single",
        commitId: "headsha1",
      },
    },
    TEST_OWNER,
    stateDir(),
  );
  const merged = mergeOutbox(
    EMPTY,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );
  const comment = merged.threads[0]!.comments[0]!;
  assert.equal(comment.local, true);
  assert.equal(comment.pending, false);
  assert.equal(comment.body, "single note");
});

void test("mergeOutbox renders a queued FILE comment as a local file-level thread", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "FILE", body: "whole-file note" },
    },
    TEST_OWNER,
    stateDir(),
  );
  const merged = mergeOutbox(
    EMPTY,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );
  assert.equal(merged.threads.length, 1);
  const thread = merged.threads[0]!;
  assert.equal(thread.subjectType, "FILE");
  assert.equal(thread.path, "src/a.ts");
  // A file-level thread carries no anchor — same `line: null` an outdated
  // LINE thread would show, which is exactly why `subjectType` (not `line`)
  // is what the UI must key off of.
  assert.equal(thread.line, null);
  assert.equal(thread.comments[0]!.body, "whole-file note");
});

void test("mergeOutbox renders a queued FILE+single comment as a local, non-pending file-level thread", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "FILE",
        body: "whole-file single note",
        mode: "single",
        commitId: "headsha1",
      },
    },
    TEST_OWNER,
    stateDir(),
  );
  const merged = mergeOutbox(
    EMPTY,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );
  const thread = merged.threads[0]!;
  assert.equal(thread.subjectType, "FILE");
  assert.equal(thread.comments[0]!.pending, false);
  assert.equal(thread.comments[0]!.body, "whole-file single note");
});

void test("mergeOutbox appends replies to their thread and conversation comments to the conversation", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "reply", threadId: "T1", body: "local reply" },
    TEST_OWNER,
    stateDir(),
  );
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "local conv" }, TEST_OWNER, stateDir());
  const payload: ReviewPayload = {
    pending: null,
    threads: [realThread("T1")],
    conversation: [],
    timeline: [],
  };
  const merged = mergeOutbox(
    payload,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );

  const thread = merged.threads.find((candidate) => candidate.id === "T1")!;
  assert.equal(thread.comments.length, 2);
  const reply = thread.comments[1]!;
  assert.equal(reply.local, true);
  assert.equal(reply.pending, false);
  assert.equal(reply.body, "local reply");

  assert.equal(merged.conversation.length, 1);
  assert.equal(merged.conversation[0]!.local, true);
  assert.equal(merged.conversation[0]!.body, "local conv");
  // The original payload's thread was not mutated.
  assert.equal(payload.threads[0]!.comments.length, 1);
});

void test("mergeOutbox keeps a reply visible even when its thread is missing from the payload", (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "reply", threadId: "T_gone", body: "orphaned reply" },
    TEST_OWNER,
    stateDir(),
  );
  const merged = mergeOutbox(
    EMPTY,
    loadOutbox(REPO, PR, stateDir()),
    TEST_OWNER,
    onlySignedIn(TEST_OWNER),
  );
  assert.equal(merged.threads.length, 1);
  assert.equal(merged.threads[0]!.comments[0]!.body, "orphaned reply");
  assert.equal(merged.threads[0]!.comments[0]!.local, true);
});

/* ----------------------------------------------------------------- replay */

interface RecordingDeps extends ReplayDeps {
  log: string[];
}

const recordingDeps = (
  overrides: Partial<
    Record<"comment" | "single" | "reply" | "conversation", (body: string) => Promise<void>>
  > = {},
): RecordingDeps => {
  const log: string[] = [];
  return {
    log,
    addReviewComment: async (repo, number, pullRequestId, input) => {
      await overrides.comment?.(input.body);
      const anchor = input.subjectType === "FILE" ? "file" : `${input.line}`;
      log.push(`comment ${repo}#${number} ${pullRequestId} ${input.path}:${anchor} ${input.body}`);
    },
    addSingleComment: async (target: PrTarget, commitId, input) => {
      await overrides.single?.(input.body);
      const anchor = input.subjectType === "FILE" ? "file" : `${input.line}`;
      log.push(
        `single ${target.repo}#${target.number}@${commitId} ${input.path}:${anchor} ${input.body}`,
      );
    },
    replyToThread: async (target, threadId, body) => {
      await overrides.reply?.(body);
      log.push(`reply ${target.repo}#${target.number} ${threadId} ${body}`);
    },
    addConversationComment: async (target, body) => {
      await overrides.conversation?.(body);
      log.push(`conv ${target.repo}#${target.number} ${target.pullRequestId} ${body}`);
    },
  };
};

const networkError = (): Error =>
  new GitHubNetworkError("dial tcp: lookup api.github.com: no such host");

const apiError = (message: string): Error =>
  Object.assign(new Error(message), { stderr: `GraphQL: ${message}` });

void test("a synced single comment or reply reports a published review; pending and conversation comments don't", async (t) => {
  useTempStateDir(t);
  queueComment("pending");
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "LINE",
        line: 5,
        side: "RIGHT",
        body: "single",
        mode: "single",
        commitId: "headsha1",
      },
    },
    TEST_OWNER,
    stateDir(),
  );
  addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "reply", threadId: "T1", body: "reply" },
    TEST_OWNER,
    stateDir(),
  );
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "conv" }, TEST_OWNER, stateDir());
  const published: string[] = [];
  const deps = {
    ...recordingDeps(),
    onReviewPublished: async (repo: string, number: number) => {
      published.push(`${repo}#${number}`);
    },
  };
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 4, failed: 0, aborted: false });
  assert.deepEqual(published, [`${REPO}#${PR}`, `${REPO}#${PR}`]);
});

void test("a change sees, edits, adopts and discards only its own entries at a shared address", (t) => {
  const store = useTempStateDir(t);
  const original = { repo: REPO, number: PR, changeId: "PR_original" };
  const replacement = { repo: REPO, number: PR, changeId: "PR_replacement" };
  const mine = addEntry(
    REPO,
    PR,
    "PR_original",
    { kind: "conversation", body: "mine" },
    TEST_OWNER,
    stateDir(),
  );
  // An ownerless entry: held, and adoptable, but only by its own change.
  const heldThere = addEntry(
    REPO,
    PR,
    "PR_original",
    { kind: "conversation", body: "held" },
    undefined,
    stateDir(),
  );
  const theirs = addEntry(
    REPO,
    PR,
    "PR_replacement",
    { kind: "conversation", body: "theirs" },
    TEST_OWNER,
    stateDir(),
  );

  const view = outboxOf(replacement, stateDir());
  assert.deepEqual(
    view?.entries.map((entry) => entry.id),
    [theirs.id],
  );
  const merged = mergeOutbox(EMPTY, view, TEST_OWNER, onlySignedIn(TEST_OWNER));
  assert.deepEqual(
    merged.conversation.map((comment) => comment.body),
    ["theirs"],
  );
  assert.deepEqual(merged.heldOutbox, [], "the other change's held entry is not offered");

  assert.equal(updateEntryBody(replacement, mine.id, "rewritten", stateDir()), false);
  assert.equal(removeEntries(replacement, [mine.id], stateDir()), 0);
  assert.equal(adoptEntries(replacement, [heldThere.id], TEST_OWNER, store), "adopted");
  assert.deepEqual(
    outboxOf(original, stateDir())?.entries.map((entry) => [entry.id, entry.owner?.login ?? null]),
    [
      [mine.id, TEST_OWNER.login],
      [heldThere.id, null],
    ],
  );
  assert.equal(adoptEntries(original, [heldThere.id], TEST_OWNER, store), "adopted");
  assert.equal(outboxOf(original, stateDir())?.entries[1]?.owner?.login, TEST_OWNER.login);
  assert.equal(removeEntries(original, [mine.id], stateDir()), 1);
});

void test("the server reads and writes the outbox for a change, never by its address alone", () => {
  const server = serverSources()
    .map(({ source }) => source)
    .join("\n");
  // The file at an address is read whole only to replay it (who owns it), never for a change.
  for (const call of ["outbox.loadOutbox(", "outbox.saveOutbox(", "outbox.listOutboxes("]) {
    assert.equal(server.includes(call), false, call);
  }
  for (const call of server.matchAll(
    /outbox\.(removeEntries|updateEntryBody|adoptEntries|requeueEntries)\(\s*([^,]+),/g,
  )) {
    assert.match(call[2]!, /^outboxChangeOf\(/, call[0]);
  }
});

void test("each entry replays to the pull request it was written on, not a later one at the same number", async (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    "PR_original",
    { kind: "conversation", body: "first" },
    TEST_OWNER,
    stateDir(),
  );
  addEntry(
    REPO,
    PR,
    "PR_original",
    { kind: "reply", threadId: "T1", body: "second" },
    TEST_OWNER,
    stateDir(),
  );
  // The number now names another pull request there.
  addEntry(
    REPO,
    PR,
    "PR_replacement",
    { kind: "conversation", body: "third" },
    TEST_OWNER,
    stateDir(),
  );

  const posted: string[] = [];
  const deps: ReplayDeps = {
    ...recordingDeps(),
    replyToThread: async (target, threadId, body) => {
      posted.push(`${target.pullRequestId} reply ${threadId} ${body}`);
    },
    addConversationComment: async (target, body) => {
      posted.push(`${target.pullRequestId} conv ${body}`);
    },
  };
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 3, failed: 0, aborted: false });
  assert.deepEqual(posted, [
    "PR_original conv first",
    "PR_original reply T1 second",
    "PR_replacement conv third",
  ]);
});

void test("an outbox written with one pull request id for the whole file gives it to every entry", (t) => {
  const dir = useTempStateDir(t);
  const file = join(dir, "octo__repo__7.outbox.json");
  writeFileSync(
    file,
    JSON.stringify({
      repo: REPO,
      number: PR,
      pullRequestId: "PR_written_before",
      entries: [
        { kind: "conversation", body: "older", id: "e1", createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      host: "github.com",
    }),
  );
  const loaded = loadOutbox(REPO, PR, stateDir());
  assert.deepEqual(
    loaded?.entries.map((entry) => entry.changeId),
    ["PR_written_before"],
  );
  assert.deepEqual(
    listOutboxes(stateDir()).map((outbox) => outbox.entries[0]?.changeId),
    ["PR_written_before"],
  );
  // A new entry keeps its own id beside it, and the file is written in the current shape.
  addEntry(REPO, PR, "PR_new", { kind: "conversation", body: "newer" }, TEST_OWNER, stateDir());
  const rewritten: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(rewritten && typeof rewritten === "object" && !("pullRequestId" in rewritten));
  assert.deepEqual(
    loadOutbox(REPO, PR, stateDir())?.entries.map((entry) => entry.changeId),
    ["PR_written_before", "PR_new"],
  );
});

void test("replayOutbox dispatches in order through the normal mutations and drops successes", async (t) => {
  useTempStateDir(t);
  queueComment("one");
  addEntry(REPO, PR, PR_ID, { kind: "reply", threadId: "T1", body: "two" }, TEST_OWNER, stateDir());
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "three" }, TEST_OWNER, stateDir());

  const deps = recordingDeps();
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 3, failed: 0, aborted: false });
  assert.deepEqual(deps.log, [
    `comment ${REPO}#${PR} ${PR_ID} src/a.ts:5 one`,
    // Each callback is handed the PR it posts to.
    `reply ${REPO}#${PR} T1 two`,
    `conv ${REPO}#${PR} ${PR_ID} three`,
  ]);
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("replayOutbox dispatches a single-comment entry through addSingleComment, never touching the pending review", async (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "LINE",
        line: 5,
        side: "RIGHT",
        body: "single",
        mode: "single",
        commitId: "headsha1",
      },
    },
    TEST_OWNER,
    stateDir(),
  );

  const deps = recordingDeps();
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
  assert.deepEqual(deps.log, [`single ${REPO}#${PR}@headsha1 src/a.ts:5 single`]);
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("replayOutbox dispatches a queued FILE comment with no line/side", async (t) => {
  useTempStateDir(t);
  queueFileComment("needs a rewrite");

  const deps = recordingDeps();
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
  assert.deepEqual(deps.log, [`comment ${REPO}#${PR} ${PR_ID} src/a.ts:file needs a rewrite`]);
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("replayOutbox dispatches a FILE+single entry through addSingleComment with no line/side", async (t) => {
  useTempStateDir(t);
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "FILE",
        body: "whole-file single",
        mode: "single",
        commitId: "headsha1",
      },
    },
    TEST_OWNER,
    stateDir(),
  );

  const deps = recordingDeps();
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
  assert.deepEqual(deps.log, [`single ${REPO}#${PR}@headsha1 src/a.ts:file whole-file single`]);
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("a real API failure keeps the entry with a syncError and continues", async (t) => {
  useTempStateDir(t);
  queueComment("fails");
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "lands" }, TEST_OWNER, stateDir());

  const deps = recordingDeps({
    comment: () => Promise.reject(apiError("path diff too large")),
  });
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 1, failed: 1, aborted: false });

  const kept = loadOutbox(REPO, PR, stateDir())!;
  assert.equal(kept.entries.length, 1);
  assert.equal(kept.entries[0]!.kind, "comment");
  assert.match(kept.entries[0]!.syncError ?? "", /path diff too large/);

  // The syncError surfaces on the merged local comment…
  const merged = mergeOutbox(EMPTY, kept, TEST_OWNER, onlySignedIn(TEST_OWNER));
  assert.match(merged.threads[0]!.comments[0]!.syncError ?? "", /path diff too large/);
  // …and the user can delete the stuck local comment by its local id.
  assert.equal(
    removeEntries(
      { repo: REPO, number: PR, changeId: PR_ID },
      [fromLocalId(merged.threads[0]!.comments[0]!.id)],
      stateDir(),
    ),
    1,
  );
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("a network failure aborts the replay and keeps the remainder untouched", async (t) => {
  useTempStateDir(t);
  queueComment("first lands");
  addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "network dies here" },
    TEST_OWNER,
    stateDir(),
  );
  addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "never attempted" },
    TEST_OWNER,
    stateDir(),
  );

  const deps = recordingDeps({
    conversation: (body) =>
      body === "network dies here" ? Promise.reject(networkError()) : Promise.resolve(),
  });
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps,
    TEST_OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: true });

  const kept = loadOutbox(REPO, PR, stateDir())!;
  assert.deepEqual(
    kept.entries.map((entry) => (entry.kind === "conversation" ? entry.body : entry.kind)),
    ["network dies here", "never attempted"],
  );
  // No syncError: the failure was connectivity, not the comment.
  assert.equal(kept.entries[0]!.syncError, undefined);
});

void test("replayAllOutboxes is single-flight and reports its result once", async (t) => {
  useTempStateDir(t);
  queueComment("only");

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps = recordingDeps({ comment: () => gate });

  const results: OutboxSyncResult[] = [];
  const options = {
    stateDir: stateDir(),
    currentPrincipal: TEST_OWNER,
    onSyncResult: (result: OutboxSyncResult) => void results.push(result),
  };
  const first = replayAllOutboxes(deps, options);
  assert.equal(isReplaying(stateDir()), true);
  // A second trigger while the first runs is a no-op — never a double dispatch.
  const second = replayAllOutboxes(deps, options);
  release();
  await Promise.all([first, second]);
  assert.equal(isReplaying(stateDir()), false);

  // Exactly one dispatch happened.
  assert.deepEqual(
    deps.log.filter((line) => line.startsWith("comment")),
    [`comment ${REPO}#${PR} ${PR_ID} src/a.ts:5 only`],
  );
  assert.deepEqual(
    results.map(({ synced, failed }) => ({ synced, failed })),
    [{ synced: 1, failed: 0 }],
  );
});

void test("a second trigger for a running principal returns at once without replaying", async (t) => {
  useTempStateDir(t);
  queueComment("once");
  const gate = Promise.withResolvers<void>();
  const deps = recordingDeps({ comment: () => gate.promise });

  const first = replayAllOutboxes(deps, { stateDir: stateDir(), currentPrincipal: TEST_OWNER });
  let secondSettled = false;
  await replayAllOutboxes(deps, { stateDir: stateDir(), currentPrincipal: TEST_OWNER }).then(() => {
    secondSettled = true;
  });
  assert.equal(secondSettled, true, "the second trigger returned while the first still runs");
  assert.equal(isReplaying(stateDir()), true);
  gate.resolve();
  await first;
  assert.deepEqual(
    deps.log.filter((line) => line.startsWith("comment")),
    [`comment ${REPO}#${PR} ${PR_ID} src/a.ts:5 once`],
  );
});

void test("replays of two principals on one store run one after the other", async (t) => {
  const dir = useTempStateDir(t);
  const other: Principal = { host: "github.com", userId: "U_hubot", login: "hubot" };
  queueComment("octo's");
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "LINE", line: 5, side: "RIGHT", body: "hubot's" },
    },
    other,
    stateDir(),
  );
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  const octoDeps = recordingDeps({
    comment: async (body) => {
      order.push(`start ${body}`);
      await gate.promise;
      order.push(`end ${body}`);
    },
  });
  const hubotDeps = recordingDeps({
    comment: async (body) => {
      order.push(`start ${body}`);
    },
  });

  const first = replayAllOutboxes(octoDeps, { stateDir: stateDir(), currentPrincipal: TEST_OWNER });
  const second = replayAllOutboxes(hubotDeps, { stateDir: stateDir(), currentPrincipal: other });
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["start octo's"], "hubot's replay waits for octo's");
  gate.resolve();
  await Promise.all([first, second]);

  assert.deepEqual(order, ["start octo's", "end octo's", "start hubot's"]);
  assert.equal(octoDeps.log.length, 1);
  assert.equal(hubotDeps.log.length, 1);
  assert.equal(loadOutbox(REPO, PR, stateDir()), null, "both entries were sent");
  assert.equal(isReplaying(dir), false);
});

void test("a rejected replay of one principal lets another principal's queued replay run", async (t) => {
  const dir = useTempStateDir(t);
  const other: Principal = { host: "github.com", userId: "U_hubot", login: "hubot" };
  queueComment("octo's");
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "LINE", line: 5, side: "RIGHT", body: "hubot's" },
    },
    other,
    stateDir(),
  );
  const gate = Promise.withResolvers<void>();
  const octoDeps = recordingDeps({ comment: () => gate.promise });
  const hubotDeps = recordingDeps();

  const first = replayAllOutboxes(octoDeps, {
    stateDir: stateDir(),
    currentPrincipal: TEST_OWNER,
    onSyncResult: () => {
      throw new Error("octo's run failed");
    },
  });
  const second = replayAllOutboxes(hubotDeps, { stateDir: stateDir(), currentPrincipal: other });
  gate.resolve();
  await assert.rejects(first, /octo's run failed/);
  await second;

  assert.equal(octoDeps.log.length, 1);
  assert.equal(hubotDeps.log.length, 1, "hubot's replay ran after octo's rejected");
  assert.equal(loadOutbox(REPO, PR, stateDir()), null, "both entries were sent");
  assert.equal(isReplaying(dir), false);
});

void test("an aborted replayAllOutboxes run does not report a completed sync", async (t) => {
  const dir = useTempStateDir(t);
  queueComment("unreachable");
  const deps = recordingDeps({ comment: () => Promise.reject(networkError()) });
  await replayAllOutboxes(deps, {
    stateDir: stateDir(),
    currentPrincipal: TEST_OWNER,
    onSyncResult: () => assert.fail("an aborted run is not a completed sync"),
  });
  assert.equal(outboxCount(dir, onlySignedIn(TEST_OWNER)), 1);
});

void test("replayAllOutboxes with different representations of the same store is single-flight and binds store", async (t) => {
  const dir = tmpDir(t, "purr-outbox-path-");
  const symDir = tmpDir(t, "purr-outbox-sym-");
  const sym = join(symDir, "link");
  symlinkSync(dir, sym);

  t.after(() => {
    resetReplayForTests();
  });
  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: { path: "src/a.ts", subjectType: "LINE", line: 5, side: "RIGHT", body: "canonical" },
    },
    TEST_OWNER,
    dir,
  );

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps = recordingDeps({ comment: () => gate });

  const path1 = dir;
  const path2 = sym;
  const path3 = `${dir}/`;

  const first = replayAllOutboxes(deps, { stateDir: path1, currentPrincipal: TEST_OWNER });
  assert.equal(isReplaying(path1), true);
  assert.equal(isReplaying(path2), true);
  assert.equal(isReplaying(path3), true);

  // The second and third replay calls with symlink/slash must recognize the in-flight replay on the canonical store.
  const second = replayAllOutboxes(deps, { stateDir: path2, currentPrincipal: TEST_OWNER });
  const third = replayAllOutboxes(deps, { stateDir: path3, currentPrincipal: TEST_OWNER });
  release();
  await Promise.all([first, second, third]);
  assert.equal(isReplaying(path1), false);
  assert.equal(isReplaying(path2), false);
  assert.equal(isReplaying(path3), false);

  assert.deepEqual(
    deps.log.filter((line) => line.startsWith("comment")),
    [`comment ${REPO}#${PR} ${PR_ID} src/a.ts:5 canonical`],
  );
  assert.equal(loadOutbox(REPO, PR, dir), null);
});

void test("retargeting a symlink alias while a post is awaiting must not leave the original entry queued", async (t) => {
  const dirA = tmpDir(t, "purr-store-a-");
  const dirB = tmpDir(t, "purr-store-b-");
  const symlinkPath = join(tmpDir(t, "purr-symlink-"), "link");
  symlinkSync(dirA, symlinkPath);

  t.after(() => {
    resetReplayForTests();
  });

  addEntry(
    REPO,
    PR,
    PR_ID,
    {
      kind: "comment",
      comment: {
        path: "src/a.ts",
        subjectType: "LINE",
        line: 5,
        side: "RIGHT",
        body: "symlink entry",
      },
    },
    TEST_OWNER,
    dirA,
  );

  const deps1 = recordingDeps({
    comment: async () => {
      // While the post dispatch is in flight, retarget the symlink to dirB
      unlinkSync(symlinkPath);
      symlinkSync(dirB, symlinkPath);
    },
  });

  await replayAllOutboxes(deps1, { stateDir: symlinkPath, currentPrincipal: TEST_OWNER });

  // The original entry in dirA must have been removed using the captured canonical store
  assert.equal(loadOutbox(REPO, PR, dirA), null, "entry must be removed from canonical store A");

  // A subsequent replay on dirA must find nothing queued and dispatch nothing
  const deps2 = recordingDeps();
  await replayAllOutboxes(deps2, { stateDir: dirA, currentPrincipal: TEST_OWNER });
  assert.equal(deps2.log.length, 0, "no second post on the next replay");
});

void test("a removal from an outbox its directory will not let it read refuses, removing nothing", (t) => {
  const store = join(tmpDir(t, "purr-outbox-locked-"), "state");
  mkdirSync(store);
  const change = { repo: REPO, number: PR, changeId: PR_ID };
  const entry = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "queued" },
    TEST_OWNER,
    store,
  );
  // No search permission: the file is there, but cannot be reached.
  chmodSync(store, 0o600);
  try {
    assert.throws(() => removeEntries(change, [entry.id], store), OutboxUnreadableError);
  } finally {
    chmodSync(store, 0o700);
  }
  assert.deepEqual(
    loadOutbox(REPO, PR, store)?.entries.map((kept) => kept.id),
    [entry.id],
  );
});

void test("a removal from an outbox whose entry has no identity purr writes refuses, touching nothing", (t) => {
  const store = tmpDir(t, "purr-outbox-identity-");
  const change = { repo: REPO, number: PR, changeId: PR_ID };
  const entry = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "queued" },
    TEST_OWNER,
    store,
  );
  const file = join(
    store,
    readdirSync(store).find((name) => name.endsWith(".outbox.json"))!,
  );
  const text = readFileSync(file, "utf8").replace(
    /"changeId": ("[^"]*")/,
    '"changeId": { "id": $1 }',
  );
  assert.notEqual(text, readFileSync(file, "utf8"));
  writeFileSync(file, text);
  assert.throws(() => removeEntries(change, [entry.id], store), OutboxUnreadableError);
  assert.equal(readFileSync(file, "utf8"), text);
});

void test("a removal from a file that is JSON but no outbox refuses, leaving it as it is", (t) => {
  const store = tmpDir(t, "purr-outbox-shape-");
  const change = { repo: REPO, number: PR, changeId: PR_ID };
  const entry = addEntry(
    REPO,
    PR,
    PR_ID,
    { kind: "conversation", body: "queued" },
    TEST_OWNER,
    store,
  );
  const file = readdirSync(store).find((name) => name.endsWith(".outbox.json"))!;
  writeFileSync(join(store, file), JSON.stringify({ entries: "not a list" }));
  assert.throws(() => removeEntries(change, [entry.id], store), OutboxUnreadableError);
  assert.equal(readFileSync(join(store, file), "utf8"), JSON.stringify({ entries: "not a list" }));
});

/**
 * Two queued entries, the first given an object as its change id: a file purr never writes. Returns
 * the outbox as queued, the second's id, and the file's path and text.
 */
const outboxWithForeignEntry = (
  store: string,
): { queued: Outbox; id: string; file: string; text: string } => {
  for (const body of ["first", "second"]) {
    addEntry(REPO, PR, PR_ID, { kind: "conversation", body }, TEST_OWNER, store);
  }
  const file = join(
    store,
    readdirSync(store).find((name) => name.endsWith(".outbox.json"))!,
  );
  const queued = loadOutbox(REPO, PR, store)!;
  const id = queued.entries[1]!.id;
  const text = readFileSync(file, "utf8").replace(
    /"changeId": ("[^"]*")/,
    '"changeId": { "id": $1 }',
  );
  assert.notEqual(text, readFileSync(file, "utf8"));
  writeFileSync(file, text);
  return { queued, id, file, text };
};

void test("every change to an outbox holding an entry purr never writes refuses, leaving the file as it is", (t) => {
  const change = { repo: REPO, number: PR, changeId: PR_ID };
  const changes: Record<string, (store: string, id: string) => unknown> = {
    addEntry: (store) =>
      addEntry(REPO, PR, PR_ID, { kind: "conversation", body: "third" }, TEST_OWNER, store),
    removeEntries: (store, id) => removeEntries(change, [id], store, TEST_OWNER),
    updateEntryBody: (store, id) => updateEntryBody(change, id, "edited", store, TEST_OWNER),
    adoptEntries: (store, id) => adoptEntries(change, [id], TEST_OWNER, store),
    requeueEntries: (store, id) => requeueEntries(change, [id], store, TEST_OWNER),
    settleAbandonedSending: (store) => settleAbandonedSending(REPO, PR, store),
  };
  for (const [name, run] of Object.entries(changes)) {
    const store = tmpDir(t, `purr-outbox-foreign-${name}-`);
    const { id, file, text } = outboxWithForeignEntry(store);
    assert.throws(() => run(store, id), OutboxUnreadableError, name);
    assert.equal(readFileSync(file, "utf8"), text, name);
  }
});

void test("a replay of an outbox holding an entry purr never writes sends nothing, leaves it, and says so once", async (t) => {
  const store = tmpDir(t, "purr-outbox-foreign-replay-");
  resetReplayForTests();
  const { queued, file, text } = outboxWithForeignEntry(store);
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  const deps = recordingDeps();
  for (let run = 0; run < 2; run += 1) {
    const outcome = await replayOutbox(queued, deps, TEST_OWNER, store);
    assert.deepEqual(outcome, { synced: 0, failed: 0, aborted: false });
  }
  assert.deepEqual(deps.log, []);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]![0]), /outbox/);
});

void test("updateEntryBody refuses an edit made from a body that has changed since, writing nothing", (t) => {
  useTempStateDir(t);
  const comment = queueComment("- [x] a");
  const change = { repo: REPO, number: PR, changeId: PR_ID };
  assert.throws(
    () => updateEntryBody(change, comment.id, "- [x] b", stateDir(), undefined, "- [ ] a"),
    (error: unknown) => error instanceof OutboxBodyChangedError && error.current === "- [x] a",
  );
  const stored = loadOutbox(REPO, PR, stateDir())!.entries.find(
    (entry) => entry.id === comment.id,
  )!;
  assert.equal(stored.kind === "comment" && stored.comment.body, "- [x] a");
  assert.equal(
    updateEntryBody(change, comment.id, "- [ ] a", stateDir(), undefined, "- [x] a"),
    true,
  );
});
