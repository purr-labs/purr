import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";

import { createGitHubContext } from "../src/github.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { startPrServer, initRepo, commitFile } from "./helpers/prServer.ts";
import { pollerOf } from "../src/server.ts";
import { createAccount, AccountChangedError, type Principal } from "../src/account/account.ts";
import { fileFingerprintStore, type FingerprintStore } from "../src/account/fingerprints.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { listOutboxes } from "../src/outbox.ts";
import { openFixture, mergeBody, boxJson } from "./helpers/mergeRouteFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

const hangingFetch: typeof fetch = (_input, init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(init.signal?.reason ?? new Error("aborted"));
    });
  });

void test("startup with an unknown token through the REAL fetchGitHubTransport (injected fetch answering the viewer query) reaches signed-in", async (t) => {
  const tmp = tmpDir(t, "purr-acc-startup-");
  const storePath = join(tmp, "fingerprints.json");
  const fingerprints = fileFingerprintStore(storePath);

  let capturedUrl: string | undefined;
  let capturedAuth: string | null | undefined;
  let capturedBody: unknown;

  const stubFetch: typeof fetch = async (input, init) => {
    capturedUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    capturedAuth = headers.get("authorization");
    if (typeof init?.body === "string") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      capturedBody = JSON.parse(init.body) as unknown;
    }
    return new Response(
      JSON.stringify({
        data: {
          viewer: {
            id: "U_realviewer123",
            login: "octocat-real",
          },
        },
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const context = createGitHubContext({
    host: "github.com",
    hasPriorState: () => true, // an install from before identities: gh is read at boot
    readGhToken: async () => "gho_unknown_real_token_12345",
    fetch: stubFetch,
    fingerprints,
  });

  await context.account.ready;

  assert.equal(capturedUrl, "https://api.github.com/graphql");
  assert.equal(capturedAuth, "Bearer gho_unknown_real_token_12345");
  assert.deepEqual(capturedBody, {
    query: "query { viewer { id login }  rateLimit { cost remaining resetAt } }",
  });

  const state = context.account.state();
  assert.equal(state.kind, "signed-in");
  if (state.kind === "signed-in") {
    assert.equal(state.principal.login, "octocat-real");
    assert.equal(state.principal.userId, "U_realviewer123");
  }
  assert.equal(context.account.canWrite(), true);
});

void test("getViewer sends viewer { id login } with Bearer", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();

  gh.respondWhen("viewer { id login }", {
    status: 200,
    body: {
      data: {
        viewer: {
          id: "U_testviewer",
          login: "testviewer",
        },
      },
    },
  });

  const viewer = await gh.github.getViewer(lease);
  assert.deepEqual(viewer, { id: "U_testviewer", login: "testviewer" });

  const reqs = gh.requests();
  const viewerReq = reqs.find((r) => r.endpoint === "graphql");
  assert.ok(viewerReq, "viewer request was made over HTTP");
  assert.equal(viewerReq.method, "POST");
  assert.equal(viewerReq.endpoint, "graphql");
  assert.match(JSON.stringify(viewerReq.body), /viewer\s*\{\s*id\s+login\s*\}/);
});

void test("withLease(l) methods dispatch with generation l.generation and check currency", async (t) => {
  const root = tmpDir(t, "purr-acc-withlease-");
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/octo/current-repo.git",
  ]);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  const gh = fakeGitHub(t);
  const lease1 = await gh.account.lease();

  const clientWithLease1 = gh.github.withLease(lease1);

  // Call a lease-less method on the view that goes through HTTP GraphQL with a current lease: dispatches
  gh.respond(JSON.stringify({ data: { repository: { nameWithOwner: "octo/current-repo" } } }));
  const repo = await clientWithLease1.currentRepo();
  assert.equal(repo, "octo/current-repo");
  assert.equal(gh.requests().length, 1);

  // Switch account so lease1 becomes stale
  await gh.account.switchUser("token_gen2", { id: "U_gen2", login: "gen2user" });
  gh.account.advance(60_000);
  const lease2 = await gh.account.lease();
  assert.ok(lease2.generation > lease1.generation);
  assert.equal(gh.account.isCurrent(lease1), false);

  // With a stale lease, calling a lease-less method on clientWithLease1 must reject AccountChangedError and record no call
  const requestsBefore = gh.requests().length;
  await assert.rejects(async () => {
    await clientWithLease1.currentRepo();
  }, AccountChangedError);
  assert.equal(gh.requests().length, requestsBefore, "stale lease must not dispatch");

  // With a current lease, clientWithLease2 is served the cached repo: spec §5, the
  // repository a checkout belongs to is the same for every viewer.
  const clientWithLease2 = gh.github.withLease(lease2);
  const repo2 = await clientWithLease2.currentRepo();
  assert.equal(repo2, "octo/current-repo");
  assert.equal(gh.requests().length, requestsBefore, "cached answer survives the switch");
});

void test("cachedRepo survives an account change", async (t) => {
  const root = tmpDir(t, "purr-acc-cachedrepo-");
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/octo/r.git"]);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ data: { repository: { nameWithOwner: "octo/r" } } }));
  assert.equal(await gh.github.currentRepo(), "octo/r");
  assert.equal(gh.requests().length, 1);

  await gh.account.switchUser("token_other", { id: "U_other", login: "other" });
  gh.account.advance(60_000);
  await gh.account.lease();
  assert.equal(await gh.github.currentRepo(), "octo/r");
  assert.equal(gh.requests().length, 1, "the loader ran once");
});

