import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, chmodSync } from "node:fs";
import { delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";

// Aliased: this file has its own tiny shell-script `installFakeGh` for the
// `repo view` cases; the shared helper is here only for the one test that needs
// argv RECORDING (to prove zero calls were made).
import { installFakeGh as installRecordingGh } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  currentRepoOrNull,
  describeGhFailure,
  firstJsonObject,
  isGhError,
  mergeAsync,
  mergeQueueStatusFor,
  pullRequestFor,
  pullRequestIdentities,
  pullRequestStatusFor,
  stackFromAlias,
  viewedStates,
  mergedHeadOf,
} from "../src/github.ts";
import { remoteRepoOf } from "../src/git.ts";
import { computeReviewers, deriveLifecycle } from "../src/reviewState.ts";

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
  const bin = tmpDir(t, "purr-fake-gh-");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
};

void test("stackFromAlias: undefined when stack/stackEntry keys are absent from the node", () => {
  assert.equal(stackFromAlias({ title: "Add widgets" }), undefined);
});

void test("stackFromAlias: undefined when only one of stack/stackEntry is present", () => {
  assert.equal(stackFromAlias({ stack: { number: 1 } }), undefined);
  assert.equal(stackFromAlias({ stackEntry: { position: 3 } }), undefined);
});

void test("stackFromAlias: null when either stack or stackEntry is null", () => {
  assert.equal(stackFromAlias({ stack: null, stackEntry: { position: 3 } }), null);
  assert.equal(stackFromAlias({ stack: { number: 1 }, stackEntry: null }), null);
});

void test("stackFromAlias: parses a stacked node, skips a layer with no pullRequest, sorts ascending", () => {
  const node = {
    stackEntry: { position: 23 },
    stack: {
      number: 131,
      size: 25,
      baseRefName: "main",
      entries: {
        nodes: [
          {
            position: 24,
            pullRequest: {
              number: 129,
              title: "feat(web): tab reorder",
              state: "OPEN",
              isDraft: false,
              headRefName: "v211/tab-reorder",
            },
          },
          {
            position: 23,
            pullRequest: {
              number: 128,
              title: "fix(web): open multiline comments",
              state: "OPEN",
              isDraft: true,
              headRefName: "v211/multiline",
            },
          },
          // A layer the viewer can't see: GitHub answers `pullRequest: null`.
          { position: 22, pullRequest: null },
        ],
      },
    },
  };
  assert.deepEqual(stackFromAlias(node), {
    number: 131,
    size: 25,
    position: 23,
    baseRefName: "main",
    layers: [
      {
        number: 128,
        position: 23,
        title: "fix(web): open multiline comments",
        state: "OPEN",
        isDraft: true,
        headRefName: "v211/multiline",
      },
      {
        number: 129,
        position: 24,
        title: "feat(web): tab reorder",
        state: "OPEN",
        isDraft: false,
        headRefName: "v211/tab-reorder",
      },
    ],
  });
});

const baseNode = {
  isDraft: false,
  state: "OPEN",
  updatedAt: "2026-09-15T00:00:00Z",
  baseRefName: "main",
  author: { login: "octocat", __typename: "User" },
};

void test("pullRequestIdentities carries a parsed stack for a stacked alias, null for a plain one", async (t) => {
  installRecordingGh(t, { defaultDeny: true }).respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: {
          pullRequest: {
            ...baseNode,
            title: "fix(web): open multiline comments",
            isDraft: true,
            headRefName: "v211/multiline",
            stackEntry: { position: 23 },
            stack: {
              number: 131,
              size: 25,
              baseRefName: "main",
              entries: {
                nodes: [
                  {
                    position: 23,
                    pullRequest: {
                      number: 128,
                      title: "fix(web): open multiline comments",
                      state: "OPEN",
                      isDraft: true,
                      headRefName: "v211/multiline",
                    },
                  },
                ],
              },
            },
          },
        },
        p1: {
          pullRequest: {
            ...baseNode,
            title: "Not in a stack",
            headRefName: "feat/solo",
            stackEntry: null,
            stack: null,
          },
        },
        rateLimit: { cost: 1, remaining: 4996, resetAt: "2026-09-15T01:00:00Z" },
      },
    }),
  );
  const identities = await pullRequestIdentities([
    { owner: "octo", repo: "purr", number: 128 },
    { owner: "octo", repo: "purr", number: 200 },
  ]);
  assert.deepEqual(identities["octo/purr#128"]?.stack, {
    number: 131,
    size: 25,
    position: 23,
    baseRefName: "main",
    layers: [
      {
        number: 128,
        position: 23,
        title: "fix(web): open multiline comments",
        state: "OPEN",
        isDraft: true,
        headRefName: "v211/multiline",
      },
    ],
  });
  assert.equal(identities["octo/purr#200"]?.stack, null);
});

