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
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";

import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { PrActivityPayload } from "@purr/api-types";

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

const prJson = (headOid: string, reviewRequests: unknown[]): string =>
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

/**
 * A fake `gh` giving full control over timing: `pr view` answers instantly,
 * always reflecting whichever `reviewRequests` the test currently wants
 * (flipped via a marker file, simulating "GitHub already applied the
 * mutation" — no counter needed, since every `pr view` call after the
 * marker exists should see the SAME already-applied state, exactly like a
 * real concurrent tick would). The reviewer-request MUTATION itself
 * (`requestReviews`, sent over `--input -` stdin) sleeps for `mutationMs`
 * before answering, so a fast poll interval reliably lands at least one
 * real tick inside that window. `resolveUserId`'s lookup (a `-f query=`
 * flag call, no stdin) answers instantly.
 */
const installSlowFakeGh = (
  binDir: string,
  markerPath: string,
  headOid: string,
  mutationMs: number,
): void => {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);

const baseline = ${JSON.stringify(prJson(headOid, []))};
const changed = ${JSON.stringify(prJson(headOid, [{ __typename: "User", login: "alice" }]))};
const marker = ${JSON.stringify(markerPath)};

if (args[0] === "pr" && args[1] === "view") {
  const applied = fs.existsSync(marker);
  process.stdout.write(applied ? changed : baseline);
  process.exit(0);
}

if (args[0] === "api" && args[1] === "graphql") {
  const inputIdx = args.indexOf("--input");
  if (inputIdx >= 0 && args[inputIdx + 1] === "-") {
    let stdin = "";
    try {
      stdin = fs.readFileSync(0, "utf8");
    } catch {
      stdin = "";
    }
    let query = "";
    try {
      query = JSON.parse(stdin).query || "";
    } catch {
      query = "";
    }
    if (query.includes("requestReviews")) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_1" } } } }));
        process.exit(0);
      }, ${mutationMs});
      return; // keep the event loop alive for the timeout above
    }
    process.stdout.write("{}");
    process.exit(0);
  }
  const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
  if (queryArg && queryArg.includes("user(login:")) {
    process.stdout.write(JSON.stringify({ data: { user: { id: "U_alice" } } }));
    process.exit(0);
  }
  process.stdout.write("{}");
  process.exit(0);
}
process.stdout.write("{}");
`;
  writeFileSync(join(binDir, "gh"), script);
  execFileSync("chmod", ["+x", join(binDir, "gh")]);
};

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("a poll tick firing WHILE the mutation's own gh call is still in flight never logs a spurious event", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "purr-own-mutation-race-"));
  const stateDir = join(root, "state");
  const binDir = join(root, "bin");
  mkdirSync(stateDir);
  mkdirSync(binDir);
  const markerPath = join(root, "applied");

  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  const previousPath = process.env.PATH;
  process.env.PURR_STATE_DIR = stateDir;
  // Fast enough that several ticks fire during the mutation's ~200ms sleep.
  process.env.PURR_POLL_INTERVAL_MS = "30";
  process.env.PATH = `${binDir}${process.env.PATH ? `:${process.env.PATH}` : ""}`;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    process.env.PATH = previousPath;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ approved: {}, collapsed: [], labels: [], repoPath: cloneDir }),
  );
  const MUTATION_MS = 250;
  installSlowFakeGh(binDir, markerPath, headOid, MUTATION_MS);

  const server: Server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/smoke/1`;

  // Session open: the marker doesn't exist yet, so this sees the baseline
  // (no reviewRequests) and tracks the PR — starting the poller's own ticks.
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  // NOW flip the marker: every `pr view` from here on (both the poller's own
  // scheduled ticks AND the mutation's own eventual acknowledge refetch)
  // reports "alice" already requested — simulating GitHub having applied
  // the mutation before our own gh process's response even comes back.
  writeFileSync(markerPath, "");

  // Fire the mutation. While ITS OWN gh call sleeps for MUTATION_MS, the
  // poller's 30ms ticks fire concurrently on the SAME event loop and each
  // see the "already applied" state.
  const mutationStart = Date.now();
  const requested = await fetch(`${pr}/review/reviewers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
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

  const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent("octo/smoke#1")}`);
  const body = await json<Record<string, PrActivityPayload>>(activity);
  const events = body["octo/smoke#1"]?.events ?? [];
  assert.deepEqual(
    events,
    [],
    `expected no spurious event from a tick racing the mutation, got: ${JSON.stringify(events)}`,
  );

  // The mutation's OWN acknowledge still correctly reconciled the poller's
  // view to the applied state (via GET checks, not the activity ring).
  const checks = await fetch(`${pr}/checks`);
  const checksBody = await json<{ review: { reviewers: { login: string }[] } }>(checks);
  assert.deepEqual(
    checksBody.review.reviewers.map((r) => r.login),
    ["alice"],
  );
});

