// Every Undo outcome answers from one stamped read (review-revision spec §2.3, §2.4).
import test from "node:test";
import assert from "node:assert/strict";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { sessionsOf } from "../src/server.ts";
import { undoReviewWrite } from "../src/reviewWrites.ts";
import { resetForTests } from "../src/reviewUndo.ts";
import { resolutionOf, resolvedHeadScope } from "../src/scopeResolver.ts";

void test("empty Undo must read summary and identity from the session at its stamp", async (t) => {
  resetForTests();
  const root = initRepo(t, "purr-undo-empty-stamp-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  await fetch(`${srv.pr}/session`);
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const c2 = commitFile(root, "b.ts", "b\n", "c2");
  const ledger = session.ledger;
  const next = {
    ...session,
    head: c2.oid,
    pr: {
      ...session.pr,
      commits: [...session.pr.commits, { oid: c2.oid, messageHeadline: "c2" }],
    },
  };
  const undo = undoReviewWrite(session);
  await Promise.resolve();
  await ledger.publish({ install: () => ledger.replace(next) });
  const answer = await undo;
  assert.equal(answer.identities.head, resolutionOf(resolvedHeadScope(next)));
});

void test("unsafe Undo must stamp its summary read, not the earlier stack clear", async (t) => {
  resetForTests();
  const root = initRepo(t, "purr-undo-unsafe-stamp-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const before = (await beforeRes.json()) as { head: string };
  await (
    await fetch(`${srv.pr}/reviewed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "a.ts", reviewed: true, expectedHead: before.head }),
    })
  ).json();
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const ledger = session.ledger;
  const fields = {
    marks: session.state.marks,
    acks: session.state.acks,
    names: session.state.names,
  };
  await ledger.publish({ fields: { marks: [] } });
  const publish = ledger.publish.bind(ledger);
  ledger.publish = async (change) => {
    const answer = await publish(change);
    if (change.undo?.kind === "clear") {
      ledger.publish = publish;
      await publish({ fields });
    }
    return answer;
  };
  const answer = await undoReviewWrite(session);
  assert.equal(answer.summary.reviewed === 1 ? answer.at : -1, ledger.revision);
});
