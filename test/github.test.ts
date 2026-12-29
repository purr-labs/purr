import { test } from "node:test";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { stackFromAlias } from "../src/github.ts";
import { GitHubAbortError } from "../src/githubErrors.ts";
import { remoteRepoOf } from "../src/git.ts";
import { computeReviewers, deriveLifecycle } from "../src/reviewState.ts";
import { rawPr, rawPrResponse } from "./helpers/rawPrFixture.ts";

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
  headRefOid: "1111111111111111111111111111111111111111",
  isDraft: false,
  state: "OPEN",
  updatedAt: "2026-09-15T00:00:00Z",
  baseRefName: "main",
  author: { login: "octocat", __typename: "User" },
};

void test("pullRequestIdentitiesDetailed carries a parsed stack for a stacked alias, null for a plain one", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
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
  const result = await gh.github.pullRequestIdentitiesDetailed(
    [
      { owner: "octo", repo: "purr", number: 128 },
      { owner: "octo", repo: "purr", number: 200 },
    ],
    PROVIDER_COLUMNS.github,
  );
  const p128 = result.byKey["octo/purr#128"];
  assert.equal(p128?.kind, "ok");
  if (p128?.kind === "ok") {
    assert.deepEqual(p128.identity.stack, {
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
  }
  const p200 = result.byKey["octo/purr#200"];
  assert.equal(p200?.kind, "ok");
  if (p200?.kind === "ok") {
    assert.equal(p200.identity.stack, null);
  }
});

void test("cwd repo resolution follows gh's base-repo pick, not the origin remote", async (t) => {
  // A fork clone: origin points at the fork, but gh resolves the base repo
  // (preferring the upstream remote). Bare PR numbers and /api/lists/recent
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
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "upstream",
    "https://github.com/psf/requests.git",
  ]);
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "psf/requests" } } }),
  );

  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  assert.equal(await remoteRepoOf(root, "github.com"), "someone/requests", "origin names the fork");
  assert.equal(await gh.github.currentRepoOrNull(), "psf/requests", "gh names the base repo");
});

void test("currentRepoOrNull is null when gh cannot resolve a repo", async (t) => {
  const gh = fakeGitHub(t);
  const emptyDir = tmpDir(t, "purr-empty-");
  const cwd = process.cwd();
  process.chdir(emptyDir);
  t.after(() => process.chdir(cwd));
  assert.equal(await gh.github.currentRepoOrNull(), null);
});

