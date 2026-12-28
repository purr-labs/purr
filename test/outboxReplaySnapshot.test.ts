// Outbox replay sends what is on disk at dispatch time, never a snapshot taken
// when the run started (WP2-3): a queued entry edited or deleted during another
// entry's dispatch is sent as edited, or not at all; the entry in flight is
// marked `sending` and refuses edits; every unsuccessful settle leaves it
// editable again; and the replay runs only where the PR's ownership is held.

import { stateDir } from "../src/hostStorage.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

import {
  addEntry,
  settleAbandonedSending,
  loadOutbox,
  OutboxSendingError,
  removeEntries,
  replayAllOutboxes,
  replayOutbox,
  resetReplayForTests,
  saveOutbox,
  updateEntryBody,
  type OutboxEntry,
  type ReplayDeps,
} from "../src/outbox.ts";
import { AccountChangedError, type Principal } from "../src/account/account.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** A Bun spy: the only one that can stand in for a module namespace's function. */
interface Spy {
  mock: { calls: unknown[][] };
  mockRestore: () => void;
}
// The repo carries no Bun type declarations, so its test module is imported by name.
const bunTest = "bun:test";
// oxlint-disable-next-line no-unsafe-type-assertion -- Bun's own test module, typed here
const { spyOn } = (await import(bunTest)) as { spyOn: (object: object, method: string) => Spy };

const OWNER: Principal = { host: "github.com", userId: "U_octo", login: "octo" };
const REPO = "octo/repo";
const PR = 7;
const PR_ID = "PR_node1";

const useStore = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-outbox-snapshot-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
    resetReplayForTests();
    resetConnectivity();
  });
  return dir;
};

const queue = (body: string): OutboxEntry =>
  addEntry(REPO, PR, PR_ID, { kind: "conversation", body }, OWNER, stateDir());

const bodies = (): string[] =>
  (loadOutbox(REPO, PR, stateDir())?.entries ?? []).map((entry) =>
    entry.kind === "comment" ? entry.comment.body : entry.body,
  );

const entryOf = (id: string): OutboxEntry | undefined =>
  loadOutbox(REPO, PR, stateDir())?.entries.find((entry) => entry.id === id);

/** Conversation-only deps: records each sent body; `hold(body)` may block or fail its send. */
const deps = (
  hold: (body: string) => Promise<void> = async () => {},
): ReplayDeps & { sent: string[] } => {
  const sent: string[] = [];
  return {
    sent,
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async (_target, body) => {
      sent.push(body);
      await hold(body);
    },
  };
};

void test("an edit of a queued entry during another entry's dispatch is sent as edited", async (t) => {
  useStore(t);
  queue("first");
  const second = queue("old second");
  const gate = Promise.withResolvers<void>();
  const run = replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps((body) => (body === "first" ? gate.promise : Promise.resolve())),
    OWNER,
    stateDir(),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    updateEntryBody(
      { repo: REPO, number: PR, changeId: PR_ID },
      second.id,
      "corrected second",
      stateDir(),
      OWNER,
    ),
    true,
  );
  gate.resolve();
  const outcome = await run;
  assert.deepEqual(outcome, { synced: 2, failed: 0, aborted: false });
  assert.equal(loadOutbox(REPO, PR, stateDir()), null);
});

void test("the edited text is what GitHub receives", async (t) => {
  useStore(t);
  queue("first");
  const second = queue("old second");
  const gate = Promise.withResolvers<void>();
  const recorder = deps((body) => (body === "first" ? gate.promise : Promise.resolve()));
  const run = replayOutbox(loadOutbox(REPO, PR, stateDir())!, recorder, OWNER, stateDir());
  await new Promise((resolve) => setImmediate(resolve));
  updateEntryBody(
    { repo: REPO, number: PR, changeId: PR_ID },
    second.id,
    "corrected second",
    stateDir(),
    OWNER,
  );
  gate.resolve();
  await run;
  assert.deepEqual(recorder.sent, ["first", "corrected second"]);
});

