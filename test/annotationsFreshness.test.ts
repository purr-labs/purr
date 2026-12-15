import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";
import type { Server } from "node:http";

import { pollerOf, sessionsOf, startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { resetForTests as resetEvents } from "../src/events.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";
import { writeStateFile } from "./helpers/stateFile.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const makeScratchRepos = (
  root: string,
): { cloneDir: string; baseOid: string; commit1Oid: string; headOid: string } => {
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
  writeFileSync(join(cloneDir, "file.txt"), "commit 1 change\n");
  git(cloneDir, "commit", "-aqm", "commit 1");
  const commit1Oid = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(join(cloneDir, "file.txt"), "commit 2 (head) change\n");
  git(cloneDir, "commit", "-aqm", "commit 2 (head)");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, commit1Oid, headOid };
};

const prJson = (
  headOid: string,
  commit1Oid: string,
  headCheckRuns: { name: string; status: string; completedAt: string | null }[],
): string =>
  rawPrResponse({
    id: "PR_smoke1",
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
    additions: 2,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: commit1Oid,
        messageHeadline: "commit 1",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
      {
        oid: headOid,
        messageHeadline: "commit 2 (head)",
        messageBody: "",
        authoredDate: "2026-09-01T00:01:00Z",
        committedDate: "2026-09-01T00:01:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 2, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: headCheckRuns.map((c) => ({
      __typename: "CheckRun",
      name: c.name,
      status: c.status,
      conclusion: c.status === "COMPLETED" ? "SUCCESS" : null,
      detailsUrl: null,
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: c.completedAt,
    })),
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

interface SseClient {
  events: { name: string; data: any }[];
  rawChunks: string[];
  ended: boolean;
  close: () => void;
  waitForEvent: (
    eventName: string,
    filter?: (data: any) => boolean,
    timeoutMs?: number,
  ) => Promise<any>;
}

const connectSse = async (baseUrl: string): Promise<SseClient> => {
  return new Promise((resolve) => {
    const events: { name: string; data: any }[] = [];
    const rawChunks: string[] = [];
    let buffer = "";
    let ended = false;

    const req = http.get(`${baseUrl}/api/events`, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        rawChunks.push(chunk);
        buffer += chunk;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const lines = block.split("\n");
          let eventName = "message";
          let dataStr = "";
          for (const line of lines) {
            if (line.startsWith("event: ")) {
              eventName = line.slice(7).trim();
            } else if (line.startsWith("data: ")) {
              dataStr = line.slice(6).trim();
            }
          }
          if (dataStr) {
            try {
              events.push({ name: eventName, data: JSON.parse(dataStr) });
            } catch {
              events.push({ name: eventName, data: dataStr });
            }
          }
        }
      });
      res.on("end", () => {
        ended = true;
      });

      const client: SseClient = {
        events,
        rawChunks,
        get ended() {
          return ended;
        },
        close: () => {
          req.destroy();
        },
        waitForEvent: async (eventName, filter, timeoutMs = 2_000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const found = events.find((e) => e.name === eventName && (!filter || filter(e.data)));
            if (found) return found.data;
            await new Promise((r) => setTimeout(r, 20));
          }
          throw new Error(
            `Timeout waiting for event ${eventName}. Received events: ${JSON.stringify(events)}`,
          );
        },
      };
      resolve(client);
    });
  });
};

