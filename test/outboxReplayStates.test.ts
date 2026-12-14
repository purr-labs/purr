// Outbox replay dispatch states, v1 -> v2 schema migration, immediate settlement
// of live ambiguous replays to indeterminate, fresh-acquisition handling of crashed
// maybe-sent entries, and user-driven Post again / Discard actions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  OUTBOX_SCHEMA_VERSION,
  addEntry,
  loadOutbox,
  mergeOutbox,
  outboxCount,
  outboxFromDisk,
  queuedOwners,
  replayAllOutboxes,
  replayOutbox,
  requeueEntries,
  resetReplayForTests,
  saveOutbox,
  settleAbandonedSending,
  type ReplayDeps,
} from "../src/outbox.ts";
import { currentMutationAttempt } from "../src/githubTransport.ts";
import { AccountChangedError } from "../src/account/account.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { onlySignedIn } from "./helpers/accountFakes.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withEnv } from "./helpers/env.ts";
import type { ReviewPayload } from "@purr/api-types";

const OWNER = { host: "github.com", userId: "U_octo", login: "octo" };
const EMPTY_REVIEW: ReviewPayload = { pending: null, threads: [], conversation: [], timeline: [] };

const emptyConn = (field: string): string =>
  JSON.stringify({
    data: {
      repository: { pullRequest: { [field]: { nodes: [], pageInfo: { hasNextPage: false } } } },
    },
  });

const emptyPending = JSON.stringify({
  data: { repository: { pullRequest: { reviews: { nodes: [] } } } },
});

const parseJson = async (res: Response): Promise<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(await res.text());
  assert.ok(typeof parsed === "object" && parsed !== null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated JSON object
  return parsed as Record<string, unknown>;
};

const waitFor = async (ready: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    // oxlint-disable-next-line no-await-in-loop -- polling test condition
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

void test("v1 outbox fixture migrates sending: true to indeterminate and others to queued without resetting", (t) => {
  const dir = tmpDir(t, "purr-outbox-migrate-");
  withEnv(t, { PURR_STATE_DIR: dir });
  t.after(() => resetReplayForTests());

  const v1Fixture = {
    repo: "octo/repo",
    number: 42,
    host: "github.com",
    entries: [
      {
        id: "e-inflight",
        kind: "conversation",
        body: "was mid-send when process stopped",
        createdAt: "2026-10-01T00:00:00Z",
        changeId: "PR_42",
        owner: OWNER,
        sending: true,
      },
      {
        id: "e-queued",
        kind: "conversation",
        body: "still waiting to send",
        createdAt: "2026-10-01T00:01:00Z",
        changeId: "PR_42",
        owner: OWNER,
      },
    ],
  };

  writeFileSync(join(dir, "octo__repo__42.outbox.json"), JSON.stringify(v1Fixture, null, 2));

  const migrated = loadOutbox("octo/repo", 42, dir);
  assert.ok(migrated);
  assert.equal(migrated.version, OUTBOX_SCHEMA_VERSION);
  assert.equal(migrated.entries.length, 2);
  assert.equal(migrated.entries[0]?.id, "e-inflight");
  const firstEntry = migrated.entries[0];
  assert.ok(firstEntry);
  assert.equal(firstEntry.dispatch, "indeterminate");
  assert.equal("sending" in firstEntry, false);
  assert.equal(migrated.entries[1]?.id, "e-queued");
  assert.equal(migrated.entries[1]?.dispatch, "queued");

  // Only the queued entry counts for auto-replay; indeterminate is merged with indeterminate: true.
  const signedIn = onlySignedIn(OWNER);
  assert.equal(outboxCount(dir, signedIn), 1);
  assert.equal(queuedOwners(dir, signedIn).length, 1);

  const merged = mergeOutbox(EMPTY_REVIEW, migrated, OWNER, signedIn);
  assert.equal(merged.conversation.length, 2);
  assert.equal(merged.conversation[0]?.indeterminate, true);
  assert.equal(merged.conversation[1]?.indeterminate, undefined);

  // Also test outboxFromDisk directly on a v2 payload.
  const roundTripped = outboxFromDisk(migrated);
  assert.equal(roundTripped?.entries[0]?.dispatch, "indeterminate");
  assert.equal(roundTripped?.entries[1]?.dispatch, "queued");
});

void test("live replay settles maybe-sent failure immediately to indeterminate and never auto-replays it again", async (t) => {
  const dir = tmpDir(t, "purr-outbox-live-indet-");
  withEnv(t, { PURR_STATE_DIR: dir });
  t.after(() => resetReplayForTests());

  const entry = addEntry(
    "octo/repo",
    7,
    "PR_7",
    { kind: "conversation", body: "ambiguous post" },
    OWNER,
    dir,
  );

  let observedOnDiskBeforeDispatch: string | undefined;
  let calls = 0;
  let syncNotifications = 0;
  const deps: ReplayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async () => {
      calls += 1;
      observedOnDiskBeforeDispatch = loadOutbox("octo/repo", 7, dir)?.entries[0]?.dispatch;
      // Transport handed over to fetchImpl, then failed ambiguously.
      currentMutationAttempt()?.set("maybe-sent");
      throw new GitHubNetworkError("socket hang up");
    },
    onPrSynced: () => {
      syncNotifications += 1;
    },
  };

  const first = await replayOutbox(loadOutbox("octo/repo", 7, dir)!, deps, OWNER, dir);
  assert.equal(observedOnDiskBeforeDispatch, "maybe-sent");
  assert.equal(first.aborted, true);
  assert.equal(calls, 1);
  assert.equal(
    syncNotifications,
    1,
    "notifies live tab immediately when entry settles indeterminate",
  );

  // Immediately indeterminate on disk — no close or reacquisition needed.
  const after = loadOutbox("octo/repo", 7, dir);
  assert.equal(after?.entries[0]?.dispatch, "indeterminate");
  assert.equal(outboxCount(dir, onlySignedIn(OWNER)), 0);

  // A second automatic replay trigger does NOT post it again.
  await replayAllOutboxes(deps, { stateDir: dir, currentPrincipal: OWNER });
  assert.equal(calls, 1);

  // Explicit requeue ("Post again") returns it to queued.
  assert.equal(
    requeueEntries({ repo: "octo/repo", number: 7, changeId: "PR_7" }, [entry.id], dir, OWNER),
    true,
  );
  assert.equal(loadOutbox("octo/repo", 7, dir)?.entries[0]?.dispatch, "queued");
});

