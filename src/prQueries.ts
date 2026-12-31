// GitHub CLI PR GraphQL queries and JSON mapping.
// Based on GitHub CLI (cli/cli) release v2.102.0.
//
// Key cli/cli source references:
// - api/query_builder.go:
//   - files(first: 100) selection: lines 164-173
//   - commits(first: 100) selection: lines 175-192
//   - statusCheckRollup (commits(last: 1)): lines 210-244
//   - reviewRequests(first: 100): lines 88-102
//   - reviews(first: 100): lines 121-134
//   - latestReviews(first: 100): lines 136-146
//   - assignees(first: 100): line 283
//   - author / mergedBy: lines 277, 279
//   - mergeCommit: line 299
// - pkg/cmd/pr/shared/finder.go:
//   - reviews pagination (preloadPrReviews): lines 420-450
//   - statusCheckRollup pagination (preloadPrChecks): lines 484-523
// - api/export_pr.go:
//   - statusCheckRollup flattening: lines 76-107
//   - commits mapping: lines 154-177
//   - reviewRequests mapping: lines 200-218
//   - reviews / latestReviews / files / assignees mapping: lines 182-197
// - api/queries_issue.go:
//   - Author.MarshalJSON (is_bot and login app/ prefix when author has no id): lines 276-291
// - api/queries_pr_review.go:
//   - RequestedReviewer.LoginOrSlug: lines 142-147
//   - PullRequestReview struct: lines 37-48
// - api/reaction_groups.go:
//   - ReactionGroups.MarshalJSON (filters totalCount > 0): lines 10-29

import type {
  MergeableState,
  MergeStateStatus,
  PrGithubState,
  PrStackSummaryRead,
} from "@purr/api-types";
import type {
  PullRequest,
  PullRequestStatus,
  GhRollupItem,
  GhReviewRequest,
  GhLatestReview,
  PullRequestCommit,
  GhUser,
  GhMergeCommit,
  PullRequestListItem,
} from "./github.ts";

/** Raw review entry as preserved by gh's internal struct before purr normalization. */
export interface GhRawReview {
  id: string;
  author: { login: string };
  authorAssociation: string;
  submittedAt: string | null;
  body: string;
  state: string;
  commit: { oid: string };
  reactionGroups: Array<{ content: string; users: { totalCount: number } }>;
  includesCreatedEdit: boolean;
}

export type GhPullRequestJson = Omit<PullRequest, "statusCheckRollup" | "reviewDecision"> & {
  reviewDecision: string;
  statusCheckRollup: GhRollupItem[] | null;
  reviews?: GhRawReview[];
};

export type GhPullRequestStatusJson = Omit<
  PullRequestStatus,
  "statusCheckRollup" | "reviewDecision" | "mergeStateStatus" | "mergeable"
> & {
  reviewDecision: string;
  mergeStateStatus: MergeStateStatus | null;
  mergeable: MergeableState | null;
  statusCheckRollup: GhRollupItem[] | null;
  reviews?: GhRawReview[];
};