/* -------------------------------------------- array-field normalization boundary
 *
 * `pullRequestLocated`/`pullRequestStatusFor` are the ONE place raw `gh pr view`
 * JSON becomes `PullRequest`/`PullRequestStatus` — every array-shaped field
 * is defaulted to `[]` here if `gh`'s response omits it (an older/
 * differently-configured `gh`, or — as actually happened — a test fixture
 * built before a field existed), so every consumer downstream
 * (checks.ts's computeChecksRollup/computeReviewers, engine.ts's assignees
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

const fakeGhPrView = (t: TestContext, json: string, omitField?: string): FakeGitHub => {
  const gh = fakeGitHub(t);
  const raw = rawPrResponse(json, omitField);
  gh.respondWhen("PurrPullRequest", raw);
  gh.respondWhen("PurrPullRequestStatus", raw);
  return gh;
};

const PULL_REQUEST_ARRAY_FIELDS = [
  "commits",
  "statusCheckRollup",
  "reviewRequests",
  "latestReviews",
  "assignees",
] as const;

for (const field of PULL_REQUEST_ARRAY_FIELDS) {
  void test(`pullRequestLocated tolerates a gh response missing "${field}", defaulting it to []`, async (t) => {
    const gh = fakeGhPrView(t, fullPrJson(), field);
    const pr = (
      await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
    ).pr;
    assert.ok(isRecord(pr));
    assert.deepEqual(pr[field as keyof typeof pr], []);
  });
}

void test("pullRequestLocated leaves every array field alone when gh's response is fully populated", async (t) => {
  const gh = fakeGhPrView(t, fullPrJson());
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.equal(pr.commits[0]?.oid, "aaa");
  assert.equal(pr.assignees[0]?.login, "carol");
});

/* ---------------------------------------------- bot-author normalization
 *
 * `gh pr view --json author`'s OWN convention for a bot author: `login`
 * comes back prefixed `app/<login>` (verified live: a Dependabot-authored
 * PR gives `{"is_bot":true,"login":"app/dependabot"}`) — `normalizeGhAuthor`
 * (src/github.ts) strips it and keeps GitHub's own `url` (`PR_QUERY` selects it), so a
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

void test("pullRequestLocated strips the app/ prefix from a bot author's login and keeps exactly the url GitHub supplied", async (t) => {
  // An Enterprise app whose slug differs from its display login: the URL is GitHub's, never
  // rebuilt from the login.
  const json = fullPrJsonWithAuthor({
    is_bot: true,
    login: "app/ci",
    url: "https://ghe.example:8443/apps/acme-ci",
  });
  const gh = fakeGhPrView(t, json);
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.deepEqual(pr.author, {
    is_bot: true,
    login: "ci",
    url: "https://ghe.example:8443/apps/acme-ci",
  });
  // Again after a refresh: the same answer, the same URL.
  gh.respondWhen("PurrPullRequest", rawPrResponse(json));
  const again = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.equal(again.author?.url, "https://ghe.example:8443/apps/acme-ci");
});

void test("pullRequestLocated leaves a human author untouched (no prefix, no synthesized url)", async (t) => {
  const gh = fakeGhPrView(
    t,
    fullPrJsonWithAuthor({ is_bot: false, login: "BagToad", name: "Kynan Ware" }),
  );
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.deepEqual(pr.author, {
    id: "U_BagToad",
    is_bot: false,
    login: "BagToad",
    name: "Kynan Ware",
  });
});

void test("pullRequestLocated treats a missing is_bot the same as false", async (t) => {
  const gh = fakeGhPrView(t, fullPrJsonWithAuthor({ login: "octocat" }));
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.equal(pr.author?.is_bot, false);
  assert.equal(pr.author?.login, "octocat");
});

void test("pullRequestLocated tolerates a deleted/ghost account (gh's own author: null) without throwing", async (t) => {
  // Verified live: `gh pr view --json author` returns `{"author":null}` for
  // a PR whose author's account no longer exists. `normalizeGhAuthor` used
  // to dereference `.is_bot` unconditionally — a real TypeError, not a
  // theoretical one — which meant opening any such PR failed outright.
  const gh = fakeGhPrView(t, fullPrJsonWithAuthor(null));
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.equal(pr.author, null);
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

const EXPECTED_PR_NULL_EQUIVALENT: Record<(typeof PULL_REQUEST_NULLABLE_FIELDS)[number], unknown> =
  {
    reviewDecision: null,
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  };

for (const field of PULL_REQUEST_NULLABLE_FIELDS) {
  void test(`pullRequestLocated maps null in the raw response for "${field}" to the gh-equivalent value`, async (t) => {
    const raw: unknown = JSON.parse(fullPrJson());
    if (!isRecord(raw)) throw new Error("fixture must parse to an object");
    raw[field] = null;
    const gh = fakeGitHub(t);
    gh.respondWhen("PurrPullRequest", rawPrResponse(raw));
    const pr = (
      await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
    ).pr;
    assert.ok(isRecord(pr));
    assert.equal(pr[field as keyof typeof pr], EXPECTED_PR_NULL_EQUIVALENT[field]);
  });
}

void test("pullRequestLocated leaves every nullable field alone when gh's response is fully populated", async (t) => {
  const gh = fakeGhPrView(t, fullPrJson());
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.equal(pr.reviewDecision, "APPROVED");
  assert.equal(pr.mergedAt, "2026-01-02T00:00:00Z");
  assert.equal(pr.mergedBy?.login, "dana");
  assert.deepEqual(pr.mergeCommit, { oid: "deadbeef" });
  assert.equal(pr.closedAt, "2026-01-02T00:00:00Z");
});

/**
 * F18 (adversarial review): a merged-PR lifecycle case off the fake `gh` —
 * end to end, from a raw `gh pr view --json` response through
 * `pullRequestLocated`'s parsing/normalization to `deriveLifecycle`'s actual
 * `PrLifecyclePayload.merged`. `test/reviewState.test.ts` already covers
 * `deriveLifecycle` as a pure function directly, and the nullable-field
 * table above already covers `pullRequestLocated`'s parsing of `mergedAt`/
 * `mergedBy`/`mergeCommit` — this is the one test that chains both real
 * layers together, the shape nothing else here exercised.
 */
