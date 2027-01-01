import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MERGE_OID = "1234567890abcdef1234567890abcdef12345678";

const FIXED_MENTIONABLE_USERS = [
  {
    login: "mona",
    name: "Mona Lisa",
    avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
  },
  {
    login: "hubot",
    name: "Hubot",
    avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
  },
  {
    login: "octocat",
    name: "The Octocat",
    avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
  },
  {
    login: "heidi",
    name: "Heidi",
    avatarUrl: "https://avatars.githubusercontent.com/u/4?v=4",
  },
];

const PROFILES: Record<
  string,
  { login: string; name: string; bio: string; company: string; location: string; avatarUrl: string }
> = {
  octocat: {
    login: "octocat",
    name: "The Octocat",
    bio: "Mona's loyal companion",
    company: "@github",
    location: "San Francisco, CA",
    avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
  },
  reviewer1: {
    login: "reviewer1",
    name: "Reviewer One",
    bio: "Code reviewer extraordinaire",
    company: "@purr",
    location: "Internet",
    avatarUrl: "https://avatars.githubusercontent.com/u/10001?v=4",
  },
  mona: {
    login: "mona",
    name: "Mona Lisa",
    bio: "GitHub mascot",
    company: "@github",
    location: "San Francisco, CA",
    avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
  },
  hubot: {
    login: "hubot",
    name: "Hubot",
    bio: "A robot that does things",
    company: "@github",
    location: "Everywhere",
    avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
  },
  heidi: {
    login: "heidi",
    name: "Heidi",
    bio: "Security & automation",
    company: "@github",
    location: "Zurich",
    avatarUrl: "https://avatars.githubusercontent.com/u/4?v=4",
  },
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const jsonResponse = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A PR's base branch, "main" unless the fixture gives it another. */
const baseRefOf = (st: Record<string, any>, prNumber: number): string =>
  (st.extraPrs?.[prNumber] ?? st.prs?.[prNumber])?.baseRefName ?? "main";

function buildRawPr(
  st: Record<string, any>,
  isStatusOnly = false,
  prNumber = 42,
): { data: { repository: { pullRequest: Record<string, any> } } } {
  const prInfo = st.extraPrs?.[prNumber] ?? st.prs?.[prNumber];
  const HEAD = prInfo?.head ?? st.headOid ?? "0000000000000000000000000000000000000000";
  const merged = Boolean(st.merged);
  const title = prInfo?.title ?? st.title ?? "Teach the widget to purr";
  const assignees = (st.assignees ?? []).map((a: any) => ({
    id: a.id ?? `U_${a.login ?? "assignee"}`,
    login: a.login ?? "",
    name: a.name ?? "",
  }));
  const reviewRequests = (st.reviewRequests ?? []).map((r: any) => ({
    requestedReviewer: r.slug
      ? {
          __typename: "Team",
          name: r.name ?? r.slug,
          slug: r.slug,
          organization: { login: "octo" },
        }
      : {
          __typename: "User",
          login: r.login ?? "",
          name: r.name ?? "",
        },
  }));
  const latestReviews = [
    {
      id: "PRR_approved",
      author: { login: "reviewer1" },
      authorAssociation: "COLLABORATOR",
      submittedAt: "2026-09-01T10:00:00Z",
      body: "Looks good",
      state: "APPROVED",
      commit: { oid: HEAD },
    },
  ];
  const lifecycle = merged
    ? {
        state: "MERGED",
        mergedAt: "2026-09-02T12:00:00Z",
        mergedBy: { login: "octocat", id: "U_octocat", name: "octocat" },
        mergeCommit: { oid: MERGE_OID },
        closedAt: "2026-09-02T12:00:00Z",
      }
    : { state: "OPEN", mergedAt: null, mergedBy: null, mergeCommit: null, closedAt: null };

  const rollupNodes = (
    st.rollup ?? [
      { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
    ]
  ).map((ctx: any) => {
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    if (ctx.__typename === "StatusContext" || ctx.context !== undefined) {
      return {
        __typename: "StatusContext",
        context: ctx.context ?? "",
        state: ctx.state ?? "SUCCESS",
        targetUrl: ctx.targetUrl ?? "",
        createdAt: ctx.startedAt ?? "2026-09-01T00:00:00Z",
        description: ctx.description ?? "",
      };
    }
    return {
      __typename: "CheckRun",
      name: ctx.name ?? "",
      checkSuite: { workflowRun: { workflow: { name: ctx.workflowName ?? "" } } },
      status: ctx.status ?? "COMPLETED",
      conclusion: ctx.conclusion ?? "SUCCESS",
      startedAt: ctx.startedAt ?? "2026-09-01T00:00:00Z",
      completedAt: ctx.completedAt ?? "2026-09-01T00:00:30Z",
      detailsUrl: ctx.detailsUrl ?? "",
    };
  });

  const statusCheckRollup = {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: rollupNodes,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    ],
  };

  const basePr: Record<string, any> = {
    id: `PR_${prNumber}`,
    number: prNumber,
    headRefOid: HEAD,
    updatedAt: st.updatedAt ?? (merged ? "2026-09-02T12:00:00Z" : "2026-09-01T00:00:00Z"),
    statusCheckRollup,
    reviewRequests: { nodes: reviewRequests },
    latestReviews: { nodes: latestReviews },
    reviews: {
      nodes: latestReviews,
      pageInfo: { hasNextPage: false, endCursor: null },
      totalCount: latestReviews.length,
    },
    state: lifecycle.state,
    isDraft: st.isDraft ?? false,
    assignees: { nodes: assignees, totalCount: assignees.length },
    reviewDecision: st.reviewDecision ?? "APPROVED",
    baseRefName: baseRefOf(st, prNumber),
    mergedAt: lifecycle.mergedAt,
    mergedBy: lifecycle.mergedBy,
    mergeCommit: lifecycle.mergeCommit,
    closedAt: lifecycle.closedAt,
    mergeStateStatus: st.mergeStateStatus ?? "CLEAN",
    mergeable: st.mergeable ?? "MERGEABLE",
  };

  if (isStatusOnly) {
    return { data: { repository: { pullRequest: basePr } } };
  }

  const rawCommits = prInfo
    ? (prInfo.commits ?? [
        {
          oid: HEAD,
          messageHeadline: title,
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "octocat" }],
        },
      ])
    : st.commits
      ? JSON.parse(
          JSON.stringify(st.commits)
            .replaceAll('"HEAD"', `"${HEAD}"`)
            .replaceAll('"C1"', `"${st.c1Oid ?? ""}"`),
        )
      : st.c1Oid
        ? [
            {
              oid: st.c1Oid,
              messageHeadline: "Teach the widget to purr",
              messageBody: "",
              authoredDate: "2026-09-01T00:00:00Z",
              committedDate: "2026-09-01T00:00:00Z",
              authors: [{ login: "octocat" }],
            },
            {
              oid: HEAD,
              messageHeadline: title,
              messageBody: "",
              authoredDate: "2026-09-01T01:00:00Z",
              committedDate: "2026-09-01T01:00:00Z",
              authors: [{ login: "octocat" }],
            },
          ]
        : [
            {
              oid: HEAD,
              messageHeadline: title,
              messageBody: "",
              authoredDate: "2026-09-01T00:00:00Z",
              committedDate: "2026-09-01T00:00:00Z",
              authors: [{ login: "octocat" }],
            },
          ];

  const commitsNodes = rawCommits.map((c: any) => ({
    commit: {
      oid: c.oid,
      messageHeadline: c.messageHeadline ?? "",
      messageBody: c.messageBody ?? "",
      authoredDate: c.authoredDate ?? "2026-09-01T00:00:00Z",
      committedDate: c.committedDate ?? "2026-09-01T00:00:00Z",
      authors: {
        nodes: (c.authors ?? [{ login: "octocat" }]).map((a: any) => ({
          name: a.name ?? (a.login || ""),
          email: a.email ?? "octocat@github.com",
          user: a.login ? { id: a.id ?? `U_${a.login}`, login: a.login } : null,
        })),
      },
    },
  }));

  const rawFiles = prInfo?.files ??
    st.files ?? [{ path: "widget.txt", additions: 12, deletions: 2 }];
  const filesNodes = rawFiles.map((f: any) => ({
    path: f.path,
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    changeType: f.changeType ?? "MODIFIED",
  }));

  const fullPr = {
    ...basePr,
    title,
    body: "Adds a **purring** mode to the widget, plus a regression test.",
    url: `https://github.com/${st.repoName ?? "octo/smoke"}/pull/${prNumber}`,
    author: { login: "octocat", id: "U_octocat", name: "The Octocat" },
    headRefName: `widget-purr-${prNumber}`,
    additions: st.additions ?? 12,
    deletions: st.deletions ?? 2,
    changedFiles: prInfo?.changedFiles ?? st.changedFiles ?? rawFiles.length,
    commits: { nodes: commitsNodes },
    files: { nodes: filesNodes },
  };

  return { data: { repository: { pullRequest: fullPr } } };
}

