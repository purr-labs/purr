// The demo provider: one active change per scenario (`demo:local:<name>-<version>#<n>`, named by
// `demoChangeName`), each served from a repository on the user's machine built from its scenario
// (`scenarios.ts`, `repository.ts`), its review kept in its durable provider state
// (`local/state.ts`). Scenarios are independent: each has its own name, origin, state, active
// number and reset. It holds no account, token or transport; its git runs under the launcher's
// local policy.
//
// A scenario's repository exists for its one change, so the change's base and head are its own state:
// `main` and the head are recorded there, never moved as branches. Every commit the demo can show
// is pinned outside the change's ref prefix, so a review's commits stay fetchable whatever the
// change does. It declares three operations: `push` (its author rebases the change onto `main`
// and lands a fix), `merge` (the change recorded as merged, in its state alone: no commit is made
// and no ref moves) and `reset` (a new change, as first opened, in place of this one: see `reset`).
//
// A scenario's active change is the highest-numbered one with stored state, and the provider serves no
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
  type DemoTourPlace,
  type PendingReviewPayload,
  type ProviderCapabilities,
  type ReactionGroup,
  type ReviewCommentPayload,
  type ReviewEventState,
  type ReviewThreadPayload,
  type SubmitEvent,
  type TimelineEventPayload,
  type TimelineReviewEvent,
} from "@purr/api-types";
import { createHash } from "node:crypto";
import { gitText } from "../../git.ts";
import { runningOperation } from "../../operations.ts";
import { requireCapability } from "../capabilities.ts";
import type { LocalChangeOffer, LocalProviderRegistration } from "../dispatch.ts";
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
  type ArtifactSelection,
  type ProviderArtifact,
  type ProviderArtifactVersion,
} from "../operations.ts";
import { createDemoDependencyInsight } from "./dependencySample.ts";
import { demoRepository, shownIn, type DemoRepository } from "./repository.ts";
import {
  discoverDemoScenarios,
  demoScenariosDir,
  type DemoArtifact,
  type DemoArtifactVersion,
  type DemoPlace,
  type DemoScenario,
  type DemoSeededComment,
} from "./scenarios.ts";

/** Who views every scenario: "you" on its rows. */
export const VIEWER = "you";

/** A scenario's first change number, before any reset. */
export const DEMO_NUMBER = 1;

/**
 * The demo's column: reviews batch and comments take reactions. Nothing else a GitHub host
 * offers is here: no merge box (the demo merges through its own `merge` operation), Viewed
 * flags, queues, auto-merge, stacks, CI annotations, branch updates, drafts, uploads, review
 * requests, assignees, review edits, per-commit checks or people. It does read PR artifacts,
 * which a scenario writes.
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
  draftEdits: false,
  closeReopen: false,
  attachments: false,
  reviewRequests: false,
  assignees: false,
  reviewEdits: false,
  commitChecks: false,
  people: false,
  artifacts: true,
};

/**
 * Bumped when the stored state's shape changes. It is part of every change's name
 * (`demoChangeName`), so a bump names new changes and leaves the old ones' state as it was.
 */
const STATE_VERSION = 3;

/**
 * The name `scenario`'s change goes by in its locators (`demo:local:<name>#<n>`): the scenario's
 * declared name, versioned by what its stored review depends on (`DemoScenario.reviewKey`), the
 * viewer and the state's shape. Content that makes other commits or seeds other threads is
 * another change under another name: the old one is no longer served, and everything written to
 * it (its state, marks, notes, drafts) stays as it was, never mixed with the new content.
 * Changes to the scenario's other metadata, its formatting or stray files keep the name.
 */
export const demoChangeName = (scenario: DemoScenario): string =>
  `${scenario.change.name}-${createHash("sha256")
    .update(`${STATE_VERSION}\0${VIEWER}\0${scenario.reviewKey}`)
    .digest("hex")
    .slice(0, 12)}`;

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

/** A seeded comment's reactions, none of them the viewer's. */
const reactionsOf = (comment: DemoSeededComment): ReactionGroup[] =>
  comment.reactions.map(({ content, count }) => ({ content, count, viewerHasReacted: false }));

/** A published comment someone left before the viewer arrived. */
const seededComment = (comment: DemoSeededComment): ReviewCommentPayload => ({
  id: comment.id,
  databaseId: null,
  author: comment.author,
  body: comment.body,
  createdAt: comment.at,
  pending: false,
  viewerCanUpdate: false,
  viewerCanDelete: false,
  url: null,
  reactions: reactionsOf(comment),
});

