// A CLI process on a PR a purr window owns (review-revision spec §2.5): the
// TUI writes through the owning server, and nothing here saves the state file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, initRepo, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";
import { createPrOwners, OwnedElsewhereError, readOwner } from "../src/prOwners.ts";
import { tryLock } from "../src/prLock.ts";
import { ledgerForCli, openSessionFor } from "../src/review.ts";
import { ownerClient } from "../src/ownerClient.ts";
import { writeThroughOwner } from "../src/tui.ts";

const owned = async (t: import("node:test").TestContext) => {
  const repo = initRepo(t, "purr-tui-own-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  const file = join(server.stateDirectory, "octo__smoke__1.json");
  return { repo, base, head, server, file };
};

void test("the TUI's check on a PR a window owns goes through that window, and the TUI reads it back", async (t) => {
  const { repo, base, head, file } = await owned(t);
  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1);
  assert.equal(ledger.readOnly, true);
  const session = { ...sessionFor(repo, [base.oid, head.oid], ledger.state), ledger };
  const client = await ownerClient(readOwner("octo/smoke", 1), {
    owner: "octo",
    repo: "smoke",
    number: 1,
  });
  const answer = await writeThroughOwner(session, client, null, ["a.txt"], true);
  assert.ok(answer.views.some((v) => v.path === "a.txt" && v.reviewed));
  assert.ok(
    session.state.marks.some((m) => m.path === "a.txt"),
    "read back from the file",
  );
  const onDisk: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(typeof onDisk === "object" && onDisk !== null && "marks" in onDisk);
  assert.ok(Array.isArray(onDisk.marks) && onDisk.marks.length > 0, "the owner saved it");
});

void test("opening a PR a window owns from the CLI reads it and saves nothing", async (t) => {
  const { repo, head, file } = await owned(t);
  const before = readFileSync(file, "utf8");
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({
      id: "PR_smoke1",
      number: 1,
      title: "A new title",
      body: "",
      url: "https://github.com/octo/smoke/pull/1",
      author: { login: "author" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: head.oid,
      isDraft: false,
      state: "OPEN",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      commits: [
        {
          oid: head.oid,
          messageHeadline: "head",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "author" }],
        },
      ],
      files: [],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:09:00Z",
    }),
  );
  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1);
  const session = await openSessionFor({ repo: "octo/smoke", number: 1, dir: repo, ledger });
  assert.equal(session.ledger.readOnly, true);
  assert.equal(readFileSync(file, "utf8"), before, "the state file is untouched");
});

void test("an owner with no reachable server, or another process on its port, is not written through", async (t) => {
  const { server } = await owned(t);
  const owner = readOwner("octo/smoke", 1);
  assert.ok(owner?.port);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  await assert.rejects(ownerClient({ ...owner, port: null }, ref), OwnedElsewhereError);
  await assert.rejects(
    ownerClient({ ...owner, instance: "another-process" }, ref),
    OwnedElsewhereError,
  );
  assert.ok(await ownerClient(owner, ref));
  await server.close();
  assert.equal(readOwner("octo/smoke", 1), null, "a released PR's owner file is gone");
});