function buildMergeBox(
  st: Record<string, any>,
  prNumber = 42,
): { data: { repository: Record<string, any> } } {
  const HEAD = st.headOid ?? "0000000000000000000000000000000000000000";
  return {
    data: {
      repository: {
        id: "R_smoke",
        viewerPermission: "ADMIN",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: `PR_${prNumber}`,
          number: prNumber,
          state: st.merged ? "MERGED" : "OPEN",
          isDraft: st.isDraft ?? false,
          headRefOid: HEAD,
          baseRefName: baseRefOf(st, prNumber),
          mergeStateStatus: st.mergeStateStatus ?? "CLEAN",
          mergeable: st.mergeable ?? "MERGEABLE",
          headRef: st.headRefDeleted
            ? null
            : {
                id: "REF_widget",
                name: prNumber === 42 ? "widget-purr" : `widget-purr-${prNumber}`,
              },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          autoMergeRequest: st.autoMergeRequest ?? null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: true,
          reviewDecision: st.reviewDecision ?? "APPROVED",
          baseRef: {
            branchProtectionRule: {
              requiredApprovingReviewCount: 2,
              requiresStatusChecks: true,
            },
          },
          mergeHeadline: `Merge pull request #${prNumber} from octo/widget-purr`,
          mergeBody: "Adds a **purring** mode to the widget, plus a regression test.",
          squashHeadline: `Teach the widget to purr (#${prNumber})`,
          squashBody: "Co-authored-by: reviewer1 <reviewer1@example.com>",
          stackEntry: null,
          stack: null,
        },
      },
    },
  };
}

/**
 * Who a bearer token belongs to: octocat's own token, or (multi-identity
 * scenarios) `smoke_token_<login>` of a fixture identity gh holds a token for,
 * or `smoke_app_token_<login>` of the fixture's `appIdentity` (the credential
 * perf/serve.ts keeps in its smoke keychain).
 */
