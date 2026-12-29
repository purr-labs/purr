// `o/r#1` on two hosts is two PRs: what this process keeps for one (its Undo, its write queue, its
// lease, what it owes GitHub) is never the other's. A server whose account is on another host
// than github.com keeps all of it under its own host.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type { MarkBatchResponse, UndoResult } from "@purr/api-types";

import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import type { GitHubSession } from "../src/review.ts";
import { prepareTransaction, resetForTests as resetUndo, undoTop } from "../src/reviewUndo.ts";
import { reviewKey, serialized, viewedKey } from "../src/reviewWrites.ts";
import { refFromLegacyKey } from "../src/providers/github/prKeys.ts";
import { sessionIdentitiesOf } from "../src/server.ts";
import { createViewedSync } from "../src/viewedSync.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { githubKey } from "./helpers/changeKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { answerReviews, answerRoutingByDefault, eventually } from "./helpers/multiAccountServer.ts";
import {
  commitFile,
  initRepo,
  postJson,
  sessionFor,
  siblingPrUrl,
  startPrServer,
} from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";

const DOTCOM = "github.com";
const GHE = "ghe.example";
const HOSTS = [DOTCOM, GHE] as const;

/** One registry over a state directory of this test's own, its Undo stacks empty. */
const registry = (t: TestContext): { owners: PrOwners; stateDir: string } => {
  const stateDir = tmpDir(t, "purr-host-isolation-");
  withEnv(t, { PURR_STATE_DIR: stateDir });
  resetUndo();
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  return { owners, stateDir };
};

/** `octo/smoke#1`'s session on `host`, served from its ledger there. */
const sessionOn = async (
  t: TestContext,
  owners: PrOwners,
  host: string,
): Promise<GitHubSession> => {
  const root = initRepo(t, "purr-host-isolation-repo-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const ledger = await owners.forHost(host).acquire("octo/smoke", 1);
  return { ...sessionFor(root, [base.oid], ledger.state), state: ledger.state, ledger };
};

/** Publishes a transaction labelled `label` on `session`'s ledger. */
const act = async (session: GitHubSession, label: string): Promise<void> => {
  const entry = prepareTransaction(
    { marks: [], acks: [] },
    // oxlint-disable-next-line no-unsafe-type-assertion -- a record only its id is read of
    { marks: [{ id: label }], acks: [] } as unknown as Parameters<typeof prepareTransaction>[1],
    { label, location: { scope: "head", path: "a.ts" } },
  );
  assert.ok(entry);
  await session.ledger.publish({ undo: { kind: "push", entry } });
};

void test("closing o/r#1 on one host keeps the other host's undo stack", async (t) => {
  const { owners } = registry(t);
  const dotcom = await sessionOn(t, owners, DOTCOM);
  const ghe = await sessionOn(t, owners, GHE);
  await act(dotcom, "on github.com");
  assert.equal(undoTop(reviewKey(ghe)), null);
  await act(ghe, "on ghe");
  assert.equal(undoTop(reviewKey(dotcom))?.label, "on github.com");

  await owners.forHost(DOTCOM).release({ owner: "octo", repo: "smoke", number: 1 });
  assert.equal(undoTop(reviewKey(dotcom)), null, "its stack goes with its ownership");
  assert.equal(undoTop(reviewKey(ghe))?.label, "on ghe");
});

void test("writes on o/r#1 of two hosts do not wait for each other", async (t) => {
  const { owners } = registry(t);
  const dotcom = await sessionOn(t, owners, DOTCOM);
  const ghe = await sessionOn(t, owners, GHE);
  const done: string[] = [];
  const held = Promise.withResolvers<void>();
  const first = serialized(dotcom, async () => {
    await held.promise;
    done.push("github.com, first");
  });
  const second = serialized(dotcom, async () => void done.push("github.com, second"));
  const other = serialized(ghe, async () => void done.push("ghe"));
  try {
    await eventually(() => done.length > 0, "the other host's write, with this one's held");
  } finally {
    held.resolve();
    await Promise.all([first, second, other]);
  }
  assert.deepEqual(done, ["ghe", "github.com, first", "github.com, second"]);
});

void test("owed Viewed records keep today's file names", async (t) => {
  const { owners, stateDir } = registry(t);
  for (const host of HOSTS) {
    const { account, github } = fakeGitHub(t, {
      host,
      settings: createInMemorySettingsStore({
        mode: { source: "gh" },
        activeUserId: "U_octocat",
        identities: [ghIdentity("octocat")],
      }),
    });
    await account.ready;
    const session = await sessionOn(t, owners, host);
    const sync = createViewedSync({
      github,
      owns: (key) => {
        const ref = refFromLegacyKey(key);
        return ref !== null && owners.forHost(host).holds(ref);
      },
    });
    t.after(() => sync.stop());
    await sync.pushViewedChanges(
      viewedKey(session),
      viewedTarget("PR_1"),
      [{ path: "a.ts", reviewed: false }],
      () => Promise.reject(new Error("offline")),
    );
  }
  const records = (dir: string): string[] =>
    readdirSync(dir).filter((name) => name.endsWith(".viewed.json"));
  assert.deepEqual(records(stateDir), ["octo__smoke__1.viewed.json"]);
  assert.deepEqual(records(join(stateDir, GHE)), ["octo__smoke__1.viewed.json"]);
});

/** A server whose account is on ghe.example, with `octo/smoke#1` served there. */
const enterpriseServer = async (t: TestContext, prefix: string) => {
  withEnv(t, { PURR_VIEWED_DEBOUNCE_MS: "0" });
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh = fakeGitHub(t, {
    host: GHE,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    }),
  });
  const owners = createPrOwners();
  const origin = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim();
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    account: gh.account,
    owners,
    cloneRemoteUrl: () => origin,
    // Its own: each test's repository is another origin of the same clone.
    cacheDirectory: tmpDir(t, `${prefix}cache-`),
  });
  answerReviews(gh);
  answerRoutingByDefault(gh);
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "file.txt", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondAlways("$input: MarkFileAsViewedInput!", "{}");
  const toggle = async (reviewed: boolean): Promise<MarkBatchResponse> => {
    const res = await postJson(`${s.pr}/reviewed`, {
      path: "file.txt",
      commit: "head",
      reviewed,
      expectedHead: head.oid,
    });
    assert.equal(res.status, 200, await res.clone().text());
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    return (await res.json()) as MarkBatchResponse;
  };
  return { s, gh, owners, toggle };
};

