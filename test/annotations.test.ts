import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import type {
  CheckAnnotationPayload,
  CheckAnnotationsPayload,
  CheckRunOutputPayload,
  CheckStatusPayload,
} from "@purr/api-types";

import {
  annotationRollupFor,
  computeCompletedRunsFingerprint,
  createAnnotationsCache,
  hasPendingCheckRun,
  mapCheckSuites,
  type CommitAnnotations,
} from "../src/annotations.ts";
import { checkKeyOf } from "../src/checks.ts";
import type { CheckSuiteWire } from "../src/github.ts";
import { startServer } from "../src/server.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { SignedOutError } from "../src/account/account.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";

/** Captured live GraphQL wire response from faux-org/demo#200 at head 5b6cfef29a0f638956d997229dfee985dbe68064 */
const REAL_PR_200_SUITES: CheckSuiteWire[] = [
  {
    checkRuns: {
      nodes: [
        {
          databaseId: 107088680480,
          name: "demo-style",
          detailsUrl: "https://github.com/faux-org/demo/actions/runs/35832670497/job/107088680480",
          annotations: {
            totalCount: 6,
            nodes: [
              {
                path: ".github",
                annotationLevel: "WARNING",
                title: "",
                message:
                  "Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/checkout@v4. For more information see: https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/",
                rawDetails: "",
                location: {
                  start: { line: 2, column: null },
                  end: { line: 2, column: null },
                },
              },
              {
                path: "examples/annotations/legacy-report.ts",
                annotationLevel: "WARNING",
                title: "no-console",
                message: "Unexpected console.log; use the report logger.",
                rawDetails: "",
                location: {
                  start: { line: 9, column: 3 },
                  end: { line: 9, column: 14 },
                },
              },
              {
                path: "examples/annotations/inventory.ts",
                annotationLevel: "WARNING",
                title: "max-function-lines",
                message:
                  "orderTotal is 11 lines long (limit 10).\nSplit the pricing steps into helpers.",
                rawDetails: "",
                location: {
                  start: { line: 21, column: null },
                  end: { line: 31, column: null },
                },
              },
              {
                path: "examples/annotations/inventory.ts",
                annotationLevel: "NOTICE",
                title: "todo",
                message: "Outstanding TODO.",
                rawDetails: "",
                location: {
                  start: { line: 27, column: 6 },
                  end: { line: 27, column: 9 },
                },
              },
              {
                path: "examples/annotations/inventory.ts",
                annotationLevel: "WARNING",
                title: "no-console",
                message: "Unexpected console.log; use the report logger.",
                rawDetails: "",
                location: {
                  start: { line: 17, column: 3 },
                  end: { line: 17, column: 14 },
                },
              },
              {
                path: ".github",
                annotationLevel: "NOTICE",
                title: "",
                message:
                  '"The ubuntu-latest label will migrate to Ubuntu 26 beginning October 19, 2026. For more information, see https://github.com/actions/runner-images/issues/14748"',
                rawDetails: "",
                location: {
                  start: { line: 1, column: null },
                  end: { line: 1, column: null },
                },
              },
            ],
          },
        },
        {
          databaseId: 107088680648,
          name: "demo-lint",
          detailsUrl: "https://github.com/faux-org/demo/actions/runs/35832670497/job/107088680648",
          annotations: {
            totalCount: 6,
            nodes: [
              {
                path: ".github",
                annotationLevel: "WARNING",
                title: "",
                message:
                  "Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/checkout@v4. For more information see: https://github.blog/changelog/2025-09-19-deprecation-of-node-20-on-github-actions-runners/",
                rawDetails: "",
                location: {
                  start: { line: 2, column: null },
                  end: { line: 2, column: null },
                },
              },
              {
                path: ".github",
                annotationLevel: "FAILURE",
                title: "",
                message: "Process completed with exit code 1.",
                rawDetails: "",
                location: {
                  start: { line: 8, column: null },
                  end: { line: 8, column: null },
                },
              },
              {
                path: "examples/annotations/untouched-config.ts",
                annotationLevel: "FAILURE",
                title: "no-explicit-any",
                message: "Unexpected any. Specify a concrete type.",
                rawDetails: "",
                location: {
                  start: { line: 3, column: 22 },
                  end: { line: 3, column: 26 },
                },
              },
              {
                path: "examples/annotations/inventory.ts",
                annotationLevel: "FAILURE",
                title: "no-explicit-any",
                message: "Unexpected any. Specify a concrete type.",
                rawDetails: "",
                location: {
                  start: { line: 33, column: 50 },
                  end: { line: 33, column: 54 },
                },
              },
              {
                path: "examples/annotations/inventory.ts",
                annotationLevel: "FAILURE",
                title: "no-explicit-any",
                message: "Unexpected any. Specify a concrete type.",
                rawDetails: "",
                location: {
                  start: { line: 12, column: 30 },
                  end: { line: 12, column: 34 },
                },
              },
              {
                path: ".github",
                annotationLevel: "NOTICE",
                title: "",
                message:
                  '"The ubuntu-latest label will migrate to Ubuntu 26 beginning October 19, 2026. For more information, see https://github.com/actions/runner-images/issues/14748"',
                rawDetails: "",
                location: {
                  start: { line: 1, column: null },
                  end: { line: 1, column: null },
                },
              },
            ],
          },
        },
      ],
    },
  },
];

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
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
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const prJsonWithCheckRuns = (
  headOid: string,
  checkRuns: { name: string; status: string; completedAt: string | null }[],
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
    reviewDecision: null,
    statusCheckRollup: checkRuns.map((c, i) => ({
      __typename: "CheckRun",
      name: c.name,
      status: c.status,
      conclusion: c.status === "COMPLETED" ? "SUCCESS" : null,
      detailsUrl: `https://github.com/octo/smoke/actions/runs/${i + 1}`,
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

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const makeCheck = (
  name: string,
  status: CheckStatusPayload["status"],
  options: Partial<CheckStatusPayload> = {},
): CheckStatusPayload => ({
  name,
  checkKey: options.checkKey ?? checkKeyOf(options.workflowName ?? null, name),
  workflowName: options.workflowName ?? null,
  status,
  conclusion: null,
  url: null,
  startedAt: null,
  completedAt: null,
  ...options,
});

const makeRun = (
  checkName: string,
  options: Partial<CheckRunOutputPayload> = {},
): CheckRunOutputPayload => ({
  checkName,
  checkKey: options.checkKey ?? checkKeyOf(options.workflowName ?? null, checkName),
  workflowName: options.workflowName ?? null,
  checkUrl: null,
  conclusion: "FAILURE",
  title: null,
  summary: null,
  text: null,
  annotationCount: 0,
  ...options,
});

const makeAnnotation = (
  id: string,
  checkName: string,
  path: string,
  options: Partial<CheckAnnotationPayload> = {},
): CheckAnnotationPayload => ({
  id,
  checkName,
  checkKey: options.checkKey ?? checkKeyOf(options.workflowName ?? null, checkName),
  workflowName: options.workflowName ?? null,
  checkUrl: null,
  path,
  startLine: 1,
  endLine: 1,
  startColumn: null,
  endColumn: null,
  level: "FAILURE",
  title: null,
  message: "",
  rawDetails: null,
  ...options,
});

void test("mapCheckSuites: maps empty string title and rawDetails to null from real PR #200 fixture", () => {
  const mapped = mapCheckSuites("5b6cfef29a0f638956d997229dfee985dbe68064", REAL_PR_200_SUITES);
  assert.equal(mapped.commit, "5b6cfef29a0f638956d997229dfee985dbe68064");
  assert.equal(mapped.runs.length, 2);
  assert.equal(mapped.annotations.length, 12);
  assert.equal(mapped.truncated.length, 0);

  // Runner-level annotation: title: "", rawDetails: "" in wire
  const runnerWarn = mapped.annotations.find((a) => a.id === "107088680480:0");
  assert.ok(runnerWarn);
  assert.equal(runnerWarn.title, null);
  assert.equal(runnerWarn.rawDetails, null);

  // Code annotation with real title: "no-console"
  const codeWarn = mapped.annotations.find((a) => a.id === "107088680480:1");
  assert.ok(codeWarn);
  assert.equal(codeWarn.title, "no-console");
  assert.equal(codeWarn.rawDetails, null); // rawDetails was "" in wire
});

void test("mapCheckSuites: keeps runner-level .github annotations with null columns in payload", () => {
  const mapped = mapCheckSuites("5b6cfef29a0f638956d997229dfee985dbe68064", REAL_PR_200_SUITES);
  const githubAnnotations = mapped.annotations.filter((a) => a.path === ".github");
  // demo-style has 2 (.github), demo-lint has 3 (.github)
  assert.equal(githubAnnotations.length, 5);

  for (const ann of githubAnnotations) {
    assert.equal(ann.path, ".github");
    assert.equal(ann.startColumn, null);
    assert.equal(ann.endColumn, null);
  }
});

void test("mapCheckSuites: passes columns through when present, null when absent", () => {
  const mapped = mapCheckSuites("5b6cfef29a0f638956d997229dfee985dbe68064", REAL_PR_200_SUITES);

  // legacy-report.ts has start line 9 col 3, end line 9 col 14
  const legacyAnn = mapped.annotations.find(
    (a) => a.path === "examples/annotations/legacy-report.ts",
  );
  assert.ok(legacyAnn);
  assert.equal(legacyAnn.startLine, 9);
  assert.equal(legacyAnn.endLine, 9);
  assert.equal(legacyAnn.startColumn, 3);
  assert.equal(legacyAnn.endColumn, 14);

  // inventory.ts multi-line 21..31 has columns null
  const multiLineAnn = mapped.annotations.find(
    (a) => a.path === "examples/annotations/inventory.ts" && a.startLine === 21,
  );
  assert.ok(multiLineAnn);
  assert.equal(multiLineAnn.startLine, 21);
  assert.equal(multiLineAnn.endLine, 31);
  assert.equal(multiLineAnn.startColumn, null);
  assert.equal(multiLineAnn.endColumn, null);
});

void test("mapCheckSuites: levels NOTICE, WARNING, FAILURE mapped, others dropped defensively", () => {
  const suites: CheckSuiteWire[] = [
    {
      checkRuns: {
        nodes: [
          {
            databaseId: 101,
            name: "test-run",
            detailsUrl: null,
            annotations: {
              totalCount: 5,
              nodes: [
                {
                  path: "a.ts",
                  annotationLevel: "NOTICE",
                  title: null,
                  message: "notice",
                  rawDetails: null,
                  location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
                },
                {
                  path: "b.ts",
                  annotationLevel: "WARNING",
                  title: null,
                  message: "warning",
                  rawDetails: null,
                  location: { start: { line: 2, column: 1 }, end: { line: 2, column: 2 } },
                },
                {
                  path: "c.ts",
                  annotationLevel: "FAILURE",
                  title: null,
                  message: "failure",
                  rawDetails: null,
                  location: { start: { line: 3, column: 1 }, end: { line: 3, column: 2 } },
                },
                {
                  path: "d.ts",
                  annotationLevel: "UNKNOWN_LEVEL",
                  title: null,
                  message: "unknown",
                  rawDetails: null,
                  location: { start: { line: 4, column: 1 }, end: { line: 4, column: 2 } },
                },
                {
                  path: "e.ts",
                  annotationLevel: null,
                  title: null,
                  message: "no level",
                  rawDetails: null,
                  location: { start: { line: 5, column: 1 }, end: { line: 5, column: 2 } },
                },
              ],
            },
          },
        ],
      },
    },
  ];

  const mapped = mapCheckSuites("head123", suites);
  assert.equal(mapped.annotations.length, 3);
  assert.deepEqual(
    mapped.annotations.map((a) => a.level),
    ["NOTICE", "WARNING", "FAILURE"],
  );
});

void test("mapCheckSuites: reports truncated when totalCount > nodes.length", () => {
  const suites: CheckSuiteWire[] = [
    {
      checkRuns: {
        nodes: [
          {
            databaseId: 202,
            name: "linter",
            detailsUrl: "https://example.com/check",
            annotations: {
              totalCount: 150,
              nodes: [
                {
                  path: "src/main.ts",
                  annotationLevel: "WARNING",
                  title: "warn",
                  message: "too many warnings",
                  rawDetails: null,
                  location: { start: { line: 10, column: null }, end: { line: 10, column: null } },
                },
              ],
            },
          },
          {
            databaseId: 203,
            name: "style",
            detailsUrl: null,
            annotations: {
              totalCount: 1,
              nodes: [
                {
                  path: "src/style.ts",
                  annotationLevel: "NOTICE",
                  title: null,
                  message: "ok",
                  rawDetails: null,
                  location: { start: { line: 1, column: null }, end: { line: 1, column: null } },
                },
              ],
            },
          },
        ],
      },
    },
  ];

  const mapped = mapCheckSuites("head456", suites);
  assert.equal(mapped.annotations.length, 2);
  assert.deepEqual(mapped.truncated, [
    {
      checkKey: checkKeyOf(null, "linter"),
      checkName: "linter",
      workflowName: null,
      shown: 1,
      total: 150,
    },
  ]);
});

void test("mapCheckSuites: runs with 0 annotations contribute nothing; empty suites return empty", () => {
  const suites: CheckSuiteWire[] = [
    {
      checkRuns: {
        nodes: [
          {
            databaseId: 301,
            name: "clean-run",
            detailsUrl: null,
            annotations: {
              totalCount: 0,
              nodes: [],
            },
          },
        ],
      },
    },
  ];

  const mapped = mapCheckSuites("head789", suites);
  assert.deepEqual(mapped, {
    commit: "head789",
    annotations: [],
    runs: [
      {
        checkKey: checkKeyOf(null, "clean-run"),
        checkName: "clean-run",
        workflowName: null,
        checkUrl: null,
        conclusion: null,
        title: null,
        summary: null,
        text: null,
        annotationCount: 0,
      },
    ],
    truncated: [],
  });

  assert.deepEqual(mapCheckSuites("head789", []), {
    commit: "head789",
    annotations: [],
    runs: [],
    truncated: [],
  });
  assert.deepEqual(mapCheckSuites("head789", null), {
    commit: "head789",
    annotations: [],
    runs: [],
    truncated: [],
  });
  assert.deepEqual(mapCheckSuites("head789", undefined), {
    commit: "head789",
    annotations: [],
    runs: [],
    truncated: [],
  });
});

void test("computeCompletedRunsFingerprint: computes sorted checkKey+completedAt, empty without completed runs", () => {
  const empty: CheckStatusPayload[] = [];
  assert.equal(computeCompletedRunsFingerprint(empty), "");

  const pendingOnly: CheckStatusPayload[] = [
    makeCheck("build", "IN_PROGRESS", { startedAt: "2026-09-01T00:00:00Z" }),
    makeCheck("test", "QUEUED"),
  ];
  assert.equal(computeCompletedRunsFingerprint(pendingOnly), "");

  const mixed: CheckStatusPayload[] = [
    makeCheck("test", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:02:00Z",
    }),
    makeCheck("lint", "COMPLETED", {
      conclusion: "FAILURE",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
    makeCheck("deploy", "IN_PROGRESS", { startedAt: "2026-09-01T00:00:00Z" }),
  ];
  assert.equal(
    computeCompletedRunsFingerprint(mixed),
    `${checkKeyOf(null, "lint")}:2026-09-01T00:01:00Z\n${checkKeyOf(null, "test")}:2026-09-01T00:02:00Z`,
  );
});

const makeAnnotationsCache = (account = fakeAccount(), scope = createDisposerScope()) =>
  createAnnotationsCache({ account, scope });

void test("AnnotationsCache: returns empty without calling fetcher if no completed check runs", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;
  const res = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks: [makeCheck("lint", "IN_PROGRESS", { startedAt: "2026-09-01T00:00:00Z" })],
    fetcher: async () => {
      calls++;
      return { commit: "commit1", annotations: [], runs: [], truncated: [] };
    },
  });

  assert.equal(calls, 0);
  assert.deepEqual(res, { commit: "commit1", annotations: [], runs: [], truncated: [] });
});

void test("AnnotationsCache: reuses cached entry while fingerprint is unchanged", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;
  const checks: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
  ];

  const payload1: CommitAnnotations = {
    commit: "commit1",
    annotations: [makeAnnotation("1:0", "lint", "a.ts", { level: "NOTICE", message: "hello" })],
    runs: [makeRun("lint", { conclusion: "SUCCESS", annotationCount: 1 })],
    truncated: [],
  };

  const res1 = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks,
    fetcher: async () => {
      calls++;
      return payload1;
    },
  });
  assert.equal(calls, 1);
  assert.equal(res1, payload1);

  // Call again with exact same completed runs
  const res2 = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks,
    fetcher: async () => {
      calls++;
      return payload1;
    },
  });
  assert.equal(calls, 1); // No new call!
  assert.equal(res2, payload1);
});

