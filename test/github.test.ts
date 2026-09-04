import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";

// Aliased: this file has its own tiny shell-script `installFakeGh` for the
// `repo view` cases; the shared helper is here only for the one test that needs
// argv RECORDING (to prove zero calls were made).
import { installFakeGh as installRecordingGh } from "./helpers/fakeGh.ts";
import {
  currentRepoOrNull,
  mergePullRequest,
  pullRequestFor,
  pullRequestStatusFor,
} from "../src/github.ts";
import { remoteRepoOf } from "../src/git.ts";
import { deriveLifecycle } from "../src/reviewState.ts";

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
    reviewDecision: "APPROVED",
    statusCheckRollup: [{ __typename: "CheckRun" }],
    reviewRequests: [{ login: "alice" }],
    latestReviews: [{ author: { login: "bob" } }],
    assignees: [{ login: "carol" }],
    updatedAt: "2026-01-01T00:00:00Z",
    mergedAt: "2026-01-02T00:00:00Z",
    mergedBy: { login: "dana" },
    mergeCommit: { oid: "deadbeef" },
    closedAt: "2026-01-02T00:00:00Z",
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

/* ---------------------------------------------- bot-author normalization
 *
 * `gh pr view --json author`'s OWN convention for a bot author: `login`
 * comes back prefixed `app/<login>` (verified live: a Dependabot-authored
 * PR gives `{"is_bot":true,"login":"app/dependabot"}`) — `normalizeGhAuthor`
 * (src/github.ts) strips it and synthesizes an `apps/<slug>` url, so a
 * bot-authored PR's byline never shows the raw `app/dependabot` form, and
 * `mentionParticipants`'s author entry gets the same real `kind`/`url` a
 * bot commenter/reviewer already does.
 */
const fullPrJsonWithAuthor = (author: unknown): string => {
  const raw: unknown = JSON.parse(fullPrJson());
  if (!isRecord(raw)) throw new Error("fullPrJson() must parse to an object");
  raw.author = author;
  return JSON.stringify(raw);
};

void test("pullRequestFor strips the app/ prefix from a bot author's login and synthesizes its apps/<slug> url", (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: true, login: "app/dependabot" }));
  const pr = pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, {
    is_bot: true,
    login: "dependabot",
    url: "https://github.com/apps/dependabot",
  });
});

void test("pullRequestFor leaves a human author untouched (no prefix, no synthesized url)", (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: false, login: "BagToad", name: "Kynan Ware" }));
  const pr = pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, { is_bot: false, login: "BagToad", name: "Kynan Ware" });
});

void test("pullRequestFor treats a missing is_bot the same as false", (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ login: "octocat" }));
  const pr = pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, { login: "octocat" });
});

void test("pullRequestFor tolerates a deleted/ghost account (gh's own author: null) without throwing", (t) => {
  // Verified live: `gh pr view --json author` returns `{"author":null}` for
  // a PR whose author's account no longer exists. `normalizeGhAuthor` used
  // to dereference `.is_bot` unconditionally — a real TypeError, not a
  // theoretical one — which meant opening any such PR failed outright.
  fakeGhPrView(t, fullPrJsonWithAuthor(null));
  const pr = pullRequestFor("o/r", 1);
  assert.equal(pr.author, null);
});

void test("pullRequestFor skips url synthesis for a bot author with an empty login", (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: true, login: "" }));
  const pr = pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, { is_bot: true, login: "" });
});

/**
 * The review-state layer's nullable scalar/object fields — same boundary,
 * same "omitted key defaults to null" guard (`orNull`), for
 * `deriveReviewState`/`deriveLifecycle`'s inputs (see `src/reviewState.ts`).
 * `reviewDecision` is `string | null` but a `""` (the common unprotected-
 * repo case) is a real value, not a missing one, so it isn't in this table —
 * only an ACTUALLY missing key exercises `orNull`.
 */
const PULL_REQUEST_NULLABLE_FIELDS = [
  "reviewDecision",
  "mergedAt",
  "mergedBy",
  "mergeCommit",
  "closedAt",
] as const;

for (const field of PULL_REQUEST_NULLABLE_FIELDS) {
  void test(`pullRequestFor tolerates a gh response missing "${field}", defaulting it to null`, (t) => {
    fakeGhPrView(t, fullPrJson(field));
    const pr = pullRequestFor("o/r", 1);
    assert.ok(isRecord(pr));
    assert.equal(pr[field as keyof typeof pr], null);
  });
}

void test("pullRequestFor leaves every nullable field alone when gh's response is fully populated", (t) => {
  fakeGhPrView(t, fullPrJson());
  const pr = pullRequestFor("o/r", 1);
  assert.equal(pr.reviewDecision, "APPROVED");
  assert.equal(pr.mergedAt, "2026-01-02T00:00:00Z");
  assert.deepEqual(pr.mergedBy, { login: "dana" });
  assert.deepEqual(pr.mergeCommit, { oid: "deadbeef" });
  assert.equal(pr.closedAt, "2026-01-02T00:00:00Z");
});

