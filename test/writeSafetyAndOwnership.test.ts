// Regression tests for write-safety & session-ownership fences (Group 1: 1a-1g).

import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { ReviewPayload } from "@purr/api-types";
import { AccountChangedError, SignedOutError } from "../src/account/account.ts";
import { AccountNotWritableError } from "../src/githubTransport.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createSessionBindings } from "../src/identityContexts.ts";
import {
  addEntry,
  loadOutbox,
  mergeOutbox,
  removeEntries,
  replayOutbox,
  toLocalId,
  updateEntryBody,
  OutboxSendingError,
  type ReplayDeps,
} from "../src/outbox.ts";
import { outboxStoreFor } from "../src/server.ts";
import * as store from "../src/state.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const asOctocat = { userId: "U_octocat" };
// The identities as requests name them: by identity key.
const octocatKey = builtIdentityKey("github.com", asOctocat.userId);
const hubotKey = builtIdentityKey("github.com", asHubot.userId);

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
  return ((await response.json()) as { code?: unknown }).code;
};

const emptyReviewPayload = (): ReviewPayload => ({
  threads: [],
  conversation: [],
  timeline: [],
  pending: null,
  heldOutbox: [],
  offline: false,
  stamp: { epoch: 1, revision: 1 },
});

/* -------------------------------------------------------------------- 1a */

