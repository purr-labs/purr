// A test-only local provider: the review workflow's operations (`src/providers/operations.ts`)
// served from one local git repository and in-memory review state. It holds no account,
// lease, token or transport, so nothing it does can reach a remote or a credential. Its git
// runs with an allowlisted environment, never the parent's, and only ever in its own
// repository. It declares its own capability column, and its answers carry no data for a
// capability that column declares false.
//
// A contract double, not a template for a real provider. Known simplifications a real provider
// must not copy:
// - its review history reads against the change's branches, so a merge, a squash or a deleted
//   branch can leave reviewed commits without a ref that keeps them fetchable;
// - it writes refs in a working repository, so updating a checked-out branch leaves that
//   checkout's index and files behind the ref.

import { requireCapability } from "../../src/providers/capabilities.ts";
import {
  createChangeDispatch,
  type LocalChangeId,
  type LocalProviderRegistration,
  type LocalProviders,
} from "../../src/providers/dispatch.ts";
import { localLocator } from "../../src/providers/localLocator.ts";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { builderGit } from "./fixtureGit.ts";
import { execGit, localGitEnv, spawnGit } from "../../src/git.ts";
import { fetchLocalRepository } from "../../src/providers/local/git.ts";
import { canonicalPath } from "../../src/canonicalPath.ts";
import { localChangeRefPrefix, localOriginDir } from "../../src/providers/local/namespace.ts";
import {
  committedInLocalState,
  openLocalChangeState,
  type LocalStateHooks,
} from "../../src/providers/local/state.ts";
import type {
  ConversationCommentPayload,
  MergeLayerOutcome,
  MergeAutoMergeInfo,
  MergeBoxPayload,
  MergeErrorCode,
  MergeMethod,
  PendingReviewPayload,
  ProviderCapabilities,
  ReviewEventState,
  ReviewCommentPayload,
  ReactionGroup,
  ReviewThreadPayload,
  Side,
  SubmitEvent,
  TimelineEventPayload,
  TimelineReviewEvent,
} from "@purr/api-types";
import {
  EmptyReviewError,
  LineOutsideDiffError,
  MergeWriteRefusedError,
  ReviewAlreadyPendingError,
  ThreadNotOnChangeError,
  noReviews,
  type BaseChange,
  type Change,
  type ChangeOperations,
  type CommitCheck,
  type ChangeReview,
  type LocalReviewWrites,
  type LocalSource,
  type MergeGateRead,
  type MergeSubmission,
  type NewComment,
} from "../../src/providers/operations.ts";
import { canMergeGate, checkCountsFor, mergeGateFor, offeredActions } from "../../src/mergeBox.ts";
import { mapCheckSuites } from "../../src/annotations.ts";

/** The name the double registers as: its locators are `testlocal:local:<name>#<number>`. */
export const TEST_PROVIDER = "testlocal";

/**
 * Change `number` of `name` as the dispatcher resolves it from a registration of the double's
 * provider, shown as `display` (`local/<name>` when not given): for tests that build a local
 * session without a server. Nothing opens the change.
 */
export const testChangeId = async (
  name = "sandbox",
  number = 1,
  display: { owner: string; repo: string } = { owner: "local", repo: name },
): Promise<LocalChangeId> => {
  const registration: LocalProviderRegistration = {
    capabilities: LOCAL_TEST_COLUMN,
    lookup: async () => ({
      display,
      open: () => Promise.reject(new Error("a test change id opens nothing")),
    }),
  };
  const dispatch = createChangeDispatch({
    providers: new Map([[TEST_PROVIDER, registration]]),
    hosts: new Set(["github.com"]),
  });
  const locator = localLocator({ provider: TEST_PROVIDER, name, number });
  const resolved = locator === undefined ? null : await dispatch.resolveLocator(locator);
  if (resolved === null || !("id" in resolved) || resolved.id.kind !== "local") {
    throw new Error(`no local change ${name}#${number}`);
  }
  return resolved.id;
};

/**
 * The test local provider's default column: every capability named, all off. A test that
 * needs one on declares its own column (`LocalProviderOptions.capabilities`); none is ever
 * taken from another provider's.
 */
export const LOCAL_TEST_COLUMN: ProviderCapabilities = {
  reviewedFiles: false,
  merge: false,
  batchedReview: false,
  mergeQueue: false,
  autoMerge: false,
  nativeStacks: false,
  ciAnnotations: false,
  reactions: false,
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
  artifacts: false,
};

/**
 * Runs git in `dir` through purr's launcher. Inside the local provider namespace the launcher
 * gives it the local policy; a repository a test keeps elsewhere still gets the allowlisted
 * environment, handed over as its own.
 */
export type LocalGit = (args: readonly string[]) => Promise<string>;

/** Runs `git update-ref --stdin` in `dir` with `commands`: every update, or none. */
const refTransaction = (dir: string, commands: readonly string[]): Promise<void> =>
  new Promise((done, reject) => {
    const child = spawnGit(["-C", dir, "update-ref", "--stdin"], {
      env: localGitEnv(),
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    if (!child.stdin || !child.stderr) {
      child.kill();
      reject(new Error("git update-ref: launched without its pipes"));
      return;
    }
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) done();
      else reject(new Error(`git update-ref failed: ${stderr.trim()}`));
    });
    child.stdin.end(`${commands.join("\n")}\n`);
  });

export const localGit =
  (dir: string): LocalGit =>
  async (args) =>
    (await execGit(["-C", dir, ...args], { env: localGitEnv(), encoding: "utf8" })).stdout.trim();

/** The change as the local provider stores it. */
export interface LocalChangeSeed {
  number: number;
  title: string;
  body: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  /** Whether the change is a draft: answered only where the column has `draftState`. */
  draft?: boolean;
  /** The viewer has a pending review here: their replies join it where reviews batch. */
  viewerPendingReview?: boolean;
  /** Reviews other people (another of the viewer's logins, say) submitted, oldest first. */
  reviewsByOthers?: { login: string; at: string; state: ReviewEventState }[];
  /** Review commits on the page before the first: what paging back finds. */
  olderReviewCommits?: string[];
  /** How the change's base moved, oldest first: its review history's base changes. */
  baseChanges?: BaseChange[];
  /**
   * A thread already here, written at commit `at`: a published root with the viewer's reaction
   * (answered only where the column has `reactions`), and the viewer's pending reply (answered
   * only where it has `batchedReview`).
   */
  seededThread?: { at: string; path: string; line: number; body: string; pendingReply: string };
  /** Commit statuses by commit: a commit not named reports no checks. */
  statuses?: Readonly<Record<string, readonly { context: string; state: string }[]>>;
}

