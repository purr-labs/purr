// Helper to wrap test PR payloads into the raw GraphQL shape returned by GitHub.
// Follows the schema of PR_QUERY / PR_STATUS_QUERY (data.repository.pullRequest).

import type { GhRawReview } from "../../src/prQueries.ts";
import type {
  PullRequestCommit,
  PullRequestFile,
  GhReviewRequest,
  GhLatestReview,
  GhUser,
} from "../../src/github.ts";

export interface RawPrInput {
  id?: string;
  number?: number;
  title?: string;
  body?: string;
  url?: string;
  author?: { login: string; id?: string; name?: string; is_bot?: boolean } | null;
  baseRefName?: string;
  baseTip?: string | null;
  headRefName?: string;
  headRefOid?: string;
  isDraft?: boolean;
  state?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commits?: PullRequestCommit[];
  files?: PullRequestFile[];
  reviewDecision?: string | null;
  statusCheckRollup?: Array<Record<string, unknown>> | null;
  reviewRequests?: GhReviewRequest[];
  latestReviews?: GhLatestReview[];
  reviews?: GhRawReview[];
  assignees?: GhUser[];
  updatedAt?: string;
  mergedAt?: string | null;
  mergedBy?: { login: string; id?: string; name?: string; is_bot?: boolean } | null;
  mergeCommit?: { oid: string } | null;
  closedAt?: string | null;
  mergeStateStatus?: string | null;
  mergeable?: string | null;
  [key: string]: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export const rawPr = (
  inputOrJson: RawPrInput | string,
  omitField?: string,
): { data: { repository: { pullRequest: Record<string, unknown> } } } => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON string or caller fixture record
  const input = (typeof inputOrJson === "string" ? JSON.parse(inputOrJson) : inputOrJson) as Record<
    string,
    unknown
  >;

  if (
    isRecord(input) &&
    isRecord(input.data) &&
    isRecord(input.data.repository) &&
    isRecord(input.data.repository.pullRequest)
  ) {
    if (omitField) {
      delete input.data.repository.pullRequest[omitField];
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated nested pullRequest structure
    return input as { data: { repository: { pullRequest: Record<string, unknown> } } };
  }

  const pr: Record<string, unknown> = {};

  pr.id = input.id ?? "PR_smoke1";
  pr.number = input.number ?? 1;
  if ("title" in input) pr.title = input.title;
  if ("body" in input) pr.body = input.body;
  if ("url" in input) pr.url = input.url;

  if ("author" in input) {
    if (input.author === null) {
      pr.author = null;
    } else if (typeof input.author === "object") {
      const a = input.author as { login?: string; id?: string; name?: string; is_bot?: boolean };
      const login = (a.login ?? "").replace(/^app\//, "");
      const isBot =
        a.is_bot === true || (typeof a.login === "string" && a.login.startsWith("app/"));
      if (isBot) {
        pr.author = { login };
      } else {
        pr.author = {
          login,
          id: a.id ?? `U_${login || "author"}`,
          name: a.name ?? login,
        };
      }
    }
  }

  if ("baseRefName" in input) pr.baseRefName = input.baseRefName;
  if ("baseTip" in input) pr.baseRef = input.baseTip ? { target: { oid: input.baseTip } } : null;
  if ("headRefName" in input) pr.headRefName = input.headRefName;
  if ("headRefOid" in input) pr.headRefOid = input.headRefOid;
  if ("isDraft" in input) pr.isDraft = input.isDraft;
  if ("state" in input) pr.state = input.state;
  if ("additions" in input) pr.additions = input.additions;
  if ("deletions" in input) pr.deletions = input.deletions;
  if ("changedFiles" in input) pr.changedFiles = input.changedFiles;

  if ("commits" in input) {
    if (Array.isArray(input.commits)) {
      pr.commits = {
        nodes: input.commits.map((c) => ({
          commit: {
            oid: c.oid ?? "",
            messageHeadline: c.messageHeadline ?? "",
            messageBody: c.messageBody ?? "",
            authoredDate: c.authoredDate ?? "2026-09-01T00:00:00Z",
            committedDate: c.committedDate ?? "2026-09-01T00:00:00Z",
            authors: {
              nodes: (c.authors ?? []).map(
                (auth: { name?: string; email?: string; login?: string; id?: string }) => ({
                  name: auth.name ?? (auth.login || ""),
                  email: auth.email ?? "user@example.com",
                  user: auth.login ? { id: auth.id ?? `U_${auth.login}`, login: auth.login } : null,
                }),
              ),
            },
          },
        })),
      };
    } else {
      pr.commits = input.commits;
    }
  }

  if ("files" in input) {
    if (Array.isArray(input.files)) {
      pr.files = {
        nodes: input.files.map((f) => ({
          path: f.path ?? "",
          additions: f.additions ?? 0,
          deletions: f.deletions ?? 0,
          changeType: f.changeType ?? "MODIFIED",
        })),
      };
    } else {
      pr.files = input.files;
    }
  }

  if ("reviewDecision" in input) {
    pr.reviewDecision = input.reviewDecision === "" ? null : input.reviewDecision;
  }

  if ("statusCheckRollup" in input) {
    if (Array.isArray(input.statusCheckRollup)) {
      pr.statusCheckRollup = {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: input.statusCheckRollup.map((ctx) => {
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
                    } else {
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
                    }
                  }),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        ],
      };
    } else {
      pr.statusCheckRollup = input.statusCheckRollup;
    }
  }