/**
 * F18 (adversarial review): a merged-PR lifecycle case off the fake `gh` —
 * end to end, from a raw `gh pr view --json` response through
 * `pullRequestFor`'s parsing/normalization to `deriveLifecycle`'s actual
 * `PrLifecyclePayload.merged`. `test/reviewState.test.ts` already covers
 * `deriveLifecycle` as a pure function directly, and the nullable-field
 * table above already covers `pullRequestFor`'s parsing of `mergedAt`/
 * `mergedBy`/`mergeCommit` — this is the one test that chains both real
 * layers together, the shape nothing else here exercised.
 */
void test("a merged PR's gh response flows through to a real PrLifecyclePayload.merged", (t) => {
  const merged = { ...JSON.parse(fullPrJson()), state: "MERGED" };
  fakeGhPrView(t, JSON.stringify(merged));
  const pr = pullRequestFor("o/r", 1);
  const lifecycle = deriveLifecycle({
    state: pr.state,
    mergedAt: pr.mergedAt,
    mergedBy: pr.mergedBy,
    mergeCommit: pr.mergeCommit,
    baseRefName: pr.baseRefName,
    closedAt: pr.closedAt,
  });
  assert.deepEqual(lifecycle, {
    merged: {
      by: "dana",
      at: "2026-01-02T00:00:00Z",
      commitOid: "deadbeef",
      into: "main",
    },
    closedAt: "2026-01-02T00:00:00Z",
  });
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
    reviewDecision: "APPROVED",
    baseRefName: "main",
    mergedAt: "2026-01-02T00:00:00Z",
    mergedBy: { login: "dana" },
    mergeCommit: { oid: "deadbeef" },
    closedAt: "2026-01-02T00:00:00Z",
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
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

/** Same nullable-field boundary as `pullRequestFor`'s own table above,
 * for the status poll's narrower field list (`PR_STATUS_FIELDS`). */
const PULL_REQUEST_STATUS_NULLABLE_FIELDS = [
  "reviewDecision",
  "mergedAt",
  "mergedBy",
  "mergeCommit",
  "closedAt",
  // A `gh` old enough not to answer these omits the keys entirely — the same
  // undefined-not-null shape every other nullable field arrives in.
  "mergeStateStatus",
  "mergeable",
] as const;

for (const field of PULL_REQUEST_STATUS_NULLABLE_FIELDS) {
  void test(`pullRequestStatusFor tolerates a gh response missing "${field}", defaulting it to null`, async (t) => {
    fakeGhPrView(t, fullStatusJson(field));
    const status = await pullRequestStatusFor("o/r", 1);
    assert.ok(isRecord(status));
    assert.equal(status[field as keyof typeof status], null);
  });
}

void test("pullRequestStatusFor leaves every nullable field alone when gh's response is fully populated", async (t) => {
  fakeGhPrView(t, fullStatusJson());
  const status = await pullRequestStatusFor("o/r", 1);
  assert.equal(status.reviewDecision, "APPROVED");
  assert.equal(status.mergedAt, "2026-01-02T00:00:00Z");
  assert.deepEqual(status.mergedBy, { login: "dana" });
  assert.deepEqual(status.mergeCommit, { oid: "deadbeef" });
  assert.equal(status.closedAt, "2026-01-02T00:00:00Z");
  assert.equal(status.mergeStateStatus, "CLEAN");
  assert.equal(status.mergeable, "MERGEABLE");
});

/**
 * §3.3's floor: there is no code path through `mergePullRequest` that merges
 * "whatever is at head now". The check is asserted here at its DEEPEST point —
 * before any process is spawned — so it holds even for a caller that bypassed the
 * route's own 40-hex validation. `installFakeGh` with `defaultDeny` would refuse
 * the mutation anyway; the assertion that matters is ZERO recorded calls, i.e.
 * the throw happened before `gh` was ever reached.
 */
const NO_HEAD_PIN: string[] = [
  "",
  // A field the TYPE requires can still arrive absent at runtime (a JSON body, a
  // JS caller) — the guard has to hold for that too, so the array is typed
  // `string[]` and this member is deliberately not one.
  // oxlint-disable-next-line no-unsafe-type-assertion -- the missing-field case the type cannot express
  undefined as unknown as string,
];

for (const expectedHeadOid of NO_HEAD_PIN) {
  void test(`mergePullRequest with ${JSON.stringify(expectedHeadOid) ?? "an absent"} expectedHeadOid throws before spawning gh`, async (t) => {
    const gh = installRecordingGh(t, { defaultDeny: true });
    await assert.rejects(
      mergePullRequest({
        pullRequestId: "PR_1",
        mergeMethod: "SQUASH",
        expectedHeadOid,
      }),
      /non-empty expectedHeadOid/,
    );
    assert.equal(gh.calls().length, 0, "gh was spawned for a merge with no head pin");
  });
}
