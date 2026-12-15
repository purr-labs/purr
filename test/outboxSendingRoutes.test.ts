// The server side of the outbox `sending` mark (WP2-3): editing or deleting the
// entry a replay is posting answers 409 `outbox-sending` and leaves it intact;
// a crashed process's leftover mark is cleared only by a FRESH acquisition of
// the PR's lock, never by a request that reuses the held ledger.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { addEntry, loadOutbox, resetReplayForTests, saveOutbox } from "../src/outbox.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

const USER2 = { host: "github.com", userId: "U_user2", login: "user2" };

/** An empty page of one PR connection. */
const empty = (field: string): string =>
  JSON.stringify({
    data: {
      repository: { pullRequest: { [field]: { nodes: [], pageInfo: { hasNextPage: false } } } },
    },
  });

/** Marks the PR's first outbox entry `maybe-sent` on disk, as a process killed mid-post leaves it. */
const mark = (stateDirectory: string): void => {
  const outbox = loadOutbox("octo/smoke", 1, stateDirectory)!;
  outbox.entries[0]!.dispatch = "maybe-sent";
  saveOutbox(outbox, stateDirectory);
};

const start = async (t: TestContext, beforeStart: (stateDirectory: string) => void) => {
  t.after(() => resetReplayForTests());
  const cloneDir = initRepo(t, "purr-outbox-sending-");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base\nmore\n", "head commit");
  const account = fakeAccount({ login: "user1", userId: "U_user1" });
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account,
    beforeStart,
  });
  // The review payload each outbox write answers with.
  server.gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  server.gh.respondAlways("reviewThreads(", empty("reviewThreads"));
  server.gh.respondAlways("comments(first:", empty("comments"));
  server.gh.respondAlways("timelineItems(", empty("timelineItems"));
  const send = (method: string, tail: string, body: unknown): Promise<Response> =>
    fetch(`${server.pr}/${tail}`, {
      method,
      headers: { "content-type": "application/json", "x-purr-account": account.revision() },
      body: JSON.stringify(body),
    });
  return { server, send };
};

const codeOf = async (res: Response): Promise<unknown> => {
  const body: unknown = await res.json();
  return typeof body === "object" && body !== null && "code" in body ? body.code : undefined;
};

void test("editing or deleting the entry being posted answers 409 outbox-sending and keeps it", async (t) => {
  const { server, send } = await start(t, () => {});
  const posting = server.gh.respondWhenGated(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );
  // Adopting a legacy entry makes it user1's and starts its replay; hold the post at GitHub.
  const entryId = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "as queued" },
    undefined,
    server.stateDirectory,
  ).id;
  assert.equal((await send("POST", "outbox/adopt", { entryIds: [entryId] })).status, 200);
  await posting.reached();
  try {
    assert.equal(
      loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0]?.dispatch,
      "maybe-sent",
    );

    const edit = await send("PATCH", "review/conversation", {
      id: `local:${entryId}`,
      body: "a correction",
    });
    assert.equal(edit.status, 409);
    assert.equal(await codeOf(edit), "outbox-sending");
    const del = await send("DELETE", "review/conversation", { id: `local:${entryId}` });
    assert.equal(del.status, 409);
    assert.equal(await codeOf(del), "outbox-sending");

    const kept = loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0];
    assert.equal(kept?.kind === "conversation" ? kept.body : null, "as queued");
  } finally {
    posting.release();
  }
  for (let i = 0; i < 200 && loadOutbox("octo/smoke", 1, server.stateDirectory); i++) {
    // oxlint-disable-next-line no-await-in-loop -- polling the replay's removal
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null, "posted and removed");
});

void test("a leftover maybe-sent mark turns into indeterminate on a fresh acquisition, not on a held ledger", async (t) => {
  // user2 isn't signed in: the entry is held, so no replay re-marks or posts it.
  let entryId = "";
  const { server, send } = await start(t, (stateDirectory) => {
    entryId = addEntry(
      "octo/smoke",
      1,
      "PR_smoke1",
      { kind: "conversation", body: "left by a crash" },
      USER2,
      stateDirectory,
    ).id;
    mark(stateDirectory);
  });
  const dispatchOf = () => loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0]?.dispatch;

  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  assert.equal(
    dispatchOf(),
    "indeterminate",
    "the fresh acquisition settles the crash's mark to indeterminate",
  );

  // A mark met while this process holds the PR is not a crash's: the held ledger keeps it.
  mark(server.stateDirectory);
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  assert.equal(dispatchOf(), "maybe-sent");
  const discard = await send("POST", "outbox/discard", { entryIds: [entryId] });
  assert.equal(discard.status, 409);
  assert.equal(await codeOf(discard), "outbox-sending");
});

void test("an edit of a queued comment made from a body it no longer has answers 409 comment-changed", async (t) => {
  // Ownerless: held, so no replay posts it while the edits run.
  let entryId = "";
  const { server, send } = await start(t, (stateDirectory) => {
    entryId = addEntry(
      "octo/smoke",
      1,
      "PR_smoke1",
      { kind: "conversation", body: "- [x] a" },
      undefined,
      stateDirectory,
    ).id;
  });
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  const bodyOf = () => {
    const entry = loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0];
    return entry?.kind === "conversation" ? entry.body : null;
  };

  const stale = await send("PATCH", "review/conversation", {
    id: `local:${entryId}`,
    body: "- [x] b",
    base: "- [ ] a",
  });
  assert.equal(stale.status, 409);
  assert.equal(await codeOf(stale), "comment-changed");
  assert.equal(bodyOf(), "- [x] a");

  const fresh = await send("PATCH", "review/conversation", {
    id: `local:${entryId}`,
    body: "- [ ] a",
    base: "- [x] a",
  });
  assert.equal(fresh.status, 200, await fresh.clone().text());
  assert.equal(bodyOf(), "- [ ] a");
});
