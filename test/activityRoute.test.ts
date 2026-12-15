// End-to-end coverage for `GET /api/activity`, the tab indicator's
// aggregated feed — run against the REAL server (startServer) with a
// recording fake `gh`, same pattern as checksRoute.test.ts: open two PRs
// (each session-build tracks it, same as any PR-scoped route), poll one of
// them so it accumulates an event, then read the aggregated route for both
// keys plus a malformed one.

import { located } from "./helpers/wireKeys.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

/** A ref the server sends for one PR: `located`, carrying GitHub's column as its session does. */
const sent = (ref: Parameters<typeof located>[0]) => ({
  ...located(ref),
  capabilities: PROVIDER_COLUMNS.github,
  providerName: "GitHub",
});
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { PrActivityPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { MAX_PR_NUMBER } from "../src/providers/github/prKeys.ts";

/** A PR's API path, named by its locator on the fake GitHub's host. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

/** The locator of `octo/smoke#<number>` on the fake GitHub's host, as a tab names it. */
const smoke = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** Same scratch-origin shape as checksRoute.test.ts's `makeScratchRepos`, one
 * shared repo carrying two independent PR branches (1 and 2) so both PRs'
 * sessions can resolve against the SAME clone/`repoPath`. */
const makeScratchRepo = (root: string): { cloneDir: string; headOids: Record<number, string> } => {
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
  const headOids: Record<number, string> = {};
  for (const number of [1, 2]) {
    writeFileSync(join(cloneDir, "file.txt"), `changed ${number}\n`);
    git(cloneDir, "commit", "-aqm", `pr ${number} change`);
    const headOid = git(cloneDir, "rev-parse", "HEAD");
    git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/${number}/head`);
    headOids[number] = headOid;
    git(cloneDir, "checkout", "-qB", "main", baseOid);
  }
  return { cloneDir, headOids };
};

const prJson = (number: number, headOid: string, updatedAt: string): string =>
  rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    title: `Smoke PR ${number}`,
    body: "",
    url: `https://github.com/octo/smoke${number}/pull/${number}`,
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: `feature-${number}`,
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
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt,
  });

/** Same "pad with generic answers, then queue the real payload" convention
 * checksRoute.test.ts uses — each session open also fires the best-effort
 * last-review lookup (two more gh calls). */
const makeQueueNext = (gh: FakeGitHub) => {
  let queued = 0;
  return (payload: string): void => {
    const padding = Array.from({ length: Math.max(0, gh.requests().length - queued) }, () => "{}");
    gh.respond(...padding, payload);
    queued += padding.length + 1;
  };
};

const withServer = async (
  t: TestContext,
  run: (base: string, gh: FakeGitHub, headOids: Record<number, string>) => Promise<void>,
): Promise<void> => {
  const root = tmpDir(t, "purr-activity-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });
  const { cloneDir, headOids } = makeScratchRepo(root);
  for (const number of [1, 2]) {
    writeStateFile(stateDir, "octo/smoke", number, {
      collapsed: [],
      notes: [],
      repoPath: cloneDir,
    });
  }
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await run(`http://127.0.0.1:${address.port}`, gh, headOids);
};

void test("GET /api/activity aggregates two tracked PRs and ignores a never-tracked key", async (t) => {
  await withServer(t, async (base, gh, headOids) => {
    const queueNext = makeQueueNext(gh);
    // Opening each PR's session is what starts tracking it — the same
    // `openTracked` every PR-scoped route goes through — and the poller's
    // first-seen status check finds the PR unchanged.
    for (const number of [1, 2]) {
      gh.respondWhen(
        "PurrPullRequestStatus",
        prJson(number, headOids[number]!, "2026-01-01T00:00:00Z"),
      );
      gh.respondWhen(
        `view ${number} --repo octo/smoke --json ${PR_STATUS_FIELDS}`,
        prJson(number, headOids[number]!, "2026-01-01T00:00:00Z"),
      );
    }
    queueNext(prJson(1, headOids[1]!, "2026-01-01T00:00:00Z"));
    assert.equal((await fetch(`${base}${prRoute("octo", "smoke", 1)}/session`)).status, 200);
    queueNext(prJson(2, headOids[2]!, "2026-01-01T00:00:00Z"));
    assert.equal((await fetch(`${base}${prRoute("octo", "smoke", 2)}/session`)).status, 200);

    const activity = await fetch(
      `${base}/api/activity?prs=${encodeURIComponent([smoke(1), smoke(2), smoke(99)].join(","))}`,
    );
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    assert.equal(Object.keys(body).length, 3);
    assert.equal(body[smoke(1)]?.headOid, headOids[1]);
    assert.equal(body[smoke(2)]?.headOid, headOids[2]);
    // A well-formed key the poller has never observed (here: never opened)
    // is included but empty — "ignored" for tracking purposes, not an error.
    assert.deepEqual(body[smoke(99)], {
      updatedAt: "",
      headOid: "",
      checksOverall: "none",
      events: [],
      ref: sent({ owner: "octo", repo: "smoke", number: 99 }),
    });
  });
});

void test("GET /api/activity answers the largest locatable number with an empty entry, and 400s past it", async (t) => {
  // The route parser and the PR keys built from the ref afterwards (the poller's `noteOpen`, the
  // answer) agree on what a locator can name: the largest number answers, one past it is refused
  // by the parser rather than accepted and then dropped.
  await withServer(t, async (base) => {
    const key = smoke(MAX_PR_NUMBER);
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(key)}`);
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    assert.deepEqual(Object.keys(body), [key]);
    assert.equal(body[key]?.headOid, "");

    const past = `github:github.com:octo/smoke#${MAX_PR_NUMBER + 1}`;
    const refused = await fetch(`${base}/api/activity?prs=${encodeURIComponent(past)}`);
    assert.equal(refused.status, 400);
  });
});

void test("GET /api/activity 400s on a malformed key", async (t) => {
  await withServer(t, async (base) => {
    const activity = await fetch(
      `${base}/api/activity?prs=${encodeURIComponent("not-a-valid-key")}`,
    );
    assert.equal(activity.status, 400);
  });
});

void test("GET /api/activity 400s on a PR spelled as text: prs takes locators only", async (t) => {
  await withServer(t, async (base) => {
    for (const text of ["octo/smoke#1", "https://github.com/octo/smoke/pull/1"]) {
      const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(text)}`);
      assert.equal(activity.status, 400, text);
    }
  });
});

void test("GET /api/activity with no prs param returns an empty object", async (t) => {
  await withServer(t, async (base) => {
    const activity = await fetch(`${base}/api/activity`);
    assert.equal(activity.status, 200);
    assert.deepEqual(await json(activity), {});
  });
});

void test("GET /api/activity rejects a cross-origin request", async (t) => {
  await withServer(t, async (base) => {
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(smoke(1))}`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(activity.status, 403);
  });
});

void test("GET /api/activity handles 50 distinct (never-tracked) keys in one request", async (t) => {
  await withServer(t, async (base) => {
    const keys = Array.from({ length: 50 }, (_, i) => smoke(i + 100));
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(keys.join(","))}`);
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    assert.equal(Object.keys(body).length, 50);
    for (const key of keys) {
      assert.deepEqual(body[key], {
        updatedAt: "",
        headOid: "",
        checksOverall: "none",
        events: [],
        ref: sent({ owner: "octo", repo: "smoke", number: Number(key.split("#")[1]) }),
      });
    }
  });
});

void test("GET /api/activity caps at 64 distinct keys, silently dropping the rest", async (t) => {
  await withServer(t, async (base) => {
    const keys = Array.from({ length: 70 }, (_, i) => smoke(i + 200));
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(keys.join(","))}`);
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    assert.equal(Object.keys(body).length, 64, "70 requested keys, capped to 64");
  });
});

