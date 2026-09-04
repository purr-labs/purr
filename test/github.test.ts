import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";

import { currentRepoOrNull, pullRequestFor, pullRequestStatusFor } from "../src/github.ts";
import { remoteRepoOf } from "../src/git.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** A fake `gh` answering `repo view --json nameWithOwner`, first on PATH. */
const installFakeGh = (t: TestContext, script: string): void => {
  const bin = mkdtempSync(join(tmpdir(), "purr-fake-gh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
};

void test("cwd repo resolution follows gh's base-repo pick, not the origin remote", (t) => {
  // A fork clone: origin points at the fork, but gh resolves the base repo
  // (preferring the upstream remote). Bare PR numbers and /api/prs/recent
  // must scope to what gh says — psf/requests — never to the origin URL.
  const root = mkdtempSync(join(tmpdir(), "purr-fork-"));
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/someone/requests.git",
  ]);
  installFakeGh(
    t,
    `if [ "$1 $2" = "repo view" ]; then echo '{"nameWithOwner":"psf/requests"}'; else exit 1; fi`,
  );

  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  assert.equal(remoteRepoOf(root), "someone/requests", "origin names the fork");
  assert.equal(currentRepoOrNull(), "psf/requests", "gh names the base repo");
});

void test("currentRepoOrNull is null when gh cannot resolve a repo", (t) => {
  installFakeGh(t, "exit 1");
  assert.equal(currentRepoOrNull(), null);
});

/* -------------------------------------------- array-field normalization boundary
 *
 * `pullRequestFor`/`pullRequestStatusFor` are the ONE place raw `gh pr view`
 * JSON becomes `PullRequest`/`PullRequestStatus` — every array-shaped field
 * is defaulted to `[]` here if `gh`'s response omits it (an older/
 * differently-configured `gh`, or — as actually happened — a test fixture
 * built before a field existed), so every consumer downstream
 * (checks.ts's computeChecksRollup/computeReviewers, server.ts's assignees
 * mapping) can map/flatMap/iterate it unguarded. Parameterized: each field is
 * omitted IN TURN, one test per field, rather than one fixture that happens
 * to already carry every other field as `[]` (which would prove nothing
 * about the fields it never omits).
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A fully-populated `gh pr view --json <PR_FIELDS>` response, with one key
 * optionally deleted entirely (not set to `undefined` — an ACTUAL missing key,
 * matching what a real omitted `--json` field or a stale fixture produces). */
const fullPrJson = (omit?: string): string => {
  const raw: Record<string, unknown> = {
    id: "PR_1",
    number: 1,
    title: "t",
    body: "",
    url: "https://github.com/o/r/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "f1",
    headRefOid: "aaa",
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [{ oid: "aaa" }],
    files: [{ path: "f" }],
    reviewDecision: "",
    statusCheckRollup: [{ __typename: "CheckRun" }],
    reviewRequests: [{ login: "alice" }],
    latestReviews: [{ author: { login: "bob" } }],
    assignees: [{ login: "carol" }],
    updatedAt: "2026-01-01T00:00:00Z",
  };
  if (omit) delete raw[omit];
  return JSON.stringify(raw);
};

const fakeGhPrView = (t: TestContext, json: string): void => {
  installFakeGh(t, `if [ "$1 $2" = "pr view" ]; then echo '${json}'; else exit 1; fi`);
};

const PULL_REQUEST_ARRAY_FIELDS = [
  "commits",
  "files",
  "statusCheckRollup",
  "reviewRequests",
  "latestReviews",
  "assignees",
] as const;

for (const field of PULL_REQUEST_ARRAY_FIELDS) {
  void test(`pullRequestFor tolerates a gh response missing "${field}", defaulting it to []`, (t) => {
    fakeGhPrView(t, fullPrJson(field));
    const pr = pullRequestFor("o/r", 1);
    assert.ok(isRecord(pr));
    assert.deepEqual(pr[field as keyof typeof pr], []);
  });
}

void test("pullRequestFor leaves every array field alone when gh's response is fully populated", (t) => {
  fakeGhPrView(t, fullPrJson());
  const pr = pullRequestFor("o/r", 1);
  assert.deepEqual(pr.commits, [{ oid: "aaa" }]);
  assert.deepEqual(pr.assignees, [{ login: "carol" }]);
});

/** A fully-populated `gh pr view --json <PR_STATUS_FIELDS>` response, with one
 * key optionally deleted entirely. */
const fullStatusJson = (omit?: string): string => {
  const raw: Record<string, unknown> = {
    headRefOid: "aaa",
    updatedAt: "2026-01-01T00:00:00Z",
    statusCheckRollup: [{ __typename: "CheckRun" }],
    reviewRequests: [{ login: "alice" }],
    latestReviews: [{ author: { login: "bob" } }],
    state: "OPEN",
    isDraft: false,
    assignees: [{ login: "carol" }],
  };
  if (omit) delete raw[omit];
  return JSON.stringify(raw);
};

const PULL_REQUEST_STATUS_ARRAY_FIELDS = [
  "statusCheckRollup",
  "reviewRequests",
  "latestReviews",
  "assignees",
] as const;

for (const field of PULL_REQUEST_STATUS_ARRAY_FIELDS) {
  void test(`pullRequestStatusFor tolerates a gh response missing "${field}", defaulting it to []`, async (t) => {
    fakeGhPrView(t, fullStatusJson(field));
    const status = await pullRequestStatusFor("o/r", 1);
    assert.ok(isRecord(status));
    assert.deepEqual(status[field as keyof typeof status], []);
  });
}

void test("pullRequestStatusFor leaves every array field alone when gh's response is fully populated", async (t) => {
  fakeGhPrView(t, fullStatusJson());
  const status = await pullRequestStatusFor("o/r", 1);
  assert.deepEqual(status.reviewRequests, [{ login: "alice" }]);
  assert.deepEqual(status.assignees, [{ login: "carol" }]);
});