void test("1a: GET .../session does not migrate legacy local drafts while unrouted fallback stands, then migrates after answering", async (t) => {
  const { gh, pr } = await startWith(t, "ws-1a-", { others: [hubot] });

  let pendingCreates = 0;
  gh.respondAlways("addPullRequestReview", () => {
    pendingCreates += 1;
    return JSON.stringify({
      data: {
        addPullRequestReview: {
          pullRequestReview: { id: "PRR_migrated", body: "Legacy summary" },
        },
      },
    });
  });

  // Seed legacy local drafts into the PR state file before opening.
  const seeded = store.load("octo/smoke", 1, "github.com");
  const legacyState: Record<string, unknown> = {
    ...seeded,
    reviewBody: "Legacy summary",
    drafts: [
      {
        id: "d-1",
        path: "file.txt",
        line: 2,
        side: "RIGHT",
        body: "legacy line note",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- legacy pre-native-reviews shape
  store.save("octo/smoke", 1, legacyState as unknown as store.ReviewState, "github.com");

  // Direct GET .../session with two identities and no acting/routing (unrouted fallback)
  // must NOT upload legacy drafts to GitHub.
  const firstOpen = await fetch(`${pr}/session`);
  assert.equal(firstOpen.status, 200);
  assert.equal(pendingCreates, 0, "unrouted fallback open must not migrate local drafts");
  assert.ok(
    store.legacyLocalDrafts(store.load("octo/smoke", 1, "github.com")),
    "legacy local drafts remain on disk",
  );

  // Answer/confirm the tab's identity via PUT .../acting -> concrete, no notice.
  const acting = await fetch(`${pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityKey: octocatKey }),
  });
  assert.equal(acting.status, 200);
  assert.equal(pendingCreates, 0, "PUT .../acting itself posts nothing to GitHub");

  // Next GET .../session sees confirmed identity and migrates the legacy drafts once.
  const confirmedOpen = await fetch(`${pr}/session`, {
    headers: { "x-purr-identity": octocatKey },
  });
  assert.equal(confirmedOpen.status, 200);
  assert.equal(pendingCreates, 1, "legacy drafts migrate once identity is confirmed");
  assert.equal(
    store.legacyLocalDrafts(store.load("octo/smoke", 1, "github.com")),
    null,
    "legacy drafts cleared after migration",
  );
});

/* -------------------------------------------------------------------- 1b */

void test("1b: every GitHub-mutating PR route is held by unanswered notice, while local routes are exempt", async (t) => {
  const { pr, head } = await startWith(t, "ws-1b-", { others: [hubot] });

  // Trigger a re-route notice by asking GET .../acting for an unknown/unusable identity.
  const actingRes = await fetch(`${pr}/acting`, {
    headers: { "x-purr-identity": builtIdentityKey("github.com", "U_gone") },
  });
  assert.equal(actingRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
  const acting = (await actingRes.json()) as {
    identityKey: string;
    revision: string;
    notice: unknown;
  };
  assert.ok(acting.notice !== null, "expected an unanswered notice");

  const headers = {
    "content-type": "application/json",
    "x-purr-account": acting.revision,
    "x-purr-identity": acting.identityKey,
  };

  const gatedRequests: readonly [method: string, path: string, body: unknown][] = [
    ["POST", "review/comments", { body: "hi" }],
    ["PATCH", "review/comments", { id: "c1", body: "edited" }],
    ["DELETE", "review/comments", { id: "c1" }],
    ["POST", "review/replies", { threadId: "t1", body: "reply" }],
    ["POST", "review/resolve", { threadId: "t1" }],
    ["POST", "review/unresolve", { threadId: "t1" }],
    ["POST", "review/reactions", { subjectId: "c1", content: "THUMBS_UP" }],
    ["POST", "review/body", { body: "draft" }],
    ["POST", "review/submit", { event: "COMMENT" }],
    ["DELETE", "review", {}],
    ["POST", "review/conversation", { body: "conv" }],
    ["PATCH", "review/conversation", { id: "c1", body: "edited" }],
    ["DELETE", "review/conversation", { id: "c1" }],
    ["PATCH", "review/reviews", { id: "r1", body: "edited" }],
    ["PATCH", "review/description", { body: "desc", base: "" }],
    ["POST", "outbox/adopt", { entryIds: ["missing"] }],
    ["POST", "merge", { method: "MERGE", expectedHeadOid: head.oid }],
    ["POST", "merge/delete-branch", {}],
    ["POST", "merge/enable-auto", { method: "MERGE", expectedHeadOid: head.oid }],
    ["POST", "merge/disable-auto", {}],
    ["POST", "merge/dequeue", {}],
    ["POST", "merge/update-branch", { expectedHeadOid: head.oid, method: "MERGE" }],
    ["POST", "merge/rebase-stack", { pin: "pin-1" }],
    ["POST", "review/reviewers/request", { logins: ["hubot"] }],
    ["POST", "review/reviewers", { logins: ["hubot"] }],
    ["DELETE", "review/reviewers", { login: "hubot" }],
    ["POST", "review/assignees", { logins: ["hubot"] }],
    ["DELETE", "review/assignees", { login: "hubot" }],
  ];

  for (const [method, path, body] of gatedRequests) {
    const res = await fetch(`${pr}/${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 409, `${method} ${path} should be 409`);
    assert.equal(
      await codeOf(res),
      "identity-unanswered",
      `${method} ${path} should return identity-unanswered`,
    );
  }

  // Local-only mutations (outbox/discard, merge/ack) are NOT held by identity-unanswered.
  const discardRes = await fetch(`${pr}/outbox/discard`, {
    method: "POST",
    headers,
    body: JSON.stringify({ entryIds: ["missing"] }),
  });
  assert.notEqual(
    await codeOf(discardRes),
    "identity-unanswered",
    "POST outbox/discard is local and must not be held by identity-unanswered",
  );

  const ackRes = await fetch(`${pr}/merge/ack`, {
    method: "POST",
    headers,
    body: JSON.stringify({ opId: "op-1", revision: "rev-1" }),
  });
  assert.equal(ackRes.status, 204, "POST merge/ack is local and must not be held");
});

/* -------------------------------------------------------------------- 1c */

void test("1c: POST .../merge/ack enforces X-Purr-Account revision and X-Purr-Identity", async (t) => {
  const { pr, identities } = await startWith(t, "ws-1c-", { others: [hubot] });
  const octoRev = identities.default.account.revision();

  // Bind PR to octocat first via acting.
  const acting = await fetch(`${pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityKey: octocatKey }),
  });
  assert.equal(acting.status, 200);

  // Missing X-Purr-Account -> 400 account-revision-required
  const missing = await fetch(`${pr}/merge/ack`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-identity": octocatKey },
    body: JSON.stringify({ opId: "op-1", revision: "rev-1" }),
  });
  assert.equal(missing.status, 400);
  assert.equal(await codeOf(missing), "account-revision-required");

  // Stale X-Purr-Account -> 409 account-changed
  const stale = await fetch(`${pr}/merge/ack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": "stale-rev",
      "x-purr-identity": octocatKey,
    },
    body: JSON.stringify({ opId: "op-1", revision: "rev-1" }),
  });
  assert.equal(stale.status, 409);
  assert.equal(await codeOf(stale), "account-changed");

  // Wrong X-Purr-Identity -> 409 identity-changed
  const wrongId = await fetch(`${pr}/merge/ack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": octoRev,
      "x-purr-identity": hubotKey,
    },
    body: JSON.stringify({ opId: "op-1", revision: "rev-1" }),
  });
  assert.equal(wrongId.status, 409);
  assert.equal(await codeOf(wrongId), "identity-changed");

  // Valid headers -> reaches mergeService.ack (204)
  const valid = await fetch(`${pr}/merge/ack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": octoRev,
      "x-purr-identity": octocatKey,
    },
    body: JSON.stringify({ opId: "op-1", revision: "rev-1" }),
  });
  assert.equal(valid.status, 204);
});