/** Raw GraphQL PullRequest node representation. */
export interface RawPullRequest {
  id: string;
  number: number;
  title?: string;
  body?: string;
  url?: string;
  author?: {
    login: string;
    /** GitHub's own profile URL for the actor (`Actor.url`); selected by `PR_QUERY` only. */
    url?: string | null;
    id?: string;
    name?: string | null;
  } | null;
  baseRefName?: string;
  baseRefOid?: string;
  baseRef?: { target?: { oid?: string } | null } | null;
  headRefName?: string;
  headRefOid?: string;
  isDraft?: boolean;
  viewerCanUpdate?: boolean;
  state?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commits?: {
    totalCount?: number;
    nodes?: Array<{
      commit: {
        oid: string;
      };
    }>;
    pageInfo?: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
  };
  reviewDecision?: string | null;
  statusCheckRollup?: {
    nodes?: Array<{
      commit: {
        statusCheckRollup?: {
          contexts?: {
            nodes?: Array<
              | {
                  __typename: "CheckRun";
                  name: string;
                  checkSuite?: {
                    workflowRun?: {
                      workflow?: {
                        name?: string | null;
                      } | null;
                    } | null;
                  } | null;
                  status: string;
                  conclusion?: string | null;
                  startedAt?: string | null;
                  completedAt?: string | null;
                  detailsUrl?: string | null;
                }
              | {
                  __typename: "StatusContext";
                  context: string;
                  state: string;
                  targetUrl?: string | null;
                  createdAt?: string | null;
                  description?: string | null;
                }
            >;
            pageInfo?: {
              hasNextPage: boolean;
              endCursor: string | null;
            };
          };
        } | null;
      };
    }>;
  };
  reviewRequests?: {
    nodes?: Array<{
      requestedReviewer?:
        | {
            __typename: "User";
            login: string;
            name?: string | null;
          }
        | {
            __typename: "Team";
            name: string;
            slug: string;
            organization?: { login: string } | null;
          }
        | {
            __typename: "Bot";
            login: string;
          };
    }>;
  };
  latestReviews?: {
    nodes?: Array<{
      id?: string;
      author?: { __typename?: string; login: string } | null;
      authorAssociation?: string;
      submittedAt?: string | null;
      body?: string;
      state?: string;
      commit?: { oid: string } | null;
      reactionGroups?: Array<{ content: string; users: { totalCount: number } }>;
    }>;
  };
  reviews?: {
    nodes?: Array<{
      id: string;
      author?: { login: string } | null;
      authorAssociation?: string;
      submittedAt?: string | null;
      body?: string;
      state?: string;
      commit?: { oid: string } | null;
      reactionGroups?: Array<{ content: string; users: { totalCount: number } }>;
    }>;
    pageInfo?: {
      hasNextPage: boolean;
      endCursor: string | null;
    };
    totalCount?: number;
  };
  assignees?: {
    nodes?: Array<{
      id: string;
      login: string;
      name?: string | null;
      databaseId?: number | null;
    }>;
    totalCount?: number;
  };
  updatedAt?: string;
  mergedAt?: string | null;
  mergedBy?: {
    login: string;
    id?: string;
    name?: string | null;
  } | null;
  mergeCommit?: {
    oid: string;
  } | null;
  closedAt?: string | null;
  mergeStateStatus?: string | null;
  mergeable?: string | null;
  stackEntry?: { position?: number } | null;
  stack?: {
    number?: number;
    size?: number;
    baseRefName?: string;
    entries?: {
      nodes?: ({
        position?: number;
        pullRequest?: {
          number?: number;
          title?: string;
          state?: string;
          isDraft?: boolean;
          headRefName?: string;
          mergeStateStatus?: string | null;
        } | null;
      } | null)[];
    } | null;
  } | null;
}

export interface RawPullRequestData {
  repository: {
    isPrivate?: boolean;
    pullRequest: RawPullRequest;
  };
}

/**
 * GraphQL query selecting all fields needed to reproduce `gh pr view --json <PR_FIELDS>`.
 * Verified from cli/cli v2.102.0 api/query_builder.go.
 */
export const PR_QUERY = `
query PurrPullRequest($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    isPrivate
    pullRequest(number: $number) {
      id
      number
      title
      body
      url
      author {
        login
        url
        ... on User {
          id
          name
        }
      }
      baseRefName
      baseRefOid
      baseRef { target { oid } }
      headRefName
      headRefOid
      isDraft
      viewerCanUpdate
      state
      additions
      deletions
      changedFiles
      commits(first: 100) {
        totalCount
        nodes {
          commit {
            oid
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
      reviewDecision
      statusCheckRollup: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                    description
                  }
                  ... on CheckRun {
                    name
                    checkSuite {
                      workflowRun {
                        workflow {
                          name
                        }
                      }
                    }
                    status
                    conclusion
                    startedAt
                    completedAt
                    detailsUrl
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
          }
        }
      }
      reviewRequests(first: 100) {
        nodes {
          requestedReviewer {
            __typename
            ... on User {
              login
              name
            }
            ... on Bot {
              login
            }
            ... on Team {
              organization {
                login
              }
              name
              slug
            }
          }
        }
      }
      latestReviews(first: 100) {
        nodes {
          id
          author {
            __typename
            login
          }
          authorAssociation
          submittedAt
          body
          state
        }
      }
      reviews(first: 100) {
        nodes {
          id
          author {
            login
          }
          authorAssociation
          submittedAt
          body
          state
          commit {
            oid
          }
          reactionGroups {
            content
            users {
              totalCount
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
        totalCount
      }
      assignees(first: 100) {
        nodes {
          id
          login
          name
          databaseId
        }
        totalCount
      }
      updatedAt
      mergedAt
      mergedBy {
        login
        ... on User {
          id
          name
        }
      }
      mergeCommit {
        oid
      }
      closedAt
    }
  }
}
`.trim();