void test("a queued entry deleted during another entry's dispatch is never sent", async (t) => {
  useStore(t);
  queue("first");
  const second = queue("withdrawn");
  const gate = Promise.withResolvers<void>();
  const recorder = deps((body) => (body === "first" ? gate.promise : Promise.resolve()));
  const run = replayOutbox(loadOutbox(REPO, PR, stateDir())!, recorder, OWNER, stateDir());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [second.id], stateDir(), OWNER),
    1,
  );
  gate.resolve();
  const outcome = await run;
  assert.deepEqual(recorder.sent, ["first"]);
  assert.deepEqual(outcome, { synced: 1, failed: 0, aborted: false });
});

void test("the entry in flight is marked sending on disk and refuses edits and deletes", async (t) => {
  useStore(t);
  const only = queue("posting");
  const gate = Promise.withResolvers<void>();
  const run = replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps(() => gate.promise),
    OWNER,
    stateDir(),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entryOf(only.id)?.dispatch, "maybe-sent");
  assert.throws(
    () =>
      updateEntryBody(
        { repo: REPO, number: PR, changeId: PR_ID },
        only.id,
        "too late",
        stateDir(),
        OWNER,
      ),
    OutboxSendingError,
  );
  assert.throws(
    () => removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [only.id], stateDir(), OWNER),
    OutboxSendingError,
  );
  assert.deepEqual(bodies(), ["posting"], "the refused edit left the entry intact");
  gate.resolve();
  await run;
  assert.equal(loadOutbox(REPO, PR, stateDir()), null, "the sent entry is removed");
});

void test("after a post, an entry whose body changed since the re-read is kept, unmarked", async (t) => {
  useStore(t);
  const only = queue("as sent");
  const gate = Promise.withResolvers<void>();
  const run = replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    deps(() => gate.promise),
    OWNER,
    stateDir(),
  );
  await new Promise((resolve) => setImmediate(resolve));
  // A write the refusal can't see (an older purr on the same storage) changes the body.
  const outbox = loadOutbox(REPO, PR, stateDir())!;
  const entry = outbox.entries[0]!;
  if (entry.kind === "conversation") entry.body = "changed meanwhile";
  saveOutbox(outbox, stateDir());
  gate.resolve();
  await run;
  assert.deepEqual(bodies(), ["changed meanwhile"]);
  assert.equal(entryOf(only.id)?.dispatch, "queued");
});

const settles: [string, () => Error, { failed: number; aborted: boolean }][] = [
  [
    "a validation error",
    () => Object.assign(new Error("Validation Failed"), { stderr: "GraphQL: Validation Failed" }),
    { failed: 1, aborted: false },
  ],
  [
    "a network error",
    () => new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"),
    { failed: 0, aborted: true },
  ],
  ["an account change", () => new AccountChangedError(), { failed: 0, aborted: true }],
];

for (const [name, error, expected] of settles) {
  void test(`${name} leaves the attempted entry editable`, async (t) => {
    useStore(t);
    const only = queue("attempted");
    const outcome = await replayOutbox(
      loadOutbox(REPO, PR, stateDir())!,
      deps(() => Promise.reject(error())),
      OWNER,
      stateDir(),
    );
    assert.deepEqual(outcome, { synced: 0, ...expected });
    assert.equal(entryOf(only.id)?.dispatch, "queued");
    assert.equal(
      updateEntryBody(
        { repo: REPO, number: PR, changeId: PR_ID },
        only.id,
        "edited after",
        stateDir(),
        OWNER,
      ),
      true,
    );
    assert.deepEqual(bodies(), ["edited after"]);
  });
}

void test("an owner that can no longer send stays held: nothing sent, nothing marked", async (t) => {
  useStore(t);
  const only = queue("held");
  const recorder = { ...deps(), ownerCanSend: () => false };
  const outcome = await replayOutbox(
    loadOutbox(REPO, PR, stateDir())!,
    recorder,
    OWNER,
    stateDir(),
  );
  assert.deepEqual(outcome, { synced: 0, failed: 0, aborted: true });
  assert.deepEqual(recorder.sent, []);
  assert.equal(entryOf(only.id)?.dispatch, "queued");
  assert.deepEqual(entryOf(only.id)?.owner, OWNER, "never reassigned");
});