void test("GET /api/activity dedupes a repeated key — one entry, and it counts once toward the cap", async (t) => {
  await withServer(t, async (base, gh, headOids) => {
    const queueNext = makeQueueNext(gh);
    queueNext(prJson(1, headOids[1]!, "2026-01-01T00:00:00Z"));
    assert.equal((await fetch(`${base}${prRoute("octo", "smoke", 1)}/session`)).status, 200);

    const repeated = Array.from({ length: 5 }, () => smoke(1)).join(",");
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(repeated)}`);
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    assert.deepEqual(Object.keys(body), [smoke(1)]);
  });
});

void test("GET /api/activity's touch reaches the SAME live poller a scheduled tick uses, end-to-end through HTTP", async (t) => {
  const root = tmpDir(t, "purr-activity-hot-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  // Fast enough for a short REAL sleep to observe several ticks — this test
  // uses real timers throughout (mixing node:test's fake timers with a live
  // HTTP server proved unreliable: the server's own background timers can
  // outlive the mock and hang the process). The precise 5-minute idle
  // boundary itself is already covered deterministically at the poller unit
  // level (poller.test.ts's "activity() for an already-tracked ref keeps it
  // hot"); this test's job is narrower and HTTP-specific: prove the ROUTE
  // actually reaches the SAME live poller a scheduled tick uses, and that
  // GET /api/activity alone (no other PR-scoped route ever touches this PR
  // again) doesn't disconnect it from that ticking.
  process.env.PURR_POLL_INTERVAL_MS = "80";
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
  });
  const { cloneDir, headOids } = makeScratchRepo(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t);
  const queueNext = makeQueueNext(gh);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  queueNext(prJson(1, headOids[1]!, "2026-01-01T00:00:00Z"));
  assert.equal((await fetch(`${base}${prRoute("octo", "smoke", 1)}/session`)).status, 200);

  // A run of canned responses all reporting a NEW head, so a landed tick is
  // individually observable via GET /api/activity's own headOid.
  const NEW_HEAD = "f".repeat(40);
  gh.respond(...Array.from({ length: 30 }, () => prJson(1, NEW_HEAD, "2026-01-01T00:05:00Z")));

  let sawNewHead = false;
  for (let i = 0; i < 25 && !sawNewHead; i++) {
    const activity = await fetch(`${base}/api/activity?prs=${encodeURIComponent(smoke(1))}`);
    assert.equal(activity.status, 200);
    const body = await json<Record<string, PrActivityPayload>>(activity);
    if (body[smoke(1)]?.headOid === NEW_HEAD) {
      sawNewHead = true;
    } else {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  assert.ok(
    sawNewHead,
    "a scheduled poll tick landed a new head while GET /api/activity was the only thing ever touching this PR — the route's touch keeps the SAME live poller ticking, end to end",
  );
});