void test("a merged PR's gh response flows through to a real PrLifecyclePayload.merged", async (t) => {
  const merged = { ...JSON.parse(fullPrJson()), state: "MERGED" };
  const gh = fakeGhPrView(t, JSON.stringify(merged));
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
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
    const gh = fakeGhPrView(t, fullStatusJson(field));
    const status = await gh.github.pullRequestStatusFor("o/r", 1, {
      capabilities: PROVIDER_COLUMNS.github,
    });
    assert.ok(isRecord(status));
    assert.deepEqual(status[field as keyof typeof status], []);
  });
}

void test("pullRequestStatusFor leaves every array field alone when gh's response is fully populated", async (t) => {
  const gh = fakeGhPrView(t, fullStatusJson());
  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.deepEqual(status.reviewRequests, [{ __typename: "User", login: "alice" }]);
  assert.equal(status.assignees[0]?.login, "carol");
});

/** Same nullable-field boundary as `pullRequestLocated`'s own table above,
 * for the status poll's narrower field list (`PR_STATUS_FIELDS`). */
const PULL_REQUEST_STATUS_NULLABLE_FIELDS = [
  "reviewDecision",
  "mergedAt",
  "mergedBy",
  "mergeCommit",
  "closedAt",
  "mergeStateStatus",
  "mergeable",
] as const;

const EXPECTED_STATUS_NULL_EQUIVALENT: Record<
  (typeof PULL_REQUEST_STATUS_NULLABLE_FIELDS)[number],
  unknown
> = {
  reviewDecision: null,
  mergedAt: null,
  mergedBy: null,
  mergeCommit: null,
  closedAt: null,
  mergeStateStatus: null,
  mergeable: null,
};

for (const field of PULL_REQUEST_STATUS_NULLABLE_FIELDS) {
  void test(`pullRequestStatusFor maps null in the raw response for "${field}" to the gh-equivalent value`, async (t) => {
    const raw: unknown = JSON.parse(fullStatusJson());
    if (!isRecord(raw)) throw new Error("fixture must parse to an object");
    raw[field] = null;
    const gh = fakeGitHub(t);
    gh.respondWhen("PurrPullRequestStatus", rawPrResponse(raw));
    const status = await gh.github.pullRequestStatusFor("o/r", 1, {
      capabilities: PROVIDER_COLUMNS.github,
    });
    assert.ok(isRecord(status));
    assert.equal(status[field as keyof typeof status], EXPECTED_STATUS_NULL_EQUIVALENT[field]);
  });
}

void test("pullRequestStatusFor leaves every nullable field alone when gh's response is fully populated", async (t) => {
  const gh = fakeGhPrView(t, fullStatusJson());
  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.equal(status.reviewDecision, "APPROVED");
  assert.equal(status.mergedAt, "2026-01-02T00:00:00Z");
  assert.equal(status.mergedBy?.login, "dana");
  assert.deepEqual(status.mergeCommit, { oid: "deadbeef" });
  assert.equal(status.closedAt, "2026-01-02T00:00:00Z");
  assert.equal(status.mergeStateStatus, "CLEAN");
  assert.equal(status.mergeable, "MERGEABLE");
});