void test("AnnotationsCache: refetches when a new check run completes", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;

  const checksPass1: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
    makeCheck("test", "IN_PROGRESS", { startedAt: "2026-09-01T00:00:00Z" }),
  ];

  const payload1: CommitAnnotations = {
    commit: "commit1",
    annotations: [makeAnnotation("1:0", "lint", "a.ts", { level: "NOTICE", message: "hello" })],
    runs: [makeRun("lint", { conclusion: "SUCCESS", annotationCount: 1 })],
    truncated: [],
  };

  const payload2: CommitAnnotations = {
    commit: "commit1",
    annotations: [
      ...payload1.annotations,
      makeAnnotation("2:0", "test", "b.ts", {
        level: "FAILURE",
        message: "test failed",
        startLine: 2,
        endLine: 2,
      }),
    ],
    runs: [...payload1.runs, makeRun("test", { conclusion: "FAILURE", annotationCount: 1 })],
    truncated: [],
  };

  const res1 = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks: checksPass1,
    fetcher: async () => {
      calls++;
      return payload1;
    },
  });
  assert.equal(calls, 1);
  assert.equal(res1.annotations.length, 1);

  // Now "test" check run completes
  const checksPass2: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
    makeCheck("test", "COMPLETED", {
      conclusion: "FAILURE",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:02:00Z",
    }),
  ];

  const res2 = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks: checksPass2,
    fetcher: async () => {
      calls++;
      return payload2;
    },
  });
  assert.equal(calls, 2);
  assert.equal(res2.annotations.length, 2);
});

