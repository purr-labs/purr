// End-to-end coverage for the own-mutation-vs-independent-poll race
// (adversarial review, finding 2): `beginOwnMutation` must be up for the
// WHOLE mutation — from before the mutating `gh` process spawns, not just
// during `acknowledgeOwnUpdate`'s own refetch afterward — so a scheduled
// poll tick that fires while the mutation's own `gh` call is still in
// flight (and would otherwise observe the change GitHub already applied)
// never gets diffed into a spurious event.
//
// Real timers throughout (see activityRoute.test.ts's note on why fake
// timers + a live HTTP server proved unreliable): a genuinely slow fake `gh`
// for the mutation call, and a fast poll interval, so a real concurrent tick
// reliably lands inside the mutation's own window.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import type { Server } from "node:http";

import { startServer } from "../src/server.ts";
import { createGitHubContext } from "../src/github.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import type { Principal } from "../src/account/account.ts";
import { createMergeOpStore } from "../src/mergeOps.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { MergeReadPayload, PrActivityPayload } from "@purr/api-types";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

/** The smoke PR's locator, as `/api/activity` is asked by and keys its answer by. */
const SMOKE_LOCATOR = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });

const createTestGitHubContext = (opts: {
  markerPath: string;
  headOid: string;
  mutationMs?: number;
  getMs?: number;
  markOnPut?: boolean;
}) => {
  const token = "token_race";
  const store = new Map<string, Principal>([
    [fingerprint(token), { host: "github.com", userId: "U_octocat", login: "octocat" }],
  ]);
  const fingerprints = {
    get: (fp: string) => store.get(fp) ?? null,
    set: (fp: string, p: Principal) => {
      store.set(fp, p);
    },
  };

  const openPr = prJson(opts.headOid, []);
  const reviewerChangedPr = prJson(opts.headOid, [{ __typename: "User", login: "alice" }]);
  const mergedPr = rawPrResponse({
    ...JSON.parse(flatPrJson(opts.headOid, [])),
    state: "MERGED",
    mergedAt: "2026-09-02T12:00:00Z",
    mergedBy: { login: "smoke" },
    mergeCommit: { oid: "f".repeat(40) },
    closedAt: "2026-09-02T12:00:00Z",
    updatedAt: "2026-09-02T12:00:00Z",
  });
  const box = JSON.stringify({
    data: {
      repository: {
        id: "R_1",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: "PR_1",
          number: 1,
          state: "OPEN",
          isDraft: false,
          headRefOid: opts.headOid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_1" },
          baseRepository: { id: "R_1" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          stackEntry: null,
          stack: null,
        },
      },
    },
  });

  const inProcessFetch: typeof fetch = async (url, init) => {
    const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";

    if (method === "PUT" && target.includes("merge-async")) {
      if (opts.markOnPut) {
        writeFileSync(opts.markerPath, "");
      }
      if (opts.mutationMs) {
        await new Promise((resolve) => setTimeout(resolve, opts.mutationMs));
      }
      return new Response(JSON.stringify({ status: "pending", details: { uuid: "u-race" } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }

    if (
      method === "GET" &&
      (target.includes("merge-async/u-race") || target.includes("merge-async/u-other"))
    ) {
      if (opts.getMs) {
        await new Promise((resolve) => setTimeout(resolve, opts.getMs));
      }
      return new Response(JSON.stringify({ status: "merged", details: { sha: "f".repeat(40) } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (target.endsWith("/graphql")) {
      if (body.includes("viewerMergeHeadlineText")) {
        return new Response(box, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (body.includes("... on PullRequest") || body.includes("node(id:")) {
        return new Response(
          JSON.stringify({
            data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.includes("user(login:")) {
        return new Response(JSON.stringify({ data: { user: { id: "U_alice" } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (body.includes("requestReviews")) {
        writeFileSync(opts.markerPath, "");
        if (opts.mutationMs) {
          await new Promise((resolve) => setTimeout(resolve, opts.mutationMs));
        }
        return new Response(
          JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_1" } } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.includes("mergePullRequest")) {
        writeFileSync(opts.markerPath, "");
        if (opts.mutationMs) {
          await new Promise((resolve) => setTimeout(resolve, opts.mutationMs));
        }
        return new Response(
          JSON.stringify({
            data: {
              mergePullRequest: {
                pullRequest: {
                  id: "PR_1",
                  state: "MERGED",
                  mergedAt: "2026-09-02T12:00:00Z",
                  mergeCommit: { oid: "f".repeat(40) },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.includes("PurrPullRequest") || body.includes("PurrPullRequestStatus")) {
        const applied = existsSync(opts.markerPath);
        const changed = opts.markOnPut !== undefined ? mergedPr : reviewerChangedPr;
        return new Response(applied ? changed : openPr, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };

  return createGitHubContext({
    host: "github.com",
    readGhToken: async () => token,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    }),
    fingerprints,
    fetch: inProcessFetch,
  });
};

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepo = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const flatPrJson = (headOid: string, reviewRequests: unknown[]): string =>
  JSON.stringify({
    id: "PR_1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "pr change",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    reviewDecision: "",
    statusCheckRollup: [],
    reviewRequests,
    latestReviews: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

const prJson = (headOid: string, reviewRequests: unknown[]): string =>
  rawPrResponse(flatPrJson(headOid, reviewRequests));

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("a poll tick firing WHILE the mutation's own gh call is still in flight never logs a spurious event", async (t) => {
  const root = tmpDir(t, "purr-own-mutation-race-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const markerPath = join(root, "applied");

  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  // Fast enough that several ticks fire during the mutation's ~200ms sleep.
  process.env.PURR_POLL_INTERVAL_MS = "30";
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepo(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });
  const MUTATION_MS = 250;

  const ghCtx = createTestGitHubContext({ markerPath, headOid, mutationMs: MUTATION_MS });
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: ghCtx.github,
    connectivity: ghCtx.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;

  // Session open: the marker doesn't exist yet, so this sees the baseline
  // (no reviewRequests) and tracks the PR — starting the poller's own ticks.
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  // Fire the mutation. The fake's requestReviews handler creates the marker at the
  // start of its sleep, simulating GitHub having applied the mutation before our own
  // gh process's response comes back. While it sleeps for MUTATION_MS, the poller's
  // 30ms ticks fire concurrently on the SAME event loop and see the applied state.
  const mutationStart = Date.now();
  const requested = await fetch(`${pr}/review/reviewers`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": ghCtx.account.revision() },
    body: JSON.stringify({ login: "alice" }),
  });
  const mutationElapsed = Date.now() - mutationStart;
  assert.equal(requested.status, 200);
  // Sanity: the mutation really did take about as long as the fake gh's
  // sleep — confirming ticks had a real window to race into.
  assert.ok(
    mutationElapsed >= MUTATION_MS - 20,
    `mutation returned too fast (${mutationElapsed}ms)`,
  );

  const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(SMOKE_LOCATOR)}`);
  const body = await json<Record<string, PrActivityPayload>>(activity);
  const events = body[SMOKE_LOCATOR]?.events ?? [];
  // Under Task 5, typed events (such as review requests) are never withheld or purged;
  // only generic activity is withheld during a mutation window.
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "review_requested");
  assert.equal(events[0]?.login, "alice");

  // The mutation's OWN acknowledge still correctly reconciled the poller's
  // view to the applied state (via GET checks, not the activity ring).
  const checks = await fetch(`${pr}/checks`);
  const checksBody = await json<{ review: { reviewers: { login: string }[] } }>(checks);
  assert.deepEqual(
    checksBody.review.reviewers.map((r) => r.login),
    ["alice"],
  );
});

void test("a poll tick during a MERGE never logs a spurious OPEN→MERGED state event", async (t) => {
  // Finding 5: `withOwnMutation` around the merge route was untested. Removing the
  // wrapper leaves the poller's own ticks — which see GitHub's already-applied
  // MERGED state while purr's own mutation is still sleeping — diffing it as
  // upstream drift, which toasts and tab-dots the user for their own merge. Same
  // real-timers, fast-poll construction as the reviewer-request case above,
  // because fake timers plus a live HTTP server proved unreliable here.
  const root = tmpDir(t, "purr-merge-race-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const markerPath = join(root, "merged");

  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  const previousNoMerge = process.env.PURR_NO_MERGE;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    if (previousNoMerge === undefined) delete process.env.PURR_NO_MERGE;
    else process.env.PURR_NO_MERGE = previousNoMerge;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepo(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });
  const MUTATION_MS = 250;

  const ghCtx = createTestGitHubContext({
    markerPath,
    headOid,
    mutationMs: MUTATION_MS,
    markOnPut: true,
  });
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: ghCtx.github,
    connectivity: ghCtx.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;

  // Session open on the still-OPEN PR: this tracks it and starts the ticks.
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  // The marker is NOT pre-flipped: the fake writes it the instant the merge mutation
  // arrives, so `pr view` flips to MERGED mid-mutation rather than before the gate
  // read. Pre-flipping it modelled a different situation entirely — someone ELSE
  // having merged the PR before purr looked — where a state event is legitimate
  // upstream activity and `withOwnMutation` is not supposed to suppress it.
  assert.equal(existsSync(markerPath), false);

  // The pin the box offers for a plain merge — what a client would confirm.
  const read = await fetch(`${pr}/merge`);
  const pin = (await json<MergeReadPayload>(read)).box?.startActions.find(
    (offer) => offer.action === "merge",
  )?.pin;
  const started = Date.now();
  const merged = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": ghCtx.account.revision() },
    body: JSON.stringify({
      action: "merge",
      pin,
      clientToken: "tok-race",
      method: "SQUASH",
      expectedHeadOid: headOid,
      commitHeadline: "pr change (#1)",
      commitBody: "",
      deleteBranch: false,
    }),
  });
  const elapsed = Date.now() - started;
  assert.equal(merged.status, 200);
  // Sanity: the mutation really did take about as long as the fake's sleep, so the
  // ticks had a genuine window to race into rather than this passing vacuously.
  assert.ok(elapsed >= MUTATION_MS - 20, `merge returned too fast (${elapsed}ms)`);

  const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(SMOKE_LOCATOR)}`);
  const body = await json<Record<string, PrActivityPayload>>(activity);
  const events = body[SMOKE_LOCATOR]?.events ?? [];
  assert.deepEqual(
    events.filter((event) => event.type === "state"),
    [],
    `purr toasted the user for their own merge: ${JSON.stringify(events)}`,
  );
  // And the observation DID land — so the empty ring above means the diff was
  // suppressed, not that nothing was seen.
  assert.equal(body[SMOKE_LOCATOR]?.prState, "MERGED");
});

/** Starts a server on the scratch PR with the merge fake installed; opens its session. */
const mergeRaceFixture = async (
  t: import("node:test").TestContext,
  options: { mutationMs: number; getMs: number; markOnPut: boolean },
) => {
  const root = tmpDir(t, "purr-merge-race-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const markerPath = join(root, "merged");
  const previous = {
    state: process.env.PURR_STATE_DIR,
    interval: process.env.PURR_POLL_INTERVAL_MS,
    noMerge: process.env.PURR_NO_MERGE,
  };
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previous.state;
    process.env.PURR_POLL_INTERVAL_MS = previous.interval;
    if (previous.noMerge === undefined) delete process.env.PURR_NO_MERGE;
    else process.env.PURR_NO_MERGE = previous.noMerge;
    resetConnectivity();
  });
  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ collapsed: [], notes: [], repoPath: cloneDir }),
  );
  const ghCtx = createTestGitHubContext({
    markerPath,
    headOid,
    mutationMs: options.mutationMs,
    getMs: options.getMs,
    markOnPut: options.markOnPut,
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: ghCtx.github,
    connectivity: ghCtx.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const stateEvents = async () => {
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(SMOKE_LOCATOR)}`);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    return {
      events: (body[SMOKE_LOCATOR]?.events ?? []).filter((event) => event.type === "state"),
      prState: body[SMOKE_LOCATOR]?.prState,
    };
  };
  const merge = async (): Promise<Response> => {
    const read = await json<MergeReadPayload>(await fetch(`${pr}/merge`));
    const pin = read.box?.startActions.find((offer) => offer.action === "merge")?.pin;
    return fetch(`${pr}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": ghCtx.account.revision() },
      body: JSON.stringify({
        action: "merge",
        pin,
        clientToken: "tok-race",
        method: "SQUASH",
        expectedHeadOid: headOid,
        commitHeadline: "pr change (#1)",
        commitBody: "",
        deleteBranch: false,
      }),
    });
  };
  return { root, stateDir, markerPath, headOid, merge, stateEvents };
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

void test("lifecycle first: the poll sees MERGED while the uuid GET is still out — no state event", async (t) => {
  // The PUT returns 202 at once and GitHub applies the merge; the uuid GET takes
  // 600ms, so 30ms poll ticks see MERGED long before the op settles (§3.9).
  const { merge, stateEvents } = await mergeRaceFixture(t, {
    mutationMs: 0,
    getMs: 600,
    markOnPut: true,
  });
  assert.equal((await merge()).status, 200);
  await pause(200);
  const { events, prState } = await stateEvents();
  assert.deepEqual(events, [], `the user's own merge was toasted: ${JSON.stringify(events)}`);
  assert.equal(prState, "MERGED");
});

void test("uuid first: the op settles merged before any poll sees MERGED — no state event", async (t) => {
  const { merge, markerPath, stateEvents } = await mergeRaceFixture(t, {
    mutationMs: 0,
    getMs: 0,
    markOnPut: false,
  });
  assert.equal((await merge()).status, 200);
  // Only now does GitHub's PR read say MERGED.
  writeFileSync(markerPath, "");
  await pause(300);
  const { events, prState } = await stateEvents();
  assert.deepEqual(events, [], `the user's own merge was toasted: ${JSON.stringify(events)}`);
  assert.equal(prState, "MERGED");
});

void test("restart: a running own merge found in the records holds the poll's MERGED transition", async (t) => {
  const { stateDir, markerPath, headOid, stateEvents } = await mergeRaceFixture(t, {
    mutationMs: 0,
    getMs: 400,
    markOnPut: false,
  });
  // Another (or an earlier) purr process submitted this merge; GitHub accepted it.
  const store = createMergeOpStore(join(stateDir, "merge-ops"));
  const opId = store.newOpId();
  const now = new Date().toISOString();
  await store.writeClaim("octo/smoke#1", opId, {
    pid: 1,
    startedAt: now,
    submitDeadline: new Date(Date.now() + 150_000).toISOString(),
    clientToken: "earlier",
    pin: "p",
    target: "main",
    stacked: false,
    mergeSet: [{ number: 1, nodeId: "PR_1", headOid }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: headOid,
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted("octo/smoke#1", opId, {
    outcome: "accepted",
    httpStatus: 202,
    uuid: "u-other",
    origin: "ours",
    detectedAt: now,
  });
  writeFileSync(markerPath, "");
  await pause(900);
  const { events, prState } = await stateEvents();
  assert.deepEqual(
    events,
    [],
    `an own merge from the records was toasted: ${JSON.stringify(events)}`,
  );
  assert.equal(prState, "MERGED");
});
