// A PR opened by a name its repository no longer has: another repository took the name, so a
// rebuild finds the PR in its new place and the session names that one, while what this process
// holds for the PR (its ledger, its files) stays under the name it was opened by.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { MarkBatchResponse, UndoResult } from "@purr/api-types";

import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { withEnv } from "./helpers/env.ts";
import { sessionsOf } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { answerReviews, eventually } from "./helpers/multiAccountServer.ts";
import { commitFile, initRepo, postJson, startPrServer } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** GitHub's Viewed flags for the PR's two files, both `state`. */
const viewedAnswer = (state: "VIEWED" | "UNVIEWED"): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          files: {
            nodes: ["file.txt", "other.txt"].map((path) => ({ path, viewerViewedState: state })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });

/** A server with `octo/smoke#1` open, then rebuilt after its repository became `octo/renamed`. */
const openedThenRenamed = async (t: TestContext, prefix: string) => {
  withEnv(t, { PURR_VIEWED_DEBOUNCE_MS: "0" });
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const first = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const head = commitFile(root, "other.txt", "other\n", "other");
  const origin = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim();
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [
      { oid: first.oid, headline: "head" },
      { oid: head.oid, headline: "other" },
    ],
    gh: fakeGitHub(t, {
      settings: createInMemorySettingsStore({
        mode: { source: "gh" },
        activeUserId: "U_octocat",
        identities: [ghIdentity("octocat", { confirmed: true })],
      }),
    }),
    // The repository's clone under its new name.
    cloneRemoteUrl: () => origin,
    // Its own: each test's repository is another origin of the same clone.
    cacheDirectory: tmpDir(t, `${prefix}cache-`),
  });
  const s = { ...started, head };
  answerReviews(s.gh);
  s.gh.respondAlways("viewerViewedState", viewedAnswer("UNVIEWED"));
  s.gh.respondAlways("$input: MarkFileAsViewedInput!", "{}");
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());

  const answerOf = (id: string): string =>
    rawPrResponse({
      id,
      number: 1,
      title: "PR 1",
      body: "",
      url: "https://github.com/octo/renamed/pull/1",
      author: { login: "author" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: s.head.oid,
      isDraft: false,
      state: "OPEN",
      additions: 2,
      deletions: 0,
      changedFiles: 2,
      commits: [
        { oid: first.oid, messageHeadline: "head" },
        { oid: head.oid, messageHeadline: "other" },
      ],
      files: ["file.txt", "other.txt"].map((path) => ({ path, additions: 1, deletions: 0 })),
      updatedAt: "2026-09-01T00:09:00Z",
    });
  s.gh.respondAlways(
    "node(id:",
    JSON.stringify({
      data: { node: { number: 1, repository: { nameWithOwner: "octo/renamed" } } },
    }),
  );
  /** Refresh: the old name answers another repository's PR, so the PR is read where it is now. */
  const refresh = async (): Promise<void> => {
    s.gh.respondWhen("query PurrPullRequest(", answerOf("PR_other"));
    s.gh.respondWhen("query PurrPullRequest(", answerOf("PR_smoke1"));
    const res = await fetch(`${s.pr}/refresh`, { method: "POST" });
    assert.equal(res.status, 200, await res.text());
    assert.equal(sessionsOf(s.server)?.peek(s.ref)?.repo, "octo/renamed");
  };
  await refresh();
  return { s, refresh };
};

void test("a review write made after the PR's repository was renamed can be undone", async (t) => {
  const { s } = await openedThenRenamed(t, "purr-renamed-undo-");
  const wrote = await postJson(`${s.pr}/reviewed`, {
    path: "file.txt",
    commit: "head",
    reviewed: true,
    expectedHead: s.head.oid,
  });
  assert.equal(wrote.status, 200, await wrote.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { transactionId, undoTop } = (await wrote.json()) as MarkBatchResponse;
  assert.ok(transactionId);
  assert.equal(undoTop?.id, transactionId, "the write's own answer offers its Undo");
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const session = (await (await fetch(`${s.pr}/session`)).json()) as {
    undoTop: { id: string } | null;
  };
  assert.equal(session.undoTop?.id, transactionId, "and so does the session");

  const undone = await postJson(`${s.pr}/review/undo`, { transactionId });
  assert.equal(undone.status, 200, await undone.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const answer = (await undone.json()) as UndoResult;
  assert.equal(answer.undoTop, null);
  assert.deepEqual(sessionsOf(s.server)?.peek(s.ref)?.state.marks, []);
});

void test("an unmark GitHub has not taken stands after the PR's repository was renamed", async (t) => {
  const { s, refresh } = await openedThenRenamed(t, "purr-renamed-viewed-");
  const toggle = async (reviewed: boolean): Promise<void> => {
    const res = await postJson(`${s.pr}/reviewed`, {
      path: "file.txt",
      commit: "head",
      reviewed,
      expectedHead: s.head.oid,
    });
    assert.equal(res.status, 200, await res.text());
  };
  const stateDir = process.env.PURR_STATE_DIR ?? "";
  const record = join(stateDir, "octo__smoke__1.viewed.json");
  await toggle(true);
  await s.gh.idle();
  // GitHub refuses the unmark, so it goes on showing the file Viewed; the other file was marked
  // Viewed there.
  s.gh.respondWhen("$input: UnmarkFileAsViewedInput!", { status: 502, body: "bad gateway" });
  s.gh.respondAlways("viewerViewedState", viewedAnswer("VIEWED"));
  await toggle(false);
  await eventually(() => existsSync(record), "the unmark is owed on disk");
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
    version: 2,
    owner: "U_octocat",
    paths: ["file.txt"],
  });

  s.gh.respondAlways("$input: UnmarkFileAsViewedInput!", "{}");
  await refresh();
  const reviewed = (): (string | undefined)[] =>
    (sessionsOf(s.server)?.peek(s.ref)?.state.marks ?? []).map((mark) => mark.path);
  // One import takes both files or leaves one: with the other file's in, it has decided.
  await eventually(() => reviewed().includes("other.txt"), "GitHub's Viewed flags are imported");
  assert.deepEqual(reviewed(), ["other.txt"]);
  await eventually(() => !existsSync(record), "the owed unmark is sent");
});

void test("a repository's reads are served from a clone whose origin has its other name", async (t) => {
  const { s } = await openedThenRenamed(t, "purr-renamed-reads-");
  const saved = initRepo(t, "purr-renamed-reads-clone-");
  const { oid } = commitFile(saved, "kept.txt", "line1\n", "base");
  const readAs = async (dir: string, origin: string | null): Promise<number> => {
    if (origin === null) execFileSync("git", ["-C", dir, "remote", "remove", "origin"]);
    else execFileSync("git", ["-C", dir, "config", "remote.origin.url", origin]);
    return (await fetch(`${s.base}/api/hosts/github.com/repos/octo/before/commits/${oid}`)).status;
  };
  const origins = ["https://github.com/octo/after.git", "git@github.com:octo/after.git", null];

  // The reader's own clone, its origin set to the new name since the PR was opened.
  const state = join(process.env.PURR_STATE_DIR ?? "", "octo__before__1.json");
  writeFileSync(state, JSON.stringify({ repo: "octo/before", pr: 1, repoPath: saved }));
  for (const origin of origins) assert.equal(await readAs(saved, origin), 200, `saved, ${origin}`);
  rmSync(state);

  const slot = cloneDirFor({ host: "github.com", owner: "octo", repo: "before" });
  execFileSync("git", ["clone", "-q", "--bare", saved, slot]);
  for (const origin of origins) assert.equal(await readAs(slot, origin), 200, `slot, ${origin}`);
});