void test("cwd repo resolution follows gh's base-repo pick, not the origin remote", async (t) => {
  // A fork clone: origin points at the fork, but gh resolves the base repo
  // (preferring the upstream remote). Bare PR numbers and /api/prs/recent
  // must scope to what gh says — psf/requests — never to the origin URL.
  const root = tmpDir(t, "purr-fork-");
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

  assert.equal(await remoteRepoOf(root), "someone/requests", "origin names the fork");
  assert.equal(await currentRepoOrNull(), "psf/requests", "gh names the base repo");
});

void test("currentRepoOrNull is null when gh cannot resolve a repo", async (t) => {
  installFakeGh(t, "exit 1");
  assert.equal(await currentRepoOrNull(), null);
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
  void test(`pullRequestFor tolerates a gh response missing "${field}", defaulting it to []`, async (t) => {
    fakeGhPrView(t, fullPrJson(field));
    const pr = await pullRequestFor("o/r", 1);
    assert.ok(isRecord(pr));
    assert.deepEqual(pr[field as keyof typeof pr], []);
  });
}

void test("pullRequestFor leaves every array field alone when gh's response is fully populated", async (t) => {
  fakeGhPrView(t, fullPrJson());
  const pr = await pullRequestFor("o/r", 1);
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

void test("pullRequestFor strips the app/ prefix from a bot author's login and synthesizes its apps/<slug> url", async (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: true, login: "app/dependabot" }));
  const pr = await pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, {
    is_bot: true,
    login: "dependabot",
    url: "https://github.com/apps/dependabot",
  });
});

void test("pullRequestFor leaves a human author untouched (no prefix, no synthesized url)", async (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: false, login: "BagToad", name: "Kynan Ware" }));
  const pr = await pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, { is_bot: false, login: "BagToad", name: "Kynan Ware" });
});

void test("pullRequestFor treats a missing is_bot the same as false", async (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ login: "octocat" }));
  const pr = await pullRequestFor("o/r", 1);
  assert.deepEqual(pr.author, { login: "octocat" });
});

void test("pullRequestFor tolerates a deleted/ghost account (gh's own author: null) without throwing", async (t) => {
  // Verified live: `gh pr view --json author` returns `{"author":null}` for
  // a PR whose author's account no longer exists. `normalizeGhAuthor` used
  // to dereference `.is_bot` unconditionally — a real TypeError, not a
  // theoretical one — which meant opening any such PR failed outright.
  fakeGhPrView(t, fullPrJsonWithAuthor(null));
  const pr = await pullRequestFor("o/r", 1);
  assert.equal(pr.author, null);
});