void test("Freshness: event published when head completed-run fingerprint changes and NOT when unchanged", async (t) => {
  const root = tmpDir(t, "purr-annot-freshness-head-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  resetConnectivity();
  resetEvents();

  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
    resetEvents();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const commitChecksPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondWhen("commits(first:100,after:$endCursor)", commitChecksPayload);

  // PR open with lint IN_PROGRESS (no completed runs)
  const running = prJson(headOid, commit1Oid, [
    { name: "lint", status: "IN_PROGRESS", completedAt: null },
  ]);
  gh.respondWhen("query PurrPullRequest(", running);
  gh.respondAlways("PurrPullRequestStatus", running);
  gh.respondAlways(
    "isInMergeQueue",
    // The queue observation can be unavailable independently of status.
    JSON.stringify({ data: { q0: { pullRequest: null } } }),
  );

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
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const sseClient = await connectSse(base);
  t.after(() => sseClient.close());

  // Open session
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Wait 100ms for several ticks to occur with IN_PROGRESS check
  await new Promise((r) => setTimeout(r, 100));

  // No check-annotations-updated events should have fired yet
  const annotationsEventsBefore = sseClient.events.filter(
    (e) => e.name === "check-annotations-updated",
  );
  assert.equal(annotationsEventsBefore.length, 0);

  // Now respond with lint COMPLETED
  gh.respondAlways(
    "PurrPullRequestStatus",
    prJson(headOid, commit1Oid, [
      { name: "lint", status: "COMPLETED", completedAt: "2026-09-01T00:02:00Z" },
    ]),
  );

  // Wait for the check-annotations-updated event for head
  const event = await sseClient.waitForEvent(
    "check-annotations-updated",
    (data) => data.commit === headOid,
  );
  assert.deepEqual(event, { locator: "github:github.com:octo/smoke#1", commit: headOid });

  const eventCountAfter = sseClient.events.filter(
    (e) => e.name === "check-annotations-updated" && e.data.commit === headOid,
  ).length;
  assert.equal(eventCountAfter, 1);

  // Wait another 120ms with unchanged COMPLETED status
  await new Promise((r) => setTimeout(r, 120));

  // Assert NO duplicate event was published when fingerprint is unchanged
  const eventCountFinal = sseClient.events.filter(
    (e) => e.name === "check-annotations-updated" && e.data.commit === headOid,
  ).length;
  assert.equal(eventCountFinal, 1);

  sseClient.close();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

void test("Freshness: per-commit rollups refresh re-reads when check is pending, and makes NO call when settled", async (t) => {
  const root = tmpDir(t, "purr-annot-freshness-commit-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  resetConnectivity();
  resetEvents();

  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
    resetEvents();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  let queued = 0;
  const queueNext = (payload: string): void => {
    const padding = Array.from({ length: Math.max(0, gh.requests().length - queued) }, () => "{}");
    gh.respond(...padding, payload);
    queued += padding.length + 1;
  };

  // Initial session build: commit 1 has "build" IN_PROGRESS
  const initialCommitChecks = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "IN_PROGRESS",
                          conclusion: null,
                          detailsUrl: null,
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: null,
                        },
                      ],
                    },
                  },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondAlways("isInMergeQueue", JSON.stringify({ data: {} }));
  gh.respondWhen("commits(first:100,after:$endCursor)", initialCommitChecks);
  queueNext(prJson(headOid, commit1Oid, []));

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
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const sseClient = await connectSse(base);
  t.after(() => sseClient.close());

  // Set up response for the re-read of commitChecksRollups: commit 1 now COMPLETED
  const updatedCommitChecks = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: null,
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: "2026-09-01T00:03:00Z",
                        },
                      ],
                    },
                  },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondAlways("commits(first:100,after:$endCursor)", updatedCommitChecks);
  gh.respond(...Array.from({ length: 15 }, () => prJson(headOid, commit1Oid, [])));

  // Open session
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Wait for the check-annotations-updated event for commit 1
  const event = await sseClient.waitForEvent(
    "check-annotations-updated",
    (data) => data.commit === commit1Oid,
  );
  assert.deepEqual(event, { locator: "github:github.com:octo/smoke#1", commit: commit1Oid });

  // Now all checks on commit1 are COMPLETED.
  // Count how many times commitChecksRollups was called
  const countCommitCheckRequests = () =>
    gh
      .requests()
      .filter(
        (r) =>
          r.endpoint === "graphql" &&
          JSON.stringify(r.body ?? "").includes("commits(first:100,after:$endCursor)"),
      ).length;
  const commitCheckCallsBefore = countCommitCheckRequests();

  // Let 120ms pass (multiple poller ticks)
  await new Promise((r) => setTimeout(r, 120));

  // "With nothing pending, make NO call" — commitChecksRollups must not be called again!
  const commitCheckCallsAfter = countCommitCheckRequests();
  assert.equal(commitCheckCallsAfter, commitCheckCallsBefore);

  sseClient.close();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

