import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SESSION_VIEWER_FIELDS } from "@purr/api-types";
import { mapBounded } from "./mapBounded.ts";
import { UnservedOperationError, type CapabilitySource } from "./providers/capabilities.ts";
import {
  createChangeDispatch,
  githubChangeRef,
  type ChangeDispatch,
  type ChangeRef,
  type LocalChangeId,
  type LocalProviders,
} from "./providers/dispatch.ts";
import { GITHUB_PROVIDER, legacyKey, legacyKeyAsGivenOfSlug } from "./providers/github/prKeys.ts";
import { locatorProvider } from "./providers/localLocator.ts";
import type { LocalSessions } from "./providers/localSessions.ts";
import {
  githubChangeOf,
  githubChangeOperations,
  githubSessionChange,
  type GitHubSource,
} from "./providers/github/operations.ts";
import {
  ReviewBodyRefusedError,
  withoutCursor,
  type Change,
  type ChangeOperations,
  type CommitCheck,
  type CommitChecksCursor,
  type LastOwnReview,
  type LocalSource,
  type NewLineComment,
  type ReviewHistory,
} from "./providers/operations.ts";
import { parentEntryOf, parentMapOf } from "./parentMap.ts";
import {
  endpointsOf,
  ensureScope,
  knownScopeRevs,
  leftCommitOf,
  replayConflictOf,
  resolutionOf,
  resolvedScope,
  resolvedScopesOf,
  type ScopeDeps,
  createScopeDeps,
  type ResolvedScope,
} from "./scopeResolver.ts";
// The shared review model. Both the web UI and the CLI drive this; neither owns
// any state logic of its own.

import * as connectivity from "./connectivity.ts";
import { advanceHistoryGeneration } from "./historyGeneration.ts";
import { computeChecksRollup } from "./checks.ts";
import * as git from "./git.ts";
import {
  AccountChangedError,
  SignedOutError,
  isSamePrincipal,
  type Account,
  type Principal,
} from "./account/account.ts";
import type { GitHub, PullRequestCommit } from "./github.ts";
import { terminalSafe } from "./terminalText.ts";
import { isGeneratedFile } from "./generated.ts";
import { shownDiffFiles } from "./shownDiff.ts";
import { diffEntryFor, hiddenFilesOf, suppressedOf, type DiffEntry } from "./whitespace.ts";
import { aggregateSuffixes } from "./suffix.ts";
import * as store from "./state.ts";
import type { Note, ReviewState } from "./state.ts";
import { createReadOnlyLedger, publishOn, type Ledger } from "./ledger.ts";
import { sameLogin } from "./routing.ts";
import { OwnedElsewhereError, type PrOwners } from "./prOwners.ts";
import { changedSinceReview } from "./changedSinceReview.ts";
import {
  coverageCounts,
  headCoverageInFull,
  scopeCoverage,
  scopeTally,
  type FileCoverage,
} from "./coverage.ts";
import { scopeDiffFailed, scopeDiffLoad, unplacedReviewCount } from "./marks.ts";
import { diffPosition } from "./commitAnchor.ts";
import { baseChangedSince, baseChangesAfter, type BaseChangeDeps } from "./baseChange.ts";

import * as viewedSync from "./viewedSync.ts";
import type { ViewedSync as ViewedSyncType } from "./viewedSync.ts";
import { withWriteLease } from "./writeLease.ts";
import { AccountUnconfirmedError } from "./githubTransport.ts";
import {
  captureCurrency,
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  DisposedError,
  ownerOf,
  registerAccountScoped,
  type Cache,
  type CurrencyCheck,
  type DisposerScope,
  type PartitionedCache,
  type SessionOwner,
} from "./cache.ts";

export { DisposedError, ownerOf, type SessionOwner };

export const sessionScopeOf = (session: Session): DisposerScope => {
  return session.owner.scope;
};

export interface ReviewCaches {
  commitShapeCache: Cache<Session, CommitShape[]>;
  headShapeCache: Cache<Session, HeadShapeResult>;
  blameCache: PartitionedCache<Session, string, BlameResult>;
  lineMapCache: PartitionedCache<Session, string, LineMapPayload>;
  blobContentCache: PartitionedCache<Session, string, string[]>;
  historyCache: PartitionedCache<Session, string, HistoryResult>;
  unlistedGeneratedCache: PartitionedCache<Session, string, boolean>;
  renameLookupCache: PartitionedCache<Session, string, ReadonlyMap<string, RenameEntry>>;
  shapeCache: PartitionedCache<Session, string, DiffShapePayload>;
}

const MAX_CACHED_BLAMES = 500;
const MAX_CACHED_LINE_MAPS = 500;
const MAX_CACHED_BLOB_CONTENTS = 100;
const MAX_CACHED_HISTORIES = 100;

