// GitHub pull requests served by the fake engine as GitHub would: each PR's read, its merge
// base, its review threads, conversation and timeline, and the writes that add to them (a
// single comment, a reply, a conversation comment, the viewer's pending review). Every answer is looked up by what the request
// names (repo and number, node id, thread id), so a write aimed at one PR never lands on
// another. Writes change what later reads answer, so a test can open, read, write and read
// back through the real client, with no network.
//
// Requests are matched by their query text (an operation name or a fragment of it), as every
// fake-engine rule is: a rewrite of one of the client's queries breaks this fake, not purr.

import type { FakeGitHub } from "./fakeGitHub.ts";
import type { FakeAnswer, FakeRecordedRequest } from "./fakeGitHubEngine.ts";
import { rawPr } from "./rawPrFixture.ts";

export interface FakeGitHubChange {
  owner: string;
  name: string;
  number: number;
  id: string;
  title: string;
  body: string;
  author: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  /** The commits the first read returns, oldest first. */
  commits: string[];
  /** Set when the PR has more commits than `commits`: the next page's cursor. */
  commitsEndCursor?: string;
  totalCommits?: number;
  mergeBase: string;
  isDraft: boolean;
  /**
   * Where the PR was before its repository moved: a read there finds another PR with the same
   * number, as GitHub answers after a move.
   */
  movedFrom?: { owner: string; name: string };
  /**
   * The viewer has a pending review here, started without an overall comment (so GitHub
   * refuses to set one): their replies join it, unpublished.
   */
  viewerPendingReview?: boolean;
  /** Reviews other people (another of the viewer's logins, say) submitted, oldest first. */
  reviewsByOthers?: { login: string; at: string; state: string }[];
  /** Review commits on the page before the first: what paging back finds. */
  olderReviewCommits?: string[];
  /** A thread already here: a published root (with a reaction) and the viewer's pending reply. */
  seededThread?: { path: string; line: number; body: string; pendingReply: string };
  /**
   * The lines the PR's diff shows (changed lines and their context): a line comment anywhere
   * else is refused, as GitHub refuses it. Every line is accepted when absent.
   */
  diffLines?: readonly { path: string; side: "LEFT" | "RIGHT"; line: number }[];
  /** Completed check runs by commit, each annotating one line: a commit not named has none. */
  checkRuns?: Readonly<
    Record<string, readonly { name: string; conclusion: string; path: string; line: number }[]>
  > /** Commit statuses by commit, beside its runs in the commit's rollup. */;
  statuses?: Readonly<Record<string, readonly { context: string; state: string }[]>>;
}

interface WireComment {
  id: string;
  databaseId: number;
  body: string;
  createdAt: string;
  url: string;
  state: "PENDING" | "SUBMITTED";
  viewerCanUpdate: boolean;
  viewerCanDelete: boolean;
  author: { login: string; __typename: "User"; url: string };
  originalCommit: { oid: string };
  commit: { oid: string };
  diffHunk: string;
  reactionGroups: {
    content: string;
    viewerHasReacted: boolean;
    reactors: { totalCount: number };
  }[];
}

interface WireThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  subjectType: "LINE" | "FILE";
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  startDiffSide: "LEFT" | "RIGHT" | null;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  comments: { nodes: WireComment[]; pageInfo: { hasNextPage: false; endCursor: null } };
}

type WireIssueComment = Omit<WireComment, "state" | "originalCommit" | "commit" | "diffHunk">;

/** A submitted review, as the timeline answers it. */
interface WireReview {
  __typename: "PullRequestReview";
  id: string;
  state: string;
  body: string;
  url: string;
  submittedAt: string;
  viewerCanUpdate: boolean;
  author: WireComment["author"];
  comments: { totalCount: number };
}

interface Served {
  pr: FakeGitHubChange;
  threads: WireThread[];
  conversation: WireIssueComment[];
  /** The viewer's pending review; `bodyless` when it was started without an overall comment. */
  pending: { id: string; body: string; bodyless: boolean } | null;
  reviews: WireReview[];
  /** Every submitted review, oldest first: the since-review reads' answer. */
  reviewedAt: { login: string; state: string; submittedAt: string; commit: { oid: string } }[];
  /** Logins asked to review, and logins assigned. */
  requested: string[];
  assignees: string[];
  /** The viewer's Viewed flag by path. */
  viewed: Record<string, string>;
  /** The PR's merge: the commit it made. */
  merged: { sha: string } | null;
  /** Each merge request's uuid and the commit it made. */
  merges: Map<string, string>;
  /** The head branch was deleted. */
  headRefDeleted: boolean;
}

const CREATED_AT = "2026-12-01T00:00:00Z";
/** The cursor of the review page before the first. */
const OLDER = "reviews-before-first-page";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const bodyOf = (request: FakeRecordedRequest): Record<string, unknown> =>
  isRecord(request.body) ? request.body : {};