export interface LocalProviderOptions {
  /**
   * The provider's own repository: where its changes live, and the only origin it fetches. A
   * provider that fetches keeps it at `localOriginDir(provider, name)`.
   */
  repo: string;
  /** The provider's name in the local namespace; `TEST_PROVIDER` when not given. */
  provider?: string;
  /** The name its changes are stored under; `sandbox` when not given. */
  name?: string;
  /** Who acts: the local viewer's name, with no account behind it. */
  viewer: string;
  now: () => string;
  /** The provider's column; `LOCAL_TEST_COLUMN` when not given. */
  capabilities?: ProviderCapabilities;
  /** Test hook: runs once a merge's commit is made, before any ref moves. */
  beforeMergeWrite?: () => Promise<void>;
  /**
   * Keeps each change's review state in its durable provider state (`local/state.ts`), with these
   * hooks. The change's head then lives under its number's own ref prefix in the origin
   * (`localChangeRefPrefix`), starting where its head branch stood when first stored, and the
   * double declares `reset` (the review emptied, the head back there) and `push` (one new
   * commit on the head). In memory only when not given.
   */
  durable?: LocalStateHooks;
}

/** The operations the double declares on a change it keeps durably. */
export const DURABLE_OPERATIONS = ["reset", "push"] as const;

/** What the double keeps of a change's review in its durable state. */
interface StoredReview {
  ids: number;
  /** The head branch's tip when the change was first stored: where `reset` puts its head back. */
  seedHead: string | null;
  /** How many times the change was reset: the double's one session field. */
  resets: number;
  description: string;
  threads: ReviewThreadPayload[];
  conversation: ConversationCommentPayload[];
  timeline: TimelineEventPayload[];
  pending: PendingReviewPayload | null;
  submitted: { login: string; oid: string; submittedAt: string; state: ReviewEventState }[];
  requested: string[];
  assigned: string[];
}

/** One change as the double opens it: its operations, and what its source adds to them. */
interface OpenedChange {
  operations: ChangeOperations;
  reviewWrites: LocalReviewWrites;
  declared: Record<string, (input: unknown) => Promise<void>>;
  sessionFields?: () => Promise<unknown>;
  recover?: () => Promise<void>;
}

const VERDICTS: Readonly<Record<SubmitEvent, ReviewEventState>> = {
  COMMENT: "COMMENTED",
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
};

/** A local provider holding changes in one repository. */
export interface LocalProvider {
  readonly capabilities: ProviderCapabilities;
  /** The operations it declares on its changes: `DURABLE_OPERATIONS` when durable, else none. */
  readonly declares: readonly string[];
  /** Opens (creates) change `seed.number` of `changeName` (the provider's `name` by default). */
  change: (seed: LocalChangeSeed, changeName?: string) => ChangeOperations;
  /** Change `seed.number` of `changeName` as a session's source: its operations and its fetch. */
  source: (seed: LocalChangeSeed, changeName?: string) => LocalSource;
}

/** Whether `patch` (a unified diff, context included) shows `anchor`'s line on its side. */
const shownIn = (patch: string, anchor: { side: Side; line: number }): boolean =>
  [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].some((hunk) => {
    const [start, count] =
      anchor.side === "LEFT" ? [hunk[1], hunk[2] ?? "1"] : [hunk[3], hunk[4] ?? "1"];
    return anchor.line >= Number(start) && anchor.line < Number(start) + Number(count);
  });