void test("on an Enterprise server, a window leases that host's PR", async (t) => {
  const { s, owners } = await enterpriseServer(t, "purr-ghe-lease-");
  const show = async (seq: number, numbers: number[]): Promise<void> => {
    const res = await fetch(`${s.base}/api/presence`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        window: "w1",
        seq,
        prs: numbers.map((number) => builtLocator(GHE, { owner: "octo", repo: "smoke", number })),
      }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  // PR 2's tab asks who it acts as, which binds the PR; no session is opened.
  assert.equal((await fetch(`${siblingPrUrl(s.pr, 2)}/acting`)).status, 200);
  await show(1, [1, 2]);
  assert.equal(owners.leased(githubKey("octo/smoke#1", GHE)), true);
  assert.equal(owners.leased(githubKey("octo/smoke#1", DOTCOM)), false);
  const bound = (): number[] | undefined =>
    sessionIdentitiesOf(s.server)
      ?.retained()
      .bound.map(({ number }) => number);
  assert.deepEqual(bound(), [2], "a PR a window shows keeps its binding");
  await show(2, []);
  assert.equal(owners.leased(githubKey("octo/smoke#1", GHE)), false);
  assert.deepEqual(bound(), []);
});

void test("on an Enterprise server, an unmark it refuses is owed in that host's place", async (t) => {
  const { s, gh, owners, toggle } = await enterpriseServer(t, "purr-ghe-viewed-");
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  assert.equal(owners.holds(githubKey("octo/smoke#1", GHE)), true);
  assert.equal(owners.holds(githubKey("octo/smoke#1", DOTCOM)), false);
  await toggle(true);
  gh.respondWhen("$input: UnmarkFileAsViewedInput!", { status: 502, body: "bad gateway" });
  await toggle(false);
  const record = join(s.stateDirectory, GHE, "octo__smoke__1.viewed.json");
  await eventually(() => existsSync(record), "the unmark is owed on disk");
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
    version: 2,
    owner: "U_octocat",
    paths: ["file.txt"],
  });
  assert.equal(existsSync(join(s.stateDirectory, "octo__smoke__1.viewed.json")), false);
});

void test("on an Enterprise server, a repository read uses the working directory only as that host's clone", async (t) => {
  const { s } = await enterpriseServer(t, "purr-ghe-cwd-");
  const clone = initRepo(t, "purr-ghe-cwd-clone-");
  const { oid } = commitFile(clone, "file.txt", "line1\n", "base");
  const cwd = process.cwd();
  process.chdir(clone);
  t.after(() => process.chdir(cwd));
  // Another repository than the served PR's: only the working directory can answer.
  const read = async (host: string): Promise<number> => {
    builderGit("remote", "set-url", "origin", `https://${host}/octo/elsewhere.git`);
    return (await fetch(`${s.base}/api/hosts/${GHE}/repos/octo/elsewhere/commits/${oid}`)).status;
  };
  assert.equal(await read(GHE), 200);
  assert.notEqual(await read(DOTCOM), 200);
});

void test("on an Enterprise server, Undo is offered and works", async (t) => {
  const { s, toggle } = await enterpriseServer(t, "purr-ghe-undo-");
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  const { transactionId, undoTop: offered } = await toggle(true);
  assert.ok(transactionId);
  assert.equal(offered?.id, transactionId);
  assert.equal(undoTop(githubKey("octo/smoke#1", GHE))?.id, transactionId);
  assert.equal(undoTop(githubKey("octo/smoke#1", DOTCOM)), null);
  const res = await postJson(`${s.pr}/review/undo`, { transactionId });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undone = (await res.json()) as UndoResult;
  assert.equal(undone.undone, true);
  assert.equal(undone.undoTop, null);
});