void test("Freshness: a failing per-commit re-read is logged once per streak, not silently or every tick", async (t) => {
  const root = tmpDir(t, "purr-annot-freshness-fail-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  resetConnectivity();
  resetEvents();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
    resetEvents();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  const gh = fakeGitHub(t);
  gh.respondAlways("isInMergeQueue", JSON.stringify({ data: {} }));
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: commit1Oid,
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "build",
                            status: "IN_PROGRESS",
                            conclusion: null,
                            detailsUrl: null,
                            startedAt: "2026-09-01T00:00:00Z",
                            completedAt: null,
                          },
                        ],
                      },
                    },
                  },
                },
                { commit: { oid: headOid, statusCheckRollup: { contexts: { nodes: [] } } } },
              ],
            },
          },
        },
      },
    }),
  );
  gh.respondAlways("commits(first:100,after:$endCursor)", {
    status: 500,
    body: { message: "boom" },
  });
  gh.respond(...Array.from({ length: 20 }, () => prJson(headOid, commit1Oid, [])));

  const errors: string[] = [];
  t.mock.method(console, "error", (message: unknown) => {
    errors.push(String(message));
  });

  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  // Closed even when an assertion below fails — a server left open hangs the run.
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sessionRes = await fetch(
    `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}/session`,
  );
  assert.equal(sessionRes.status, 200);

  await new Promise((r) => setTimeout(r, 300));

  const reReads = errors.filter((message) =>
    message.includes("refreshing per-commit checks failed"),
  );
  assert.equal(reReads.length, 1, errors.join("\n"));
});

void test("Freshness: nothing survives server.close()", async (t) => {
  const root = tmpDir(t, "purr-annot-freshness-close-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  resetConnectivity();
  resetEvents();

  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    resetConnectivity();
    resetEvents();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);

  const commitChecksPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondWhen("commits(first:100,after:$endCursor)", commitChecksPayload);
  // By content, not call order: the session build is the only PR lookup
  // asking for PurrPullRequest.
  gh.respondWhen("PurrPullRequest", rawPrResponse(prJson(headOid, commit1Oid, [])));

  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  // A failed assertion before the explicit close below must not leave the
  // server (and its SSE stream) open: that hangs the whole file.
  t.after(() => {
    if (server.listening) server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const sseClient = await connectSse(base);

  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Close the server
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // Give a moment for SSE disconnect to settle
  await new Promise((r) => setTimeout(r, 50));

  // The client's SSE connection must be ended
  assert.equal(sseClient.ended, true);

  // Further requests to server must fail
  await assert.rejects(async () => {
    await fetch(`${pr}/session`, { signal: AbortSignal.timeout(500) });
  });
});

void test("Freshness: Session.commitChecks write is fenced across account transition", async (t) => {
  const root = tmpDir(t, "purr-annot-fence-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  resetConnectivity();
  resetEvents();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
    resetConnectivity();
    resetEvents();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const initialCommitChecks = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "IN_PROGRESS",
                          conclusion: null,
                          detailsUrl: null,
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: null,
                        },
                      ],
                    },
                  },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondAlways("isInMergeQueue", JSON.stringify({ data: {} }));
  gh.respondWhen("commits(first:100,after:$endCursor)", initialCommitChecks);
  const prPayload = rawPrResponse(prJson(headOid, commit1Oid, []));
  gh.respondAlways("PurrPullRequest", prPayload);
  gh.respondAlways("PurrPullRequestStatus", prPayload);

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
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  // Gate the re-read of commitChecksRollups
  const gate = gh.respondWhenGated(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              nodes: [
                {
                  commit: {
                    oid: commit1Oid,
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "build",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                            startedAt: "2026-09-01T00:00:00Z",
                            completedAt: "2026-09-01T00:03:00Z",
                          },
                        ],
                      },
                    },
                  },
                },
                {
                  commit: {
                    oid: headOid,
                    statusCheckRollup: { contexts: { nodes: [] } },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Wait for the re-read of commitChecksRollups to reach the gate
  await gate.reached();

  // Switch account while re-read is in flight
  await gh.account.replaceUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();
  await new Promise((r) => setTimeout(r, 60));

  // The session's commitChecks must NOT have been updated to COMPLETED by the old generation's re-read!
  const sessionObj = sessionsOf(server)?.peek({ owner: "octo", repo: "smoke", number: 1 });
  assert.ok(sessionObj);
  const run = sessionObj.commitChecks?.get(commit1Oid)?.[0];
  assert.notEqual(
    run?.status,
    "COMPLETED",
    "old-generation commitChecks must not overwrite session",
  );
});

