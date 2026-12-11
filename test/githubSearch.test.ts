// `searchPrs` — the ONE GraphQL call both PR surfaces run on. Every assertion
// here is on the request body the fake gh captured on stdin, or on how a
// failure is classified, because those are the two things a caller cannot
// verify for itself.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  type PrSearchRequest,
  prSearchQueryString,
  RateLimitedError,
  withRateLimit,
} from "../src/github.ts";
import { GitHubApiError } from "../src/githubErrors.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The query string of the single captured `gh api graphql --input -` call. */
const capturedQuery = (input: unknown): string => {
  let query = "";
  let qVar = "";
  if (isRecord(input)) {
    const rawBody = "body" in input ? input.body : input;
    const obj = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
    if (isRecord(obj)) {
      query = typeof obj.query === "string" ? obj.query : "";
      if (isRecord(obj.variables) && typeof obj.variables.q === "string") {
        qVar = obj.variables.q;
      }
    }
  }

  assert.ok(query, "the call must send its query");
  assert.ok(query.includes("search(query:$q,type:ISSUE"), query.slice(0, 80));
  assert.ok(
    !/mutation/.test(query),
    "the search must never be a write — the fake denies mutations, but assert it here too",
  );
  return qVar;
};

const searchResponse = (
  nodes: unknown[],
  { issueCount = nodes.length, endCursor = null as string | null, remaining = 4998 } = {},
): string =>
  JSON.stringify({
    data: {
      search: {
        issueCount,
        pageInfo: { hasNextPage: endCursor !== null, endCursor },
        nodes,
      },
      rateLimit: { cost: 1, remaining, resetAt: "2099-01-01T01:00:00Z" },
    },
  });

const prNode = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  __typename: "PullRequest",
  number: 42,
  title: "Theme switcher",
  isDraft: false,
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  headRefName: "theme-switch",
  reviewDecision: "APPROVED",
  mergeable: "MERGEABLE",
  author: { login: "octocat", avatarUrl: "https://avatars/1" },
  repository: { nameWithOwner: "Faux-org/Demo" },
  comments: { totalCount: 3 },
  labels: { nodes: [{ name: "ui", color: "ff0000" }] },
  reviewRequests: {
    nodes: [
      { asCodeOwner: true, requestedReviewer: { __typename: "User", login: "reviewer" } },
      { asCodeOwner: false, requestedReviewer: { __typename: "Team", slug: "core" } },
      { asCodeOwner: false, requestedReviewer: null },
    ],
  },
  latestReviews: {
    nodes: [
      { state: "APPROVED", submittedAt: "2026-08-29T00:00:00Z", author: { login: "someone" } },
    ],
  },
  commits: {
    nodes: [
      {
        commit: {
          committedDate: "2026-08-28T00:00:00Z",
          statusCheckRollup: { state: "SUCCESS" },
        },
      },
    ],
  },
  ...overrides,
});

/* ---------------------------------------------------- qualifier composition */

void test("prSearchQueryString composes the scope, involvement, state and sort qualifiers", () => {
  // The finder's three scopes. `user:` covers orgs as well as users, which is
  // why the owner tier needs no second form.
  assert.equal(
    prSearchQueryString({
      scope: { kind: "repo", owner: "faux-org", repo: "demo" },
      text: "theme",
    }),
    "is:pr is:open repo:faux-org/demo sort:updated-desc theme",
  );
  assert.equal(
    prSearchQueryString({ scope: { kind: "owner", owner: "faux-org" }, text: "theme" }),
    "is:pr is:open user:faux-org sort:updated-desc theme",
  );
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, text: "theme" }),
    "is:pr is:open sort:updated-desc theme",
  );

  // Under a repo scope a slash is a LITERAL branch character, not a repo
  // fragment: the chip already said which repo, so nothing needs guessing.
  assert.equal(
    prSearchQueryString({
      scope: { kind: "repo", owner: "faux-org", repo: "demo" },
      text: "feat/foo",
    }),
    "is:pr is:open repo:faux-org/demo sort:updated-desc feat/foo",
  );

  // Whitespace collapses into AND tokens; an empty text adds nothing.
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, text: "  error   handling fix " }),
    "is:pr is:open sort:updated-desc error handling fix",
  );
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" } }),
    "is:pr is:open sort:updated-desc",
  );

  // The dashboard's involvement buttons, and the state/sort toggles.
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, involvement: "all" }),
    "is:pr is:open sort:updated-desc",
  );
  assert.equal(
    prSearchQueryString({
      scope: { kind: "repo", owner: "faux-org", repo: "demo" },
      involvement: "all",
    }),
    "is:pr is:open repo:faux-org/demo sort:updated-desc",
  );
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, involvement: "involves" }),
    "is:pr is:open involves:@me sort:updated-desc",
  );
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, involvement: "review-requested" }),
    "is:pr is:open review-requested:@me sort:updated-desc",
  );
  assert.equal(
    prSearchQueryString({
      scope: { kind: "owner", owner: "cli" },
      involvement: "author",
      state: "closed",
      sort: "created-desc",
    }),
    "is:pr is:closed user:cli author:@me sort:created-desc",
  );
});

