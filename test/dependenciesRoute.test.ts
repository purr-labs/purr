import { test } from "node:test";
import assert from "node:assert/strict";
import type { DependencyChangesPayload } from "@purr/api-types";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

void test("GET dependencies lists the head scope's added dependencies; dependency-insight validates", async (t) => {
  const root = initRepo(t, "purr-pkg-route-");
  const base = commitFile(root, "package.json", '{"name":"r","dependencies":{}}\n', "base");
  const head = commitFile(
    root,
    "package.json",
    '{\n  "name": "r",\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n',
    "add",
  );
  const calls: unknown[] = [];
  const insight = {
    insight: async (q: unknown) => (calls.push(q), { name: "left-pad" }),
  };
  const { pr } = await startPrServer(t, {
    // oxlint-disable-next-line no-unsafe-type-assertion -- partial fake service
    insight: insight as never,
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [
      { oid: base.oid, headline: "base" },
      { oid: head.oid, headline: "add" },
    ],
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    files: [{ path: "package.json", additions: 5, deletions: 1 }],
  });
  const res = await fetch(`${pr}/dependencies?scope=head`);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const payload = (await res.json()) as DependencyChangesPayload;
  assert.deepEqual(
    payload.items.map((i) => [i.path, i.line, i.declaredAs, i.change]),
    [["package.json", 4, "left-pad", "added"]],
  );
  // The route passes the query (and fresh=1) to the service verbatim.
  const ok = await fetch(
    `${pr}/dependency-insight?ecosystem=npm&name=left-pad&version=1.3.0&range=%5E1.3.0&fresh=1`,
  );
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual(calls, [
    { ecosystem: "npm", name: "left-pad", version: "1.3.0", range: "^1.3.0", fresh: true },
  ]);
  // Validation runs in the route (validateInsightQuery) before the service is called.
  const bad = await fetch(`${pr}/dependency-insight?ecosystem=npm&name=..%2Fx&version=&range=*`);
  assert.equal(bad.status, 400);
  assert.equal(calls.length, 1);

  // previousVersion reaches service as previousVersion, and absent params are absent keys
  const prevOk = await fetch(
    `${pr}/dependency-insight?ecosystem=npm&name=left-pad&version=1.3.0&range=%5E1.3.0&previousVersion=4.17.20`,
  );
  assert.equal(prevOk.status, 200);
  assert.deepEqual(calls[1], {
    ecosystem: "npm",
    name: "left-pad",
    version: "1.3.0",
    range: "^1.3.0",
    previousVersion: "4.17.20",
  });

  // previousVersion validation rejects invalid semver with 400 and does not call service
  const prevBad = await fetch(
    `${pr}/dependency-insight?ecosystem=npm&name=left-pad&version=1.3.0&range=%5E1.3.0&previousVersion=not-a-version`,
  );
  assert.equal(prevBad.status, 400);
  assert.equal(calls.length, 2);

  // pin reaches service
  const pin = "sha256:" + "a".repeat(64);
  const pinOk = await fetch(
    `${pr}/dependency-insight?ecosystem=docker&name=docker.io/library/node&version=20&range=20&pin=${pin}`,
  );
  assert.equal(pinOk.status, 200);
  assert.deepEqual(calls[2], {
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "20",
    range: "20",
    pin,
  });
});