/**
 * §3.3's floor: there is no code path through `mergeAsync` that merges
 * "whatever is at head now". The check is asserted here at its DEEPEST point —
 * before any process is spawned — so it holds even for a caller that bypassed the
 * route's own 40-hex validation. `fakeGitHub` with `defaultDeny` would refuse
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
    const gh = fakeGitHub(t, { defaultDeny: true });
    await assert.rejects(
      gh.github.mergeAsync(
        { repo: "octo/smoke", number: 1, pullRequestId: "PR_1" },
        {
          action: "direct_merge",
          method: "SQUASH",
          sha: expectedHeadOid,
          bypass: false,
        },
      ),
      /non-empty sha/,
    );
  });
}

void test("viewedStates uses $endCursor for pagination and flattens paginated files", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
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
    }),
    JSON.stringify({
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
    }),
  );
  const { states: result } = await gh.github.viewedStates("owner/repo", 42);
  const reqs = gh.requests();
  assert.equal(reqs.length, 2);
  const req0 = reqs[0]!;
  assert.equal(req0.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body0 = req0.body as { query: string; variables: Record<string, unknown> };
  assert.match(body0.query, /\$endCursor:String/);
  assert.match(body0.query, /files\(first:100,after:\$endCursor\)/);
  assert.match(body0.query, /pageInfo\{hasNextPage endCursor\}/);
  const pageInfoPos = body0.query.indexOf("pageInfo{hasNextPage endCursor}");
  const nodesPos = body0.query.indexOf("nodes{path viewerViewedState}");
  assert.ok(pageInfoPos !== -1 && nodesPos !== -1 && pageInfoPos < nodesPos);
  assert.deepEqual(body0.variables, { owner: "owner", name: "repo", number: 42 });
  const req1 = reqs[1]!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body1 = req1.body as { query: string; variables: Record<string, unknown> };
  assert.deepEqual(body1.variables, {
    owner: "owner",
    name: "repo",
    number: 42,
    endCursor: "cur_1",
  });
  assert.deepEqual(result, { "a.ts": "VIEWED", "b.ts": "UNVIEWED" });
});

void test("viewedStates uses $endCursor and flattens paginated files", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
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
    }),
    JSON.stringify({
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
    }),
  );
  const { states: result } = await gh.github.viewedStates("owner/repo", 42);
  const reqs = gh.requests();
  assert.equal(reqs.length, 2);
  const req0 = reqs[0]!;
  assert.equal(req0.endpoint, "graphql");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body0 = req0.body as { query: string; variables: Record<string, unknown> };
  assert.match(body0.query, /\$endCursor:String/);
  assert.match(body0.query, /files\(first:100,after:\$endCursor\)/);
  assert.match(body0.query, /pageInfo\{hasNextPage endCursor\}/);
  const pageInfoPos = body0.query.indexOf("pageInfo{hasNextPage endCursor}");
  const nodesPos = body0.query.indexOf("nodes{path viewerViewedState}");
  assert.ok(pageInfoPos !== -1 && nodesPos !== -1 && pageInfoPos < nodesPos);
  assert.deepEqual(body0.variables, { owner: "owner", name: "repo", number: 42 });
  assert.deepEqual(result, { "a.ts": "VIEWED", "b.ts": "UNVIEWED" });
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

const fakeGhPrViewWithReviews = (t: TestContext, base: string): FakeGitHub => {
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
  const gh = fakeGitHub(t);
  const rawData = rawPrResponse(raw);
  gh.respondWhen("PurrPullRequest", rawData);
  gh.respondWhen("PurrPullRequestStatus", rawData);
  return gh;
};

void test("pullRequestLocated fills each latest review's commit from gh's reviews, so an old review reads stale", async (t) => {
  const gh = fakeGhPrViewWithReviews(t, fullPrJson());
  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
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
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", rawPrResponse(raw));
  assert.deepEqual(
    (await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })).pr
      .latestReviews[0]?.commit,
    {
      oid: "c7",
    },
  );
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
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequest", rawPrResponse(raw));
  assert.deepEqual(
    (await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })).pr
      .latestReviews[0]?.commit,
    {
      oid: "c1",
    },
  );
});

void test("pullRequestLocated drains extra review pages over HTTP GraphQL when hasNextPage is true (exactly 2 requests, merged nodes)", async (t) => {
  const gh = fakeGitHub(t);
  const firstPage = rawPr({
    id: "PR_PAGED",
    number: 1,
    latestReviews: [
      {
        author: { login: "alice" },
        state: "APPROVED",
        submittedAt: "2026-09-01T00:00:00Z",
        commit: { oid: "" },
      },
      {
        author: { login: "bob" },
        state: "COMMENTED",
        submittedAt: "2026-09-01T00:01:00Z",
        commit: { oid: "" },
      },
    ],
    reviews: [
      {
        id: "PRR_1",
        author: { login: "alice" },
        authorAssociation: "MEMBER",
        body: "LGTM",
        submittedAt: "2026-09-01T00:00:00Z",
        state: "APPROVED",
        commit: { oid: "c1" },
        reactionGroups: [],
        includesCreatedEdit: false,
      },
    ],
  });
  // Set hasNextPage: true on page 1
  firstPage.data.repository.pullRequest.reviews = {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    nodes: (firstPage.data.repository.pullRequest.reviews as { nodes: unknown[] }).nodes,
    pageInfo: {
      hasNextPage: true,
      endCursor: "REV_CURSOR_1",
    },
    totalCount: 2,
  };

  const secondPage = {
    data: {
      node: {
        reviews: {
          nodes: [
            {
              id: "PRR_2",
              author: { login: "bob" },
              authorAssociation: "MEMBER",
              body: "Comment",
              submittedAt: "2026-09-01T00:01:00Z",
              state: "COMMENTED",
              commit: { oid: "c2" },
              reactionGroups: [],
              includesCreatedEdit: false,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
          totalCount: 2,
        },
      },
    },
  };

  gh.respondWhen("PurrPullRequest", JSON.stringify(firstPage));
  gh.respondWhen("PurrPullRequestReviews", JSON.stringify(secondPage));

  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  const gqlRequests = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(gqlRequests.length, 2, "exactly 2 GraphQL requests for 2 pages of reviews");
  assert.equal(pr.latestReviews.length, 2, "both reviews drained and merged");
  assert.deepEqual(pr.latestReviews[0]?.commit, { oid: "c1" });
  assert.deepEqual(pr.latestReviews[1]?.commit, { oid: "c2" });
});

void test("pullRequestLocated reads the first page of commits and totalCount in one request without follow-up commit pages", async (t) => {
  const gh = fakeGitHub(t);
  const firstPage = rawPr({ id: "PR_LONG", number: 1, commits: [] });
  firstPage.data.repository.pullRequest.commits = {
    totalCount: 300,
    nodes: [{ commit: { oid: "c1" } }, { commit: { oid: "c2" } }],
  };
  gh.respondWhen("query PurrPullRequest(", JSON.stringify(firstPage));

  const pr = (
    await gh.github.pullRequestLocated("o/r", 1, { capabilities: PROVIDER_COLUMNS.github })
  ).pr;
  assert.deepEqual(pr.commits, [{ oid: "c1" }, { oid: "c2" }]);
  assert.equal(pr.totalCommits, 300);
  const gqlRequests = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(gqlRequests.length, 1);
});

void test("pullRequestStatusFor drains extra statusCheckRollup context pages over HTTP GraphQL when hasNextPage is true (exactly 2 requests, merged contexts)", async (t) => {
  const gh = fakeGitHub(t);
  const firstPage = rawPr({
    id: "PR_CHECKS_PAGED",
    number: 1,
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        id: "CR_1",
        name: "lint",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:01:00Z",
        detailsUrl: "https://example.com/cr1",
      },
    ],
  });

  // Set hasNextPage: true on the first page of statusCheckRollup contexts
  const rawRollup = firstPage.data.repository.pullRequest.statusCheckRollup;
  assert.ok(isRecord(rawRollup) && Array.isArray(rawRollup.nodes));
  const firstCommit = rawRollup.nodes[0];
  assert.ok(
    isRecord(firstCommit) &&
      isRecord(firstCommit.commit) &&
      isRecord(firstCommit.commit.statusCheckRollup) &&
      isRecord(firstCommit.commit.statusCheckRollup.contexts),
  );
  firstCommit.commit.statusCheckRollup.contexts.pageInfo = {
    hasNextPage: true,
    endCursor: "CHK_CURSOR_1",
  };
  firstCommit.commit.statusCheckRollup.contexts.totalCount = 2;

  const secondPage = {
    data: {
      node: {
        statusCheckRollup: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "StatusContext",
                        id: "SC_2",
                        context: "ci/test",
                        state: "SUCCESS",
                        targetUrl: "https://example.com/sc2",
                        createdAt: "2026-09-01T00:02:00Z",
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                    totalCount: 2,
                  },
                },
              },
            },
          ],
        },
      },
    },
  };

  gh.respondWhen("PurrPullRequestStatus", JSON.stringify(firstPage));
  gh.respondWhen("PurrPullRequestStatusChecks", JSON.stringify(secondPage));

  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  const gqlRequests = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(gqlRequests.length, 2, "exactly 2 GraphQL requests for 2 pages of status checks");
  assert.equal(status.statusCheckRollup.length, 2, "both status check contexts drained and merged");
  assert.equal(status.statusCheckRollup[0]?.name, "lint");
  assert.equal(status.statusCheckRollup[1]?.context, "ci/test");
});

void test("pullRequestStatusFor fills each latest review's commit from gh's reviews, so the poll sees staleness", async (t) => {
  const gh = fakeGhPrViewWithReviews(t, fullStatusJson());
  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.deepEqual(status.latestReviews[0]?.commit, { oid: "c1" });
  assert.equal(computeReviewers([], status.latestReviews, "aaa")[0]?.stale, true);
  assert.equal("reviews" in status, false);
});

const merged = (headRefOid: string, mergedAt: string) => ({ headRefOid, mergedAt });

void test("mergedHeadOf answers with the PR merged from that branch at or before the retarget", async (t) => {
  // A branch name can be reused: the older retarget must not get the newer
  // merge's head, whatever GitHub last updated.
  const gh = fakeGitHub(t);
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
  assert.equal(await gh.github.mergedHeadOf("o/r", "feat-x", "2026-05-01T00:00:00Z"), "old-head");
  assert.equal(await gh.github.mergedHeadOf("o/r", "feat-x", "2026-06-02T00:00:00Z"), "new-head");
  // Retargeted before the lower layer merged: the first merge after it.
  assert.equal(await gh.github.mergedHeadOf("o/r", "feat-x", "2026-02-01T00:00:00Z"), "older-head");
});

void test("mergeQueueStatusFor reads every ref in one aliased call and keys by legacyKey", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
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
  const statuses = await gh.github.mergeQueueStatusFor(
    [
      { owner: "Octo", repo: "purr", number: 1 },
      { owner: "octo", repo: "purr", number: 2 },
      { owner: "octo", repo: "gone", number: 3 },
    ],
    { capabilities: PROVIDER_COLUMNS.github },
  );
  assert.equal(gh.requests().length, 1);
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

void test("mergeQueueStatusFor reads no stack, queue or auto-merge where the provider has none", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const entry = {
    id: "MQE_1",
    position: 2,
    state: "QUEUED",
    enqueuedAt: "2026-10-05T12:00:00Z",
    estimatedTimeToMerge: 600,
  };
  const autoMerge = {
    enabledAt: "2026-10-05T11:00:00Z",
    mergeMethod: "SQUASH",
    enabledBy: { login: "alice" },
  };
  const alias = {
    pullRequest: {
      baseRefName: "layer-1",
      stack: { baseRefName: "main" },
      isInMergeQueue: true,
      mergeQueueEntry: entry,
      autoMergeRequest: autoMerge,
    },
  };
  gh.respondWhen("isInMergeQueue", JSON.stringify({ data: { q0: alias, q1: alias } }));
  const refs = [
    { owner: "octo", repo: "plain", number: 1 },
    { owner: "octo", repo: "purr", number: 2 },
  ];
  const without = await gh.github.mergeQueueStatusFor(refs, {
    capabilities: {
      ...PROVIDER_COLUMNS.github,
      nativeStacks: false,
      mergeQueue: false,
      autoMerge: false,
    },
  });
  for (const key of ["octo/plain#1", "octo/purr#2"]) {
    assert.deepEqual(without.get(key), {
      baseRefName: "layer-1",
      stackBaseRefName: null,
      queue: null,
      autoMerge: null,
    });
  }
  gh.respondWhen("isInMergeQueue", JSON.stringify({ data: { q0: alias, q1: alias } }));
  const github = await gh.github.mergeQueueStatusFor(refs, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.equal(github.get("octo/purr#2")?.stackBaseRefName, "main");
  assert.equal(github.get("octo/purr#2")?.queue?.entryId, "MQE_1");
  assert.equal(github.get("octo/purr#2")?.autoMerge?.login, "alice");
});

void test("mergeQueueStatusFor keeps the answers it got when one alias is inaccessible", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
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
  const statuses = await gh.github.mergeQueueStatusFor(
    [
      { owner: "o", repo: "r", number: 1 },
      { owner: "o", repo: "gone", number: 2 },
    ],
    { capabilities: PROVIDER_COLUMNS.github },
  );
  assert.equal(statuses.get("o/r#1")?.baseRefName, "main");
  assert.equal(statuses.has("o/gone#2"), false);
});

void test(
  "mergeQueueStatusFor stops the gh read when its signal aborts",
  { timeout: 10_000 },
  async (t) => {
    const gh = fakeGitHub(t, { defaultDeny: true });
    // Never released: the abort is what must end the read.
    const gate = gh.respondWhenGated("isInMergeQueue", JSON.stringify({ data: {} }));
    const abort = new AbortController();
    const read = gh.github.mergeQueueStatusFor([{ owner: "o", repo: "r", number: 1 }], {
      signal: abort.signal,
      capabilities: PROVIDER_COLUMNS.github,
    });
    await gate.reached();
    abort.abort();
    await assert.rejects(read, (err: unknown) => {
      assert.ok(err instanceof GitHubAbortError, "must reject with GitHubAbortError");
      return true;
    });
    assert.equal(gh.connectivity.isOnline(), true, "must not mark connectivity offline");
  },
);

/** A column without draft state. */
const noDraftState = { ...PROVIDER_COLUMNS.github, draftState: false };

