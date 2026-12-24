import test from "node:test";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import http from "node:http";
import type { CommitChecksPayload } from "@purr/api-types";
import { validCommitChecks, attachCommitChecks, type Session } from "../src/review.ts";
import type { CommitCheck } from "../src/providers/operations.ts";
import { pollerOf, sessionsOf } from "../src/server.ts";
import { commitFile, initRepo, startPrServer, boundOf } from "./helpers/prServer.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

/**
 * How long a session read may take while a background page is held back. A read that waits for
 * that page never answers; one that doesn't needs well over a second on a busy CI runner.
 */
const SESSION_ANSWER_MS = 15_000;

void test("GET commit-checks answers each commit's rollup; assigning session.commitChecks updates route without advancing ledger.revision", async (t) => {
  const root = initRepo(t, "purr-commit-checks-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const server = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sessionRes = await fetch(`${server.pr}/session`);
  assert.equal(sessionRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const sessionBody = (await sessionRes.json()) as { commits: { checks?: unknown }[] };
  assert.ok(sessionBody.commits.length > 0);
  for (const c of sessionBody.commits) {
    assert.equal(c.checks, undefined, "session payload carries no checks on commits");
  }

  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  const revBefore = session.ledger.revision;

  // Initial GET commit-checks has no rollups
  const initialRes = await fetch(`${server.pr}/commit-checks`);
  assert.equal(initialRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as CommitChecksPayload;
  assert.deepEqual(initialBody.checks, {});
  assert.equal(session.ledger.revision, revBefore);

  // Assign session.commitChecks with a passing check on c1
  session.commitChecks = new Map([
    [c1, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes1 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes1.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody1 = (await afterRes1.json()) as CommitChecksPayload;
  assert.ok(afterBody1.checks[c1]);
  assert.equal(afterBody1.checks[c1].overall, "success");
  assert.equal(afterBody1.checks[c2], undefined);
  assert.equal(session.ledger.revision, revBefore, "revision did not change");

  // Re-assign session.commitChecks with failure on c1 and success on c2
  session.commitChecks = new Map([
    [c1, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]],
    [c2, [{ kind: "run", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes2 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes2.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody2 = (await afterRes2.json()) as CommitChecksPayload;
  assert.ok(afterBody2.checks[c1]);
  assert.equal(afterBody2.checks[c1].overall, "failure");
  assert.ok(afterBody2.checks[c2]);
  assert.equal(afterBody2.checks[c2].overall, "success");
  assert.equal(session.ledger.revision, revBefore, "revision did not change");
});

void test("commitChecks from G1 are not served after a switch to G2", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-switch-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c1,
    commits: [{ oid: c1, headline: "c1" }],
  });

  await fetch(`${server.pr}/session`);

  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  // Under G1, assign commitChecks with passing check
  session.commitChecks = new Map([
    [c1, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  const res1 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res1.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body1 = (await res1.json()) as CommitChecksPayload;
  assert.ok(body1.checks[c1]);
  assert.equal(body1.checks[c1].overall, "success");

  // Switch account to Bob (generation advances to G2)
  await gh.account.replaceUser("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Under G2, commitChecks from G1 must NOT be served!
  const res2 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res2.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body2 = (await res2.json()) as CommitChecksPayload;
  assert.equal(body2.checks[c1], undefined, "checks from G1 must not be served under G2");
  assert.equal(
    session.commitChecks,
    undefined,
    "session.commitChecks must be cleared on account transition",
  );
});

void test("validCommitChecks: validates generation tag and presence", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const session = {
    commitChecks: new Map([["c1", []]]),
    commitChecksGeneration: 1,
  } as unknown as Session;

  // Matching generation: valid
  assert.equal(validCommitChecks(session, 1), session.commitChecks);

  // Mismatched generation: undefined
  assert.equal(validCommitChecks(session, 2), undefined);

  // Untagged: undefined
  session.commitChecksGeneration = undefined;
  assert.equal(validCommitChecks(session, 1), undefined);

  // Absent: undefined
  session.commitChecks = undefined;
  session.commitChecksGeneration = 1;
  assert.equal(validCommitChecks(session, 1), undefined);
});

const mockRollups = (
  fn: () => Promise<Map<string, { name: string; status: string; conclusion: string }[] | null>>,
) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (async (_repo: string, _num: number, opts?: { firstPageOnly?: boolean }) => {
    const checks = await fn();
    return opts?.firstPageOnly ? { checks, cursor: null } : checks;
  }) as ReturnType<typeof fakeGitHub>["github"]["commitChecksRollups"];

void test("attachCommitChecks: preserves previous generation on failed or offline read", async (t) => {
  const gh = fakeGitHub(t);
  const prevMap = new Map([["c1", []]]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const session = {
    repo: "owner/repo",
    pr: { number: 1 },
    source: { provider: "github" },
    commitChecks: undefined,
    commitChecksGeneration: undefined,
  } as unknown as Session;

  // 1. Successful read stamps current generation
  gh.github.commitChecksRollups = mockRollups(async () => new Map([["c1", []]]));
  await attachCommitChecks(
    session,
    prevMap,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
    5,
  );
  assert.equal(session.commitChecksGeneration, gh.account.generation());

  // 2. Failed read preserves previousGeneration (does not advance to startGen)
  gh.github.commitChecksRollups = async () => {
    throw new Error("API error");
  };
  await attachCommitChecks(
    session,
    prevMap,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);

  // 3. Offline read preserves previousGeneration
  await attachCommitChecks(
    session,
    prevMap,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: { ...gh.connectivity, isOnline: () => false },
    },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);

  // 4. In-flight generation change preserves previousGeneration
  gh.github.commitChecksRollups = mockRollups(async () => {
    await gh.account.switchUser("token_B", { id: "U_B", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return new Map([["c1", []]]);
  });
  await attachCommitChecks(
    session,
    prevMap,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
    },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);
});

void test("poller refills commitChecks across generation change or when untagged", async (t) => {
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  t.after(() => {
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
  });

  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-refill-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;

  let rollupsCalls = 0;
  gh.github.commitChecksRollups = mockRollups(async () => {
    rollupsCalls++;
    return new Map([
      [c1, [{ kind: "run" as const, name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
    ]);
  });

  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: c1,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c1,
    commits: [{ oid: c1, headline: "c1" }],
  });

  await fetch(`${server.pr}/session`);
  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  // Initial populate with settled checks
  session.commitChecks = new Map([
    [c1, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  // Poller with settled checks and valid generation does not fetch
  rollupsCalls = 0;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(rollupsCalls, 0, "poller must not fetch settled checks for current generation");

  // Switch account: generation changes from G1 to G2
  await gh.account.replaceUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Trigger poller to detect absent/stale checks and refill
  await pollerOf(server.server)!.pollNow(server.ref);
  assert.ok(rollupsCalls >= 1, "poller must refill checks after account generation switch");
  assert.equal(
    session.commitChecksGeneration,
    gh.account.generation(),
    "refilled checks must have G2 generation tag",
  );

  // Untagged checks (e.g. restored from disk without generation) must also trigger refill
  session.commitChecks = new Map([
    [c1, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = undefined;
  rollupsCalls = 0;
  await pollerOf(server.server)!.pollNow(server.ref);
  assert.ok(rollupsCalls >= 1, "poller must refill untagged checks");
  assert.equal(
    session.commitChecksGeneration,
    gh.account.generation(),
    "refilled checks must have generation tag",
  );

  // Now verify that GET commit-checks answers the refilled checks
  const res = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.ok(body.checks[c1]);
  assert.equal(body.checks[c1].overall, "success");
});

void test("untagged restored checks are not considered current by GET commit-checks", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-untagged-checks-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  session.commitChecks = new Map([
    [head, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = undefined;
  const res = await fetch(`${s.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.equal(body.checks[head], undefined, "untagged checks must not be served");
});

void test("checks are fetched again after generation invalidation via pollNow", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-refill-pollnow-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: head,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  session.commitChecks = new Map([
    [head, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  await gh.account.replaceUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  let calls = 0;
  gh.github.commitChecksRollups = mockRollups(async () => {
    calls++;
    return new Map([
      [head, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
    ]);
  });

  await pollerOf(s.server)!.pollNow(s.ref);
  const res = await fetch(`${s.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.ok(calls > 0, "no refill after generation reset");
  assert.ok(body.checks[head], "checks must be served after refill");
});

void test("failed fetch does not relabel unknown-generation previous checks", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-failed-fetch-relabel-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  const old = new Map<string, CommitCheck[] | null>([
    [head, [{ kind: "run", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gh.github.commitChecksRollups = async () => {
    throw new Error("offline");
  };
  await attachCommitChecks(session, old, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  assert.notEqual(
    session.commitChecksGeneration,
    gh.account.generation(),
    "previous checks labeled current without reading them",
  );
});

const listenSse = async (
  prUrl: string,
): Promise<{
  events: { name: string; data: unknown }[];
  waitFor: (eventName: string, timeoutMs?: number) => Promise<unknown>;
  close: () => void;
}> => {
  const baseUrl = new URL(prUrl).origin;
  return new Promise((resolve) => {
    const events: { name: string; data: unknown }[] = [];
    const waiters: { eventName: string; resolve: (data: unknown) => void }[] = [];
    let buffer = "";
    const req = http.get(`${baseUrl}/api/events`, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          let eventName = "message";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) eventName = line.slice(7).trim();
            else if (line.startsWith("data: ")) dataStr = line.slice(6).trim();
          }
          if (dataStr) {
            const parsed: unknown = JSON.parse(dataStr);
            events.push({ name: eventName, data: parsed });
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i]?.eventName === eventName) {
                const [w] = waiters.splice(i, 1);
                w?.resolve(parsed);
              }
            }
          }
        }
      });
      resolve({
        events,
        waitFor: (eventName: string, timeoutMs = 5_000): Promise<unknown> => {
          const existing = events.find((e) => e.name === eventName);
          if (existing) return Promise.resolve(existing.data);
          return new Promise((resolveWait, rejectWait) => {
            const timer = setTimeout(() => {
              rejectWait(new Error(`Timed out waiting for SSE event ${eventName}`));
            }, timeoutMs);
            waiters.push({
              eventName,
              resolve: (data) => {
                clearTimeout(timer);
                resolveWait(data);
              },
            });
          });
        },
        close: () => req.destroy(),
      });
    });
  });
};

void test("commitChecks background paging: build resolves after the first call with loading:true, then drains remaining commit and context pages in the background", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-bg-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: true, endCursor: "COMMITS_CUR_1" },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_1",
                    oid: c1,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true, endCursor: "CTX_CUR_1" },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "check-1",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  const ctxGate = gh.respondWhenGated(
    "contexts(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        node: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "check-2",
                  status: "COMPLETED",
                  conclusion: "FAILURE",
                  detailsUrl: null,
                },
              ],
            },
          },
        },
      },
    }),
  );
  t.after(() => ctxGate.release());
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_2",
                    oid: c2,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "c2-check",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sse = await listenSse(server.pr);
  t.after(() => sse.close());

  const commitChecksReqs = () =>
    gh.requests().filter((r) => {
      const q = JSON.stringify(r.body ?? "");
      return (
        q.includes("commits(first:100,after:$endCursor)") ||
        q.includes("contexts(first:100,after:$endCursor)")
      );
    });

  const sessionRes = await fetch(`${server.pr}/session`);
  assert.equal(sessionRes.status, 200);
  // The follow-up pages are held at closed gates, so the build answered
  // without them; the background job may already have sent them.

  const initialChecksRes = await fetch(`${server.pr}/commit-checks`);
  assert.equal(initialChecksRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const initialBody = (await initialChecksRes.json()) as CommitChecksPayload;
  assert.equal(initialBody.loading, true);
  assert.deepEqual(
    initialBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.equal(initialBody.checks[c2], undefined);

  await ctxGate.reached();
  ctxGate.release();
  await sse.waitFor("check-annotations-updated");

  assert.equal(commitChecksReqs().length, 3);
  const session = sessionsOf(server.server)!.peek(server.ref)!;
  assert.deepEqual(
    session.commitChecks?.get(c1)?.map((c) => c.name),
    ["check-1", "check-2"],
  );
  assert.deepEqual(
    session.commitChecks?.get(c2)?.map((c) => c.name),
    ["c2-check"],
  );

  const finalChecksRes = await fetch(`${server.pr}/commit-checks`);
  assert.equal(finalChecksRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const finalBody = (await finalChecksRes.json()) as CommitChecksPayload;
  assert.equal(finalBody.loading, false);
  assert.deepEqual(
    finalBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1", "check-2"],
  );
  assert.equal(finalBody.checks[c1]?.overall, "failure");
  assert.deepEqual(
    finalBody.checks[c2]?.checks.map((c) => c.name),
    ["c2-check"],
  );
  assert.equal(finalBody.checks[c2]?.overall, "success");
});

void test("commitChecks background paging: a failed follow-up page ends loading with first-page data kept", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-bg-fail-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: true, endCursor: "COMMITS_CUR_1" },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_1",
                    oid: c1,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "check-1",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  const failGate = gh.respondWhenGated("COMMITS_CUR_1", "!error:HTTP 502 Bad Gateway");
  t.after(() => failGate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sse = await listenSse(server.pr);
  t.after(() => sse.close());

  const sessionRes = await fetch(`${server.pr}/session`, {
    signal: AbortSignal.timeout(SESSION_ANSWER_MS),
  });
  assert.equal(sessionRes.status, 200);

  const initialChecksRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const initialBody = (await initialChecksRes.json()) as CommitChecksPayload;
  assert.equal(initialBody.loading, true);

  await failGate.reached();
  failGate.release();
  await sse.waitFor("check-annotations-updated");

  const finalChecksRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const finalBody = (await finalChecksRes.json()) as CommitChecksPayload;
  assert.equal(finalBody.loading, false);
  assert.deepEqual(
    finalBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.equal(finalBody.checks[c2], undefined);
});

void test("commitChecks background paging: a session replaced mid-job keeps the new session's map without re-reading last-review or viewed queries on the build path", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-bg-replace-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const lastReviewResponse = JSON.stringify({
    data: {
      viewer: { login: "author" },
      repository: {
        pullRequest: {
          baseRef: null,
          reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
          timelineItems: { nodes: [] },
        },
      },
    },
  });
  const viewedStatesResponse = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    },
  });
  gh.respondWhen("viewer{login}", lastReviewResponse);
  gh.respondWhen("viewerViewedState", viewedStatesResponse);

  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: true, endCursor: "COMMITS_CUR_1" },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_1",
                    oid: c1,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "old-check-1",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const page2Gate = gh.respondWhenGated(
    "COMMITS_CUR_1",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_2",
                    oid: c2,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "old-check-2",
                            status: "COMPLETED",
                            conclusion: "FAILURE",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  t.after(() => page2Gate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sse = await listenSse(server.pr);
  t.after(() => sse.close());

  const sessionRes = await fetch(`${server.pr}/session`, {
    signal: AbortSignal.timeout(SESSION_ANSWER_MS),
  });
  assert.equal(sessionRes.status, 200);
  await page2Gate.reached();

  // Hold both last-review and Viewed-state queries closed: a same-principal
  // refresh while the commit-checks drain is held must not re-read last review
  // or await the Viewed import on the build path.
  const reviewGate = gh.respondWhenGated("viewer{login}", lastReviewResponse);
  const viewedGate = gh.respondWhenGated("viewerViewedState", viewedStatesResponse);
  t.after(() => {
    reviewGate.release();
    viewedGate.release();
  });

  // Replace the session while the old session's background job is waiting on page2Gate
  gh.respondWhen(
    "commits(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: true, endCursor: "NEW_COMMITS_CUR_1" },
              nodes: [
                {
                  commit: {
                    id: "C_NODE_1",
                    oid: c1,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "new-check-1",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  );
  const newPage2Gate = gh.respondWhenGated(
    "NEW_COMMITS_CUR_1",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  t.after(() => newPage2Gate.release());
  server.answerOpen();
  const sessions = sessionsOf(server.server)!;
  const oldSession = sessions.peek(server.ref)!;
  // The rebuild must not wait on the held last-review or Viewed reads.
  const rebuilt = await Promise.race([
    sessions.rebuild(server.ref, { bound: boundOf(server.server, server.ref) }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error("rebuild waited on last-review or viewed-states query")),
        1000,
      ),
    ),
  ]);
  await newPage2Gate.reached();

  page2Gate.release();
  newPage2Gate.release();
  reviewGate.release();
  viewedGate.release();
  await sse.waitFor("check-annotations-updated");
  await gh.idle();

  assert.equal(oldSession.commitChecks?.get(c2), undefined);
  assert.equal(sessions.peek(server.ref), rebuilt.session);
  assert.deepEqual(
    rebuilt.session.commitChecks?.get(c1)?.map((c) => c.name),
    ["new-check-1"],
  );
  assert.equal(rebuilt.session.commitChecks?.get(c2), undefined);

  const checksRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await checksRes.json()) as CommitChecksPayload;
  assert.equal(body.loading, false);
  assert.deepEqual(
    body.checks[c1]?.checks.map((c) => c.name),
    ["new-check-1"],
  );
  assert.equal(body.checks[c2], undefined);
});

const withinMs = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);

void test("commitChecks background paging: after a failed follow-up page, the next poll tick retries, installs the complete map, publishes check-annotations-updated, and stops re-reading once complete", async (t) => {
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  t.after(() => {
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
  });

  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-bg-retry-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: c2,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const page1Json = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: true, endCursor: "COMMITS_CUR_1" },
            nodes: [
              {
                commit: {
                  id: "C_NODE_1",
                  oid: c1,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "check-1",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
  const page2Json = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                commit: {
                  id: "C_NODE_2",
                  oid: c2,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "c2-check",
                          status: "COMPLETED",
                          conclusion: "FAILURE",
                          detailsUrl: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondWhen("commits(first:100,after:$endCursor)", page1Json);
  const failGate = gh.respondWhenGated("COMMITS_CUR_1", "!error:HTTP 502 Bad Gateway");
  t.after(() => failGate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sse = await listenSse(server.pr);
  t.after(() => sse.close());

  const sessionRes = await fetch(`${server.pr}/session`, {
    signal: AbortSignal.timeout(SESSION_ANSWER_MS),
  });
  assert.equal(sessionRes.status, 200);
  await failGate.reached();

  // Queue the poller retry's full 2-page read before releasing failGate.
  const retryPage1Gate = gh.respondWhenGated("commits(first:100,after:$endCursor)", page1Json);
  gh.respondWhen("COMMITS_CUR_1", page2Json);
  t.after(() => retryPage1Gate.release());

  failGate.release();
  await sse.waitFor("check-annotations-updated", 1000);

  const afterFailRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterFailBody = (await afterFailRes.json()) as CommitChecksPayload;
  assert.equal(afterFailBody.loading, false);
  assert.deepEqual(
    afterFailBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.equal(afterFailBody.checks[c2], undefined);

  // Next poll tick retries the incomplete map.
  sse.events.length = 0;
  await withinMs(retryPage1Gate.reached(), 1000, "poller did not retry incomplete commitChecks");
  retryPage1Gate.release();
  await sse.waitFor("check-annotations-updated", 1000);
  await gh.idle();

  const afterRetryRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterRetryBody = (await afterRetryRes.json()) as CommitChecksPayload;
  assert.equal(afterRetryBody.loading, false);
  assert.deepEqual(
    afterRetryBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.deepEqual(
    afterRetryBody.checks[c2]?.checks.map((c) => c.name),
    ["c2-check"],
  );
  assert.equal(afterRetryBody.checks[c2]?.overall, "failure");

  // Once complete with settled checks, a subsequent poll tick makes no extra commit-checks call.
  const commitChecksReqs = () =>
    gh
      .requests()
      .filter((r) => JSON.stringify(r.body ?? "").includes("commits(first:100,after:$endCursor)"));
  const callsAfterComplete = commitChecksReqs().length;
  const nextStatusTick = gh.respondWhenGated("PurrPullRequestStatus", statusPayload);
  t.after(() => nextStatusTick.release());
  await nextStatusTick.reached();
  nextStatusTick.release();
  await gh.idle();
  assert.equal(
    commitChecksReqs().length,
    callsAfterComplete,
    "complete map must not trigger an extra commit-checks read",
  );
});

void test("commitChecks background paging: a failing poll retry keeps the first-page map and tries again on the following tick", async (t) => {
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  t.after(() => {
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
  });

  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-bg-retry-twice-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: c2,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const page1Json = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: true, endCursor: "COMMITS_CUR_1" },
            nodes: [
              {
                commit: {
                  id: "C_NODE_1",
                  oid: c1,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "check-1",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
  const page2Json = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                commit: {
                  id: "C_NODE_2",
                  oid: c2,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "c2-check",
                          status: "COMPLETED",
                          conclusion: "FAILURE",
                          detailsUrl: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondWhen("commits(first:100,after:$endCursor)", page1Json);
  const failGate = gh.respondWhenGated("COMMITS_CUR_1", "!error:HTTP 502 Bad Gateway");
  t.after(() => failGate.release());

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sse = await listenSse(server.pr);
  t.after(() => sse.close());

  const sessionRes = await fetch(`${server.pr}/session`, {
    signal: AbortSignal.timeout(SESSION_ANSWER_MS),
  });
  assert.equal(sessionRes.status, 200);
  await failGate.reached();

  // First poll retry also fails.
  const retry1Gate = gh.respondWhenGated(
    "commits(first:100,after:$endCursor)",
    "!error:HTTP 502 Bad Gateway",
  );
  t.after(() => retry1Gate.release());

  failGate.release();
  await sse.waitFor("check-annotations-updated", 1000);
  await withinMs(retry1Gate.reached(), 1000, "poller did not attempt first retry");

  // Second poll retry succeeds.
  const retry2Gate = gh.respondWhenGated("commits(first:100,after:$endCursor)", page1Json);
  gh.respondWhen("COMMITS_CUR_1", page2Json);
  t.after(() => retry2Gate.release());

  sse.events.length = 0;
  retry1Gate.release();
  await withinMs(
    retry2Gate.reached(),
    1000,
    "poller did not attempt second retry after first retry failed",
  );

  // While retry2Gate is held (after retry1 failed), the first-page map is still kept.
  const midRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const midBody = (await midRes.json()) as CommitChecksPayload;
  assert.equal(midBody.loading, false);
  assert.deepEqual(
    midBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.equal(midBody.checks[c2], undefined);

  retry2Gate.release();
  await sse.waitFor("check-annotations-updated", 1000);
  await gh.idle();

  const finalRes = await fetch(`${server.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const finalBody = (await finalRes.json()) as CommitChecksPayload;
  assert.equal(finalBody.loading, false);
  assert.deepEqual(
    finalBody.checks[c1]?.checks.map((c) => c.name),
    ["check-1"],
  );
  assert.deepEqual(
    finalBody.checks[c2]?.checks.map((c) => c.name),
    ["c2-check"],
  );
});
