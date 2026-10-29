import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { initRepo, commitFile, startPrServer } from "./helpers/prServer.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { loadOutbox } from "../src/outbox.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";

void test("route-level outbox with two hosts and identical repo/PR names: queue, display, edit, delete, replay", async (t) => {
  const sharedStateDir = tmpDir(t, "outbox-shared-state-");
  const previousState = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = sharedStateDir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previousState;
  });

  // Host 1: github.com
  const gh1 = fakeGitHub(t, { host: "github.com", login: "octocat" });
  const root1 = initRepo(t, "outbox-twohost-public-");
  const base1 = commitFile(root1, "a", "a", "base");
  const head1 = commitFile(root1, "a", "b", "head");
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 1, { repoPath: root1 });
  const s1 = await startPrServer(t, {
    repoDir: root1,
    baseOid: base1.oid,
    headOid: head1.oid,
    commits: [{ oid: head1.oid, headline: "head" }],
    gh: gh1,
    account: gh1.account,
    stateDirectory: sharedStateDir,
    cloneRemoteUrl: () =>
      execFileSync("git", ["-C", root1, "remote", "get-url", "origin"], {
        encoding: "utf8",
      }).trim(),
  });

  // Host 2: ghe.example
  const gh2 = fakeGitHub(t, { host: "ghe.example", login: "entuser" });
  const root2 = initRepo(t, "outbox-twohost-enterprise-");
  const base2 = commitFile(root2, "a", "a", "base");
  const head2 = commitFile(root2, "a", "b", "head");
  writeStateFile(storageRoot("state", "ghe.example"), "octo/smoke", 1, { repoPath: root2 });
  const s2 = await startPrServer(t, {
    repoDir: root2,
    baseOid: base2.oid,
    headOid: head2.oid,
    commits: [{ oid: head2.oid, headline: "head" }],
    gh: gh2,
    account: gh2.account,
    stateDirectory: sharedStateDir,
    cloneRemoteUrl: () =>
      execFileSync("git", ["-C", root2, "remote", "get-url", "origin"], {
        encoding: "utf8",
      }).trim(),
  });

  // Warm up sessions
  const op1 = await fetch(`${s1.pr}/session`);
  assert.equal(op1.status, 200);
  const op2 = await fetch(`${s2.pr}/session`);
  assert.equal(op2.status, 200);

  // Both go offline
  gh1.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  gh2.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));

  const headers1 = {
    "content-type": "application/json",
    "x-purr-account": gh1.account.revision(),
  };
  const headers2 = {
    "content-type": "application/json",
    "x-purr-account": gh2.account.revision(),
  };

  // 1. Queue drafts on both hosts
  const post1 = await fetch(`${s1.pr}/review/conversation`, {
    method: "POST",
    headers: headers1,
    body: JSON.stringify({ body: "Draft public" }),
  });
  assert.equal(post1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const post1Body = (await post1.json()) as { conversation?: Array<{ id: string; body: string }> };

  const post2 = await fetch(`${s2.pr}/review/conversation`, {
    method: "POST",
    headers: headers2,
    body: JSON.stringify({ body: "Draft enterprise" }),
  });
  assert.equal(post2.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const post2Body = (await post2.json()) as { conversation?: Array<{ id: string; body: string }> };

  // 2. Display: verify each host shows only its own draft
  assert.equal(post1Body.conversation?.length, 1);
  assert.equal(post1Body.conversation?.[0]?.body, "Draft public");

  assert.equal(
    post2Body.conversation?.length,
    1,
    "enterprise post response must display queued draft",
  );
  assert.equal(post2Body.conversation?.[0]?.body, "Draft enterprise");

  const rev1 = await fetch(`${s1.pr}/review`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rev1Body = (await rev1.json()) as { conversation?: Array<{ id: string; body: string }> };
  assert.equal(rev1Body.conversation?.length, 1);
  assert.equal(rev1Body.conversation?.[0]?.body, "Draft public");

  const rev2 = await fetch(`${s2.pr}/review`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rev2Body = (await rev2.json()) as { conversation?: Array<{ id: string; body: string }> };
  assert.equal(
    rev2Body.conversation?.length,
    1,
    "enterprise GET /review must display queued draft",
  );
  assert.equal(rev2Body.conversation?.[0]?.body, "Draft enterprise");

  const entCommentId = post2Body.conversation?.[0]?.id;
  assert.ok(entCommentId?.startsWith("local:"));

  // 3. Edit on enterprise host
  const patch2 = await fetch(`${s2.pr}/review/conversation`, {
    method: "PATCH",
    headers: headers2,
    body: JSON.stringify({ id: entCommentId, body: "Edited enterprise" }),
  });
  const patch2Text = await patch2.text();
  assert.equal(patch2.status, 200, `PATCH on enterprise local comment must succeed: ${patch2Text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const patch2Body = JSON.parse(patch2Text) as {
    conversation?: Array<{ id: string; body: string }>;
  };
  assert.equal(patch2Body.conversation?.[0]?.body, "Edited enterprise");

  // Verify public host was untouched by enterprise edit
  const rev1AfterEdit = await fetch(`${s1.pr}/review`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rev1AfterEditBody = (await rev1AfterEdit.json()) as {
    conversation?: Array<{ id: string; body: string }>;
  };
  assert.equal(rev1AfterEditBody.conversation?.[0]?.body, "Draft public");

  // 4. Delete on enterprise host
  const delete2 = await fetch(`${s2.pr}/review/conversation`, {
    method: "DELETE",
    headers: headers2,
    body: JSON.stringify({ id: entCommentId }),
  });
  assert.equal(delete2.status, 200, "DELETE on enterprise local comment must succeed");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const delete2Body = (await delete2.json()) as {
    conversation?: Array<{ id: string; body: string }>;
  };
  assert.equal(delete2Body.conversation?.length, 0, "enterprise outbox must now be empty");

  // Verify public host still has its draft
  const rev1AfterDelete = await fetch(`${s1.pr}/review`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rev1AfterDeleteBody = (await rev1AfterDelete.json()) as {
    conversation?: Array<{ id: string; body: string }>;
  };
  assert.equal(rev1AfterDeleteBody.conversation?.length, 1);
  assert.equal(rev1AfterDeleteBody.conversation?.[0]?.body, "Draft public");

  // 5. Replay public host
  gh1.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C_pub" } } } } }),
  );
  gh1.connectivity.reportGitHubSuccess();

  await new Promise((r) => setTimeout(r, 100));

  const gh1CommentRequests = gh1
    .requests()
    .filter((x) => JSON.stringify(x.body).includes("addComment"));
  assert.equal(gh1CommentRequests.length, 1, "public draft must replay to github.com");

  const gh2CommentRequests = gh2
    .requests()
    .filter((x) => JSON.stringify(x.body).includes("addComment"));
  assert.equal(gh2CommentRequests.length, 0, "zero replay requests must reach enterprise host");

  const outbox1 = loadOutbox("octo/smoke", 1, storageRoot("state", "github.com"));
  assert.equal(outbox1, null, "public outbox emptied after replay");
});