void test("AnnotationsCache: failure is not cached, subsequent request retries", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;
  const checks: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
  ];

  // Call 1 fails
  await assert.rejects(
    () =>
      cache.getAnnotations({
        sessionKey: "owner/repo#1",
        commit: "commit1",
        checks,
        fetcher: async () => {
          calls++;
          throw new Error("GitHub GraphQL network error");
        },
      }),
    { message: "GitHub GraphQL network error" },
  );
  assert.equal(calls, 1);

  // Call 2 with identical checks should retry (call fetcher again)
  const payload: CommitAnnotations = {
    commit: "commit1",
    annotations: [],
    runs: [],
    truncated: [],
  };
  const res2 = await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks,
    fetcher: async () => {
      calls++;
      return payload;
    },
  });
  assert.equal(calls, 2);
  assert.equal(res2, payload);
});

void test("AnnotationsCache: concurrent requests for same key share one in-flight promise", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;
  const deferred = Promise.withResolvers<CommitAnnotations>();
  const checks: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
  ];

  const payload: CommitAnnotations = {
    commit: "commit1",
    annotations: [],
    runs: [],
    truncated: [],
  };

  const req1 = cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks,
    fetcher: () => {
      calls++;
      return deferred.promise;
    },
  });

  const req2 = cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commit1",
    checks,
    fetcher: () => {
      calls++;
      return Promise.resolve(payload);
    },
  });

  assert.equal(calls, 1);
  deferred.resolve(payload);

  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(res1, payload);
  assert.equal(res2, payload);
  assert.equal(calls, 1);
});

