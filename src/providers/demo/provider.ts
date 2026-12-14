// The demo provider: one active change (`demo:local:sandbox#<n>`) served from a repository on the
// user's machine (`repository.ts`), its review kept in its durable provider state (`local/state.ts`).
// It holds no account, token or transport; its git runs under the launcher's local policy.
//
// Its repository exists for this one change, so the change's base and head are its own state:
// `main` and the head are recorded there, never moved as branches. Every commit the demo can show
// is pinned outside the change's ref prefix, so a review's commits stay fetchable whatever the
// change does. It declares three operations: `push` (its author rebases the change onto `main`
// and lands a fix), `merge` (the change recorded as merged, in its state alone: no commit is made
// and no ref moves) and `reset` (a new change, as first opened, in place of this one: see `reset`).
//
// The active change is the highest-numbered one with stored state, and the provider serves no
// other: anything still naming one (another window, a write on its way) is refused as for a change
// that does not exist. A reset publishes the next one whole (`publishLocalChange`): that one step
// is the reset, and records it, which is what makes the change it replaced retired
// (`localReplacements`); a change merely unserved is never retired.

import {
  DEMO_OPERATIONS,
  DEMO_PROVIDER,
  type ConversationCommentPayload,
  type DemoPushRefusal,
  type DemoTourPayload,
  type PendingReviewPayload,
  type ProviderCapabilities,
  type ReactionGroup,
  type ReviewCommentPayload,
  type ReviewEventState,
  type ReviewThreadPayload,
  type Side,
  type SubmitEvent,
  type TimelineEventPayload,
  type TimelineReviewEvent,
} from "@purr/api-types";
import { gitText } from "../../git.ts";
import { runningOperation } from "../../operations.ts";
import { requireCapability } from "../capabilities.ts";
import type { LocalProviderRegistration } from "../dispatch.ts";
import { fetchLocalRepository } from "../local/git.ts";
import { localChangeNumbers, localChangeRefPrefix } from "../local/namespace.ts";
import { committedInLocalState, openLocalChangeState, publishLocalChange } from "../local/state.ts";
import {
  EmptyReviewError,
  OperationRefusedError,
  LineOutsideDiffError,
  ReviewAlreadyPendingError,
  ThreadNotOnChangeError,
  noReviews,
  type BaseChange,
  type Change,
  type ChangeOperations,
  type ChangeReview,
  type CommitCheck,
  type LocalReviewWrites,
  type LocalSource,
  type NewComment,
} from "../operations.ts";
import {
  AUTHOR,
  BASE_BRANCH,
  DEMO_NAME,
  DEMO_NUMBER,
  DEMO_TARGETS,
  DESCRIPTION,
  HEAD_BRANCH,
  PUSHED_AT,
  REVIEWER_MAYA,
  REVIEWER_SAMIR,
  THREAD_IDS,
  THREAD_LINES,
  TITLE,
  VIEWER,
  VIEWER_REVIEWED_AT,
} from "./content.ts";
import { demoRepository, type DemoRepository } from "./repository.ts";

/**
 * The demo's column: reviews batch and comments take reactions. Nothing else a GitHub host
 * offers is here: no merge box (the demo merges through its own `merge` operation), Viewed
 * flags, queues, auto-merge, stacks, CI annotations, branch updates, drafts, uploads, review
 * requests, assignees, review edits, per-commit checks or people.
 */
export const DEMO_COLUMN: ProviderCapabilities = {
  reviewedFiles: false,
  merge: false,
  batchedReview: true,
  mergeQueue: false,
  autoMerge: false,
  nativeStacks: false,
  ciAnnotations: false,
  reactions: true,
  updateFromBase: false,
  draftState: false,
  attachments: false,
  reviewRequests: false,
  assignees: false,
  reviewEdits: false,
  commitChecks: false,
  people: false,
};

/**
 * Bumped when the stored state's shape or the content it names changes: older state is brought
 * to it (`migrated`), or let go when it cannot be.
 */
const STATE_VERSION = 2;

interface Submitted {
  login: string;
  oid: string;
  submittedAt: string;
  state: ReviewEventState;
}

/** The change's merge, as the demo records it: when. No commit was made and no ref moved. */
interface MergedRecord {
  at: string;
}

/** What the demo keeps of its change in its durable state. */
interface DemoState {
  version: number;
  pushed: boolean;
  /** The last id handed out: an id names one thing in this change. */
  ids: number;
  description: string;
  threads: ReviewThreadPayload[];
  conversation: ConversationCommentPayload[];
  timeline: TimelineEventPayload[];
  pending: PendingReviewPayload | null;
  submitted: Submitted[];
  requested: string[];
  assigned: string[];
  baseChanges: BaseChange[];
  merged: MergedRecord | null;
  updatedAt: string;
}