export const createLocalProvider = ({
  repo,
  provider = TEST_PROVIDER,
  name = "sandbox",
  viewer,
  now,
  capabilities = LOCAL_TEST_COLUMN,
  beforeMergeWrite,
  durable,
}: LocalProviderOptions): LocalProvider => {
  /** The repository change name `changeName` lives in: `repo` for `name`, its own origin otherwise. */
  const repoOf = (changeName: string): string =>
    changeName === name ? repo : localOriginDir(provider, changeName);
  let ids = 0;
  // Every change opened, by id: where a merge set's layers stand.
  const layers = new Map<string, () => MergeLayerOutcome>();
  const nextId = (kind: string): string => `sandbox-${kind}-${++ids}`;

  const comment = (body: string, pending = false): ReviewCommentPayload => ({
    id: nextId("comment"),
    databaseId: null,
    author: viewer,
    body,
    createdAt: now(),
    pending,
    viewerCanUpdate: true,
    viewerCanDelete: true,
    url: null,
    reactions: [],
  });

  /** What a reader gets of `stored`: no reactions or pending comments the column lacks. */
  const answered = <C extends { reactions: ReactionGroup[]; pending?: boolean }>(
    stored: readonly C[],
  ): C[] =>
    stored
      .filter((item) => capabilities.batchedReview || !item.pending)
      .map((item) => (capabilities.reactions ? item : { ...item, reactions: [] }));

  /** A new thread at commit `at`, anchored as `input` asks, before its comments. */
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

  const openChange = (seed: LocalChangeSeed, changeName: string = name): OpenedChange => {
    const changeRepo = repoOf(changeName);
    const git = localGit(changeRepo);
    const checksByCommit = async (): Promise<Map<string, CommitCheck[] | null>> =>
      new Map(
        (await commits(await head())).map((oid) => {
          const statuses = seed.statuses?.[oid];
          return [
            oid,
            statuses === undefined
              ? null
              : statuses.map(({ context, state }) => ({ kind: "status" as const, context, state })),
          ] as const;
        }),
      );
    const id = `sandbox-change-${seed.number}`;
    const threads: ReviewThreadPayload[] = [];
    const conversation: ConversationCommentPayload[] = [];
    let description = seed.body;
    const timeline: TimelineEventPayload[] = [];
    // The viewer's submitted reviews, oldest first, with the head each was submitted at.
    const submitted: {
      login: string;
      oid: string;
      submittedAt: string;
      state: ReviewEventState;
    }[] = (seed.reviewsByOthers ?? []).map(({ login, at, state }) => ({
      login,
      oid: at,
      submittedAt: now(),
      state,
    }));
    const OLDER = "local-older-reviews";
    let requested: string[] = [];
    // When the change last changed (a write others see, or a push), never when it was read.
    let updatedAt = now();
    let lastHead: string | null = null;
    const touch = (): void => {
      updatedAt = now();
    };
    // The viewer's Viewed flags, by path, where the column has them.
    const viewed: Record<string, string> = {};
    let assigned: string[] = [];
    // The change's merge into its base branch: the base it merged onto and the commit it made.
    let merged: { at: string; base: string; head: string; commitOid: string } | null = null;
    // Each merge's id, as its submission named it, and the commit it made.
    const mergeCommits = new Map<string, string>();
    let autoMerge: MergeAutoMergeInfo | null = null;
    // The head when the change's branch was deleted: a change keeps its head without its branch.
    let deletedHead: string | null = null;
    layers.set(id, () => ({ number: seed.number, outcome: merged === null ? "open" : "merged" }));
    /** `list` with `login` added once, or taken out. */
    const toggled = (list: string[], login: string, on: boolean): string[] => [
      ...list.filter((item) => item !== login),
      ...(on ? [login] : []),
    ];
    // The viewer's unsubmitted review: only where reviews batch.
    let pending: PendingReviewPayload | null =
      capabilities.batchedReview && seed.viewerPendingReview === true
        ? { id: nextId("review"), body: "" }
        : null;
    const pendingNamed = (reviewId: string): PendingReviewPayload => {
      requireCapability(capabilities, "batchedReview");
      if (pending?.id !== reviewId) throw new Error(`no pending review ${reviewId}`);
      return pending;
    };
    const pendingComments = (): ReviewCommentPayload[] =>
      threads.flatMap((t) => t.comments).filter((c) => c.pending);
    const reviewComment = (commentId: string): ReviewCommentPayload => {
      const found = threads.flatMap((t) => t.comments).find((c) => c.id === commentId);
      if (!found) throw new Error(`no comment ${commentId}`);
      return found;
    };
    const conversationComment = (commentId: string): ConversationCommentPayload => {
      const found = conversation.find((c) => c.id === commentId);
      if (!found) throw new Error(`no conversation comment ${commentId}`);
      return found;
    };
    const resolving = (threadId: string, resolved: boolean): void => {
      const thread = threads.find((t) => t.id === threadId);
      if (!thread) throw new Error(`no thread ${threadId}`);
      thread.isResolved = resolved;
      thread.viewerCanResolve = !resolved;
      thread.viewerCanUnresolve = resolved;
    };
    const kept =
      durable === undefined
        ? undefined
        : openLocalChangeState<StoredReview | null>(
            provider,
            changeName,
            seed.number,
            () => ({ data: null, refs: {} }),
            durable,
          );
    let seedHead: string | null = null;
    let resets = 0;
    /** The change's own head ref when it is kept durably, under its number's prefix. */
    const headRef = kept ? `${localChangeRefPrefix(seed.number)}head` : null;
    /** Takes the change's review from `stored`, replacing what is in memory. */
    const load = (stored: StoredReview): void => {
      ids = Math.max(ids, stored.ids);
      seedHead = stored.seedHead;
      resets = stored.resets;
      description = stored.description;
      threads.splice(0, threads.length, ...stored.threads);
      conversation.splice(0, conversation.length, ...stored.conversation);
      timeline.splice(0, timeline.length, ...stored.timeline);
      pending = stored.pending;
      submitted.splice(0, submitted.length, ...stored.submitted);
      requested = stored.requested;
      assigned = stored.assigned;
    };
    const stored = kept?.read().data ?? null;
    if (stored) load(stored);
    /** The change's review in memory, as it is stored. */
    const snapshot = (): StoredReview =>
      structuredClone({
        ids,
        seedHead,
        resets,
        description,
        threads,
        conversation,
        timeline,
        pending,
        submitted,
        requested,
        assigned,
      });
    /**
     * The one way the change's review is stored: `work` runs its steps on the review in memory
     * and answers its answer and the refs it moves (none given: where they stand), then the
     * review is stored with those refs as one transaction of the change's state. A write that
     * fails before its store committed (its steps, or the store itself) undoes what it changed in
     * memory: a refused write leaves nothing behind, stored or shown. One the store reports
     * committed (its refs moved) keeps it.
     */
    const store = async <R>(
      work: () => Promise<{ answer: R; refs?: Readonly<Record<string, string>> }>,
    ): Promise<R> => {
      const before = snapshot();
      try {
        const { answer, refs } = await work();
        if (kept) {
          seedHead ??= await branchTip(seed.headBranch);
          const startedAt = seedHead;
          const data = snapshot();
          await kept.transact((current) => ({
            data,
            // The change's head is claimed with its first store, where its branch stood.
            refs:
              refs ??
              (headRef === null || headRef in current.refs || startedAt === null
                ? current.refs
                : { ...current.refs, [headRef]: startedAt }),
          }));
        }
        return answer;
      } catch (error) {
        if (!committedInLocalState(error)) load(before);
        throw error;
      }
    };
    /** `work`'s answer, once the change's review is stored (`store`), its refs where they stand. */
    const persisted = <R>(work: () => Promise<R>): Promise<R> =>
      store(async () => ({ answer: await work() }));
    const seeded = stored ? undefined : seed.seededThread;
    if (seeded) {
      threads.push({
        ...threadAt(seeded.at, {
          path: seeded.path,
          subjectType: "LINE",
          line: seeded.line,
          side: "RIGHT",
          body: seeded.body,
        }),
        comments: [
          {
            ...comment(seeded.body),
            reactions: [{ content: "THUMBS_UP", count: 1, viewerHasReacted: true }],
          },
          comment(seeded.pendingReply, true),
        ],
      });
    }

    // Once merged, the change's head is the one that merged, wherever its branch goes after.
    const head = async (): Promise<string> =>
      merged?.head ??
      deletedHead ??
      (headRef === null ? null : await refTip(headRef)) ??
      (await git(["rev-parse", "--verify", `${seed.headBranch}^{commit}`]));
    /** Where `ref` points, or null when it does not exist. */
    const refTip = async (ref: string): Promise<string | null> => {
      try {
        return await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      } catch {
        return null;
      }
    };
    /** The base the change's commits and diff are read against: where it merged, once merged. */
    const baseOf = (): string => merged?.base ?? seed.baseBranch;
    const commits = async (tip: string): Promise<string[]> => {
      const out = await git(["rev-list", "--reverse", tip, "--not", baseOf()]);
      return out === "" ? [] : out.split("\n");
    };

    const changedBetween = async (from: string, to: string, path: string): Promise<boolean> =>
      (await git(["diff", "--name-only", from, to, "--", path])) !== "";

    const open = async (): Promise<Change> => {
      const tip = await head();
      let additions = 0;
      let deletions = 0;
      const numstat = await git(["diff", "--numstat", `${baseOf()}...${tip}`]);
      const files = numstat === "" ? [] : numstat.split("\n");
      for (const line of files) {
        const [added = "0", deleted = "0"] = line.split("\t");
        additions += Number(added) || 0;
        deletions += Number(deleted) || 0;
      }
      return {
        id,
        number: seed.number,
        title: seed.title,
        body: description,
        // No site to link to: a local change has no page.
        url: null,
        author: { login: seed.author },
        state: merged === null ? "open" : "merged",
        baseBranch: seed.baseBranch,
        headBranch: seed.headBranch,
        head: tip,
        commits: (await commits(tip)).map((oid) => ({ oid })),
        additions,
        deletions,
        changedFiles: files.length,
        updatedAt: movedTo(tip),
        // A draft flag only where the column has drafts.
        ...(capabilities.draftState ? { draft: seed.draft ?? false } : {}),
        checks: { overall: "none", checks: [] },
        review: reviewAt(tip),
        lifecycle: {
          merged:
            merged === null
              ? null
              : { by: viewer, at: merged.at, commitOid: merged.commitOid, into: seed.baseBranch },
          closedAt: null,
        },
        assignees: assigned.map((login) => ({ login })),
      };
    };

    /** The change's update time, moved on by a push to `tip` since the last read. */
    const movedTo = (tip: string): string => {
      if (lastHead !== null && lastHead !== tip) touch();
      lastHead = tip;
      return updatedAt;
    };

    /**
     * The review state at head `tip`: each reviewer's latest verdict (stale once given at
     * another commit), and those asked since: a request supersedes the reviewer's verdict, and
     * a review answers the request.
     */
    const reviewAt = (tip: string): ChangeReview => {
      const latest = new Map(
        submitted
          .filter((review) => !requested.includes(review.login))
          .map((review) => [review.login, review]),
      );
      const verdicts = [...latest.values()];
      const by = (state: ReviewEventState) =>
        verdicts.filter((review) => review.state === state).map((review) => review.login);
      const awaiting = requested;
      const newest = submitted.filter((review) => latest.get(review.login) === review).at(-1);
      const approvedBy = by("APPROVED");
      const changesRequestedBy = by("CHANGES_REQUESTED");
      const commentedBy = by("COMMENTED");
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
        awaiting,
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

    /**
     * Adds a thread at commit `at` from `input`, already placed there: pending or published.
     * Synchronous, so a caller that has done its reads commits its change in one step.
     */
    const pushThread = (at: string, input: NewComment, unpublished: boolean): string => {
      const root = comment(input.body, unpublished);
      threads.push({ ...threadAt(at, input), comments: [root] });
      return root.id;
    };
    const startPending = (body = ""): PendingReviewPayload => {
      requireCapability(capabilities, "batchedReview");
      if (pending) throw new ReviewAlreadyPendingError("A review is already pending here.");
      pending = { id: nextId("review"), body };
      return pending;
    };

    /** Refuses `input` at `at` unless `at` is a commit of the change and its diff shows the line. */
    const place = async (at: string, input: NewComment): Promise<void> => {
      const tip = await head();
      // Anchored only at a commit of this change: never at one it does not hold.
      if (!(await commits(tip)).includes(at)) {
        throw new Error(`${at} is not a commit of change ${seed.number}`);
      }
      if (input.subjectType === "LINE") {
        const base = await git(["merge-base", seed.baseBranch, at]);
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
      }
    };
    const postComment = async (at: string, input: NewComment): Promise<string> => {
      await place(at, input);
      touch();
      return pushThread(at, input, false);
    };

    /** The commit `branch` points at, or null when there is no such branch. */
    const branchTip = async (branch: string): Promise<string | null> => {
      try {
        return await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
      } catch {
        return null;
      }
    };
    const baseTip = (): Promise<string> =>
      git(["rev-parse", "--verify", `${seed.baseBranch}^{commit}`]);
    /** The tree `ours` and `theirs` merge to, or null when they conflict. */
    const mergedTree = async (ours: string, theirs: string): Promise<string | null> => {
      try {
        return (await git(["merge-tree", "--write-tree", ours, theirs])).split("\n")[0] ?? null;
      } catch {
        return null;
      }
    };
    const isAncestor = async (ancestor: string, of: string): Promise<boolean> => {
      try {
        await git(["merge-base", "--is-ancestor", ancestor, of]);
        return true;
      } catch {
        return false;
      }
    };
    /** A commit of `tree` on `parents`, made as the viewer. */
    const commitTree = (tree: string, parents: readonly string[], message: string) =>
      git([
        "-c",
        `user.name=${viewer}`,
        "-c",
        `user.email=${viewer}@localhost`,
        "commit-tree",
        tree,
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        message,
      ]);
    // A merge commit or one squashed commit: this provider rebases nothing onto its base.
    const METHODS: readonly MergeMethod[] = ["MERGE", "SQUASH"];
    const defaults = {
      MERGE: { headline: `Merge change #${seed.number} from ${seed.headBranch}`, body: seed.title },
      SQUASH: { headline: `${seed.title} (#${seed.number})`, body: "" },
    };
    const refusal = (code: MergeErrorCode, message: string): MergeSubmission => ({
      outcome: "rejected",
      details: { message, code },
      origin: "ours",
    });

    const operations: ChangeOperations = {
      capabilities,
      open,
      diffBase: async ({ baseBranch, head: tip }) => {
        try {
          return await git(["merge-base", baseBranch, tip]);
        } catch {
          return null;
        }
      },
      threads: async () => {
        const tip = await head();
        const read: ReviewThreadPayload[] = [];
        for (const thread of structuredClone(threads)) {
          // Outdated once its file changed between the commit it was written at and head; while
          // current, its line is numbered at head.
          const at = thread.originalCommit!;
          const outdated = at !== tip && (await changedBetween(at, tip, thread.path));
          read.push({
            ...thread,
            comments: answered(thread.comments),
            isOutdated: outdated,
            commit: outdated ? at : tip,
          });
        }
        return read;
      },
      conversation: () => Promise.resolve(answered(structuredClone(conversation))),
      postComment,
      reply: (threadId, body) => {
        const thread = threads.find((candidate) => candidate.id === threadId);
        if (!thread) return Promise.reject(new ThreadNotOnChangeError(threadId));
        // A reply joins the viewer's pending review where reviews batch; else it is published.
        thread.comments.push(comment(body, pending !== null));
        if (pending === null) touch();
        return Promise.resolve();
      },
      postConversationComment: (body) => {
        const { pending: _pending, ...rest } = comment(body);
        conversation.push(rest);
        touch();
        return Promise.resolve();
      },
      editComment: async (commentId, body) => {
        reviewComment(commentId).body = body;
        touch();
      },
      deleteComment: async (commentId) => {
        const thread = threads.find((t) => t.comments.some((c) => c.id === commentId));
        if (!thread) throw new Error(`no comment ${commentId}`);
        thread.comments = thread.comments.filter((c) => c.id !== commentId);
        // A thread without comments is gone.
        if (thread.comments.length === 0) threads.splice(threads.indexOf(thread), 1);
        touch();
      },
      resolveThread: async (threadId) => {
        resolving(threadId, true);
        touch();
      },
      unresolveThread: async (threadId) => {
        resolving(threadId, false);
        touch();
      },
      react: async (commentId, content, on) => {
        requireCapability(capabilities, "reactions");
        const target = conversation.find((c) => c.id === commentId) ?? reviewComment(commentId);
        const others = target.reactions.filter((group) => group.content !== content);
        target.reactions = on ? [...others, { content, count: 1, viewerHasReacted: true }] : others;
        touch();
      },
      commentBody: async (kind, nodeId) => {
        if (kind === "conversation") return conversationComment(nodeId).body;
        if (kind === "review-comment") return reviewComment(nodeId).body;
        const published = timeline.find(
          (event): event is TimelineReviewEvent => event.type === "review" && event.id === nodeId,
        );
        return published ? published.body : pendingNamed(nodeId).body;
      },
      editConversationComment: async (commentId, body) => {
        conversationComment(commentId).body = body;
        touch();
      },
      deleteConversationComment: async (commentId) => {
        conversation.splice(conversation.indexOf(conversationComment(commentId)), 1);
        touch();
      },
      description: async () => description,
      setDescription: async (body) => {
        description = body;
        touch();
      },
      setDraft: async () => requireCapability(capabilities, "draftEdits"),
      setClosed: async () => requireCapability(capabilities, "closeReopen"),
      timeline: async () => structuredClone(timeline),
      pendingReview: async () => (pending === null ? null : { ...pending }),
      // Each write does its git reads first, then checks the review and changes the state in one
      // synchronous step, so two writes in flight never both act on one review.
      startReview: async ({ body, comments = [] }) => {
        requireCapability(capabilities, "batchedReview");
        const tip = await head();
        // All or nothing: every comment is placed before the review starts.
        for (const input of comments) await place(tip, input);
        const review = startPending(body);
        for (const input of comments) pushThread(tip, input, true);
        return review.id;
      },
      startReviewAt: async (at, input) => {
        requireCapability(capabilities, "batchedReview");
        await place(at, input);
        const review = startPending();
        pushThread(at, input, true);
        return review.id;
      },
      addToReview: async (reviewId, input) => {
        pendingNamed(reviewId);
        const tip = await head();
        await place(tip, input);
        pendingNamed(reviewId);
        pushThread(tip, input, true);
      },
      addToReviewAt: async (reviewId, at, input) => {
        pendingNamed(reviewId);
        await place(at, input);
        pendingNamed(reviewId);
        pushThread(at, input, true);
      },
      setReviewBody: async (reviewId, body) => {
        const published = timeline.find(
          (event): event is TimelineReviewEvent => event.type === "review" && event.id === reviewId,
        );
        if (published) published.body = body;
        else pendingNamed(reviewId).body = body;
      },
      submitReview: async (reviewId, event, given) => {
        pendingNamed(reviewId);
        const oid = await head();
        const review = pendingNamed(reviewId);
        const body = given ?? review.body;
        const published = pendingComments();
        // An approval needs nothing in it; any other verdict says something.
        if (event !== "APPROVE" && body === "" && published.length === 0) {
          throw new EmptyReviewError("An empty review can't be submitted.");
        }
        for (const item of published) item.pending = false;
        const state = VERDICTS[event];
        submitted.push({ login: viewer, oid, submittedAt: now(), state });
        requested = toggled(requested, viewer, false);
        touch();
        timeline.push({
          type: "review",
          id: review.id,
          at: now(),
          actor: viewer,
          state,
          body,
          url: null,
          commentCount: published.length,
          viewerCanUpdate: true,
        });
        pending = null;
        return { state };
      },
      // The viewer's newest review, or one by another of their logins (`by` names it).
      lastReview: async (others) => {
        const mine = submitted.findLast(
          (review) => review.login === viewer || others.includes(review.login),
        );
        return {
          login: viewer,
          review:
            mine === undefined
              ? null
              : {
                  oid: mine.oid,
                  submittedAt: mine.submittedAt,
                  state: mine.state,
                  ...(mine.login === viewer ? {} : { by: mine.login }),
                },
          reviewCommits: [...new Set(submitted.map((review) => review.oid))],
          reviewCommitsBefore: (seed.olderReviewCommits ?? []).length > 0 ? OLDER : null,
          baseChanges: [...(seed.baseChanges ?? [])],
          baseTip: await git(["rev-parse", "--verify", `${seed.baseBranch}^{commit}`]),
        };
      },
      olderReviewCommits: async (before) => ({
        commits: before === OLDER ? [...(seed.olderReviewCommits ?? [])] : [],
        before: null,
      }),
      // The same facts as an open, in the poller's shape; this host has no review rules.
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
          ...(opened.draft === undefined ? {} : { isDraft: opened.draft }),
          title: opened.title,
          assignees: opened.assignees,
          baseRefName: opened.baseBranch,
        };
      },
      viewedFiles: async () => {
        requireCapability(capabilities, "reviewedFiles");
        return { ...viewed };
      },
      markViewed: async (path, on) => {
        requireCapability(capabilities, "reviewedFiles");
        viewed[path] = on ? "VIEWED" : "UNVIEWED";
      },
      artifactsPage: async () => {
        requireCapability(capabilities, "artifacts");
        return { kind: "page", items: [], hasNext: false, validator: null };
      },
      artifactHistoryPage: async () => {
        requireCapability(capabilities, "artifacts");
        return { versions: [], hasNext: false };
      },
      requestReview: async (login) => {
        requested = toggled(requested, login, true);
        touch();
      },
      withdrawReviewRequest: async (login) => {
        requested = toggled(requested, login, false);
        touch();
      },
      assign: async (login) => {
        assigned = toggled(assigned, login, true);
        touch();
      },
      unassign: async (login) => {
        assigned = toggled(assigned, login, false);
        touch();
      },
      // The change's own participants: there is no directory of people beyond them.
      mentionable: async (query) =>
        [...new Set([seed.author, viewer, ...requested, ...assigned])]
          .filter((login) => login.toLowerCase().includes(query.toLowerCase()))
          .map((login) => ({ login })),
      discardReview: async (reviewId) => {
        pendingNamed(reviewId);
        for (const thread of threads) thread.comments = thread.comments.filter((c) => !c.pending);
        threads.splice(0, threads.length, ...threads.filter((t) => t.comments.length > 0));
        pending = null;
      },
      // `base` names where a provider reads its queue: this one has no queues to read.
      mergeGate: async (): Promise<MergeGateRead> => {
        const tip = await head();
        const onto = await baseTip();
        const unmerged = merged === null;
        const conflicted = unmerged && (await mergedTree(onto, tip)) === null;
        const behind = unmerged && !(await isAncestor(onto, tip));
        const headBranch = (await branchTip(seed.headBranch)) === null ? null : seed.headBranch;
        const prState = unmerged ? "OPEN" : "MERGED";
        const isDraft = capabilities.draftState && (seed.draft ?? false);
        const mergeStateStatus = conflicted ? "DIRTY" : "CLEAN";
        const gate = mergeGateFor({ state: prState, isDraft, mergeStateStatus });
        const facts = {
          viewerCanMergeAsAdmin: false,
          viewerCanEnableAutoMerge: capabilities.autoMerge,
          viewerCanDisableAutoMerge: capabilities.autoMerge,
          effectiveTarget: seed.baseBranch,
        };
        return {
          boxFor: (checks, { mergeDisabled }) => {
            const box: Omit<MergeBoxPayload, "startActions" | "cancelActions"> = {
              headRefOid: tip,
              prState,
              isDraft,
              mergeStateStatus,
              mergeableState: conflicted ? "CONFLICTING" : "MERGEABLE",
              gate,
              canMerge: canMergeGate({ gate, state: prState, isDraft }),
              blocked: null,
              checkCounts: checkCountsFor(checks),
              methods: [...METHODS],
              defaultMethod: "MERGE",
              defaults,
              writeAccess: true,
              viewerCanMergeAsAdmin: false,
              updateBranchOffered:
                capabilities.updateFromBase && !mergeDisabled && unmerged && behind && !conflicted,
              stackRebase: null,
              baseRefName: seed.baseBranch,
              effectiveTarget: seed.baseBranch,
              headRefName: headBranch,
              branchDeletion: {
                automatic: false,
                offered: headBranch !== null && headBranch !== seed.baseBranch,
                headRefDeleted: headBranch === null,
                fork: false,
                defaultBranch: false,
              },
              autoMerge,
              autoMergeAllowed: capabilities.autoMerge,
              queueTarget: false,
              mergeDisabled,
              stack: null,
              inQueue: null,
            };
            return { ...box, ...offeredActions(box, facts) };
          },
          // In no stack: there is no stack to rebase.
          readStackBehind: async () => {},
          changeId: id,
          headBranch,
          target: seed.baseBranch,
          queue: { branch: seed.baseBranch, exists: false },
          stackLayers: [],
        };
      },
      // A local change never moves.
      relocate: async () => ({ repo: changeRepo, number: seed.number }),
      merge: async (request) => {
        if (request.action === "merge_queue") {
          requireCapability(capabilities, "mergeQueue");
          return refusal("not_mergeable", `${seed.baseBranch} has no merge queue.`);
        }
        const tip = await head();
        const onto = await baseTip();
        // Already merged: the merge it made, as found.
        if (merged !== null) {
          return {
            outcome: "already",
            status: "merged",
            details: { sha: merged.commitOid },
            origin: "observed",
          };
        }
        if (request.sha !== tip) {
          return refusal("head_moved", "The change's head moved since it was read.");
        }
        // Whatever the gate refuses, the merge refuses: a draft here.
        if (capabilities.draftState && seed.draft === true) {
          return refusal("not_mergeable", "The change is a draft.");
        }
        if (!METHODS.includes(request.method)) {
          return refusal("method_not_allowed", `${request.method} merges aren't offered here.`);
        }
        const tree = await mergedTree(onto, tip);
        if (tree === null) return refusal("not_mergeable", "The change conflicts with its base.");
        const message = [
          request.commitTitle ?? defaults[request.method === "MERGE" ? "MERGE" : "SQUASH"].headline,
          request.commitMessage ?? "",
        ]
          .filter((part) => part !== "")
          .join("\n\n");
        const commitOid = await commitTree(
          tree,
          request.method === "MERGE" ? [onto, tip] : [onto],
          message,
        );
        await beforeMergeWrite?.();
        try {
          // One transaction: the base moves only from the base this merge read, and only while
          // the head is still the one merged. Either moving meanwhile moves nothing.
          await refTransaction(changeRepo, [
            "start",
            `verify refs/heads/${seed.headBranch} ${tip}`,
            `update refs/heads/${seed.baseBranch} ${commitOid} ${onto}`,
            "commit",
          ]);
        } catch (error) {
          if ((await branchTip(seed.headBranch)) !== tip) {
            return refusal("head_moved", "The change's head moved while merging.");
          }
          if ((await branchTip(seed.baseBranch)) !== onto) {
            return refusal("base_moved", `${seed.baseBranch} moved while merging.`);
          }
          // Neither moved: git itself failed (a held ref lock, say), and says why.
          throw error;
        }
        merged = { at: now(), base: onto, head: tip, commitOid };
        const mergeId = nextId("merge");
        mergeCommits.set(mergeId, commitOid);
        touch();
        return { outcome: "accepted", status: "merged", uuid: mergeId, origin: "ours" };
      },
      mergeResult: async (mergeId) => {
        const sha = mergeCommits.get(mergeId);
        return sha === undefined
          ? { kind: "not_found" }
          : { kind: "status", status: "merged", sha };
      },
      mergeSetLayers: async (changeIds) =>
        changeIds.flatMap((changeId) => {
          const layer = layers.get(changeId);
          return layer === undefined ? [] : [layer()];
        }),
      branchHead: branchTip,
      deleteBranch: async (branch) => {
        // Only the change's own head branch, never its base or another change's.
        if (branch !== seed.headBranch || branch === seed.baseBranch) {
          throw new MergeWriteRefusedError("forbidden", `${branch} is not this change's branch.`);
        }
        const tip = await head();
        await git(["update-ref", "-d", `refs/heads/${branch}`, tip]);
        deletedHead = tip;
        touch();
      },
      enableAutoMerge: async ({ expectedHeadOid, mergeMethod }) => {
        requireCapability(capabilities, "autoMerge");
        if ((await head()) !== expectedHeadOid) {
          throw new MergeWriteRefusedError(
            "head_moved",
            "The change's head moved since it was read.",
          );
        }
        autoMerge = { enabledAt: now(), mergeMethod: mergeMethod ?? null, login: viewer };
        touch();
        return autoMerge;
      },
      disableAutoMerge: async () => {
        requireCapability(capabilities, "autoMerge");
        autoMerge = null;
        touch();
      },
      dequeue: async () => {
        requireCapability(capabilities, "mergeQueue");
        throw new MergeWriteRefusedError("not_mergeable", "The change is in no merge queue.");
      },
      updateBranch: async ({ expectedHeadOid, method }) => {
        requireCapability(capabilities, "updateFromBase");
        const tip = await head();
        const onto = await baseTip();
        if (tip !== expectedHeadOid) {
          throw new MergeWriteRefusedError(
            "head_moved",
            "The change's head moved since it was read.",
          );
        }
        if (await isAncestor(onto, tip)) {
          throw new MergeWriteRefusedError(
            "already_up_to_date",
            "The change is up to date with its base.",
          );
        }
        if (method !== "MERGE") {
          throw new MergeWriteRefusedError(
            "method_not_allowed",
            "Only a merge brings a change up to date here.",
          );
        }
        const tree = await mergedTree(tip, onto);
        if (tree === null) {
          throw new MergeWriteRefusedError(
            "update_conflict",
            "The change conflicts with its base.",
          );
        }
        const commitOid = await commitTree(
          tree,
          [tip, onto],
          `Merge ${seed.baseBranch} into ${seed.headBranch}`,
        );
        await git(["update-ref", `refs/heads/${seed.headBranch}`, commitOid, tip]);
        touch();
      },
      // The local viewer, with no account behind it.
      viewer: async () => viewer,
      // No CI runs here: a commit reports only the statuses seeded on it, else no checks.
      commitChecks: async () => checksByCommit(),
      commitChecksFirstPage: async () => ({ checks: await checksByCommit(), cursor: null }),
      moreCommitChecks: async (firstPage) => new Map(firstPage),
      checkAnnotations: async (commit) => {
        requireCapability(capabilities, "ciAnnotations");
        return mapCheckSuites(commit, []);
      },
      rebaseStack: async () => {
        requireCapability(capabilities, "nativeStacks");
        throw new MergeWriteRefusedError("not_mergeable", "The change is in no stack.");
      },
      stackedChange: async () => {
        requireCapability(capabilities, "nativeStacks");
        throw new Error("The change is in no stack.");
      },
      queueExists: async () => {
        requireCapability(capabilities, "mergeQueue");
        return false;
      },
    };
    /**
     * Each pending-review request as one operation: its steps run on the review in memory, then
     * it is stored once (one transaction of the change's state, when kept).
     */
    const reviewWrites: LocalReviewWrites = {
      addComment: (input, at) =>
        persisted(async () => {
          const existing = await operations.pendingReview();
          if (at !== null && input.subjectType === "LINE") {
            if (existing) await operations.addToReviewAt(existing.id, at, input);
            else await operations.startReviewAt(at, input);
          } else if (existing) {
            await operations.addToReview(existing.id, input);
          } else if (input.subjectType === "LINE") {
            await operations.startReview({ comments: [input] });
          } else {
            await operations.addToReview(await operations.startReview({}), input);
          }
        }),
      setPendingBody: (body) =>
        persisted(async () => {
          const existing = await operations.pendingReview();
          if (existing === null) {
            if (body) await operations.startReview({ body });
          } else if (existing.body !== body) {
            await operations.setReviewBody(existing.id, body);
          }
        }),
      submitPending: (event, body) =>
        persisted(async () => {
          const existing = await operations.pendingReview();
          const reviewId = existing?.id ?? (await operations.startReview({}));
          return operations.submitReview(reviewId, event, body);
        }),
      discardPending: () =>
        persisted(async () => {
          const existing = await operations.pendingReview();
          if (existing) await operations.discardReview(existing.id);
        }),
    };
    if (!kept) return { operations, reviewWrites, declared: {} };
    const durableState = kept;
    return {
      reviewWrites,
      // Each write that changes the review is stored before it answers.
      operations: {
        ...operations,
        postComment: (...a) => persisted(() => operations.postComment(...a)),
        reply: (...a) => persisted(() => operations.reply(...a)),
        postConversationComment: (...a) =>
          persisted(() => operations.postConversationComment(...a)),
        editComment: (...a) => persisted(() => operations.editComment(...a)),
        deleteComment: (...a) => persisted(() => operations.deleteComment(...a)),
        resolveThread: (...a) => persisted(() => operations.resolveThread(...a)),
        unresolveThread: (...a) => persisted(() => operations.unresolveThread(...a)),
        react: (...a) => persisted(() => operations.react(...a)),
        editConversationComment: (...a) =>
          persisted(() => operations.editConversationComment(...a)),
        deleteConversationComment: (...a) =>
          persisted(() => operations.deleteConversationComment(...a)),
        setDescription: (...a) => persisted(() => operations.setDescription(...a)),
        startReview: (...a) => persisted(() => operations.startReview(...a)),
        startReviewAt: (...a) => persisted(() => operations.startReviewAt(...a)),
        addToReview: (...a) => persisted(() => operations.addToReview(...a)),
        addToReviewAt: (...a) => persisted(() => operations.addToReviewAt(...a)),
        setReviewBody: (...a) => persisted(() => operations.setReviewBody(...a)),
        submitReview: (...a) => persisted(() => operations.submitReview(...a)),
        discardReview: (...a) => persisted(() => operations.discardReview(...a)),
        requestReview: (...a) => persisted(() => operations.requestReview(...a)),
        withdrawReviewRequest: (...a) => persisted(() => operations.withdrawReviewRequest(...a)),
        assign: (...a) => persisted(() => operations.assign(...a)),
        unassign: (...a) => persisted(() => operations.unassign(...a)),
      },
      declared: {
        reset: () =>
          store(async () => {
            seedHead ??= await branchTip(seed.headBranch);
            threads.length = 0;
            conversation.length = 0;
            timeline.length = 0;
            pending = null;
            submitted.length = 0;
            requested = [];
            resets += 1;
            touch();
            return {
              answer: undefined,
              refs: seedHead === null || headRef === null ? {} : { [headRef]: seedHead },
            };
          }),
        push: () =>
          store(async () => {
            const tip = await head();
            const tree = await git(["rev-parse", `${tip}^{tree}`]);
            const pushed = await git([
              "-c",
              "user.name=purr test",
              "-c",
              "user.email=test@purr.invalid",
              "commit-tree",
              tree,
              "-p",
              tip,
              "-m",
              "pushed",
            ]);
            touch();
            return { answer: undefined, refs: headRef === null ? {} : { [headRef]: pushed } };
          }),
      },
      sessionFields: async () => ({ resets }),
      recover: async () => {
        await durableState.recover();
        const recovered = durableState.read().data;
        if (recovered) load(recovered);
      },
    };
  };

  const change = (seed: LocalChangeSeed, changeName: string = name): ChangeOperations =>
    openChange(seed, changeName).operations;

  // Every branch of change name `changeName`'s repository into change `number`'s repository,
  // both where the local provider namespace puts them: the repository is created on first use.
  const fetchBranches = async (dir: string, changeName: string, number: number): Promise<void> => {
    const origin = repoOf(changeName);
    if (resolve(dir) === resolve(origin)) return;
    if (canonicalPath(origin) !== localOriginDir(provider, changeName)) {
      throw new Error(`the provider's repository ${origin} is not its origin in the namespace`);
    }
    const fetched = await fetchLocalRepository(provider, changeName, number, [
      "+refs/heads/*:refs/local-provider/*",
      // A durable change's own head, under its number's prefix.
      `+${localChangeRefPrefix(number)}*:refs/local-change/*`,
    ]);
    if (canonicalPath(dir) !== fetched) {
      throw new Error(`${dir} is not change ${String(number)}'s repository (${fetched})`);
    }
  };

  const source = (seed: LocalChangeSeed, changeName: string = name): LocalSource => {
    const bound = openChange(seed, changeName);
    return {
      provider: "local",
      operations: bound.operations,
      reviewWrites: bound.reviewWrites,
      declared: bound.declared,
      ...(bound.sessionFields ? { sessionFields: bound.sessionFields } : {}),
      ...(bound.recover ? { recover: bound.recover } : {}),
      fetch: async (dir, opened) => {
        await fetchBranches(dir, changeName, seed.number);
        const git = localGit(repoOf(changeName));
        const base = await git(["merge-base", opened.baseBranch, opened.head]);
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
        await fetchBranches(dir, changeName, seed.number);
        return localGit(dir)(["cat-file", "-e", `${oid}^{commit}`]).then(
          () => true,
          () => false,
        );
      },
    };
  };

  return {
    capabilities,
    declares: durable === undefined ? [] : DURABLE_OPERATIONS,
    change,
    source,
  };
};

