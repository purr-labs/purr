// What the fake GitHub answers for the fixture repository's PRs, as commands for
// `installServerChild.ts`: the session build's reads, the review reads, routing and
// reach, comments, and a merge. Shared by the fixture recorder and the upgrade
// journey, so a recorded install and the journey see the same GitHub.

import type { Viewer } from "../../src/account/account.ts";
import type { ChildCommand } from "./installServerChild.ts";
import type { InstallRepo } from "./installServer.ts";
import { rawPrResponse } from "./rawPrFixture.ts";

export const OCTOCAT: Viewer = { id: "U_octocat", login: "octocat" };
export const HUBOT: Viewer = { id: "U_hubot", login: "hubot" };
export const MONALISA: Viewer = { id: "U_monalisa", login: "monalisa" };
/** The GitHub Enterprise host the F1 CLI instance runs on. */
export const GHE_HOST = "ghe.faux-org.example";

const UPDATED_AT = "2026-09-01T00:09:00Z";

export type PrNumber = 1 | 2 | 3 | 7;

interface PrShape {
  /** `owner/repo` on `host`. */
  repo: string;
  host: string;
  title: string;
  headRefName: string;
  file: string;
  additions: number;
  deletions: number;
  commits: (repo: InstallRepo) => string[];
}

const PRS: Record<PrNumber, PrShape> = {
  1: {
    repo: "octo/smoke",
    host: "github.com",
    title: "Widen the widget",
    headRefName: "widen-widget",
    file: "src/widget.ts",
    additions: 3,
    deletions: 2,
    commits: (repo) => repo.pr1,
  },
  2: {
    repo: "octo/smoke",
    host: "github.com",
    title: "Say more in the README",
    headRefName: "readme-words",
    file: "README.md",
    additions: 2,
    deletions: 0,
    commits: (repo) => [repo.pr2],
  },
  3: {
    repo: "octo/smoke",
    host: "github.com",
    title: "Add notes",
    headRefName: "add-notes",
    file: "NOTES.md",
    additions: 1,
    deletions: 0,
    commits: (repo) => [repo.pr3],
  },
  // The F1 CLI instance's PR on the Enterprise host: PR 1's commits in another repo.
  7: {
    repo: "faux-org/widgets",
    host: GHE_HOST,
    title: "Tune the widget",
    headRefName: "tune-widget",
    file: "src/widget.ts",
    additions: 3,
    deletions: 2,
    commits: (repo) => repo.pr1,
  },
};

const NUMBERS: readonly PrNumber[] = [1, 2, 3, 7];

/** The seeded pending review's body: only the recording's GitHub answers it. */
export const pendingBody = (login: string): string => `${login}'s pending summary on PR 1`;

export const prHead = (repo: InstallRepo, number: PrNumber): string =>
  PRS[number].commits(repo).at(-1)!;

/** The session build's full read of PR `number`. */
export const prRead = (repo: InstallRepo, number: PrNumber): string => {
  const pr = PRS[number];
  return rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    title: pr.title,
    body: "",
    url: `https://${pr.host}/${pr.repo}/pull/${number}`,
    author: { login: "author" },
    baseRefName: "main",
    headRefName: pr.headRefName,
    headRefOid: prHead(repo, number),
    isDraft: false,
    state: "OPEN",
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: 1,
    commits: pr.commits(repo).map((oid, i) => ({
      oid,
      messageHeadline: `commit ${i + 1}`,
      authoredDate: `2026-09-01T00:0${i}:00Z`,
      committedDate: `2026-09-01T00:0${i}:00Z`,
      authors: [{ login: "author" }],
    })),
    files: [{ path: pr.file, additions: pr.additions, deletions: pr.deletions }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: UPDATED_AT,
  });
};

/** PR `number`'s status read: open, mergeable, at its head. */
export const prStatus = (repo: InstallRepo, number: PrNumber): string =>
  rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    headRefOid: prHead(repo, number),
    updatedAt: UPDATED_AT,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    state: "OPEN",
    isDraft: false,
  });

const pullRequest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ data: { repository: { pullRequest: fields } } });

const emptyPage = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] };

const always = (match: string, payload: string, as?: string): ChildCommand => ({
  op: "respondAlways",
  match,
  payload,
  ...(as === undefined ? {} : { as }),
});

/** One answer per value of the request's GraphQL `variable` (builds with identities). */
const byVariable = (
  match: string,
  variable: string,
  byValue: Record<string, string>,
  as?: string,
): ChildCommand => ({
  op: "respondByVariable",
  match,
  variable,
  byValue,
  ...(as === undefined ? {} : { as }),
});

/**
 * Every read a reviewer of the PRs makes, answered for requests sent as `viewer`.
 * `as: false, byPr: false` is for a build before identities: no per-login rules and
 * no answers computed per request, so every read answers as PR 1.
 *
 * `seeded`: PR 1 also has GitHub state that only the viewer sees, which an install
 * keeps in its session cache's viewer part: a pending review (its body) and a
 * submitted review at PR 1's first commit (the "since my last review" anchor). The
 * recordings answer it; the journey's GitHub never does, so after the upgrade it can
 * only come back from disk.
 */