/**
 * The merge variant of `installSlowFakeGh`. Same shape, one difference that is the
 * whole point: the slow mutation is `mergePullRequest`, and once the marker exists
 * every `pr view` reports the PR as `MERGED` — simulating GitHub having applied the
 * merge before purr's own `gh` process has answered.
 *
 * ABSORBED, like every other fake in this repo: `mergePullRequest` is answered
 * here, never forwarded, and the PATH this test installs puts this script first.
 */
const installSlowMergeGh = (
  binDir: string,
  markerPath: string,
  headOid: string,
  mutationMs: number,
): void => {
  const openPr = prJson(headOid, []);
  const mergedPr = JSON.stringify({
    ...JSON.parse(prJson(headOid, [])),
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
          headRefOid: headOid,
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
        },
      },
    },
  });
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const marker = ${JSON.stringify(markerPath)};

if (args[0] === "pr" && args[1] === "view") {
  process.stdout.write(fs.existsSync(marker) ? ${JSON.stringify(mergedPr)} : ${JSON.stringify(openPr)});
  process.exit(0);
}

if (args[0] === "api" && args[1] === "graphql") {
  const inputIdx = args.indexOf("--input");
  let stdin = "";
  if (inputIdx >= 0 && args[inputIdx + 1] === "-") {
    try { stdin = fs.readFileSync(0, "utf8"); } catch { stdin = ""; }
  }
  let query = "";
  try { query = JSON.parse(stdin).query || ""; } catch { query = ""; }
  const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
  const flagQuery = queryArg ? queryArg.slice("query=".length) : "";

  if (query.includes("mergePullRequest")) {
    // GitHub has applied it NOW — every \`pr view\` from this instant reports MERGED,
    // while purr's own gh process (this one) still has ${mutationMs}ms to go. That is
    // exactly the window \`withOwnMutation\` exists to cover.
    fs.writeFileSync(marker, "");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        data: { mergePullRequest: { pullRequest: {
          id: "PR_1", state: "MERGED", mergedAt: "2026-09-02T12:00:00Z",
          mergeCommit: { oid: "${"f".repeat(40)}" },
        } } },
      }));
      process.exit(0);
    }, ${mutationMs});
    return; // keep the event loop alive for the timeout above
  }
  if (flagQuery.includes("viewerMergeHeadlineText")) {
    process.stdout.write(${JSON.stringify(box)});
    process.exit(0);
  }
  process.stdout.write("{}");
  process.exit(0);
}
process.stdout.write("{}");
`;
  writeFileSync(join(binDir, "gh"), script);
  execFileSync("chmod", ["+x", join(binDir, "gh")]);
};

void test("a poll tick during a MERGE never logs a spurious OPEN→MERGED state event", async (t) => {
  // Finding 5: `withOwnMutation` around the merge route was untested. Removing the
  // wrapper leaves the poller's own ticks — which see GitHub's already-applied
  // MERGED state while purr's `gh` process is still sleeping — diffing it as
  // upstream drift, which toasts and tab-dots the user for their own merge. Same
  // real-timers, slow-gh, fast-poll construction as the reviewer-request case above,
  // because fake timers plus a live HTTP server proved unreliable here.
  const root = mkdtempSync(join(tmpdir(), "purr-merge-race-"));
  const stateDir = join(root, "state");
  const binDir = join(root, "bin");
  mkdirSync(stateDir);
  mkdirSync(binDir);
  const markerPath = join(root, "merged");

  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  const previousPath = process.env.PATH;
  const previousNoMerge = process.env.PURR_NO_MERGE;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  process.env.PATH = `${binDir}${process.env.PATH ? `:${process.env.PATH}` : ""}`;
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    process.env.PATH = previousPath;
    if (previousNoMerge === undefined) delete process.env.PURR_NO_MERGE;
    else process.env.PURR_NO_MERGE = previousNoMerge;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepo(root);
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({ approved: {}, collapsed: [], labels: [], repoPath: cloneDir }),
  );
  const MUTATION_MS = 250;
  installSlowMergeGh(binDir, markerPath, headOid, MUTATION_MS);

  const server: Server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/smoke/1`;

  // Session open on the still-OPEN PR: this tracks it and starts the ticks.
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  // The marker is NOT pre-flipped: the fake writes it the instant the merge mutation
  // arrives, so `pr view` flips to MERGED mid-mutation rather than before the gate
  // read. Pre-flipping it modelled a different situation entirely — someone ELSE
  // having merged the PR before purr looked — where a state event is legitimate
  // upstream activity and `withOwnMutation` is not supposed to suppress it.
  assert.equal(existsSync(markerPath), false);

  const started = Date.now();
  const merged = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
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

  const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent("octo/smoke#1")}`);
  const body = await json<Record<string, PrActivityPayload>>(activity);
  const events = body["octo/smoke#1"]?.events ?? [];
  assert.deepEqual(
    events.filter((event) => event.type === "state"),
    [],
    `purr toasted the user for their own merge: ${JSON.stringify(events)}`,
  );
  // And the observation DID land — so the empty ring above means the diff was
  // suppressed, not that nothing was seen.
  assert.equal(body["octo/smoke#1"]?.prState, "MERGED");
});
