// The session tells the client whether the viewer may edit the PR (GitHub's
// `PullRequest.viewerCanUpdate`): the description's Edit control and its task checkboxes are
// offered only then. Absent where the provider did not say (an older saved read, a local change).

import { test } from "node:test";
import assert from "node:assert/strict";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

for (const viewerCanUpdate of [true, false]) {
  void test(`the session carries viewerCanUpdate: ${viewerCanUpdate}`, async (t) => {
    const root = initRepo(t, "purr-viewer-can-update-");
    const base = commitFile(root, "file.txt", "line1\n", "base");
    const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
    const { pr, answerOpen } = await startPrServer(t, {
      repoDir: root,
      baseOid: base.oid,
      headOid: head.oid,
      commits: [{ oid: head.oid, headline: "head" }],
      viewerCanUpdate,
    });
    answerOpen();
    const res = await fetch(`${pr}/session`);
    assert.equal(res.status, 200);
    const session: unknown = await res.json();
    assert.ok(isRecord(session) && isRecord(session.pr));
    assert.equal(session.pr.viewerCanUpdate, viewerCanUpdate);
  });
}