const reviewCachesOf = createWeakOwnerMemo<DisposerScope, ReviewCaches>((scope) => ({
  commitShapeCache: createWeakCache<Session, CommitShape[]>(
    {
      name: "review-commit-shapes",
      invalidation: {
        on: "never",
        why: "commit shapes are immutable for session commits; invalidated by history change",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
  headShapeCache: createWeakCache<Session, HeadShapeResult>(
    {
      name: "review-head-shape",
      invalidation: {
        on: "never",
        why: "git diff shape between immutable base and head commits",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
  blameCache: createPartitionedCache<Session, string, BlameResult>(
    {
      name: "review-blame",
      invalidation: {
        on: "never",
        why: "git blame results on immutable commits; history state key ensures shallow invalidation",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_CACHED_BLAMES,
    },
    { scope },
    (k) => k,
  ),
  lineMapCache: createPartitionedCache<Session, string, LineMapPayload>(
    {
      name: "review-line-map",
      invalidation: {
        on: "never",
        why: "git diff line correspondence between immutable commits",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_CACHED_LINE_MAPS,
    },
    { scope },
    (k) => k,
  ),
  blobContentCache: createPartitionedCache<Session, string, string[]>(
    {
      name: "review-blob-content",
      invalidation: {
        on: "never",
        why: "git blob content is immutable for blob oid",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_CACHED_BLOB_CONTENTS,
    },
    { scope },
    (k) => k,
  ),
  historyCache: createPartitionedCache<Session, string, HistoryResult>(
    {
      name: "review-history",
      invalidation: {
        on: "never",
        why: "git file commit history across PR commits",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: MAX_CACHED_HISTORIES,
    },
    { scope },
    (k) => k,
  ),
  unlistedGeneratedCache: createPartitionedCache<Session, string, boolean>(
    {
      name: "review-unlisted-generated",
      invalidation: {
        on: "never",
        why: "generated status of unlisted files",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
  renameLookupCache: createPartitionedCache<Session, string, ReadonlyMap<string, RenameEntry>>(
    {
      name: "review-rename-lookup",
      invalidation: {
        on: "never",
        why: "rename maps between immutable revisions",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
  shapeCache: createPartitionedCache<Session, string, DiffShapePayload>(
    {
      name: "review-diff-shape",
      invalidation: {
        on: "never",
        why: "diff change regions between immutable revisions",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1000,
    },
    { scope },
    (k) => k,
  ),
}));

export interface ReviewDeps {
  github?: GitHub;
  connectivity?: connectivity.Connectivity;
  viewedSync?: ViewedSyncType;
  baseChangeDeps?: BaseChangeDeps;
  scopeDeps?: ScopeDeps;
  warmMergeCommits?: (session: Session, deps?: ScopeDeps) => Promise<void>;
  account?: Account;
  scope?: DisposerScope;
  /**
   * The logins that count as "you" (spec §4): the server's set while two or more stored
   * identities can act, else undefined. Required, so every place that builds deps passes the
   * server's one function (a missed one would read only the tab's own review, and the baseline
   * would flip by which path read last). Read only through `otherLoginsOf`.
   */
  youLogins: () => readonly string[] | undefined;
  /**
   * Whether the PR's identity binding is confirmed for automatic side-effect writes during open
   * (e.g. legacy local draft migration). When omitted, assumed true (single-identity / unit tests).
   */
  canMigrateLocalDrafts?: () => boolean;
  /**
   * Whether the identity these deps act as still serves the PR (its binding has not moved to
   * another identity). An automatic side effect started under them (a Viewed import, a legacy
   * draft migration) publishes or posts nothing once it answers false, even while that
   * account's own generation is unchanged. When omitted, assumed true (no binding to check).
   */
  stillBound?: () => boolean;
  /**
   * GitHub's current head for the session's PR (poller-fresh when possible). A Viewed sync
   * owed from before a restart is settled on open only once this matches the session's head;
   * without it, the sync waits for the next refresh.
   */
  currentHeadOid?: () => Promise<string>;
  /** What goes before the PR's name in a log line: its server when purr has several. */
  logPrefix?: () => string;
  /** What the PR's provider supports (its host's column). */
  capabilities: ProviderCapabilities;
}
import { syncChanges, viewedImports, type RemoteViewed, type Verdicts } from "./viewedPolicy.ts";
import { applyDecidedReviewWrite, viewedKey } from "./reviewWrites.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import { HEAD_SCOPE } from "@purr/scope";
import { prRelativeResolutionsOf } from "./prRelative.ts";
import { SHAPE_LENGTH_BUCKET, SHAPE_LENGTH_BUCKETS } from "@purr/api-types";
import type {
  ProviderCapabilities,
  ProviderCapability,
  ChecksRollupPayload,
  CommitChecksPayload,
  DiffShapeFile,
  DiffShapePayload,
  ChurnFileEntry,
  ChurnPayload,
  CommitDetailPayload,
  CommitView,
  DiffFile,
  DiffLine,
  DiffResponse,
  FileView,
  NotePayload,
  LastReviewPayload,
  BlobLinesPayload,
  CarryOverEntry,
  LineMapPayload,
  PatchPayload,
  RangeViewPayload,
  ReviewSummary,
  SessionClonePayload,
  Side,
  SyncViewedResult,
  WhitespaceMode,
} from "@purr/api-types";

/**
 * Whether `capability` is on for `session`. A change its own provider serves answers from that
 * provider's column; a GitHub change from the given deps' column, else the session's own. A
 * session built by hand with no deps has no provider to act on, so nothing is on.
 */
export const hasCapability = (
  session: Session,
  deps: ReviewDeps | undefined,
  capability: ProviderCapability,
): boolean =>
  (session.source.provider === "local"
    ? session.source.operations.capabilities
    : (deps ?? session.deps)?.capabilities
  )?.[capability] === true;

/**
 * The GitHub client serving `session`: the given deps', else the session's own, and only for a
 * change GitHub hosts. Every GitHub read and write on a session starts here, so a change another
 * provider serves never reaches one.
 */
export const githubFor = (session: Session, deps?: ReviewDeps): GitHub | undefined =>
  session.source.provider === "github" ? (deps ?? session.deps)?.github : undefined;

/** The operations on `session`'s pull request through `gh`, a client serving it, under `capabilities`. */
const githubOperationsOn = (
  session: Session,
  gh: GitHub,
  capabilities: ProviderCapabilities,
): ChangeOperations => githubChangeOperations(gh, githubChangeOf(session), capabilities);

/** The review workflow's operations on `session`'s change, through `gh` (its serving client). */
export const changeOperationsOf = (
  session: GitHubSession,
  gh: GitHub,
  capabilities: ProviderCapabilities,
): ChangeOperations =>
  githubChangeOperations(gh, githubChangeOf(session), capabilities, (commit, path, side, line) =>
    commitDiffPosition(session, commit, path, side, line),
  );

/** What every open review holds, whichever provider serves its change. */
interface SessionCommon {
  snapshotId: string;
  repo: string;
  /** The change under review, in purr's own shape: what every consumer reads. */
  pr: Change;
  head: string;
  base: string;
  state: ReviewState;
  /**
   * The PR's ledger for this ownership (review-revision spec §2.5): `state`
   * is its canonical state, and every save goes through it.
   */
  ledger: Ledger;
  /** The local clone (possibly bare) every git command for this session runs in. */
  dir: string;
  /**
   * The viewer's last submitted review, resolved against this session's
   * commits — the "changes since my last review" scope's anchor. `null` means
   * "asked, and there is none"; `undefined` means "never successfully asked"
   * (the session was built offline), which is why this is assigned after the
   * build rather than inside it (see `src/sessions.ts`).
   */
  lastReview?: LastReviewPayload | null;
  /**
   * The authenticated gh user's login, resolved by the same lookup as
   * `lastReview` (`viewer{login}` rides the last-review query — see
   * `github.viewerLastReview`). `undefined` when that lookup has never
   * succeeded for this session (built offline); carried from the previous
   * session over a failed refetch, same as `lastReview`.
   */
  viewerLogin?: string;
  principal?: Principal;
  accountGeneration?: number;
  baseIsMergeBase?: boolean;
  sideReadsDeferred?: boolean;
  /** Every submitted review's commit (plus thread originalCommits) on this PR — `since:` link candidates. */
  reviewCommits?: string[];
  /**
   * The cursor to page older reviews with when a `since:` oid misses
   * `reviewCommits` (design 2026-09-24 §7, `server.ensureSinceForRequest`).
   * `null` once paging has reached the start — a further miss then costs no
   * network. `undefined` means "unknown, may page": never successfully
   * resolved (built offline), or carried from a cache written before this
   * field existed — both must be treated as "try paging", not as "done".
   */
  reviewCommitsBefore?: string | null;
  /**
   * Every PR commit's own raw check contexts, keyed by oid (see
   * `github.commitChecksRollups`) — `commitViews` normalizes each entry
   * through the same `computeChecksRollup` the header's chip uses.
   * `undefined` means the lookup has never succeeded for this session (built
   * offline, or gh failed); a `null` map VALUE means GitHub itself reports no
   * rollup at all for that commit (no CI ever ran on it) — both cases render
   * nothing in the commit rail (see `CommitView.checks`'s doc), but stay
   * distinguishable here for testing.
   */
  commitChecks?: Map<string, CommitCheck[] | null>;
  commitChecksGeneration?: number;
  commitChecksCursor?: CommitChecksCursor;
  /** Background commit-checks drain state; present while pages remain to load or retry. */
  commitChecksPaging?: "loading" | "failed";
  /** Background commit-page drain state; present only while `pr.commitsEndCursor` is set. */
  commitsPaging?: "loading" | "failed";
  /**
   * What `dir` is: purr's own cache clone or somebody else's, and how much
   * history it holds as of this build. Optional only so a test can build a
   * Session by hand; `sessionPayload` reads a missing value as the
   * conservative "an unmanaged, complete clone", which offers no download
   * action and annotates nothing.
   */
  clone?: SessionClonePayload;
}

/** An open review of a GitHub pull request, served as the account in `owner`. */
export interface GitHubSession extends SessionCommon {
  /** GitHub, with its own answer the change was opened from. */
  source: GitHubSource;
  deps?: ReviewDeps;
  owner: SessionOwner;
  account: Account;
}

/**
 * An open review of a change a local provider serves. It holds no account, lease or GitHub
 * dependency: only its ledger, its clone and the scope its caches live in.
 */
export interface LocalSession extends SessionCommon {
  source: LocalSource;
  /** The change, as the dispatcher resolved it. */
  change: LocalChangeId;
  deps?: undefined;
  owner: { scope: DisposerScope; account?: undefined };
  account?: undefined;
}

/** An open review, bundling the change, its diff range, and persisted progress. */
export type Session = GitHubSession | LocalSession;

/** Whether `session` is GitHub's: the narrowing every read of its account goes through. */
export const isGitHubSession = (session: Session): session is GitHubSession =>
  session.source.provider === "github";

/** The change `session` is of, as an event names it: a local change by its id, never by triple. */
export const eventChangeOf = (session: Session): ChangeRef => {
  if (!isGitHubSession(session)) return session.change;
  const [owner = "", repo = ""] = session.repo.split("/");
  return githubChangeRef(session.account.host().host, {
    owner,
    repo,
    number: session.pr.number,
  });
};

/**
 * `session` as GitHub's, where only a GitHub session can be: a ledger or callback of GitHub's own
 * registries, which a local change never enters. Throws for a local change's session.
 */
export const asGitHubSession = (session: Session): GitHubSession => {
  if (!isGitHubSession(session)) throw new Error("a local change's session reached GitHub's path");
  return session;
};

/** Options for producing a diff scoped to the session. */
export interface DiffForOptions {
  /** The resolved scope (src/scopeResolver.ts); its two sides are the diff. */
  scope: ResolvedScope;
  path?: string;
  context?: number;
  /** Hides whitespace-only changes, derived from the shown diff (src/hideWhitespace.ts); cached separately from the default. */
  ignoreWhitespace?: boolean;
}

/**
 * How long a session build waits for its clone's fetch lane ONCE that wait has
 * become unbounded — i.e. once the clone's deepen job is in its finishing
 * `--unshallow` (`laneBusyWhen` below). Never a bound on waiting for a deepen
 * STEP: a step ends, and the queue admits a foreground caller the moment it
 * does (`src/fetchQueue.ts`, priority), so design §3.4.3's "waits for exactly
 * that one step, never the job" needs no clock.
 *
 * Bounding every foreground fetch by this instead answered `clone_busy` to the
 * second PR of a repo — and to a refresh — whenever a step ran longer than
 * this, which the adaptive controller grows steps to do (10–60 s) on purpose.
 */
const LANE_WAIT_MS = 5_000;

/**
 * Which provider serves a change: GitHub, with its own answer the change was opened from (read
 * only by GitHub's code, its session cache), or a provider that serves the change itself.
 */
export type ChangeSource = GitHubSource | LocalSource;

/** A GitHub session's change, and GitHub's own answer it was opened from. */
export interface SessionChange {
  pr: Change;
  source: GitHubSource;
}

/** A change where it is now (`owner/repo`), and what it is there. */
export interface LocatedChange {
  repo: string;
  opened: SessionChange;
}

/**
 * Reads change `number` of `repo` and where it is now: by its node id `expectedPrId` when
 * given, so a change whose repository moved is found at its new location. Read once, before
 * anything is derived from the location (the clone, the fetch, every later read and write).
 */
export const locateChange = async (
  gh: GitHub,
  repo: string,
  number: number,
  { expectedPrId, capabilities }: { expectedPrId?: string; capabilities: ProviderCapabilities },
): Promise<LocatedChange> => {
  const read = await gh.pullRequestLocated(repo, number, {
    ...(expectedPrId ? { expectedPrId } : {}),
    capabilities,
  });
  return { repo: read.repo, opened: githubSessionChange(read.pr, capabilities) };
};

/**
 * Fetches a GitHub change's commits into the clone at `dir` as `account`. GitHub's merge base is
 * resolved before the fetch takes the clone's git lock, and only when it will be used, so a
 * full clone (which computes its own) never pays for the call: `git merge-base` cannot answer
 * on a depth-limited clone whatever it fetches, and `baseRefOid` is the base branch's tip, which
 * on a change whose base has moved is not even an ancestor of head.
 */
const fetchFromGitHub = async (
  repo: string,
  change: Change,
  {
    dir,
    managed,
    previous,
    laneBusyWhen,
    deps,
    account,
    scope,
  }: {
    dir: string;
    managed: boolean;
    previous: Session | undefined;
    laneBusyWhen: (() => boolean) | undefined;
    deps: ReviewDeps | undefined;
    account: Account;
    scope: DisposerScope;
  },
): Promise<git.PullRequestRange> => {
  const gh = deps?.github;
  if (!gh || !deps) throw new Error("a GitHub change is fetched with a GitHub client");
  const needsRemoteMergeBase = managed && (await git.depthLimited(dir));
  const unchanged =
    previous &&
    previous.baseIsMergeBase &&
    change.baseTip &&
    previous.pr.baseTip === change.baseTip &&
    previous.pr.head === change.head;
  const mergeBase = needsRemoteMergeBase
    ? unchanged
      ? previous.base
      : await githubChangeOperations(
          gh,
          { repo, number: change.number, id: change.id },
          deps.capabilities,
        ).diffBase({ baseBranch: change.baseBranch, head: change.head })
    : null;
  const logPrefix = deps.logPrefix?.() ?? "";
  return git.fetchPullRequest(
    {
      number: change.number,
      baseRefName: change.baseBranch,
      headRefOid: change.head,
      ...(change.baseTip === undefined ? {} : { baseTip: change.baseTip }),
      commits: change.commits,
      ...(change.totalCommits === undefined ? {} : { totalCommits: change.totalCommits }),
    },
    {
      dir,
      managed,
      mergeBase,
      account,
      scope,
      // In full only where a server is named with it: `#number` says it all on one server.
      ...(logPrefix === ""
        ? {}
        : {
            prName: `${logPrefix}${legacyKeyAsGivenOfSlug(terminalSafe(repo), change.number)}`,
          }),
      // Bounded ONLY while the clone's deepen job is in its finishing
      // `--unshallow` — one fetch of all the remaining history — so a refresh or
      // a second PR queued behind THAT reports what is happening instead of
      // spinning silently for however long it takes. Waiting for an ordinary
      // deepen step stays unbounded by the clock: the queue lets this caller in
      // the moment that step ends, however long the step was.
      //
      // No predicate (no `Deepener` on this server, or the cwd's own clone) means
      // no bound at all: the only thing that can be ahead is another foreground
      // fetch, which is exactly what FIFO is for.
      //
      ...(laneBusyWhen === undefined
        ? {}
        : { laneTimeoutMs: LANE_WAIT_MS, laneBusyWhen: laneBusyWhen }),
    },
  );
};

const buildSession = async (
  repo: string,
  opened: SessionChange,
  dir: string,
  managed: boolean,
  ledger: Ledger,
  laneBusyWhen?: () => boolean,
  deps?: ReviewDeps,
  previous?: GitHubSession,
  keepSnapshotId = false,
): Promise<GitHubSession> => {
  // When a previous session for the same head already holds more of the PR's
  // commits than this first page (drained from GitHub, or listed by the
  // clone), carry that list forward so a rebuild for the same head does not
  // fall back to the first page again. Longer, not merely cursor-less: a
  // session saved before paging existed has GitHub's first page and no cursor.
  const { pr, source } = opened;
  const effectivePr: Change =
    pr.commitsCursor &&
    previous &&
    !previous.pr.commitsCursor &&
    previous.pr.commits.length > pr.commits.length &&
    previous.pr.head === pr.head
      ? withoutCursor({ ...pr, commits: previous.pr.commits })
      : pr;
  const ownerScope = deps?.scope ?? deps?.github?.scope;
  const acct = deps?.account ?? deps?.github?.account;
  if (!ownerScope) throw new Error("buildSession requires an owner scope");
  if (!acct) throw new Error("buildSession requires an account");
  // GitHub brings the change's commits into the clone, fetched as the serving account.
  const { head, base, history, baseIsMergeBase, commits } = await fetchFromGitHub(
    repo,
    effectivePr,
    {
      dir,
      managed,
      previous,
      laneBusyWhen,
      deps,
      account: acct,
      scope: ownerScope,
    },
  );
  // More commits remain while the provider names a next page, whatever its count says; only a
  // clone that already listed past the provider's page leaves nothing to read.
  const commitsCursor =
    commits.length > effectivePr.commits.length ? undefined : effectivePr.commitsCursor;
  const state = ledger.state;
  const owner: SessionOwner = { scope: ownerScope, account: acct };
  const session: GitHubSession = {
    snapshotId: keepSnapshotId && previous ? previous.snapshotId : randomUUID(),
    repo,
    pr: {
      ...withoutCursor({ ...effectivePr, commits }),
      ...(commitsCursor ? { commitsCursor } : {}),
    },
    source,
    head,
    base,
    baseIsMergeBase,
    ...(commitsCursor ? { commitsPaging: "loading" } : {}),
    state,
    ledger,
    dir,
    clone: { managed, history },
    deps,
    owner,
    account: owner.account,
  };
  if (session.owner.account !== session.account) {
    throw new Error("invariant: session.owner.account === session.account");
  }
  // Record the clone path (so a later `purr` from anywhere can reuse it) and
  // the PR's current title — the ONLY place purr ever learns a PR's title
  // for a repo that isn't the cwd's, so it's also the only place a saved
  // session's recents row can get one from (see `mergeRecentPrs` in
  // `sessions.ts`, which reads it back off `listSessions()`).
  //
  // This is METADATA, not a review interaction — merely opening a PR (or its
  // title drifting upstream since the last open) must never promote it in
  // the recents MRU order, so this saves with `interaction: false`, which
  // leaves `lastInteractionAt` alone (see `persist`). A
  // state file from before `lastInteractionAt` existed has no explicit stamp
  // yet, and this write itself still touches the file's mtime like any
  // write does; seed the stamp from that file's CURRENT (pre-write) mtime
  // the first time, so `listSessions`' fallback keeps reading a stable value
  // instead of the fresh mtime this write is about to produce.
  // A PR another process owns is only read here: that process records it.
  if (!ledger.readOnly && (state.repoPath !== dir || state.title !== pr.title)) {
    if (state.lastInteractionAt === undefined) {
      // The ledger's own file: where the PR was asked for, wherever it has moved since.
      state.lastInteractionAt = store.currentInteractionStamp(
        ledger.repo,
        ledger.number,
        session.account.host().host,
      );
    }
    state.repoPath = dir;
    state.title = pr.title;
    ledger.persist({ interaction: false });
  }
  return session;
};

/**
 * The ledger a CLI command reads `repo#number` on `host` through: this process's own
 * when the PR is free, or a read-only one over the state file when another
 * process owns it (spec §2.5: `status` and `sync` read without persisting
 * unless they hold the lock).
 */
export const ledgerForCli = async (
  owners: PrOwners,
  repo: string,
  number: number,
  host: string,
): Promise<Ledger> => {
  try {
    return await owners.forHost(host).acquire(repo, number);
  } catch (error) {
    if (error instanceof OwnedElsewhereError) {
      const [owner = "", name = ""] = repo.split("/");
      return createReadOnlyLedger(
        githubChangeRef(host, { owner, repo: name, number }),
        repo,
        number,
        store.load(repo, number, host),
      );
    }
    throw error;
  }
};

/**
 * Builds the session of a change a local provider serves, from local dependencies only: the
 * change's bound `source` (its operations and its fetch), its ledger, its clone and the scope its
 * caches live in. No account, lease or GitHub client is reachable from it.
 */
export const buildLocalSession = async (
  change: LocalChangeId,
  source: LocalSource,
  { ledger, dir, scope }: { ledger: Ledger; dir: string; scope: DisposerScope },
): Promise<LocalSession> => {
  const pr = await source.operations.open();
  const { head, base, history, baseIsMergeBase, commits } = await source.fetch(dir, pr);
  // More commits remain while the provider names a next page, unless the clone listed past it.
  const commitsCursor = commits.length > pr.commits.length ? undefined : pr.commitsCursor;
  return {
    snapshotId: randomUUID(),
    repo: `${change.display.owner}/${change.display.repo}`,
    pr: { ...withoutCursor({ ...pr, commits }), ...(commitsCursor ? { commitsCursor } : {}) },
    source,
    change,
    head,
    base,
    baseIsMergeBase,
    ...(commitsCursor ? { commitsPaging: "loading" } : {}),
    state: ledger.state,
    ledger,
    dir,
    clone: { managed: false, history },
    owner: { scope },
  };
};

/** What a terminal command opens a local provider's change with. */
export interface LocalOpen {
  dispatch: ChangeDispatch;
  sessions: LocalSessions;
}

/**
 * What a terminal command's `target` names: a local provider's change (opened through that
 * provider), or the text GitHub resolves. A locator is always resolved by a dispatcher (`local`'s,
 * or one with no local provider registered, on `github`'s host), its refusal thrown as its error;
 * a GitHub locator becomes its `owner/repo#number`.
 */
const cliTarget = async (
  target: string | undefined,
  github: GitHub | undefined,
  local: LocalOpen | undefined,
): Promise<{ local: LocalChangeId; open: () => Promise<LocalSession> } | { text?: string }> => {
  const text = target?.trim();
  const provider = text === undefined ? null : locatorProvider(text);
  if (text === undefined || provider === null) {
    return target === undefined ? {} : { text: target };
  }
  // Only a GitHub locator needs the account's host: any other is refused without one.
  const dispatch =
    local?.dispatch ??
    createChangeDispatch({
      providers: new Map(),
      hosts: new Set(
        provider === GITHUB_PROVIDER ? [requireGitHub(github).account.host().host] : [],
      ),
    });
  const resolution = await dispatch.resolveLocator(text);
  if ("refused" in resolution) throw new Error(resolution.refused.error);
  const { id } = resolution;
  if (id.kind === "github") return { text: legacyKey(id.ref) };
  if (!local) throw new Error(`no local provider serves ${text}`);
  return { local: id, open: () => local.sessions.open(id) };
};

/**
 * Why a terminal command cannot act on `target`, decided before any account exists: text naming
 * a local provider's change that none of `providers` (none, on the command line today) serves.
 * Null for anything else, which the command resolves as before.
 */
export const terminalLocatorRefusal = (
  target: string | undefined,
  providers: LocalProviders = new Map(),
): string | null => {
  const text = target?.trim();
  const provider = text === undefined ? null : locatorProvider(text);
  if (text === undefined || provider === null || provider === GITHUB_PROVIDER) return null;
  // A local provider's locator names no GitHub host, so none is needed to say who serves it.
  const classified = createChangeDispatch({ providers, hosts: new Set() }).classifyLocator(text);
  return "refused" in classified ? classified.refused.error : null;
};

const requireGitHub = (github: GitHub | undefined): GitHub => {
  if (!github) throw new Error("openSession requires github in deps");
  return github;
};

/**
 * Opens a PR resolved from the cwd's repo (the classic `purr [pr]` path). A target naming a
 * local provider's change opens through that provider, before any GitHub read or lease.
 */
export const openSession = async (
  target: string | undefined,
  owners: PrOwners,
  cliDeps: Omit<ReviewDeps, "capabilities">,
  source: CapabilitySource,
  local?: LocalOpen,
): Promise<Session> => {
  const named = await cliTarget(target, cliDeps.github, local);
  if ("local" in named) return named.open();
  const gh = requireGitHub(cliDeps.github);
  const capabilities = source(gh.account.host().host);
  const { repo, pr } = await gh.pullRequest(named.text, { capabilities });
  // The session is the PR's own repo throughout: its ledger, its reads and its writes. The cwd
  // clone is what the commits are fetched into, so a PR of another repo has nothing to build on.
  const cloneRepo = await gh.currentRepo();
  if (repo.toLowerCase() !== cloneRepo.toLowerCase()) {
    throw new Error(
      `pull request ${pr.number} is in ${repo}, not in this clone's repo (${cloneRepo})`,
    );
  }
  const deps: ReviewDeps = { ...cliDeps, capabilities };
  // Record the clone's toplevel, not a possibly-transient subdirectory.
  const dir = (await git.gitOrNull("rev-parse", "--show-toplevel"))?.trim() || process.cwd();
  // The cwd is the user's own clone by construction — never purr's cache, so
  // never a directory purr will run a fetch job in.
  const ledger = await ledgerForCli(owners, repo, pr.number, gh.account.host().host);
  const scope = deps.scope ?? gh.scope;
  const opened = githubSessionChange(pr, capabilities);
  const session = await buildSession(repo, opened, dir, false, ledger, undefined, {
    ...deps,
    scope,
    github: gh,
  });
  // `commitViews` reads every merge commit's resolved scope from the cache.
  // `sessions.ts` warms beside its GitHub calls; this caller has none.
  await warmMergeCommits(session);
  return session;
};

/**
 * `purr sync`: opens the PR with its provider's column from `source` and pushes its reviewed-file
 * marks; nothing is pushed where the provider has none.
 */
export const syncCommand = async (
  target: string | undefined,
  owners: PrOwners,
  cliDeps: Omit<ReviewDeps, "capabilities">,
  source: CapabilitySource,
  local?: LocalOpen,
): Promise<SyncViewedResult> => {
  // Sync pushes Viewed marks to GitHub: a local change's provider has none to push to.
  const named = await cliTarget(target, cliDeps.github, local);
  if ("local" in named) throw new UnservedOperationError("sync");
  return syncViewed(await openSession(named.text, owners, cliDeps, source));
};

/** Options for opening a PR against an explicit repo and clone directory. */
export interface OpenSessionForOptions {
  repo: string;
  number: number;
  dir: string;
  /**
   * Whether `dir` is purr's own cache clone. Decided by the CALLER
   * (`sessions.ts`, which owns the cache layout) rather than probed here, so
   * this module never needs to know where the cache lives. Defaults to false:
   * the conservative answer, and the right one for every caller that passes an
   * explicit path it found some other way.
   */
  managed?: boolean;
  /**
   * Whether waiting for this clone's fetch lane is currently unbounded — the
   * deepen job's finishing `--unshallow`. Passed down from whoever owns the
   * `Deepener` (`sessions.ts#createOpenFn`); absent means "nothing here runs
   * multi-minute fetches", and the wait is then never cut short.
   */
  laneBusyWhen?: () => boolean;
  /** The PR's acquired ledger: the session serves its state. */
  ledger: Ledger;
  deps?: Omit<ReviewDeps, "capabilities">;
  /** What the PR's provider supports: its host's column. */
  capabilities: ProviderCapabilities;
  github?: GitHub;
  connectivity?: connectivity.Connectivity;
  viewedSync?: ViewedSyncType;
  baseChangeDeps?: BaseChangeDeps;
  expectedPrId?: string;
  previous?: GitHubSession;
  /**
   * The change already located (`locateChange`), and `repo` its location: built from as it
   * is, never read again. Without it, the change is located here.
   */
  located?: LocatedChange;
  keepSnapshotId?: boolean;
}

/** Opens a PR by explicit `owner/repo` + number against a known clone. */
export const openSessionFor = async ({
  repo,
  number,
  dir,
  managed = false,
  laneBusyWhen,
  ledger,
  deps,
  github: explicitGithub,
  connectivity: explicitConnectivity,
  viewedSync: explicitViewedSync,
  baseChangeDeps: explicitBaseChangeDeps,
  expectedPrId,
  previous,
  located: explicitLocated,
  keepSnapshotId,
  capabilities,
}: OpenSessionForOptions): Promise<GitHubSession> => {
  const effectiveDeps: ReviewDeps = {
    ...deps,
    capabilities,
    // Opened without deps (an explicit `github` only, as the terminal and tests do): one
    // identity, so no "you" set. The server's builds always pass deps (`sessions.ts`).
    youLogins: deps?.youLogins ?? (() => undefined),
    ...(explicitGithub ? { github: explicitGithub } : {}),
    ...(explicitConnectivity ? { connectivity: explicitConnectivity } : {}),
    ...(explicitViewedSync ? { viewedSync: explicitViewedSync } : {}),
    ...(explicitBaseChangeDeps ? { baseChangeDeps: explicitBaseChangeDeps } : {}),
    scope: deps?.scope ?? explicitGithub?.scope,
    account: deps?.account ?? explicitGithub?.account,
  };
  // A PR read here is narrowed as it is parsed, and found wherever its repository moved; a
  // given one is the serving session's own, at the serving session's location.
  const locate = async (): Promise<LocatedChange> => {
    const gh = effectiveDeps.github;
    if (!gh) throw new Error("openSessionFor locates a change with github in deps or options");
    return locateChange(gh, repo, number, {
      ...(expectedPrId ? { expectedPrId } : {}),
      capabilities,
    });
  };
  const located = explicitLocated ?? (await locate());
  return buildSession(
    located.repo,
    located.opened,
    dir,
    managed,
    ledger,
    laneBusyWhen,
    effectiveDeps,
    previous,
    keepSnapshotId,
  );
};

/**
 * Persists a session's state through its ledger AND stamps
 * `lastInteractionAt` — the explicit MRU signal `listSessions` sorts recents
 * by (see its doc in `state.ts`). Every call site here is a REAL review
 * interaction (a viewed toggle, a note, a migrated draft); `buildSession`'s
 * metadata-only repoPath/title write passes `interaction: false` instead, so
 * opening a PR (or its title merely drifting upstream) never promotes it in
 * that order. Throws once the ledger is closing (another owner may follow).
 */
export const persist = (
  session: Session,
  { interaction = true }: { interaction?: boolean } = {},
): void => {
  // A background write (the Viewed import) is not the reviewer acting, so it
  // leaves the interaction stamp — and the recents order — alone.
  session.ledger.persist({ interaction });
};

/** Per-file churn + generated-status, keyed by path — `churnBreakdown`'s and the
 * per-file/per-commit `FileView` fields' shared building block. */
interface FileChurnInfo {
  additions: number;
  deletions: number;
  generated: boolean;
}

/**
 * Resolves generated status per file (via `checkAttrGenerated` read at `rev`)
 * and indexes `numstats` by path, so both `buildChurnPayload` and the
 * per-file `FileView` enrichment can share one `numstat` + `check-attr` pair
 * of git spawns instead of each recomputing it.
 */
const churnInfoByPath = async (
  numstats: git.FileNumstat[],
  rev: string,
  dir?: string,
): Promise<Record<string, FileChurnInfo>> => {
  const attrs = await git.checkAttrGenerated(
    rev,
    numstats.map((file) => file.path),
    dir,
  );
  const result: Record<string, FileChurnInfo> = Object.create(null);
  for (const file of numstats) {
    result[file.path] = {
      additions: file.additions,
      deletions: file.deletions,
      generated: isGeneratedFile(
        file.path,
        Object.hasOwn(attrs, file.path) ? attrs[file.path] : undefined,
      ),
    };
  }
  return result;
};

/** The most generated-file entries `churnBreakdown` puts in the payload. */
const MAX_CHURN_FILES = 50;

/**
 * Splits `numstats` (already resolved against `churnInfo`'s generated flags)
 * into a `ChurnPayload`: hand-written totals, generated totals + a
 * descending-churn-ordered, capped file list (`totalFiles` stays uncapped so
 * the client's "+N more" is accurate past the cap), and a suffix breakdown
 * (`suffixes`) over the *combined* hand-written + generated files — see
 * `aggregateSuffixes` in `src/suffix.ts`. Shared by the head diff's
 * breakdown, each commit's own, and each commit range's.
 */
const buildChurnPayload = (
  numstats: git.FileNumstat[],
  churnInfo: Record<string, FileChurnInfo>,
): ChurnPayload => {
  const handwritten = { additions: 0, deletions: 0 };
  const generatedFiles: ChurnFileEntry[] = [];
  for (const file of numstats) {
    const info = Object.hasOwn(churnInfo, file.path) ? churnInfo[file.path] : undefined;
    if (info?.generated) {
      generatedFiles.push(file);
    } else {
      handwritten.additions += file.additions;
      handwritten.deletions += file.deletions;
    }
  }
  generatedFiles.sort(
    (a, b) =>
      b.additions + b.deletions - (a.additions + a.deletions) || a.path.localeCompare(b.path),
  );
  const generated = generatedFiles.reduce(
    (sum, file) => ({
      additions: sum.additions + file.additions,
      deletions: sum.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
  return {
    handwritten,
    generated: {
      ...generated,
      totalFiles: generatedFiles.length,
      files: generatedFiles.slice(0, MAX_CHURN_FILES),
    },
    suffixes: aggregateSuffixes(numstats),
  };
};

/** A file lacking a churn-info entry (shouldn't happen — `numstat` and
 * `name-status` are both `-M`-resolved against the same range) falls back to
 * zero churn rather than throwing, so a mismatch degrades instead of 500ing. */
const ZERO_CHURN: FileChurnInfo = { additions: 0, deletions: 0, generated: false };

/**
 * Per-commit file lists, each file carrying its blob at that commit plus its
 * own churn (additions/deletions/generated) and the commit's overall
 * hand-written-vs-generated split (`churn`) — the commit rail's per-file and
 * per-commit churn widgets' data source (feature 19). The churn numstat is
 * one extra `git diff --numstat` per commit (parent..commit, same range
 * `filesInCommit` already covers via `git show`); `commitViews` as a whole
 * is memoized by the session manager, so this only runs once per PR-open.
 */
/**
 * One commit's `CommitView.checks`, off the session's pre-fetched
 * `commitChecks` map (see `attachCommitChecks`): `undefined` (never fetched)
 * or a `null` map entry (GitHub reports no rollup at all for this commit)
 * both resolve to `null` here — see `Session.commitChecks`'s doc for why
 * those stay distinguishable upstream but not in what the rail renders.
 */
export const commitChecksFor = (
  commitChecks: Session["commitChecks"],
  oid: string,
): ChecksRollupPayload | null => {
  const raw = commitChecks?.get(oid);
  return raw ? computeChecksRollup(raw) : null;
};

export const validCommitChecks = (
  session: Session,
  currentGeneration: number,
): Map<string, CommitCheck[] | null> | undefined => {
  if (
    session.commitChecks === undefined ||
    session.commitChecksGeneration === undefined ||
    session.commitChecksGeneration !== currentGeneration
  ) {
    return undefined;
  }
  return session.commitChecks;
};

export const commitChecksPayload = async (
  session: Session,
  currentGeneration?: number,
): Promise<CommitChecksPayload> => {
  const gen = currentGeneration !== undefined ? currentGeneration : session.account?.generation();
  const checksMap = gen !== undefined ? validCommitChecks(session, gen) : session.commitChecks;
  const loading = Boolean(checksMap && session.commitChecksPaging === "loading");
  const shapes = await commitShapes(session);
  const checks: Record<string, ChecksRollupPayload> = {};
  for (const s of shapes) {
    const rollup = commitChecksFor(checksMap, s.oid);
    if (rollup) checks[s.oid] = rollup;
  }
  if (checksMap) {
    for (const [oid] of checksMap) {
      if (checks[oid]) continue;
      const rollup = commitChecksFor(checksMap, oid);
      if (rollup) checks[oid] = rollup;
    }
  }
  return { checks, loading };
};

/** A base..rev file's shape independent of reviewed state — everything
 * `viewShapeBetween` needs `git` for (blob, churn, generated). Splitting this
 * out of `FileView` is what lets `headShapeCache` below cache it across
 * reviewed-state mutations: none of these fields change when a file is
 * reviewed, only the review records `scopeCoverage` reads do. */
type FileShape = Omit<FileView, "reviewed">;

type CommitShape = Omit<CommitView, "files" | "reviewedCount" | "checks" | "fileCount" | "mode"> & {
  files: FileShape[];
};

export const invalidateCommitShapes = async (
  session: Session,
  options?: { stillCurrent?: () => boolean },
): Promise<void> => {
  await publishOn(
    session,
    () => {
      const scope = session.owner.scope;
      reviewCachesOf(scope).commitShapeCache.delete(session);
      advanceHistoryGeneration(session);
    },
    options,
  );
};

/**
 * Every PR commit's shape, built once per session; concurrent callers share
 * the build, and `invalidateCommitShapes` drops it (a build already running
 * then finishes for the callers that awaited it, without being kept).
 */
export const commitShapes = async (session: Session): Promise<CommitShape[]> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).commitShapeCache;
  const answer = await cache.get(session, async () => {
    const shapes = await buildCommitShapes(session);
    return { kind: "ok", value: shapes };
  });
  return answer.value;
};

export const peekCommitShapes = (session: Session): CommitShape[] | undefined =>
  reviewCachesOf(sessionScopeOf(session)).commitShapeCache.peek(session)?.value;

/**
 * Commits whose shapes are built at once. Each is half a dozen short git
 * reads, so a PR's commits overlap well; four already takes nearly all of
 * the gain over one at a time, and leaves room for the other git work a
 * refresh runs beside it.
 */
const COMMIT_SHAPE_CONCURRENCY = 4;

const buildCommitShapes = async (session: Session): Promise<CommitShape[]> => {
  const { pr, dir } = session;
  const commits = pr.commits ?? [];
  // The PR's parents in one batched read before the workers start: each
  // worker's first step needs them.
  if (commits.length > 0) await parentMapOf(session);
  return mapBounded(commits, COMMIT_SHAPE_CONCURRENCY, async (commit): Promise<CommitShape> => {
    const meta = await git.commitMeta(commit.oid, dir);

    const { parents } = await parentEntryOf(session, commit.oid);
    const resolved = await resolvedScope(session, { kind: "commit", oid: commit.oid });
    const left = resolved.left;
    const baseline = resolved.baseline;
    const baselineReason = resolved.reason;

    const changed = await git.filesInRange(left, commit.oid, dir);
    const blobs = await git.blobsAt(
      commit.oid,
      changed.map((file) => file.path),
      dir,
    );
    let numstats: git.FileNumstat[];
    try {
      numstats = await git.numstatInRange(left, commit.oid, dir);
    } catch (err) {
      if ((await git.hasCommit(commit.oid, dir)) && parents.length === 0) {
        numstats = await git.numstatInRange(git.EMPTY_TREE_SHA, commit.oid, dir);
      } else {
        throw err;
      }
    }
    const churnInfo = await churnInfoByPath(numstats, commit.oid, dir);
    const files: FileShape[] = changed.map((file) => {
      const blob = blobs[file.path] ?? store.ABSENT_BLOB;
      const info = churnInfo[file.path] ?? ZERO_CHURN;
      // A replayed merge's left side is tree T: blame and commit-anchored
      // comments need the commit holding that blob, as range views carry.
      const leftCommit = leftCommitOf(resolved, file);
      return {
        ...file,
        blob,
        additions: info.additions,
        deletions: info.deletions,
        generated: info.generated,
        ...(leftCommit === undefined ? {} : { leftCommit }),
        ...(replayConflictOf(resolved, file) ? { replayConflict: true as const } : {}),
      };
    });
    return {
      ...meta,
      files,
      churn: buildChurnPayload(numstats, churnInfo),
      left,
      baseline,
      baselineReason,
      resolution: resolutionOf(resolved),
    };
  });
};

export const commitViews = async (
  session: Session,
  mode: WhitespaceMode,
): Promise<CommitView[]> => {
  const shapes = await commitShapes(session);
  const headFiles = (await headShape(session)).files;
  const headPaths = new Set<string>();

  const parent = new Map<string, string>();
  const find = (p: string): string => {
    if (!parent.has(p)) parent.set(p, p);
    if (parent.get(p) !== p) parent.set(p, find(parent.get(p)!));
    return parent.get(p)!;
  };
  const union = (p1: string, p2: string): void => {
    if (!p1 || !p2) return;
    const r1 = find(p1);
    const r2 = find(p2);
    if (r1 !== r2) parent.set(r1, r2);
  };

  for (const f of headFiles) if (f.oldPath) union(f.path, f.oldPath);
  for (const shape of shapes) {
    for (const f of shape.files) if (f.oldPath) union(f.path, f.oldPath);
  }

  for (const f of headFiles) {
    headPaths.add(find(f.path));
  }

  const views: CommitView[] = [];
  for (const shape of shapes) {
    const coverage = await scopeCoverage(session, { kind: "commit", oid: shape.oid }, mode);
    const files = shape.files.map((file) => ({
      ...file,
      ...reviewedFields(file, coverage.get(file.path)),
      survivesToHead: headPaths.has(find(file.path)),
    }));
    const tally = scopeTally(files, coverage, mode);
    views.push({
      ...shape,
      files,
      fileCount: tally.counted.length,
      reviewedCount: tally.reviewed,
      mode,
    });
  }
  return views;
};

/**
 * The shared base..rev shape builder: `rev`'s name-status file list against
 * `base`, each file carrying its blob at `rev` (so reviewed state and notes
 * key exactly as the scope displays it) and its own churn, plus the span's
 * overall hand-written/generated split. This is the expensive half of
 * `viewBetween` (several `git` spawns over every changed file) — `headView`
 * (base..head) and `rangeView` (from^..to) both build on it, but only
 * `headView`'s result is cached (see `headShapeCache`).
 */
const viewShapeBetween = async (
  dir: string | undefined,
  base: string,
  rev: string,
): Promise<{ files: FileShape[]; churn: ChurnPayload }> => {
  const changed = await git.filesInRange(base, rev, dir);
  const blobs = await git.blobsAt(
    rev,
    changed.map((file) => file.path),
    dir,
  );
  const numstats = await git.numstatInRange(base, rev, dir);
  const churnInfo = await churnInfoByPath(numstats, rev, dir);
  const files = changed.map((file) => {
    const blob = blobs[file.path] ?? store.ABSENT_BLOB;
    const info = churnInfo[file.path] ?? ZERO_CHURN;
    return {
      ...file,
      blob,
      additions: info.additions,
      deletions: info.deletions,
      generated: info.generated,
    };
  });
  return { files, churn: buildChurnPayload(numstats, churnInfo) };
};

/**
 * Caches `viewShapeBetween(session.base, session.head)` per session object
 * — keyed by identity, not by an explicit invalidation call, because a
 * session's `base`/`head` never change in place; a refresh always builds a
 * brand-new `Session` (see `buildSession`/`sessionManager.rebuild`), which
 * simply misses this `WeakMap` and starts a fresh entry while the old
 * session (and its cache entry) gets garbage-collected.
 *
 * This is what makes marking a file reviewed cheap again: before this cache,
 * every `setFileReviewed` → `summary` round trip re-ran the full `git`
 * spawn set (name-status, batched blob lookups, numstat, check-attr) over
 * every changed file in the PR just to report a `{ total, reviewed,
 * remaining }` count — none of which depends on the git spawns at all, only
 * on the review records projected onto the files this cache has on hand. The
 * `base`/`head` fields are a defensive double-check, not the real guard.
 */
export type HeadShapeResult = { files: FileShape[]; churn: ChurnPayload };

export const headShape = async (session: Session): Promise<HeadShapeResult> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).headShapeCache;
  const answer = await cache.get(session, async () => {
    const shape = await viewShapeBetween(session.dir, session.base, session.head);
    return { kind: "ok", value: shape };
  });
  return answer.value;
};

export const peekHeadShape = (session: Session): HeadShapeResult | undefined =>
  reviewCachesOf(sessionScopeOf(session)).headShapeCache.peek(session)?.value;

/**
 * A shape file's reviewed verdict and coverage, read off `scopeCoverage`
 * (see `coverageCounts`).
 */
const reviewedFields = (
  file: FileShape,
  cov: FileCoverage | undefined,
): Pick<FileView, "reviewed" | "coverage" | "nothingToReview" | "lineless"> => ({
  reviewed: cov?.reviewed ?? false,
  coverage: coverageCounts(cov, file),
  ...(cov?.nothingToReview ? { nothingToReview: true } : {}),
  ...(cov?.lineless ? { lineless: true } : {}),
});

/** Applies `session.state`'s current reviewed verdicts onto a cached
 * (reviewed-independent) shape — the cheap part of `viewBetween`, no `git`
 * spawns involved. */
import type { Scope } from "@purr/scope";
const applyReviewed = async (
  session: Session,
  shape: { files: FileShape[]; churn: ChurnPayload },
  scope: Scope | undefined,
  mode: WhitespaceMode,
): Promise<{
  files: FileView[];
  churn: ChurnPayload;
}> => {
  const headFiles = (await headShape(session)).files;
  const headPaths = new Set<string>();

  const parent = new Map<string, string>();
  const find = (p: string): string => {
    if (!parent.has(p)) parent.set(p, p);
    if (parent.get(p) !== p) parent.set(p, find(parent.get(p)!));
    return parent.get(p)!;
  };
  const union = (p1: string, p2: string): void => {
    if (!p1 || !p2) return;
    const r1 = find(p1);
    const r2 = find(p2);
    if (r1 !== r2) parent.set(r1, r2);
  };

  for (const f of headFiles) if (f.oldPath) union(f.path, f.oldPath);
  for (const f of shape.files) if (f.oldPath) union(f.path, f.oldPath);

  for (const f of headFiles) {
    headPaths.add(find(f.path));
  }

  const coverage = await scopeCoverage(session, scope, mode);

  return {
    files: shape.files.map((file) => ({
      ...file,
      ...reviewedFields(file, coverage.get(file.path)),
      survivesToHead: headPaths.has(find(file.path)),
    })),
    churn: shape.churn,
  };
};

/**
 * The shared base..rev view builder: same contract as `viewShapeBetween`
 * plus each file's live reviewed flag. The base..head span (the common
 * case) rides `headShapeCache`; any other span (a commit or range scope)
 * always rebuilds — those aren't hit on every reviewed toggle, so caching
 * them isn't worth the extra invalidation surface.
 */
const viewBetween = async (
  session: Session,
  base: string,
  rev: string,
  options: { scope?: Scope; mode: WhitespaceMode },
): Promise<{ files: FileView[]; churn: ChurnPayload }> => {
  const shape =
    base === session.base && rev === session.head
      ? await headShape(session)
      : await viewShapeBetween(session.dir, base, rev);
  return applyReviewed(session, shape, options.scope, options.mode);
};

/** The cumulative diff's files, reviewed against the blob each has at head,
 * each carrying its own churn and generated status (same source as
 * `churnBreakdown`, computed once and shared). */
export const headView = async (session: Session, mode: WhitespaceMode): Promise<FileView[]> =>
  (await viewBetween(session, session.base, session.head, { mode })).files;

/**
 * The combined view of a contiguous commit span, GitHub's "Files changed for
 * a range of commits": everything the range's commits introduced
 * (`from^..to`), with blobs — and so reviewed-state display — resolved at
 * `to`, mirroring how a single-commit scope resolves at its own commit.
 * `range` must already be validated against the PR's commit list (see
 * `resolveRange` in `src/range.ts`).
 *
 * `resolution` is a since scope's baseline (design 2026-09-24 §7), and is
 * REQUIRED for one (`range.reviewed` set): it adds `baseline` to the payload,
 * the session's resolved since revisions (`sinceRevs`, so a client learns a
 * newly resolved R and T with the view that introduced them) and, per file,
 * `leftCommit` — the commit whose blob is genuinely this file's left side,
 * for blame and commit-anchored comments to resolve against instead of the
 * replayed tree (which has no commit of its own). A since range without its
 * resolution is a server bug, never an implicit cache read.
 */
export type RangeView = Omit<RangeViewPayload, "stamp" | "identity" | "complete">;

export const rangeView = async (
  session: Session,
  resolved: ResolvedScope,
  mode: WhitespaceMode,
): Promise<RangeView> => {
  const view = await viewBetween(session, resolved.left, resolved.right, {
    scope: resolved.scope,
    mode,
  });
  return {
    from: resolved.scope.kind === "range" ? resolved.scope.from : resolved.left,
    to: resolved.right,
    left: resolved.left,
    baseline: resolved.baseline,
    ...(resolved.reason === undefined ? {} : { baselineReason: resolved.reason }),
    resolution: resolutionOf(resolved),
    sinceRevs: [...knownScopeRevs(session)],
    ...(resolved.reviewed === undefined ? {} : { reviewed: resolved.reviewed }),
    files: view.files.map((file) => {
      const leftCommit = leftCommitOf(resolved, file);
      return {
        ...file,
        ...(leftCommit === undefined ? {} : { leftCommit }),
        ...(replayConflictOf(resolved, file) ? { replayConflict: true as const } : {}),
      };
    }),
    churn: view.churn,
    mode,
  };
};

/** A last review's anchor token: which review, by commit and submit time (opaque to clients). */
export const lastReviewAnchor = (reviewedOid: string, submittedAt: string): string =>
  createHash("sha256").update(`${reviewedOid}\u0000${submittedAt}`).digest("hex").slice(0, 16);

export const lastReviewPayloadFor = async (
  session: Session,
  review: LastOwnReview,
  baseChanged: boolean,
  deps?: ScopeDeps,
  reviewCommits?: readonly string[],
): Promise<LastReviewPayload> => {
  const scopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      connectivity: session.deps?.connectivity,
      account: session.account,
      scope: sessionScopeOf(session),
    });
  const effectiveDeps = reviewCommits ? { ...scopeDeps, reviewCommits } : scopeDeps;
  const resolved = await ensureScope(session, { kind: "since", oid: review.oid }, effectiveDeps);
  return {
    anchor: lastReviewAnchor(resolved.reviewed!, review.submittedAt),
    reviewedOid: resolved.reviewed!,
    reviewedShort:
      (await git.shortOid(resolved.reviewed!, session.dir)) ?? resolved.reviewed!.slice(0, 7),
    submittedAt: review.submittedAt,
    state: review.state,
    status: resolved.status!,
    baseline: resolved.baseline,
    ...(resolved.reason === undefined ? {} : { baselineReason: resolved.reason }),
    baseChanged,
    ...(review.by === undefined ? {} : { by: review.by }),
  };
};

/** The one rebuild of a `LastOwnReview` from a stored payload, `by` included. */
export const viewerReviewOf = (payload: LastReviewPayload): LastOwnReview => ({
  oid: payload.reviewedOid,
  submittedAt: payload.submittedAt,
  state: payload.state,
  ...(payload.by === undefined ? {} : { by: payload.by }),
});

/**
 * The user's other logins for `session`'s last-review read (spec §4): the server's "you" set
 * minus the session's own login (`sameLogin`); [] when the set is absent (fewer than two
 * identities can act) or there are no deps. The only caller of `ReviewDeps.youLogins`.
 * `viewerLastReview` filters its query's own `viewer.login` again, the authoritative one when
 * the session has not learnt its login yet; the two never disagree about a known login.
 */
export const otherLoginsOf = (
  session: Session,
  deps: ReviewDeps | undefined,
): readonly string[] => {
  const you = deps?.youLogins();
  if (!you) return [];
  const state = session.account?.state();
  const own = session.viewerLogin ?? (state?.kind === "signed-in" ? state.principal.login : null);
  return own === null ? you : you.filter((login) => !sameLogin(login, own));
};

/** Which review a since entry is anchored on, or null without one. */
const reviewAnchor = (r: LastReviewPayload | null | undefined): string | null =>
  r ? r.anchor : null;

export interface RereadController {
  readonly resetEpoch: number;
  readonly epoch?: number;
  reread(session: Session): Promise<boolean>;
  reset(newGen?: number): void;
  dispose(): void;
  isDisposed(): boolean;
}

interface ParkedWaiter {
  resetEpoch: number;
  accountGeneration: number;
  currency: CurrencyCheck;
  resolve: (value: boolean) => void;
  reject: (reason: unknown) => void;
}

interface SessionQueue {
  running: boolean;
  waiters: ParkedWaiter[];
  owningSet: Set<SessionQueue>;
}

export const createRereadController = (options: {
  account: Account;
  scope: DisposerScope;
}): RereadController => {
  let resetEpoch = 0;
  let disposed = false;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: review reread session queues
  let sessionQueues = new WeakMap<Session, SessionQueue>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: active review reread queues
  let activeQueues = new Set<SessionQueue>();

  const getOrCreateQueue = (session: Session): SessionQueue => {
    let q = sessionQueues.get(session);
    if (!q) {
      q = { running: false, waiters: [], owningSet: activeQueues };
      sessionQueues.set(session, q);
    }
    return q;
  };

  const executeReread = async (session: Session, currency: CurrencyCheck): Promise<boolean> => {
    if (disposed) return false;
    const canPublish = () => currency.check();

    if (!canPublish()) return false;

    const before = reviewAnchor(session.lastReview);
    const scopeDeps =
      session.deps?.scopeDeps ??
      createScopeDeps({
        connectivity: session.deps?.connectivity,
        account: options.account,
        scope: options.scope,
      });

    await attachLastReview(
      session,
      session.lastReview,
      session.viewerLogin,
      session.reviewCommits,
      session.reviewCommitsBefore,
      scopeDeps,
      { lookup: true, reviewDeps: session.deps, stillCurrent: canPublish },
    );

    if (!canPublish()) return false;
    return reviewAnchor(session.lastReview) !== before;
  };

  const runNext = async (queue: SessionQueue, session: Session): Promise<void> => {
    while (queue.waiters.length > 0) {
      const waiter = queue.waiters.shift()!;
      if (disposed) {
        waiter.reject(new DisposedError("Reread controller disposed"));
        continue;
      }
      if (!waiter.currency.check()) {
        waiter.reject(new AccountChangedError("Reread abandoned due to account change"));
        continue;
      }
      try {
        const res = await executeReread(session, waiter.currency);
        waiter.resolve(res);
      } catch (err) {
        waiter.reject(err);
      }
    }
    queue.running = false;
    queue.owningSet.delete(queue);
  };

  const controller: RereadController = {
    get resetEpoch() {
      return resetEpoch;
    },
    get epoch() {
      return resetEpoch;
    },
    async reread(session: Session): Promise<boolean> {
      if (disposed) {
        return Promise.reject(new DisposedError("Reread controller disposed"));
      }
      const queue = getOrCreateQueue(session);
      const currency = captureCurrency(controller, options.account);

      if (queue.running) {
        const { promise, resolve, reject } = Promise.withResolvers<boolean>();
        queue.waiters.push({
          resetEpoch: currency.resetEpoch,
          accountGeneration: currency.accountGeneration!,
          currency,
          resolve,
          reject,
        });
        queue.owningSet.add(queue);
        return promise;
      }

      queue.running = true;
      queue.owningSet.add(queue);

      let result: boolean;
      try {
        result = await executeReread(session, currency);
      } finally {
        void runNext(queue, session);
      }
      return result;
    },
    reset(_accountGeneration?: number): void {
      resetEpoch += 1;
      const oldQueues = activeQueues;
      sessionQueues = new WeakMap<Session, SessionQueue>();
      activeQueues = new Set<SessionQueue>();
      for (const q of oldQueues) {
        const waiters = q.waiters.splice(0);
        for (const w of waiters) {
          w.reject(new AccountChangedError("Reread abandoned due to account change"));
        }
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      resetEpoch += 1;
      unregisterScoped();
      const oldQueues = activeQueues;
      sessionQueues = new WeakMap<Session, SessionQueue>();
      activeQueues = new Set<SessionQueue>();
      for (const q of oldQueues) {
        const waiters = q.waiters.splice(0);
        for (const w of waiters) {
          w.reject(new DisposedError("Reread controller disposed"));
        }
      }
    },
    isDisposed(): boolean {
      return disposed;
    },
  };

  const unregisterScoped = registerAccountScoped(options.account, options.scope, {
    name: "rereads",
    reset(accountGen) {
      controller.reset(accountGen);
    },
  });

  options.scope.add(() => {
    controller.dispose();
  });

  return controller;
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: reread controllers by scope
const rereadControllersByScope = new WeakMap<DisposerScope, Map<Account, RereadController>>();

export const getRereadController = (account: Account, scope: DisposerScope): RereadController => {
  let byAccount = rereadControllersByScope.get(scope);
  if (!byAccount) {
    byAccount = new Map<Account, RereadController>();
    rereadControllersByScope.set(scope, byAccount);
  }
  let controller = byAccount.get(account);
  if (!controller || controller.isDisposed()) {
    controller = createRereadController({ account, scope });
    byAccount.set(account, controller);
  }
  return controller;
};

/**
 * Re-reads the viewer's last review after purr itself published one: a
 * review submit, or a single comment or reply GitHub recorded as a submitted
 * review of its own. Purr's own posts never light the refresh badge, so
 * without this "since my review" would stay anchored on the previous review
 * until a manual refresh. Best-effort, like every `attachLastReview`.
 * A session's re-reads run one at a time: two posts close together would
 * otherwise race their lookups, and the older answer could land last.
 * Answers whether the last review moved (another review, or none).
 */
export const rereadLastReview = (session: Session): Promise<boolean> => {
  // Re-reads run per account; a local change's are its provider's own.
  if (!isGitHubSession(session)) return rereadLocalLastReview(session);
  const scope = sessionScopeOf(session);
  const controller = getRereadController(session.account, scope);
  return controller.reread(session);
};

/**
 * A local change's last own review, read from its provider, installed as the session's "since my
 * review" anchor (with its viewer and review commits). Answers whether the anchor moved. The
 * provider names no other logins of the user's. Its base changes are not replayed (there is no
 * GitHub to ask which head a retarget merged): any after the review counts as a changed base.
 */
const rereadLocalLastReview = async (session: LocalSession): Promise<boolean> => {
  const before = reviewAnchor(session.lastReview);
  const history = await session.source.operations.lastReview([]);
  const next = history.review
    ? await lastReviewPayloadFor(
        session,
        history.review,
        baseChangesAfter(history.baseChanges, history.review.submittedAt).length > 0,
        undefined,
        history.reviewCommits,
      )
    : null;
  await publishOn(session, () => {
    session.viewerLogin = history.login;
    session.reviewCommits = history.reviewCommits;
    session.reviewCommitsBefore = history.reviewCommitsBefore;
    session.lastReview = next;
  });
  return reviewAnchor(session.lastReview) !== before;
};

/** Whether last review `a` was submitted after `b` (none counts as oldest). */
export const newerLastReview = (
  a: LastReviewPayload,
  b: LastReviewPayload | null | undefined,
): boolean =>
  b === undefined || b === null || Date.parse(a.submittedAt) > Date.parse(b.submittedAt);

/**
 * Installs a post-swap read without replacing a newer local review. It reads the same "you" set
 * as every other path (`otherLoginsOf`). Only a newer review installs, so after an identity is
 * removed this path keeps that identity's review. So do a same-principal rebuild (no lookup) and
 * the stored viewer file, across restarts: the baseline stays at a review the same person
 * submitted, so nothing unreviewed is hidden. Only an own post or a stale-viewer refresh replaces it.
 */
export const refreshLastReviewAfterSwap = async (
  session: Session,
  deps: ReviewDeps,
  stillCurrent: () => boolean,
): Promise<boolean> => {
  const result = await readLastReview(session, deps);
  if (result.kind === "failed" || !stillCurrent()) return false;
  let changed = false;
  await session.ledger.publish({
    expectCurrent: session,
    stillCurrent,
    install: () => {
      const merged = mergeReviewPagination(
        session,
        session.viewerLogin ?? result.viewerLogin,
        result.reviewCommits,
        result.reviewCommitsBefore,
      );
      session.reviewCommits = merged.reviewCommits;
      session.reviewCommitsBefore = merged.reviewCommitsBefore;
      if (
        result.kind === "found" &&
        result.lastReview &&
        newerLastReview(result.lastReview, session.lastReview)
      ) {
        session.lastReview = result.lastReview;
        session.viewerLogin = result.viewerLogin;
        changed = true;
      }
    },
  });
  return changed;
};

/**
 * A rebuild's `session` keeps what the serving session `from` learned while
 * it built (purr's own comment or reply re-reads the last review there):
 * `from`'s last review, when it is the same viewer's and newer, resolved
 * against `session`'s own history with no lookup. After an account switch
 * the build's read is the new account's, and the old one's review is no
 * anchor for it.
 */
export const adoptLastReview = async (
  session: Session,
  from: Session,
  deps?: ScopeDeps,
  reviewDeps?: ReviewDeps,
): Promise<void> => {
  const newer = from.lastReview;
  if (!newer || from.viewerLogin !== session.viewerLogin) return;
  if (from.principal && session.principal && !isSamePrincipal(from.principal, session.principal)) {
    return;
  }
  if (!newerLastReview(newer, session.lastReview)) return;
  const reviewCommits = [
    ...new Set([...(session.reviewCommits ?? []), ...(from.reviewCommits ?? [])]),
  ];
  const sDeps = session.deps;
  const effectiveReviewDeps = reviewDeps ?? sDeps;
  const effectiveScopeDeps =
    deps ??
    effectiveReviewDeps?.scopeDeps ??
    createScopeDeps({
      connectivity: effectiveReviewDeps?.connectivity,
      account: session.account,
      scope: sessionScopeOf(session),
    });
  await attachLastReview(
    session,
    newer,
    session.viewerLogin,
    reviewCommits,
    session.reviewCommitsBefore,
    effectiveScopeDeps,
    { lookup: false, reviewDeps: effectiveReviewDeps },
  );
};

export type ReadLastReviewResult =
  | {
      kind: "found";
      lastReview: LastReviewPayload | null;
      reviewCommits: string[];
      reviewCommitsBefore: string | null;
      viewerLogin: string;
      /** Whether the answer is still current (account generation, base, the "you" set). */
      isCurrent: () => boolean;
    }
  | {
      kind: "none";
      viewerLogin: string;
      reviewCommits: string[];
      reviewCommitsBefore: string | null;
      isCurrent: () => boolean;
    }
  | {
      kind: "failed";
    };

export type RemoteLastReviewPreparation =
  | {
      kind: "found";
      review: LastOwnReview;
      baseChanged: boolean;
      viewerLogin: string;
      reviewCommits: string[];
      reviewCommitsBefore: string | null;
      effectiveScopeDeps: ScopeDeps;
      accountGeneration?: number;
      isCurrent: () => boolean;
      buildPayload: (reviewCommits?: readonly string[]) => Promise<LastReviewPayload>;
    }
  | {
      kind: "none";
      viewerLogin: string;
      reviewCommits: string[];
      reviewCommitsBefore: string | null;
      accountGeneration?: number;
      isCurrent: () => boolean;
    }
  | {
      kind: "failed";
      accountGeneration?: number;
      isCurrent: () => boolean;
    };

/**
 * Shared preparation of the viewer's remote review from GitHub.
 * Returns found (with review, baseChanged, commits, currency, and payload builder),
 * none (with viewerLogin and commits), or failed.
 */
export const prepareRemoteLastReview = async (
  session: Session,
  deps?: ReviewDeps & { scopeDeps?: ScopeDeps; scope?: DisposerScope },
): Promise<RemoteLastReviewPreparation> => {
  const sDeps = session.deps;
  const effectiveReviewDeps = deps ?? sDeps;
  const gh = githubFor(session, effectiveReviewDeps);
  const conn = effectiveReviewDeps?.connectivity ?? connectivity;
  const startGen = session.account?.generation();
  // The other logins that count as "you" are a dependency of the read: one read with a set that
  // has since changed answers for a login that no longer counts (or misses one that now does),
  // so it is not current. The reader's own login is never one of them (a rename of it changes
  // nothing the read asked), so it leaves both sides once GitHub has named it.
  const others = otherLoginsOf(session, effectiveReviewDeps);
  let readerLogin: string | null = null;
  const sameOthers = (): boolean => {
    const notReader = (login: string): boolean =>
      readerLogin === null || !sameLogin(login, readerLogin);
    const before = others.filter(notReader);
    const now = otherLoginsOf(session, effectiveReviewDeps).filter(notReader);
    return before.length === now.length && before.every((a) => now.some((b) => sameLogin(a, b)));
  };
  const isCurrentAccount = () =>
    (startGen === undefined || session.account?.generation() === startGen) && sameOthers();

  if (!conn.isOnline() || !gh) {
    return { kind: "failed", accountGeneration: startGen, isCurrent: isCurrentAccount };
  }

  const effectiveScopeDeps =
    deps?.scopeDeps ??
    effectiveReviewDeps?.scopeDeps ??
    createScopeDeps({
      connectivity: conn,
      account: session.account,
      scope: deps?.scope ?? sessionScopeOf(session),
    });
  const bcDeps = effectiveReviewDeps?.baseChangeDeps;

  let lookup: ReviewHistory | null = null;
  try {
    lookup = await githubOperationsOn(session, gh, effectiveReviewDeps!.capabilities).lastReview(
      others,
    );
  } catch (error) {
    if (
      error instanceof AccountChangedError ||
      error instanceof SignedOutError ||
      error instanceof git.RepoMissingError
    ) {
      throw error;
    }
    return { kind: "failed", accountGeneration: startGen, isCurrent: isCurrentAccount };
  }

  if (!lookup) {
    return { kind: "failed", accountGeneration: startGen, isCurrent: isCurrentAccount };
  }
  readerLogin = lookup.login;

  if (!lookup.review) {
    return {
      kind: "none",
      viewerLogin: lookup.login,
      reviewCommits: lookup.reviewCommits,
      reviewCommitsBefore: lookup.reviewCommitsBefore,
      accountGeneration: startGen,
      isCurrent: isCurrentAccount,
    };
  }

  if (!bcDeps) {
    throw new Error("prepareRemoteLastReview requires baseChangeDeps when a review is present");
  }

  const baseChangeResult = await baseChangedSince(
    session,
    lookup.review.oid,
    lookup.review.submittedAt,
    lookup.baseChanges,
    lookup.baseTip,
    bcDeps,
  );

  const isCurrent = () => isCurrentAccount() && baseChangeResult.isCurrent();

  if (!baseChangeResult.isCurrent()) {
    return { kind: "failed", accountGeneration: startGen, isCurrent };
  }

  const review = lookup.review;
  const baseChanged = baseChangeResult.changed;

  return {
    kind: "found",
    review,
    baseChanged,
    viewerLogin: lookup.login,
    reviewCommits: lookup.reviewCommits,
    reviewCommitsBefore: lookup.reviewCommitsBefore,
    effectiveScopeDeps,
    accountGeneration: startGen,
    isCurrent,
    buildPayload: (reviewCommits?: readonly string[]) =>
      lastReviewPayloadFor(
        session,
        review,
        baseChanged,
        effectiveScopeDeps,
        reviewCommits ?? lookup.reviewCommits,
      ),
  };
};

/**
 * Prepares scope state without installing viewer fields.
 * Returns found (with payload, commits, and viewerLogin), none (with viewerLogin), or failed.
 */
export const readLastReview = async (
  session: Session,
  deps?: ReviewDeps & { scopeDeps?: ScopeDeps; scope?: DisposerScope },
): Promise<ReadLastReviewResult> => {
  const prep = await prepareRemoteLastReview(session, deps);
  if (prep.kind === "failed" || !prep.isCurrent()) {
    return { kind: "failed" };
  }
  if (prep.kind === "none") {
    return {
      kind: "none",
      viewerLogin: prep.viewerLogin,
      reviewCommits: prep.reviewCommits,
      reviewCommitsBefore: prep.reviewCommitsBefore,
      isCurrent: prep.isCurrent,
    };
  }
  try {
    const lastReview = await prep.buildPayload();
    if (!prep.isCurrent()) {
      return { kind: "failed" };
    }
    return {
      kind: "found",
      lastReview,
      reviewCommits: prep.reviewCommits,
      reviewCommitsBefore: prep.reviewCommitsBefore,
      viewerLogin: prep.viewerLogin,
      isCurrent: prep.isCurrent,
    };
  } catch (error) {
    if (error instanceof git.RepoMissingError) throw error;
    return { kind: "failed" };
  }
};

const mergeReviewPagination = (
  session: Session,
  viewerLogin: string,
  remoteCommits: string[],
  remoteBefore: string | null,
): { reviewCommits: string[]; reviewCommitsBefore: string | null } => {
  const sameViewer = session.viewerLogin === undefined || session.viewerLogin === viewerLogin;
  const known = sameViewer ? session.reviewCommits : undefined;
  if (known === undefined || !sameViewer) {
    return { reviewCommits: remoteCommits, reviewCommitsBefore: remoteBefore };
  }
  const joined = remoteCommits.some((oid) => known.includes(oid));
  return {
    reviewCommits: [...new Set([...remoteCommits, ...known])],
    reviewCommitsBefore:
      !joined || session.reviewCommitsBefore === undefined
        ? remoteBefore
        : session.reviewCommitsBefore,
  };
};

/**
 * Attaches the viewer's since entry to the session. Offline, or when the
 * lookup fails, the previous entry is RE-RESOLVED against this session (a
 * copied payload would describe the old history) and the previous review
 * commits are carried — both are still true of the PR, only possibly stale.
 */
export const attachLastReview = async (
  session: Session,
  previous?: LastReviewPayload | null,
  previousViewerLogin?: string,
  previousReviewCommits?: string[],
  previousReviewCommitsBefore?: string | null,
  deps?: ScopeDeps,
  {
    lookup: ask = true,
    reviewDeps,
    stillCurrent: callerStillCurrent,
  }: {
    lookup?: boolean;
    reviewDeps?: ReviewDeps;
    stillCurrent?: () => boolean;
  } = {},
): Promise<void> => {
  const sDeps = session.deps;
  const effectiveReviewDeps = reviewDeps ?? sDeps;
  const conn = effectiveReviewDeps?.connectivity ?? connectivity;
  const effectiveScopeDeps =
    deps ??
    effectiveReviewDeps?.scopeDeps ??
    createScopeDeps({
      connectivity: conn,
      account: session.account,
      scope: sessionScopeOf(session),
    });

  // The since entry is one row of the session: a failure resolving it drops
  // the row, never the whole session build (or a review submit's reply).
  const payloadOrNull = async (
    review: LastOwnReview,
    baseChanged: boolean,
    reviewCommits?: readonly string[],
  ): Promise<LastReviewPayload | null> => {
    try {
      return await lastReviewPayloadFor(
        session,
        review,
        baseChanged,
        effectiveScopeDeps,
        reviewCommits,
      );
    } catch (error) {
      if (error instanceof git.RepoMissingError) throw error;
      console.error(
        `purr: since my review could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  };
  const carried = async (
    reviewCommits?: readonly string[],
  ): Promise<LastReviewPayload | null | undefined> =>
    previous
      ? payloadOrNull(viewerReviewOf(previous), previous.baseChanged, reviewCommits)
      : previous;

  let nextViewerLogin: string | undefined;
  let nextReviewCommits: string[] | undefined;
  let nextReviewCommitsBefore: string | null | undefined;
  let nextLastReview: LastReviewPayload | null | undefined;
  let prepCurrent: (() => boolean) | null = null;

  const startGen = session.account?.generation();

  let prep: RemoteLastReviewPreparation | null = null;
  if (ask) {
    try {
      prep = await prepareRemoteLastReview(
        session,
        effectiveReviewDeps && { ...effectiveReviewDeps, scopeDeps: effectiveScopeDeps },
      );
    } catch (error) {
      if (error instanceof git.RepoMissingError) throw error;
      prep = null;
    }
  }

  if (
    (session.account && startGen !== undefined && session.account.generation() !== startGen) ||
    (callerStillCurrent && !callerStillCurrent())
  ) {
    return;
  }

  if (!prep || prep.kind === "failed") {
    nextViewerLogin = previousViewerLogin ?? session.viewerLogin;
    nextReviewCommits = previousReviewCommits ?? session.reviewCommits;
    nextReviewCommitsBefore = previousReviewCommitsBefore ?? session.reviewCommitsBefore;
    nextLastReview = await carried(nextReviewCommits);
  } else {
    nextViewerLogin = prep.viewerLogin;
    const paged = mergeReviewPagination(
      session,
      prep.viewerLogin,
      prep.reviewCommits,
      prep.reviewCommitsBefore,
    );
    nextReviewCommits = paged.reviewCommits;
    nextReviewCommitsBefore = paged.reviewCommitsBefore;
    prepCurrent = prep.isCurrent;

    if (prep.kind === "found") {
      if (!prep.isCurrent() || (callerStillCurrent && !callerStillCurrent())) {
        return;
      }
      nextLastReview = await payloadOrNull(prep.review, prep.baseChanged, nextReviewCommits);
    } else {
      nextLastReview = null;
    }
  }

  if (callerStillCurrent && !callerStillCurrent()) {
    return;
  }

  if (
    nextViewerLogin === session.viewerLogin &&
    isDeepStrictEqual(nextReviewCommits, session.reviewCommits) &&
    nextReviewCommitsBefore === session.reviewCommitsBefore &&
    isDeepStrictEqual(nextLastReview, session.lastReview)
  ) {
    return;
  }

  const stillCurrent = () =>
    (startGen === undefined || session.account?.generation() === startGen) &&
    (prepCurrent ? prepCurrent() : true) &&
    (!callerStillCurrent || callerStillCurrent());

  await publishOn(
    session,
    () => {
      session.viewerLogin = nextViewerLogin;
      // A local change has no account, so no principal.
      const curState = session.account?.state();
      session.principal = curState?.kind === "signed-in" ? curState.principal : undefined;
      session.reviewCommits = nextReviewCommits;
      session.reviewCommitsBefore = nextReviewCommitsBefore;
      session.lastReview = nextLastReview;
    },
    { stillCurrent },
  );
};

/**
 * Drops viewer-dependent state on principal change or sign-out.
 */
export const dropSessionViewerState = (session: Session): void => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- clears declared viewer fields on Session
  const target = session as unknown as Record<string, unknown>;
  for (const field of SESSION_VIEWER_FIELDS) {
    target[field] = undefined;
  }
  // Whether the viewer may edit the change rides on the change itself: it goes with the viewer.
  // Unknown until the next read of the change, as the provider answers the new viewer.
  if (session.pr.viewerCanUpdate !== undefined) {
    const { viewerCanUpdate: _dropped, ...pr } = session.pr;
    session.pr = pr;
  }
  if (session.source.provider === "github" && session.source.pr.viewerCanUpdate !== undefined) {
    const { viewerCanUpdate: _dropped, ...pr } = session.source.pr;
    session.source = { provider: "github", pr };
  }
};

/**
 * Attaches every PR commit's own CI-checks rollup to the session (see
 * `Session.commitChecks`) — one extra GraphQL call per session build/refresh,
 * never on the 60s poller (see `github.commitChecksRollups`'s doc for why
 * that cost is worth paying here but not there). Offline, or a failed
 * lookup, carries the previous session's map forward rather than dropping it
 * to `undefined` — a stale-but-present rollup for an unchanged commit is
 * still useful, and unlike `lastReview` there is no "re-resolve against the
 * new commit list" step needed: a map keyed by oid degrades harmlessly for a
 * commit it doesn't know (falls through to `null` at lookup, same as "never
 * fetched").
 */
export const attachCommitChecks = async (
  session: Session,
  previous?: Session["commitChecks"],
  deps?: ReviewDeps,
  previousGeneration?: number,
): Promise<void> => {
  session.commitChecks = previous;
  session.commitChecksGeneration = previousGeneration;
  session.commitChecksCursor = undefined;
  session.commitChecksPaging = undefined;
  const effectiveDeps = deps ?? session.deps;
  const gh = githubFor(session, effectiveDeps);
  const conn = effectiveDeps?.connectivity ?? connectivity;
  if (!conn.isOnline() || !gh || !effectiveDeps) return;
  const startGen = gh.account.generation();
  try {
    const first = await githubOperationsOn(
      session,
      gh,
      effectiveDeps.capabilities,
    ).commitChecksFirstPage();
    if (gh.account.generation() === startGen) {
      session.commitChecks = first.checks;
      session.commitChecksGeneration = startGen;
      if (first.cursor) {
        session.commitChecksCursor = first.cursor;
        session.commitChecksPaging = "loading";
      }
    }
  } catch {
    // Keep previous map and generation on failure.
  }
};

/**
 * Drains the remaining commit and context pages of `session.commitChecks` in
 * the background once the session is installed (or retries a failed drain on
 * the next poller tick), swapping the complete map in only when the session is
 * still current and its account generation and map are unchanged.
 */
export const drainCommitChecks = async (
  session: Session,
  options?: {
    stillCurrent?: () => boolean;
    onSettled?: (updated: boolean) => void;
    label?: string;
  },
): Promise<void> => {
  const paging = session.commitChecksPaging;
  const gh = githubFor(session);
  const capabilities = session.deps?.capabilities;
  if (!paging || !gh || !capabilities) return;
  const wasLoading = paging === "loading";
  const firstPageChecks = session.commitChecks;
  const cursor = session.commitChecksCursor;
  session.commitChecksCursor = undefined;
  if (wasLoading && (!firstPageChecks || !cursor)) return;
  const account = session.account ?? gh.account;
  const startGen = wasLoading
    ? (session.commitChecksGeneration ?? account.generation())
    : account.generation();
  const isStillValid = (): boolean =>
    (options?.stillCurrent ? options.stillCurrent() : true) &&
    account.generation() === startGen &&
    session.commitChecks === firstPageChecks &&
    session.commitChecksPaging === paging;

  if (!isStillValid()) return;

  try {
    const change = githubOperationsOn(session, gh, capabilities);
    const fullChecks =
      wasLoading && firstPageChecks && cursor
        ? await change.moreCommitChecks(firstPageChecks, cursor)
        : await change.commitChecks();
    if (!isStillValid()) return;
    session.commitChecks = fullChecks;
    session.commitChecksGeneration = startGen;
    session.commitChecksPaging = undefined;
    options?.onSettled?.(true);
  } catch (error) {
    if (!isStillValid()) return;
    session.commitChecksPaging = "failed";
    if (wasLoading) {
      console.error(
        `purr: loading remaining per-commit checks failed for ${options?.label ?? `${session.repo}#${session.pr.number}`}: ${error instanceof Error ? error.message : String(error)}`,
      );
      options?.onSettled?.(false);
    }
  }
};

/**
 * Drains the remaining pages of `session.pr.commits` from GitHub in the
 * background when the local clone's `base..head` list could not be used and
 * the first page was truncated (`session.commitsPaging === "loading"`).
 *
 * Returns the drained commit list when the drain succeeded and the session is
 * still current (same session, same account generation, same `headRefOid`), or
 * `null` when abandoned or failed. On failure, logs once and marks
 * `session.commitsPaging = "failed"` via `publishOn` so the commit rail stops
 * spinning and shows the partial-list note until the next poller tick retries.
 */
export const drainSessionCommits = async (
  session: Session,
  options?: {
    stillCurrent?: () => boolean;
    label?: string;
  },
): Promise<PullRequestCommit[] | null> => {
  const cursor = session.pr.commitsCursor;
  const gh = githubFor(session);
  if (session.commitsPaging !== "loading" || !cursor || !gh) {
    return null;
  }
  const account = session.account ?? gh.account;
  const startGen = account.generation();
  const startHead = session.pr.head;
  const firstPage = session.pr.commits;
  const isStillValid = (): boolean =>
    (options?.stillCurrent ? options.stillCurrent() : true) &&
    account.generation() === startGen &&
    session.pr.head === startHead &&
    session.pr.commits === firstPage;

  if (!isStillValid()) return null;

  try {
    const drained = await gh.drainPullRequestCommits(session.pr.id, firstPage, cursor);
    if (!isStillValid()) return null;
    return drained;
  } catch (error) {
    if (!isStillValid()) return null;
    console.error(
      `purr: loading remaining PR commits failed for ${options?.label ?? `${session.repo}#${session.pr.number}`}: ${error instanceof Error ? error.message : String(error)}`,
    );
    await publishOn(
      session,
      () => {
        session.commitsPaging = "failed";
      },
      { stillCurrent: isStillValid },
    );
    return null;
  }
};

/**
 * How notes of `session` are located against where they currently live: the
 * head diff first (the common case — most notes point at the file's
 * current blob), then each known commit's blobs (a note whose blob a later
 * commit rewrote no longer applies at head, but may still match the commit
 * where it was set), so a jump can still land there. A blob matching
 * nothing known is stale — `resolved` is null, and the caller (the Notes
 * panel) disables the jump rather than erroring. The repository is read here, once; the
 * function it answers only places notes, so a note write looks its notes up before it saves
 * them and has nothing left to fail once it has.
 *
 * Known limitation — LEFT-side notes are weakly anchored: a note's
 * `blobSha` is always the file's own (post-image) blob at the scope it was
 * created in, never the separate pre-image content a LEFT/deletion line
 * actually shows. So a LEFT note's identity is really "this file's blob,
 * at whichever scope was open, happened to have a deletion on this line
 * number" — it is not keyed to the deleted content itself. Two different
 * deleted lines at the same line number across different blobs are
 * indistinguishable by this scheme beyond what the blob match already
 * gives RIGHT-side notes for free. This mirrors reviewed-state's existing
 * blob-keyed model and is an accepted trade-off, not a bug to fix here.
 */
export const noteLocator = async (
  session: Session,
  commits: CommitView[],
): Promise<(notes: readonly Note[]) => NotePayload[]> => {
  // Pure path/blob lookup reads no coverage
  const head = await headView(session, "shown");
  return (notes) =>
    notes.map((note) => {
      const atHead = head.find((file) => file.blob === note.blobSha);
      if (atHead) return { ...note, resolved: { scope: "head", path: atHead.path } };
      for (const commit of commits) {
        const file = commit.files.find((entry) => entry.blob === note.blobSha);
        if (file) return { ...note, resolved: { scope: commit.oid, path: file.path } };
      }
      return { ...note, resolved: null };
    });
};

/**
 * The head diff's churn, split into hand-written and generated files —
 * feature 11's data source for the header's rich hover tooltip. Generated
 * status per file is `.gitattributes`' `linguist-generated` (read at
 * session head, so it works against a bare auto-clone) when set, falling
 * back to the built-in pattern list. Generated files are returned in
 * descending total-churn order, capped at `MAX_CHURN_FILES` (`totalFiles`
 * carries the uncapped count so the client's "+N more" stays accurate); the
 * client further caps how many of those it displays in the tooltip itself.
 */
export const churnBreakdown = async (session: Session): Promise<ChurnPayload> =>
  (await headShape(session)).churn;

/**
 * Whether `path` is a file purr actually knows about for this session — the
 * head diff's cumulative file list (base..head, `path` or `oldPath`) first,
 * then each commit's own (a file only ever touched mid-PR and reverted back
 * to its base content by head has no net entry in the cumulative diff but
 * still shows up in its own commit). Same fallback order as
 * `noteLocator`. Used by the blame/history routes to reject a path that
 * never appeared anywhere in this PR before spawning any git command on it.
 */
export const isKnownPath = async (
  session: Session,
  commits: CommitView[],
  path: string,
): Promise<boolean> => {
  if (prRelativeResolutionsOf(session).some((r) => r.paths.has(path))) return true;
  // Pure path lookup reads no coverage
  const inHead = (await headView(session, "shown")).some(
    (file) => file.path === path || file.oldPath === path,
  );
  if (inHead) return true;
  if (
    commits.some((commit) =>
      commit.files.some((file) => file.path === path || file.oldPath === path),
    )
  ) {
    return true;
  }
  if (resolvedScopesOf(session).some((resolution) => resolution.paths.has(path))) return true;
  return false;
};

/** Options for `blameFor`: an inclusive, already-bounded 1-based line range. */
export interface BlameOptions {
  path: string;
  rev: string;
  from: number;
  to: number;
  /** Honour `.git-blame-ignore-revs` at `rev` (GitHub's default). */
  ignoreRevs: boolean;
}

/** The GET .../blame route's payload. */
export interface BlameResult {
  path: string;
  rev: string;
  from: number;
  to: number;
  lines: git.BlameLine[];
  ignoredRevs: number;
  ignoredUnavailable: number;
  ignoredInvalid: number;
  ignoreList: string | null;
  /** The clone's own history state — see `BlamePayload.history`. */
  history: git.CloneHistory;
}

/** The most (path, rev, range) blame results kept per session. */

/**
 * Per-session cache of blame results, keyed by (clone history, path, rev,
 * range) — the gutter affordance re-requests the same line's blame every time
 * its panel re-opens (a re-render, a re-mount after scrolling away and back),
 * and re-running `git blame` for that is pure waste. Partitioned by
 * session owner and bounded to `MAX_CACHED_BLAMES`: entries are released when
 * the session is garbage collected, and bounded per partition so a long-lived
 * session does not accumulate entries indefinitely.
 *
 * The clone's history state is part of the KEY, not merely part of the answer,
 * and that is the invalidation. A line attributed to a shallow boundary
 * (`≤ 2451e34`) and the exact commit a complete clone reports are two different
 * answers to the same question, and the download that turns one into the other
 * finishes in the BACKGROUND, mid-session: the client correctly re-requests on
 * the `full` transition (`HistoryIndicator`), and used to be answered with the
 * shallow result it was trying to replace — a wrong attribution presented as
 * current until the next refresh built a new session. Keying on the state makes
 * every stale entry simply miss, including when the clone was completed by
 * something purr cannot hook: another purr process deepening the same cache
 * clone, or the user's own `git fetch --unshallow`.
 */
const blameKey = (
  { path, rev, from, to, ignoreRevs }: BlameOptions,
  history: git.CloneHistory,
): string =>
  `${history}\x1f${rev}\x1f${path}\x1f${from}-${to}\x1f${ignoreRevs ? "ignore" : "plain"}`;

export const blameFor = async (session: Session, options: BlameOptions): Promise<BlameResult> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).blameCache;
  // Read BEFORE the lookup: it is what decides whether an entry is still an
  // answer to this question. One `rev-parse --is-shallow-repository` — no object
  // access — against the `git blame` a miss costs.
  const history = await git.cloneHistoryOf(session.dir);
  const key = blameKey(options, history);
  const answer = await cache.get(session, key, async () => {
    const { ignoreRevs, ...range } = options;
    const blame = await git.standardBlame(session.dir, options.rev, options.path, range, {
      ignoreRevs,
    });
    const result: BlameResult = {
      path: options.path,
      rev: options.rev,
      from: options.from,
      to: options.to,
      ...blame,
      history,
    };
    return { kind: "ok", value: result };
  });
  return answer.value;
};

/** Options for `lineMapFor`: the two (rev, path) blobs to relate. */
export interface LineMapOptions {
  fromRev: string;
  fromPath: string;
  toRev: string;
  toPath: string;
}

/** The most line maps kept per session — one per (blob, blob) pair a
 * thread placement ever asked for; bounded like `blameCache`. */

/** Per-session cache of `git.lineMap` results. Blobs are immutable, so a
 * (rev, path, rev, path) key never goes stale within a session. */
const lineMapKey = ({ fromRev, fromPath, toRev, toPath }: LineMapOptions): string =>
  `${fromRev}\x1f${fromPath}\x1f${toRev}\x1f${toPath}`;

/** The GET .../linemap route: see `git.lineMap`. */
export const lineMapFor = async (
  session: Session,
  options: LineMapOptions,
): Promise<LineMapPayload> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).lineMapCache;
  const key = lineMapKey(options);
  const cached = cache.peek(session, key);
  if (cached) return cached.value;
  const result = await git.lineMap(
    options.fromRev,
    options.fromPath,
    options.toRev,
    options.toPath,
    session.dir,
  );
  // An `absent` answer from a revision whose object is gone (a pruned since
  // baseline, design 2026-09-24 §9) is a missing object, not a missing file:
  // never cached, so the next request — after the resolver regenerates it —
  // gets the real map.
  if (result.status !== "absent" || (await revsPresent(session, options.fromRev, options.toRev))) {
    cache.put(session, key, { kind: "ok", value: result });
  }
  return result;
};

/** Whether every one of `revs` names an object this session's clone holds. */
const revsPresent = async (session: Session, ...revs: string[]): Promise<boolean> => {
  for (const rev of revs) if (!(await git.hasObject(rev, session.dir))) return false;
  return true;
};

/** Options for `blobLinesFor`: an inclusive, already-bounded 1-based line range of one blob. */
export interface BlobLinesOptions {
  rev: string;
  path: string;
  from: number;
  to: number;
}

/** The most (rev, path) file contents kept per session for `blobLinesFor`. */

export const sliceBlobLines = (
  all: readonly string[],
  options: BlobLinesOptions,
): BlobLinesPayload => {
  const to = Math.min(options.to, all.length);
  const empty = to < options.from;
  return {
    rev: options.rev,
    path: options.path,
    from: options.from,
    to: empty ? options.from - 1 : to,
    lines: empty ? [] : all.slice(options.from - 1, to),
  };
};

/**
 * What the lines routes read for `path` at `rev`: the whole file's line array
 * (empty for a file absent there) when it is within the file view's limit,
 * else only the requested range, streamed (`git.blobLinesInRange`), so a
 * file past the limit is never held whole. Rejects with
 * `git.BlobRangeTooLargeError` for a range whose own text passes the limit.
 */
export const readBlobLines = async (
  dir: string,
  options: BlobLinesOptions,
): Promise<{ whole: string[] } | { range: BlobLinesPayload }> => {
  const sized = await git.viewableBlobAt(options.rev, options.path, dir);
  if (sized === null) return { whole: [] };
  if (!sized.tooLarge) {
    return { whole: git.blobLineArray((await git.blobContentOrNull(sized.oid, dir)) ?? "") };
  }
  const lines = await git.blobLinesInRange(sized.oid, options.from, options.to, dir);
  return {
    range: {
      rev: options.rev,
      path: options.path,
      from: options.from,
      to: options.from + lines.length - 1,
      lines,
    },
  };
};

/**
 * The GET .../lines route: lines `from..to` of `path` at `rev`, `to` clipped
 * to the file's last line (empty past the end, or for a file absent there).
 * A file within the view's limit is read once and cached per blob; one past
 * it answers each range by streaming, uncached.
 */
export const blobLinesFor = async (
  session: Session,
  options: BlobLinesOptions,
): Promise<BlobLinesPayload> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).blobContentCache;
  const key = `${options.rev}\x1f${options.path}`;
  let all = cache.peek(session, key)?.value;
  if (!all) {
    const read = await readBlobLines(session.dir, options);
    if ("range" in read) return read.range;
    all = read.whole;
    // Empty from a revision whose object is gone (a pruned since baseline) is
    // not "absent file": left uncached, like `lineMapFor`'s absent.
    if (all.length > 0 || (await revsPresent(session, options.rev))) {
      cache.put(session, key, { kind: "ok", value: all });
    }
  }
  return sliceBlobLines(all, options);
};

/** The GET .../history route's payload. */
export interface HistoryResult {
  path: string;
  commits: git.HistoryEntry[];
  /** True when the real history is longer than `git.MAX_HISTORY_COMMITS`
   * (`commits` is capped there) — the panel points at GitHub's own commits
   * view instead of rendering an unbounded list. */
  truncated: boolean;
  /** `shallow` when the list ends at a shallow root — see `HistoryPayload.history`. */
  history: git.CloneHistory;
}

/** The most (path, rev) histories kept per session — much smaller than
 * `MAX_CACHED_BLAMES` since the cardinality is naturally lower (one entry
 * per distinct file opened, not per line clicked); bounded per partition. */

/** Per-session cache of file history, keyed by (clone history, path, rev) —
 * same rationale, lifetime and invalidation-by-key as `blameCache`: the panel
 * re-fetches on every open, and a history that ended at a shallow boundary is a
 * different answer than the complete one the same request gets once the download
 * has finished. Note this key's history is the CLONE's, not the per-file
 * `HistoryResult.history` (which says whether THIS list ends at a root, and is
 * `full` for plenty of files on a shallow clone). */
export const historyFor = async (
  session: Session,
  path: string,
  rev: string,
): Promise<HistoryResult> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).historyCache;
  const key = `${await git.cloneHistoryOf(session.dir)}\x1f${rev}\x1f${path}`;
  const answer = await cache.get(session, key, async () => {
    const { commits, truncated, history } = await git.fileHistory(rev, path, session.dir);
    const result: HistoryResult = { path, commits, truncated, history };
    return { kind: "ok", value: result };
  });
  return answer.value;
};

/**
 * Whether each of `paths` is generated by head's `.gitattributes` (else the
 * built-in patterns), each path read once per session and head.
 */
export const unlistedGenerated = async (
  session: Session,
  paths: string[],
): Promise<ReadonlyMap<string, boolean>> => {
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).unlistedGeneratedCache;
  const key = (path: string): string => `${session.head}\0${path}`;
  const unread = [...new Set(paths)].filter((path) => cache.peek(session, key(path)) === undefined);
  if (unread.length > 0) {
    const attrs = await git.checkAttrGenerated(session.head, unread, session.dir);
    for (const path of unread) {
      cache.put(session, key(path), { kind: "ok", value: isGeneratedFile(path, attrs[path]) });
    }
  }
  return new Map(paths.map((path) => [path, cache.peek(session, key(path))?.value ?? false]));
};

/**
 * PR progress: All-changes coverage of the final patch (spec §5). `files`
 * mode counts base..head files reviewed there; the `size` modes count their
 * covered changed lines over their churn, with and without generated files.
 * Lines reviewed only in a commit whose change a later commit overwrote are
 * not part of what merges, so they no longer count. What a later push took
 * away from a review (§5.7) keeps progress short of done until it is
 * reviewed: a file All changes no longer lists is one more pending file, and
 * every standing line adds to the size totals.
 */
/**
 * The newest carry-over onto the current head that kept or lost a line or a file check, as
 * the summary shows it (without the revisions it handled).
 */
const currentCarryOver = (session: Session): CarryOverEntry | null => {
  const log = session.state.carryOvers ?? [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    const checks = (e.keptChecks ?? 0) + (e.lostChecks ?? 0);
    if (e.head !== session.head || e.keptLines + e.lostLines + checks === 0) continue;
    return {
      oldTips: e.oldTips,
      head: e.head,
      mode: e.mode,
      ...(e.reason ? { reason: e.reason } : {}),
      matched: e.matched,
      unmatched: e.unmatched,
      keptLines: e.keptLines,
      lostLines: e.lostLines,
      ...(e.keptChecks ? { keptChecks: e.keptChecks } : {}),
      ...(e.lostChecks ? { lostChecks: e.lostChecks } : {}),
      at: e.at,
    };
  }
  return null;
};

export const summary = async (session: Session, mode: WhitespaceMode): Promise<ReviewSummary> => {
  const { files } = await headShape(session);
  const coverage = await scopeCoverage(session, undefined, mode);
  const tally = scopeTally(files, coverage, mode);
  const size = { ...tally.lines };
  const sizeExcludingGenerated = { ...tally.linesExcludingGenerated };
  const signal = await changedSinceReview(session);
  let pending = 0;
  if (signal.entries.length > 0) {
    // Keyed the way the signal names a head path: a removal by its old path.
    const generatedAt = new Map(
      files.map(
        (file) =>
          [
            file.status === "removed" ? file.oldPath || file.path : file.path,
            file.generated,
          ] as const,
      ),
    );
    // A file All changes does not list still has head's attributes: they
    // match on the path, whether or not head holds the file.
    const unlisted = await unlistedGenerated(
      session,
      signal.entries.filter((entry) => entry.headPath === null).map((entry) => entry.path),
    );
    for (const entry of signal.entries) {
      if (entry.headPath === null) pending += 1;
      const generated =
        entry.headPath !== null
          ? (generatedAt.get(entry.headPath) ?? false)
          : (unlisted.get(entry.path) ?? false);
      const units = entry.lines + (entry.renamedFrom != null || entry.modeFrom != null ? 1 : 0);
      size.total += units;
      if (!generated) sizeExcludingGenerated.total += units;
    }
  }
  return {
    total: tally.counted.length + pending,
    reviewed: tally.reviewed,
    remaining: tally.counted.length + pending - tally.reviewed,
    size,
    sizeExcludingGenerated,
    changedSinceReview: signal.entries,
    unplacedReviews: await unplacedReviewCount(session),
    carryOver: currentCarryOver(session),
    mode,
  };
};

/** The subset of a file's change entry `resolveDiffPaths` reads. */
type RenameEntry = { path: string; oldPath?: string | null };

/**
 * One span's files as a `path`-OR-`oldPath` → entry lookup.
 *
 * Insert-if-absent, in git's own output order, is what keeps this identical to
 * the `.find(f => f.path === p || f.oldPath === p)` it replaces: if one file's
 * `oldPath` ever collides with another's `path`, the FIRST entry git listed
 * must still win. Plain `-M` rename detection only pairs a DELETED source with
 * an added target, so it cannot emit such a pair today — this preserves the
 * ordering guarantee rather than betting that no future flag (`-C`, a
 * combined-merge diff) ever produces one. Pure; exported for direct unit-testing.
 */
export const buildRenameLookup = <
  T extends { path: string | null; oldPath?: string | null } = RenameEntry,
>(
  files: readonly T[],
): ReadonlyMap<string, T> => {
  const lookup = new Map<string, T>();
  for (const file of files) {
    if (file.path && !lookup.has(file.path)) lookup.set(file.path, file);
    if (file.oldPath && !lookup.has(file.oldPath)) lookup.set(file.oldPath, file);
  }
  return lookup;
};

/**
 * `resolveDiffPaths`' per-span lookup, cached per session.
 *
 * A span is two immutable oids and `session.dir` never changes for a live
 * session, so a span's answer cannot change underneath one — and a refresh
 * always builds a brand-new `Session`, which misses this `WeakMap` and starts
 * a fresh entry while the old one is collected. That is the same
 * identity-as-invalidation contract `headShapeCache` above documents.
 *
 * Without this, every single-file diff request in a commit, range or
 * since-my-review scope re-spawned `git diff --name-status -M` over the whole
 * span just to ask whether ONE path was renamed; the head span alone was
 * cheap, because it reads the already-cached `headShape`. (The folder/bulk
 * diff never paid it — that request carries no `path`, so the lookup returns
 * early.)
 *
 * Only SUCCESSFUL lookups are cached: a span whose objects are not fetched yet
 * throws, and a later `deepen` must be free to answer it properly rather than
 * inherit a cached miss.
 */
const renameLookupFor = async (
  session: Session,
  span: [string, string],
): Promise<ReadonlyMap<string, RenameEntry>> => {
  const isHeadSpan = span[0] === session.base && span[1] === session.head;
  const key = isHeadSpan ? "head" : `${span[0]}..${span[1]}`;
  const scope = sessionScopeOf(session);
  const caches = reviewCachesOf(scope);
  const answer = await caches.renameLookupCache.get(session, key, async () => {
    const cachedHead = caches.headShapeCache.peek(session)?.value;
    const files =
      isHeadSpan && cachedHead
        ? cachedHead.files
        : await git.filesInRange(span[0], span[1], session.dir);
    const lookup = buildRenameLookup(files);
    return { kind: "ok", value: lookup };
  });
  return answer.value;
};

/**
 * The pathspec `git diff` needs to see a file's rename across `span`, as
 * `[oldPath, path]` when the file was renamed WITHIN that span and `[path]`
 * otherwise. Resolved against the span's OWN shape, never against base..head:
 * a file added after the PR base and renamed later is a plain add at head but
 * a genuine rename inside a commit/range/since scope, and handing git only
 * the new path there leaves it nothing to pair against, so it reports the
 * whole file as added (which is the bug this resolution exists to prevent).
 */
export const resolveDiffPaths = async (
  session: Session,
  span: [string, string],
  path?: string,
): Promise<string[] | undefined> => {
  if (!path) return undefined;
  try {
    const match = (await renameLookupFor(session, span)).get(path);
    if (match?.oldPath && match.oldPath !== match.path) {
      return [match.oldPath, match.path];
    }
  } catch {
    // If resolving shapes fails (e.g. bare test double), fall back to path alone
  }
  return [path];
};

/**
 * A diff's files, each with its hidden view when `hide` (whitespace.ts): one
 * shown diff (shownDiff.ts), then the derivation per file (design 2026-12-09
 * §4.1), so hiding whitespace never realigns. `groups` are the requested paths, each
 * with any old name of a rename kept beside it; undefined means every file.
 * Throws when git fails.
 */
const diffFiles = async (
  options: Omit<git.RawDiffOptions, "paths" | "path" | "oldPath">,
  groups: string[][] | undefined,
  hide: boolean | undefined,
): Promise<DiffEntry[]> => {
  const raw = await git.rawDiffOrNull({
    ...options,
    paths: groups ? [...new Set(groups.flat())] : undefined,
  });
  if (raw === null) throw new Error("git diff failed");
  const context = options.context ?? 3;
  const files = await shownDiffFiles(raw, { context, dir: options.dir });
  return files.map((file) => diffEntryFor(file, context, hide === true));
};

/**
 * The file's diff, honoring the whitespace toggle. When hiding whitespace
 * empties out an otherwise-changed file, `whitespaceOnly` is set so the
 * caller can show "only whitespace changes" instead of a bare empty diff —
 * distinct from a file with genuinely no textual diff (e.g. binary). The
 * derivation says so itself: no second git diff.
 */
export const diffFor = async (
  session: Session,
  { scope, path, context, ignoreWhitespace }: DiffForOptions,
): Promise<DiffResponse> => {
  const span = spanOf(scope);
  // One file's diff is the one-path case of `diffsFor`; only the whole PR's
  // (no path) is its own: nothing to tell whitespace-only apart for.
  if (path !== undefined) {
    const [own] = await diffsFor(session, { scope, paths: [path], context, ignoreWhitespace });
    return own ?? { revs: revsOf(spanOf(scope)), files: [], whitespaceOnly: false };
  }
  const files = await withSideBlobs(
    hiddenFilesOf(
      await diffFiles(
        { base: span[0], head: span[1], context, dir: session.dir },
        undefined,
        ignoreWhitespace,
      ),
    ),
    span,
    session.dir,
  );
  return { revs: revsOf(span), files: withLeftCommits(files, scope), whitespaceOnly: false };
};

export interface PatchForOptions {
  scope: ResolvedScope;
  path: string;
}

/**
 * A file's exact git diff unified patch across `scope`, with context=3 and whitespace
 * preserved so it applies with `git apply`.
 */
export const patchFor = async (
  session: Session,
  { scope, path }: PatchForOptions,
): Promise<PatchPayload> => {
  const span = spanOf(scope);
  const paths = (await resolveDiffPaths(session, span, path)) ?? [path];
  const raw = await git.rawDiffOrNull({
    base: span[0],
    head: span[1],
    dir: session.dir,
    paths,
    context: 3,
  });
  if (raw === null) throw new Error(`git diff failed for ${path}`);
  if (raw.trim() === "") {
    return { patch: null, binary: false };
  }
  const binary = raw.split("\n").some((line) => line.startsWith("Binary files "));
  return { patch: raw, binary };
};

/**
 * `files` with each one's left-side commit as `resolved` states it
 * (`leftCommitOf`): a diff names its rows' whole identity (revs, blobs, and
 * the commit holding the left side) in one answer, as its view does.
 */
const withLeftCommits = (files: DiffFile[], resolved: ResolvedScope): DiffFile[] =>
  files.map((file) => {
    const paths = { path: file.path ?? file.oldPath ?? "", oldPath: file.oldPath };
    const leftCommit = leftCommitOf(resolved, { status: file.status, ...paths });
    return {
      ...file,
      ...(leftCommit === undefined ? {} : { leftCommit }),
      ...(replayConflictOf(resolved, paths) ? { replayConflict: true as const } : {}),
    };
  });

/**
 * A scope's two diff sides, as the resolver settled them (a replayed left is
 * tree T). Every reader diffs these, never a symbolic `<oid>^`: a range or a
 * merge commit across a merge from the base would otherwise show the base's
 * changes.
 */
const spanOf = (scope: ResolvedScope): [string, string] => [scope.left, scope.right];

const revsOf = ([left, right]: [string, string]): DiffResponse["revs"] => ({ left, right });

/**
 * Every file's change regions and changed-line lengths across a scope, from
 * the scope load the review reads (`scopeDiffLoad`, one `git diff -U1`); with
 * whitespace hidden, the files the hidden pane lists (see `DiffShapeFile`).
 * Kept per session and span: the span's revs are commits or trees, so the
 * answer never changes.
 */
export const shapeFor = async (
  session: Session,
  { scope: sc, ignoreWhitespace }: Omit<DiffForOptions, "path" | "context">,
): Promise<DiffShapePayload> => {
  const span = spanOf(sc);
  const key = `${span[0]}..${span[1]}|${ignoreWhitespace ? "w" : "-"}`;
  const scope = sessionScopeOf(session);
  const cache = reviewCachesOf(scope).shapeCache;
  const answer = await cache.get(session, key, async () => {
    // The scope load the review overlay reads: one git run serves both.
    const load = await scopeDiffLoad(
      session,
      { base: span[0], head: span[1] },
      ignoreWhitespace ? "hidden" : "shown",
    );
    if (scopeDiffFailed(load)) throw new Error(`git diff failed for ${span[0]}..${span[1]}`);
    const files = load.files.filter((f) => f.suppressed !== true);
    return { kind: "ok", value: { files: files.map(shapeOf) } };
  });
  return answer.value;
};

export const shapeOf = (file: DiffFile): DiffShapeFile => {
  const regions: number[] = [];
  const lengths = Array.from({ length: SHAPE_LENGTH_BUCKETS }, () => 0);
  for (const hunk of file.hunks) {
    let lastOld = hunk.oldStart - 1;
    let lastNew = hunk.newStart - 1;
    let runRemoved = 0;
    let runAdded = 0;
    let runOldStart: number | null = null;
    let runNewStart: number | null = null;

    const flushRun = () => {
      if (runRemoved === 0 && runAdded === 0) return;
      const oldStart = runOldStart ?? lastOld;
      const newStart = runNewStart ?? lastNew;
      regions.push(oldStart, runRemoved, newStart, runAdded);
      runRemoved = 0;
      runAdded = 0;
      runOldStart = null;
      runNewStart = null;
    };

    for (const line of hunk.lines) {
      if (line.type === "del") {
        if (runOldStart === null && typeof line.oldNumber === "number") {
          runOldStart = line.oldNumber;
        }
        runRemoved++;
        if (typeof line.oldNumber === "number") lastOld = line.oldNumber;
      } else if (line.type === "add") {
        if (runNewStart === null && typeof line.newNumber === "number") {
          runNewStart = line.newNumber;
        }
        runAdded++;
        if (typeof line.newNumber === "number") lastNew = line.newNumber;
      } else {
        flushRun();
        if (typeof line.oldNumber === "number") lastOld = line.oldNumber;
        if (typeof line.newNumber === "number") lastNew = line.newNumber;
        continue;
      }
      const bucket = Math.min(
        SHAPE_LENGTH_BUCKETS - 1,
        Math.floor(line.text.length / SHAPE_LENGTH_BUCKET),
      );
      lengths[bucket] = (lengths[bucket] ?? 0) + 1;
    }
    flushRun();
  }
  return { path: file.displayPath ?? file.path ?? file.oldPath ?? "", regions, lengths };
};

/** The files of `files` on either side of which one of `names` is. */
const touching = (files: DiffFile[], names: string[]): DiffFile[] =>
  files.filter(
    (file) =>
      (file.path !== null && names.includes(file.path)) ||
      (file.oldPath !== null && names.includes(file.oldPath)),
  );

/**
 * `diffFor` for many paths at once (the idle prefetch's batch): each entry is
 * exactly what `diffFor` answers for that path alone, from one `git diff` over
 * all of them. When hiding whitespace, the derivation tells a
 * whitespace-only change (suppressed) from none.
 */
export const diffsFor = async (
  session: Session,
  {
    scope,
    paths,
    context,
    ignoreWhitespace,
  }: Omit<DiffForOptions, "path"> & {
    paths: string[];
  },
): Promise<DiffResponse[]> => {
  if (paths.length === 0) return [];
  const span = spanOf(scope);
  const spans: string[][] = [];
  for (const path of paths) spans.push((await resolveDiffPaths(session, span, path)) ?? [path]);
  const entries = await diffFiles(
    { base: span[0], head: span[1], context, dir: session.dir },
    spans,
    ignoreWhitespace,
  );
  const files = await withSideBlobs(hiddenFilesOf(entries), span, session.dir);
  const named = withLeftCommits(files, scope);
  return spans.map((names) => ({
    revs: revsOf(span),
    files: touching(named, names),
    whitespaceOnly: ignoreWhitespace === true && suppressedOf(entries, names),
    base: span[0],
    head: span[1],
  }));
};

const knownBlob = (oid: string | undefined): string | null =>
  oid === undefined || oid === store.ABSENT_BLOB ? null : oid;

/**
 * Fills the blob oids a diff's text did not name. Git prints no `index` line
 * for a file whose content did not change (a rename without changes, a mode
 * change), so `parseDiff` leaves both sides null there; one
 * `cat-file --batch-check` per side looks them up, and only when some file
 * needs it. A side the diff has no file on stays null.
 */
const withSideBlobs = async (
  files: DiffFile[],
  [from, to]: [string, string],
  dir: string,
): Promise<DiffFile[]> => {
  const needOld = files.filter((file) => file.oldBlob === null && file.oldPath !== null);
  const needNew = files.filter((file) => file.newBlob === null && file.path !== null);
  if (needOld.length === 0 && needNew.length === 0) return files;
  const oldBlobs = await git.blobsAt(
    from,
    needOld.map((file) => file.oldPath ?? ""),
    dir,
  );
  const newBlobs = await git.blobsAt(
    to,
    needNew.map((file) => file.path ?? ""),
    dir,
  );
  return files.map((file) => ({
    ...file,
    oldBlob: file.oldBlob ?? (file.oldPath === null ? null : knownBlob(oldBlobs[file.oldPath])),
    newBlob: file.newBlob ?? (file.path === null ? null : knownBlob(newBlobs[file.path])),
  }));
};

/** A `parent` a commit request names that isn't one of the commit's parents. */
export class UnknownParentError extends Error {}

/**
 * The parent a commit is compared against: `requested` when it names exactly
 * one of the commit's parents (a full or abbreviated oid), else the first
 * parent; null for a root. A requested oid that names no parent, or more than
 * one, is an `UnknownParentError`: parent order never picks for the caller.
 */
export const commitParentFor = async (
  dir: string,
  oid: string,
  requested?: string | null,
): Promise<{ parents: string[]; parent: string | null }> => {
  const parents = await git.commitParents(oid, dir);
  if (!requested) return { parents, parent: parents[0] ?? null };
  const matches =
    requested.length < 4 ? [] : parents.filter((p) => p.startsWith(requested.toLowerCase()));
  if (matches.length > 1) {
    throw new UnknownParentError(`${requested} names more than one parent of ${oid.slice(0, 7)}`);
  }
  const match = matches[0];
  if (!match) throw new UnknownParentError(`${requested} is not a parent of ${oid.slice(0, 7)}`);
  return { parents, parent: match };
};

/** A commit's changed files against `parent` (renames followed); the root's whole tree when null. */
const changesAgainst = async (
  dir: string,
  oid: string,
  parent: string | null,
): Promise<git.FileChange[]> => {
  if (parent === null) return git.filesInCommit(oid, dir);
  const changes = await git.nameStatus(parent, oid, dir);
  if (changes === null)
    throw new Error(`could not compare ${oid.slice(0, 7)} with ${parent.slice(0, 7)}`);
  return changes;
};

/**
 * The commit after `oid` on `tip`'s first-parent line: what "Next commit"
 * opens. Git keeps only parent links, so a child is found by walking from a
 * tip. Null at the tip itself, or when `oid` isn't on that line.
 */
export const commitAfter = async (
  dir: string,
  oid: string,
  tip: string,
): Promise<string | null> => {
  // Each line: a commit on the tip's first-parent line, then its parents.
  const listed = await git.gitOrNull(
    ...git.inDir(dir, ["rev-list", "--first-parent", "--parents", `${oid}..${tip}`]),
  );
  for (const line of listed?.split("\n") ?? []) {
    const [commit, firstParent] = line.trim().split(" ");
    // Only a commit whose FIRST parent is `oid` follows it: one merged in
    // from another line descends from it too, but isn't next on this one.
    if (commit && firstParent === oid) return commit;
  }
  return null;
};

export const commitDetailFor = async (
  dir: string,
  oid: string,
  owner: string,
  repo: string,
  requestedParent?: string | null,
): Promise<CommitDetailPayload> => {
  const resolved = (
    await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
  )?.trim();
  if (!resolved) {
    throw new Error(`unknown commit: ${oid}`);
  }
  const meta = await git.commitMeta(resolved, dir);
  const { parents, parent } = await commitParentFor(dir, resolved, requestedParent);
  const parentSha = parent ?? git.EMPTY_TREE_SHA;
  const changed = await changesAgainst(dir, resolved, parent);
  const blobs = await git.blobsAt(
    resolved,
    changed.map((f) => f.path),
    dir,
  );
  const numstats = await git.numstatInRange(parentSha, resolved, dir);
  const churnInfo = await churnInfoByPath(numstats, resolved, dir);
  const files: FileView[] = changed.map((file) => {
    const blob = blobs[file.path] ?? store.ABSENT_BLOB;
    const info = churnInfo[file.path] ?? ZERO_CHURN;
    return {
      path: file.path,
      status: file.status,
      oldPath: file.oldPath ?? file.path,
      blob,
      additions: info.additions,
      deletions: info.deletions,
      generated: info.generated,
      reviewed: false,
    };
  });
  return {
    owner,
    repo,
    oid: meta.oid,
    short: meta.short,
    subject: meta.subject,
    body: meta.body,
    author: meta.author,
    authorTime: meta.date,
    parents,
    parent,
    files,
    churn: buildChurnPayload(numstats, churnInfo),
  };
};

/**
 * Where `line` of `side` sits in the PR's diff AS OF `commit` (base...commit,
 * the numbering GitHub gives a comment posted there) — see
 * src/commitAnchor.ts. Null when the file or line is in none of its hunks.
 *
 * "base" is the PR's CURRENT merge base (`session.base`), even for a commit
 * that predates a merge of an updated base branch — not that commit's own
 * merge base (verified live: after such a merge, GitHub numbered position 8
 * of `session.base`...commit, and the own-merge-base position landed on a
 * different line).
 */
export const commitDiffPosition = async (
  session: Session,
  commit: string,
  path: string,
  side: Side,
  line: number,
): Promise<{ position: number; row: DiffLine } | null> => {
  const raw = await git.rawDiffOrNull({ base: session.base, head: commit, dir: session.dir });
  if (raw === null) throw new Error("git diff failed");
  return diffPosition(git.parseDiff(raw), path, side, line);
};

export const commitDiffFor = async (
  dir: string,
  oid: string,
  {
    path,
    context = 3,
    ignoreWhitespace,
    parent: requestedParent,
  }: {
    path?: string;
    context?: number;
    ignoreWhitespace?: boolean;
    /** The parent to compare against; the first parent when absent. */
    parent?: string | null;
  } = {},
): Promise<DiffResponse> => {
  const { parent } = await commitParentFor(dir, oid, requestedParent);
  // The parent's oid, not `<oid>^`: the response names its revs as identities.
  const base = parent ?? git.EMPTY_TREE_SHA;
  let paths: string[] | undefined = path ? [path] : undefined;
  if (path) {
    try {
      const changed = await changesAgainst(dir, oid, parent);
      const match = changed.find((f) => f.path === path || f.oldPath === path);
      if (match?.oldPath && match.oldPath !== match.path) {
        paths = [match.oldPath, match.path];
      }
    } catch {
      // test doubles or bare shas may fail git show
    }
  }
  const entries = await diffFiles(
    { base, head: oid, context, dir },
    paths ? [paths] : undefined,
    ignoreWhitespace,
  );
  const files = await withSideBlobs(hiddenFilesOf(entries), [base, oid], dir);
  const whitespaceOnly =
    ignoreWhitespace === true && paths !== undefined && suppressedOf(entries, paths);
  return { revs: revsOf([base, oid]), files, whitespaceOnly };
};

/**
 * Pushes the head-blob verdict onto GitHub's native Viewed checkboxes. Only
 * files whose remote state disagrees are touched, so a re-sync is nearly
 * free. Pushes sequentially — gentleness on gh's rate limit beats latency.
 */
/**
 * Pushes reading progress onto the identity's Viewed flags. An explicit call (`purr sync`) refuses at once while the identity is unconfirmed; the server's post-refresh
 * reconciliation passes `waitForConfirmation` and waits instead. `skipped`: no writable
 * lease ran (signed out, identity changed), so nothing was compared or sent.
 */
export const syncViewed = async (
  session: Session,
  deps?: ReviewDeps,
  opts?: {
    waitForConfirmation?: boolean;
    /** Checked once the writable lease is held: false sends nothing and answers `skipped`. */
    stillCurrent?: () => boolean;
  },
): Promise<SyncViewedResult> => {
  // Viewed flags are GitHub's: a provider without reviewed-file marks, or a change GitHub does
  // not host, compares and sends nothing.
  if (!hasCapability(session, deps, "reviewedFiles") || !isGitHubSession(session)) {
    return { pushed: 0, total: 0, skipped: true };
  }
  const sDeps = session.deps;
  const effectiveDeps = deps ?? sDeps;
  const gh = githubFor(session, effectiveDeps);
  if (!gh) throw new Error("syncViewed requires a github client");
  const vs = effectiveDeps?.viewedSync ?? viewedSync;
  const account = deps?.account ? deps.account : session.account;
  const mode = currentWhitespaceMode();
  const key = viewedKey(session);

  // The ledger is read once the lease is held (after any wait for confirmation), so what is
  // compared is the reading progress at dispatch; a path the per-path queue decides is its.
  const runWithClient = async (client: GitHub): Promise<SyncViewedResult> => {
    if (opts?.stillCurrent && !opts.stillCurrent()) return { pushed: 0, total: 0, skipped: true };
    const queueDecides = vs.queueDecides(key);
    const paths = (await headShape(session)).files.map((f) => f.path);
    const coverage = await headCoverageInFull(session, mode);
    const operations = githubOperationsOn(session, client, effectiveDeps!.capabilities);
    const remote = await operations.viewedFiles();
    const { changes, counted } = syncChanges(paths, coverage, remote);
    let pushed = 0;
    for (const change of changes) {
      if (queueDecides(change.path)) continue;
      await operations.markViewed(change.path, change.reviewed);
      vs.recordConfirmed(key, change.path, change.reviewed);
      pushed += 1;
    }
    return { pushed, total: counted };
  };

  if (account) {
    const cur = account.state();
    const intentOwner =
      cur.kind === "signed-in" ? cur.principal : (account.lastKnownPrincipal() ?? null);
    const res = await withWriteLease(account, gh, intentOwner, (client) => runWithClient(client), {
      confirmation: opts?.waitForConfirmation === true ? "wait" : "refuse",
    });
    return res ?? { pushed: 0, total: 0, skipped: true };
  }
  return await runWithClient(gh);
};

/** The ids of `state`'s records on `path`, as one comparable string. */
const recordIdsOn = (state: store.ReviewState, path: string): string =>
  [
    ...state.marks.filter((m) => m.path === path).map((m) => m.id),
    ...state.acks
      .filter((a) => a.change.newPath === path || a.change.oldPath === path)
      .map((a) => a.id),
    ...(state.names ?? []).filter((n) => n.path === path).map((n) => n.id),
  ]
    .toSorted()
    .join(",");

/**
 * A file purr counts reviewed in either mode is never imported from GitHub's
 * Viewed; so if a reader finishes a file with whitespace hidden, then shows
 * whitespace (the file reads partly reviewed, its whitespace changes now
 * visible) and marks it Viewed on GitHub's website, purr does not import that
 * tick and the file stays partly reviewed while GitHub shows Viewed. This is
 * deliberate: a Viewed tick does not show the reader saw those whitespace
 * changes, and importing it would count them reviewed (spec 2026-10-07 §6).
 */
const viewedToImport = async (
  session: GitHubSession,
  remote: RemoteViewed,
  deps?: ReviewDeps,
): Promise<{ path: string }[]> => {
  const sDeps = session.deps;
  const vs = deps?.viewedSync ?? sDeps?.viewedSync ?? viewedSync;
  const EMPTY: Verdicts = new Map();
  const sessionKey = viewedKey(session);
  const files = (await headShape(session)).files;
  const paths = files.map((f) => f.path);
  const shown = await headCoverageInFull(session, "shown");
  // Stage 1: VIEWED and not reviewed in shown. Nothing left → the hidden coverage is never read.
  const unreviewedInShown = viewedImports(remote, shown, EMPTY, paths);
  if (unreviewedInShown.length === 0) return [];
  const hidden = await headCoverageInFull(session, "hidden");
  // Pending local unmarks are read after the coverage reads, as today.
  const effectiveRemote: RemoteViewed = Object.fromEntries(
    Object.entries(remote).map(([p, status]) => [
      p,
      vs.keepsLocalDecision(sessionKey, p) ? "UNVIEWED" : status,
    ]),
  );
  const keep = new Set(viewedImports(effectiveRemote, shown, hidden, unreviewedInShown));
  return files.filter((f) => keep.has(f.path));
};

/**
 * Imports GitHub's native Viewed checkboxes into purr's reviewed state: a
 * file VIEWED there and not reviewed in All changes becomes a check in All
 * changes (spec §3.4), written as a background write — no Undo transaction,
 * no interaction stamp. Non-blocking and failure-tolerant: runs on session
 * open/refresh, and an offline/failed lookup never fails the open. A file whose
 * records change while the lookup is in flight is left as the reviewer made it.
 *
 * The state is the one every session of the PR shares (`store.stateFor`), so the import is in the session still serving the PR at once.
 */
export const importViewedStates = async (
  session: Session,
  deps?: ReviewDeps,
  stillCurrent?: () => boolean,
): Promise<void> => {
  // A provider without reviewed-file marks, or a change GitHub does not host, imports nothing,
  // and an owed record is neither read nor settled: it stays on disk as it is.
  if (!hasCapability(session, deps, "reviewedFiles") || !isGitHubSession(session)) return;
  const sDeps = session.deps;
  const effectiveDeps = deps ?? sDeps;
  const vs = deps?.viewedSync ?? sDeps?.viewedSync ?? viewedSync;
  // A sync owed from before a restart is known before GitHub's flags are read: its paths keep
  // their local state (and the PR shows a sync pending) until that sync has happened.
  vs.loadOwed(viewedKey(session));
  const gh = githubFor(session, effectiveDeps);
  const conn = effectiveDeps?.connectivity ?? connectivity;
  if (!conn.isOnline() || !gh) return;
  const mode = currentWhitespaceMode();
  // The session's own binding fence holds even when the caller passed other deps.
  const stillBound = effectiveDeps?.stillBound ?? sDeps?.stillBound;
  try {
    const account = deps?.account ? deps.account : session.account;
    const captured = account?.generation();
    // What the records were when GitHub was asked: a file the reviewer
    // checked or unchecked while the answer was in flight is theirs, and an
    // answer that predates the gesture never overrides it.
    const before = {
      marks: session.state.marks,
      acks: session.state.acks,
      names: session.state.names,
    };
    const remote = await githubOperationsOn(session, gh, effectiveDeps!.capabilities).viewedFiles();
    if (!Object.values(remote).some((status) => status === "VIEWED")) return;

    const untouched = (path: string): boolean =>
      (before.marks === session.state.marks &&
        before.acks === session.state.acks &&
        before.names === session.state.names) ||
      recordIdsOn({ ...session.state, ...before }, path) === recordIdsOn(session.state, path);
    const candidates = await viewedToImport(session, remote, deps);
    if (candidates.length === 0) return;

    // Decided once the write holds its turn: a check or uncheck queued ahead
    // of it lands first and is the reviewer's.
    await applyDecidedReviewWrite(session, () => {
      const files = candidates.filter((file) => untouched(file.path));
      if (files.length === 0) return null;
      return {
        scope: HEAD_SCOPE,
        expectedHead: session.head,
        changes: [],
        files: files.map((file) => ({ path: file.path, reviewed: true })),
        undoable: false,
        mode,
        stillCurrent: () =>
          (captured === undefined || account?.generation() === captured) &&
          (stillBound?.() ?? true) &&
          (stillCurrent?.() ?? true),
      };
    });
  } catch {
    // Non-blocking and failure-tolerant: errors must never fail session open/refresh.
    return;
  } finally {
    settleOwedViewed(
      session,
      effectiveDeps,
      vs,
      () => (stillBound?.() ?? true) && (stillCurrent?.() ?? true),
    );
  }
};

/**
 * After the import, a Viewed sync this identity still owes the PR is settled by the PR's
 * ordinary reconciliation at the current head (unawaited: it may wait for the identity's
 * confirmation). What it sends is decided from the ledger then, not from the record.
 */
const settleOwedViewed = (
  session: GitHubSession,
  deps: ReviewDeps | undefined,
  vs: Pick<ViewedSyncType, "settleOwed">,
  stillCurrent: () => boolean,
): void => {
  const currentHeadOid = deps?.currentHeadOid;
  if (!currentHeadOid) return;
  void vs
    .settleOwed(viewedKey(session), {
      sessionHeadOid: session.pr.head,
      fetchHeadOid: currentHeadOid,
      reconcile: () => syncViewed(session, deps, { waitForConfirmation: true, stillCurrent }),
    })
    .catch(() => {});
};

/** A legacy local draft as the pending-review thread it becomes. */
const asThread = (draft: store.LegacyDraft): NewLineComment => ({
  subjectType: "LINE",
  path: draft.path,
  line: draft.line,
  side: draft.side === "LEFT" ? "LEFT" : "RIGHT",
  body: draft.body,
});

/**
 * The tail of each PR's migration turns, by its ledger (the owner of the persisted drafts):
 * migrations of one PR run one at a time, whichever session or identity started them.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: per-PR migration serialization
const draftMigrationTurns = new WeakMap<Ledger, Promise<void>>();

/**
 * Migrates drafts written by a pre-native-reviews purr into a GitHub pending
 * review: each local draft becomes a pending single-line thread (the old
 * model had no multi-line drafts), and a saved review body becomes the
 * pending review's body. Runs on session open; a GitHub failure keeps the
 * local drafts for the next open and never fails the open itself.
 */
export const migrateLocalDrafts = async (session: Session, deps?: ReviewDeps): Promise<void> => {
  // Drafts migrate into a pending review: a provider without one keeps them local.
  if (!hasCapability(session, deps, "batchedReview")) return;
  const sDeps = session.deps;
  const effectiveDeps = deps ?? sDeps;
  const gh = githubFor(session, effectiveDeps);
  const capabilities = effectiveDeps?.capabilities;
  // Drafts can only be cleared by the PR's owner: a read-only view leaves them.
  if (session.ledger.readOnly || !gh || !capabilities) return;
  if (!store.legacyLocalDrafts(session.state)) return;

  const account = deps?.account ? deps.account : session.account;
  // An unconfirmed credential source posts nothing; the drafts stay local and
  // migrate on the first open after confirmation, without holding this open.
  if (account && !account.confirmed()) return;
  // A tab with an unanswered routing/re-route notice or an unrouted fallback binding
  // must not upload local drafts to GitHub during a read-only open.
  if (effectiveDeps?.canMigrateLocalDrafts && !effectiveDeps.canMigrateLocalDrafts()) return;

  // An identity the PR's binding has moved away from posts nothing more.
  const stillBound = effectiveDeps?.stillBound ?? sDeps?.stillBound;
  const requireBound = (): void => {
    if (stillBound && !stillBound()) throw new AccountChangedError("binding moved");
  };

  /** The PR as the lines below name it. */
  const prName = (): string =>
    `${effectiveDeps?.logPrefix?.() ?? ""}${legacyKeyAsGivenOfSlug(terminalSafe(session.repo), session.pr.number)}`;

  const runWithClient = async (pinnedGh: GitHub): Promise<void> => {
    // Read once this migration holds the PR's turn: an earlier one may have
    // posted some or all of the drafts already.
    const legacy = store.legacyLocalDrafts(session.state);
    if (!legacy) return;
    try {
      requireBound();
      const change = githubOperationsOn(session, pinnedGh, capabilities);
      const existing = await change.pendingReview();
      requireBound();
      if (!existing) {
        // No pending review yet: body + every draft go up in ONE atomic
        // write — a failure posts nothing, so a retry can't duplicate.
        await change.startReview({
          body: legacy.reviewBody,
          comments: legacy.drafts.map(asThread),
        });
      } else {
        // Joining an existing pending review has no atomic batch mutation, so
        // each draft is cleared (and persisted) the moment it posts — a
        // mid-way failure keeps only the drafts that never made it up.
        if (legacy.reviewBody) {
          try {
            await change.setReviewBody(existing.id, legacy.reviewBody);
          } catch (error) {
            // Only a body the provider refuses on this review is non-fatal:
            // the drafts still migrate, and the body is unrecoverable either
            // way. Any other failure (an account change included) keeps the
            // saved text for the next open.
            if (!(error instanceof ReviewBodyRefusedError)) throw error;
            console.log(
              `could not carry the saved review body onto the existing pending review (${prName()})`,
            );
          }
        }
        for (const draft of legacy.drafts) {
          requireBound();
          await change.addToReview(existing.id, asThread(draft));
          store.clearLegacyLocalDraft(session.state, draft);
          persist(session);
        }
      }
      store.clearLegacyLocalDrafts(session.state);
      persist(session);
      console.log(
        `migrated ${legacy.drafts.length} local drafts to a GitHub pending review (${prName()})`,
      );
    } catch (error) {
      if (error instanceof AccountChangedError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.log(
        `could not migrate local drafts for ${prName()} (kept locally): ${terminalSafe(message)}`,
      );
    }
  };

  const migrate = async (): Promise<void> => {
    // Checked again once this migration has the PR's turn, before waiting on anything: an
    // earlier turn may have posted the drafts, the binding may have moved, or the account may
    // now serve an unconfirmed identity. Any of these skips; the drafts stay local and migrate
    // on a later open, and this open never waits for a confirmation.
    if (!store.legacyLocalDrafts(session.state)) return;
    if (stillBound && !stillBound()) return;
    if (account) {
      if (!account.confirmed()) return;
      try {
        await withWriteLease(account, gh, null, (client) => runWithClient(client), {
          confirmation: "refuse",
        });
      } catch (error) {
        if (error instanceof AccountUnconfirmedError) return;
        throw error;
      }
    } else {
      await runWithClient(gh);
    }
  };
  // Waits for the PR's earlier migration (another session's or identity's included), then
  // runs against whatever drafts that one left.
  const { ledger } = session;
  const turn = (draftMigrationTurns.get(ledger) ?? Promise.resolve()).then(migrate);
  const tail = turn.catch(() => {});
  draftMigrationTurns.set(ledger, tail);
  try {
    await turn;
  } finally {
    if (draftMigrationTurns.get(ledger) === tail) draftMigrationTurns.delete(ledger);
  }
};

export const warmMergeCommits = async (
  session: Session,
  deps?: ScopeDeps,
  limit = 4,
): Promise<void> => {
  const scopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      connectivity: session.deps?.connectivity,
      account: session.account,
      scope: sessionScopeOf(session),
    });
  // Merge commits, and any commit at a shallow boundary (`endpointsOf`).
  const merges: typeof session.pr.commits = [];
  for (const c of session.pr.commits) {
    if ((await endpointsOf(session, { kind: "commit", oid: c.oid })).cached) merges.push(c);
  }
  const pool = new Set<Promise<unknown>>();
  // Every warm-up settles before the first failure is thrown: stopping at it
  // would leave the others' rejections unhandled.
  const failures: unknown[] = [];
  for (const c of merges) {
    await new Promise((resolve) => setImmediate(resolve));
    const promise = ensureScope(session, { kind: "commit", oid: c.oid }, scopeDeps)
      .catch((error: unknown) => {
        failures.push(error);
      })
      .finally(() => {
        pool.delete(promise);
      });
    pool.add(promise);
    if (pool.size >= limit) await Promise.race(pool);
  }
  await Promise.all(pool);
  if (failures.length > 0) throw failures[0];
};