void test("a user-typed qualifier is neutralized — the chip is the only thing that sets scope", () => {
  // CONFIRMED live: GitHub ORs repeated qualifiers, so a typed `repo:` beside
  // the chip's own WIDENS the search instead of narrowing it (probe:
  // `repo:cli/cli repo:cli/go-gh` returned rows from both). The finder's own
  // hard filter then hid the strays, so the user saw "No matches" over an
  // inflated `issueCount` — and any consumer without that filter (the dashboard)
  // would simply show PRs the chip excluded.
  assert.equal(
    prSearchQueryString({
      scope: { kind: "repo", owner: "faux-org", repo: "demo" },
      text: "repo:cli/cli theme",
    }),
    'is:pr is:open repo:faux-org/demo sort:updated-desc "repo:cli/cli" theme',
  );
  // Every qualifier shape, including a negation and the state/sort ones purr
  // owns: none of them may come from the user.
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, text: "-repo:x/y user:me is:closed sort:x" }),
    'is:pr is:open sort:updated-desc "-repo:x/y" "user:me" "is:closed" "sort:x"',
  );
  // An embedded quote is dropped, not escaped: GitHub has no escape syntax
  // inside a quoted phrase, and an unbalanced quote would corrupt the query.
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, text: 'repo:"a/b"' }),
    'is:pr is:open sort:updated-desc "repo:a/b"',
  );
  // Ordinary text — including a branch-ish slash and a bare colon-free word —
  // is untouched, so quoting costs the normal case nothing.
  assert.equal(
    prSearchQueryString({ scope: { kind: "global" }, text: "feat/foo theme switcher" }),
    "is:pr is:open sort:updated-desc feat/foo theme switcher",
  );
});

void test("searchPrs sends exactly one graphql call carrying the composed query", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()]));

  await gh.github.searchPrs(
    {
      scope: { kind: "repo", owner: "faux-org", repo: "demo" },
      text: "theme",
      first: 50,
    },
    PROVIDER_COLUMNS.github,
  );

  const reqs = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(reqs.length, 1, "ONE call per search — that is the whole budget fix");
  assert.equal(
    capturedQuery(reqs[0]?.body),
    "is:pr is:open repo:faux-org/demo sort:updated-desc theme",
  );
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded searchPrs's own body
  const body = (typeof reqs[0]?.body === "string" ? JSON.parse(reqs[0].body) : reqs[0]?.body) as {
    variables: { first: number };
  };
  assert.equal(body.variables.first, 50);
});

void test("searchPrs caps `first` at GitHub's 100-per-page search limit", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([]));
  await gh.github.searchPrs(
    { scope: { kind: "global" }, text: "x", first: 500 },
    PROVIDER_COLUMNS.github,
  );
  const req0 = gh.requests()[0];
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded searchPrs's own body
  const body = (typeof req0?.body === "string" ? JSON.parse(req0.body) : req0?.body) as {
    variables: { first: number };
  };
  assert.equal(body.variables.first, 100);
});

void test("searchPrs omits `after` until a cursor is passed, then sends it", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([], { endCursor: "CURSOR2" }));
  gh.respondWhen("search(query:$q", searchResponse([]));

  const page = await gh.github.searchPrs(
    { scope: { kind: "global" }, text: "x" },
    PROVIDER_COLUMNS.github,
  );
  assert.equal(page.cursor, "CURSOR2", "a next page is advertised by its endCursor");
  await gh.github.searchPrs(
    { scope: { kind: "global" }, text: "x", after: page.cursor },
    PROVIDER_COLUMNS.github,
  );

  const bodies = gh.requests().map((req) => {
    const raw = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const vars =
      isRecord(raw) && isRecord(raw.variables) ? raw.variables : ({} as Record<string, unknown>);
    return { variables: vars };
  });
  assert.equal("after" in bodies[0]!.variables, false, "an absent cursor is not sent as null");
  assert.equal(bodies[1]?.variables.after, "CURSOR2");
});