/** A PR that answered at `o/r#1` with another id, and lives on as a draft at `o/moved#2`. */
const answerMovedDraft = (gh: ReturnType<typeof fakeGitHub>): void => {
  gh.respondWhen('"number":1', rawPrResponse({ id: "PR_1", number: 1, headRefOid: "head1" }));
  gh.respondWhen(
    '"number":2',
    rawPrResponse({ id: "PR_TARGET", number: 2, headRefOid: "head2", isDraft: true }),
  );
  gh.respondWhen(
    "nameWithOwner",
    JSON.stringify({ data: { node: { number: 2, repository: { nameWithOwner: "o/moved" } } } }),
  );
};

void test("pullRequestLocated narrows a moved PR's answer as it narrows the first", async (t) => {
  const gh = fakeGitHub(t);
  answerMovedDraft(gh);
  const { pr } = await gh.github.pullRequestLocated("o/r", 1, {
    expectedPrId: "PR_TARGET",
    capabilities: noDraftState,
  });
  assert.equal(pr.headRefOid, "head2");
  assert.equal(pr.isDraft, false);
});

void test("pullRequestStatusFor narrows a moved PR's answer as it narrows the first", async (t) => {
  const gh = fakeGitHub(t);
  answerMovedDraft(gh);
  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    expectedPrId: "PR_TARGET",
    capabilities: noDraftState,
  });
  assert.equal(status.headRefOid, "head2");
  assert.equal(status.isDraft, false);
});