/**
 * Why the author's push is refused in `state`, or null when it is taken: the one rule the push
 * enforces and the session answers (`DemoTourPayload.pushRefusal`). Merged, it takes no push;
 * pushed, it takes no second.
 */
const pushRefusal = (state: Pick<DemoState, "pushed" | "merged">): DemoPushRefusal | null =>
  state.merged !== null ? "merged" : state.pushed ? "pushed" : null;

/** What a refused push answers, by why. */
const PUSH_REFUSED: Readonly<Record<DemoPushRefusal, string>> = {
  merged: "The demo is merged: the author can't push to it now. Reset it to try again.",
  pushed: "The author already pushed the new version.",
};

const VERDICTS: Readonly<Record<SubmitEvent, ReviewEventState>> = {
  COMMENT: "COMMENTED",
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
};

/** Whether `patch` (a unified diff, context included) shows `anchor`'s line on its side. */
const shownIn = (patch: string, anchor: { side: Side; line: number }): boolean =>
  [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].some((hunk) => {
    const [start, count] =
      anchor.side === "LEFT" ? [hunk[1], hunk[2] ?? "1"] : [hunk[3], hunk[4] ?? "1"];
    return anchor.line >= Number(start) && anchor.line < Number(start) + Number(count);
  });

/** A published comment someone left before the viewer arrived. */
const seededComment = (
  id: string,
  author: string,
  body: string,
  createdAt: string,
  reactions: ReactionGroup[] = [],
): ReviewCommentPayload => ({
  id,
  databaseId: null,
  author,
  body,
  createdAt,
  pending: false,
  viewerCanUpdate: false,
  viewerCanDelete: false,
  url: null,
  reactions,
});

/** A thread on the change's first version, at `line` of `path`. */
const seededThread = (
  repo: DemoRepository,
  id: string,
  path: string,
  line: number,
  resolved: boolean,
  comment: ReviewCommentPayload,
): ReviewThreadPayload => ({
  id,
  path,
  subjectType: "LINE",
  line,
  startLine: null,
  originalLine: line,
  originalStartLine: null,
  originalCommit: repo.initialHead,
  commit: repo.initialHead,
  diffHunk: "",
  side: "RIGHT",
  startSide: null,
  isResolved: resolved,
  isOutdated: false,
  viewerCanResolve: !resolved,
  viewerCanUnresolve: resolved,
  commentsTruncated: false,
  comments: [comment],
});

/**
 * The viewer reviewed the first version before the demo opens: what "since my review" reads from
 * once the author pushes. It is the oldest of the viewer's reviews, so every review they submit
 * is newer and stands over it.
 */
const viewerReviewEvent = (): TimelineEventPayload => ({
  type: "review",
  id: "demo-review-viewer",
  at: VIEWER_REVIEWED_AT,
  actor: VIEWER,
  state: "COMMENTED",
  body: "",
  url: null,
  commentCount: 0,
  viewerCanUpdate: true,
});

/** The viewer's review of the first version (`viewerReviewEvent`), as the change records it. */
const viewerReviewOf = (repo: DemoRepository): Submitted => ({
  login: VIEWER,
  oid: repo.initialHead,
  submittedAt: VIEWER_REVIEWED_AT,
  state: "COMMENTED",
});

/** `list` in time order (`at`), stable: entries of one instant keep their order. */
const inTimeOrder = <T>(list: readonly T[], at: (item: T) => string): T[] =>
  list.toSorted((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));

/**
 * State stored by an earlier version, brought to this one; null when it cannot be. Version 1
 * kept everything this one does (its commits, comments, push, merge and ids) but had no review
 * of the viewer's before the demo opened: one is added, oldest of the viewer's, unless the
 * viewer already reviewed. Its push recorded a review of the viewer's dated before the push, after
 * any they submitted: reviews and timeline are put in time order, so the latest review is the
 * one submitted last.
 */
const migrated = (data: DemoState, repo: DemoRepository): DemoState | null => {
  if (data.version === STATE_VERSION) return data;
  if (data.version !== 1) return null;
  const seeded = !data.submitted.some((review) => review.login === VIEWER);
  return {
    ...data,
    version: STATE_VERSION,
    timeline: inTimeOrder(
      [...(seeded ? [viewerReviewEvent()] : []), ...data.timeline],
      (event) => event.at,
    ),
    submitted: inTimeOrder(
      [...(seeded ? [viewerReviewOf(repo)] : []), ...data.submitted],
      (review) => review.submittedAt,
    ),
  };
};