/**
 * GraphQL query selecting all fields needed to reproduce `gh pr view --json <PR_STATUS_FIELDS>`.
 * In addition to status fields, includes `id` and `number` for follow-up review/statusCheck pagination
 * (matching cli/cli v2.102.0 pkg/cmd/pr/shared/finder.go:283).
 */
export const PR_STATUS_QUERY = `
query PurrPullRequestStatus($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      number
      headRefOid
      updatedAt
      statusCheckRollup: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                    description
                  }
                  ... on CheckRun {
                    name
                    checkSuite {
                      workflowRun {
                        workflow {
                          name
                        }
                      }
                    }
                    status
                    conclusion
                    startedAt
                    completedAt
                    detailsUrl
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
          }
        }
      }
      reviewRequests(first: 100) {
        nodes {
          requestedReviewer {
            __typename
            ... on User {
              login
              name
            }
            ... on Bot {
              login
            }
            ... on Team {
              organization {
                login
              }
              name
              slug
            }
          }
        }
      }
      latestReviews(first: 100) {
        nodes {
          id
          author {
            __typename
            login
          }
          authorAssociation
          submittedAt
          body
          state
        }
      }
      reviews(first: 100) {
        nodes {
          id
          author {
            login
          }
          authorAssociation
          submittedAt
          body
          state
          commit {
            oid
          }
          reactionGroups {
            content
            users {
              totalCount
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
        totalCount
      }
      state
      isDraft
      title
      assignees(first: 100) {
        nodes {
          id
          login
          name
          databaseId
        }
        totalCount
      }
      reviewDecision
      baseRefName
      mergedAt
      mergedBy {
        login
        ... on User {
          id
          name
        }
      }
      mergeCommit {
        oid
      }
      closedAt
      mergeStateStatus
      mergeable
      stackEntry {
        position
      }
      stack {
        number
        size
        baseRefName
        entries(first: 50) {
          nodes {
            position
            pullRequest {
              number
              title
              state
              isDraft
              headRefName
              mergeStateStatus
            }
          }
        }
      }
    }
  }
}
`.trim();

/**
 * Follow-up query for paginating reviews beyond the initial 100.
 * Matches cli/cli v2.102.0 pkg/cmd/pr/shared/finder.go:427-434.
 */
export const PR_REVIEWS_FOLLOW_UP_QUERY = `
query PurrPullRequestReviews($id: ID!, $endCursor: String!) {
  node(id: $id) {
    ... on PullRequest {
      reviews(first: 100, after: $endCursor) {
        nodes {
          id
          author {
            login
          }
          authorAssociation
          submittedAt
          body
          state
          commit {
            oid
          }
          reactionGroups {
            content
            users {
              totalCount
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
        totalCount
      }
    }
  }
}
`.trim();

/**
 * Follow-up query for paginating commits beyond the initial 100, oldest
 * first like the first page. GitHub's PR `commits` connection ends at 250
 * however far it is paged.
 */
export const PR_COMMITS_FOLLOW_UP_QUERY = `
query PurrPullRequestCommits($id: ID!, $endCursor: String!) {
  node(id: $id) {
    ... on PullRequest {
      commits(first: 100, after: $endCursor) {
        nodes {
          commit {
            oid
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}
`.trim();

/**
 * Follow-up query for paginating statusCheckRollup contexts beyond the initial 100.
 * Matches cli/cli v2.102.0 pkg/cmd/pr/shared/finder.go:497-505.
 */
