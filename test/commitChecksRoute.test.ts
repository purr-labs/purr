import test from "node:test";
import assert from "node:assert/strict";
import type { CommitChecksPayload } from "@purr/api-types";
import { sessionsOf } from "../src/server.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

void test("GET commit-checks answers each commit's rollup; assigning session.commitChecks updates route without advancing ledger.revision", async (t) => {
  const root = initRepo(t, "purr-commit-checks-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const server = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sessionRes = await fetch(`${server.pr}/session`);
  assert.equal(sessionRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const sessionBody = (await sessionRes.json()) as { commits: { checks?: unknown }[] };
  assert.ok(sessionBody.commits.length > 0);
  for (const c of sessionBody.commits) {
    assert.equal(c.checks, undefined, "session payload carries no checks on commits");
  }

  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  const revBefore = session.ledger.revision;

  // Initial GET commit-checks has no rollups
  const initialRes = await fetch(`${server.pr}/commit-checks`);
  assert.equal(initialRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as CommitChecksPayload;
  assert.deepEqual(initialBody.checks, {});
  assert.equal(session.ledger.revision, revBefore);

  // Assign session.commitChecks with a passing check on c1
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes1 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes1.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody1 = (await afterRes1.json()) as CommitChecksPayload;
  assert.ok(afterBody1.checks[c1]);
  assert.equal(afterBody1.checks[c1].overall, "success");
  assert.equal(afterBody1.checks[c2], undefined);
  assert.equal(session.ledger.revision, revBefore, "revision did not change");

  // Re-assign session.commitChecks with failure on c1 and success on c2
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]],
    [c2, [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes2 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes2.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody2 = (await afterRes2.json()) as CommitChecksPayload;
  assert.ok(afterBody2.checks[c1]);
  assert.equal(afterBody2.checks[c1].overall, "failure");
  assert.ok(afterBody2.checks[c2]);
  assert.equal(afterBody2.checks[c2].overall, "success");
  assert.equal(session.ledger.revision, revBefore, "revision did not change");
});