/** The change as first opened: its reviewers' threads, its author's note, one approval. */
const initialState = (repo: DemoRepository): DemoState => ({
  version: STATE_VERSION,
  pushed: false,
  ids: 0,
  description: DESCRIPTION,
  threads: [
    seededThread(
      repo,
      THREAD_IDS.ttlClamp,
      "src/cache/ttlStore.ts",
      THREAD_LINES.ttlClamp,
      false,
      seededComment(
        "demo-comment-ttl-clamp",
        REVIEWER_MAYA,
        "If a token already expired due to clock skew (`verified.expiresAtMs - nowMs < 0`), `Math.min` passes a negative TTL through. Should we clamp non-positive values to `0` here?\n\n```suggestion\n  if (!Number.isFinite(candidate) || candidate <= 0) return 0;\n  return Math.min(candidate, MAX_TTL_MS);\n```",
        "2026-11-18T11:05:00Z",
        [{ content: "THUMBS_UP", count: 1, viewerHasReacted: false }],
      ),
    ),
    seededThread(
      repo,
      THREAD_IDS.cacheHit,
      "src/auth/middleware.ts",
      THREAD_LINES.cacheHit,
      false,
      seededComment(
        "demo-comment-cache-hit",
        REVIEWER_SAMIR,
        "Nice how clean `authenticateRequest` reads after moving `verifySessionClaims` into `validator.ts`. Worth double-checking that `readCached` evicts expired entries eagerly.",
        "2026-11-18T11:12:00Z",
      ),
    ),
    seededThread(
      repo,
      THREAD_IDS.skew,
      "src/auth/validator.ts",
      THREAD_LINES.skew,
      true,
      seededComment(
        "demo-comment-skew",
        REVIEWER_SAMIR,
        "Confirmed the clock skew budget stayed `15_000` during the move from `middleware.ts`.",
        "2026-11-18T11:00:00Z",
      ),
    ),
  ],
  conversation: [
    {
      id: "demo-conversation-welcome",
      databaseId: null,
      author: AUTHOR,
      body: "Ready for review! Try stepping through the 3 commits (`[` / `]`), inspecting the `[MOVED]` validator function, then simulating my push from the tour to watch untouched files stay reviewed.",
      createdAt: "2026-11-18T10:45:00Z",
      viewerCanUpdate: false,
      viewerCanDelete: false,
      url: null,
      reactions: [{ content: "ROCKET", count: 2, viewerHasReacted: false }],
    },
  ],
  timeline: [
    {
      type: "review",
      id: "demo-review-samir",
      at: "2026-11-18T11:14:00Z",
      actor: REVIEWER_SAMIR,
      state: "APPROVED",
      body: "",
      url: null,
      commentCount: 0,
      viewerCanUpdate: false,
    },
    viewerReviewEvent(),
  ],
  pending: null,
  submitted: [
    {
      login: REVIEWER_SAMIR,
      oid: repo.initialHead,
      submittedAt: "2026-11-18T11:14:00Z",
      state: "APPROVED",
    },
    viewerReviewOf(repo),
  ],
  requested: [REVIEWER_MAYA],
  assigned: [],
  baseChanges: [],
  merged: null,
  updatedAt: "2026-11-18T11:14:00Z",
});

export interface DemoProviderOptions {
  /** The current time, as an ISO instant. */
  readonly now?: () => string;
}

/** The demo's active change: the highest-numbered one with stored state, else the first. */
const activeNumber = (): number =>
  Math.max(DEMO_NUMBER, ...localChangeNumbers(DEMO_PROVIDER, DEMO_NAME));