void test("live server tab sees indeterminate immediately after ambiguous replay and Post again / Discard work with no reacquisition", async (t) => {
  t.after(() => resetReplayForTests());
  const cloneDir = initRepo(t, "purr-outbox-live-server-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base\n", "base");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base\nmore\n", "head");
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head" }],
    account,
  });
  server.gh.respondAlways("reviews(states:[PENDING]", emptyPending);
  server.gh.respondAlways("reviewThreads(", emptyConn("reviewThreads"));
  server.gh.respondAlways("comments(first:", emptyConn("comments"));
  server.gh.respondAlways("timelineItems(", emptyConn("timelineItems"));

  // Open the tab so it holds the PR's ledger continuously.
  const sessRes = await fetch(`${server.pr}/session`);
  assert.equal(sessRes.status, 200);
  const sess = await parseJson(sessRes);
  const stamp = sess.stamp;
  assert.ok(typeof stamp === "object" && stamp !== null && "epoch" in stamp);
  const epoch = stamp.epoch;
  assert.ok(typeof epoch === "number");

  // First replay returns 502 (ambiguous after hand-over); second replay (Post again) succeeds.
  let postAttempts = 0;
  server.gh.respondWhen("addComment(", () => {
    postAttempts += 1;
    return { status: 502, body: "" };
  });
  server.gh.respondWhen("addComment(", () => {
    postAttempts += 1;
    return JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C_OK" } } } } });
  });

  // Adopt a legacy entry -> triggers live replay immediately while tab stays open.
  const entry1 = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "post again comment" },
    undefined,
    server.stateDirectory,
  );
  const adoptRes = await fetch(`${server.pr}/outbox/adopt?op=op-adopt-1&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": account.revision() },
    body: JSON.stringify({ entryIds: [entry1.id] }),
  });
  assert.equal(adoptRes.status, 200);

  await waitFor(
    () =>
      loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0]?.dispatch === "indeterminate",
  );
  assert.equal(postAttempts, 1);

  // Without closing or reacquiring the tab, GET .../review reports indeterminate: true.
  const revRes = await fetch(`${server.pr}/review`);
  assert.equal(revRes.status, 200);
  const rev = await parseJson(revRes);
  assert.ok(Array.isArray(rev.conversation));
  const localItem = rev.conversation.find(
    (c: unknown) =>
      typeof c === "object" && c !== null && "id" in c && c.id === `local:${entry1.id}`,
  );
  assert.ok(localItem && typeof localItem === "object" && "indeterminate" in localItem);
  assert.equal(localItem.indeterminate, true);

  // Post again via POST .../outbox/requeue replays it once and removes it on success.
  const requeueRes = await fetch(`${server.pr}/outbox/requeue?op=op-requeue-1&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": account.revision() },
    body: JSON.stringify({ entryIds: [entry1.id] }),
  });
  assert.equal(requeueRes.status, 200);
  await waitFor(() => loadOutbox("octo/smoke", 1, server.stateDirectory) === null);
  assert.equal(postAttempts, 2);

  // Discard works on an indeterminate entry while the tab stays open.
  const entry2 = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "discard me" },
    { host: "github.com", userId: "U_user1", login: "user1" },
    server.stateDirectory,
  );
  const box = loadOutbox("octo/smoke", 1, server.stateDirectory)!;
  box.entries[0]!.dispatch = "indeterminate";
  saveOutbox(box, server.stateDirectory);

  const discardRes = await fetch(`${server.pr}/outbox/discard?op=op-discard-1&epoch=${epoch}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": account.revision() },
    body: JSON.stringify({ entryIds: [entry2.id] }),
  });
  assert.equal(discardRes.status, 200);
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);
});

void test("stopped process maybe-sent becomes indeterminate on fresh acquisition and never auto-replays", async (t) => {
  const dir = tmpDir(t, "purr-outbox-crash-");
  withEnv(t, { PURR_STATE_DIR: dir });
  t.after(() => resetReplayForTests());

  addEntry("octo/repo", 9, "PR_9", { kind: "conversation", body: "crashed mid-send" }, OWNER, dir);
  const box = loadOutbox("octo/repo", 9, dir)!;
  box.entries[0]!.dispatch = "maybe-sent";
  saveOutbox(box, dir);

  // Fresh acquisition converts maybe-sent -> indeterminate.
  settleAbandonedSending("octo/repo", 9, dir);
  assert.equal(loadOutbox("octo/repo", 9, dir)?.entries[0]?.dispatch, "indeterminate");

  // Automatic replay skips it completely.
  let calls = 0;
  const deps: ReplayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async () => {
      calls += 1;
    },
  };
  await replayAllOutboxes(deps, { stateDir: dir, currentPrincipal: OWNER });
  assert.equal(calls, 0);

  // A queued entry beside it is replayed alone: the indeterminate one stays unsent.
  addEntry("octo/repo", 9, "PR_9", { kind: "conversation", body: "queued later" }, OWNER, dir);
  const sent: string[] = [];
  await replayAllOutboxes(
    {
      ...deps,
      addConversationComment: async (_target, body) => {
        sent.push(body);
      },
    },
    { stateDir: dir, currentPrincipal: OWNER },
  );
  assert.deepEqual(sent, ["queued later"]);
  assert.deepEqual(
    loadOutbox("octo/repo", 9, dir)?.entries.map((e) => e.dispatch),
    ["indeterminate"],
  );
});

void test("pre-dispatch not-sent refusal returns entry to queued so a later replay sends it", async (t) => {
  const dir = tmpDir(t, "purr-outbox-notsent-");
  withEnv(t, { PURR_STATE_DIR: dir });
  t.after(() => resetReplayForTests());

  addEntry("octo/repo", 10, "PR_10", { kind: "conversation", body: "retryable" }, OWNER, dir);

  let attemptNum = 0;
  const deps: ReplayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async () => {
      attemptNum += 1;
      if (attemptNum === 1) {
        // The lease was refused before the request reached the transport.
        currentMutationAttempt()?.set("not-sent");
        throw new AccountChangedError("account changed");
      }
    },
  };

  const first = await replayOutbox(loadOutbox("octo/repo", 10, dir)!, deps, OWNER, dir);
  assert.equal(first.aborted, true);
  assert.equal(loadOutbox("octo/repo", 10, dir)?.entries[0]?.dispatch, "queued");

  const second = await replayOutbox(loadOutbox("octo/repo", 10, dir)!, deps, OWNER, dir);
  assert.equal(second.synced, 1);
  assert.equal(loadOutbox("octo/repo", 10, dir), null);
});
