// Gated live probe of `GitHub.reachRead` and `GitHub.repoInvolvement` (PR 4c-1 Task 5), skipped
// unless `PURR_REACH_PROBE` is set so a bare `bun run test:live` spends zero GitHub budget.
//
// Read-only requests execute through `gh api -i` (the credential stays inside `gh`) wired into
// `createGitHub` over a read-only transport so purr's real pagination, `validatePathAndBuildUrl`,
// budget accounting, SSO header parsing, and status mapping run against GitHub's live responses:
//   1. `reachRead()` returns `"ok"`, `/user/repos` items carry `visibility`, and GraphQL spend is 0;
//   2. `repoInvolvement` against a public repo records `"search"` bucket headers (`limit <= 30`),
//      and against a nonexistent/inaccessible repo returns `"unsearchable"` (HTTP 422);
//   3. optional `PURR_REACH_PROBE_TEAM_PR=owner/repo#number` checks what a non-member sees on a
//      team-requested PR's `reviewRequests` (I4).
// Stops immediately on any rate-limit response.
//
// `PURR_REACH_PROBE_LOGIN` names the login whose involvement is searched in the public repo
// (`PURR_REACH_PROBE_PUBLIC_REPO`, default `cli/cli`); the probe names no person itself.
//
// Run once: `PURR_REACH_PROBE=1 PURR_REACH_PROBE_LOGIN=<login> bun run test:live test/live/reachRead.live.test.ts`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { createDisposerScope } from "../../src/cache.ts";
import { createConnectivity } from "../../src/connectivity.ts";
import { createGitHub } from "../../src/github.ts";
import { parseSsoHeader } from "../../src/githubErrors.ts";
import {
  validateDispatch,
  validatePathAndBuildUrl,
  type GitHubRequest,
  type GitHubResponse,
  type GitHubTransport,
} from "../../src/githubTransport.ts";
import { createFakeGitHubEngine } from "../helpers/fakeGitHubEngine.ts";

const DEFAULT_PUBLIC_REPO = "cli/cli";
const NONEXISTENT_REPO = "purr-nonexistent-owner-9f8e7d6c/nonexistent-repo-1a2b3c4d";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Runs `gh` with `args`, returning stdout/stderr regardless of exit code (`gh` exits 1 on 4xx). */
const gh = (
  args: string[],
  input?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((done, reject) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.on("error", reject);
    child.stdin.end(input ?? "", "utf8");
  });

/** Parses `gh api -i` output (`HTTP/x.y NNN ...\r\nHeader: val\r\n\r\n<body>`). */
const parseIncludedResponse = (
  raw: string,
  stderr: string,
): { status: number; headers: Headers; body: string } => {
  assert.ok(raw.trim() !== "", `gh api answered nothing (stderr: ${stderr.trim()})`);
  let rest = raw;
  while (true) {
    const crlfIdx = rest.indexOf("\r\n\r\n");
    const lfIdx = rest.indexOf("\n\n");
    let sepIdx = -1;
    let sepLen = 0;
    if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx < lfIdx)) {
      sepIdx = crlfIdx;
      sepLen = 4;
    } else if (lfIdx >= 0) {
      sepIdx = lfIdx;
      sepLen = 2;
    }
    assert.ok(
      sepIdx >= 0,
      `expected HTTP header block in gh api -i output, got: ${raw.slice(0, 160)}`,
    );
    const head = rest.slice(0, sepIdx);
    const after = rest.slice(sepIdx + sepLen);
    const lines = head.split(/\r?\n/);
    const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})\b/.exec(lines[0] ?? "");
    assert.ok(statusMatch, `expected HTTP status line, got: ${lines[0] ?? ""}`);
    const status = Number.parseInt(statusMatch[1]!, 10);
    if (status === 100 && after.startsWith("HTTP/")) {
      rest = after;
      continue;
    }
    const headers = new Headers();
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      }
    }
    return { status, headers, body: after };
  }
};

const assertNotRateLimited = (status: number, headers: Headers, body: string): void => {
  const remaining = headers.get("x-ratelimit-remaining");
  const resource = headers.get("x-ratelimit-resource");
  if (
    status === 429 ||
    (status === 403 && remaining === "0") ||
    (status === 403 && headers.has("retry-after")) ||
    /API rate limit exceeded|secondary rate limit|RATE_LIMITED/i.test(body)
  ) {
    assert.fail(
      `rate limit encountered (status=${status}, resource=${resource}, remaining=${remaining}); stopping immediately`,
    );
  }
};