  if ("reviewRequests" in input) {
    if (Array.isArray(input.reviewRequests)) {
      pr.reviewRequests = {
        nodes: input.reviewRequests.map((r) => {
          // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
          if (r.__typename === "Team" || r.slug || (r.name && !r.login)) {
            const slugParts = (r.slug ?? "").split("/");
            const org = slugParts.length > 1 ? slugParts[0] : "octo";
            const teamSlug = slugParts.length > 1 ? slugParts[1] : (r.slug ?? r.name ?? "");
            return {
              requestedReviewer: {
                __typename: "Team",
                name: r.name ?? teamSlug,
                slug: teamSlug,
                organization: { login: org },
              },
            };
          }
          return {
            requestedReviewer: {
              __typename: "User",
              login: r.login ?? "",
              name: r.name ?? "",
            },
          };
        }),
      };
    } else {
      pr.reviewRequests = input.reviewRequests;
    }
  }

  if ("latestReviews" in input) {
    if (Array.isArray(input.latestReviews)) {
      pr.latestReviews = {
        nodes: input.latestReviews.map((r) => ({
          id: r.id ?? "",
          author: r.author?.login ? { login: r.author.login } : null,
          authorAssociation: r.authorAssociation ?? "COLLABORATOR",
          submittedAt: r.submittedAt ?? "2026-09-01T00:00:00Z",
          body: r.body ?? "",
          state: r.state ?? "APPROVED",
          commit: r.commit?.oid ? { oid: r.commit.oid } : null,
        })),
      };
    } else {
      pr.latestReviews = input.latestReviews;
    }
  }

  if ("reviews" in input) {
    if (Array.isArray(input.reviews)) {
      pr.reviews = {
        nodes: input.reviews.map((r) => ({
          id: r.id ?? "PRR_1",
          author: r.author?.login ? { login: r.author.login } : null,
          authorAssociation: r.authorAssociation ?? "COLLABORATOR",
          submittedAt: r.submittedAt ?? "2026-09-01T00:00:00Z",
          body: r.body ?? "",
          state: r.state ?? "APPROVED",
          commit: r.commit?.oid ? { oid: r.commit.oid } : null,
          reactionGroups: r.reactionGroups ?? [],
        })),
        pageInfo: { hasNextPage: false, endCursor: null },
        totalCount: input.reviews.length,
      };
    } else {
      pr.reviews = input.reviews;
    }
  }

  if ("assignees" in input) {
    if (Array.isArray(input.assignees)) {
      pr.assignees = {
        nodes: input.assignees.map((a) => ({
          id: a.id ?? `U_${a.login}`,
          login: a.login,
          name: a.name ?? "",
          databaseId: a.databaseId ?? 1,
        })),
        totalCount: input.assignees.length,
      };
    } else {
      pr.assignees = input.assignees;
    }
  }

  if ("updatedAt" in input) pr.updatedAt = input.updatedAt;
  if ("mergedAt" in input) pr.mergedAt = input.mergedAt;

  if ("mergedBy" in input) {
    if (input.mergedBy === null) {
      pr.mergedBy = null;
    } else if (typeof input.mergedBy === "object") {
      const m = input.mergedBy as { login?: string; id?: string; name?: string; is_bot?: boolean };
      const login = (m.login ?? "").replace(/^app\//, "");
      const isBot =
        m.is_bot === true || (typeof m.login === "string" && m.login.startsWith("app/"));
      if (isBot) {
        pr.mergedBy = { login };
      } else {
        pr.mergedBy = {
          login,
          id: m.id ?? `U_${login || "merger"}`,
          name: m.name ?? login,
        };
      }
    }
  }

  if ("mergeCommit" in input) {
    const mc = input.mergeCommit;
    pr.mergeCommit = isRecord(mc) && typeof mc.oid === "string" ? { oid: mc.oid } : null;
  }
  if ("closedAt" in input) pr.closedAt = input.closedAt;
  if ("mergeStateStatus" in input) pr.mergeStateStatus = input.mergeStateStatus;
  if ("mergeable" in input) pr.mergeable = input.mergeable;

  if (omitField) {
    delete pr[omitField];
  }

  return {
    data: {
      repository: {
        pullRequest: pr,
      },
    },
  };
};

export const rawPrResponse = (inputOrJson: RawPrInput | string, omitField?: string): string =>
  JSON.stringify(rawPr(inputOrJson, omitField));