void test("a stale hook abandoned by a newer flight does not write session.commitChecks or publish check-annotations-updated", async (t) => {
  const root = tmpDir(t, "purr-annot-freshness-stale-hook-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_POLL_INTERVAL_MS = "40";
  t.after(() => {
    resetConnectivity();
    resetEvents();
    if (previousStateDir !== undefined) process.env.PURR_STATE_DIR = previousStateDir;
    else delete process.env.PURR_STATE_DIR;
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const initialCommitChecks = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "IN_PROGRESS",
                          conclusion: null,
                          detailsUrl: null,
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: null,
                        },
                      ],
                    },
                  },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondAlways("isInMergeQueue", JSON.stringify({ data: {} }));
  gh.respondWhen("commits(first:100,after:$endCursor)", initialCommitChecks);
  const prPayload = rawPrResponse(prJson(headOid, commit1Oid, []));
  gh.respondAlways("PurrPullRequest", prPayload);
  gh.respondAlways("PurrPullRequestStatus", prPayload);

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
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const sseClient = await connectSse(base);
  t.after(() => sseClient.close());

  // Gate the re-read of commitChecksRollups
  const updatedCommitChecks = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: commit1Oid,
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: null,
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: "2026-09-01T00:03:00Z",
                        },
                      ],
                    },
                  },
                },
              },
              {
                commit: {
                  oid: headOid,
                  statusCheckRollup: { contexts: { nodes: [] } },
                },
              },
            ],
          },
        },
      },
    },
  });

  const gate = gh.respondWhenGated("commits(first:100,after:$endCursor)", updatedCommitChecks);

  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Wait for the re-read of commitChecksRollups to reach the gate
  await gate.reached();

  // Flight 1 is paused in onPoll awaiting commitChecksRollups.
  // Wait > intervalMs so pollNow will start a newer flight.
  await new Promise((r) => setTimeout(r, 60));

  const poller = pollerOf(server);
  assert.ok(poller);
  await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });

  // Flight 2 has completed; flight 1 is now abandoned / stale.
  // Now release gate to let flight 1 finish its await.
  gate.release();
  await new Promise((r) => setTimeout(r, 60));

  // The session's commitChecks must NOT have been updated to COMPLETED by the stale hook
  const sessionObj = sessionsOf(server)?.peek({ owner: "octo", repo: "smoke", number: 1 });
  assert.ok(sessionObj);
  const run = sessionObj.commitChecks?.get(commit1Oid)?.[0];
  assert.notEqual(run?.status, "COMPLETED", "stale-flight commitChecks must not overwrite session");

  // Stale flight must not have published check-annotations-updated for commit1
  const commit1Events = sseClient.events.filter(
    (e) => e.name === "check-annotations-updated" && e.data?.commit === commit1Oid,
  );
  assert.equal(commit1Events.length, 0, "stale flight must not publish check-annotations-updated");
});