/** A thread on the change's first version, as the scenario seeds it. */
const seededThread = (
  repo: DemoRepository,
  thread: DemoScenario["threads"][number],
): ReviewThreadPayload => ({
  id: thread.id,
  path: thread.path,
  subjectType: "LINE",
  line: thread.line,
  startLine: null,
  originalLine: thread.line,
  originalStartLine: null,
  originalCommit: repo.initialHead,
  commit: repo.initialHead,
  diffHunk: "",
  side: "RIGHT",
  startSide: null,
  isResolved: thread.resolved,
  isOutdated: false,
  viewerCanResolve: !thread.resolved,
  viewerCanUnresolve: thread.resolved,
  commentsTruncated: false,
  comments: [seededComment(thread.comment)],
});

/**
 * The viewer reviewed the first version before the demo opens: what "since my review" reads from
 * once the author pushes. It is the oldest of the viewer's reviews, so every review they submit
 * is newer and stands over it.
 */
const viewerReviewEvent = (scenario: DemoScenario): TimelineEventPayload => ({
  type: "review",
  id: "demo-review-viewer",
  at: scenario.viewerReviewedAt,
  actor: VIEWER,
  state: "COMMENTED",
  body: "",
  url: null,
  commentCount: 0,
  viewerCanUpdate: true,
});

/** `list` in time order (`at`), stable: entries of one instant keep their order. */
const inTimeOrder = <T>(list: readonly T[], at: (item: T) => string): T[] =>
  list.toSorted((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));

/**
 * The change as first opened: its reviewers' threads and reviews, its conversation, and the
 * viewer's review of this first version, all as the scenario seeds them.
 */
const initialState = (scenario: DemoScenario, repo: DemoRepository): DemoState => {
  const submitted: Submitted[] = inTimeOrder(
    [
      ...scenario.reviews.map((review) => ({
        login: review.author,
        oid: repo.initialHead,
        submittedAt: review.at,
        state: review.state,
      })),
      {
        login: VIEWER,
        oid: repo.initialHead,
        submittedAt: scenario.viewerReviewedAt,
        state: "COMMENTED" as const,
      },
    ],
    (review) => review.submittedAt,
  );
  return {
    version: STATE_VERSION,
    pushed: false,
    ids: 0,
    description: scenario.change.description,
    threads: scenario.threads.map((thread) => seededThread(repo, thread)),
    conversation: scenario.conversation.map((comment) => ({
      id: comment.id,
      databaseId: null,
      author: comment.author,
      body: comment.body,
      createdAt: comment.at,
      viewerCanUpdate: false,
      viewerCanDelete: false,
      url: null,
      reactions: reactionsOf(comment),
    })),
    timeline: inTimeOrder(
      [
        ...scenario.reviews.map((review): TimelineEventPayload => ({
          type: "review",
          id: review.id,
          at: review.at,
          actor: review.author,
          state: review.state,
          body: "",
          url: null,
          commentCount: 0,
          viewerCanUpdate: false,
        })),
        viewerReviewEvent(scenario),
      ],
      (event) => event.at,
    ),
    pending: null,
    submitted,
    requested: [...scenario.requested],
    assigned: [],
    baseChanges: [],
    merged: null,
    updatedAt:
      submitted.filter((review) => review.login !== VIEWER).at(-1)?.submittedAt ??
      scenario.viewerReviewedAt,
  };
};

/** A place as the tour reads it: its file and line. */
const placeOf = ({ path, line }: DemoPlace): DemoTourPlace => ({ path, line });

/** A place the tour reads with its symbol: where the symbol starts on its line. */
const symbolPlaceOf = (place: DemoPlace): DemoTourPlace & { column: number; symbol: string } => ({
  ...placeOf(place),
  column: place.column,
  symbol: place.symbol ?? "",
});

/** What the session carries of the scenario for its tour: which one, its places, its names. */
const tourOf = (
  scenario: DemoScenario,
): Omit<DemoTourPayload, "pushed" | "merged" | "pushRefusal"> => {
  const { targets } = scenario;
  return {
    scenario: { id: scenario.id, language: scenario.language },
    targets: {
      movedSource: placeOf(targets.movedSource),
      movedTarget: {
        ...placeOf(targets.movedTarget),
        symbol: targets.movedTarget.symbol ?? "",
        endLine: targets.movedTarget.endLine ?? targets.movedTarget.line,
      },
      valueFlow: symbolPlaceOf(targets.valueFlow),
      inboxThreads: scenario.inboxThreads,
      behaviorChange: {
        ...placeOf(targets.behaviorChange),
        endLine: targets.behaviorChange.endLine ?? targets.behaviorChange.line,
      },
      docs: placeOf(targets.docs),
      dependency: placeOf(targets.dependency),
      fix: placeOf(targets.fix),
      definition: targets.definition === null ? null : symbolPlaceOf(targets.definition),
    },
    names: scenario.names,
  };
};