/* --------------------------------------------------------------- row mapping */

void test("searchPrs maps every field the two surfaces need from one response", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()], { issueCount: 37 }));

  const { rows, total, cursor, rateLimit } = await gh.github.searchPrs(
    {
      scope: { kind: "global" },
    },
    PROVIDER_COLUMNS.github,
  );
  assert.equal(total, 37, "issueCount is the FULL match count, not rows.length");
  assert.equal(cursor, undefined);
  assert.deepEqual(rateLimit, { remaining: 4998, resetAt: "2099-01-01T01:00:00Z" });
  assert.deepEqual(rows, [
    {
      owner: "faux-org",
      repo: "demo",
      number: 42,
      title: "Theme switcher",
      // The gap REST search left open: a remote hit now knows its branch.
      branch: "theme-switch",
      updatedAt: "2026-08-30T00:00:00Z",
      author: "octocat",
      isDraft: false,
      source: "scope",
      createdAt: "2026-08-01T00:00:00Z",
      authorAvatarUrl: "https://avatars/1",
      headRefName: "theme-switch",
      reviewDecision: "APPROVED",
      checks: "SUCCESS",
      mergeable: "MERGEABLE",
      state: "OPEN",
      closedAt: null,
      mergedAt: null,
      baseRefName: "",
      commentsCount: 3,
      labels: [{ name: "ui", color: "ff0000" }],
      reviewRequests: [
        { login: "reviewer", asCodeOwner: true },
        // A team request has no login — courtOf can't attribute it to a viewer. It is qualified
        // by the repo's owner, the org the team belongs to.
        { team: "faux-org/core", asCodeOwner: false },
      ],
      latestReviews: [
        { author: "someone", state: "APPROVED", submittedAt: "2026-08-29T00:00:00Z" },
      ],
      lastCommitAt: "2026-08-28T00:00:00Z",
    },
  ]);
});

void test("searchPrs drops nodes purr could never open, keeping the rest", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([
      // `type: ISSUE` also matches issues; `is:pr` should exclude them, but a
      // non-PullRequest node must never be mapped into a PR row regardless.
      { __typename: "Issue", number: 1, repository: { nameWithOwner: "octo/purr" } },
      prNode({ number: 2, repository: { nameWithOwner: "just-a-name" } }),
      prNode({ number: 3, repository: { nameWithOwner: "a/b/c" } }),
      prNode({ number: 4, repository: { nameWithOwner: "../x" } }),
      prNode({ number: 5, repository: { nameWithOwner: "-flag/repo" } }),
      prNode({ number: 6, repository: { nameWithOwner: "octo/purr" } }),
    ]),
  );
  const { rows } = await gh.github.searchPrs(
    { scope: { kind: "global" } },
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(
    rows.map((row) => row.number),
    [6],
  );
});

void test("searchPrs tolerates a sparse node — missing nested connections are not errors", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([
      {
        __typename: "PullRequest",
        number: 7,
        title: "Bare",
        repository: { nameWithOwner: "octo/purr" },
        // A brand-new PR: no reviews, no checks, no commits selection yet.
        author: null,
        reviewDecision: null,
        mergeable: null,
        commits: { nodes: [] },
      },
    ]),
  );
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  assert.equal(row?.number, 7);
  assert.equal(row?.author, undefined);
  assert.equal(row?.checks, null);
  assert.equal(row?.reviewDecision, null);
  assert.equal(row?.mergeable, "UNKNOWN", "an unknown mergeability is UNKNOWN, not a crash");
  assert.deepEqual(row?.latestReviews, []);
  assert.equal(row?.lastCommitAt, null);
});