void test("settleAbandonedSending turns a crashed process's maybe-sent into indeterminate", (t) => {
  useStore(t);
  const only = queue("stuck");
  const outbox = loadOutbox(REPO, PR, stateDir())!;
  outbox.entries[0]!.dispatch = "maybe-sent";
  saveOutbox(outbox, stateDir());
  assert.throws(
    () => removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [only.id], stateDir()),
    OutboxSendingError,
  );
  settleAbandonedSending(REPO, PR, stateDir());
  assert.equal(entryOf(only.id)?.dispatch, "indeterminate");
  assert.equal(
    removeEntries({ repo: REPO, number: PR, changeId: PR_ID }, [only.id], stateDir()),
    1,
  );
});

void test("a PR whose ownership can't be claimed is not replayed", async (t) => {
  useStore(t);
  queue("owned elsewhere");
  const recorder = deps();
  const claimed: string[] = [];
  await replayAllOutboxes(recorder, {
    stateDir: stateDir(),
    currentPrincipal: OWNER,
    claim: async (outbox) => {
      claimed.push(`${outbox.repo}#${outbox.number}`);
      return null;
    },
  });
  assert.deepEqual(claimed, [`${REPO}#${PR}`]);
  assert.deepEqual(recorder.sent, []);
  assert.deepEqual(bodies(), ["owned elsewhere"]);
});

void test("the claim's admission is held until the sent entry's removal is on disk", async (t) => {
  useStore(t);
  queue("admitted");
  const seenAtRelease: (string[] | null)[] = [];
  await replayAllOutboxes(deps(), {
    stateDir: stateDir(),
    currentPrincipal: OWNER,
    claim: async () => () => {
      seenAtRelease.push(loadOutbox(REPO, PR, stateDir()) === null ? null : bodies());
    },
  });
  assert.deepEqual(seenAtRelease, [null]);
});

void test("a one-PR trigger that meets a running run replays that PR after it", async (t) => {
  const store = useStore(t);
  queue("on the other PR");
  const gate = Promise.withResolvers<void>();
  const recorder = deps((body) => (body === "on the other PR" ? gate.promise : Promise.resolve()));
  const first = replayAllOutboxes(recorder, { stateDir: stateDir(), currentPrincipal: OWNER });
  await new Promise((resolve) => setImmediate(resolve));
  // Queued after the running run listed the outboxes: it would pass it by.
  addEntry(REPO, 8, "PR_node8", { kind: "conversation", body: "late PR" }, OWNER, store);
  const second = replayAllOutboxes(recorder, {
    stateDir: stateDir(),
    currentPrincipal: OWNER,
    only: { repo: REPO, number: 8 },
  });
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(recorder.sent, ["on the other PR", "late PR"]);
  assert.equal(loadOutbox(REPO, 8, stateDir()), null);
});

void test("a one-PR replay reads only that PR's outbox file", async (t) => {
  const store = useStore(t);
  queue("on PR 7");
  addEntry(REPO, 8, "PR_node8", { kind: "conversation", body: "on PR 8" }, OWNER, store);
  addEntry("octo/other", 9, "PR_node9", { kind: "conversation", body: "elsewhere" }, OWNER, store);
  // node:test can't replace a module namespace's binding; Bun's spy can, and the outbox's
  // own named imports see it.
  const readFileSync = spyOn(fs, "readFileSync");
  const readdirSync = spyOn(fs, "readdirSync");
  t.after(() => {
    readFileSync.mockRestore();
    readdirSync.mockRestore();
  });
  const recorder = deps();
  await replayAllOutboxes(recorder, {
    stateDir: stateDir(),
    currentPrincipal: OWNER,
    only: { repo: REPO, number: 8 },
  });
  assert.deepEqual(recorder.sent, ["on PR 8"]);
  const read = new Set(readFileSync.mock.calls.map((call) => String(call[0])));
  assert.deepEqual([...read], [`${store}/octo__repo__8.outbox.json`]);
  assert.equal(readdirSync.mock.calls.length, 0, "the store is never listed");
  assert.deepEqual(bodies(), ["on PR 7"], "other PRs are untouched");
});