void test("AnnotationsCache: isolates entries by commit and session key", async () => {
  const cache = makeAnnotationsCache();
  let calls = 0;
  const checks: CheckStatusPayload[] = [
    makeCheck("lint", "COMPLETED", {
      conclusion: "SUCCESS",
      startedAt: "2026-09-01T00:00:00Z",
      completedAt: "2026-09-01T00:01:00Z",
    }),
  ];

  await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commitA",
    checks,
    fetcher: async () => {
      calls++;
      return { commit: "commitA", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(calls, 1);

  // Different commit for same session
  await cache.getAnnotations({
    sessionKey: "owner/repo#1",
    commit: "commitB",
    checks,
    fetcher: async () => {
      calls++;
      return { commit: "commitB", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(calls, 2);

  // Different session for same commit
  await cache.getAnnotations({
    sessionKey: "owner/repo#2",
    commit: "commitA",
    checks,
    fetcher: async () => {
      calls++;
      return { commit: "commitA", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(calls, 3);
});

void test("Route GET annotations: end-to-end with fake gh harness", async (t) => {
  const root = tmpDir(t, "purr-annotations-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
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
  const pr = `${base}/api/pr/octo/smoke/1`;

  // 1. Open session with 1 completed check run
  queueNext(
    prJsonWithCheckRuns(headOid, [
      { name: "lint", status: "COMPLETED", completedAt: "2026-09-01T00:00:30Z" },
    ]),
  );
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // 2. Fetch annotations: fake gh answers the checkSuites query
  const fakeSuitesPayload = JSON.stringify({
    data: {
      repository: {
        object: {
          checkSuites: {
            nodes: [
              {
                checkRuns: {
                  nodes: [
                    {
                      databaseId: 999,
                      name: "lint",
                      detailsUrl: "https://github.com/octo/smoke/actions/runs/1",
                      conclusion: "FAILURE",
                      completedAt: "2026-09-01T00:00:30Z",
                      title: null,
                      summary: null,
                      text: null,
                      annotations: {
                        totalCount: 1,
                        nodes: [
                          {
                            path: "file.txt",
                            annotationLevel: "FAILURE",
                            title: "lint-err",
                            message: "Trailing whitespace",
                            rawDetails: "details",
                            location: {
                              start: { line: 1, column: 1 },
                              end: { line: 1, column: 5 },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

  gh.respondWhen("checkSuites", fakeSuitesPayload);
  const annRes = await fetch(`${pr}/annotations`);
  assert.equal(annRes.status, 200);
  const annBody = await json<CheckAnnotationsPayload>(annRes);
  assert.equal(annBody.scope, "head");
  assert.equal(annBody.view, headOid);
  assert.equal(annBody.head, headOid);
  assert.equal(annBody.runs.length, 1);
  assert.equal(annBody.runs[0]!.checkName, "lint");
  assert.equal(annBody.runs[0]!.annotationCount, 1);
  assert.equal(annBody.runs[0]!.conclusion, "FAILURE");
  assert.equal(annBody.items.length, 1);
  assert.equal(annBody.items[0]!.annotation.id, "999:0");
  assert.equal(annBody.items[0]!.annotation.level, "FAILURE");
  assert.equal(annBody.items[0]!.annotation.title, "lint-err");
  assert.equal(annBody.items[0]!.annotation.message, "Trailing whitespace");
  assert.equal(annBody.items[0]!.annotation.startLine, 1);
  assert.equal(annBody.items[0]!.annotation.startColumn, 1);
  assert.equal(annBody.items[0]!.sourceRev, headOid);
  assert.equal(annBody.items[0]!.provenance, null);

  // 3. Repeated GET /annotations serves from cache without any gh call
  const callsBefore = gh.requests().length;
  const annRes2 = await fetch(`${pr}/annotations`);
  assert.equal(annRes2.status, 200);
  const annBody2 = await json<CheckAnnotationsPayload>(annRes2);
  assert.deepEqual(annBody2, annBody);
  assert.equal(gh.requests().length, callsBefore);
});

void test("Route GET annotations: returns empty without calling gh when no completed checks", async (t) => {
  const root = tmpDir(t, "purr-annotations-no-completed-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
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
  const pr = `${base}/api/pr/octo/smoke/1`;

  // 1. Open session with IN_PROGRESS check run only
  queueNext(
    prJsonWithCheckRuns(headOid, [{ name: "lint", status: "IN_PROGRESS", completedAt: null }]),
  );
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // 2. GET annotations should answer immediately with 0 annotations and make NO checkSuites gh calls
  const callsBefore = gh.requests().length;
  const annRes = await fetch(`${pr}/annotations`);
  assert.equal(annRes.status, 200);
  const annBody = await json<CheckAnnotationsPayload>(annRes);
  assert.deepEqual(annBody, {
    scope: "head",
    view: headOid,
    head: headOid,
    items: [],
    runs: [],
    truncated: [],
  });
  // Ensure no new gh calls were made
  assert.equal(gh.requests().length, callsBefore);
});

void test("mapCheckSuites: selects latest attempt from real PR #200 multi-attempt fixture (annot-all-runs.json)", () => {
  const raw = JSON.parse(
    readFileSync(new URL("./fixtures/annot-all-runs.json", import.meta.url), "utf8"),
  );
  const suites: CheckSuiteWire[] = raw.data.repository.object.checkSuites.nodes;
  const mapped = mapCheckSuites("head200", suites);

  assert.equal(mapped.commit, "head200");
  assert.equal(mapped.runs.length, 2);
  assert.deepEqual(mapped.runs, [
    {
      checkKey: checkKeyOf(null, "demo-lint"),
      checkName: "demo-lint",
      workflowName: null,
      checkUrl: "https://github.com/faux-org/demo/actions/runs/35840008418/job/107155751601",
      conclusion: "FAILURE",
      title: null,
      summary: null,
      text: null,
      annotationCount: 6,
    },
    {
      checkKey: checkKeyOf(null, "demo-style"),
      checkName: "demo-style",
      workflowName: null,
      checkUrl: "https://github.com/faux-org/demo/actions/runs/35840008418/job/107155751272",
      conclusion: "SUCCESS",
      title: null,
      summary: null,
      text: null,
      annotationCount: 6,
    },
  ]);

  assert.equal(mapped.annotations.length, 12);
  // Result must contain demo-style's 6 annotations from latest real attempt 107155751272 (NOT copied 107155526999, NOT older 107112559676)
  const styleAnnotations = mapped.annotations.filter((a) => a.checkName === "demo-style");
  assert.equal(styleAnnotations.length, 6);
  for (const ann of styleAnnotations) {
    assert.ok(ann.id.startsWith("107155751272:"));
  }

  // And demo-lint's 6 from 107155751601
  const lintAnnotations = mapped.annotations.filter((a) => a.checkName === "demo-lint");
  assert.equal(lintAnnotations.length, 6);
  for (const ann of lintAnnotations) {
    assert.ok(ann.id.startsWith("107155751601:"));
  }

  // No duplicated annotations
  const ids = new Set(mapped.annotations.map((a) => a.id));
  assert.equal(ids.size, 12);
});

void test("mapCheckSuites fallback: latest copied attempt with 0 annotations falls back to older identical attempt", () => {
  const suites: CheckSuiteWire[] = [
    {
      checkRuns: {
        nodes: [
          // Older passing attempt with annotations
          {
            databaseId: 100,
            name: "demo-style",
            detailsUrl: "https://example.com/job/100",
            conclusion: "SUCCESS",
            completedAt: "2026-09-23T08:56:55Z",
            title: null,
            summary: null,
            text: null,
            annotations: {
              totalCount: 2,
              nodes: [
                {
                  path: "src/style.ts",
                  annotationLevel: "NOTICE",
                  title: "style-1",
                  message: "line 1 notice",
                  rawDetails: null,
                  location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
                },
                {
                  path: "src/style.ts",
                  annotationLevel: "WARNING",
                  title: "style-2",
                  message: "line 2 warning",
                  rawDetails: null,
                  location: { start: { line: 2, column: 1 }, end: { line: 2, column: 10 } },
                },
              ],
            },
          },
          // Latest attempt: copied by re-run with 0 annotations, same conclusion and completedAt
          {
            databaseId: 200,
            name: "demo-style",
            detailsUrl: "https://example.com/job/200",
            conclusion: "SUCCESS",
            completedAt: "2026-09-23T08:56:55Z",
            title: null,
            summary: null,
            text: null,
            annotations: {
              totalCount: 0,
              nodes: [],
            },
          },
        ],
      },
    },
  ];

  const mapped = mapCheckSuites("head123", suites);
  assert.equal(mapped.runs.length, 1);
  assert.equal(mapped.runs[0]!.checkName, "demo-style");
  assert.equal(mapped.runs[0]!.checkUrl, "https://example.com/job/200");
  assert.equal(mapped.runs[0]!.conclusion, "SUCCESS");
  assert.equal(mapped.runs[0]!.annotationCount, 2);

  assert.equal(mapped.annotations.length, 2);
  assert.equal(mapped.annotations[0]!.id, "100:0");
  assert.equal(mapped.annotations[1]!.id, "100:1");
});

void test("mapCheckSuites fallback: no fallback when completedAt differs between latest and older attempt", () => {
  const suites: CheckSuiteWire[] = [
    {
      checkRuns: {
        nodes: [
          // Older passing attempt
          {
            databaseId: 100,
            name: "demo-style",
            detailsUrl: "https://example.com/job/100",
            conclusion: "SUCCESS",
            completedAt: "2026-09-23T08:56:55Z",
            title: null,
            summary: null,
            text: null,
            annotations: {
              totalCount: 2,
              nodes: [
                {
                  path: "src/style.ts",
                  annotationLevel: "NOTICE",
                  title: "style-1",
                  message: "line 1 notice",
                  rawDetails: null,
                  location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
                },
              ],
            },
          },
          // Latest attempt: 0 annotations, same conclusion, but DIFFERENT completedAt
          {
            databaseId: 200,
            name: "demo-style",
            detailsUrl: "https://example.com/job/200",
            conclusion: "SUCCESS",
            completedAt: "2026-09-23T09:00:00Z",
            title: null,
            summary: null,
            text: null,
            annotations: {
              totalCount: 0,
              nodes: [],
            },
          },
        ],
      },
    },
  ];

  const mapped = mapCheckSuites("head123", suites);
  assert.equal(mapped.runs.length, 1);
  assert.equal(mapped.runs[0]!.annotationCount, 0);
  assert.equal(mapped.annotations.length, 0);
});

void test("Route GET annotations: ?commit= parameter (PR commit, unknown oid, head default)", async (t) => {
  const root = tmpDir(t, "purr-annotations-commit-param-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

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
  writeFileSync(join(cloneDir, "file.txt"), "first change\n");
  git(cloneDir, "commit", "-aqm", "commit 1");
  const commit1Oid = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(join(cloneDir, "file.txt"), "second change\n");
  git(cloneDir, "commit", "-aqm", "commit 2 (head)");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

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
  const pr = `${base}/api/pr/octo/smoke/1`;

  // Respond to COMMIT_CHECKS_QUERY
  const commitChecksPayload = JSON.stringify({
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
                          name: "commit1-lint",
                          conclusion: "SUCCESS",
                          status: "COMPLETED",
                          detailsUrl: "https://github.com/octo/smoke/actions/runs/101",
                          startedAt: "2026-09-01T00:00:00Z",
                          completedAt: "2026-09-01T00:00:20Z",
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
  gh.respondWhen("commits(first:100)", commitChecksPayload);

  // Open session with 2 commits and 1 completed check run on head
  const prPayload = rawPrResponse({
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
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 2, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "head-lint",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/octo/smoke/actions/runs/201",
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:00:30Z",
      },
    ],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

  queueNext(prPayload);
  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);

  // Wire payload for head checkSuites query
  const headSuitesPayload = JSON.stringify({
    data: {
      repository: {
        object: {
          checkSuites: {
            nodes: [
              {
                checkRuns: {
                  nodes: [
                    {
                      databaseId: 201,
                      name: "head-lint",
                      detailsUrl: "https://github.com/octo/smoke/actions/runs/201",
                      conclusion: "FAILURE",
                      completedAt: "2026-09-01T00:00:30Z",
                      title: null,
                      summary: null,
                      text: null,
                      annotations: {
                        totalCount: 1,
                        nodes: [
                          {
                            path: "file.txt",
                            annotationLevel: "FAILURE",
                            title: "head-err",
                            message: "head error",
                            rawDetails: null,
                            location: {
                              start: { line: 1, column: 1 },
                              end: { line: 1, column: 1 },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

  // Wire payload for commit1 checkSuites query
  const commit1SuitesPayload = JSON.stringify({
    data: {
      repository: {
        object: {
          checkSuites: {
            nodes: [
              {
                checkRuns: {
                  nodes: [
                    {
                      databaseId: 101,
                      name: "commit1-lint",
                      detailsUrl: "https://github.com/octo/smoke/actions/runs/101",
                      conclusion: "SUCCESS",
                      completedAt: "2026-09-01T00:00:20Z",
                      title: null,
                      summary: null,
                      text: null,
                      annotations: {
                        totalCount: 1,
                        nodes: [
                          {
                            path: "file.txt",
                            annotationLevel: "NOTICE",
                            title: "commit1-info",
                            message: "commit 1 notice",
                            rawDetails: null,
                            location: {
                              start: { line: 1, column: 1 },
                              end: { line: 1, column: 1 },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });

  // 1. Unknown commit oid -> 400
  const badRes = await fetch(`${pr}/annotations?scope=0123456789012345678901234567890123456789`);
  assert.equal(badRes.status, 400);

  // Malformed scope -> 400
  const malformedRes = await fetch(`${pr}/annotations?scope=not-a-valid-scope`);
  assert.equal(malformedRes.status, 400);

  // 2. Default (omitted ?scope=) -> head
  gh.respondWhen("checkSuites", headSuitesPayload);
  const headRes = await fetch(`${pr}/annotations`);
  assert.equal(headRes.status, 200);
  const headBody = await json<CheckAnnotationsPayload>(headRes);
  assert.equal(headBody.scope, "head");
  assert.equal(headBody.view, headOid);
  assert.equal(headBody.head, headOid);
  assert.equal(headBody.runs.length, 1);
  assert.equal(headBody.runs[0]!.checkName, "head-lint");
  assert.equal(headBody.items[0]!.annotation.title, "head-err");
  assert.equal(headBody.items[0]!.provenance, null);

  // 3. PR commit ?scope=<commit1Oid> -> fetches that oid, view is commit1Oid
  gh.respondWhen("checkSuites", commit1SuitesPayload);
  const commit1Res = await fetch(`${pr}/annotations?scope=${commit1Oid}`);
  assert.equal(commit1Res.status, 200);
  const commit1Body = await json<CheckAnnotationsPayload>(commit1Res);
  assert.equal(commit1Body.scope, commit1Oid);
  assert.equal(commit1Body.view, commit1Oid);
  assert.equal(commit1Body.head, headOid);
  assert.equal(commit1Body.runs.length, 1);
  assert.equal(commit1Body.runs[0]!.checkName, "commit1-lint");
  assert.equal(commit1Body.items[0]!.annotation.title, "commit1-info");
  assert.equal(commit1Body.items[0]!.provenance, "commit");

  // Verify that gh was actually invoked with the commit1 oid
  const lastReq = gh.requests().at(-1);
  assert.ok(lastReq);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const lastReqBody = lastReq.body as { variables?: Record<string, unknown> };
  assert.equal(lastReqBody.variables?.commit, commit1Oid);

  // 4. Explicit ?scope=head -> head
  const headExplicitRes = await fetch(`${pr}/annotations?scope=head`);
  assert.equal(headExplicitRes.status, 200);
  const headExplicitBody = await json<CheckAnnotationsPayload>(headExplicitRes);
  assert.equal(headExplicitBody.scope, "head");
  assert.equal(headExplicitBody.view, headOid);
  assert.equal(headExplicitBody.head, headOid);
  assert.deepEqual(headExplicitBody, headBody);
});

const completedCheck = (name: string, completedAt: string): CheckStatusPayload =>
  makeCheck(name, "COMPLETED", { conclusion: "FAILURE", completedAt });

const emptyPayload = (commit: string, runNames: string[]): CommitAnnotations => ({
  commit,
  annotations: [],
  runs: runNames.map((checkName) => makeRun(checkName, { conclusion: "FAILURE" })),
  truncated: [],
});

void test("AnnotationsCache: a request made after a check completed never joins a fetch started before it", async () => {
  const cache = makeAnnotationsCache();
  const lintOnly = [completedCheck("lint", "2026-09-23T10:00:00Z")];
  const lintAndTest = [...lintOnly, completedCheck("test", "2026-09-23T10:01:00Z")];
  const common = { sessionKey: "o/r#1", commit: "A" };
  const early = Promise.withResolvers<CommitAnnotations>();
  let lateFetches = 0;

  const first = cache.getAnnotations({ ...common, checks: lintOnly, fetcher: () => early.promise });
  const second = cache.getAnnotations({
    ...common,
    checks: lintAndTest,
    fetcher: async () => {
      lateFetches++;
      return emptyPayload("A", ["lint", "test"]);
    },
  });
  early.resolve(emptyPayload("A", ["lint"]));
  await first;

  assert.equal(lateFetches, 1);
  assert.deepEqual(
    (await second).runs.map((run) => run.checkName),
    ["lint", "test"],
  );
  // And the OLDER fetch, which finished after the newer one started, did not
  // overwrite the newer result: the current fingerprint is served from cache.
  const again = await cache.getAnnotations({
    ...common,
    checks: lintAndTest,
    fetcher: async () => {
      throw new Error("should be cached");
    },
  });
  assert.deepEqual(
    again.runs.map((run) => run.checkName),
    ["lint", "test"],
  );
});

void test("annotationRollupFor: after a push, the new head's running checks never fingerprint the session head", () => {
  const settled = [
    {
      __typename: "CheckRun",
      name: "lint",
      status: "COMPLETED",
      conclusion: "FAILURE",
      completedAt: "2026-09-23T10:00:00Z",
    },
  ];
  const newHeadRunning = {
    headOid: "B",
    checks: {
      overall: "running" as const,
      checks: [makeCheck("lint", "IN_PROGRESS")],
    },
  };
  const forA = annotationRollupFor("A", {
    polled: newHeadRunning,
    isHead: true,
    ownRollup: undefined,
    sessionHeadRollup: settled,
  });
  assert.deepEqual(
    forA.map((check) => [check.name, check.status]),
    [["lint", "COMPLETED"]],
  );
  // While the poller is still on A, its (fresher) rollup is the one used.
  const polledOnA = annotationRollupFor("A", {
    polled: { ...newHeadRunning, headOid: "A" },
    isHead: true,
    ownRollup: undefined,
    sessionHeadRollup: settled,
  });
  assert.equal(polledOnA[0]!.status, "IN_PROGRESS");
});

const workflowSuite = (workflow: string, id: number, conclusion: string): CheckSuiteWire => ({
  workflowRun: { workflow: { name: workflow } },
  checkRuns: {
    nodes: [
      {
        databaseId: id,
        name: "test",
        detailsUrl: null,
        conclusion,
        completedAt: "2026-09-23T10:00:00Z",
        annotations: { totalCount: 0, nodes: [] },
      },
    ],
  },
});

void test("mapCheckSuites: two workflows' same-named jobs keep distinct identities", () => {
  const payload = mapCheckSuites("A", [
    workflowSuite("ci", 1, "SUCCESS"),
    workflowSuite("nightly", 2, "FAILURE"),
  ]);
  assert.deepEqual(
    payload.runs.map((run) => [run.workflowName, run.checkName, run.conclusion]),
    [
      ["ci", "test", "SUCCESS"],
      ["nightly", "test", "FAILURE"],
    ],
  );
  assert.notEqual(payload.runs[0]!.checkKey, payload.runs[1]!.checkKey);
});

const pendingRun = (status: string) => ({
  __typename: "CheckRun",
  name: "build",
  status,
  completedAt: null,
});

void test("hasPendingCheckRun: only an unfinished check RUN counts; a never-reporting legacy status does not", () => {
  // A required status that never reports ("Expected — waiting for status"):
  // counting it would re-read every commit's rollup on every poll, forever.
  const expected = { __typename: "StatusContext", context: "ci/required", state: "EXPECTED" };
  assert.equal(hasPendingCheckRun(new Map([["c1", [expected]]])), false);
  assert.equal(
    hasPendingCheckRun(
      new Map([
        ["c1", [expected]],
        ["c2", null],
      ]),
    ),
    false,
  );
  assert.equal(hasPendingCheckRun(new Map([["c1", [expected, pendingRun("IN_PROGRESS")]]])), true);
  assert.equal(hasPendingCheckRun(new Map([["c1", [pendingRun("QUEUED")]]])), true);
  assert.equal(hasPendingCheckRun(new Map([["c1", [pendingRun("COMPLETED")]]])), false);
});

void test("annotations: an ok answer under account A is not served under B", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let fetchCount = 0;
  const cache = createAnnotationsCache({ account, scope });
  const checks = [completedCheck("ci", "2026-09-01T00:00:00Z")];

  await cache.getAnnotations({
    sessionKey: "s1",
    commit: "c1",
    checks,
    fetcher: async () => {
      fetchCount++;
      return { commit: "c1", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(fetchCount, 1);

  // Cached under same account
  await cache.getAnnotations({
    sessionKey: "s1",
    commit: "c1",
    checks,
    fetcher: async () => {
      fetchCount++;
      return { commit: "c1", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(fetchCount, 1);

  // Switch to Bob
  account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  await cache.getAnnotations({
    sessionKey: "s1",
    commit: "c1",
    checks,
    fetcher: async () => {
      fetchCount++;
      return { commit: "c1", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(fetchCount, 2, "annotations must not be served across account switch");
});

void test("annotations: a signed-out answer is not served after sign-in", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let fetchCount = 0;
  const cache = createAnnotationsCache({ account, scope });
  const checks = [completedCheck("ci", "2026-09-01T00:00:00Z")];

  await account.signOut();
  await assert.rejects(
    cache.getAnnotations({
      sessionKey: "s1",
      commit: "c1",
      checks,
      fetcher: async () => {
        fetchCount++;
        throw new SignedOutError("signed out");
      },
    }),
  );

  await account.useGh();
  await cache.getAnnotations({
    sessionKey: "s1",
    commit: "c1",
    checks,
    fetcher: async () => {
      fetchCount++;
      return { commit: "c1", annotations: [], runs: [], truncated: [] };
    },
  });
  assert.equal(fetchCount, 2, "must retry after sign-in");
});

void test("annotations: old loader completing after reset does not delete current flight", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const cache = createAnnotationsCache({ account, scope });
  const f0 = [completedCheck("lint", "2026-09-23T10:00:00Z")];
  const f1 = [
    completedCheck("lint", "2026-09-23T10:00:00Z"),
    completedCheck("test", "2026-09-23T10:01:00Z"),
  ];
  const common = { sessionKey: "o/r#1", commit: "A" };

  let f0Fetches = 0;
  // Seed F0 in generation 1
  await cache.getAnnotations({
    ...common,
    checks: f0,
    fetcher: async () => {
      f0Fetches++;
      return emptyPayload("A", ["lint"]);
    },
  });
  assert.equal(f0Fetches, 1);

  // Start F1 in generation 1 (gated in flight)
  const f1Promise = Promise.withResolvers<CommitAnnotations>();
  const oldFlight = cache.getAnnotations({
    ...common,
    checks: f1,
    fetcher: () => f1Promise.promise,
  });

  // Account reset to generation 2
  account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  // In generation 2, fetch F0
  await cache.getAnnotations({
    ...common,
    checks: f0,
    fetcher: async () => {
      f0Fetches++;
      return emptyPayload("A", ["lint"]);
    },
  });
  assert.equal(f0Fetches, 2);

  // Old generation F1 settles now
  f1Promise.resolve(emptyPayload("A", ["lint", "test"]));
  await oldFlight;

  // Next query for F0 in generation 2 MUST be served from cache (not deleted by old F1)
  await cache.getAnnotations({
    ...common,
    checks: f0,
    fetcher: async () => {
      f0Fetches++;
      return emptyPayload("A", ["lint"]);
    },
  });
  assert.equal(f0Fetches, 2, "old loader completing must not delete current F0 cache entry");
});
