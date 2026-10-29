// A CLI process on a PR a purr window owns (review-revision spec §2.5): the
// TUI writes through the owning server, and nothing here saves the state file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, initRepo, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { createPrOwners, OwnedElsewhereError, readOwner } from "../src/prOwners.ts";
import { tryLock } from "../src/prLock.ts";
import { ledgerForCli, openSessionFor } from "../src/review.ts";
import { ownerClient } from "../src/ownerClient.ts";
import { applyRedraw, redrawState, writeThroughOwner } from "../src/tui.ts";
import { setWhitespaceMode } from "../src/whitespaceMode.ts";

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
  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1);
  const session = await openSessionFor({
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

void test("after the state file changes to hidden, the next redraw's counts exclude a whitespace-only file", async (t) => {
  const repo = initRepo(t, "purr-tui-ws-");
  commitFile(repo, "real.txt", "1\n", "base");
  writeFileSync(join(repo, "ws.txt"), "a\n  b\n");
  execFileSync("git", ["-C", repo, "add", "ws.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "add ws.txt"]);
  const baseOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  writeFileSync(join(repo, "real.txt"), "2\n");
  writeFileSync(join(repo, "ws.txt"), "a\n    b\n");
  execFileSync("git", ["-C", repo, "add", "real.txt", "ws.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "modify files"]);
  const headOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "modify files" }],
  });
  t.after(async () => {
    await setWhitespaceMode("shown", server.stateDirectory);
  });
  await setWhitespaceMode("shown", server.stateDirectory);

  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1);
  const session = { ...sessionFor(repo, [baseOid, headOid], ledger.state), ledger };

  // Initial redraw in shown mode counts both files
  const first = await redrawState(session);
  assert.equal(first.mode, "shown");
  assert.equal(first.summary.total, 2);
  assert.equal(first.commits[0]?.fileCount, 2);

  // State file changes to hidden
  await setWhitespaceMode("hidden", server.stateDirectory);

  // Next redraw's counts exclude the whitespace-only file
  const next = await redrawState(session);
  assert.equal(next.mode, "hidden");
  assert.equal(next.summary.total, 1);
  assert.equal(next.commits[0]?.fileCount, 1);
});

void test("after the persisted mode flips to hidden, the next redraw's headFiles carry the new mode's verdicts", async (t) => {
  const repo = initRepo(t, "purr-tui-headfiles-");
  commitFile(repo, "real.txt", "1\n", "base");
  writeFileSync(join(repo, "ws.txt"), "a\n  b\n");
  execFileSync("git", ["-C", repo, "add", "ws.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "add ws.txt"]);
  const baseOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  writeFileSync(join(repo, "real.txt"), "2\n");
  writeFileSync(join(repo, "ws.txt"), "a\n    b\n");
  execFileSync("git", ["-C", repo, "add", "real.txt", "ws.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "modify files"]);
  const headOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "modify files" }],
  });
  t.after(async () => {
    await setWhitespaceMode("shown", server.stateDirectory);
  });
  await setWhitespaceMode("shown", server.stateDirectory);

  const ledger = await ledgerForCli(createPrOwners({ tryLock }), "octo/smoke", 1);
  const session = { ...sessionFor(repo, [baseOid, headOid], ledger.state), ledger };

  // Initial redraw in shown mode
  const first = await redrawState(session);
  assert.equal(first.mode, "shown");
  const firstWs = first.headFiles.find((f) => f.path === "ws.txt");
  assert.ok(firstWs);
  assert.equal(firstWs.nothingToReview, undefined);

  // State file changes to hidden
  await setWhitespaceMode("hidden", server.stateDirectory);

  // Next redraw's headFiles carry hidden mode verdicts
  const next = await redrawState(session);
  assert.equal(next.mode, "hidden");
  const nextWs = next.headFiles.find((f) => f.path === "ws.txt");
  assert.ok(nextWs);
  assert.equal(nextWs.nothingToReview, true);
  const nextReal = next.headFiles.find((f) => f.path === "real.txt");
  assert.ok(nextReal);
  assert.equal(nextReal.nothingToReview, undefined);
});

void test("TUI redraw catches errors and reports the message rather than throwing", async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  const badSession = { repo: "bad/repo", dir: "/nonexistent/dir" } as unknown as Parameters<
    typeof applyRedraw
  >[0];
  let reported = "";
  await applyRedraw(
    badSession,
    () => {},
    (msg) => {
      reported = msg;
    },
  );
  assert.ok(reported.length > 0, "caught error and reported message");
});