export const reviewerReads = (
  repo: InstallRepo,
  viewer: Viewer,
  opts: { as: boolean; byPr: boolean; seeded: boolean },
): ChildCommand[] => {
  const as = opts.as ? viewer.login : undefined;
  const viewerAnswer = (n: PrNumber) =>
    JSON.stringify({
      data: {
        viewer: { id: viewer.id, login: viewer.login },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews:
              opts.seeded && n === 1
                ? {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: [
                      {
                        state: "COMMENTED",
                        submittedAt: "2026-09-01T00:05:00Z",
                        viewerDidAuthor: true,
                        author: { login: viewer.login },
                        commit: { oid: repo.pr1[0] },
                      },
                    ],
                  }
                : emptyPage,
            timelineItems: { nodes: [] },
          },
        },
      },
    });
  const pending = (n: PrNumber) =>
    pullRequest({
      reviews: {
        nodes:
          opts.seeded && n === 1
            ? [{ id: `PRR_pending_${viewer.login}`, body: pendingBody(viewer.login) }]
            : [],
      },
    });
  const perPr = (match: string, answer: (n: PrNumber) => string): ChildCommand =>
    opts.byPr
      ? byVariable(
          match,
          "number",
          Object.fromEntries(NUMBERS.map((n) => [String(n), answer(n)])),
          as,
        )
      : always(match, answer(1), as);
  return [
    always("viewer { id login }", viewerAnswer(2), as),
    perPr("viewer{login}", viewerAnswer),
    perPr("PurrPullRequestStatus", (n) => prStatus(repo, n)),
    perPr("headRefOid,updatedAt", (n) => prStatus(repo, n)),
    perPr("query PurrPullRequest(", (n) => prRead(repo, n)),
    perPr("viewerMergeHeadlineText", (n) => mergeBox(repo, n)),
    perPr("reviews(states:[PENDING]", pending),
    always("reviewThreads(first:50", pullRequest({ reviewThreads: emptyPage }), as),
    always("comments(first:100", pullRequest({ comments: emptyPage }), as),
    always("timelineItems(first:100", pullRequest({ timelineItems: emptyPage }), as),
    always(
      "viewerViewedState",
      pullRequest({ files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }),
      as,
    ),
  ];
};

/**
 * The node lookup every PR id resolves through (repo and number). `byId: false` is for
 * a build before identities (no answers per request): every id is PR 1.
 */
export const nodeLookups = (opts: { byId: boolean }): ChildCommand[] => {
  const node = (n: PrNumber) =>
    JSON.stringify({
      data: { node: { number: n, repository: { nameWithOwner: PRS[n].repo } } },
    });
  return [
    opts.byId
      ? byVariable(
          "node(id:",
          "id",
          Object.fromEntries(NUMBERS.map((n) => [`PR_smoke${n}`, node(n)])),
        )
      : always("node(id:", node(1)),
  ];
};

/**
 * Routing, reach and list answers for every identity of a build with identities: octocat
 * requested.
 */
export const routingReads = (): ChildCommand[] => [
  always(
    "PurrPullRequestRouting",
    JSON.stringify({
      data: {
        repository: {
          visibility: "PUBLIC",
          viewerPermission: "WRITE",
          pullRequest: {
            author: { login: "author" },
            body: "",
            reviewRequests: {
              nodes: [{ requestedReviewer: { __typename: "User", login: "octocat" } }],
            },
            assignees: { nodes: [] },
            latestReviews: { nodes: [] },
            participants: { nodes: [] },
            comments: { nodes: [] },
          },
        },
        rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-09-01T01:00:00Z" },
      },
    }),
  ),
  always(
    "PurrRepoPermission",
    JSON.stringify({ data: { repository: { viewerPermission: "WRITE" } } }),
  ),
  always("/user/orgs", "[]"),
  always("/user/teams", "[]"),
  always("/user/repos", "[]"),
  always("/search/issues", JSON.stringify({ total_count: 0, items: [] })),
  always(
    "search(query:",
    JSON.stringify({
      data: {
        search: { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    }),
  ),
];

/** A review comment's mutations succeed: the pending review it starts, then its thread. */
export const commentsPost = (): ChildCommand[] => [
  always(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
    }),
  ),
  always(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  ),
];

/** Every request carrying `text` fails as if GitHub were unreachable. */
export const unreachableFor = (text: string): ChildCommand => ({
  op: "respondAlways",
  match: text,
  payload: { reject: "network" },
});

/** PR `number`'s merge box: open, clean, squash by default. */
export const mergeBox = (repo: InstallRepo, number: PrNumber): string =>
  JSON.stringify({
    data: {
      repository: {
        id: "R_smoke",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: `PR_smoke${number}`,
          number,
          state: "OPEN",
          isDraft: false,
          headRefOid: prHead(repo, number),
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: `REF_${PRS[number].headRefName}`, name: PRS[number].headRefName },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: `Merge pull request #${number} from octo/${PRS[number].headRefName}`,
          mergeBody: "",
          squashHeadline: `${PRS[number].title} (#${number})`,
          squashBody: "",
          stackEntry: null,
          stack: null,
        },
      },
    },
  });

/** GitHub's merge-async answer: the request is accepted and not done yet. */
const mergePending = (status: number) => ({
  status,
  body: { status: "pending", details: { uuid: MERGE_UUID } },
});

/** The merge-async request PR 3's merge is accepted as. */
export const MERGE_UUID = "merge-uuid-1";

/**
 * PR 3 merges through GitHub's async merge endpoint: accepted, and still pending
 * whenever it is observed, so the operation stays as its submission left it.
 */
export const mergePr3 = (): ChildCommand[] => [
  {
    op: "respondWhen",
    match: "pulls/3/merge-async",
    payload: mergePending(202),
  },
  {
    op: "respondAlways",
    match: `merge-async/${MERGE_UUID}`,
    payload: mergePending(200),
  },
];