void test("searchPrs dedupes CONCURRENT calls with the identical signature to one gh spawn (F9)", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()]));

  // The exact scenario F9 named: the finder's `yours` tier and the
  // dashboard's default `Involved` filter build the byte-identical
  // request and fire at once on Landing — two independent callers, same
  // signature, overlapping in flight.
  const request = { scope: { kind: "global" as const }, involvement: "involves" as const };
  const [a, b] = await Promise.all([
    gh.github.searchPrs(request, PROVIDER_COLUMNS.github),
    gh.github.searchPrs({ ...request }, PROVIDER_COLUMNS.github),
  ]);

  assert.equal(gh.requests().length, 1, "one spawn serves both concurrent callers");
  assert.equal(a, b, "the same promise is handed to both");
});

void test("searchPrs does NOT dedupe a call that starts after the first one settled", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([]));
  gh.respondWhen("search(query:$q", searchResponse([]));

  const request: PrSearchRequest = { scope: { kind: "global" }, text: "x" };
  await gh.github.searchPrs(request, PROVIDER_COLUMNS.github);
  await gh.github.searchPrs({ ...request }, PROVIDER_COLUMNS.github);

  // The in-flight dedup is not a second result cache — each caller's OWN
  // cache (search.ts's `yoursCache`, browse.ts's own `cache`) still decides
  // staleness; a call that starts once the first has already settled must
  // spawn its own gh call, not silently reuse a stale settled promise.
  assert.equal(gh.requests().length, 2);
});

void test("searchPrs with selection 'finder' sends a slim query without statusCheckRollup/labels and does not dedupe with 'browse'", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse(
      [
        {
          __typename: "PullRequest",
          number: 42,
          title: "Theme switcher",
          isDraft: false,
          updatedAt: "2026-08-30T00:00:00Z",
          headRefName: "theme-switch",
          author: { login: "octocat" },
          repository: { nameWithOwner: "Faux-org/Demo" },
        },
      ],
      { issueCount: 15 },
    ),
  );
  gh.respondWhen("search(query:$q", searchResponse([prNode()], { issueCount: 15 }));

  const baseReq = { scope: { kind: "global" as const }, involvement: "involves" as const };
  const [finderRes, browseRes] = await Promise.all([
    gh.github.searchPrs({ ...baseReq, selection: "finder" }, PROVIDER_COLUMNS.github),
    gh.github.searchPrs({ ...baseReq, selection: "browse" }, PROVIDER_COLUMNS.github),
  ]);

  assert.equal(
    gh.requests().length,
    2,
    "finder and browse selections have distinct dedupe keys so neither receives the other's shape",
  );
  const req0 = gh.requests()[0];
  // oxlint-disable-next-line no-unsafe-type-assertion -- fake recorded searchPrs's own body
  const finderBody = (typeof req0?.body === "string" ? JSON.parse(req0.body) : req0?.body) as {
    query: string;
  };
  assert.equal(finderBody.query.includes("statusCheckRollup"), false);
  assert.equal(finderBody.query.includes("labels"), false);
  assert.equal(finderBody.query.includes("reviewRequests"), false);
  assert.equal(finderBody.query.includes("latestReviews"), false);
  assert.equal(finderBody.query.includes("stack"), false);
  assert.equal(finderBody.query.includes("issueCount"), true);
  assert.equal(finderBody.query.includes("rateLimit{cost remaining resetAt}"), true);

  assert.equal(finderRes.total, 15);
  assert.deepEqual(finderRes.rows, [
    {
      owner: "faux-org",
      repo: "demo",
      number: 42,
      title: "Theme switcher",
      branch: "theme-switch",
      updatedAt: "2026-08-30T00:00:00Z",
      author: "octocat",
      isDraft: false,
      source: "search",
    },
  ]);
  assert.equal(browseRes.rows[0]?.checks, "SUCCESS");
});

void test("searchPrs maps commentsCount from the comments connection's totalCount", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode({ comments: { totalCount: 4 } })]));
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  // F14: the search query used to select `comments(last:1){totalCount
  // nodes{...}}` for a `lastCommentBy`/`lastCommentAt` pair nothing ever
  // read (dead weight: a nested `nodes` selection isn't free the way a
  // bare `totalCount` is) — dropped down to `comments{totalCount}`.
  assert.equal(row?.commentsCount, 4);
});

void test("searchPrs selects and maps diff size scalars (additions, deletions, changedFiles)", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([prNode({ additions: 240, deletions: 35, changedFiles: 6 })]),
  );
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  assert.equal(row?.additions, 240);
  assert.equal(row?.deletions, 35);
  assert.equal(row?.changedFiles, 6);
  const req = gh.requests().at(-1);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what searchPrs wrote
  const body = (typeof req?.body === "string" ? JSON.parse(req.body) : req?.body) as {
    query: string;
  };
  assert.match(body.query, /\badditions\b/);
  assert.match(body.query, /\bdeletions\b/);
  assert.match(body.query, /\bchangedFiles\b/);
});