export const PR_STATUS_CHECKS_FOLLOW_UP_QUERY = `
query PurrPullRequestStatusChecks($id: ID!, $endCursor: String!) {
  node(id: $id) {
    ... on PullRequest {
      statusCheckRollup: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100, after: $endCursor) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                    createdAt
                    description
                  }
                  ... on CheckRun {
                    name
                    checkSuite {
                      workflowRun {
                        workflow {
                          name
                        }
                      }
                    }
                    status
                    conclusion
                    startedAt
                    completedAt
                    detailsUrl
                  }
                }
                pageInfo {
                  hasNextPage
                  endCursor
                }
              }
            }
          }
        }
      }
    }
  }
}
`.trim();

export interface FollowUpQueryDescriptor {
  query: string;
  variables: { id: string; endCursor: string };
}

/** Builds the reviews pagination query descriptor. */
export const reviewsFollowUpQuery = (id: string, endCursor: string): FollowUpQueryDescriptor => ({
  query: PR_REVIEWS_FOLLOW_UP_QUERY,
  variables: { id, endCursor },
});

/** Builds the commits pagination query descriptor. */
export const commitsFollowUpQuery = (id: string, endCursor: string): FollowUpQueryDescriptor => ({
  query: PR_COMMITS_FOLLOW_UP_QUERY,
  variables: { id, endCursor },
});