/* -------------------------------------------------------------------- 1d */

void test("1d: adoptDescription aborts when tab switches identity mid-request", async (t) => {
  const { gh, pr, head, sessions } = await startWith(t, "ws-1d-desc-", { others: [hubot] });
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  answerBuildAs(gh, 1, head.oid, "hubot");

  // Bind and open as octocat.
  assert.equal(
    (
      await fetch(`${pr}/acting`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityKey: octocatKey }),
      })
    ).status,
    200,
  );
  assert.equal(
    (await fetch(`${pr}/session`, { headers: { "x-purr-identity": octocatKey } })).status,
    200,
  );

  // Gate octocat's getPullRequestBody so we can switch the tab to hubot mid-request.
  const gate = gh.respondWhenGated(
    "query PullRequestBody",
    JSON.stringify({ data: { node: { body: "from octo read" } } }),
    { as: "octocat" },
  );

  const descReq = fetch(`${pr}/review/description`, {
    headers: { "x-purr-identity": octocatKey },
  });
  await gate.reached();

  // Switch the tab to hubot and open hubot's session while octocat's GET description is in flight.
  assert.equal(
    (
      await fetch(`${pr}/acting`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-purr-identity": octocatKey,
        },
        body: JSON.stringify({ identityKey: hubotKey }),
      })
    ).status,
    200,
  );
  const hubotOpen = await fetch(`${pr}/session`, {
    headers: { "x-purr-identity": hubotKey },
  });
  assert.equal(hubotOpen.status, 200, await hubotOpen.text());
  const hubotBodyBefore = sessions.peek(ref)?.pr.body;

  gate.release();
  const descRes = await descReq;
  assert.equal(descRes.status, 409, "stale identity adoptDescription must abort with 409");
  assert.equal(await codeOf(descRes), "account-changed");

  // Hubot's session body must remain untouched.
  const hubotSession = sessions.peek(ref);
  assert.ok(hubotSession);
  assert.equal(hubotSession.pr.body, hubotBodyBefore);
});