void test("pullRequestStatusFor retries via resolvePrLocation when expectedPrId differs from initial answer", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen('"number":1', rawPrResponse({ id: "PR_1", number: 1, headRefOid: "head1" }));
  gh.respondWhen('"number":2', rawPrResponse({ id: "PR_TARGET", number: 2, headRefOid: "head2" }));

  gh.respondWhen(
    "nameWithOwner",
    JSON.stringify({
      data: {
        node: {
          number: 2,
          repository: { nameWithOwner: "o/r" },
        },
      },
    }),
  );

  const status = await gh.github.pullRequestStatusFor("o/r", 1, {
    expectedPrId: "PR_TARGET",
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.equal(status.headRefOid, "head2");
});

const boxData = (id: string, num: number) => ({
  data: {
    repository: {
      pullRequest: {
        id,
        number: num,
        baseRefName: "main",
        isDraft: false,
        state: "OPEN",
        mergeStateStatus: "CLEAN",
        viewerCanMergeAsAdmin: true,
        viewerCanEnableAutoMerge: false,
        autoMergeRequest: null,
        mergeQueueEntry: null,
      },
    },
  },
});

void test("mergeBoxFor retries via resolvePrLocation when expectedPrId differs from initial answer", async (t) => {
  const gh = fakeGitHub(t);

  gh.respondWhen('"number":1', JSON.stringify(boxData("PR_1", 1)));
  gh.respondWhen('"number":2', JSON.stringify(boxData("PR_TARGET", 2)));

  gh.respondWhen(
    "nameWithOwner",
    JSON.stringify({
      data: {
        node: {
          number: 2,
          repository: { nameWithOwner: "o/r" },
        },
      },
    }),
  );

  const wire = await gh.github.mergeBoxFor("o/r", 1, "main", {
    expectedPrId: "PR_TARGET",
    capabilities: PROVIDER_COLUMNS.github,
  });
  assert.equal(wire.repository?.pullRequest?.id, "PR_TARGET");
  assert.equal(wire.repository?.pullRequest?.number, 2);
});

void test("lease views do not retain one account registration each", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  let registrations = 0;
  const original = gh.account.registerScoped.bind(gh.account);
  gh.account.registerScoped = (entry) => {
    registrations++;
    return original(entry);
  };
  for (let i = 0; i < 100; i++) gh.github.withLease(lease);
  assert.equal(registrations, 0, "discarded lease views retained by account registry");
});