/** The demo's change `number`, opened: its operations, its review writes, and what its source adds. */
const openDemoChange = async (number: number, now: () => string): Promise<LocalSource> => {
  const repo = await demoRepository();
  const git = (args: readonly string[]): Promise<string> =>
    gitText(["-C", repo.dir, ...args]).then((out) => out.trim());
  const capabilities = DEMO_COLUMN;
  const kept = openLocalChangeState<DemoState | null>(DEMO_PROVIDER, DEMO_NAME, number, () => ({
    data: null,
    refs: {},
  }));
  /** The stored state, brought to this version, or the first version's when none can be. */
  const loaded = (): DemoState => {
    const data = kept.read().data;
    return (data !== null ? migrated(data, repo) : null) ?? initialState(repo);
  };
  let state = loaded();

  /**
   * The one way the change's state is written: `work` runs its steps on the state in memory and
   * answers its answer and the refs it moves (none given: where they stand), then the state is
   * stored with those refs as one transaction. A write that fails before it committed undoes
   * what it changed in memory; one the store reports committed keeps it.
   */
  const store = async <R>(
    work: () => Promise<{ answer: R; refs?: Readonly<Record<string, string>> }>,
  ): Promise<R> => {
    const before = structuredClone(state);
    try {
      const { answer, refs } = await work();
      const data = structuredClone(state);
      await kept.transact((current) => ({ data, refs: refs ?? current.refs }));
      return answer;
    } catch (error) {
      if (!committedInLocalState(error)) state = before;
      throw error;
    }
  };
  /** `work`'s answer, once the change's state is stored, its refs where they stand. */
  const persisted = <R>(work: () => Promise<R>): Promise<R> =>
    store(async () => ({ answer: await work() }));
  const touch = (): void => {
    state.updatedAt = now();
  };
  const nextId = (kind: string): string => `demo-${kind}-${++state.ids}`;

  const comment = (body: string, pending = false): ReviewCommentPayload => ({
    id: nextId("comment"),
    databaseId: null,
    author: VIEWER,
    body,
    createdAt: now(),
    pending,
    viewerCanUpdate: true,
    viewerCanDelete: true,
    url: null,
    reactions: [],
  });

  const head = (): string => (state.pushed ? repo.pushedHead : repo.initialHead);
  /** The commit `tip`'s diff is read against: its merge base with `main`, which never moves. */
  const diffBaseOf = (tip: string): Promise<string> => git(["merge-base", repo.main, tip]);
  const commits = async (tip: string): Promise<string[]> => {
    const out = await git(["rev-list", "--reverse", tip, "--not", repo.main]);
    return out === "" ? [] : out.split("\n");
  };
  const changedBetween = async (from: string, to: string, path: string): Promise<boolean> =>
    (await git(["diff", "--name-only", from, to, "--", path])) !== "";

  const threadAt = (at: string, input: NewComment): Omit<ReviewThreadPayload, "comments"> => {
    const line = input.subjectType === "LINE" ? input : null;
    return {
      id: nextId("thread"),
      path: input.path,
      subjectType: input.subjectType,
      line: line?.line ?? null,
      startLine: line?.startLine ?? null,
      originalLine: line?.line ?? null,
      originalStartLine: line?.startLine ?? null,
      originalCommit: at,
      commit: at,
      diffHunk: "",
      side: line?.side ?? "RIGHT",
      startSide: line?.startLine === undefined ? null : (line.startSide ?? line.side),
      isResolved: false,
      isOutdated: false,
      viewerCanResolve: true,
      viewerCanUnresolve: false,
      commentsTruncated: false,
    };
  };
  const pushThread = (at: string, input: NewComment, unpublished: boolean): string => {
    const root = comment(input.body, unpublished);
    state.threads.push({ ...threadAt(at, input), comments: [root] });
    return root.id;
  };
  const startPending = (body = ""): PendingReviewPayload => {
    if (state.pending) throw new ReviewAlreadyPendingError("A review is already pending here.");
    state.pending = { id: nextId("review"), body };
    return state.pending;
  };
  const pendingNamed = (reviewId: string): PendingReviewPayload => {
    if (state.pending?.id !== reviewId) throw new Error(`no pending review ${reviewId}`);
    return state.pending;
  };
  const reviewComment = (commentId: string): ReviewCommentPayload => {
    const found = state.threads.flatMap((t) => t.comments).find((c) => c.id === commentId);
    if (!found) throw new Error(`no comment ${commentId}`);
    return found;
  };
  const conversationComment = (commentId: string): ConversationCommentPayload => {
    const found = state.conversation.find((c) => c.id === commentId);
    if (!found) throw new Error(`no conversation comment ${commentId}`);
    return found;
  };
  const resolving = (threadId: string, resolved: boolean): void => {
    const thread = state.threads.find((t) => t.id === threadId);
    if (!thread) throw new Error(`no thread ${threadId}`);
    thread.isResolved = resolved;
    thread.viewerCanResolve = !resolved;
    thread.viewerCanUnresolve = resolved;
  };
  const toggled = (list: string[], login: string, on: boolean): string[] => [
    ...list.filter((item) => item !== login),
    ...(on ? [login] : []),
  ];

  /** Refuses `input` at `at` unless `at` is a commit of the change and its diff shows the line. */
  const place = async (at: string, input: NewComment): Promise<void> => {
    if (!(await commits(head())).includes(at)) {
      throw new Error(`${at} is not a commit of the demo's change`);
    }
    if (input.subjectType !== "LINE") return;
    const base = await git(["merge-base", repo.main, at]);
    const patch = await git(["diff", "-U3", base, at, "--", input.path]);
    const anchors = [
      { side: input.side, line: input.line },
      ...(input.startLine === undefined
        ? []
        : [{ side: input.startSide ?? input.side, line: input.startLine }]),
    ];
    if (!anchors.every((anchor) => shownIn(patch, anchor))) {
      throw new LineOutsideDiffError(
        input,
        "This line isn't in the change's diff: comments go on changed lines and the lines around them.",
      );
    }
  };

  /**
   * The review state at head `tip`: each reviewer's latest verdict (stale once given at another
   * commit), and those asked since: a request supersedes the reviewer's verdict.
   */
  const reviewAt = (tip: string): ChangeReview => {
    const latest = new Map(
      state.submitted
        .filter((review) => !state.requested.includes(review.login))
        .map((review) => [review.login, review]),
    );
    const verdicts = [...latest.values()];
    const by = (verdict: ReviewEventState): string[] =>
      verdicts.filter((review) => review.state === verdict).map((review) => review.login);
    const newest = state.submitted.filter((review) => latest.get(review.login) === review).at(-1);
    const approvedBy = by("APPROVED");
    const changesRequestedBy = by("CHANGES_REQUESTED");
    const commentedBy = by("COMMENTED");
    const awaiting = state.requested;
    return {
      ...noReviews(),
      decision:
        changesRequestedBy.length > 0
          ? "changes_requested"
          : approvedBy.length > 0
            ? "approved"
            : commentedBy.length > 0
              ? "commented"
              : awaiting.length > 0
                ? "requested"
                : "none",
      approvedBy,
      changesRequestedBy,
      commentedBy,
      awaiting: [...awaiting],
      latest:
        newest === undefined
          ? null
          : {
              login: newest.login,
              state: newest.state,
              submittedAt: newest.submittedAt,
              stale: newest.oid !== tip,
            },
      reviewers: [
        ...awaiting.map((login) => ({
          login,
          state: "REQUESTED" as const,
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        })),
        ...verdicts.map((review) => ({
          login: review.login,
          state: review.state,
          reviewedCommitOid: review.oid,
          stale: review.oid !== tip,
          submittedAt: review.submittedAt,
        })),
      ],
    };
  };

  const open = async (): Promise<Change> => {
    const tip = head();
    let additions = 0;
    let deletions = 0;
    const numstat = await git(["diff", "--numstat", `${repo.main}...${tip}`]);
    const files = numstat === "" ? [] : numstat.split("\n");
    for (const line of files) {
      const [added = "0", deleted = "0"] = line.split("\t");
      additions += Number(added) || 0;
      deletions += Number(deleted) || 0;
    }
    return {
      id: `demo-change-${number}`,
      number,
      title: TITLE,
      body: state.description,
      // No site to link to: the demo's change has no page.
      url: null,
      author: { login: AUTHOR },
      state: state.merged === null ? "open" : "merged",
      baseBranch: BASE_BRANCH,
      headBranch: HEAD_BRANCH,
      head: tip,
      commits: (await commits(tip)).map((oid) => ({ oid })),
      additions,
      deletions,
      changedFiles: files.length,
      updatedAt: state.updatedAt,
      checks: { overall: "none", checks: [] },
      review: reviewAt(tip),
      lifecycle: {
        merged:
          state.merged === null
            ? null
            : {
                by: VIEWER,
                at: state.merged.at,
                // Recorded only: the demo made no merge commit.
                commitOid: null,
                into: BASE_BRANCH,
              },
        closedAt: null,
      },
      assignees: state.assigned.map((login) => ({ login })),
    };
  };

  /** Each of the change's commits, with no checks: no CI runs here. */
  const noChecks = async (): Promise<Map<string, CommitCheck[] | null>> =>
    new Map((await commits(head())).map((oid) => [oid, null] as const));

  const operations: ChangeOperations = {
    capabilities,
    open,
    diffBase: async ({ head: tip }) => {
      try {
        return await diffBaseOf(tip);
      } catch {
        return null;
      }
    },
    threads: async () => {
      const tip = head();
      const read: ReviewThreadPayload[] = [];
      for (const thread of structuredClone(state.threads)) {
        // Outdated once its file changed between the commit it was written at and head.
        const at = thread.originalCommit ?? tip;
        const outdated = at !== tip && (await changedBetween(at, tip, thread.path));
        read.push({ ...thread, isOutdated: outdated, commit: outdated ? at : tip });
      }
      return read;
    },
    conversation: async () => structuredClone(state.conversation),
    postComment: (at, input) =>
      persisted(async () => {
        await place(at, input);
        touch();
        return pushThread(at, input, false);
      }),
    reply: (threadId, body) =>
      persisted(async () => {
        const thread = state.threads.find((candidate) => candidate.id === threadId);
        if (!thread) throw new ThreadNotOnChangeError(threadId);
        // A reply joins the viewer's pending review when there is one; else it is published.
        thread.comments.push(comment(body, state.pending !== null));
        if (state.pending === null) touch();
      }),
    postConversationComment: (body) =>
      persisted(async () => {
        const { pending: _pending, ...rest } = comment(body);
        state.conversation.push(rest);
        touch();
      }),
    editComment: (commentId, body) =>
      persisted(async () => {
        reviewComment(commentId).body = body;
        touch();
      }),
    deleteComment: (commentId) =>
      persisted(async () => {
        const thread = state.threads.find((t) => t.comments.some((c) => c.id === commentId));
        if (!thread) throw new Error(`no comment ${commentId}`);
        thread.comments = thread.comments.filter((c) => c.id !== commentId);
        // A thread without comments is gone.
        if (thread.comments.length === 0) state.threads.splice(state.threads.indexOf(thread), 1);
        touch();
      }),
    resolveThread: (threadId) =>
      persisted(async () => {
        resolving(threadId, true);
        touch();
      }),
    unresolveThread: (threadId) =>
      persisted(async () => {
        resolving(threadId, false);
        touch();
      }),
    react: (commentId, content, on) =>
      persisted(async () => {
        const target =
          state.conversation.find((c) => c.id === commentId) ?? reviewComment(commentId);
        const existing = target.reactions.find((group) => group.content === content);
        const others = target.reactions.filter((group) => group.content !== content);
        const count = (existing?.count ?? 0) - (existing?.viewerHasReacted ? 1 : 0) + (on ? 1 : 0);
        target.reactions =
          count > 0 ? [...others, { content, count, viewerHasReacted: on }] : others;
        touch();
      }),
    editConversationComment: (commentId, body) =>
      persisted(async () => {
        conversationComment(commentId).body = body;
        touch();
      }),
    deleteConversationComment: (commentId) =>
      persisted(async () => {
        state.conversation.splice(state.conversation.indexOf(conversationComment(commentId)), 1);
        touch();
      }),
    description: async () => state.description,
    setDescription: (body) =>
      persisted(async () => {
        state.description = body;
        touch();
      }),
    timeline: async () => structuredClone(state.timeline),
    pendingReview: async () => (state.pending === null ? null : { ...state.pending }),
    startReview: ({ body, comments = [] }) =>
      persisted(async () => {
        const tip = head();
        // All or nothing: every comment is placed before the review starts.
        for (const input of comments) await place(tip, input);
        const review = startPending(body);
        for (const input of comments) pushThread(tip, input, true);
        return review.id;
      }),
    startReviewAt: (at, input) =>
      persisted(async () => {
        await place(at, input);
        const review = startPending();
        pushThread(at, input, true);
        return review.id;
      }),
    addToReview: (reviewId, input) =>
      persisted(async () => {
        pendingNamed(reviewId);
        await place(head(), input);
        pushThread(head(), input, true);
      }),
    addToReviewAt: (reviewId, at, input) =>
      persisted(async () => {
        pendingNamed(reviewId);
        await place(at, input);
        pushThread(at, input, true);
      }),
    setReviewBody: (reviewId, body) =>
      persisted(async () => {
        const published = state.timeline.find(
          (event): event is TimelineReviewEvent => event.type === "review" && event.id === reviewId,
        );
        if (published) published.body = body;
        else pendingNamed(reviewId).body = body;
      }),
    submitReview: (reviewId, event, given) => persisted(async () => submit(reviewId, event, given)),
    discardReview: (reviewId) =>
      persisted(async () => {
        pendingNamed(reviewId);
        discard();
      }),
    requestReview: (login) =>
      persisted(async () => {
        state.requested = toggled(state.requested, login, true);
        touch();
      }),
    withdrawReviewRequest: (login) =>
      persisted(async () => {
        state.requested = toggled(state.requested, login, false);
        touch();
      }),
    assign: (login) =>
      persisted(async () => {
        state.assigned = toggled(state.assigned, login, true);
        touch();
      }),
    unassign: (login) =>
      persisted(async () => {
        state.assigned = toggled(state.assigned, login, false);
        touch();
      }),
    // The change's own people: there is no directory beyond them.
    mentionable: async (query) =>
      [...new Set([AUTHOR, REVIEWER_MAYA, REVIEWER_SAMIR, VIEWER, ...state.assigned])]
        .filter((login) => login.toLowerCase().includes(query.toLowerCase()))
        .map((login) => ({ login })),
    // The viewer's newest review, or one by another of their logins (`by` names it).
    lastReview: async (others) => {
      const mine = state.submitted.findLast(
        (review) => review.login === VIEWER || others.includes(review.login),
      );
      return {
        login: VIEWER,
        review:
          mine === undefined
            ? null
            : {
                oid: mine.oid,
                submittedAt: mine.submittedAt,
                state: mine.state,
                ...(mine.login === VIEWER ? {} : { by: mine.login }),
              },
        reviewCommits: [...new Set(state.submitted.map((review) => review.oid))],
        reviewCommitsBefore: null,
        baseChanges: structuredClone(state.baseChanges),
        baseTip: repo.main,
      };
    },
    olderReviewCommits: async () => ({ commits: [], before: null }),
    // The same facts as an open, in the poller's shape; the demo has no review rules.
    status: async () => {
      const opened = await open();
      const { hostDecision: _none, ...review } = opened.review;
      return {
        headOid: opened.head,
        updatedAt: opened.updatedAt,
        checks: opened.checks,
        review: { ...review, githubDecision: null },
        lifecycle: opened.lifecycle,
        prState: opened.state === "merged" ? "MERGED" : "OPEN",
        title: opened.title,
        assignees: opened.assignees,
        baseRefName: opened.baseBranch,
      };
    },
    viewedFiles: async () => {
      requireCapability(capabilities, "reviewedFiles");
      return {};
    },
    markViewed: async () => {
      requireCapability(capabilities, "reviewedFiles");
    },
    // The demo has no merge box: it merges through its own `merge` operation.
    mergeGate: async () => {
      requireCapability(capabilities, "merge");
      throw new Error("unreachable: the demo has no merge box");
    },
    // The demo's change never moves.
    relocate: async () => ({ repo: repo.dir, number }),
    merge: async () => {
      requireCapability(capabilities, "merge");
      throw new Error("unreachable: the demo has no merge box");
    },
    mergeResult: async () => {
      requireCapability(capabilities, "merge");
      return { kind: "not_found" };
    },
    mergeSetLayers: async () => [],
    branchHead: async (branch) =>
      branch === BASE_BRANCH ? repo.main : branch === HEAD_BRANCH ? head() : null,
    deleteBranch: async () => {
      requireCapability(capabilities, "merge");
    },
    enableAutoMerge: async () => {
      requireCapability(capabilities, "autoMerge");
      throw new Error("unreachable: the demo has no auto-merge");
    },
    disableAutoMerge: async () => {
      requireCapability(capabilities, "autoMerge");
    },
    dequeue: async () => {
      requireCapability(capabilities, "mergeQueue");
    },
    updateBranch: async () => {
      requireCapability(capabilities, "updateFromBase");
    },
    rebaseStackLayer: async () => {
      requireCapability(capabilities, "nativeStacks");
    },
    // The demo's viewer, with no account behind it.
    viewer: async () => VIEWER,
    commitChecks: noChecks,
    commitChecksFirstPage: async () => ({ checks: await noChecks(), cursor: null }),
    moreCommitChecks: async (firstPage) => new Map(firstPage),
    checkAnnotations: async () => {
      requireCapability(capabilities, "ciAnnotations");
      throw new Error("unreachable: the demo has no CI annotations");
    },
    queueExists: async () => {
      requireCapability(capabilities, "mergeQueue");
      return false;
    },
  };

  /** Publishes pending review `reviewId` with `event`'s verdict: the viewer's newest review. */
  const submit = (
    reviewId: string,
    event: SubmitEvent,
    given: string | undefined,
  ): { state: string } => {
    const review = pendingNamed(reviewId);
    const body = given ?? review.body;
    const published = state.threads.flatMap((t) => t.comments).filter((c) => c.pending);
    // An approval needs nothing in it; any other verdict says something.
    if (event !== "APPROVE" && body === "" && published.length === 0) {
      throw new EmptyReviewError("An empty review can't be submitted.");
    }
    for (const item of published) item.pending = false;
    const verdict = VERDICTS[event];
    const at = now();
    state.submitted.push({ login: VIEWER, oid: head(), submittedAt: at, state: verdict });
    state.requested = toggled(state.requested, VIEWER, false);
    state.timeline.push({
      type: "review",
      id: review.id,
      at,
      actor: VIEWER,
      state: verdict,
      body,
      url: null,
      commentCount: published.length,
      viewerCanUpdate: true,
    });
    state.pending = null;
    touch();
    return { state: verdict };
  };
  /** Drops the viewer's pending review and its comments. */
  const discard = (): void => {
    for (const thread of state.threads) {
      thread.comments = thread.comments.filter((c) => !c.pending);
    }
    state.threads = state.threads.filter((t) => t.comments.length > 0);
    state.pending = null;
  };

  /** Each pending-review request as one operation of the change's state. */
  const reviewWrites: LocalReviewWrites = {
    addComment: (input, at) =>
      persisted(async () => {
        if (state.pending === null) startPending();
        await place(at ?? head(), input);
        pushThread(at ?? head(), input, true);
      }),
    setPendingBody: (body) =>
      persisted(async () => {
        if (state.pending === null) {
          if (body !== "") startPending(body);
        } else {
          state.pending.body = body;
        }
      }),
    submitPending: (event, body) =>
      persisted(async () => submit((state.pending ?? startPending()).id, event, body)),
    discardPending: () =>
      persisted(async () => {
        if (state.pending !== null) discard();
      }),
  };

  // Every commit the demo shows, and the change's own refs, into the change's repository.
  const fetchAll = (): Promise<string> =>
    fetchLocalRepository(DEMO_PROVIDER, DEMO_NAME, number, [
      "+refs/demo/*:refs/demo/*",
      `+${localChangeRefPrefix(number)}*:refs/local-change/*`,
    ]);

  return {
    provider: "local",
    operations,
    reviewWrites,
    declared: {
      // The author rebases the change onto `main` and lands a fix for a review comment. The
      // viewer's review of the first version (seeded, or one they submitted) is what "since my
      // review" reads; the push adds no review of anyone's.
      push: () =>
        store(async () => {
          // Sent from a window that had not seen the merge or the push: refused, so it never
          // reports a version that was not made. The same push sent again under its operation id
          // is answered from that id's record before it reaches here.
          const refused = pushRefusal(state);
          if (refused !== null) throw new OperationRefusedError(PUSH_REFUSED[refused]);
          state.pushed = true;
          state.baseChanges.push({ kind: "force-push", at: PUSHED_AT, before: repo.initialHead });
          touch();
          return { answer: undefined };
        }),
      // The change recorded as merged into `main`, in its state alone: the demo's fake merge
      // makes no commit and moves no ref, so its head, base and diff read as they did.
      merge: () =>
        store(async () => {
          if (state.merged !== null) return { answer: undefined };
          const at = now();
          state.merged = { at };
          state.timeline.push({
            type: "merged",
            id: nextId("merged"),
            at,
            actor: VIEWER,
            mergeRefName: BASE_BRANCH,
            commit: null,
          });
          touch();
          return { answer: undefined };
        }),
      // A new change in this one's place, as first opened, published whole in one step: from
      // then on it is the active one, and it records this change and the reset's operation id,
      // which a lookup of the reset reads. This change is left as it is; anything still naming it
      // names one the provider no longer serves, and is refused.
      reset: async () => {
        const op = runningOperation();
        const replacedBy = await publishLocalChange(
          DEMO_PROVIDER,
          DEMO_NAME,
          { ...initialState(repo), updatedAt: now() },
          { number, ...(op === undefined ? {} : { op }) },
        );
        return { replacedBy };
      },
    },
    sessionFields: async (): Promise<DemoTourPayload> => ({
      pushed: state.pushed,
      merged: state.merged !== null,
      pushRefusal: pushRefusal(state),
      targets: DEMO_TARGETS,
    }),
    recover: async () => {
      await kept.recover();
      state = loaded();
    },
    fetch: async (dir, opened) => {
      const fetched = await fetchAll();
      if (fetched !== dir) throw new Error(`${dir} is not the demo change's repository`);
      const base = await diffBaseOf(opened.head);
      const listed = await git(["rev-list", "--reverse", opened.head, "--not", base]);
      return {
        head: opened.head,
        base,
        baseIsMergeBase: true,
        history: "full",
        commits: listed === "" ? [] : listed.split("\n").map((oid) => ({ oid })),
      };
    },
    fetchCommit: async (dir, oid) => {
      await fetchAll();
      return gitText(["-C", dir, "cat-file", "-e", `${oid}^{commit}`]).then(
        () => true,
        () => false,
      );
    },
  };
};

/** The demo registered as a server takes it: its one change, offered on the landing page. */
export const demoRegistration = (options: DemoProviderOptions = {}): LocalProviderRegistration => {
  const now = options.now ?? (() => new Date().toISOString());
  return {
    label: "Demo",
    capabilities: DEMO_COLUMN,
    declares: DEMO_OPERATIONS,
    viewer: VIEWER,
    lookup: async (name, number) =>
      name === DEMO_NAME && number === activeNumber()
        ? {
            display: { owner: "demo", repo: "auth-gateway" },
            open: () => openDemoChange(number, now),
          }
        : null,
    offers: async () => [{ name: DEMO_NAME, number: activeNumber(), title: TITLE, tour: true }],
  };
};