void test("searchPrs maps a merged PR's lifecycle — deriveCourt's cheap inputs", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([
      prNode({
        state: "MERGED",
        closedAt: "2026-09-01T00:00:00Z",
        mergedAt: "2026-09-01T00:00:00Z",
        mergedBy: { login: "octocat" },
      }),
    ]),
  );
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  assert.equal(row?.state, "MERGED");
  assert.equal(row?.closedAt, "2026-09-01T00:00:00Z");
  assert.equal(row?.mergedAt, "2026-09-01T00:00:00Z");
  assert.equal(row?.mergedByLogin, "octocat");
});

void test("searchPrs defaults state to OPEN and omits mergedByLogin when absent", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()]));
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  assert.equal(row?.state, "OPEN");
  assert.equal(row?.closedAt, null);
  assert.equal(row?.mergedAt, null);
  assert.equal(row?.mergedByLogin, undefined);
});

void test("searchPrs rejects an unknown enum value rather than widening the union", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([
      prNode({
        reviewDecision: "SOMETHING_NEW",
        mergeable: "SOMETHING_NEW",
        state: "SOMETHING_NEW",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SOMETHING_NEW" } } }] },
      }),
    ]),
  );
  const [row] = (await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github))
    .rows;
  assert.equal(row?.reviewDecision, null);
  assert.equal(row?.checks, null);
  assert.equal(row?.mergeable, "UNKNOWN");
  assert.equal(
    row?.state,
    "OPEN",
    "an unrecognized state degrades to the safe default, not a crash",
  );
});

/* -------------------------------------------------------- stack membership */

void test("searchPrs carries a stacked row's stack summary — no `entries`", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    searchResponse([
      prNode({
        stackEntry: { position: 2 },
        stack: { number: 131, size: 5, baseRefName: "main" },
      }),
    ]),
  );
  const { rows } = await gh.github.searchPrs(
    { scope: { kind: "global" } },
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(rows[0]?.stack, { number: 131, size: 5, position: 2, baseRefName: "main" });
});

void test("searchPrs sends `stackEntry`/`stack` selection with no `entries`", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()]));
  await gh.github.searchPrs({ scope: { kind: "global" } }, PROVIDER_COLUMNS.github);
  const req = gh.requests().at(-1);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what searchPrs wrote
  const body = (typeof req?.body === "string" ? JSON.parse(req.body) : req?.body) as {
    query: string;
  };
  assert.ok(body.query.includes("stackEntry{position} stack{number size baseRefName}"));
  assert.ok(!body.query.includes("entries"), "the search selection must never ask for layers");
});

void test("searchPrs reports a non-stacked row's stack as null, not undefined", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode({ stackEntry: null, stack: null })]));
  const { rows } = await gh.github.searchPrs(
    { scope: { kind: "global" } },
    PROVIDER_COLUMNS.github,
  );
  assert.equal(rows[0]?.stack, null);
});

void test("searchPrs omits `stack` entirely when the fragment never asked for it", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()]));
  const { rows } = await gh.github.searchPrs(
    { scope: { kind: "global" } },
    PROVIDER_COLUMNS.github,
  );
  assert.equal(
    "stack" in (rows[0] ?? {}),
    false,
    "keys absent from the node stay absent, not null",
  );
});

/* ------------------------------------------------------------ failure shapes */

const RESET_UNIX = 1_788_348_292;