/**
 * `provider` registered as the server takes it: change `seed.number` of each name in `changes`,
 * shown as `display` (`local/<name>` when not given). `opened` is called each time the server
 * opens one, `looked` each time it looks one up.
 */
export const localRegistration = (
  provider: LocalProvider,
  changes: Readonly<Record<string, readonly LocalChangeSeed[]>>,
  hooks: {
    display?: { owner: string; repo: string };
    opened?: (name: string, number: number) => void;
    looked?: () => void;
  } = {},
): LocalProviderRegistration => ({
  capabilities: provider.capabilities,
  declares: provider.declares,
  lookup: async (name, number) => {
    hooks.looked?.();
    const seed = Object.hasOwn(changes, name)
      ? changes[name]?.find((each) => each.number === number)
      : undefined;
    if (!seed) return null;
    return {
      display: hooks.display ?? { owner: "local", repo: name },
      open: async () => {
        hooks.opened?.(name, number);
        return provider.source(seed, name);
      },
    };
  },
});

/**
 * The double registered as a server takes it, beside GitHub's PRs: change 1 of `local.name`, shown
 * as `local.display`, `local.viewer` acting, over a repository in its own namespace (`main`, and
 * `feature` one commit ahead), built on first use and kept for the next launch.
 */
export const sandboxProviders = (local: {
  name: string;
  viewer: string;
  display: { owner: string; repo: string };
}): LocalProviders => {
  const dir = localOriginDir(TEST_PROVIDER, local.name);
  if (!existsSync(join(dir, ".git"))) {
    builderGit("init", "-q", "-b", "main", dir);
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    builderGit("-C", dir, "add", "a.ts");
    builderGit("-C", dir, "commit", "-q", "-m", "base");
    builderGit("-C", dir, "checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    builderGit("-C", dir, "commit", "-q", "-am", "change a");
  }
  const provider = createLocalProvider({
    repo: dir,
    name: local.name,
    viewer: local.viewer,
    now: () => "2026-12-01T00:00:00Z",
  });
  const seed = {
    number: 1,
    title: "Local change",
    body: "",
    author: local.viewer,
    baseBranch: "main",
    headBranch: "feature",
  };
  return new Map([
    [
      TEST_PROVIDER,
      localRegistration(provider, { [local.name]: [seed] }, { display: local.display }),
    ],
  ]);
};