export interface DemoProviderOptions {
  /** The current time, as an ISO instant. */
  readonly now?: () => string;
  /** Where the scenarios are read from (`demoScenariosDir`, when not given). */
  readonly scenariosDir?: string;
}

/** The commit a version is for, among the change's commits (oldest first); null: the whole PR. */
const commitOidOf = (version: DemoArtifactVersion, oids: readonly string[]): string | null =>
  version.commit === null ? null : (oids[version.commit] ?? null);

/**
 * The version `selection` reads, by GitHub's rule: all asks the last; a commit asks the last
 * version made for it, else the last made for no commit, else nothing.
 */
const selectedVersion = (
  artifact: DemoArtifact,
  selection: ArtifactSelection,
  oids: readonly string[],
): number | null => {
  const last = artifact.versions.length - 1;
  if (selection === "all") return last;
  const oidAt = (index: number): string | null => {
    const version = artifact.versions[index];
    return version === undefined ? null : commitOidOf(version, oids);
  };
  const indexes = artifact.versions.map((_, index) => index);
  return (
    indexes.findLast((index) => oidAt(index) === selection.commit) ??
    indexes.findLast((index) => artifact.versions[index]?.commit === null) ??
    null
  );
};

/** The artifact as of its version at `index`. */
const artifactOf = (
  artifact: DemoArtifact,
  index: number,
  oids: readonly string[],
): ProviderArtifact => {
  const first = artifact.versions[0];
  const version = artifact.versions[index];
  if (first === undefined || version === undefined) throw new Error("no such artifact version");
  return {
    id: artifact.id,
    number: artifact.number,
    format: artifact.format,
    name: artifact.name,
    body: version.body,
    commitOid: commitOidOf(version, oids),
    creator: { login: first.author, isBot: false },
    updatedBy: { login: version.author, isBot: false },
    createdAt: first.at,
    updatedAt: version.at,
    webUrl: null,
  };
};

/** A scenario's active change: the highest-numbered one with stored state, else the first. */
const activeNumber = (scenario: DemoScenario): number =>
  Math.max(DEMO_NUMBER, ...localChangeNumbers(DEMO_PROVIDER, demoChangeName(scenario)));