void test("1d: acknowledgeAndReadReview does not return another identity's pending review after mid-write rebind", async (t) => {
  const { gh, pr, head, identities } = await startWith(t, "ws-1d-ack-", { others: [hubot] });
  answerBuildAs(gh, 1, head.oid, "hubot");
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [
                {
                  id: "PRR_octo",
                  state: "PENDING",
                  body: "octo private draft",
                  submittedAt: null,
                  url: "https://github.com/octo/smoke/pull/1#pullrequestreview-1",
                  author: { login: "octocat" },
                },
              ],
            },
          },
        },
      },
    }),
    { as: "octocat" },
  );
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: {
              nodes: [
                {
                  id: "PRR_hubot",
                  state: "PENDING",
                  body: "hubot SECRET draft",
                  submittedAt: null,
                  url: "https://github.com/octo/smoke/pull/1#pullrequestreview-2",
                  author: { login: "hubot" },
                },
              ],
            },
          },
        },
      },
    }),
    { as: "hubot" },
  );

  // Bind and open as octocat.
  assert.equal(
    (
      await fetch(`${pr}/acting`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityKey: octocatKey }),
      })
    ).status,
    200,
  );
  assert.equal(
    (await fetch(`${pr}/session`, { headers: { "x-purr-identity": octocatKey } })).status,
    200,
  );

  // Gate octocat's addComment mutation so we can rebind the tab to hubot mid-mutation.
  const gate = gh.respondWhenGated(
    "addComment",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "IC_1" } } } } }),
    { as: "octocat" },
  );

  const postReq = fetch(`${pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": identities.default.account.revision(),
      "x-purr-identity": octocatKey,
    },
    body: JSON.stringify({ body: "hello from octo" }),
  });
  await gate.reached();

  // Switch the tab to hubot and open hubot's session while octocat's write is in flight.
  assert.equal(
    (
      await fetch(`${pr}/acting`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-purr-identity": octocatKey,
        },
        body: JSON.stringify({ identityKey: hubotKey }),
      })
    ).status,
    200,
  );
  const hubotOpen = await fetch(`${pr}/session`, {
    headers: { "x-purr-identity": hubotKey },
  });
  assert.equal(hubotOpen.status, 200, await hubotOpen.text());

  gate.release();
  const postRes = await postReq;
  assert.equal(postRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test boundary
  const payload = (await postRes.json()) as ReviewPayload;
  assert.equal(
    payload.pending?.body,
    "octo private draft",
    "must return octocat's own pending review, never hubot's secret draft",
  );
});

/* -------------------------------------------------------------------- 1e */

void test("1e: migrateDefault does not silently rebind a concrete binding when default was signed-out", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const left: string[] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref) => left.push(`${ref.owner}/${ref.repo}#${ref.number}`),
  });
  const ref = { owner: "octo", repo: "smoke", number: 1 };

  // Concrete binding to octocat (served on default).
  await bindings.resolve(ref, asOctocat);
  assert.deepEqual(bindings.identityOf(ref), asOctocat);

  // Default becomes signed out, then switches active identity to hubot.
  const lease = await gh.account.lease();
  await gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(gh.account.state().kind, "signed-out");
  await gh.account.activateIdentity(hubot.userId);

  // migrateDefault(null) (wasServing === null because default was signed out)
  // must keep the concrete binding on octocat and move it off default!
  const moved = bindings.migrateDefault(null);
  assert.equal(moved.length, 1);
  assert.deepEqual(
    bindings.identityOf(ref),
    asOctocat,
    "concrete binding must not be silently rebound to hubot",
  );
  assert.deepEqual(left, ["octo/smoke#1"]);
});

/* -------------------------------------------------------------------- 1f */