const variablesOf = (request: FakeRecordedRequest): Record<string, unknown> => {
  const variables = bodyOf(request).variables;
  return isRecord(variables) ? variables : {};
};

const ok = (data: unknown): FakeAnswer => ({ status: 200, body: { data } });
const refused = (message: string): FakeAnswer => ({
  status: 200,
  body: { data: null, errors: [{ message }] },
});

/** What a test does to the served PRs from outside, as someone else would. */
export interface ServedGitHubChanges {
  /** Pushes commit `oid` onto PR `number`'s head branch. */
  push: (number: number, oid: string) => void;
}

/** Serves `prs` on `gh`'s engine, answering writes as `viewer`. */
export const serveGitHubChanges = (
  gh: FakeGitHub,
  viewer: string,
  prs: readonly FakeGitHubChange[],
): ServedGitHubChanges => {
  // Copies: an edited description changes what this fake answers, never the caller's input.
  const served: Served[] = prs.map((pr) => ({
    pr: { ...pr },
    threads: [],
    conversation: [],
    pending: pr.viewerPendingReview
      ? { id: `PRR_pending_${pr.number}`, body: "", bodyless: true }
      : null,
    reviews: [],
    reviewedAt: (pr.reviewsByOthers ?? []).map(({ login, at, state }) => ({
      login,
      state,
      submittedAt: CREATED_AT,
      commit: { oid: at },
    })),
    requested: [],
    assignees: [],
    viewed: {},
    merged: null,
    merges: new Map(),
    headRefDeleted: false,
  }));
  let ids = 0;

  const at = (owner: unknown, name: unknown, number: unknown): Served | undefined =>
    served.find(({ pr }) => pr.owner === owner && pr.name === name && pr.number === Number(number));
  const atVariables = (request: FakeRecordedRequest): Served | undefined => {
    const v = variablesOf(request);
    return at(v.owner, v.name ?? v.repo, v.number);
  };
  const atPath = (request: FakeRecordedRequest): Served | undefined => {
    const match = /^\/?repos\/([^/]+)\/([^/]+)\/(?:pulls\/(\d+)|compare\/)/.exec(request.path);
    if (!match) return undefined;
    if (match[3] !== undefined) return at(match[1], match[2], match[3]);
    return served.find(({ pr }) => pr.owner === match[1] && pr.name === match[2]);
  };

  const comment = (
    body: string,
    commit: string,
    state: WireComment["state"],
    reactions: WireComment["reactionGroups"] = [],
  ): WireComment => {
    const n = ++ids;
    return {
      id: `PRRC_${n}`,
      databaseId: n,
      body,
      createdAt: CREATED_AT,
      url: `https://github.com/pulls#discussion_r${n}`,
      state,
      viewerCanUpdate: true,
      viewerCanDelete: true,
      author: { login: viewer, __typename: "User", url: `https://github.com/${viewer}` },
      originalCommit: { oid: commit },
      commit: { oid: commit },
      diffHunk: "",
      reactionGroups: reactions,
    };
  };

  const thread = (
    anchor: Pick<
      WireThread,
      "path" | "subjectType" | "line" | "startLine" | "diffSide" | "startDiffSide"
    >,
    root: WireComment,
  ): WireThread => ({
    id: `PRRT_${++ids}`,
    isResolved: false,
    isOutdated: false,
    ...anchor,
    originalLine: anchor.line,
    originalStartLine: anchor.startLine,
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    comments: { nodes: [root], pageInfo: { hasNextPage: false, endCursor: null } },
  });

  for (const entry of served) {
    const seed = entry.pr.seededThread;
    if (!seed) continue;
    const root = comment(seed.body, entry.pr.headRefOid, "SUBMITTED", [
      { content: "THUMBS_UP", viewerHasReacted: true, reactors: { totalCount: 1 } },
    ]);
    const seeded = thread(
      {
        path: seed.path,
        subjectType: "LINE",
        line: seed.line,
        startLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
      },
      root,
    );
    seeded.comments.nodes.push(comment(seed.pendingReply, entry.pr.headRefOid, "PENDING"));
    entry.threads.push(seeded);
  }

  const prAnswer = ({ pr, requested, assignees, reviewedAt, merged }: Served) =>
    rawPr({
      ...(merged === null
        ? {}
        : {
            mergedAt: CREATED_AT,
            mergedBy: { login: viewer },
            mergeCommit: { oid: merged.sha },
          }),
      reviewRequests: requested.map((login) => ({ login })),
      // Each reviewer's latest review, as GitHub's `latestReviews` lists them.
      latestReviews: [...new Map(reviewedAt.map((review) => [review.login, review])).values()].map(
        ({ login, state, submittedAt, commit }) => ({
          author: { login },
          state,
          submittedAt,
          commit,
        }),
      ),
      assignees: assignees.map((login) => ({ login })),
      id: pr.id,
      number: pr.number,
      title: pr.title,
      body: pr.body,
      url: `https://github.com/${pr.owner}/${pr.name}/pull/${pr.number}`,
      author: { login: pr.author },
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      headRefOid: pr.headRefOid,
      isDraft: pr.isDraft,
      state: merged === null ? "OPEN" : "MERGED",
      commits: pr.commits.map((oid) => ({ oid })),
      totalCommits: pr.totalCommits ?? pr.commits.length,
      ...(pr.commitsEndCursor === undefined ? {} : { commitsEndCursor: pr.commitsEndCursor }),
    });

  /** Whether the PR's diff shows `line` of `path` on `side`. */
  const shownIn = (entry: Served, path: unknown, side: unknown, line: unknown): boolean =>
    entry.pr.diffLines?.some(
      (shown) => shown.path === path && shown.side === side && shown.line === line,
    ) ?? true;
  /** Whether a new thread's lines (`line`, and `startLine` for a range) are all shown. */
  const placeable = (entry: Served, input: Record<string, unknown>): boolean => {
    const side = input.side === "LEFT" ? "LEFT" : "RIGHT";
    const startSide = input.startSide ?? input.start_side ?? side;
    const startLine = input.startLine ?? input.start_line;
    return (
      shownIn(entry, input.path, side, input.line) &&
      (typeof startLine !== "number" || shownIn(entry, input.path, startSide, startLine))
    );
  };
  /** A pending thread from `input` (GraphQL or REST field names) at `commit`. */
  const pendingThread = (input: Record<string, unknown>, commit: string): WireThread => {
    const file = input.subjectType === "FILE";
    const startLine = input.startLine ?? input.start_line;
    const startSide = input.startSide ?? input.start_side;
    return thread(
      {
        path: String(input.path),
        subjectType: file ? "FILE" : "LINE",
        line: file ? 1 : Number(input.line),
        startLine: typeof startLine === "number" ? startLine : null,
        diffSide: input.side === "LEFT" ? "LEFT" : "RIGHT",
        startDiffSide: startSide === "LEFT" ? "LEFT" : startSide === "RIGHT" ? "RIGHT" : null,
      },
      comment(String(input.body), commit, "PENDING"),
    );
  };
  const ONE_PENDING = "user_id can only have one pending review per pull request";
  /** Starts `entry`'s pending review, with overall comment `body` when given. */
  const startPending = (entry: Served, body: unknown) => {
    const text = typeof body === "string" ? body : "";
    entry.pending = { id: `PRR_${++ids}`, body: text, bodyless: text === "" };
    return entry.pending;
  };
  // A review started at an earlier commit (REST), registered first so no GraphQL rule's
  // text is ever taken for it.
  gh.respondAlways("/reviews", (request) => {
    const found = request.method === "POST" ? atPath(request) : undefined;
    if (!found) return { status: 404, body: { message: "Not Found" } };
    if (found.pending) return { status: 422, body: { message: ONE_PENDING } };
    const body = bodyOf(request);
    const comments = Array.isArray(body.comments) ? body.comments.filter(isRecord) : [];
    if (!comments.every((input) => placeable(found, input))) {
      return { status: 422, body: { message: "Line could not be resolved" } };
    }
    const review = startPending(found, body.body);
    for (const input of comments) found.threads.push(pendingThread(input, String(body.commit_id)));
    return { status: 200, body: { node_id: review.id } };
  });

  const pullRequestAt = (request: FakeRecordedRequest): FakeAnswer => {
    const found = atVariables(request);
    if (found) return ok(prAnswer(found).data);
    const v = variablesOf(request);
    const moved = served.find(
      ({ pr }) =>
        pr.movedFrom?.owner === v.owner &&
        pr.movedFrom?.name === v.repo &&
        pr.number === Number(v.number),
    );
    // The old location now holds another PR with the same number.
    if (moved) {
      return ok(
        rawPr({ id: `${moved.pr.id}_elsewhere`, number: moved.pr.number, title: "another" }).data,
      );
    }
    return ok({ repository: { pullRequest: null } });
  };
  gh.respondAlways("PurrPullRequest", pullRequestAt);
  // The poller's status read: the same pull request, as its own operation.
  gh.respondAlways("PurrPullRequestStatus", pullRequestAt);
  gh.respondAlways("compare/", (request) => {
    const found = atPath(request);
    if (!found) return { status: 404, body: { message: "Not Found" } };
    return { status: 200, body: { merge_base_commit: { sha: found.pr.mergeBase }, files: [] } };
  });
  // Merging: the box's read, a merge request and its result, the head branch and its deletion.
  const headRefId = (pr: FakeGitHubChange): string => `REF_${pr.id}`;
  gh.respondAlways("query MergeBox", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    const { pr } = found;
    const open = found.merged === null;
    return ok({
      repository: {
        id: `R_${pr.owner}_${pr.name}`,
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "MERGE",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: pr.baseRefName },
        mergeQueue: null,
        pullRequest: {
          id: pr.id,
          number: pr.number,
          state: open ? "OPEN" : "MERGED",
          isDraft: pr.isDraft,
          headRefOid: pr.headRefOid,
          baseRefName: pr.baseRefName,
          mergeStateStatus: open ? "CLEAN" : "UNKNOWN",
          mergeable: open ? "MERGEABLE" : "UNKNOWN",
          headRef: found.headRefDeleted ? null : { id: headRefId(pr), name: pr.headRefName },
          headRepository: { id: `R_${pr.owner}_${pr.name}` },
          baseRepository: { id: `R_${pr.owner}_${pr.name}` },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: `Merge pull request #${pr.number} from ${pr.headRefName}`,
          mergeBody: pr.title,
          squashHeadline: `${pr.title} (#${pr.number})`,
          squashBody: "",
          stackEntry: null,
          stack: null,
        },
      },
    });
  });
  gh.respondAlways("query MergeBoxQueue", () => ok({ repository: { mergeQueue: null } }));
  gh.respondAlways("/merge-async", (request) => {
    const found = atPath(request);
    if (!found) return { status: 404, body: { message: "Not Found" } };
    if (request.method === "GET") {
      const uuid = request.path.split("/").at(-1) ?? "";
      const sha = found.merges.get(uuid);
      if (sha === undefined) return { status: 404, body: { message: "Not Found" } };
      return { status: 200, body: { status: "merged", details: { sha } } };
    }
    if (found.merged !== null) {
      return { status: 200, body: { status: "merged", details: { sha: found.merged.sha } } };
    }
    if (found.pr.isDraft) {
      return { status: 405, body: { message: "Pull request is in draft state" } };
    }
    if (bodyOf(request).sha !== found.pr.headRefOid) {
      return {
        status: 409,
        body: { message: "Head branch was modified. Review and try the merge again." },
      };
    }
    const n = ++ids;
    const uuid = `merge-${n}`;
    const sha = n.toString(16).padStart(40, "e");
    found.merged = { sha };
    found.merges.set(uuid, sha);
    return { status: 202, body: { status: "pending", details: { uuid } } };
  });
  gh.respondAlways("deleteRef(input", (request) => {
    const input = variablesOf(request).input;
    const refId = isRecord(input) ? input.refId : undefined;
    const found = served.find(({ pr }) => headRefId(pr) === refId);
    if (!found || found.headRefDeleted) {
      return refused(`Could not resolve to a node with the global id of '${String(refId)}'`);
    }
    found.headRefDeleted = true;
    return ok({ deleteRef: { clientMutationId: null } });
  });
  gh.respondAlways("query MergeLayers", (request) => {
    const asked = variablesOf(request).ids;
    return ok({
      nodes: (Array.isArray(asked) ? asked : []).map((id) => {
        const found = served.find(({ pr }) => pr.id === id);
        return found
          ? { number: found.pr.number, state: found.merged === null ? "OPEN" : "MERGED" }
          : null;
      }),
    });
  });
  gh.respondAlways("node(id:", (request) => {
    const found = served.find(({ pr }) => pr.id === variablesOf(request).id);
    if (!found) return ok({ node: null });
    const { pr } = found;
    return ok({
      node: { number: pr.number, repository: { nameWithOwner: `${pr.owner}/${pr.name}` } },
    });
  });
  gh.respondAlways("reviewThreads(first", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    return ok({
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: structuredClone(found.threads),
          },
        },
      },
    });
  });
  gh.respondAlways("pullRequest(number:$number){\n      comments(first:100", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    return ok({
      repository: {
        pullRequest: {
          comments: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: structuredClone(found.conversation),
          },
        },
      },
    });
  });
  gh.respondAlways("/comments", (request) => {
    const found = request.method === "POST" ? atPath(request) : undefined;
    if (!found) return { status: 404, body: { message: "Not Found" } };
    const body = bodyOf(request);
    const file = body.subject_type === "file";
    const side = body.side === "LEFT" ? "LEFT" : "RIGHT";
    const shown = (line: unknown, lineSide: unknown) =>
      found.pr.diffLines?.some(
        (shownLine) =>
          shownLine.path === body.path && shownLine.side === lineSide && shownLine.line === line,
      ) ?? true;
    if (
      !file &&
      (!shown(body.line, side) ||
        (typeof body.start_line === "number" && !shown(body.start_line, body.start_side ?? side)))
    ) {
      return {
        status: 422,
        body: {
          message: "Validation Failed",
          errors: [
            {
              resource: "PullRequestReviewComment",
              code: "custom",
              field: "pull_request_review_thread.line",
              message: "could not be resolved",
            },
          ],
        },
      };
    }
    const root = comment(String(body.body), String(body.commit_id), "SUBMITTED");
    found.threads.push(
      thread(
        {
          path: String(body.path),
          subjectType: file ? "FILE" : "LINE",
          // GitHub answers `line: 1` for a whole-file thread.
          line: file ? 1 : Number(body.line),
          startLine: typeof body.start_line === "number" ? body.start_line : null,
          diffSide: side,
          startDiffSide:
            body.start_side === "LEFT" ? "LEFT" : body.start_side === "RIGHT" ? "RIGHT" : null,
        },
        root,
      ),
    );
    return { status: 201, body: { node_id: root.id } };
  });
  gh.respondAlways("addPullRequestReviewThreadReply", (request) => {
    const { threadId, body } = variablesOf(request);
    for (const entry of served) {
      const target = entry.threads.find((candidate) => candidate.id === threadId);
      if (!target) continue;
      // With a pending review open, a reply joins it.
      const state = entry.pending ? "PENDING" : "SUBMITTED";
      const reply = comment(String(body), entry.pr.headRefOid, state);
      target.comments.nodes.push(reply);
      return ok({ addPullRequestReviewThreadReply: { comment: { id: reply.id } } });
    }
    return refused(`Could not resolve to a node with the global id of '${String(threadId)}'`);
  });
  const noNode = (id: unknown) =>
    refused(`Could not resolve to a node with the global id of '${String(id)}'`);
  gh.respondAlways("ReviewThreadPullRequest(", (request) => {
    const { id } = variablesOf(request);
    const owner = served.find((entry) => entry.threads.some((candidate) => candidate.id === id));
    return ok({ node: owner ? { pullRequest: { id: owner.pr.id } } : null });
  });
  const reviewCommentOf = (id: unknown) =>
    served
      .flatMap((entry) => entry.threads.flatMap((t) => t.comments.nodes))
      .find((c) => c.id === id);
  const issueCommentOf = (id: unknown) =>
    served.flatMap((entry) => entry.conversation).find((c) => c.id === id);
  const threadOf = (id: unknown) =>
    served.flatMap((entry) => entry.threads).find((t) => t.id === id);

  gh.respondAlways("updatePullRequestReviewComment(", (request) => {
    const { commentId, body } = variablesOf(request);
    const found = reviewCommentOf(commentId);
    if (!found) return noNode(commentId);
    found.body = String(body);
    return ok({ updatePullRequestReviewComment: { pullRequestReviewComment: { id: found.id } } });
  });
  gh.respondAlways("deletePullRequestReviewComment(", (request) => {
    const { commentId } = variablesOf(request);
    for (const entry of served) {
      for (const t of entry.threads) {
        const before = t.comments.nodes.length;
        t.comments.nodes = t.comments.nodes.filter((c) => c.id !== commentId);
        if (t.comments.nodes.length === before) continue;
        // A thread without comments is gone.
        if (t.comments.nodes.length === 0) entry.threads.splice(entry.threads.indexOf(t), 1);
        return ok({ deletePullRequestReviewComment: { clientMutationId: null } });
      }
    }
    return noNode(commentId);
  });
  const resolving = (resolved: boolean) => (request: FakeRecordedRequest) => {
    const { threadId } = variablesOf(request);
    const found = threadOf(threadId);
    if (!found) return noNode(threadId);
    found.isResolved = resolved;
    found.viewerCanResolve = !resolved;
    found.viewerCanUnresolve = resolved;
    const name = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    return ok({ [name]: { thread: { id: found.id, isResolved: resolved } } });
  };
  // Newest first: `unresolveReviewThread(` also contains `resolveReviewThread(`.
  gh.respondAlways("resolveReviewThread(", resolving(true));
  gh.respondAlways("unresolveReviewThread(", resolving(false));
  const reacting = (on: boolean) => (request: FakeRecordedRequest) => {
    const { subjectId, content } = variablesOf(request);
    const found = reviewCommentOf(subjectId) ?? issueCommentOf(subjectId);
    if (!found) return noNode(subjectId);
    const others = found.reactionGroups.filter((group) => group.content !== content);
    found.reactionGroups = on
      ? [
          ...others,
          { content: String(content), viewerHasReacted: true, reactors: { totalCount: 1 } },
        ]
      : others;
    return ok({ [on ? "addReaction" : "removeReaction"]: { reaction: { content } } });
  };
  gh.respondAlways("addReaction(", reacting(true));
  gh.respondAlways("removeReaction(", reacting(false));
  gh.respondAlways("updateIssueComment(", (request) => {
    const { commentId, body } = variablesOf(request);
    const found = issueCommentOf(commentId);
    if (!found) return noNode(commentId);
    found.body = String(body);
    return ok({ updateIssueComment: { issueComment: { id: found.id } } });
  });
  gh.respondAlways("deleteIssueComment(", (request) => {
    const { commentId } = variablesOf(request);
    for (const entry of served) {
      const index = entry.conversation.findIndex((c) => c.id === commentId);
      if (index === -1) continue;
      entry.conversation.splice(index, 1);
      return ok({ deleteIssueComment: { clientMutationId: null } });
    }
    return noNode(commentId);
  });
  // Newer than the `node(id:` rule, whose text this query also holds.
  gh.respondAlways("PullRequestBody(", (request) => {
    const found = served.find(({ pr }) => pr.id === variablesOf(request).id);
    return ok({ node: found ? { body: found.pr.body } : null });
  });
  gh.respondAlways("updatePullRequest(input", (request) => {
    const { input } = variablesOf(request);
    const fields = isRecord(input) ? input : {};
    const found = served.find(({ pr }) => pr.id === fields.pullRequestId);
    if (!found) return noNode(fields.pullRequestId);
    if (typeof fields.body === "string") found.pr.body = fields.body;
    return ok({ updatePullRequest: { pullRequest: { id: found.pr.id, body: found.pr.body } } });
  });

  gh.respondAlways("reviews(states:[PENDING],first:1)", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    const { pending } = found;
    return ok({
      repository: {
        pullRequest: {
          id: found.pr.id,
          reviews: { nodes: pending ? [{ id: pending.id, body: pending.body }] : [] },
        },
      },
    });
  });
  // The since-review reads: one page holding every review, the viewer's own.
  gh.respondAlways("reviews(last:100,states:", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ viewer: { login: viewer }, repository: { pullRequest: null } });
    return ok({
      viewer: { login: viewer },
      repository: {
        pullRequest: {
          baseRef: { target: { oid: found.pr.mergeBase } },
          reviews: {
            pageInfo:
              (found.pr.olderReviewCommits ?? []).length > 0
                ? { hasPreviousPage: true, startCursor: OLDER }
                : { hasPreviousPage: false, startCursor: null },
            nodes: found.reviewedAt.map(({ login, ...review }) => ({
              ...review,
              viewerDidAuthor: login === viewer,
              author: { login },
            })),
          },
          timelineItems: { nodes: [] },
        },
      },
    });
  });
  gh.respondAlways("reviews(last:100,before:", (request) => {
    const found = atVariables(request);
    const older =
      found && variablesOf(request).before === OLDER ? (found.pr.olderReviewCommits ?? []) : [];
    return ok({
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: older.map((oid) => ({ submittedAt: CREATED_AT, commit: { oid } })),
          },
        },
      },
    });
  });
  gh.respondAlways("timelineItems(first:100", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    return ok({
      repository: {
        pullRequest: {
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: structuredClone(found.reviews),
          },
        },
      },
    });
  });
  const pendingOf = (id: unknown) => served.find((entry) => entry.pending?.id === id);
  gh.respondAlways("addPullRequestReview(input", (request) => {
    const variables = variablesOf(request);
    // Two shapes: the fields themselves, or the whole input with its threads.
    const input = isRecord(variables.input) ? variables.input : variables;
    const found = served.find(({ pr }) => pr.id === input.pullRequestId);
    if (!found) return noNode(input.pullRequestId);
    if (found.pending) return refused(ONE_PENDING);
    const threads = Array.isArray(input.threads) ? input.threads.filter(isRecord) : [];
    if (!threads.every((draft) => placeable(found, draft))) {
      return refused("Line could not be resolved");
    }
    const review = startPending(found, input.body);
    for (const draft of threads) found.threads.push(pendingThread(draft, found.pr.headRefOid));
    return ok({
      addPullRequestReview: { pullRequestReview: { id: review.id, body: review.body } },
    });
  });
  gh.respondAlways("addPullRequestReviewThread(", (request) => {
    const variables = variablesOf(request);
    const owner = pendingOf(variables.reviewId);
    if (!owner) return noNode(variables.reviewId);
    // A line GitHub can't place answers no thread, not an error.
    if (variables.subjectType !== "FILE" && !placeable(owner, variables)) {
      return ok({ addPullRequestReviewThread: { thread: null } });
    }
    const added = pendingThread(variables, owner.pr.headRefOid);
    owner.threads.push(added);
    return ok({ addPullRequestReviewThread: { thread: { id: added.id } } });
  });
  const pendingComments = (entry: Served) =>
    entry.threads.flatMap((t) => t.comments.nodes).filter((c) => c.state === "PENDING");
  gh.respondAlways("updatePullRequestReview(input", (request) => {
    const { reviewId, body } = variablesOf(request);
    const submitted = served.flatMap((entry) => entry.reviews).find((r) => r.id === reviewId);
    const owner = pendingOf(reviewId);
    if (!submitted && !owner?.pending) return noNode(reviewId);
    if (owner?.pending?.bodyless) return refused("Could not edit a review with a missing body");
    if (submitted) submitted.body = String(body);
    if (owner?.pending) owner.pending.body = String(body);
    return ok({ updatePullRequestReview: { pullRequestReview: { id: reviewId } } });
  });
  gh.respondAlways("submitPullRequestReview(", (request) => {
    const { reviewId, event, body } = variablesOf(request);
    const owner = pendingOf(reviewId);
    if (!owner?.pending) return noNode(reviewId);
    const text = typeof body === "string" ? body : owner.pending.body;
    const published = pendingComments(owner);
    // GitHub takes an approval with nothing in it; any other verdict must say something.
    if (event !== "APPROVE" && text === "" && published.length === 0) {
      return refused("You need to leave a comment indicating the requested changes.");
    }
    for (const item of published) item.state = "SUBMITTED";
    const state =
      event === "APPROVE"
        ? "APPROVED"
        : event === "REQUEST_CHANGES"
          ? "CHANGES_REQUESTED"
          : "COMMENTED";
    const url = `https://github.com/${owner.pr.owner}/${owner.pr.name}/pull/${owner.pr.number}#pullrequestreview-${++ids}`;
    owner.reviews.push({
      __typename: "PullRequestReview",
      id: owner.pending.id,
      state,
      body: text,
      url,
      submittedAt: CREATED_AT,
      viewerCanUpdate: true,
      author: { login: viewer, __typename: "User", url: `https://github.com/${viewer}` },
      comments: { totalCount: published.length },
    });
    owner.reviewedAt.push({
      login: viewer,
      state,
      submittedAt: CREATED_AT,
      commit: { oid: owner.pr.headRefOid },
    });
    // A review answers its request: GitHub no longer lists the reviewer as requested.
    owner.requested = owner.requested.filter((login) => login !== viewer);
    owner.pending = null;
    return ok({ submitPullRequestReview: { pullRequestReview: { state, url } } });
  });
  gh.respondAlways("deletePullRequestReview(input", (request) => {
    const { reviewId } = variablesOf(request);
    const owner = pendingOf(reviewId);
    if (!owner) return noNode(reviewId);
    for (const t of owner.threads) {
      t.comments.nodes = t.comments.nodes.filter((c) => c.state !== "PENDING");
    }
    owner.threads = owner.threads.filter((t) => t.comments.nodes.length > 0);
    owner.pending = null;
    return ok({ deletePullRequestReview: { pullRequestReview: { id: reviewId } } });
  });

  // Viewed flags: the PR's files are the paths its diff shows.
  gh.respondAlways("files(first:100,after:$endCursor)", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    const paths = [...new Set((found.pr.diffLines ?? []).map((line) => line.path))];
    return ok({
      repository: {
        pullRequest: {
          id: found.pr.id,
          files: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: paths.map((path) => ({
              path,
              viewerViewedState: found.viewed[path] ?? "UNVIEWED",
            })),
          },
        },
      },
    });
  });
  const viewing = (on: boolean) => (request: FakeRecordedRequest) => {
    const { input } = variablesOf(request);
    const fields = isRecord(input) ? input : {};
    const found = served.find(({ pr }) => pr.id === fields.pullRequestId);
    if (!found) return noNode(fields.pullRequestId);
    found.viewed[String(fields.path)] = on ? "VIEWED" : "UNVIEWED";
    const name = on ? "markFileAsViewed" : "unmarkFileAsViewed";
    return ok({ [name]: { clientMutationId: null } });
  };
  // Newest first: `unmarkFileAsViewed(` also contains `markFileAsViewed(`.
  gh.respondAlways("markFileAsViewed(", viewing(true));
  gh.respondAlways("unmarkFileAsViewed(", viewing(false));

  // People by login: a user's id names its login, so a write by id finds them again.
  gh.respondAlways("user(login: $login)", (request) =>
    ok({ user: { id: `U_${String(variablesOf(request).login)}` } }),
  );
  const loginsOf = (userIds: unknown): string[] =>
    Array.isArray(userIds) ? userIds.map((id) => String(id).replace(/^U_/, "")) : [];
  const toggled = (list: string[], logins: string[], on: boolean): string[] => [
    ...list.filter((login) => !logins.includes(login)),
    ...(on ? logins : []),
  ];
  gh.respondAlways("requestReviews(input", (request) => {
    const { input } = variablesOf(request);
    const fields = isRecord(input) ? input : {};
    const found = served.find(({ pr }) => pr.id === fields.pullRequestId);
    if (!found) return noNode(fields.pullRequestId);
    found.requested = toggled(found.requested, loginsOf(fields.userIds), true);
    return ok({ requestReviews: { pullRequest: { id: found.pr.id } } });
  });
  gh.respondAlways("/requested_reviewers", (request) => {
    const found = request.method === "DELETE" ? atPath(request) : undefined;
    if (!found) return { status: 404, body: { message: "Not Found" } };
    const { reviewers } = bodyOf(request);
    found.requested = toggled(found.requested, loginsOf(reviewers), false);
    return { status: 200, body: {} };
  });
  const assigning = (on: boolean) => (request: FakeRecordedRequest) => {
    const { input } = variablesOf(request);
    const fields = isRecord(input) ? input : {};
    const found = served.find(({ pr }) => pr.id === fields.assignableId);
    if (!found) return noNode(fields.assignableId);
    found.assignees = toggled(found.assignees, loginsOf(fields.assigneeIds), on);
    const name = on ? "addAssigneesToAssignable" : "removeAssigneesFromAssignable";
    return ok({ [name]: { assignable: { id: found.pr.id } } });
  };
  gh.respondAlways("addAssigneesToAssignable(input", assigning(true));
  gh.respondAlways("removeAssigneesFromAssignable(input", assigning(false));
  // GitHub's repo-wide set: here, the people the fake knows.
  gh.respondAlways("mentionableUsers(first:100", (request) => {
    const v = variablesOf(request);
    const query = typeof v.q === "string" ? v.q.toLowerCase() : "";
    const logins = [
      ...new Set([
        viewer,
        ...served.filter(({ pr }) => pr.owner === v.owner).map(({ pr }) => pr.author),
      ]),
    ];
    return ok({
      repository: {
        mentionableUsers: {
          nodes: logins
            .filter((login) => login.toLowerCase().includes(query))
            .map((login) => ({ login, name: null, avatarUrl: `https://avatars.example/${login}` })),
        },
      },
    });
  });

  gh.respondAlways("addComment(", (request) => {
    const { subjectId, body } = variablesOf(request);
    const found = served.find(({ pr }) => pr.id === subjectId);
    if (!found) {
      return refused(`Could not resolve to a node with the global id of '${String(subjectId)}'`);
    }
    const {
      state: _s,
      originalCommit: _o,
      commit: _c,
      diffHunk: _d,
      ...issueComment
    } = comment(String(body), found.pr.headRefOid, "SUBMITTED");
    found.conversation.push(issueComment);
    return ok({ addComment: { commentEdge: { node: { id: issueComment.id } } } });
  });
  // A ref's lookup holds the node lookup's text: registered after it, so it is matched first.
  gh.respondAlways("query HeadRefOid", (request) => {
    const id = variablesOf(request).id;
    const found = served.find(({ pr }) => headRefId(pr) === id);
    if (!found || found.headRefDeleted) return ok({ node: null });
    return ok({ node: { target: { oid: found.pr.headRefOid } } });
  });
  // Each commit's checks, and the completed runs at a commit with what they annotate.
  gh.respondAlways("statusCheckRollup{", (request) => {
    const found = atVariables(request);
    if (!found) return ok({ repository: { pullRequest: null } });
    const runs = found.pr.checkRuns ?? {};
    const statuses = found.pr.statuses ?? {};
    return ok({
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: found.pr.commits.map((oid) => ({
              commit: {
                id: `C_${oid}`,
                oid,
                statusCheckRollup:
                  runs[oid] === undefined && statuses[oid] === undefined
                    ? null
                    : {
                        contexts: {
                          nodes: [
                            ...(runs[oid] ?? []).map(({ name, conclusion }) => ({
                              __typename: "CheckRun",
                              name,
                              conclusion,
                              status: "COMPLETED",
                              detailsUrl: null,
                              startedAt: CREATED_AT,
                              completedAt: CREATED_AT,
                              checkSuite: null,
                            })),
                            ...(statuses[oid] ?? []).map(({ context, state }) => ({
                              __typename: "StatusContext",
                              context,
                              state,
                              targetUrl: null,
                              createdAt: CREATED_AT,
                            })),
                          ],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
              },
            })),
          },
        },
      },
    });
  });
  gh.respondAlways("checkSuites(first:20", (request) => {
    const v = variablesOf(request);
    // A commit's runs belong to the repository, whichever of its PRs names them.
    const runs =
      served
        .filter(({ pr }) => pr.owner === v.owner && pr.name === v.name)
        .map(({ pr }) => pr.checkRuns?.[String(v.commit)])
        .find((named) => named !== undefined) ?? [];
    return ok({
      repository: {
        object: {
          checkSuites: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes:
              runs.length === 0
                ? []
                : [
                    {
                      id: `CS_${String(v.commit)}`,
                      workflowRun: null,
                      checkRuns: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: runs.map(({ name, conclusion, path, line }, index) => ({
                          databaseId: index + 1,
                          name,
                          detailsUrl: null,
                          conclusion,
                          completedAt: CREATED_AT,
                          title: name,
                          summary: "",
                          text: "",
                          annotations: {
                            totalCount: 1,
                            nodes: [
                              {
                                path,
                                annotationLevel: "FAILURE",
                                title: name,
                                message: `${name} failed here`,
                                rawDetails: null,
                                location: {
                                  start: { line, column: null },
                                  end: { line, column: null },
                                },
                              },
                            ],
                          },
                        })),
                      },
                    },
                  ],
          },
        },
      },
    });
  });
  // Who the token acts as.
  gh.respondAlways("viewer { id login }", () =>
    ok({ viewer: { id: `U_${viewer}`, login: viewer } }),
  );
  return {
    push: (number, oid) => {
      // A merged PR keeps the head it merged at.
      for (const entry of served.filter(({ pr, merged }) => pr.number === number && !merged)) {
        entry.pr.headRefOid = oid;
        entry.pr.commits = [...entry.pr.commits, oid];
      }
    },
  };
};