/** `scenario`'s change `number`, opened: its operations, its review writes, and what its source adds. */
const openDemoChange = async (
  scenario: DemoScenario,
  number: number,
  now: () => string,
): Promise<LocalSource> => {
  const name = demoChangeName(scenario);
  const { author, change } = scenario;
  const repo = await demoRepository(scenario, name);
  const git = (args: readonly string[]): Promise<string> =>
    gitText(["-C", repo.dir, ...args]).then((out) => out.trim());
  const capabilities = DEMO_COLUMN;
  /** The scenario's other people: its reviewers, those asked, and those who commented. */
  const people = [
    ...scenario.reviews.map((review) => review.author),
    ...scenario.requested,
    ...scenario.threads.map((thread) => thread.comment.author),
    ...scenario.conversation.map((comment) => comment.author),
  ];
  const tour = tourOf(scenario);
  const kept = openLocalChangeState<DemoState | null>(DEMO_PROVIDER, name, number, () => ({
    data: null,
    refs: {},
  }));
  /**
   * The stored state, or the first version's when there is none. The change's name carries the
   * state's version, so state of another shape is never found here; if it is, it is refused
   * rather than replaced.
   */
  const loaded = (): DemoState => {
    const data = kept.read().data;
    if (data === null) return initialState(scenario, repo);
    if (data.version !== STATE_VERSION) {
      throw new Error(
        `the ${scenario.id} demo's stored state is version ${data.version}, not ${STATE_VERSION}`,
      );
    }
    return data;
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
        "This line isn't in git's own diff of the change: comments go on the lines it changes and the lines around them.",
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
      id: `demo-change-${name}-${number}`,
      number,
      title: change.title,
      body: state.description,
      // No site to link to: the demo's change has no page.
      url: null,
      author: { login: author },
      state: state.merged === null ? "open" : "merged",
      baseBranch: change.baseBranch,
      headBranch: change.headBranch,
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
                into: change.baseBranch,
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
    commentBody: async (kind, nodeId) => {
      if (kind === "conversation") return conversationComment(nodeId).body;
      if (kind === "review-comment") return reviewComment(nodeId).body;
      const published = state.timeline.find(
        (event): event is TimelineReviewEvent => event.type === "review" && event.id === nodeId,
      );
      return published ? published.body : pendingNamed(nodeId).body;
    },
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
    // The demo's column has no `draftEdits` or `closeReopen`: their routes refuse first.
    setDraft: async () => requireCapability(capabilities, "draftEdits"),
    setClosed: async () => requireCapability(capabilities, "closeReopen"),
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
      [...new Set([author, ...people, VIEWER, ...state.assigned])]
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
    artifactsPage: async (selection) => {
      requireCapability(capabilities, "artifacts");
      const oids = await commits(head());
      const items: ProviderArtifact[] = [];
      for (const artifact of scenario.artifacts) {
        const picked = selectedVersion(artifact, selection, oids);
        if (picked !== null) items.push(artifactOf(artifact, picked, oids));
      }
      return { kind: "page", items, hasNext: false, validator: null };
    },
    artifactHistoryPage: async (artifactNumber) => {
      requireCapability(capabilities, "artifacts");
      const artifact = scenario.artifacts.find((candidate) => candidate.number === artifactNumber);
      if (artifact === undefined) return { versions: [], hasNext: false };
      const oids = await commits(head());
      const versions = artifact.versions.map((version, index): ProviderArtifactVersion => ({
        version: index + 1,
        name: artifact.name,
        body: version.body,
        commitOid: commitOidOf(version, oids),
        createdAt: version.at,
        author: { login: version.author, isBot: false },
      }));
      return { versions: versions.toReversed(), hasNext: false };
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
      branch === change.baseBranch ? repo.main : branch === change.headBranch ? head() : null,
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
    rebaseStack: async () => {
      requireCapability(capabilities, "nativeStacks");
      return [];
    },
    stackedChange: async () => {
      requireCapability(capabilities, "nativeStacks");
      throw new Error("unreachable: the demo has no stack");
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
    fetchLocalRepository(DEMO_PROVIDER, name, number, [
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
          state.baseChanges.push({
            kind: "force-push",
            at: scenario.pushedAt,
            before: repo.initialHead,
          });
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
            mergeRefName: change.baseBranch,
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
          name,
          { ...initialState(scenario, repo), updatedAt: now() },
          { number, ...(op === undefined ? {} : { op }) },
        );
        return { replacedBy };
      },
    },
    sessionFields: async (): Promise<DemoTourPayload> => ({
      ...tour,
      pushed: state.pushed,
      merged: state.merged !== null,
      pushRefusal: pushRefusal(state),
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

/**
 * The demo registered as a server takes it: one provider serving every scenario found
 * (`discoverDemoScenarios`), each scenario's change offered on the landing page, TypeScript's
 * first. Scenarios are read once, on first use; one that fails to load is reported and left out,
 * and the others are still served.
 */
export const demoRegistration = (options: DemoProviderOptions = {}): LocalProviderRegistration => {
  const now = options.now ?? (() => new Date().toISOString());
  let found: Promise<readonly DemoScenario[]> | undefined;
  const scenarios = (): Promise<readonly DemoScenario[]> => {
    found ??= discoverDemoScenarios(options.scenariosDir ?? demoScenariosDir()).then(
      ({ scenarios: loaded, problems }) => {
        for (const problem of problems) console.error(`purr: demo scenario: ${problem}`);
        return loaded;
      },
      (error: unknown) => {
        found = undefined;
        throw error;
      },
    );
    return found;
  };
  return {
    label: "Demo",
    capabilities: DEMO_COLUMN,
    declares: DEMO_OPERATIONS,
    viewer: VIEWER,
    lookup: async (name, number) => {
      const scenario = (await scenarios()).find((candidate) => demoChangeName(candidate) === name);
      return scenario !== undefined && number === activeNumber(scenario)
        ? {
            display: scenario.change.display,
            open: () => openDemoChange(scenario, number, now),
          }
        : null;
    },
    offers: async () =>
      (await scenarios()).map((scenario): LocalChangeOffer => ({
        name: demoChangeName(scenario),
        number: activeNumber(scenario),
        title: scenario.change.title,
        tour: true,
        scenario: { id: scenario.id, language: scenario.language },
      })),
    dependencyInsight: createDemoDependencyInsight,
  };
};