void test("with verification failing (network), a foreground comment request answers 409 account-unverified and engine.requests() (HTTP) shows no mutation, and no outbox entry is written", async (t) => {
  const repoDir = initRepo(t, "purr-acc-unver-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2 modified\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];

  const gh = fakeGitHub(t);

  const unverifiedAccount = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "token_unverified",
    fetchViewer: async () => {
      throw new GitHubNetworkError("network failure connecting to github");
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });
  await unverifiedAccount.ready;
  assert.equal(unverifiedAccount.state().kind, "unverified");
  assert.equal(unverifiedAccount.canWrite(), false);

  const { server, stateDirectory, answerOpen } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
    account: unverifiedAccount,
  });

  answerOpen();
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no server address");

  // Open the session first so read-only PR setup is completed
  const openRes = await fetch(
    `http://127.0.0.1:${addr.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}/session`,
  );
  assert.equal(openRes.status, 200);

  const requestsBefore = gh.requests().length;

  const response = await fetch(
    `http://127.0.0.1:${addr.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}/review/comments`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": unverifiedAccount.revision(),
      },
      body: JSON.stringify({
        path: "file.txt",
        line: 2,
        side: "RIGHT",
        body: "unverified comment attempt",
      }),
    },
  );

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const json = (await response.json()) as { error?: string; code?: string };
  assert.equal(response.status, 409);
  assert.equal(json.code, "account-unverified");

  assert.equal(
    gh.requests().length,
    requestsBefore,
    "no HTTP dispatch of any kind after unverified write attempt",
  );

  const outboxes = listOutboxes(stateDirectory);
  assert.equal(outboxes.length, 0, "no outbox entry was written");
});

void test("a gated test switches the fake account between getPendingReview and the comment mutation in addPendingReviewComment → no mutation in either call log and the route answers 409 account-changed", async (t) => {
  const repoDir = initRepo(t, "purr-acc-switch-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2 modified\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];

  const gh = fakeGitHub(t);

  const { server, answerOpen, ref, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });

  answerOpen();
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);
  await pollerOf(server)!.settled(ref);

  // Gate getPendingReview: when called, switch the account
  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: { nodes: [] },
          },
        },
      },
    }),
  );

  const commentPromise = fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": gh.account.revision(),
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      side: "RIGHT",
      body: "comment during account switch",
    }),
  });

  await gate.reached();

  const requestsAtGate = gh.requests().length;
  assert.equal(gh.requests()[0]?.generation, 1);

  // Switch the account while in flight
  await gh.account.switchUser("token_switched_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();

  const response = await commentPromise;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const json = (await response.json()) as { error?: string; code?: string };
  assert.equal(response.status, 409);
  assert.equal(json.code, "account-changed");

  assert.equal(gh.requests().length, requestsAtGate, "zero new HTTP dispatches after gate release");
});

void test("AccountChangedError from mergeAsync → route answers 409 account-changed, submitted.json outcome rejected, and next merge not refused with outcome_unknown", async (t) => {
  const { pr, headOid, gh } = await openFixture(t, { sleep: async () => {} });

  // Gate the mergeBoxFor read during POST /merge
  const gate = gh.respondWhenGated("viewerMergeHeadlineText", boxJson(headOid));

  const mergePromise = fetch(`${pr}/merge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": gh.account.revision(),
    },
    body: JSON.stringify(mergeBody(headOid)),
  });

  await gate.reached();

  // Switch account so the lease captured by startMerge becomes stale before mergeAsync dispatches
  await gh.account.switchUser("token_switched_merge", { id: "U_switched", login: "switched" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();

  const response = await mergePromise;
  assert.equal(response.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const jsonResp = (await response.json()) as { error?: string; code?: string };
  assert.equal(jsonResp.code, "account-changed");

  // Verify submitted.json recorded outcome "rejected"
  const stateDir = process.env.PURR_STATE_DIR ?? "";
  const opDirs = readdirSync(join(stateDir, "merge-ops", "octo__smoke__1"));
  assert.equal(opDirs.length, 1);
  const submittedRaw = readFileSync(
    join(stateDir, "merge-ops", "octo__smoke__1", opDirs[0]!, "submitted.json"),
    "utf8",
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const submitted = JSON.parse(submittedRaw) as { outcome: string };
  assert.equal(submitted.outcome, "rejected");

  // The next merge is not refused with outcome_unknown
  gh.respondWhen("viewerMergeHeadlineText", boxJson(headOid));
  const nextRes = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": gh.account.revision(),
    },
    body: JSON.stringify(mergeBody(headOid)),
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const nextJson = (await nextRes.json()) as { error?: string; code?: string };
  assert.notEqual(nextJson.code, "outcome_unknown");
});

void test("black-holed network during viewer verification times out and leaves account unverified", async (t) => {
  const tmp = tmpDir(t, "purr-timeout-int-");
  const storePath = join(tmp, "fingerprints.json");
  const fingerprints = fileFingerprintStore(storePath);

  const context = createGitHubContext({
    host: "github.com",
    hasPriorState: () => true, // an install from before identities: gh is read at boot
    readGhToken: async () => "token_hanging",
    fetch: hangingFetch,
    fingerprints,
    viewerTimeoutMs: 50,
  });

  const start = Date.now();
  await context.account.ready;
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 2_000, `ready resolved promptly after timeout (${elapsed}ms)`);
  assert.equal(context.account.state().kind, "unverified");
  assert.equal(context.account.canWrite(), false);
});