void test("pullRequestFor skips url synthesis for a bot author with an empty login", async (t) => {
  fakeGhPrView(t, fullPrJsonWithAuthor({ is_bot: true, login: "" }));
  const pr = await pullRequestFor("o/r", 1);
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
  void test(`pullRequestFor tolerates a gh response missing "${field}", defaulting it to null`, async (t) => {
    fakeGhPrView(t, fullPrJson(field));
    const pr = await pullRequestFor("o/r", 1);
    assert.ok(isRecord(pr));
    assert.equal(pr[field as keyof typeof pr], null);
  });
}

void test("pullRequestFor leaves every nullable field alone when gh's response is fully populated", async (t) => {
  fakeGhPrView(t, fullPrJson());
  const pr = await pullRequestFor("o/r", 1);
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
void test("a merged PR's gh response flows through to a real PrLifecyclePayload.merged", async (t) => {
  const merged = { ...JSON.parse(fullPrJson()), state: "MERGED" };
  fakeGhPrView(t, JSON.stringify(merged));
  const pr = await pullRequestFor("o/r", 1);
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
 * §3.3's floor: there is no code path through `mergeAsync` that merges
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
  void test(`mergeAsync with ${JSON.stringify(expectedHeadOid) ?? "an absent"} sha throws before spawning gh`, async (t) => {
    const gh = installRecordingGh(t, { defaultDeny: true });
    await assert.rejects(
      mergeAsync("octo/smoke", 1, {
        action: "direct_merge",
        method: "SQUASH",
        sha: expectedHeadOid,
        bypass: false,
      }),
      /non-empty sha/,
    );
    assert.equal(gh.calls().length, 0, "gh was spawned for a merge with no head pin");
  });
}

void test("viewedStates uses $endCursor for pagination and flattens paginated files", async (t) => {
  const gh = installRecordingGh(t);
  gh.respond(
    JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              files: {
                nodes: [{ path: "a.ts", viewerViewedState: "VIEWED" }],
                pageInfo: { hasNextPage: true, endCursor: "cur_1" },
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              files: {
                nodes: [{ path: "b.ts", viewerViewedState: "UNVIEWED" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      },
    ]),
  );
  const result = await viewedStates("owner/repo", 42);
  const calls = gh.calls();
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.ok(call.includes("--paginate"));
  assert.ok(call.includes("--slurp"));
  const queryArg = call.find((arg) => arg.startsWith("query="))!;
  assert.match(queryArg, /\$endCursor:String/);
  assert.match(queryArg, /files\(first:100,after:\$endCursor\)/);
  assert.match(queryArg, /pageInfo\{hasNextPage endCursor\}/);
  const pageInfoPos = queryArg.indexOf("pageInfo{hasNextPage endCursor}");
  const nodesPos = queryArg.indexOf("nodes{path viewerViewedState}");
  assert.ok(pageInfoPos !== -1 && nodesPos !== -1 && pageInfoPos < nodesPos);
  // -f (string) rather than -F (typed/numeric) for owner and name so numeric names parse as String!
  assert.ok(call.includes("-f") && call.includes("owner=owner"));
  assert.ok(call.includes("-f") && call.includes("name=repo"));
  assert.deepEqual(result, { "a.ts": "VIEWED", "b.ts": "UNVIEWED" });
});

void test("viewedStates uses $endCursor and flattens paginated files", async (t) => {
  const gh = installRecordingGh(t);
  gh.respond(
    JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              files: {
                nodes: [{ path: "a.ts", viewerViewedState: "VIEWED" }],
                pageInfo: { hasNextPage: true, endCursor: "cur_1" },
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              files: {
                nodes: [{ path: "b.ts", viewerViewedState: "UNVIEWED" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      },
    ]),
  );
  const result = await viewedStates("owner/repo", 42);
  const calls = gh.calls();
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.ok(call.includes("--paginate"));
  assert.ok(call.includes("--slurp"));
  const queryArg = call.find((arg) => arg.startsWith("query="))!;
  assert.match(queryArg, /\$endCursor:String/);
  assert.match(queryArg, /files\(first:100,after:\$endCursor\)/);
  assert.match(queryArg, /pageInfo\{hasNextPage endCursor\}/);
  const pageInfoPos = queryArg.indexOf("pageInfo{hasNextPage endCursor}");
  const nodesPos = queryArg.indexOf("nodes{path viewerViewedState}");
  assert.ok(pageInfoPos !== -1 && nodesPos !== -1 && pageInfoPos < nodesPos);
  assert.ok(call.includes("-f") && call.includes("owner=owner"));
  assert.ok(call.includes("-f") && call.includes("name=repo"));
  assert.deepEqual(result, { "a.ts": "VIEWED", "b.ts": "UNVIEWED" });
});

void test("firstJsonObject scans balanced JSON and ignores preamble noise", () => {
  assert.deepEqual(firstJsonObject('warning: {oops}\n{"message":"ok"}'), { message: "ok" });
  assert.deepEqual(firstJsonObject('{"a":1}\n{"b":2}'), { a: 1 });
  assert.deepEqual(firstJsonObject('prefix {"text": "brackets {inside} string"} suffix'), {
    text: "brackets {inside} string",
  });
  assert.equal(firstJsonObject("no json here at all {broken"), null);
});

void test("describeGhFailure extracts message and error message from gh 422", () => {
  const err = {
    isGhError: true,
    stdout: JSON.stringify({
      message: "Validation Failed",
      errors: [
        { resource: "PullRequestReview", code: "custom", message: "line must be part of the diff" },
      ],
      documentation_url: "https://docs.github.com/rest",
    }),
    stderr: "gh: Validation Failed (HTTP 422)\n",
  };
  assert.equal(
    describeGhFailure(err),
    "gh: Validation Failed (HTTP 422) — Validation Failed — line must be part of the diff",
  );
});

void test("describeGhFailure extracts field and code when error has no message", () => {
  const err = {
    isGhError: true,
    stdout: JSON.stringify({
      message: "Validation Failed",
      errors: [{ resource: "Search", field: "q", code: "missing" }],
      documentation_url: "https://docs.github.com/rest",
    }),
    stderr: "gh: Validation Failed (HTTP 422)\n",
  };
  assert.equal(
    describeGhFailure(err),
    "gh: Validation Failed (HTTP 422) — Validation Failed — q: missing",
  );
});

void test("describeGhFailure handles errors returned as a plain string", () => {
  const err = {
    isGhError: true,
    stdout: JSON.stringify({
      message: "Validation Failed",
      errors: "line must be part of the diff",
    }),
    stderr: "gh: Validation Failed (HTTP 422)\n",
  };
  assert.equal(
    describeGhFailure(err),
    "gh: Validation Failed (HTTP 422) — Validation Failed — line must be part of the diff",
  );
});

void test("describeGhFailure caps error fields to 3 items and adds overflow count", () => {
  const err = {
    isGhError: true,
    stdout: JSON.stringify({
      message: "Validation Failed",
      errors: [
        { message: "err 1" },
        { message: "err 2" },
        { message: "err 3" },
        { message: "err 4" },
        { message: "err 5" },
      ],
    }),
    stderr: "gh: Validation Failed (HTTP 422)\n",
  };
  assert.equal(
    describeGhFailure(err),
    "gh: Validation Failed (HTTP 422) — Validation Failed — err 1 — err 2 — err 3 — and 2 more",
  );
});

void test("describeGhFailure never inspects stdout for non-gh errors (git repo content protection)", () => {
  const gitErr = {
    // A git failure with repository content on stdout that looks like a GitHub error
    stdout: JSON.stringify({
      message: "spoofed error from repo file",
      errors: [{ message: "attacker payload" }],
    }),
    stderr: "fatal: bad object 0123456789\n",
  };
  assert.equal(isGhError(gitErr), false);
  assert.equal(describeGhFailure(gitErr), "fatal: bad object 0123456789");
});

void test("describeGhFailure appends documentation_url when no field errors exist", () => {
  const err = {
    isGhError: true,
    stdout: JSON.stringify({
      message: "Not Found",
      documentation_url: "https://docs.github.com/rest/repos",
    }),
    stderr: "gh: Not Found (HTTP 404)\n",
  };
  assert.equal(
    describeGhFailure(err),
    "gh: Not Found (HTTP 404) — Not Found — see https://docs.github.com/rest/repos",
  );
});

void test("describeGhFailure with plain stderr falls back to stderr", () => {
  const err = {
    isGhError: true,
    stdout: "",
    stderr: "gh: Unprocessable Entity (HTTP 422)\n",
  };
  assert.equal(describeGhFailure(err), "gh: Unprocessable Entity (HTTP 422)");
});

void test("describeGhFailure falls back to Error.message", () => {
  assert.equal(describeGhFailure(new Error("network timeout")), "network timeout");
});

void test("describeGhFailure with truncate: false does not cap length so rate-limit classifiers see full response", () => {
  const longError = "a".repeat(400) + " exceeded a secondary rate limit";
  const err = {
    isGhError: true,
    stdout: "",
    stderr: `gh: ${longError}\n`,
  };
  const msg = describeGhFailure(err, { truncate: false });
  assert.ok(msg.includes("exceeded a secondary rate limit"));
  assert.ok(msg.length > 400);

  // Default truncate caps length to 300
  const capped = describeGhFailure(err);
  assert.ok(capped.length <= 300);
});

/* ------------------------------------------- reviewer commits (staleness)
 *
 * `gh pr view --json latestReviews` never selects a review's commit: every
 * entry comes back `commit: {"oid": ""}`, `id: ""` (verified live, gh 2.101).
 * `reviews` does carry `commit{oid}` and rides the same GraphQL request, so
 * the normalizer fills each latest review's commit from its `reviews` twin
 * (same author, same `submittedAt`). Without it the reviewer strip's `stale`
 * can never fire. The fake answers `reviews` ONLY when the `--json` list
 * asks for it, so a field list that forgets it fails here too.
 */
const REVIEWED_AT = "2026-01-01T12:00:00Z";

const fakeGhPrViewWithReviews = (t: TestContext, base: string): void => {
  const raw: unknown = JSON.parse(base);
  if (!isRecord(raw)) throw new Error("fixture must parse to an object");
  raw.latestReviews = [
    {
      id: "",
      author: { login: "bob" },
      state: "APPROVED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "" },
    },
    {
      id: "",
      author: { login: "erin" },
      state: "COMMENTED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "" },
    },
  ];
  const withoutReviews = JSON.stringify(raw);
  raw.reviews = [
    {
      id: "PRR_old",
      author: { login: "bob" },
      state: "COMMENTED",
      submittedAt: "2026-01-01T00:00:00Z",
      commit: { oid: "c0" },
    },
    {
      id: "PRR_bob",
      author: { login: "bob" },
      state: "APPROVED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "c1" },
    },
  ];
  installFakeGh(
    t,
    `if [ "$1 $2" != "pr view" ]; then exit 1; fi
if printf '%s\\n' "$@" | tr ',' '\\n' | grep -qx reviews; then echo '${JSON.stringify(raw)}'; else echo '${withoutReviews}'; fi`,
  );
};

void test("pullRequestFor fills each latest review's commit from gh's reviews, so an old review reads stale", async (t) => {
  fakeGhPrViewWithReviews(t, fullPrJson());
  const pr = await pullRequestFor("o/r", 1);
  assert.deepEqual(pr.latestReviews[0]?.commit, { oid: "c1" });
  // No `reviews` twin: honestly unknown, not an empty oid posing as a commit.
  assert.equal(pr.latestReviews[1]?.commit, null);
  assert.equal(computeReviewers([], pr.latestReviews, "aaa")[0]?.stale, true);
  // The raw review list is only a lookup table — it must not ride the session
  // (or its disk cache) as a field nothing else reads.
  assert.equal("reviews" in pr, false);
});

void test("a latest review's own commit, when gh supplies one, is kept even with no reviews twin", async (t) => {
  const raw: unknown = JSON.parse(fullPrJson());
  if (!isRecord(raw)) throw new Error("fixture must parse to an object");
  raw.latestReviews = [
    {
      author: { login: "bob" },
      state: "APPROVED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "c7" },
    },
  ];
  raw.reviews = [];
  installFakeGh(t, `echo '${JSON.stringify(raw)}'`);
  assert.deepEqual((await pullRequestFor("o/r", 1)).latestReviews[0]?.commit, { oid: "c7" });
});

void test("two reviews by one author in the same second join on state too", async (t) => {
  const raw: unknown = JSON.parse(fullPrJson());
  if (!isRecord(raw)) throw new Error("fixture must parse to an object");
  raw.latestReviews = [
    { author: { login: "bob" }, state: "APPROVED", submittedAt: REVIEWED_AT, commit: { oid: "" } },
  ];
  // submittedAt has one-second resolution: an App reviewer can land two.
  raw.reviews = [
    {
      author: { login: "bob" },
      state: "APPROVED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "c1" },
    },
    {
      author: { login: "bob" },
      state: "COMMENTED",
      submittedAt: REVIEWED_AT,
      commit: { oid: "c2" },
    },
  ];
  installFakeGh(t, `echo '${JSON.stringify(raw)}'`);
  assert.deepEqual((await pullRequestFor("o/r", 1)).latestReviews[0]?.commit, { oid: "c1" });
});

void test("pullRequestStatusFor fills each latest review's commit from gh's reviews, so the poll sees staleness", async (t) => {
  fakeGhPrViewWithReviews(t, fullStatusJson());
  const status = await pullRequestStatusFor("o/r", 1);
  assert.deepEqual(status.latestReviews[0]?.commit, { oid: "c1" });
  assert.equal(computeReviewers([], status.latestReviews, "aaa")[0]?.stale, true);
  assert.equal("reviews" in status, false);
});

const merged = (headRefOid: string, mergedAt: string) => ({ headRefOid, mergedAt });

void test("mergedHeadOf answers with the PR merged from that branch at or before the retarget", async (t) => {
  // A branch name can be reused: the older retarget must not get the newer
  // merge's head, whatever GitHub last updated.
  const gh = installRecordingGh(t);
  const answer = JSON.stringify({
    data: {
      repository: {
        pullRequests: {
          nodes: [
            merged("old-head", "2026-04-01T00:00:00Z"),
            merged("older-head", "2026-03-01T00:00:00Z"),
            merged("new-head", "2026-06-01T00:00:00Z"),
          ],
        },
      },
    },
  });
  for (let i = 0; i < 3; i++) gh.respondWhen("pullRequests(headRefName", answer);
  assert.equal(await mergedHeadOf("o/r", "feat-x", "2026-05-01T00:00:00Z"), "old-head");
  assert.equal(await mergedHeadOf("o/r", "feat-x", "2026-06-02T00:00:00Z"), "new-head");
  // Retargeted before the lower layer merged: the first merge after it.
  assert.equal(await mergedHeadOf("o/r", "feat-x", "2026-02-01T00:00:00Z"), "older-head");
});

void test("mergeQueueStatusFor reads every ref in one aliased call and keys by refKey", async (t) => {
  const gh = installRecordingGh(t, { defaultDeny: true });
  gh.respondWhen(
    "isInMergeQueue",
    JSON.stringify({
      data: {
        q0: {
          pullRequest: {
            baseRefName: "layer-1",
            stack: { baseRefName: "main" },
            isInMergeQueue: true,
            mergeQueueEntry: {
              id: "MQE_1",
              position: 2,
              state: "QUEUED",
              enqueuedAt: "2026-10-05T12:00:00Z",
              estimatedTimeToMerge: 600,
            },
            autoMergeRequest: null,
          },
        },
        q1: {
          pullRequest: {
            baseRefName: "main",
            stack: null,
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: {
              enabledAt: "2026-10-05T11:00:00Z",
              mergeMethod: "SQUASH",
              enabledBy: { login: "alice" },
            },
          },
        },
        q2: null,
      },
    }),
  );
  const statuses = await mergeQueueStatusFor([
    { owner: "Octo", repo: "purr", number: 1 },
    { owner: "octo", repo: "purr", number: 2 },
    { owner: "octo", repo: "gone", number: 3 },
  ]);
  assert.equal(gh.calls().length, 1);
  assert.deepEqual(statuses.get("octo/purr#1"), {
    baseRefName: "layer-1",
    stackBaseRefName: "main",
    queue: {
      entryId: "MQE_1",
      position: 2,
      state: "QUEUED",
      enqueuedAt: "2026-10-05T12:00:00Z",
      estimatedTimeToMerge: 600,
    },
    autoMerge: null,
  });
  assert.deepEqual(statuses.get("octo/purr#2")?.autoMerge, {
    enabledAt: "2026-10-05T11:00:00Z",
    method: "SQUASH",
    login: "alice",
  });
  assert.equal(
    statuses.has("octo/gone#3"),
    false,
    "an unanswered alias keeps its last observation",
  );
});

void test("mergeQueueStatusFor keeps the answers it got when one alias is inaccessible", async (t) => {
  const gh = installRecordingGh(t, { defaultDeny: true });
  gh.respondWhen(
    "isInMergeQueue",
    `!partial:${JSON.stringify({
      data: {
        q0: {
          pullRequest: {
            baseRefName: "main",
            stack: null,
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: null,
          },
        },
        q1: null,
      },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository", path: ["q1"] }],
    })}`,
  );
  const statuses = await mergeQueueStatusFor([
    { owner: "o", repo: "r", number: 1 },
    { owner: "o", repo: "gone", number: 2 },
  ]);
  assert.equal(statuses.get("o/r#1")?.baseRefName, "main");
  assert.equal(statuses.has("o/gone#2"), false);
});

void test(
  "mergeQueueStatusFor stops the gh read when its signal aborts",
  { timeout: 10_000 },
  async (t) => {
    const gh = installRecordingGh(t, { defaultDeny: true });
    // Never released: the abort is what must end the read.
    const gate = gh.respondWhenGated("isInMergeQueue", JSON.stringify({ data: {} }));
    const abort = new AbortController();
    const read = mergeQueueStatusFor([{ owner: "o", repo: "r", number: 1 }], {
      signal: abort.signal,
    });
    await gate.reached();
    abort.abort();
    await assert.rejects(read);
  },
);