void test("a 403 rate-limit stderr becomes a typed RateLimitedError carrying resetAt", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // gh prints its HTTPError text to stderr and exits non-zero; the reset time
  // is NOT in that text (gh only shows headers under `gh api --include`), so
  // the budget spends one free `gh api rate_limit` lookup to learn it. That
  // second call is the FIFO payload below — the search itself is rule-matched.
  gh.respondWhen("search(query:$q", {
    status: 403,
    body: {
      message:
        "API rate limit exceeded for user ID 1234567. If you reach out to GitHub Support for help, please include the request ID.",
    },
  });
  gh.respond(
    "(unused: the search is rule-matched)",
    JSON.stringify({ resources: { graphql: { limit: 5000, remaining: 0, reset: RESET_UNIX } } }),
  );

  const error = await gh.github
    .searchPrs({ scope: { kind: "global" }, text: "theme" }, PROVIDER_COLUMNS.github)
    .then(
      () => null,
      (reason: unknown) => reason,
    );
  assert.ok(error instanceof RateLimitedError, `expected RateLimitedError, got ${String(error)}`);
  assert.equal(error.secondary, false);
  assert.match(error.message, /rate limit exceeded/);
  assert.equal(
    error.resetAt,
    new Date(RESET_UNIX * 1000).toISOString(),
    "the caller needs a resetAt to render a countdown and to stop retrying until then",
  );
  assert.equal(
    gh.requests()[1]?.path,
    "/rate_limit",
    "the reset lookup uses the unmetered rate_limit endpoint, not another search",
  );
});

void test("a secondary rate limit is typed as secondary", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", {
    status: 403,
    body: {
      message:
        "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
    },
  });
  const error = await gh.github
    .searchPrs({ scope: { kind: "global" }, text: "x" }, PROVIDER_COLUMNS.github)
    .then(
      () => null,
      (reason: unknown) => reason,
    );
  assert.ok(error instanceof RateLimitedError);
  assert.equal(error.secondary, true);
});

void test("a GraphQL RATE_LIMITED body — HTTP 200, no search payload — is still a rate limit", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // GraphQL answers 200 with an errors array; gh exits 0, so only the BODY
  // reveals the limit. A caller that only checked exit codes would retry.
  gh.respondWhen(
    "search(query:$q",
    JSON.stringify({
      data: { search: null, rateLimit: { cost: 1, remaining: 0, resetAt: "2026-09-02T02:00:00Z" } },
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }],
    }),
  );
  const error = await gh.github
    .searchPrs({ scope: { kind: "global" }, text: "x" }, PROVIDER_COLUMNS.github)
    .then(
      () => null,
      (reason: unknown) => reason,
    );
  assert.ok(error instanceof RateLimitedError, `expected RateLimitedError, got ${String(error)}`);
  // The in-band value is used — no second call to learn what we were just
  // told. The budget re-serializes it (GitHub's DateTime scalar omits millis).
  assert.equal(error.resetAt, "2026-09-02T02:00:00.000Z");
});

void test("a non-rate-limit gh failure stays an ordinary error the caller may retry", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", { status: 422, body: { message: "Validation Failed" } });
  const error = await gh.github
    .searchPrs({ scope: { kind: "global" }, text: "x" }, PROVIDER_COLUMNS.github)
    .then(
      () => null,
      (reason: unknown) => reason,
    );
  assert.ok(error instanceof GitHubApiError);
  assert.equal(error.status, 422);
  assert.equal(error instanceof RateLimitedError, false);
});

void test("a GraphQL validation error surfaces its message, not an empty result", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "search(query:$q",
    JSON.stringify({ errors: [{ message: "Field 'nope' doesn't exist" }] }),
  );
  await assert.rejects(
    gh.github.searchPrs({ scope: { kind: "global" }, text: "x" }, PROVIDER_COLUMNS.github),
    /nope/,
  );
});

/* ------------------------------------ metering EVERY graphql call, not just search */

void test("withRateLimit meters query documents and leaves everything else alone", () => {
  // Free coverage: the selection rides the SAME request, and `rateLimit` costs
  // no points of its own.
  assert.equal(
    withRateLimit("query{viewer{login}}"),
    "query{viewer{login} rateLimit { cost remaining resetAt } }",
  );
  assert.equal(
    withRateLimit("query($n:Int!){repository{pullRequest(number:$n){title}}}"),
    "query($n:Int!){repository{pullRequest(number:$n){title}} rateLimit { cost remaining resetAt } }",
  );
  // A multi-line document, which is how purr actually writes them.
  assert.match(
    withRateLimit("query($o:String!){\n  repository(owner:$o){ name }\n}\n"),
    /rateLimit \{ cost remaining resetAt \} \}$/,
  );

  // A MUTATION must be left alone: `rateLimit` is a field on `Query`, so
  // appending it there is a validation error, not a metric.
  const mutation = "mutation($input: AddCommentInput!){ addComment(input:$input){ id } }";
  assert.equal(withRateLimit(mutation), mutation);
  // Already metered (the search document) — not doubled.
  const metered = "query{ search(query:$q){ issueCount } rateLimit { remaining } }";
  assert.equal(withRateLimit(metered), metered);
  // Anything whose final `}` is not the operation's close is left untouched
  // rather than guessed at.
  const trailing = "query{ viewer { login } } fragment F on PullRequest { id }";
  assert.equal(withRateLimit(trailing), trailing);
});