const viewerOf = (
  st: Record<string, any>,
  auth: string | null,
): { id: string; login: string } | null => {
  if (auth === "Bearer smoke_token_octocat") return { id: "U_octocat", login: "octocat" };
  const app: { userId: string; login: string } | undefined = st.appIdentity;
  if (app && auth === `Bearer smoke_app_token_${app.login}`) {
    return { id: app.userId, login: app.login };
  }
  const identities: { login: string; userId: string; signedIn?: boolean }[] = Array.isArray(
    st.identities,
  )
    ? st.identities
    : [];
  const match = identities.find(
    (identity) => identity.signedIn !== false && auth === `Bearer smoke_token_${identity.login}`,
  );
  return match ? { id: match.userId, login: match.login } : null;
};

/** One artifact as `artifacts.json` holds it: GitHub's wire fields, its versions oldest first. */
interface FakeArtifact {
  id: number;
  number: number;
  type: string;
  name: string;
  versions: {
    body: string;
    commit_oid: string | null;
    created_at: string;
    actor: { login: string; type: string } | null;
  }[];
}

/** The artifact as of its version at `index`, as GitHub's list endpoint returns it. */
const wireArtifactOf = (artifact: FakeArtifact, index: number): Record<string, unknown> => {
  const first = artifact.versions[0];
  const version = artifact.versions[index];
  return {
    id: artifact.id,
    number: artifact.number,
    type: artifact.type,
    name: artifact.name,
    body: version?.body ?? "",
    commit_oid: version?.commit_oid ?? null,
    creator: first?.actor ?? null,
    updated_by_actor: version?.actor ?? null,
    created_at: first?.created_at ?? null,
    updated_at: version?.created_at ?? null,
  };
};