void test("1f: outbox prevents cross-identity edits/deletes, writes 0600, aborts cleanly on auth errors, and preserves concurrent edits", async (t) => {
  const storeDir = tmpDir(t, "outbox-1f-");
  const octo = { host: "github.com", userId: "U_octocat", login: "octocat" };
  const bot = { host: "github.com", userId: "U_hubot", login: "hubot" };

  const entry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "octo offline comment" },
    octo,
    storeDir,
  );

  // File permissions should be 0600 (on POSIX).
  const mode = statSync(join(storeDir, "octo__smoke__1.outbox.json")).mode & 0o777;
  assert.equal(mode, 0o600, "outbox file must be written with mode 0600");

  // mergeOutbox as hubot must mark octocat's queued entry non-editable & non-deletable.
  const loaded = loadOutbox("octo/smoke", 1, storeDir);
  const signedIn = {
    has: (id: { userId: string }) => id.userId === "U_octocat" || id.userId === "U_hubot",
  };
  const mergedAsHubot = mergeOutbox(emptyReviewPayload(), loaded, bot, signedIn);
  assert.equal(mergedAsHubot.conversation.length, 1);
  assert.equal(mergedAsHubot.conversation[0]!.ownerLogin, "octocat");
  assert.equal(mergedAsHubot.conversation[0]!.viewerCanUpdate, false);
  assert.equal(mergedAsHubot.conversation[0]!.viewerCanDelete, false);

  // mergeOutbox as octocat marks own entry editable & deletable.
  const mergedAsOcto = mergeOutbox(emptyReviewPayload(), loaded, octo, signedIn);
  assert.equal(mergedAsOcto.conversation[0]!.viewerCanUpdate, true);
  assert.equal(mergedAsOcto.conversation[0]!.viewerCanDelete, true);

  // updateEntryBody & removeEntries refuse when currentPrincipal != owner.
  assert.equal(
    updateEntryBody(
      { repo: "octo/smoke", number: 1, changeId: "PR_smoke1" },
      entry.id,
      "hijacked by hubot",
      storeDir,
      bot,
    ),
    false,
  );
  assert.equal(
    removeEntries(
      { repo: "octo/smoke", number: 1, changeId: "PR_smoke1" },
      [entry.id],
      storeDir,
      bot,
    ),
    0,
  );
  const firstEntry = loadOutbox("octo/smoke", 1, storeDir)?.entries[0];
  assert.equal(firstEntry?.kind === "conversation" ? firstEntry.body : "", "octo offline comment");

  // replayOutbox must NOT stamp syncError on AccountChangedError / SignedOutError / AccountNotWritableError.
  for (const authErr of [
    new AccountChangedError("account changed"),
    new SignedOutError("signed out"),
    new AccountNotWritableError("not writable"),
  ]) {
    const deps: ReplayDeps = {
      addReviewComment: async () => {},
      addSingleComment: async () => {},
      replyToThread: async () => {},
      addConversationComment: async () => {
        throw authErr;
      },
    };
    const res = await replayOutbox(loadOutbox("octo/smoke", 1, storeDir)!, deps, octo, storeDir);
    assert.equal(res.aborted, true, `must abort cleanly on ${authErr.name}`);
    assert.equal(res.failed, 0);
    assert.equal(
      loadOutbox("octo/smoke", 1, storeDir)?.entries[0]?.syncError,
      undefined,
      `must not taint syncError on ${authErr.name}`,
    );
  }

  // An edit while the entry's own post is in flight is refused, never lost; once the post
  // fails, the entry is editable again, and the edit clears the failure.
  const editDeps: ReplayDeps = {
    addReviewComment: async () => {},
    addSingleComment: async () => {},
    replyToThread: async () => {},
    addConversationComment: async () => {
      assert.throws(
        () =>
          updateEntryBody(
            { repo: "octo/smoke", number: 1, changeId: "PR_smoke1" },
            entry.id,
            "fixed body",
            storeDir,
            octo,
          ),
        OutboxSendingError,
      );
      throw new Error("old body rejected by GitHub");
    },
  };
  await replayOutbox(loadOutbox("octo/smoke", 1, storeDir)!, editDeps, octo, storeDir);
  const afterFailure = loadOutbox("octo/smoke", 1, storeDir)?.entries[0];
  assert.equal(
    afterFailure?.kind === "conversation" ? afterFailure.body : "",
    "octo offline comment",
  );
  assert.match(afterFailure?.syncError ?? "", /old body rejected/);
  assert.equal(
    updateEntryBody(
      { repo: "octo/smoke", number: 1, changeId: "PR_smoke1" },
      entry.id,
      "fixed body",
      storeDir,
      octo,
    ),
    true,
  );
  const afterEdit = loadOutbox("octo/smoke", 1, storeDir)?.entries[0];
  assert.equal(afterEdit?.kind === "conversation" ? afterEdit.body : "", "fixed body");
  assert.equal(afterEdit?.syncError, undefined);
});