void test("a non-search graphql call reports its remaining budget to the meter", async (t) => {
  // The seam this closes: `remaining` used to move only when SEARCH ran, so the
  // reserve gate and the dashboard's "pause below 500" were reading a number
  // that ignored session builds, timelines, threads and every mutation.
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "viewer",
    JSON.stringify({
      data: {
        viewer: { login: "octocat" },
        rateLimit: { cost: 1, remaining: 1234, resetAt: "2099-01-01T03:00:00Z" },
      },
    }),
  );
  gh.github.budget.record("graphql", { remaining: 5000, resetAt: "2099-01-01T03:00:00Z" });

  assert.equal(await gh.github.getViewerLogin(), "octocat");
  assert.equal(
    gh.github.budget.snapshot("graphql").remaining,
    1234,
    "the viewer lookup's own rateLimit landed in the meter",
  );
});

void test("a 403 on ANY graphql call closes the bucket for every caller", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // A session-shaped call, not a search, fails with the rate-limit stderr.
  gh.respondWhen("viewer", {
    status: 403,
    body: { message: "API rate limit exceeded for user ID 1." },
  });
  gh.respond("(unused)", JSON.stringify({ resources: { graphql: { reset: 4102444800 } } }));
  gh.github.budget.record("graphql", { remaining: 5000, resetAt: "2099-01-01T03:00:00Z" });

  // `getViewerLogin` swallows its own errors (null is its "don't know"), but the
  // meter must still have learned.
  assert.equal(await gh.github.getViewerLogin(), null);
  assert.equal(
    gh.github.budget.reserveFor("graphql").ok,
    false,
    "a rate limit hit by a non-search call stops the searcher walking into it too",
  );
  gh.github.budget.record("graphql", { remaining: 5000, resetAt: "2099-01-01T03:00:00Z" });
});

void test("the viewer lookup is gated: an exhausted bucket spends nothing on it", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  assert.equal(
    await gh.github.getViewerLogin(),
    null,
    "null is already this function's don't-know answer",
  );
  assert.equal(gh.requests().length, 0, "and no call was made to find out");
  gh.github.budget.record("graphql", { remaining: 5000, resetAt: "2099-01-01T03:00:00Z" });
});

/* ------------------------------------------- the fake's own default-deny rule */

void test("the default-deny fake refuses an unmatched call, so a stray gh cannot pass silently", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // No rule, no queued payload: the call must FAIL rather than return `{}`,
  // which is what makes "no accidental writes" a property of the harness and
  // not of the author's attention.
  await assert.rejects(
    gh.github.searchPrs({ scope: { kind: "global" }, text: "x" }, PROVIDER_COLUMNS.github),
  );
  assert.equal(gh.requests().length, 1);
});

/* ------------------------------------- the budget meter this search feeds */

void test("a successful search teaches the process-wide meter what it spent", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()], { remaining: 4321 }));
  await gh.github.searchPrs({ scope: { kind: "global" }, text: "theme" }, PROVIDER_COLUMNS.github);
  // The whole point of selecting `rateLimit` in-band: the gate that runs
  // BEFORE the next search reads a number GitHub gave us for free.
  assert.deepEqual(gh.github.budget.snapshot("graphql"), {
    remaining: 4321,
    resetAt: "2099-01-01T01:00:00Z",
    exhaustedUntil: null,
  });
});

void test("every PR search carries a deadline, so a hung request can't block its scope's queue", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen("search(query:$q", searchResponse([prNode()], { issueCount: 1 }));
  gh.respondWhen("search(query:$q", searchResponse([prNode()], { issueCount: 1 }));
  await gh.github.searchPrs(
    {
      scope: { kind: "global" },
      involvement: "involves",
      selection: "browse",
    },
    PROVIDER_COLUMNS.github,
  );
  await gh.github.searchPrs(
    { scope: { kind: "global" }, text: "cache", selection: "finder" },
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(
    gh.requests().map((request) => request.timeoutMs),
    [30_000, 30_000],
  );
});