/** Builds the statusCheckRollup contexts pagination query descriptor. */
export const statusCheckRollupFollowUpQuery = (
  id: string,
  endCursor: string,
): FollowUpQueryDescriptor => ({
  query: PR_STATUS_CHECKS_FOLLOW_UP_QUERY,
  variables: { id, endCursor },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Unwraps a GraphQL response envelope { data: { repository: { pullRequest: ... } } }.
 * Strictly requires the standard GraphQL envelope.
 */
export const unwrapPr = (raw: unknown): RawPullRequest => {
  if (isRecord(raw) && isRecord(raw.data) && isRecord(raw.data.repository)) {
    const pr = raw.data.repository.pullRequest;
    if (isRecord(pr)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- unwrapped PR node validated by isRecord structure checks
      return pr as unknown as RawPullRequest;
    }
  }
  throw new Error("Invalid GraphQL response: expected data.repository.pullRequest");
};

/**
 * Maps author / mergedBy actor to GhUser shape.
 * cli/cli api/queries_issue.go:276-291:
 * - User actor with id: { id, is_bot: false, login, name }
 * - Bot actor without id: { is_bot: true, login: "app/" + login }, plus GitHub's `url` when
 *   the query selected it (purr's addition: `PR_QUERY` only)
 * - Deleted / null actor: null
 */
const mapGhAuthor = (
  author:
    | { id?: string | null; login?: string | null; name?: string | null; url?: string | null }
    | null
    | undefined,
): GhUser | null => {
  if (!author || typeof author.login !== "string") return null;
  if (author.id) {
    return {
      id: author.id,
      is_bot: false,
      login: author.login,
      name: author.name ?? "",
    };
  }
  const login = author.login.startsWith("app/") ? author.login : `app/${author.login}`;
  // A bot's profile as GitHub gives it (`Bot.url`): its app slug can differ from its login
  // on Enterprise, so it is never rebuilt from the login.
  return {
    is_bot: true,
    login,
    ...(typeof author.url === "string" && author.url !== "" ? { url: author.url } : {}),
  };
};

/**
 * Maps commits connection to PullRequestCommit[].
 */
const mapGhCommits = (commitsNode: RawPullRequest["commits"] | undefined): PullRequestCommit[] => {
  if (!commitsNode?.nodes) return [];
  return commitsNode.nodes.map((n) => ({
    oid: n.commit.oid,
  }));
};

const GO_ZERO_TIME = "0001-01-01T00:00:00Z";

/**
 * Flattens commits(last: 1).commit.statusCheckRollup.contexts.nodes into GhRollupItem[].
 * cli/cli api/export_pr.go:76-107:
 * - When statusCheckRollup has no nodes: returns null
 * - CheckRun: name, workflowName, status, conclusion, startedAt, completedAt, detailsUrl
 * - StatusContext: context, state, targetUrl, startedAt (from createdAt)
 * Null timestamps serialize as Go's zero time "0001-01-01T00:00:00Z" (value structs in Go).
 */
const mapGhStatusCheckRollup = (
  rollup: RawPullRequest["statusCheckRollup"] | undefined,
): GhRollupItem[] | null => {
  if (!rollup?.nodes || rollup.nodes.length === 0) return null;
  const firstCommit = rollup.nodes[0]?.commit;
  if (!firstCommit?.statusCheckRollup) return [];
  const contextNodes = firstCommit.statusCheckRollup.contexts?.nodes ?? [];
  return contextNodes.map((c) => {
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    if (c.__typename === "CheckRun") {
      const suite = c.checkSuite;
      return {
        __typename: "CheckRun",
        name: c.name ?? "",
        workflowName: suite?.workflowRun?.workflow?.name ?? "",
        status: c.status ?? "",
        conclusion: c.conclusion ?? "",
        startedAt: c.startedAt ?? GO_ZERO_TIME,
        completedAt: c.completedAt ?? GO_ZERO_TIME,
        detailsUrl: c.detailsUrl ?? "",
      };
    } else {
      return {
        __typename: "StatusContext",
        context: c.context ?? "",
        state: c.state ?? "",
        targetUrl: c.targetUrl ?? "",
        startedAt: c.createdAt ?? GO_ZERO_TIME,
      };
    }
  });
};

/**
 * Maps reviewRequests connection into GhReviewRequest[].
 * cli/cli api/export_pr.go:200-218 and api/queries_pr_review.go:142-147:
 * - User -> { __typename: "User", login }
 * - Team -> { __typename: "Team", name, slug: org/slug }
 * - Bot -> omitted
 */
const mapGhReviewRequests = (
  requests: RawPullRequest["reviewRequests"] | undefined,
): GhReviewRequest[] => {
  if (!requests?.nodes) return [];
  const result: GhReviewRequest[] = [];
  for (const node of requests.nodes) {
    const r = node.requestedReviewer;
    if (!r) continue;
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    if (r.__typename === "User") {
      result.push({
        __typename: "User",
        login: r.login ?? "",
      });
      // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    } else if (r.__typename === "Team") {
      const org = r.organization?.login;
      const slug = r.slug ?? "";
      const teamSlug = org ? `${org}/${slug}` : slug;
      result.push({
        __typename: "Team",
        name: r.name ?? "",
        slug: teamSlug,
      });
    }
  }
  return result;
};

/**
 * Filters reaction groups where totalCount > 0, matching cli/cli api/reaction_groups.go:17-25.
 */
const mapGhReactionGroups = (
  groups: Array<{ content?: string; users?: { totalCount?: number } }> | undefined,
): Array<{ content: string; users: { totalCount: number } }> => {
  if (!Array.isArray(groups)) return [];
  return groups
    .filter((g) => (g.users?.totalCount ?? 0) > 0)
    .map((g) => ({
      content: g.content ?? "",
      users: { totalCount: g.users?.totalCount ?? 0 },
    }));
};

/**
 * Maps latestReviews connection into GhLatestReview[].
 * cli/cli api/export_pr.go:195, api/query_builder.go:136-146, api/queries_pr_review.go:37-48:
 * - Empty commit: { oid: "" }
 * - Empty id: ""
 * - Null author decodes into zero CommentAuthor { Login: "" }
 */
const mapGhLatestReviews = (
  reviewsNode: RawPullRequest["latestReviews"] | undefined,
): GhLatestReview[] => {
  if (!reviewsNode?.nodes) return [];
  return reviewsNode.nodes.map((node) => ({
    id: node.id ?? "",
    author: {
      login: node.author?.login ?? "",
      // GraphQL's own actor type, never guessed from the login: a reviewer
      // that is a GitHub App (Copilot's reviewer) shows its own avatar.
      // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field
      ...(node.author?.__typename === "Bot" ? { is_bot: true } : {}),
    },
    authorAssociation: node.authorAssociation ?? "",
    submittedAt: node.submittedAt ?? null,
    body: node.body ?? "",
    state: node.state ?? "",
    commit: { oid: node.commit?.oid ?? "" },
    reactionGroups: mapGhReactionGroups(node.reactionGroups),
    includesCreatedEdit: false,
  }));
};

/**
 * Maps reviews connection into GhRawReview[].
 * cli/cli api/export_pr.go:193, api/query_builder.go:121-134.
 * Value structs in Go: null author -> { login: "" }, null commit -> { oid: "" }.
 */
const mapGhReviews = (reviewsNode: RawPullRequest["reviews"] | undefined): GhRawReview[] => {
  if (!reviewsNode?.nodes) return [];
  return reviewsNode.nodes.map((node) => ({
    id: node.id ?? "",
    author: { login: node.author?.login ?? "" },
    authorAssociation: node.authorAssociation ?? "",
    submittedAt: node.submittedAt ?? null,
    body: node.body ?? "",
    state: node.state ?? "",
    commit: { oid: node.commit?.oid ?? "" },
    reactionGroups: mapGhReactionGroups(node.reactionGroups),
    includesCreatedEdit: false,
  }));
};

/**
 * Maps assignees connection into GhUser[].
 * cli/cli api/export_pr.go:182, api/queries_repo.go:129.
 */
const mapGhAssignees = (assigneesNode: RawPullRequest["assignees"] | undefined): GhUser[] => {
  if (!assigneesNode?.nodes) return [];
  return assigneesNode.nodes.map((node) => ({
    id: node.id ?? "",
    login: node.login ?? "",
    name: node.name ?? "",
    databaseId: node.databaseId ?? 0,
  }));
};

/**
 * Maps mergeCommit to GhMergeCommit or null.
 * cli/cli api/query_builder.go:299.
 */
const mapGhMergeCommit = (
  commit: RawPullRequest["mergeCommit"] | undefined,
): GhMergeCommit | null => {
  if (!commit || typeof commit.oid !== "string") return null;
  return { oid: commit.oid };
};

/**
 * Drains all extra follow-up pages (reviews and statusCheckRollup contexts)
 * for a PR node, updating the node in place.
 * Matches cli/cli pkg/cmd/pr/shared/finder.go:420-523.
 */
export const drainFollowUpPages = async (
  runQuery: (query: string, variables: Record<string, unknown>) => Promise<{ data?: unknown }>,
  pr: RawPullRequest,
): Promise<void> => {
  const prId = pr.id;
  if (!prId) return;

  const reviews = pr.reviews;
  if (reviews?.pageInfo?.hasNextPage) {
    while (reviews.pageInfo.hasNextPage && reviews.pageInfo.endCursor) {
      const followUp = reviewsFollowUpQuery(prId, reviews.pageInfo.endCursor);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL follow-up query response envelope
      const res = (await runQuery(followUp.query, followUp.variables)) as {
        data?: { node?: { reviews?: RawPullRequest["reviews"] } };
      };
      const nextReviews = res.data?.node?.reviews;
      if (!nextReviews?.nodes || !nextReviews.pageInfo) break;
      reviews.nodes = [...(reviews.nodes ?? []), ...nextReviews.nodes];
      reviews.pageInfo = nextReviews.pageInfo;
    }
    reviews.pageInfo.hasNextPage = false;
  }

  const rollupContexts = pr.statusCheckRollup?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  if (rollupContexts?.pageInfo?.hasNextPage) {
    while (rollupContexts.pageInfo.hasNextPage && rollupContexts.pageInfo.endCursor) {
      const followUp = statusCheckRollupFollowUpQuery(prId, rollupContexts.pageInfo.endCursor);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL follow-up query response envelope
      const res = (await runQuery(followUp.query, followUp.variables)) as {
        data?: {
          node?: {
            statusCheckRollup?: {
              nodes?: Array<{
                commit?: {
                  statusCheckRollup?: {
                    contexts?: typeof rollupContexts;
                  };
                };
              }>;
            };
          };
        };
      };
      const nextContexts =
        res.data?.node?.statusCheckRollup?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
      if (!nextContexts?.nodes || !nextContexts.pageInfo) break;
      rollupContexts.nodes = [...(rollupContexts.nodes ?? []), ...nextContexts.nodes];
      rollupContexts.pageInfo = nextContexts.pageInfo;
    }
    rollupContexts.pageInfo.hasNextPage = false;
  }
};

/**
 * Reproduces `gh pr view <number> --json <PR_FIELDS>` output from unwrapped GraphQL PullRequest node.
 */
export const mapGhPullRequestFromNode = (pr: RawPullRequest): GhPullRequestJson => {
  return {
    id: pr.id ?? "",
    number: pr.number ?? 0,
    title: pr.title ?? "",
    body: pr.body ?? "",
    url: pr.url ?? "",
    author: mapGhAuthor(pr.author),
    baseRefName: pr.baseRefName ?? "",
    // A branch the pull request was merged into holds its commits, so its tip now is no base to
    // diff from. `baseRefOid` stays at the last tip GitHub recorded while it was open.
    baseTip: (pr.state === "MERGED" ? pr.baseRefOid : pr.baseRef?.target?.oid) ?? null,
    headRefName: pr.headRefName ?? "",
    headRefOid: pr.headRefOid ?? "",
    isDraft: Boolean(pr.isDraft),
    ...(typeof pr.viewerCanUpdate === "boolean" ? { viewerCanUpdate: pr.viewerCanUpdate } : {}),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL state string matches PrGithubState enum
    state: (pr.state ?? "OPEN") as PrGithubState,
    additions: pr.additions ?? 0,
    deletions: pr.deletions ?? 0,
    changedFiles: pr.changedFiles ?? 0,
    commits: mapGhCommits(pr.commits),
    ...(typeof pr.commits?.totalCount === "number" ? { totalCommits: pr.commits.totalCount } : {}),
    ...(pr.commits?.pageInfo?.hasNextPage && pr.commits.pageInfo.endCursor
      ? { commitsEndCursor: pr.commits.pageInfo.endCursor }
      : {}),
    reviewDecision: pr.reviewDecision ?? "",
    statusCheckRollup: mapGhStatusCheckRollup(pr.statusCheckRollup),
    reviewRequests: mapGhReviewRequests(pr.reviewRequests),
    latestReviews: mapGhLatestReviews(pr.latestReviews),
    reviews: mapGhReviews(pr.reviews),
    assignees: mapGhAssignees(pr.assignees),
    updatedAt: pr.updatedAt ?? "",
    mergedAt: pr.mergedAt ?? null,
    mergedBy: mapGhAuthor(pr.mergedBy),
    mergeCommit: mapGhMergeCommit(pr.mergeCommit),
    closedAt: pr.closedAt ?? null,
  };
};

/**
 * Reproduces `gh pr view <number> --json <PR_FIELDS>` output from raw GraphQL response.
 */
export const mapGhPullRequest = (raw: unknown): GhPullRequestJson =>
  mapGhPullRequestFromNode(unwrapPr(raw));

/**
 * The stack HEADER — `number`/`size`/`baseRefName`/`position` — parsed out of
 * one node's `stack`/`stackEntry` pair, with the three-state rule:
 * `undefined` when EITHER key is absent from the node,
 * `null` when either key is present and null,
 * the header fields otherwise.
 */
export const stackHeaderFromNode = (node: unknown): PrStackSummaryRead | null | undefined => {
  if (!isRecord(node) || !("stack" in node) || !("stackEntry" in node)) return undefined;
  const { stack, stackEntry } = node;
  if (stack === null || stackEntry === null) return null;
  if (!isRecord(stack) || !isRecord(stackEntry)) return undefined;
  const { number, size, baseRefName } = stack as {
    number?: unknown;
    size?: unknown;
    baseRefName?: unknown;
  };
  const { position } = stackEntry as { position?: unknown };
  if (
    typeof number !== "number" ||
    typeof size !== "number" ||
    typeof baseRefName !== "string" ||
    typeof position !== "number"
  ) {
    return undefined;
  }
  return { number, size, baseRefName, position };
};

/**
 * Reproduces `gh pr view <number> --json <PR_STATUS_FIELDS>` output from unwrapped GraphQL PullRequest node.
 */
export const mapGhPullRequestStatusFromNode = (pr: RawPullRequest): GhPullRequestStatusJson => {
  return {
    headRefOid: pr.headRefOid ?? "",
    updatedAt: pr.updatedAt ?? "",
    statusCheckRollup: mapGhStatusCheckRollup(pr.statusCheckRollup),
    reviewRequests: mapGhReviewRequests(pr.reviewRequests),
    latestReviews: mapGhLatestReviews(pr.latestReviews),
    reviews: mapGhReviews(pr.reviews),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL state string matches PrGithubState enum
    state: (pr.state ?? "OPEN") as PrGithubState,
    isDraft: Boolean(pr.isDraft),
    title: pr.title ?? "",
    assignees: mapGhAssignees(pr.assignees),
    reviewDecision: pr.reviewDecision ?? "",
    baseRefName: pr.baseRefName ?? "",
    mergedAt: pr.mergedAt ?? null,
    mergedBy: mapGhAuthor(pr.mergedBy),
    mergeCommit: mapGhMergeCommit(pr.mergeCommit),
    closedAt: pr.closedAt ?? null,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL mergeStateStatus matches MergeStateStatus or null
    mergeStateStatus: (pr.mergeStateStatus || null) as MergeStateStatus | null,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL mergeable matches MergeableState or null
    mergeable: (pr.mergeable || null) as MergeableState | null,
  };
};

/**
 * Reproduces `gh pr view <number> --json <PR_STATUS_FIELDS>` output from raw GraphQL response.
 */
export const mapGhPullRequestStatus = (raw: unknown): GhPullRequestStatusJson =>
  mapGhPullRequestStatusFromNode(unwrapPr(raw));

/**
 * GraphQL query to canonicalize repository nameWithOwner.
 * Reproduces gh's canonicalization (spec §5.3).
 */
export const CANONICAL_REPO_QUERY = `
query PurrCanonicalRepository($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
  }
}
`;

/**
 * GraphQL query reproducing `gh pr list --limit <N> --json <PR_LIST_FIELDS>`.
 * Verified from cli/cli v2.102.0 pkg/cmd/pr/shared/lister.go:50-85.
 */
export const PR_LIST_QUERY = `
query PurrPullRequestList($owner: String!, $repo: String!, $limit: Int!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: [OPEN], first: $limit, after: $endCursor, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number
        title
        author {
          login
          ... on User {
            id
            name
          }
        }
        updatedAt
        isDraft
        headRefName
        additions
        deletions
        changedFiles
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;

export interface RawPullRequestListItemNode {
  number: number;
  title?: string | null;
  author?: {
    login: string;
    id?: string | null;
    name?: string | null;
  } | null;
  updatedAt?: string | null;
  isDraft?: boolean | null;
  headRefName?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changedFiles?: number | null;
}

export interface RawPullRequestListData {
  repository?: {
    pullRequests?: {
      nodes?: (RawPullRequestListItemNode | null)[] | null;
      pageInfo?: {
        hasNextPage?: boolean | null;
        endCursor?: string | null;
      } | null;
    } | null;
  } | null;
}

export const mapGhPullRequestListItem = (
  node: RawPullRequestListItemNode,
): PullRequestListItem => ({
  number: node.number,
  title: node.title ?? "",
  author: mapGhAuthor(node.author),
  updatedAt: node.updatedAt ?? "",
  isDraft: Boolean(node.isDraft),
  headRefName: node.headRefName ?? "",
  additions: node.additions ?? 0,
  deletions: node.deletions ?? 0,
  changedFiles: node.changedFiles ?? 0,
});

/**
 * Who is involved in a PR, for routing (spec §8.1): one small read by one identity. The
 * repository's `visibility` and `viewerPermission` ride along, so a found PR needs no separate
 * permission read, `PRIVATE` repos can participate in reach inference, and a missing PR in a
 * visible repo (a null `pullRequest`) is told apart from a repo this identity cannot see (a null
 * `repository`). Team review requests select `organization { login }` and `slug` at zero extra
 * point cost. `comments(last: 30)` keeps the answer small under `ROUTING_READ_TIMEOUT_MS`;
 * mentions in older comments are the lowest rank.
 */
export const PR_ROUTING_QUERY = `
query PurrPullRequestRouting($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    visibility
    viewerPermission
    pullRequest(number: $number) {
      author { login }
      body
      reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { organization { login } slug } } } }
      assignees(first: 100) { nodes { login } }
      latestReviews(first: 100) { nodes { author { login } } }
      participants(first: 100) { nodes { login } }
      comments(last: 30) { nodes { body } }
    }
  }
}
`;

/** The viewer's permission on a repository: routing's write-access tie-break (spec §8.1 step 6). */
export const REPO_PERMISSION_QUERY = `
query PurrRepoPermission($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    viewerPermission
  }
}
`;