export const createFakeFetch = (dir: string): typeof fetch => {
  const statePath = path.join(dir, "state.json");
  const logPath = path.join(dir, "gh.log");
  const requestsPath = path.join(dir, "requests.log");
  const mergesPath = path.join(dir, "merges.jsonl");

  // Read once per change of the file: it holds large bodies, and only artifact routes need it.
  const artifactsPath = path.join(dir, "artifacts.json");
  let artifactsCache: { mtimeMs: number; data: Record<string, FakeArtifact[]> } | null = null;
  const readArtifacts = (): Record<string, FakeArtifact[]> => {
    if (!fs.existsSync(artifactsPath)) return {};
    const { mtimeMs } = fs.statSync(artifactsPath);
    if (artifactsCache?.mtimeMs !== mtimeMs) {
      artifactsCache = { mtimeMs, data: JSON.parse(fs.readFileSync(artifactsPath, "utf8")) };
    }
    return artifactsCache.data;
  };

  const readState = (): Record<string, any> => {
    if (!fs.existsSync(statePath)) return {};
    try {
      return JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {
      return {};
    }
  };

  const writeState = (next: Record<string, any>): void => {
    try {
      fs.writeFileSync(statePath, JSON.stringify(next));
    } catch {}
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    let auth: string | null = null;
    if (init?.headers) {
      auth = new Headers(init.headers).get("authorization");
    } else if (input instanceof Request) {
      auth = input.headers.get("authorization");
    }

    let body = "";
    if (typeof init?.body === "string") {
      body = init.body;
    } else if (input instanceof Request) {
      try {
        body = await input.clone().text();
      } catch {}
    }

    try {
      fs.appendFileSync(
        logPath,
        `[${new Date().toISOString()}] ${method} ${url.pathname}${url.search} BODY: ${body.slice(0, 300)}\n`,
      );
    } catch {}

    // Assert destination and token
    if (url.origin !== "https://api.github.com" && url.origin !== "https://uploads.github.com") {
      return new Response(`unauthorized origin: ${url.origin}`, { status: 599 });
    }
    const st = readState();
    // `offline`: GitHub is unreachable, and every request fails as fetch does with no network.
    if (st.offline) throw new TypeError("fetch failed (smoke: offline)");
    // `dropMutations`: a GraphQL mutation fails the same way once handed over, so purr cannot
    // tell whether GitHub got it.
    if (st.dropMutations && /"query"\s*:\s*"(?:\\n|\s)*mutation\b/.test(body)) {
      throw new TypeError("fetch failed (smoke: mutation dropped)");
    }
    // The viewer is whoever the token belongs to: octocat, or (multi-identity
    // scenarios) one of the fixture's signed-in `identities`.
    const viewer = viewerOf(st, auth);
    if (viewer === null) {
      return new Response(`unauthorized token: ${auth ?? ""}`, { status: 599 });
    }
    const HEAD = st.headOid ?? "0000000000000000000000000000000000000000";
    // PR `hiddenPr` is one this viewer cannot see (`hiddenFrom`): GitHub
    // answers NOT_FOUND for it.
    const hiddenFromViewer = Array.isArray(st.hiddenFrom) && st.hiddenFrom.includes(viewer.login);
    const isHiddenPr = (number: unknown): boolean =>
      hiddenFromViewer && Number(number) === Number(st.hiddenPr);

    // --- GraphQL Router ---
    if (url.pathname === "/graphql") {
      let query = "";
      let variables: Record<string, any> = {};
      try {
        const parsed = JSON.parse(body);
        query = parsed.query ?? "";
        variables = parsed.variables ?? {};
      } catch {}

      // 1. Viewer
      if (
        query.includes("viewer { id login }") ||
        query.includes("query Viewer") ||
        query.includes("viewer{id login")
      ) {
        return jsonResponse({ data: { viewer } });
      }
      // `hiddenSaml`: the hidden PR's org enforces SAML and the viewer's token is
      // not authorised for it, so its PR reads are refused as GitHub refuses them
      // (HTTP 200, a FORBIDDEN error naming SAML). Routing's read still finds no
      // PR (below), so the tab keeps its identity and the error view shows.
      if (
        isHiddenPr(variables.number) &&
        st.hiddenSaml === true &&
        /pullRequest\s*\(/.test(query) &&
        !query.includes("PurrPullRequestRouting")
      ) {
        return jsonResponse({
          data: { repository: null },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["repository"],
              message: `Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.`,
            },
          ],
        });
      }
      if (isHiddenPr(variables.number) && /pullRequest\s*\(/.test(query)) {
        return jsonResponse({
          data: { repository: { pullRequest: null } },
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository", "pullRequest"],
              message: `Could not resolve to a PullRequest with the number of ${variables.number ?? 42}.`,
            },
          ],
        });
      }
      // `identityBatch`: the tab strip's batched identity read (`p<i>: repository(…){
      // pullRequest(number:N) … }`) is answered per alias, each title naming the viewer
      // whose token read it, and the hidden PR NOT_FOUND for `hiddenFrom`. Each read is
      // logged as `IDENTITY viewer=<login> prs=<numbers>`. Without the flag the read gets
      // the default answer below, as before.
      if (st.identityBatch === true && /\bp\d+: repository\(owner:/.test(query)) {
        const data: Record<string, unknown> = {
          rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-09-01T01:00:00Z" },
        };
        const errors: unknown[] = [];
        const numbers: number[] = [];
        for (const match of query.matchAll(
          /\b(p\d+): repository\(owner:"[^"]*",name:"[^"]*"\)\{ pullRequest\(number:(\d+)\)/g,
        )) {
          const alias = match[1] ?? "";
          const number = Number(match[2]);
          numbers.push(number);
          if (isHiddenPr(number)) {
            data[alias] = { pullRequest: null };
            errors.push({
              type: "NOT_FOUND",
              path: [alias, "pullRequest"],
              message: `Could not resolve to a PullRequest with the number of ${number}.`,
            });
            continue;
          }
          data[alias] = {
            pullRequest: {
              title: `PR ${number} read as ${viewer.login}`,
              isDraft: false,
              state: "OPEN",
              updatedAt: "2026-09-01T00:00:00Z",
              headRefOid: HEAD,
              headRefName: number === 42 ? "widget-purr" : `widget-purr-${number}`,
              baseRefName: baseRefOf(st, number),
              reviewDecision: null,
              mergeStateStatus: "CLEAN",
              mergeable: "MERGEABLE",
              mergeQueueEntry: null,
              autoMergeRequest: null,
              author: { login: "octocat", __typename: "User" },
              latestReviews: { nodes: [] },
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
              stackEntry: null,
              stack: null,
            },
          };
        }
        try {
          fs.appendFileSync(
            logPath,
            `[${new Date().toISOString()}] IDENTITY viewer=${viewer.login} prs=${numbers.join(",")}\n`,
          );
        } catch {}
        return jsonResponse(errors.length > 0 ? { data, errors } : { data });
      }
      // Routing's reads (a hidden PR answered above: no such PR, so the default keeps it).
      // Without a fixture `routing`, octocat is the requested reviewer and nobody may write,
      // so every scenario keeps its default binding. A fixture `routing` shapes one decision
      // (the 4b sheet): `involved` (the logins requested as reviewers; [] for nobody),
      // `writers` (logins with write access), `hiddenRepoFrom` (logins the repository is
      // NOT_FOUND for) and `failing` (logins whose read fails).
      const routing: {
        involved?: string[];
        teams?: (string | null)[];
        visibility?: "PRIVATE" | "INTERNAL" | "PUBLIC";
        writers?: string[];
        hiddenRepoFrom?: string[];
        failing?: string[];
      } = st.routing ?? {};
      const permissionOf = (login: string): string =>
        (routing.writers ?? []).includes(login) ? "WRITE" : "READ";
      if (query.includes("PurrPullRequestRouting")) {
        try {
          fs.appendFileSync(requestsPath, `routing:${viewer.login}:${variables.number}\n`);
        } catch {}
        if ((routing.failing ?? []).includes(viewer.login)) {
          return jsonResponse({
            data: null,
            errors: [
              { type: "INTERNAL", message: "Something went wrong while executing your query." },
            ],
          });
        }
        if ((routing.hiddenRepoFrom ?? []).includes(viewer.login)) {
          return jsonResponse({
            data: { repository: null },
            errors: [
              {
                type: "NOT_FOUND",
                path: ["repository"],
                message: `Could not resolve to a Repository with the name '${variables.owner}/${variables.repo}'.`,
              },
            ],
          });
        }
        const involved = routing.involved ?? ["octocat"];
        const teamReviewers = Array.isArray(routing.teams) ? routing.teams : [];
        return jsonResponse({
          data: {
            repository: {
              visibility: routing.visibility ?? "PUBLIC",
              viewerPermission: permissionOf(viewer.login),
              pullRequest: {
                author: { login: st.routing ? "someone-else" : "octocat" },
                body: "",
                reviewRequests: {
                  nodes: [
                    ...involved.map((login) => ({
                      requestedReviewer: { __typename: "User", login },
                    })),
                    ...teamReviewers.map((team) => {
                      if (team === null) return { requestedReviewer: null };
                      const slash = team.indexOf("/");
                      const org = slash > 0 ? team.slice(0, slash) : "";
                      const slug = slash > 0 ? team.slice(slash + 1) : "";
                      return org && slug
                        ? {
                            requestedReviewer: {
                              __typename: "Team",
                              organization: { login: org },
                              slug,
                            },
                          }
                        : { requestedReviewer: { __typename: "Team" } };
                    }),
                  ],
                },
                assignees: { nodes: [] },
                latestReviews: { nodes: [] },
                participants: { nodes: involved.map((login) => ({ login })) },
                comments: { nodes: [] },
              },
            },
            rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-09-01T01:00:00Z" },
          },
        });
      }
      if (query.includes("PurrRepoPermission")) {
        return jsonResponse({
          data: { repository: { viewerPermission: permissionOf(viewer.login) } },
        });
      }
      if (query.includes("viewer{login") || query.includes("viewer { login }")) {
        const pendingReview = st.pendingReview;
        const nodes = pendingReview ? [pendingReview] : [];
        return jsonResponse({
          data: {
            viewer,
            repository: {
              pullRequest: {
                reviews: { nodes },
              },
            },
          },
        });
      }

      // 2. Mutations
      if (query.includes("updatePullRequestReview(")) {
        return jsonResponse({
          data: {
            updatePullRequestReview: {
              pullRequestReview: { id: "PRR_pending" },
            },
          },
        });
      }

      if (query.includes("submitPullRequestReview")) {
        const delay = st.submitReviewDelayMs ?? 0;
        if (delay > 0) await sleep(delay);
        return jsonResponse({
          data: {
            submitPullRequestReview: {
              pullRequestReview: {
                state: "COMMENTED",
                url: "https://github.com/octo/smoke/pull/42#pullrequestreview-42",
              },
            },
          },
        });
      }

      if (query.includes("deletePullRequestReview")) {
        return jsonResponse({
          data: {
            deletePullRequestReview: {
              pullRequestReview: { id: "PRR_pending" },
            },
          },
        });
      }

      if (query.includes("mergePullRequest")) {
        try {
          fs.appendFileSync(mergesPath, `${body}\n`);
        } catch {}
        st.merged = true;
        writeState(st);
        const prId = variables.input?.pullRequestId ?? "PR_42";
        return jsonResponse({
          data: {
            mergePullRequest: {
              pullRequest: {
                id: prId,
                state: "MERGED",
                mergedAt: "2026-09-02T12:00:00Z",
                mergeCommit: { oid: MERGE_OID },
              },
            },
          },
        });
      }

      if (query.includes("deleteRef")) {
        try {
          fs.appendFileSync(mergesPath, `${body}\n`);
        } catch {}
        st.headRefDeleted = true;
        writeState(st);
        return jsonResponse({ data: { deleteRef: { clientMutationId: null } } });
      }

      if (
        query.includes("addPullRequestReview(") ||
        query.includes("addPullRequestReviewThread(") ||
        query.includes("addPullRequestReviewComment(") ||
        query.includes("addComment(")
      ) {
        if (st.commentPostDelayMs) await sleep(st.commentPostDelayMs);
        if (st.failCommentPost) {
          return jsonResponse({ errors: [{ message: "Simulated comment post failure" }] }, 500);
        }
        if (query.includes("addPullRequestReviewThread(")) {
          return jsonResponse({
            data: {
              addPullRequestReviewThread: {
                thread: { id: "PRRT_smoke" },
              },
            },
          });
        }
        if (query.includes("addComment(")) {
          return jsonResponse({
            data: {
              addComment: {
                commentEdge: { node: { id: "C_smoke" } },
              },
            },
          });
        }
        return jsonResponse({
          data: {
            addPullRequestReview: {
              pullRequestReview: { id: "PRR_smoke", body: "" },
            },
          },
        });
      }

      if (query.includes("enablePullRequestAutoMerge")) {
        st.autoMergeRequest = {
          enabledAt: "2026-09-01T12:00:00Z",
          enabledBy: { login: "octocat" },
          mergeMethod: "SQUASH",
        };
        writeState(st);
        return jsonResponse({
          data: {
            enablePullRequestAutoMerge: {
              pullRequest: { autoMergeRequest: st.autoMergeRequest },
            },
          },
        });
      }

      if (query.includes("disablePullRequestAutoMerge")) {
        delete st.autoMergeRequest;
        writeState(st);
        return jsonResponse({
          data: {
            disablePullRequestAutoMerge: {
              pullRequest: { autoMergeRequest: null },
            },
          },
        });
      }

      // 3. Merge Box
      if (query.includes("viewerMergeHeadlineText") || query.includes("query MergeBox(")) {
        const prNum = variables.number ?? 42;
        return jsonResponse(buildMergeBox(st, prNum));
      }
      if (query.includes("MergeBoxStackPage")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                stack: { pageInfo: { hasNextPage: false }, entries: [] },
              },
            },
          },
        });
      }
      if (query.includes("MergeBoxQueue")) {
        return jsonResponse({
          data: {
            repository: {
              defaultBranchRef: { name: "main" },
              mergeQueue: null,
            },
          },
        });
      }

      // 4. Repo / Branch
      if (
        query.includes("PurrCanonicalRepository") ||
        query.includes("query PurrCanonicalRepository")
      ) {
        // A fixture's `repoName` (a long owner and repo, the 4b sheet); else octo/smoke.
        return jsonResponse({
          data: { repository: { nameWithOwner: st.repoName ?? "octo/smoke" } },
        });
      }
      if (query.includes("PullRequestForBranch")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequests: { nodes: [{ number: 42, headRefOid: HEAD }] },
            },
          },
        });
      }

      // 5. PR queries
      if (query.includes("PurrPullRequestReviews")) {
        return jsonResponse({
          data: {
            node: {
              reviews: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      if (query.includes("PurrPullRequestStatusChecks")) {
        return jsonResponse({
          data: {
            node: {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        });
      }
      if (query.includes("PurrPullRequestList")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  {
                    number: 42,
                    title: st.title ?? "Teach the widget to purr",
                    headRefName: "widget-purr",
                    baseRefName: baseRefOf(st, 42),
                    isDraft: st.isDraft ?? false,
                    state: st.merged ? "MERGED" : "OPEN",
                    updatedAt: "2026-09-01T00:00:00Z",
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      // Scenario search fixture: returns smoke PRs (42 and extra PRs 101-108) for
      // repo:octo/smoke is:pr queries (used by PrBrowser in the memory-tabs perf scenario),
      // and for the default token's `@me` involvement queries (the Browse landing).
      // A fixture `browse` ({ [login]: number[] }) instead answers every `@me`
      // query per viewer with that login's PR numbers (none for a login it does
      // not name), so two identities hold different lists: `browseDelayMs` and
      // `browseRefuse` ("budget" | "rate-limited") act per login, `browsePageSize`
      // caps a page (the rest follow by cursor). Each such search is logged as
      // `search:<login>[ after=<cursor>]` in `requests.log`. Without `browse` the
      // answer is exactly the default one, and a query without `@me` never reads it.
      const browseByLogin: Record<string, number[]> | undefined = st.browse;
      const perViewer =
        browseByLogin !== undefined &&
        typeof variables.q === "string" &&
        variables.q.includes("@me");
      if (
        query.includes("search(") &&
        query.includes("type:ISSUE") &&
        typeof variables.q === "string" &&
        variables.q.includes("is:pr") &&
        (variables.q.includes("repo:octo/smoke") ||
          perViewer ||
          (viewer.login === "octocat" && variables.q.includes("@me")))
      ) {
        let owned: number[] | null = null;
        let rateRemaining = 4999;
        if (perViewer) {
          const after = typeof variables.after === "string" ? variables.after : null;
          try {
            fs.appendFileSync(
              requestsPath,
              `search:${viewer.login}${after === null ? "" : ` after=${after}`}\n`,
            );
          } catch {}
          const delayMs = st.browseDelayMs?.[viewer.login];
          if (typeof delayMs === "number" && delayMs > 0) await sleep(delayMs);
          const refuse = st.browseRefuse?.[viewer.login];
          if (refuse === "rate-limited") {
            return new Response(
              JSON.stringify({ message: "API rate limit exceeded for user ID 1." }),
              {
                status: 403,
                headers: {
                  "content-type": "application/json",
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
                },
              },
            );
          }
          // purr's own reserve refuses the next search once an answer reports this little left.
          if (refuse === "budget") rateRemaining = 3;
          // Newest first, as the default search sorts (`updatedAt` of an extra PR, else the shared one).
          const updatedOf = (n: number): string =>
            st.extraPrs?.[n]?.updatedAt ?? "2026-09-01T00:00:00Z";
          owned = (browseByLogin?.[viewer.login] ?? []).toSorted(
            (a, b) => updatedOf(b).localeCompare(updatedOf(a)) || b - a,
          );
        }
        const prNums = owned ?? [42, ...Object.keys(st.extraPrs ?? {}).map(Number)];
        const pageSize: number =
          perViewer && st.browsePageSize > 0 ? st.browsePageSize : prNums.length;
        const offset =
          perViewer && typeof variables.after === "string" && variables.after.startsWith("o:")
            ? Number(variables.after.slice(2))
            : 0;
        const pageNums = prNums.slice(offset, offset + pageSize);
        const hasNext = offset + pageSize < prNums.length;
        const nodes = pageNums.map((prNum) => {
          const prInfo = st.extraPrs?.[prNum];
          const authorLogin =
            browseByLogin === undefined
              ? "octocat"
              : (Object.entries(browseByLogin).find(([, nums]) => nums.includes(prNum))?.[0] ??
                "octocat");
          return {
            __typename: "PullRequest",
            number: prNum,
            title: prInfo?.title ?? (prNum === 42 ? "Rework the engine" : `PR ${prNum}`),
            isDraft: false,
            createdAt: "2026-09-01T00:00:00Z",
            updatedAt: prInfo?.updatedAt ?? "2026-09-01T00:00:00Z",
            headRefName: prNum === 42 ? "widget-purr" : `widget-purr-${prNum}`,
            baseRefName: baseRefOf(st, prNum),
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            state: "OPEN",
            closedAt: null,
            mergedAt: null,
            mergedBy: null,
            author: { login: authorLogin, avatarUrl: "" },
            repository: { nameWithOwner: "octo/smoke" },
            comments: { totalCount: 0 },
            labels: { nodes: [] },
            reviewRequests: { nodes: [] },
            latestReviews: { nodes: [] },
            commits: {
              nodes: [
                {
                  commit: {
                    committedDate: "2026-09-01T00:00:00Z",
                    statusCheckRollup: null,
                  },
                },
              ],
            },
            stackEntry: null,
            stack: null,
          };
        });
        return jsonResponse({
          data: {
            search: {
              issueCount: prNums.length,
              pageInfo: {
                hasNextPage: hasNext,
                endCursor: hasNext ? `o:${offset + pageSize}` : null,
              },
              nodes,
            },
            rateLimit: { cost: 1, remaining: rateRemaining, resetAt: "2026-09-01T01:00:00Z" },
          },
        });
      }
      if (query.includes("PurrPullRequestStatus")) {
        const prNum = variables.number ?? 42;
        return jsonResponse(buildRawPr(st, true, prNum));
      }
      if (query.includes("PurrPullRequest")) {
        const prNum = variables.number ?? 42;
        return jsonResponse(buildRawPr(st, false, prNum));
      }

      // 6. Subqueries & fields
      if (query.includes("HeadRefOid") || query.includes("target { oid }")) {
        const prNum = variables.number ?? 42;
        const prInfo = st.extraPrs?.[prNum] ?? st.prs?.[prNum];
        const prHead = prInfo?.head ?? HEAD;
        return jsonResponse({ data: { node: { target: { oid: prHead } } } });
      }
      if (query.includes("MergeLayers")) {
        const prNum = variables.number ?? 42;
        return jsonResponse({
          data: {
            nodes: [{ number: prNum, state: st.merged ? "MERGED" : "OPEN" }],
          },
        });
      }
      if (query.includes("node(id:") || query.includes("... on PullRequest")) {
        const id = variables.id ?? "PR_42";
        const numMatch = typeof id === "string" ? /^PR_(\d+)$/.exec(id) : null;
        const num = numMatch ? Number(numMatch[1]) : 42;
        return jsonResponse({
          data: {
            node: {
              id,
              number: num,
              state: st.merged ? "MERGED" : "OPEN",
              repository: { nameWithOwner: "octo/smoke" },
            },
          },
        });
      }

      if (query.includes("reviewThreads")) {
        const rawNodes = st.reviewThreads ?? [];
        const nodes = JSON.parse(
          JSON.stringify(rawNodes)
            .replaceAll('"HEAD"', `"${HEAD}"`)
            .replaceAll('"C1"', `"${st.c1Oid ?? ""}"`),
        ).map((node: any) => ({
          startLine: null,
          originalLine: node.line ?? null,
          originalStartLine: null,
          ...node,
        }));
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes,
                },
              },
            },
          },
        });
      }

      if (query.includes("timelineItems")) {
        const nodes: any[] = [
          {
            __typename: "PullRequestReview",
            id: "PRR_1",
            state: "APPROVED",
            body: "Looks good — the purr is convincing.",
            url: "https://github.com/octo/smoke/pull/42#pullrequestreview-1",
            submittedAt: "2026-09-01T10:00:00Z",
            author: { login: "reviewer1" },
            comments: { totalCount: 0 },
          },
        ];
        if (st.merged) {
          nodes.push({
            __typename: "MergedEvent",
            id: "ME_1",
            createdAt: "2026-09-02T12:00:00Z",
            actor: { login: "octocat" },
            mergeRefName: "main",
            commit: { oid: MERGE_OID, abbreviatedOid: MERGE_OID.slice(0, 7) },
          });
        }
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes,
                },
              },
            },
          },
        });
      }

      if (query.includes("issueComments") || query.includes("comments(first:")) {
        const nodes = st.conversationComments ?? [];
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes,
                },
              },
            },
          },
        });
      }

      if (query.includes("reviews(states:[PENDING])") || query.includes("states:[PENDING]")) {
        const pendingReview = st.pendingReview;
        const nodes = pendingReview ? [pendingReview] : [];
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviews: { nodes },
              },
            },
          },
        });
      }

      if (query.includes("mentionableUsers")) {
        return jsonResponse({
          data: {
            repository: {
              mentionableUsers: {
                nodes: FIXED_MENTIONABLE_USERS,
              },
            },
          },
        });
      }

      if (
        query.includes("user(login:") ||
        query.includes("user(login =") ||
        query.includes("user(login:$login)")
      ) {
        let targetLogin = variables.login ?? "";
        if (!targetLogin) {
          const m = query.match(/user\s*\(\s*login\s*:\s*["']?([a-zA-Z0-9_-]+)["']?\s*\)/);
          if (m && m[1] && m[1] !== "$login") {
            targetLogin = m[1];
          }
        }
        const user = targetLogin ? (PROFILES[targetLogin.toLowerCase()] ?? null) : null;
        return jsonResponse({ data: { user } });
      }

      // Default GraphQL response
      if (query.trim().startsWith("mutation")) {
        return new Response(
          `fake github: refusing unmodelled GraphQL mutation: ${query.slice(0, 200)}`,
          {
            status: 599,
          },
        );
      }
      return jsonResponse({ data: {} });
    }

    // --- REST Router ---
    const pathname = url.pathname;

    if (pathname.endsWith("/rate_limit")) {
      return jsonResponse({
        resources: {
          core: { reset: Math.floor(Date.now() / 1000) + 3600 },
          search: { reset: Math.floor(Date.now() / 1000) + 60 },
        },
      });
    }

    if (pathname.includes("/compare/")) {
      return jsonResponse({ merge_base_commit: { sha: HEAD } });
    }

    if (pathname.includes("/merge-async")) {
      if (method === "PUT") {
        try {
          fs.appendFileSync(mergesPath, `${body}\n`);
        } catch {}
        st.merged = true;
        writeState(st);
        return jsonResponse({ status: "merged", details: { sha: MERGE_OID } });
      }
      return jsonResponse({ status: "merged", details: { sha: MERGE_OID } });
    }

    if (pathname.endsWith("/annotations")) {
      return jsonResponse([]);
    }

    if (pathname.endsWith("/check-runs")) {
      return jsonResponse({ total_count: 0, check_runs: [] });
    }

    if (pathname.includes("/comments") || pathname.includes("/reviews")) {
      if (method === "POST") {
        if (st.commentPostDelayMs) await sleep(st.commentPostDelayMs);
        if (st.failCommentPost) {
          return jsonResponse({ message: "Simulated comment post failure" }, 500);
        }
        return jsonResponse({ id: 12345, node_id: "PRR_12345", body: "" }, 201);
      }
    }

    if (pathname.includes("/requested_reviewers") || pathname.includes("/assignees")) {
      if (method === "POST" || method === "DELETE") {
        return jsonResponse({ id: 12345 });
      }
    }

    const repoName: string = st.repoName ?? "octo/smoke";
    if (pathname === `/repos/${repoName}` || pathname === `/repos/${repoName}/`) {
      const [repoOwner, repoShort] = repoName.split("/");
      return jsonResponse({
        id: 12345,
        name: repoShort,
        full_name: repoName,
        owner: { login: repoOwner },
        default_branch: "main",
      });
    }

    if (pathname === "/user") {
      return viewer.login === "octocat"
        ? jsonResponse({ id: 583231, login: "octocat", name: "The Octocat" })
        : jsonResponse({ id: 1000, login: viewer.login, name: viewer.login });
    }
    // `samlOrgs`: per login, the SAML orgs its token is not authorised for
    // (`{ id, login }`; `login: null` is one whose name GitHub withholds). The
    // reach lists then carry `X-GitHub-SSO: partial-results`, and
    // `/organizations/:id` names only the named ones. Remove a login's entry
    // (the state file) to grant it, then click Check again.
    const samlOrgs: { id: string; login: string | null }[] = st.samlOrgs?.[viewer.login] ?? [];
    const reachList = (data: unknown): Response => {
      const response = jsonResponse(data);
      if (samlOrgs.length > 0) {
        response.headers.set(
          "x-github-sso",
          `partial-results; organizations=${samlOrgs.map((org) => org.id).join(",")}`,
        );
      }
      return response;
    };
    if (method === "GET" && pathname === "/user/orgs") {
      return reachList(st.userOrgs?.[viewer.login] ?? []);
    }
    if (method === "GET" && pathname === "/user/teams") {
      return reachList(st.userTeams?.[viewer.login] ?? []);
    }
    if (method === "GET" && pathname === "/user/repos") {
      return reachList(st.userRepos?.[viewer.login] ?? []);
    }
    const orgId = method === "GET" ? pathname.match(/^\/organizations\/(\d+)$/)?.[1] : undefined;
    if (orgId !== undefined) {
      const named = samlOrgs.find((org) => org.id === orgId && org.login !== null);
      return named
        ? jsonResponse({ id: Number(orgId), login: named.login })
        : jsonResponse({ message: "Not Found" }, 404);
    }
    if (method === "GET" && pathname === "/search/issues") {
      return jsonResponse(st.searchIssues?.[viewer.login] ?? { total_count: 0 });
    }
    const restPr = pathname.match(/\/repos\/[^/]+\/[^/]+\/(?:pulls|issues)\/(\d+)/)?.[1];
    if (restPr !== undefined && isHiddenPr(restPr)) {
      return jsonResponse({ message: "Not Found" }, 404);
    }

    // PR artifacts (perf's artifact PR): `artifacts.json` beside the state, per PR number.
    const artifactsRoute =
      method === "GET"
        ? pathname.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/artifacts(?:\/(\d+))?$/)
        : null;
    if (artifactsRoute) {
      const listed = readArtifacts()[artifactsRoute[1] ?? ""];
      if (listed === undefined) return jsonResponse({ message: "Not Found" }, 404);
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      if (artifactsRoute[2] !== undefined) {
        const artifact = listed.find((a) => a.number === Number(artifactsRoute[2]));
        if (artifact === undefined) return jsonResponse({ message: "Not Found" }, 404);
        const newestFirst = artifact.versions
          .map((v, index) => ({
            version: index + 1,
            name: artifact.name,
            body: v.body,
            commit_oid: v.commit_oid,
            created_at: v.created_at,
            actor: v.actor,
          }))
          .toReversed();
        const last = artifact.versions.length - 1;
        return jsonResponse({
          artifact: wireArtifactOf(artifact, last),
          versions: newestFirst.slice((page - 1) * perPage, page * perPage),
          has_next_page: page * perPage < newestFirst.length,
        });
      }
      // GitHub's rule: `all` asks each artifact's last version; a commit its last version made
      // for that commit, else its last made for no commit, else nothing.
      const selection = url.searchParams.get("commit_oid") ?? "all";
      const items = listed.flatMap((artifact) => {
        const indexes = artifact.versions.map((_, index) => index);
        const picked =
          selection === "all"
            ? indexes.at(-1)
            : (indexes.findLast((i) => artifact.versions[i]?.commit_oid === selection) ??
              indexes.findLast((i) => artifact.versions[i]?.commit_oid === null));
        return picked === undefined ? [] : [wireArtifactOf(artifact, picked)];
      });
      const text = JSON.stringify(items.slice((page - 1) * perPage, page * perPage));
      const etag = `"${createHash("sha1").update(text).digest("hex")}"`;
      const ifNoneMatch =
        (init?.headers ? new Headers(init.headers).get("if-none-match") : null) ??
        (input instanceof Request ? input.headers.get("if-none-match") : null);
      if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } });
      const headers: Record<string, string> = { "content-type": "application/json", etag };
      if (page * perPage < items.length) {
        headers.link = `<${url.origin}${pathname}?commit_oid=${selection}&per_page=${perPage}&page=${page + 1}>; rel="next"`;
      }
      return new Response(text, { status: 200, headers });
    }

    if (method !== "GET" && method !== "HEAD") {
      return new Response(`fake github: refusing unmodelled REST write: ${method} ${pathname}`, {
        status: 599,
      });
    }

    return jsonResponse({});
  };
};