interface RateLimitBucketInfo {
  limit?: number;
  remaining?: number;
  used?: number;
  reset?: number;
}

interface RateLimitBuckets {
  core?: RateLimitBucketInfo;
  search?: RateLimitBucketInfo;
  graphql?: RateLimitBucketInfo;
}

const toBucketInfo = (val: unknown): RateLimitBucketInfo | undefined =>
  isRecord(val)
    ? {
        ...(typeof val.limit === "number" ? { limit: val.limit } : {}),
        ...(typeof val.remaining === "number" ? { remaining: val.remaining } : {}),
        ...(typeof val.used === "number" ? { used: val.used } : {}),
        ...(typeof val.reset === "number" ? { reset: val.reset } : {}),
      }
    : undefined;

/** Free `/rate_limit` snapshot via `gh api`. */
const readRateLimitSnapshot = async (): Promise<RateLimitBuckets> => {
  const { stdout, stderr } = await gh(["api", "-i", "/rate_limit"]);
  const parsed = parseIncludedResponse(stdout, stderr);
  assert.equal(parsed.status, 200, `/rate_limit returned ${parsed.status}`);
  const json: unknown = JSON.parse(parsed.body);
  const resources = isRecord(json) && isRecord(json.resources) ? json.resources : {};
  return {
    core: toBucketInfo(resources.core),
    search: toBucketInfo(resources.search),
    graphql: toBucketInfo(resources.graphql),
  };
};

const parsePrRef = (raw: string): { owner: string; repo: string; number: number } => {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(raw.trim());
  assert.ok(match, `expected owner/repo#number, got ${raw}`);
  return { owner: match[1]!, repo: match[2]!, number: Number.parseInt(match[3]!, 10) };
};