void test("1f: server rejects cross-identity outbox edit/delete and invalidates review after replay", async (t) => {
  const { gh, pr, identities, sessions } = await startWith(t, "ws-1f-srv-", {
    others: [hubot],
  });
  const ref = { owner: "octo", repo: "smoke", number: 1 };

  // Bind and open as hubot.
  assert.equal(
    (
      await fetch(`${pr}/acting`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityKey: hubotKey }),
      })
    ).status,
    200,
  );
  const hubotOpen = await fetch(`${pr}/session`, {
    headers: { "x-purr-identity": hubotKey },
  });
  assert.equal(hubotOpen.status, 200, await hubotOpen.text());
  const hubotCtx = identities.contextFor(asHubot);
  const storeDir = outboxStoreFor(hubotCtx.account.host().host);

  // Queue an entry owned by octocat.
  const octoEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "octo's queued text" },
    { host: "github.com", userId: "U_octocat", login: "octocat" },
    storeDir,
  );

  // Hubot attempting to edit or delete octocat's queued entry must be rejected (400).
  const editRes = await fetch(`${pr}/review/conversation`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-purr-account": hubotCtx.account.revision(),
      "x-purr-identity": hubotKey,
    },
    body: JSON.stringify({ id: toLocalId(octoEntry.id), body: "tampered" }),
  });
  assert.equal(editRes.status, 400);
  const still = loadOutbox("octo/smoke", 1, storeDir)?.entries[0];
  assert.equal(still?.kind === "conversation" ? still.body : "", "octo's queued text");

  const delRes = await fetch(`${pr}/review/conversation`, {
    method: "DELETE",
    headers: {
      "content-type": "application/json",
      "x-purr-account": hubotCtx.account.revision(),
      "x-purr-identity": hubotKey,
    },
    body: JSON.stringify({ id: toLocalId(octoEntry.id) }),
  });
  assert.equal(delRes.status, 400);
  assert.equal(loadOutbox("octo/smoke", 1, storeDir)?.entries.length, 1);

  // Now queue a legacy entry, adopt as hubot, and verify replay marks the open session stale!
  const legacyEntry = addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "legacy comment" },
    undefined,
    storeDir,
  );
  gh.respondWhen(
    "addComment",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "IC_replayed" } } } } }),
    { as: "hubot" },
  );
  const entryBefore = sessions.peekEntry(ref);
  assert.ok(entryBefore);
  entryBefore.reviewPayloadStale = false;
  const staleGenBefore = entryBefore.reviewStaleGen;

  const adoptRes = await fetch(`${pr}/outbox/adopt`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": hubotCtx.account.revision(),
      "x-purr-identity": hubotKey,
    },
    body: JSON.stringify({ entryIds: [legacyEntry.id] }),
  });
  assert.equal(adoptRes.status, 200);
  await eventually(() => {
    const out = loadOutbox("octo/smoke", 1, storeDir);
    return !out?.entries.some((e) => e.id === legacyEntry.id);
  }, "adopted entry replayed");
  assert.ok(
    entryBefore.reviewStaleGen > staleGenBefore,
    "replay must bump reviewStaleGen on open session",
  );
});

/* -------------------------------------------------------------------- 1g */

void test("1g: the retired /api/asset-proxy leases from no identity, the PR's pinned one included", async (t) => {
  const { pr } = await startWith(t, "ws-1g-", { others: [hubot] });
  const baseUrl = new URL(pr).origin;

  const origFetch = globalThis.fetch;
  const assetFetches: (string | null)[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.startsWith("https://github.com/user-attachments/assets/")) {
      assetFetches.push(new Headers(init?.headers).get("authorization"));
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return origFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  // Bind octo/smoke#1 to hubot (pinned identity, NOT default octocat).
  assert.equal(
    (
      await origFetch(`${pr}/acting`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityKey: hubotKey }),
      })
    ).status,
    200,
  );
  assert.equal(
    (await origFetch(`${pr}/session`, { headers: { "x-purr-identity": hubotKey } })).status,
    200,
  );

  const asset = encodeURIComponent("https://github.com/user-attachments/assets/pinned-shot");
  const prLocator = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });
  // Every form the page once used: the PR's locator, the PR's pinned identity alone, both.
  for (const [query, headers] of [
    [`url=${asset}&pr=${encodeURIComponent(prLocator)}`, {}],
    [`url=${asset}`, { "x-purr-identity": hubotKey }],
    [`url=${asset}&pr=${encodeURIComponent(prLocator)}`, { "x-purr-identity": hubotKey }],
  ] as const) {
    const res = await origFetch(`${baseUrl}/api/asset-proxy?${query}`, { headers });
    assert.equal(res.status, 410, query);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    assert.equal(((await res.json()) as { code?: string }).code, "retired");
  }
  assert.deepEqual(assetFetches, [], "no asset is read, as the pinned identity or any other");
});
