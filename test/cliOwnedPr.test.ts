// A CLI command (`purr status`, `purr sync`) on a PR a purr window owns
// (review-revision spec §2.5) reads the window's state and saves nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { tryLock } from "../src/prLock.ts";
import { ledgerForCli, openSessionFor } from "../src/review.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const owned = async (t: import("node:test").TestContext) => {
  const repo = initRepo(t, "purr-cli-own-");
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

void test("opening a PR a window owns from the CLI reads it and saves nothing", async (t) => {
  const { repo, head, file } = await owned(t);
  const before = readFileSync(file, "utf8");
  const gh = fakeGitHub(t);
  gh.respond(
    rawPrResponse({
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
  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1, "github.com");
  const session = await openSessionFor({
    capabilities: PROVIDER_COLUMNS.github,
    repo: "octo/smoke",
    number: 1,
    dir: repo,
    ledger,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.equal(session.ledger.readOnly, true);
  assert.equal(readFileSync(file, "utf8"), before, "the state file is untouched");
});