void test("live reachRead and repoInvolvement probe: visibility, 0 GraphQL spend, search<=30 and 422 unsearchable", async (t) => {
  if (!process.env.PURR_REACH_PROBE) {
    t.skip("PURR_REACH_PROBE not set");
    return;
  }
  const publicLogin = process.env.PURR_REACH_PROBE_LOGIN;
  assert.ok(
    publicLogin,
    "set PURR_REACH_PROBE_LOGIN to a login to search for in PURR_REACH_PROBE_PUBLIC_REPO",
  );

  const beforeRates = await readRateLimitSnapshot();
  assert.ok(
    (beforeRates.core?.remaining ?? 0) > 100,
    `core remaining too low for probe: ${JSON.stringify(beforeRates.core)}`,
  );
  assert.ok(
    (beforeRates.search?.remaining ?? 0) > 5,
    `search remaining too low for probe: ${JSON.stringify(beforeRates.search)}`,
  );

  const engine = createFakeGitHubEngine();
  const account = engine.fakeAccount({ login: "probe-viewer" });
  const connectivity = createConnectivity();
  const scope = createDisposerScope();
  t.after(() => {
    scope.dispose();
    engine.dispose();
  });
  await account.ready;

  let graphqlDispatches = 0;
  let allowTeamPrGraphql = false;
  let rawRepoCount = 0;
  let rawReposWithVisibility = 0;
  const repoVisibilities = new Set<string>();
  const ssoKindsObserved: string[] = [];
  const restCallLog: Array<{
    path: string;
    query?: Record<string, string | number>;
    timeoutMs?: number;
    status: number;
    rateLimitResource: string | null;
    rateLimitLimit: string | null;
    rateLimitRemaining: string | null;
  }> = [];

  const liveReadOnlyTransport: GitHubTransport = async (
    lease,
    request: GitHubRequest,
  ): Promise<GitHubResponse> => {
    assert.equal(request.write, false, "live probe refuses any write request");
    validateDispatch(lease, request, (l) => account.isCurrent(l));
    const { url } = validatePathAndBuildUrl(lease, request);
    const parsedUrl = new URL(url);

    if (request.endpoint === "graphql") {
      assert.ok(allowTeamPrGraphql, "unexpected GraphQL call during REST reach/search probe");
      graphqlDispatches++;
      const bodyStr = typeof request.body === "string" ? request.body : "";
      const { stdout, stderr } = await gh(["api", "-i", "graphql", "--input", "-"], bodyStr);
      const parsed = parseIncludedResponse(stdout, stderr);
      assertNotRateLimited(parsed.status, parsed.headers, parsed.body);
      return {
        status: parsed.status,
        headers: parsed.headers,
        body: parsed.body,
        generation: lease.generation,
        authFingerprint: null,
      };
    }

    assert.equal(request.method, "GET", `live probe refuses non-GET REST: ${request.method}`);
    const target = `${parsedUrl.pathname}${parsedUrl.search}`;
    const { stdout, stderr } = await gh([
      "api",
      "-i",
      "--method",
      "GET",
      "-H",
      "Accept: application/vnd.github+json",
      target,
    ]);
    const parsed = parseIncludedResponse(stdout, stderr);
    assertNotRateLimited(parsed.status, parsed.headers, parsed.body);

    const sso = parseSsoHeader(parsed.headers.get("x-github-sso"));
    if (sso.kind !== "none") {
      ssoKindsObserved.push(
        `${parsedUrl.pathname}:${sso.kind}(orgIds=${sso.kind === "partial-results" ? sso.orgIds.length : 0})`,
      );
    }

    if (parsedUrl.pathname === "/user/repos" && parsed.status === 200) {
      const items: unknown = JSON.parse(parsed.body);
      if (Array.isArray(items)) {
        for (const item of items) {
          rawRepoCount++;
          if (isRecord(item) && typeof item.visibility === "string") {
            rawReposWithVisibility++;
            repoVisibilities.add(item.visibility);
          }
        }
      }
    }

    restCallLog.push({
      path: parsedUrl.pathname,
      ...(request.query ? { query: request.query } : {}),
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      status: parsed.status,
      rateLimitResource: parsed.headers.get("x-ratelimit-resource"),
      rateLimitLimit: parsed.headers.get("x-ratelimit-limit"),
      rateLimitRemaining: parsed.headers.get("x-ratelimit-remaining"),
    });

    return {
      status: parsed.status,
      headers: parsed.headers,
      body: parsed.body,
      generation: lease.generation,
      authFingerprint: null,
    };
  };

  const github = createGitHub({
    http: liveReadOnlyTransport,
    account,
    connectivity,
    scope,
  });

  // 1. `reachRead()`: returns "ok", `/user/repos` items carry `visibility`, and GraphQL spend is 0.
  const reach = await github.reachRead();
  assert.equal(reach.kind, "ok", `expected reachRead ok, got ${JSON.stringify(reach)}`);
  assert.ok(reach.kind === "ok");
  assert.equal(graphqlDispatches, 0, "reachRead must dispatch 0 GraphQL requests");
  if (rawRepoCount > 0) {
    assert.equal(
      rawReposWithVisibility,
      rawRepoCount,
      `expected every /user/repos item to carry visibility (${rawReposWithVisibility}/${rawRepoCount})`,
    );
  } else {
    // Fallback check against a public repo if the probe account owns/belongs to 0 repos.
    const { stdout, stderr } = await gh(["api", "-i", `/repos/${DEFAULT_PUBLIC_REPO}`]);
    const pubRepo = parseIncludedResponse(stdout, stderr);
    assert.equal(pubRepo.status, 200);
    const pubJson: unknown = JSON.parse(pubRepo.body);
    assert.ok(isRecord(pubJson) && typeof pubJson.visibility === "string");
    repoVisibilities.add(pubJson.visibility);
  }

  // 2. `repoInvolvement`: public repo records `"search"` bucket (`limit <= 30`); nonexistent repo returns `"unsearchable"` (422).
  const publicRepo = process.env.PURR_REACH_PROBE_PUBLIC_REPO ?? DEFAULT_PUBLIC_REPO;
  const publicInvolvement = await github.repoInvolvement(publicRepo, publicLogin);
  assert.ok(
    publicInvolvement === "involved" || publicInvolvement === "none",
    `expected involved or none on ${publicRepo}, got ${publicInvolvement}`,
  );

  const publicSearchLog = restCallLog.find((entry) => entry.path === "/search/issues");
  assert.ok(publicSearchLog, "recorded /search/issues call");
  assert.equal(publicSearchLog.rateLimitResource, "search");
  const searchLimit = Number.parseInt(publicSearchLog.rateLimitLimit ?? "", 10);
  assert.ok(!Number.isNaN(searchLimit) && searchLimit > 0 && searchLimit <= 30);
  const searchBudgetSnap = github.budget.snapshot("search");
  assert.ok(
    searchBudgetSnap.remaining !== null && searchBudgetSnap.remaining <= 30,
    `expected search budget remaining <= 30, got ${JSON.stringify(searchBudgetSnap)}`,
  );

  const missingInvolvement = await github.repoInvolvement(NONEXISTENT_REPO, "octocat");
  assert.equal(missingInvolvement, "unsearchable");
  const missingSearchLog = restCallLog.at(-1);
  assert.equal(missingSearchLog?.path, "/search/issues");
  assert.equal(missingSearchLog?.status, 422);

  assert.equal(
    graphqlDispatches,
    0,
    "reachRead + repoInvolvement must dispatch 0 GraphQL requests",
  );
  const afterRestRates = await readRateLimitSnapshot();
  const sameGraphqlWindow = beforeRates.graphql?.reset === afterRestRates.graphql?.reset;
  const graphqlSpend = sameGraphqlWindow
    ? Math.max(0, (afterRestRates.graphql?.used ?? 0) - (beforeRates.graphql?.used ?? 0))
    : 0;

  console.log(
    "reachRead + repoInvolvement live probe summary",
    JSON.stringify({
      reachKind: reach.kind,
      counts: {
        orgs: reach.orgs.length,
        teams: reach.teams.length,
        repos: reach.repos.length,
        privateRepos: reach.privateRepos.length,
        needsAuthorising: reach.needsAuthorising.length,
      },
      complete: reach.complete,
      rawRepoCount,
      rawReposWithVisibility,
      repoVisibilities: [...repoVisibilities].toSorted(),
      ssoKindsObserved,
      publicRepoInvolvement: {
        repo: publicRepo,
        login: publicLogin,
        outcome: publicInvolvement,
        rateLimitResource: publicSearchLog.rateLimitResource,
        rateLimitLimit: searchLimit,
        budgetSnapshotRemaining: searchBudgetSnap.remaining,
        timeoutMs: publicSearchLog.timeoutMs,
      },
      nonexistentRepoInvolvement: {
        status: missingSearchLog?.status,
        outcome: missingInvolvement,
      },
      graphqlDispatches,
      graphqlUsedBefore: beforeRates.graphql?.used ?? null,
      graphqlUsedAfter: afterRestRates.graphql?.used ?? null,
      graphqlSpend,
      restEndpointsCalled: restCallLog.map((c) => `${c.path}(${c.status})`),
    }),
  );

  // 3. Optional I4 probe when PURR_REACH_PROBE_TEAM_PR=owner/repo#number is provided.
  const teamPrRaw = process.env.PURR_REACH_PROBE_TEAM_PR;
  const unverifiedClaims = [
    "SAML enforcement behaviour on public org repos for unauthorized org members",
    "enterprise-level SAML (/enterprises/<slug>/sso without a per-org /orgs/<login>/sso page)",
  ];
  if (!teamPrRaw) {
    unverifiedClaims.push(
      "I4 non-member view of team-requested PR reviewRequests (PURR_REACH_PROBE_TEAM_PR not set)",
    );
    t.diagnostic(`unverified claims: ${unverifiedClaims.join("; ")}`);
    console.log("unverified claims", JSON.stringify(unverifiedClaims));
    return;
  }

  allowTeamPrGraphql = true;
  const teamRef = parsePrRef(teamPrRaw);
  const teamRead = await github.routingRead(`${teamRef.owner}/${teamRef.repo}`, teamRef.number);
  console.log(
    "team PR routingRead (I4)",
    JSON.stringify(
      teamRead.kind === "found"
        ? {
            kind: teamRead.kind,
            visibility: teamRead.visibility,
            requestedReviewersCount: teamRead.facts.requestedReviewers.length,
            requestedTeamsCount: teamRead.facts.requestedTeams.length,
            hasUnreadableReviewer: teamRead.facts.hasUnreadableReviewer,
          }
        : { kind: teamRead.kind },
    ),
    "unverified claims",
    JSON.stringify(unverifiedClaims),
  );
});
