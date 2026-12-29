import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

import { ArtifactsUnavailableError } from "./artifacts/errors.ts";
import { ARTIFACT_PAGE_SIZE } from "./artifacts/load.ts";
import { createConnectivity, type Connectivity } from "./connectivity.ts";
import { createGitHubBudget, type RateLimitReport } from "./githubBudget.ts";
import { createCache, createDisposerScope, DisposedError, type DisposerScope } from "./cache.ts";
import {
  createAccount,
  AccountChangedError,
  SignedOutError,
  type Account,
  type AccountServe,
  type Lease,
  type Viewer,
} from "./account/account.ts";
import { listGhAccounts, readGhToken, type GhAccountList } from "./account/ghSource.ts";
import { fileFingerprintStore, type FingerprintStore } from "./account/fingerprints.ts";
import {
  createSecretStore,
  defaultIsServiceUnavailable,
  systemKeychain,
  type BunSecrets,
  type SecretStore,
} from "./account/secrets.ts";
import { accountSettingsPath, fileSettingsStore, type SettingsStore } from "./account/settings.ts";
import { storageRoot, userStateDir } from "./hostStorage.ts";
import type {
  BaseChange,
  StackRebaseInput,
  CommitChecksCursor,
  LastOwnReview,
  OlderReviewCommitsPage,
  ReviewHistory,
  ViewedFileStates,
} from "./providers/operations.ts";
import { createIdentityContexts, type IdentityContexts } from "./identityContexts.ts";
import {
  currentMutationAttempt,
  fetchGitHubTransport,
  type GitHubTransport,
  type GitHubRequest,
  type GitHubResponse,
  type MutationPhase,
  mutationNotApplied,
} from "./githubTransport.ts";
import {
  apiErrorFrom,
  describeGitHubFailure,
  GitHubAbortError,
  GitHubApiError,
  GitHubNetworkError,
  GitHubTimeoutError,
  isNotFoundOrInaccessible,
  isSamlForbidden,
  isValidGitHubOrgLogin,
  parseSsoHeader,
  RateLimitedError,
  RepositoryMovedError,
  ssoOrgFromError,
  ssoUrl,
  SubjectNotFoundError,
  toRateLimitedError,
  type RateLimitClass,
} from "./githubErrors.ts";
import type { RepoVisibility, WithheldSsoOrg } from "./reach.ts";
import {
  MAX_REACH_PAGES,
  MAX_SSO_ORG_LOOKUPS,
  REPO_INVOLVEMENT_TIMEOUT_MS,
  ROUTING_READ_TIMEOUT_MS,
  sameLogin,
  type ReachDiscoveryRead,
  type RepoInvolvementRead,
  type RepoPermission,
  type RoutingFacts,
  type RoutingRead,
} from "./routing.ts";

export {
  GitHubTimeoutError,
  RateLimitedError,
  RepositoryMovedError,
  SubjectNotFoundError,
} from "./githubErrors.ts";
import type { GitHubBucket } from "./githubBudget.ts";
import type { QueueObservation } from "./poller.ts";
import {
  isBareNumber,
  isOnOrigin,
  isUrlShaped,
  parsePrRef,
  splitRepoName,
  type PrRef,
} from "@purr/github-refs";
import { asMergeStateStatus } from "./mergeBox.ts";
import {
  graphqlRollupToChecksOverall,
  isSinglePrReadyToMerge,
  resolveBrowseStackReadiness,
  type StackLayerMergeFacts,
} from "./readyToMerge.ts";
import { defaultGitRunner, gitOrNullUntil } from "./git.ts";
import { legacyKey, legacyKeyAsGiven, legacyKeyAsGivenOfSlug } from "./providers/github/prKeys.ts";
import { rebaseGitHubStack } from "./providers/github/stackRebase.ts";
import { narrowProviderData } from "./providers/narrow.ts";
import { LineOutsideDiffError } from "./providers/operations.ts";
import { pollObservationFrom } from "./providers/github/status.ts";
import type { PrStatus } from "./poller/types.ts";
import {
  resolveBaseRepo,
  findPullRequest,
  resolveQualifiedHeadRef,
  defaultSshHostOf,
  sshHostOfUntil,
} from "./repoResolve.ts";
import {
  PR_QUERY,
  PR_STATUS_QUERY,
  CANONICAL_REPO_QUERY,
  PR_LIST_QUERY,
  PR_ROUTING_QUERY,
  REPO_PERMISSION_QUERY,
  commitsFollowUpQuery,
  drainFollowUpPages,
  mapGhPullRequestFromNode,
  mapGhPullRequestStatusFromNode,
  stackHeaderFromNode,
  mapGhPullRequestListItem,
  unwrapPr,
  type RawPullRequest,
  type RawPullRequestData,
  type RawPullRequestListData,
} from "./prQueries.ts";

import type {
  BrowsePrRow,
  ConversationCommentPayload,
  FinderScope,
  MentionableUser,
  MergeAutoMergeInfo,
  MergeLayerOutcome,
  MergeableState,
  MergeMethod,
  MergeStateStatus,
  PendingReviewPayload,
  PrGithubState,
  PrIdentity,
  PrInvolvement,
  PrStackRead,
  PrStackSummaryRead,
  ProviderCapabilities,
  ReactionContent,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewEventState,
  ReviewThreadPayload,
  SearchResultPr,
  Side,
  SubmitEvent,
  TimelineCommitEntry,
  TimelineEventPayload,
  UpdateBranchMethod,
  UserProfilePayload,
} from "@purr/api-types";
import { COMMENT_SEVERITIES } from "@purr/api-types";

/** The `POST /markdown` request body for `text` (`renderMarkdownHtml`; `camo.ts` sizes it). */
export const markdownRenderBody = (text: string): string => JSON.stringify({ text, mode: "gfm" });

export type PrTarget = { repo: string; number: number; pullRequestId: string };

export const RESOLVE_PR_LOCATION_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequest {
      number
      repository {
        nameWithOwner
      }
    }
  }
}`;

/** Why a URL-shaped PR target was refused: it names no pull request on this host's origin. */
export const notAPullRequestOn = (origin: string): string =>
  `the PR URL given is not a pull request on ${origin}`;

export interface GhUser {
  login: string;
  name?: string;
  id?: string;
  is_bot?: boolean;
  /**
   * A bot author's profile as GitHub supplied it (GraphQL `Bot.url`, selected
   * by `PR_QUERY`), never built from the login: on Enterprise an app's slug can
   * differ from its login. Absent when GitHub gave none (purr's addition, not a
   * `gh pr view --json` field).
   */
  url?: string;
}

export interface PullRequestCommit {
  oid: string;
}

/** One entry of `gh pr view --json reviewRequests` — a user or a team asked to review. */
export interface GhReviewRequest {
  __typename?: "User" | "Team";
  /** Present for a `User` request. */
  login?: string;
  /** Present for a `Team` request — teams have no login, so the reviewer
   * strip (per-user) skips these; see `computeReviewers` in `src/checks.ts`. */
  name?: string;
  slug?: string;
}

/**
 * One entry of `gh pr view --json latestReviews` — a reviewer's most recent
 * review. gh 2.101 never selects the commit (every raw entry is
 * `commit: {"oid": ""}`, verified live), so `commit` here is the one gh
 * supplied if it ever does, else what `withReviewCommits` filled in from
 * `reviews`, or null when neither knows.
 */
export interface GhLatestReview {
  id?: string;
  author: GhUser | null;
  state: string;
  submittedAt: string | null;
  commit: { oid: string } | null;
}

/** One entry of `gh pr view --json reviews` — read only for its `commit`. */
interface GhReview {
  author: GhUser | null;
  state: string;
  submittedAt: string | null;
  commit: { oid: string } | null;
}

/** `gh pr view --json mergedBy`'s `null` for a merged commit's own commit. */
export interface GhMergeCommit {
  oid: string;
}

export interface PullRequest {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  /** Null for a deleted/ghost account — verified live: `gh pr view --json author` returns `{"author":null}` for one. */
  author: GhUser | null;
  baseRefName: string;
  baseTip?: string | null;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  /** Whether the viewer may edit the PR (its title, description, draft state). Absent when unread. */
  viewerCanUpdate?: boolean;
  state: PrGithubState;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: PullRequestCommit[];
  totalCommits?: number;
  commitsEndCursor?: string;
  reviewDecision: string | null;
  statusCheckRollup: GhRollupItem[];
  reviewRequests: GhReviewRequest[];
  latestReviews: GhLatestReview[];
  /** Who's assigned (GitHub's Assignees, distinct from reviewers). */
  assignees: GhUser[];
  updatedAt: string;
  /** Set only once merged; who did it, the merge commit, and when. */
  mergedAt: string | null;
  mergedBy: GhUser | null;
  mergeCommit: GhMergeCommit | null;
  /** Set for CLOSED and MERGED alike (GitHub's own field covers both). */
  closedAt: string | null;
  /** Repository privacy from `PR_QUERY` when reported by GitHub; undefined when omitted. */
  isPrivate?: boolean;
}

/**
 * The refresh-indicator poller's own fields, plus the CI-checks/reviewer
 * fields it piggybacks onto the SAME `gh pr view` call (see
 * `pullRequestStatusFor` below and `poller.ts`'s `checks()`) — one poll loop
 * refreshes both the drift badge and the header's checks chip / reviewer
 * strip, rather than a second one existing just for those.
 */
export interface PullRequestStatus {
  headRefOid: string;
  updatedAt: string;
  statusCheckRollup: GhRollupItem[];
  reviewRequests: GhReviewRequest[];
  latestReviews: GhLatestReview[];
  /** OPEN/MERGED/CLOSED — polled so the header's status chip can notice a
   * merge/close that happens while the PR is open in a tab. */
  state: PrGithubState;
  isDraft: boolean;
  /**
   * The PR's title, riding the same poll — what lets a RENAME reach an open
   * tab's label and card within one poll interval (`PrActivityPayload.title`,
   * the tab-identity layer). One more `--json` field on a call the poller
   * already makes; never a call of its own. Optional for the same reason
   * every other nullable status field is: a `gh` (or a test fixture) that
   * doesn't answer it omits the key entirely, and an absent title must stay
   * absent rather than become an empty one.
   */
  title?: string;
  /** Rides the same poll so an add/remove-assignee mutation's refetch (via
   * `acknowledgeOwnUpdate`) refreshes the assignees pill immediately too. */
  assignees: GhUser[];
  /** GitHub's own review verdict — `deriveReviewState`'s `reviewRequired`/
   * fallback input (see `src/reviewState.ts`). */
  reviewDecision: string | null;
  baseRefName: string;
  mergedAt: string | null;
  mergedBy: GhUser | null;
  mergeCommit: GhMergeCommit | null;
  closedAt: string | null;
  /**
   * GitHub's mergeability, riding the same poll (both are in `gh pr view
   * --json`'s own field list, verified live) so the merge box's button stays
   * honest between its own reads — see `PrChecksPayload.mergeStateStatus`. Both
   * are `X | null` here for the same reason every other nullable status field
   * is: a `gh` that doesn't answer them omits the key entirely, which is
   * `undefined`, normalized to `null` at this one boundary.
   */
  mergeStateStatus: MergeStateStatus | null;
  mergeable: MergeableState | null;
  stack?: PrStackSummaryRead | null;
  inMergeQueue?: boolean;
  autoMergeEnabled?: boolean;
  stackLayers?: StackLayerMergeFacts[];
}

export interface PullRequestListItem {
  number: number;
  title: string;
  author: GhUser | null;
  updatedAt: string;
  isDraft: boolean;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

/**
 * The viewer's Viewed flags on a PR's files, and the ids of the PRs the address named, one per
 * distinct answer across the read's pages: more than one, or another than expected, means the
 * address named another PR partway.
 */
export interface ViewedStatesRead {
  pullRequestIds: readonly string[];
  states: ViewedFileStates;
}

interface ViewedStatesPage {
  data: {
    repository: {
      pullRequest: {
        id?: string;
        files: {
          nodes: { path: string; viewerViewedState: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    };
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const orEmptyArray = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

/**
 * Whether a REST `Link` header names a `rel="next"` page. Read for presence only: purr pages by
 * its own `page` number on fixed paths and never requests a URL taken from a header (AGENTS.md §6).
 */
const hasNextPageLink = (link: string | null): boolean =>
  link !== null &&
  link.split(",").some((part) =>
    /;\s*rel\s*=\s*"?([^";]*)"?/i
      .exec(part)?.[1]
      ?.split(/\s+/)
      .some((rel) => rel.toLowerCase() === "next"),
  );

/**
 * Same normalization boundary, for the review-state layer's nullable
 * scalar/object fields (`reviewDecision`, `mergedAt`, `mergedBy`,
 * `mergeCommit`, `closedAt`) — each is typed `X | null`, but a `gh` response
 * (or a fixture built before one of these fields existed) can omit the key
 * entirely, which is `undefined`, not `null`, at the JSON boundary. Same
 * "guard once here, not at every `deriveReviewState`/`deriveLifecycle` call
 * site" reasoning as `orEmptyArray`.
 */
const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

/**
 * `gh pr view --json author`'s own convention for a bot author: `login`
 * comes back PREFIXED `app/<login>` (verified live: a dependabot-authored
 * PR gives `{"is_bot":true,"login":"app/dependabot"}`, a human's gives
 * `{"is_bot":false,"login":"BagToad", ...}` — no prefix). Stripped here, in
 * the one place `PullRequest`'s other `gh` JSON quirks are already
 * normalized, so nothing downstream (the PR header, the description
 * byline, `mentionParticipants`'s author entry) ever sees the raw
 * `app/`-prefixed form. `url` is kept exactly as GitHub supplied it, and
 * never manufactured — see `GhUser.url`'s own doc.
 *
 * `null` straight through: a deleted/ghost account's author (verified live:
 * `gh pr view --json author` returns `{"author":null}` for one) has no
 * `is_bot` to read at all — every OTHER consumer of `PullRequest.author`
 * (`prInfo`'s `author?.login`, `Header.tsx`'s `pr.author ?? ""`,
 * `web/src/lib/court.ts`'s ghost-author wording) already tolerates this,
 * so this is the one place that must not be the first to assume otherwise.
 */
const normalizeGhAuthor = (author: GhUser | null): GhUser | null => {
  if (!author?.is_bot || !author.login) return author;
  const login = author.login.startsWith("app/") ? author.login.slice("app/".length) : author.login;
  return { ...author, login };
};

/** The join key between a `latestReviews` entry and its `reviews` twin. The
 * state is part of it because `submittedAt` has one-second resolution. */
const reviewKey = (login: string, state: string, submittedAt: string): string =>
  `${login}\n${state}\n${submittedAt}`;

/**
 * `latestReviews` with each entry's commit taken from its `reviews` twin — the
 * same author's review with the same state and `submittedAt` — since gh's own
 * `latestReviews` commit is empty (see `GhLatestReview`); a commit gh does
 * supply is kept. That commit
 * is what `computeReviewers`' `stale` and the poller's review-action diff key
 * on. `reviews` rides the same GraphQL request as `latestReviews` (measured:
 * still 1 point), so this costs no extra call. An entry with no twin gets
 * `null` — unknown, never an empty oid posing as a commit.
 */
const withReviewCommits = (
  latestReviews: GhLatestReview[] | undefined,
  reviews: GhReview[] | undefined,
): GhLatestReview[] => {
  const commits = new Map(
    orEmptyArray(reviews).flatMap((review) =>
      review.author?.login && review.submittedAt && review.commit?.oid
        ? [
            [
              reviewKey(review.author.login, review.state, review.submittedAt),
              review.commit.oid,
            ] as const,
          ]
        : [],
    ),
  );
  return orEmptyArray(latestReviews).map((entry) => {
    const oid =
      entry.commit?.oid ||
      (entry.author?.login && entry.submittedAt
        ? commits.get(reviewKey(entry.author.login, entry.state, entry.submittedAt))
        : undefined);
    return { ...entry, commit: oid ? { oid } : null };
  });
};

/** `gh pr view`'s raw answer: the normalized shape plus `reviews`, which is
 * only a lookup table for `withReviewCommits` and never outlives parsing. */
export type WithRawReviews<T> = Omit<
  T,
  "statusCheckRollup" | "reviewDecision" | "mergeStateStatus" | "mergeable"
> & {
  statusCheckRollup?: GhRollupItem[] | null;
  reviewDecision?: string | null;
  mergeStateStatus?: MergeStateStatus | "" | null;
  mergeable?: MergeableState | "" | null;
  reviews?: GhReview[];
};

export const normalizePullRequest = ({
  reviews,
  ...raw
}: WithRawReviews<PullRequest>): PullRequest => ({
  ...raw,
  author: normalizeGhAuthor(raw.author),
  commits: orEmptyArray(raw.commits),
  statusCheckRollup: orEmptyArray(raw.statusCheckRollup),
  reviewRequests: orEmptyArray(raw.reviewRequests),
  latestReviews: withReviewCommits(raw.latestReviews, reviews),
  assignees: orEmptyArray(raw.assignees),
  reviewDecision: raw.reviewDecision || null,
  mergedAt: orNull(raw.mergedAt),
  mergedBy: orNull(raw.mergedBy),
  mergeCommit: orNull(raw.mergeCommit),
  closedAt: orNull(raw.closedAt),
});

export const normalizePullRequestStatus = ({
  reviews,
  ...raw
}: WithRawReviews<PullRequestStatus>): PullRequestStatus => ({
  ...raw,
  statusCheckRollup: orEmptyArray(raw.statusCheckRollup),
  reviewRequests: orEmptyArray(raw.reviewRequests),
  latestReviews: withReviewCommits(raw.latestReviews, reviews),
  assignees: orEmptyArray(raw.assignees),
  reviewDecision: raw.reviewDecision || null,
  mergedAt: orNull(raw.mergedAt),
  mergedBy: orNull(raw.mergedBy),
  mergeCommit: orNull(raw.mergeCommit),
  closedAt: orNull(raw.closedAt),
  mergeStateStatus: raw.mergeStateStatus || null,
  mergeable: raw.mergeable || null,
});

export const PR_STATUS_FIELDS =
  "headRefOid,updatedAt,statusCheckRollup,reviewRequests,latestReviews,reviews,state,isDraft,title,assignees,reviewDecision,baseRefName,mergedAt,mergedBy,mergeCommit,closedAt,mergeStateStatus,mergeable";

export const PR_FIELDS = [
  "id",
  "number",
  "title",
  "body",
  "url",
  "author",
  "baseRefName",
  "headRefName",
  "headRefOid",
  "isDraft",
  "state",
  "additions",
  "deletions",
  "changedFiles",
  "commits",
  "reviewDecision",
  "statusCheckRollup",
  "reviewRequests",
  "latestReviews",
  "reviews",
  "assignees",
  "updatedAt",
  "mergedAt",
  "mergedBy",
  "mergeCommit",
  "closedAt",
].join(",");

const failureMessage = (reason: unknown): string =>
  reason instanceof GitHubApiError
    ? describeGitHubFailure(reason, { truncate: false })
    : reason instanceof Error
      ? reason.message
      : String(reason);

export type PrSearchSelection = "browse" | "finder";

/** What a caller asks the search for. Everything but `scope` has a default. */
export interface PrSearchRequest {
  scope: FinderScope;
  /** Which surface's GraphQL selection to request. Defaults to `"browse"`. */
  selection?: PrSearchSelection;
  /** An involvement qualifier (`involves:@me` &c). Omitted = no such filter. */
  involvement?: PrInvolvement;
  /** Free text, whitespace-tokenized; GitHub ANDs the tokens. */
  text?: string;
  state?: "open" | "closed";
  /** Sort FIELD, so a >100-row set truncates sensibly; direction flips locally. */
  sort?: "updated-desc" | "created-desc";
  first?: number;
  after?: string;
  /**
   * Literal qualifier tokens ANDed in verbatim, distinct from `text` (which is
   * always the USER's typed words). The dashboard's "recently closed" toggle
   * is the one caller: `updated:>=<cutoff>` on top of `state: "closed"`, so a
   * merged-years-ago PR doesn't show up next to last week's.
   */
  extra?: string[];
  /**
   * Opt-in second nested connection (`reviewThreads`) for the "Unresolved"
   * refinement. NOT measured against a live budget in this implementation —
   * the design's own documented fallback for that gap — so it is never
   * fetched unless a caller explicitly asks (the dashboard's `Created`
   * filter, behind its own toggle).
   */
  withUnresolvedThreads?: boolean;
}

export interface PrSearchResult<
  Row extends SearchResultPr<PrRef> = BrowsePrRow<PrRef, PrStackSummaryRead>,
> {
  rows: Row[];
  /** GitHub's `issueCount` — the FULL match count, not `rows.length`. */
  total: number;
  /** `endCursor`, present only when another page exists. */
  cursor?: string;
  /** The in-band budget report, already recorded; returned for tests/callers. */
  rateLimit?: RateLimitReport;
}

/**
 * A deadline for every PR search. Searches for one scope run one at a time
 * (src/latestWins.ts), so a request GitHub never answers would otherwise hold
 * up every later search for that scope until the socket dies. GitHub's own
 * slow answers came back as a 502 after ~11 s.
 */
const SEARCH_TIMEOUT_MS = 30_000;

const INVOLVEMENT_QUALIFIER: Record<Exclude<PrInvolvement, "all">, string> = {
  author: "author:@me",
  assignee: "assignee:@me",
  "review-requested": "review-requested:@me",
  mentions: "mentions:@me",
  involves: "involves:@me",
  "reviewed-by": "reviewed-by:@me",
};

/**
 * The scope chip as a GitHub qualifier. `user:` is right for BOTH users and
 * organizations (gh's own `--owner` flag maps to it), so one form covers the
 * whole owner tier.
 */
const scopeQualifier = (scope: FinderScope): string | null => {
  if (scope.kind === "repo") return `repo:${scope.owner}/${scope.repo}`;
  return scope.kind === "owner" ? `user:${scope.owner}` : null;
};

/**
 * A token the user typed that LOOKS like a GitHub qualifier — `repo:cli/cli`,
 * `user:x`, `is:closed`, or a negated `-repo:…`.
 */
const QUALIFIER_SHAPED = /^-?[A-Za-z][A-Za-z-]*:/;

/**
 * Neutralizes a user-typed qualifier by quoting it into a literal phrase.
 *
 * This is a containment boundary, not cosmetics: GitHub ORs repeated
 * qualifiers, so a typed `repo:cli/cli` next to the chip's own
 * `repo:faux-org/demo` WIDENS the search to both repos rather than narrowing
 * it. Verified live — the union came back, with `issueCount` counting rows from
 * a repo the chip excluded. The finder then hid those rows locally (its own
 * hard filter), so the user saw "No matches" over an inflated total; a consumer
 * without that filter would simply show out-of-scope PRs.
 *
 * Quoting keeps the tokens searchable as text (someone looking for a PR that
 * mentions `repo:` in its title still finds it) while making the chip the only
 * thing that can set scope. Embedded quotes are dropped rather than escaped —
 * GitHub has no escape syntax inside a quoted phrase, and an unbalanced quote
 * would corrupt the whole query.
 */
const asLiteralText = (token: string): string =>
  QUALIFIER_SHAPED.test(token) ? `"${token.replaceAll('"', "")}"` : token;

/**
 * Composes the search query string. `is:pr` always (never issues — see the
 * spec's rejected list), then state, scope, involvement, sort field, `extra`
 * (literal qualifiers a CALLER composed — trusted, never quoted — e.g. the
 * closed-recency cutoff), then the user's typed text as LITERAL terms. Order
 * is stable so a `(scope, query)` cache key and a test can both rely on it.
 *
 * `extra` and `text` are opposite trust boundaries on purpose: `extra` is
 * purr's own composed qualifier, so it stays a real qualifier; `text` is
 * whatever the user typed, so every token in it is quoted into literal text
 * (see `asLiteralText`) — nothing the user types can add a qualifier.
 */
export const prSearchQueryString = ({
  scope,
  involvement,
  text,
  state = "open",
  sort = "updated-desc",
  extra,
}: PrSearchRequest): string => {
  const qualifiers = ["is:pr", `is:${state}`];
  const scoped = scopeQualifier(scope);
  if (scoped) qualifiers.push(scoped);
  if (involvement && involvement !== "all") qualifiers.push(INVOLVEMENT_QUALIFIER[involvement]);
  qualifiers.push(`sort:${sort}`);
  if (extra?.length) qualifiers.push(...extra);
  const terms = (text ?? "").trim().split(/\s+/).filter(Boolean).map(asLiteralText);
  return [...qualifiers, ...terms].join(" ");
};

const PR_STATES = ["OPEN", "MERGED", "CLOSED"] as const;

/**
 * Narrows a GraphQL enum to the union the wire type promises, or null. Matching
 * against the union's own member list rather than asserting means a value
 * GitHub adds later degrades to null instead of lying about its type.
 */
const oneOf = <T extends string>(
  allowed: readonly T[],
  value: string | null | undefined,
): T | null => allowed.find((option) => option === value) ?? null;

interface WireSearchNode {
  __typename?: string;
  number?: number;
  title?: string;
  isDraft?: boolean;
  createdAt?: string;
  updatedAt?: string;
  headRefName?: string;
  reviewDecision?: string | null;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  mergeQueueEntry?: { id?: string } | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  /** `courtOf`'s lifecycle inputs — cheap scalars/single-relations, unlike
   * the full merge-attribution `PrLifecyclePayload` normally carries (no
   * `commitOid` here; the dashboard's adapter fills that in null). */
  state?: string;
  closedAt?: string | null;
  mergedAt?: string | null;
  mergedBy?: { login?: string } | null;
  /** `into` for a merged row's court text ("merged … into main") — also a
   * cheap scalar. */
  baseRefName?: string;
  author?: { __typename?: string; login?: string; avatarUrl?: string } | null;
  repository?: { nameWithOwner?: string };
  comments?: { totalCount?: number };
  labels?: { nodes?: ({ name?: string; color?: string } | null)[] };
  reviewRequests?: {
    nodes?: ({
      asCodeOwner?: boolean;
      requestedReviewer?: { __typename?: string; login?: string; slug?: string } | null;
    } | null)[];
  };
  latestReviews?: {
    nodes?: ({
      state?: string;
      submittedAt?: string | null;
      author?: { login?: string } | null;
    } | null)[];
  };
  commits?: {
    nodes?: ({
      commit?: { committedDate?: string; statusCheckRollup?: { state?: string } | null };
    } | null)[];
  };
  /** Present only when the query was built with `withUnresolvedThreads`. */
  reviewThreads?: { nodes?: ({ isResolved?: boolean } | null)[] };
  stackEntry?: { position?: number } | null;
  stack?: { number?: number; size?: number; baseRefName?: string } | null;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

/**
 * Maps one search node to a finder row (`SearchResultPr`), or null when purr
 * could never open it: a non-PullRequest node (the ISSUE search type covers
 * issues too), a missing number, or a repo name that doesn't split into two
 * safe segments — such a ref would break the feed path and gh argv, so it
 * must not be offered.
 */
const finderNodeToRow = (
  node: WireSearchNode | null,
): (SearchResultPr<PrRef> & { updatedAt: string; isDraft: boolean }) | null => {
  // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field, not our naming choice
  if (!node || node.__typename !== "PullRequest") return null;
  if (typeof node.number !== "number") return null;
  const name = splitRepoName(node.repository?.nameWithOwner ?? "");
  if (!name) return null;
  const authorIsBot = authorIsBotOf(node.author);
  return {
    owner: name.owner,
    repo: name.repo,
    number: node.number,
    title: node.title ?? "",
    branch: node.headRefName ?? undefined,
    updatedAt: node.updatedAt ?? "",
    author: node.author?.login,
    ...(authorIsBot ? { authorIsBot: true } : {}),
    isDraft: node.isDraft === true,
    source: "search",
  };
};

/**
 * A `PrStackSummary` off one SEARCH node's `stack`/`stackEntry` pair — no
 * `layers`, because `prSearchQuery` deliberately selects only
 * `stackEntry{position} stack{number size baseRefName}` (no `entries`): a
 * search page can be dozens of rows, and the browse chip (Task 5) only ever
 * needs the header. Same three-state rule as `PrIdentity.stack` — see
 * `stackHeaderFromNode`.
 */
const stackSummaryFromNode = (node: unknown): PrStackSummaryRead | null | undefined =>
  stackHeaderFromNode(node);

/**
 * Whether a failed submit is GitHub refusing a review with nothing in it — no
 * body and no inline comments. GitHub words it "You need to leave a comment
 * indicating the requested changes" even for a COMMENT (verified live).
 */
export const isEmptyReviewError = (error: unknown): boolean =>
  error instanceof GitHubApiError ? /you need to leave a comment/i.test(error.message) : false;

/**
 * Whether a failed call is GitHub's 422 for creating a pending review (or
 * a single comment, which is one) while the viewer already has one pending.
 */
export const isOnePendingReviewError = (error: unknown): boolean =>
  error instanceof GitHubApiError ? /one pending review/i.test(error.message) : false;

export const isLineUnresolvedError = (error: unknown): boolean =>
  error instanceof GitHubApiError ? /could not be resolved/i.test(error.message) : false;

const splitRepo = (repo: string): { owner: string; name: string } => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`not an owner/repo name: ${repo}`);
  return { owner, name };
};

/** `viewerPermission` as routing reads it: absent or unrecognized is `unknown`. */
const repoPermissionOf = (value: unknown): RepoPermission => {
  switch (value) {
    case "ADMIN":
    case "MAINTAIN":
    case "WRITE":
      return "write";
    case "TRIAGE":
    case "READ":
      return "read";
    default:
      return "unknown";
  }
};

/** `RepositoryVisibility` as routing reads it: absent or unrecognized is `unknown`. */
const repoVisibilityOf = (value: unknown): RepoVisibility => {
  switch (value) {
    case "PRIVATE":
      return "private";
    case "INTERNAL":
      return "internal";
    case "PUBLIC":
      return "public";
    default:
      return "unknown";
  }
};

interface WireLogin {
  login?: unknown;
}
interface WireRequestedReviewer {
  __typename?: unknown;
  login?: unknown;
  organization?: WireLogin | null;
  slug?: unknown;
}
interface WireNodes<T> {
  nodes?: (T | null)[] | null;
}
interface WireRoutingRepository {
  visibility?: unknown;
  viewerPermission?: unknown;
  pullRequest?: {
    author?: WireLogin | null;
    body?: unknown;
    reviewRequests?: WireNodes<{
      requestedReviewer?: WireRequestedReviewer | null;
    }> | null;
    assignees?: WireNodes<WireLogin> | null;
    latestReviews?: WireNodes<{ author?: WireLogin | null }> | null;
    participants?: WireNodes<WireLogin> | null;
    comments?: WireNodes<{ body?: unknown }> | null;
  } | null;
}

const nonEmptyStrings = (values: readonly unknown[]): string[] =>
  values.filter((value): value is string => typeof value === "string" && value !== "");

/** Each login once, compared case-insensitively, in first-seen order. */
const uniqueLogins = (logins: readonly string[]): string[] =>
  logins.filter(
    (login, at) => logins.findIndex((other) => other.toLowerCase() === login.toLowerCase()) === at,
  );

const nodesOf = <T>(connection: WireNodes<T> | null | undefined): T[] =>
  (connection?.nodes ?? []).filter((node): node is T => node !== null);

const routingFactsOf = (pr: NonNullable<WireRoutingRepository["pullRequest"]>): RoutingFacts => {
  const author = pr.author?.login;
  const requestedReviewers: string[] = [];
  const requestedTeams: string[] = [];
  const seenTeams = new Set<string>();
  let hasUnreadableReviewer = false;

  for (const node of pr.reviewRequests?.nodes ?? []) {
    if (node === null || !isRecord(node) || !isRecord(node.requestedReviewer)) {
      hasUnreadableReviewer = true;
      continue;
    }
    const reviewer = node.requestedReviewer;
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL union discriminator
    const typename = reviewer.__typename;
    if (typename === "Team") {
      const orgLogin = isRecord(reviewer.organization) ? reviewer.organization.login : undefined;
      const slug = reviewer.slug;
      if (
        typeof orgLogin === "string" &&
        orgLogin !== "" &&
        typeof slug === "string" &&
        slug !== ""
      ) {
        const team = `${orgLogin}/${slug}`.toLowerCase();
        if (!seenTeams.has(team)) {
          seenTeams.add(team);
          requestedTeams.push(team);
        }
      } else {
        hasUnreadableReviewer = true;
      }
    } else if (typeof reviewer.login === "string" && reviewer.login !== "") {
      requestedReviewers.push(reviewer.login);
    }
  }

  return {
    author: typeof author === "string" && author !== "" ? author : null,
    requestedReviewers,
    requestedTeams,
    hasUnreadableReviewer,
    assignees: nonEmptyStrings(nodesOf(pr.assignees).map((node) => node.login)),
    participants: uniqueLogins(
      nonEmptyStrings([
        ...nodesOf(pr.participants).map((node) => node.login),
        ...nodesOf(pr.latestReviews).map((node) => node.author?.login),
      ]),
    ),
    texts: nonEmptyStrings([pr.body, ...nodesOf(pr.comments).map((node) => node.body)]),
  };
};

/** A NOT_FOUND on the PR itself: the repository answered, the number names nothing in it. */
const isPrNotFound = (error: GitHubApiError["errors"][number]): boolean =>
  error.type === "NOT_FOUND" && error.path?.at(-1) === "pullRequest";

/**
 * GitHub refusing this credential the repository itself: an org's SAML enforcement (200,
 * a null repository, `X-GitHub-SSO: partial-results`) or its OAuth App restrictions.
 */
const isRepoForbidden = (error: GitHubApiError["errors"][number]): boolean =>
  error.type === "FORBIDDEN" && error.path?.at(-1) === "repository";

const repositoryInBody = (body: unknown): Record<string, unknown> | null => {
  const data = isRecord(body) ? body.data : null;
  return isRecord(data) && isRecord(data.repository) ? data.repository : null;
};

/** The repository's `viewerPermission` inside a GraphQL error body, when it answered one. */
const permissionInBody = (body: unknown): RepoPermission =>
  repoPermissionOf(repositoryInBody(body)?.viewerPermission);

/** The repository's `visibility` inside a GraphQL error body, when it answered one. */
const visibilityInBody = (body: unknown): RepoVisibility =>
  repoVisibilityOf(repositoryInBody(body)?.visibility);

/** The distinct ids of the PRs the Viewed read's pages answered for, in page order. */
const viewedStatesPullRequestIds = (
  result: ViewedStatesPage | ViewedStatesPage[] | undefined | null,
): string[] => {
  const pages = Array.isArray(result) ? result : [result];
  const ids = pages
    .map((page) => page?.data?.repository?.pullRequest?.id)
    .filter((id): id is string => typeof id === "string");
  return [...new Set(ids)];
};

const flattenViewedStates = (
  result: ViewedStatesPage | ViewedStatesPage[] | undefined | null,
): ViewedFileStates => {
  if (!result || typeof result !== "object") return {};
  const pages = Array.isArray(result) ? result : [result];
  return Object.fromEntries(
    pages.flatMap(
      (page) =>
        page?.data?.repository?.pullRequest?.files?.nodes
          ?.filter((node): node is { path: string; viewerViewedState: string } =>
            Boolean(node?.path),
          )
          .map((node) => [node.path, node.viewerViewedState]) ?? [],
    ),
  );
};

/** ` rateLimit { … }`, appended to a QUERY document. */
const RATE_LIMIT_SELECTION = " rateLimit { cost remaining resetAt }";

/**
 * Adds the `rateLimit` selection to a query document, costing nothing (same
 * request, and the field itself is free).
 *
 * Deliberately conservative, because getting this wrong breaks a core feature
 * rather than a metric: only documents that START with `query` are touched
 * (`rateLimit` lives on `Query`, so appending it to a `mutation` document would
 * be a validation error), only when the document does not already select it, and
 * only when the final `}` really is the operation's closing brace — nothing but
 * whitespace may follow it. purr's documents are single operations with no
 * trailing fragments, so all of them qualify; anything that does not is left
 * exactly as it was and simply goes unmetered.
 */
export const withRateLimit = (query: string): string => {
  if (!query.trimStart().startsWith("query")) return query;
  if (query.includes("rateLimit")) return query;
  const trimmed = query.trimEnd();
  // Find where the FIRST top-level block closes, by depth — not the last `}` in
  // the document. They differ exactly when something follows the operation (a
  // fragment), and appending into that would be silently invalid GraphQL.
  let depth = 0;
  for (let at = 0; at < trimmed.length; at++) {
    const char = trimmed[at];
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth > 0) continue;
      // Only when the operation IS the whole document is the tail ours to edit.
      return at === trimmed.length - 1 ? `${trimmed.slice(0, at)}${RATE_LIMIT_SELECTION} }` : query;
    }
  }
  return query;
};

/** What one GraphQL call tells the deepen job about a repo before it starts. */
export interface RepositoryScale {
  /** Commits on the default branch — the progress denominator. */
  commits: number | null;
  /** GitHub's own `diskUsage`, in BYTES (the field is KB) — the consent gate's number. */
  bytes: number | null;
}

const authorIsBotOf = (actor: WireActor | null | undefined): boolean | undefined =>
  // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field, not our naming choice
  actor ? actor.__typename === "Bot" : undefined;

/** `actor`'s real profile, only when it's a `Bot` — a `User`'s `url` is already `github.com/<login>`, the linkifier's own default, so there is nothing extra to carry for one. */
const authorUrlOf = (actor: WireActor | null | undefined): string | undefined =>
  authorIsBotOf(actor) ? actor?.url : undefined;

/**
 * `actorIsBot`/`actorUrl`, spread-ready for a timeline event payload — keys
 * omitted entirely (never set to an explicit `undefined`) when there's
 * nothing to report, same "no spurious own key" care as `mapComment`'s.
 * Shared by every timeline event whose query asks for
 * `actor{login __typename url}` (not every one does — see
 * `TimelineEventBase`'s own doc in api-types).
 */
const actorBotFields = (
  actor: WireActor | null | undefined,
): { actorIsBot?: boolean; actorUrl?: string } => {
  const actorIsBot = authorIsBotOf(actor);
  const actorUrl = authorUrlOf(actor);
  return {
    ...(actorIsBot !== undefined ? { actorIsBot } : {}),
    ...(actorUrl !== undefined ? { actorUrl } : {}),
  };
};

interface WireActor {
  login?: string;
  // GraphQL's own discriminator between a `Bot` (GitHub App) and a `User` —
  // requested alongside `login` wherever a comment/review author feeds
  // `mentionParticipants` (engine.ts), so a real human/org account that
  // happens to share a well-known bot's login (`claude`, `dependabot`,
  // `codecov`, `copilot-pull-request-reviewer` all exist as distinct real
  // accounts today, verified live) is never mislabeled from the string
  // alone. `url` is the actor's real profile — a `Bot`'s `url` is its
  // `github.com/apps/<slug>` page, not `github.com/<login>` (verified live:
  // that 404s or resolves to an unrelated account for every well-known bot).
  // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field
  __typename?: string;
  url?: string;
}

const PR_IDENTITY_FRAGMENT =
  "fragment PrIdentityFields on PullRequest { title isDraft state updatedAt headRefOid headRefName baseRefName additions deletions changedFiles reviewDecision mergeStateStatus mergeable mergeQueueEntry{id} autoMergeRequest{enabledAt} author{login __typename} latestReviews(first:10){nodes{state}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} stackEntry{position} stack{number size baseRefName entries(first:50){nodes{position pullRequest{number title state isDraft headRefName mergeStateStatus mergeQueueEntry{id} autoMergeRequest{enabledAt}}}}} }";

/**
 * The exact document one identity call sends. Exported so the route test can
 * assert the literal alias form (and so a one-off read-only probe can send it
 * to live GitHub without going through the whole provider).
 *
 * `rateLimit` is selected explicitly here: the document has a trailing
 * fragment, which `withRateLimit`'s deliberately conservative appender leaves
 * alone (it also skips any document that already `includes("rateLimit")`, so
 * the two compose).
 */
export const prIdentitiesQuery = (refs: readonly PrRef[]): string => {
  const aliases = refs
    .map(
      (ref, index) =>
        `  p${index}: repository(owner:"${ref.owner}",name:"${ref.repo}"){ pullRequest(number:${ref.number}){ ...PrIdentityFields } }`,
    )
    .join("\n");
  return `query {\n${aliases}\n  rateLimit{cost remaining resetAt}\n}\n${PR_IDENTITY_FRAGMENT}`;
};

/**
 * Outcome of one alias in a detailed batched identity fetch.
 */
export type DetailedIdentityOutcome =
  | {
      kind: "ok";
      identity: PrIdentity<PrStackRead> & {
        headRefOid: string;
        selfReady?: boolean;
        stackLayers?: StackLayerMergeFacts[];
      };
    }
  | { kind: "not-found" }
  | { kind: "error" };

export interface DetailedIdentitiesResult {
  byKey: Record<string, DetailedIdentityOutcome>;
  errorMessage?: string;
  remaining?: number;
  resetAt?: string;
}

/**
 * How many aliases one identity document may carry — the route's own
 * `MAX_PR_KEYS`, so a capped request always fits in ONE call.
 *
 * GitHub documents no alias cap, so this was VERIFIED live (read-only, against
 * public PRs of `faux-org/demo`) at implementation time: a 50-alias document
 * and a 64-alias document both answered, each reporting `rateLimit.cost: 1` —
 * the point formula counts the objects a query resolves (2N `repository` +
 * `pullRequest` fields, divided by 100 and rounded), so any strip purr allows
 * is one point. No chunking is needed, and this constant is the guard that
 * makes raising the client's `MAX_RESTORED_TABS` past a MEASURED document
 * fail loudly instead of silently.
 *
 * Re-measured 2026-09-15 after the fragment grew `stackEntry`/`stack`:
 * a 25-alias document against `faux-org/demo`'s real Stack #131 (PRs #105-#120 and #122-#130 —
 * #121 is a numbering gap; the probe's `state` field read back `MERGED` for
 * all 25, 25 layers) reported `rateLimit.cost: 1`.
 *
 * The design's actual worst case is THIS constant's own cap: a 64-alias
 * document where every alias is a 25-layer stack. Re-measured 2026-09-15
 * against that shape — 64 aliases cycling through Stack #131's 25 real
 * members (repeats allowed; each still resolves and reports the full
 * `stack.entries`) — and it reported `rateLimit.cost: 1` too, still under
 * the design's "drop to first:25 past cost 5" threshold, so
 * `entries(first:50)` stays.
 */
export const MAX_IDENTITY_ALIASES = 64;

const isRateLimited = (error: { type?: string }): boolean =>
  (error.type ?? "").toUpperCase() === "RATE_LIMITED";

/**
 * For `pullRequestIdentitiesDetailed`: whole-call failure only when there is no
 * `data` or any error is `RATE_LIMITED`.
 */
const detailedIdentityBodyIsUsable = (
  envelope: GraphqlEnvelope<Record<string, unknown>>,
): boolean => {
  if (!envelope.data) return false;
  const errors = envelope.errors ?? [];
  if (errors.some(isRateLimited)) return false;
  return true;
};

interface WireIdentityNode {
  title?: string;
  isDraft?: boolean;
  state?: string;
  updatedAt?: string;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  reviewDecision?: string | null;
  mergeStateStatus?: string | null;
  mergeable?: string | null;
  mergeQueueEntry?: { id?: string } | null;
  autoMergeRequest?: { enabledAt?: string | null } | null;
  author?: WireActor | null;
  latestReviews?: {
    nodes?: ({
      state?: string;
    } | null)[];
  } | null;
  commits?: {
    nodes?: ({
      commit?: { statusCheckRollup?: { state?: string | null } | null } | null;
    } | null)[];
  } | null;
  stackEntry?: { position?: number } | null;
  stack?: WireStackNode | null;
}

interface WireIdentityAlias {
  pullRequest?: WireIdentityNode | null;
}

interface WireStackLayerNode {
  position?: number;
  pullRequest?: {
    number?: number;
    title?: string;
    state?: string;
    isDraft?: boolean;
    headRefName?: string;
    mergeStateStatus?: string | null;
    mergeQueueEntry?: { id?: string } | null;
    autoMergeRequest?: { enabledAt?: string | null } | null;
  } | null;
}

interface WireStackNode {
  number?: number;
  size?: number;
  baseRefName?: string;
  entries?: { nodes?: (WireStackLayerNode | null)[] } | null;
}

/**
 * A `PrStack` off one identity node's `stack`/`stackEntry` pair — `undefined`
 * when EITHER key is absent (an older GHES, the preview withdrawn, or a node
 * whose fragment simply didn't request one of the two: §9 needs this
 * distinguishable from "not in a stack"), `null` when either key is present
 * and null, an object otherwise. A layer with no `pullRequest` (the viewer
 * can't see it) is skipped, not fatal; layers sort ascending by position,
 * GitHub's own order untrusted.
 */
export const stackFromAlias = (node: unknown): PrStackRead | null | undefined => {
  const header = stackHeaderFromNode(node);
  if (header === null || header === undefined) return header;
  const { number, size, baseRefName, position } = header;
  // `stackHeaderFromNode` already proved `node.stack` is a record; re-read it
  // here purely for `entries`, which the shared header helper doesn't carry
  // (the search caller has no use for it — see `stackSummaryFromNode`).
  const stackNode = isRecord(node) && isRecord(node.stack) ? (node.stack as WireStackNode) : {};
  const nodes =
    isRecord(stackNode.entries) && Array.isArray(stackNode.entries.nodes)
      ? stackNode.entries.nodes
      : [];
  const layers: PrStackRead["layers"] = [];
  for (const raw of nodes) {
    if (!isRecord(raw)) continue;
    const pr = raw.pullRequest;
    if (!isRecord(pr)) continue;
    const layerState = oneOf(PR_STATES, typeof pr.state === "string" ? pr.state : undefined);
    if (
      typeof raw.position !== "number" ||
      typeof pr.number !== "number" ||
      typeof pr.title !== "string" ||
      layerState === null ||
      typeof pr.isDraft !== "boolean" ||
      typeof pr.headRefName !== "string"
    ) {
      continue;
    }
    layers.push({
      number: pr.number,
      position: raw.position,
      title: pr.title,
      state: layerState,
      isDraft: pr.isDraft,
      headRefName: pr.headRefName,
    });
  }
  layers.sort((a, b) => a.position - b.position);
  return { number, size, position, baseRefName, layers };
};

const stackMergeLayersFromNode = (node: unknown): StackLayerMergeFacts[] | undefined => {
  if (!isRecord(node) || !isRecord(node.stack)) return undefined;
  // oxlint-disable-next-line no-unsafe-type-assertion -- guarded by isRecord checks above
  const stackNode = node.stack as WireStackNode;
  if (!isRecord(stackNode.entries) || !Array.isArray(stackNode.entries.nodes)) {
    return undefined;
  }
  const layers: StackLayerMergeFacts[] = [];
  for (const raw of stackNode.entries.nodes) {
    if (!isRecord(raw)) continue;
    const pr = raw.pullRequest;
    if (!isRecord(pr)) continue;
    const layerState = oneOf(PR_STATES, typeof pr.state === "string" ? pr.state : undefined);
    if (
      typeof raw.position !== "number" ||
      typeof pr.number !== "number" ||
      layerState === null ||
      typeof pr.isDraft !== "boolean"
    ) {
      continue;
    }
    const mergeStateStatus =
      pr.mergeStateStatus === undefined ? undefined : asMergeStateStatus(pr.mergeStateStatus);
    layers.push({
      number: pr.number,
      position: raw.position,
      state: layerState,
      isDraft: pr.isDraft,
      mergeStateStatus,
      ...(pr.mergeQueueEntry !== null &&
        pr.mergeQueueEntry !== undefined && { inMergeQueue: true }),
      ...(pr.autoMergeRequest !== null &&
        pr.autoMergeRequest !== undefined && { autoMergeEnabled: true }),
    });
  }
  layers.sort((a, b) => a.position - b.position);
  return layers;
};

const REVIEW_DECISIONS = ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"] as const;
const CHECK_STATES = ["SUCCESS", "FAILURE", "PENDING", "ERROR", "EXPECTED"] as const;
const MERGEABLE_STATES = ["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const;

const identitySelfReadyFromNode = (
  node: WireIdentityNode,
  state: PrGithubState | null,
): boolean => {
  const hasChangesRequestedReview = (node.latestReviews?.nodes ?? []).some(
    (rev) => rev?.state === "CHANGES_REQUESTED",
  );
  const headRollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return isSinglePrReadyToMerge({
    state: state ?? "OPEN",
    isDraft: Boolean(node.isDraft),
    inMergeQueue: node.mergeQueueEntry !== null && node.mergeQueueEntry !== undefined,
    autoMergeEnabled: node.autoMergeRequest !== null && node.autoMergeRequest !== undefined,
    mergeStateStatus:
      node.mergeStateStatus === undefined ? undefined : asMergeStateStatus(node.mergeStateStatus),
    mergeable: oneOf(MERGEABLE_STATES, node.mergeable),
    reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision),
    hasChangesRequestedReview,
    checks: graphqlRollupToChecksOverall(headRollup),
  });
};

const enrichStatusWithStack = (status: PullRequestStatus, pr: RawPullRequest): void => {
  const stack = stackHeaderFromNode(pr);
  if (stack !== undefined) {
    status.stack = stack;
  }
  const stackLayers = stackMergeLayersFromNode(pr);
  if (stackLayers !== undefined) {
    status.stackLayers = stackLayers;
  }
};

interface WireReactionGroup {
  content: ReactionContent;
  viewerHasReacted: boolean;
  reactors: { totalCount: number };
}

const mapReactions = (groups: WireReactionGroup[]): ReactionGroup[] =>
  groups.map((group) => ({
    content: group.content,
    count: group.reactors.totalCount,
    viewerHasReacted: group.viewerHasReacted,
  }));

/**
 * Comment `url`s are rendered as permalinks and clipboard targets client-side
 * — only ever pass through a URL on the configured host's web origin
 * (`isOnOrigin`, the one comparison rule), so a misbehaving API response (or
 * a future field reuse) can't hand the client something it treats as
 * trustworthy but isn't.
 */
const sanitizeCommentUrl = (url: string | null, origin: string): string | null =>
  url !== null && isOnOrigin(url, origin) ? url : null;

interface WireActorOrTeam {
  login?: string;
  name?: string;
}

interface WireCommit {
  oid: string;
  abbreviatedOid: string;
  messageHeadline: string;
  committedDate: string;
  author: { user: WireActor | null; name: string | null } | null;
}

const reviewerName = (reviewer: WireActorOrTeam | null | undefined): string | undefined =>
  reviewer?.login ?? reviewer?.name ?? undefined;

/** One `PullRequestCommit` node's commit, mapped to the grouped-run entry shape. */
const mapCommitEntry = (commit: WireCommit): TimelineCommitEntry => ({
  oid: commit.oid,
  short: commit.abbreviatedOid,
  messageHeadline: commit.messageHeadline,
  author: commit.author?.user?.login ?? commit.author?.name ?? undefined,
  committedDate: commit.committedDate,
});

const clampPushDates = (events: TimelineEventPayload[]): TimelineEventPayload[] =>
  events.map((event, index) => {
    if (event.type !== "commits_pushed") return event;
    const previous = events[index - 1]?.at;
    const next = events[index + 1]?.at;
    let at = event.at;
    if (previous !== undefined && at < previous) at = previous;
    if (next !== undefined && at > next) at = next;
    return at === event.at ? event : { ...event, at };
  });

export interface DraftReviewThreadInput {
  path: string;
  line: number;
  side: Side;
  startLine?: number;
  startSide?: Side;
  body: string;
}

/**
 * A pending review at a pull request's address belongs to another pull request now there: the
 * one written on has moved or was replaced. Nothing is joined to it.
 */
export class PendingReviewElsewhereError extends Error {
  constructor(repo: string, number: number) {
    super(
      `${legacyKeyAsGivenOfSlug(repo, number)} is now another pull request, so nothing was added to its pending review.`,
    );
    this.name = "PendingReviewElsewhereError";
  }
}

const lineName = (input: { side: Side; line: number }): string =>
  `${input.side === "LEFT" ? "L" : "R"}${input.line}`;

const OUTSIDE_DIFF_RULE =
  "it only allows them on lines GitHub's own diff changes and up to 3 lines above or below. To comment on it, use github.com — or pick another line here.";

/** GitHub's refusal of a comment on `input`'s line, which its diff does not show. */
const lineOutsideDiff = (input: { side: Side; line: number }): LineOutsideDiffError =>
  new LineOutsideDiffError(
    input,
    `GitHub's public API doesn't support comments on ${lineName(input)}: ${OUTSIDE_DIFF_RULE}`,
  );

/**
 * GitHub's refusal of a batch of line comments, one of which is on a line its diff does not
 * show. GitHub does not say which: the error names every line of the batch and is anchored
 * at the first.
 */
export const lineOutsideDiffAmong = (
  lines: readonly [{ side: Side; line: number }, ...{ side: Side; line: number }[]],
): LineOutsideDiffError =>
  lines.length === 1
    ? lineOutsideDiff(lines[0])
    : new LineOutsideDiffError(
        lines[0],
        `GitHub's public API doesn't support comments on one of ${lines.map(lineName).join(", ")}: ${OUTSIDE_DIFF_RULE}`,
      );

export type AddReviewThreadInput =
  | { path: string; subjectType: "FILE"; body: string }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
    };

export type CreateSingleCommentInput =
  | { path: string; subjectType: "FILE"; body: string }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
    };

const restLineComment = (input: CreateSingleCommentInput & { subjectType: "LINE" }) => ({
  path: input.path,
  body: input.body,
  line: input.line,
  side: input.side,
  ...(input.startLine === undefined
    ? {}
    : { start_line: input.startLine, start_side: input.startSide ?? input.side }),
});

/**
 * One context of GitHub's `statusCheckRollup`, as `gh pr view` reports it: a `CheckRun` or a
 * `StatusContext`, told apart by `__typename`. GitHub's own shape: the adapter maps it to a
 * `CommitCheck`.
 */
export interface GhRollupItem {
  __typename?: string;
  name?: string;
  /** A check run's Actions workflow, flat, as `gh pr view` reports it (see `flattenRollupItem`). */
  workflowName?: string | null;
  /** The same, nested, as a raw GraphQL rollup context reports it before `flattenRollupItem`. */
  checkSuite?: { workflowRun?: { workflow?: { name?: string | null } | null } | null } | null;
  context?: string;
  state?: string;
  conclusion?: string;
  status?: string;
  [key: string]: unknown;
}

/** A PR's per-commit rollups, first page, in GitHub's shape. */
export interface GhCommitChecksFirstPage {
  checks: Map<string, GhRollupItem[] | null>;
  /** Present when either `commits` or any commit's `contexts` has another page. */
  cursor: CommitChecksCursor | null;
}

export const flattenRollupItem = (item: GhRollupItem): GhRollupItem => {
  if (item.checkSuite === undefined) return item;
  const { checkSuite, ...rest } = item;
  return { ...rest, workflowName: checkSuite?.workflowRun?.workflow?.name ?? null };
};

export const CHECK_ANNOTATIONS_SUITES_CAP = 20;
export const CHECK_ANNOTATIONS_RUNS_CAP = 50;
export const CHECK_ANNOTATIONS_PER_RUN_CAP = 100;

export interface CheckAnnotationPositionWire {
  line: number;
  column: number | null;
}

export interface CheckAnnotationLocationWire {
  start: CheckAnnotationPositionWire;
  end: CheckAnnotationPositionWire;
}

export interface CheckAnnotationWire {
  path: string;
  annotationLevel: string | null;
  title: string | null;
  message: string;
  rawDetails: string | null;
  location: CheckAnnotationLocationWire;
}

export interface CheckRunAnnotationsWire {
  databaseId: number | null;
  name: string;
  detailsUrl: string | null;
  conclusion?: string | null;
  completedAt?: string | null;
  title?: string | null;
  summary?: string | null;
  text?: string | null;
  annotations?: {
    totalCount: number;
    nodes: CheckAnnotationWire[];
  };
}

export interface CheckSuiteWire {
  id?: string;
  /** Null for a suite no Actions workflow produced (another GitHub App's). */
  workflowRun?: { workflow?: { name?: string | null } | null } | null;
  checkRuns?: {
    pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null;
    nodes: CheckRunAnnotationsWire[];
  };
}

export interface CommitAnnotationsPage {
  data?: {
    repository?: {
      object?: {
        checkSuites?: {
          pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null;
          nodes: CheckSuiteWire[];
        };
      } | null;
    } | null;
  };
}

export interface CheckSuiteRunsPage {
  data?: {
    node?: {
      checkRuns?: {
        pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null;
        nodes: CheckRunAnnotationsWire[];
      } | null;
    } | null;
  };
}

export interface CheckAnnotationsFirstPage {
  suites: CheckSuiteWire[];
  /** Present when either `checkSuites` or any suite's `checkRuns` has another page. */
  drain: (() => Promise<CheckSuiteWire[]>) | null;
}

const CHECK_RUN_ANNOTATION_FIELDS = `databaseId
                name
                detailsUrl
                conclusion
                completedAt
                title
                summary
                text
                annotations(first:100){
                  totalCount
                  nodes{
                    path
                    annotationLevel
                    title
                    message
                    rawDetails
                    location{
                      start{line column}
                      end{line column}
                    }
                  }
                }`;

/**
 * First page: 20 suites, 50 completed runs per suite, 100 annotations per run.
 * When `checkSuites` or any suite's `checkRuns` has `pageInfo.hasNextPage`,
 * remaining suite pages and per-suite run pages are drained in the background.
 * Runs exceeding the 100-annotation cap report `totalCount` so the client can
 * honestly display partial counts.
 */
export const CHECK_ANNOTATIONS_QUERY = `query($owner:String!,$name:String!,$commit:GitObjectID!,$endCursor:String){
  repository(owner:$owner,name:$name){
    object(oid:$commit){
      ... on Commit{
        checkSuites(first:20,after:$endCursor){
          pageInfo{hasNextPage endCursor}
          nodes{
            id
            workflowRun{ workflow{ name } }
            checkRuns(first:50,filterBy:{status:COMPLETED,checkType:ALL}){
              pageInfo{hasNextPage endCursor}
              nodes{
                ${CHECK_RUN_ANNOTATION_FIELDS}
              }
            }
          }
        }
      }
    }
  }
}`;

export const CHECK_SUITE_RUNS_QUERY = `query($suiteId:ID!,$endCursor:String!){
  node(id:$suiteId){
    ... on CheckSuite{
      checkRuns(first:50,after:$endCursor,filterBy:{status:COMPLETED,checkType:ALL}){
        pageInfo{hasNextPage endCursor}
        nodes{
          ${CHECK_RUN_ANNOTATION_FIELDS}
        }
      }
    }
  }
}`;

const cloneCheckSuite = (suite: CheckSuiteWire): CheckSuiteWire => ({
  ...suite,
  ...(suite.checkRuns
    ? {
        checkRuns: {
          ...suite.checkRuns,
          nodes: [...suite.checkRuns.nodes],
        },
      }
    : {}),
});

export interface UserAttachmentUpload {
  /** `owner/name`. */
  repo: string;
  /** Already sanitized by src/attachments.ts. */
  name: string;
  contentType: string;
  bytes: Buffer;
}

export interface MergeBoxWire {
  /**
   * Each unmerged stack layer's `behindBy` against its base. Set by the merge
   * service from a separate linearity read (rebase-stack design §2), never by
   * the box query itself.
   */
  stackBehind?: (number | null)[] | null;
  /**
   * The branch a merge of this PR actually lands on: the stack's trunk for a
   * stacked PR, else the PR's own base (async-merge spec §3.1). Set by
   * `mergeBoxFor`; `repository.mergeQueue` describes THIS branch's queue.
   */
  effectiveTarget?: string;
  repository: {
    id: string;
    viewerPermission: string | null;
    mergeCommitAllowed: boolean;
    squashMergeAllowed: boolean;
    rebaseMergeAllowed: boolean;
    viewerDefaultMergeMethod: MergeMethod | null;
    deleteBranchOnMerge: boolean;
    autoMergeAllowed: boolean;
    /**
     * The repo's default branch, so the box can refuse to offer deletion of it.
     * A PR whose HEAD is the default branch is unusual but real (a fork's
     * `main → upstream/main` sync PR, a release branch merged back), and deleting
     * it is destructive in a way no other head deletion is.
     */
    defaultBranchRef: { name: string } | null;
    mergeQueue: { id: string } | null;
    pullRequest: {
      id: string;
      number: number;
      state: string;
      isDraft: boolean;
      headRefOid: string;
      baseRefName: string;
      mergeStateStatus: MergeStateStatus | null;
      mergeable: MergeableState | null;
      headRef: { id: string; name: string } | null;
      headRepository: { id: string } | null;
      baseRepository: { id: string } | null;
      autoMergeRequest: {
        enabledAt: string | null;
        mergeMethod: MergeMethod | null;
        enabledBy: { login: string } | null;
      } | null;
      mergeQueueEntry: { id: string; position: number | null; state: string | null } | null;
      viewerCanUpdateBranch: boolean;
      viewerCanMergeAsAdmin: boolean;
      viewerCanEnableAutoMerge?: boolean;
      viewerCanDisableAutoMerge?: boolean;
      reviewDecision: string | null;
      baseRef: {
        branchProtectionRule: {
          requiredApprovingReviewCount: number | null;
          requiresStatusChecks: boolean;
        } | null;
      } | null;
      mergeHeadline: string | null;
      mergeBody: string | null;
      squashHeadline: string | null;
      squashBody: string | null;
      /** This PR's position in its stack, or `null` when it is not in one —
       * see `MergeStackInfo` (§5.4). */
      stackEntry: { position: number } | null;
      /** The stack header plus every layer's merge-relevant state, or `null`
       * when this PR is not in a stack. Paired with `stackEntry` the same way
       * the identity fragment's `stack`/`stackEntry` pair is (§2.1) — both
       * null together for "not stacked". */
      stack: {
        number: number;
        size: number;
        baseRefName: string;
        entries: {
          pageInfo?: { hasNextPage: boolean; endCursor: string | null } | null;
          nodes: (MergeBoxStackLayerWire | null)[] | null;
        } | null;
      } | null;
    } | null;
  } | null;
}

/** One node of `MergeBoxWire`'s `stack.entries.nodes` — a layer's merge-relevant
 * state, not its title/head ref (the merge box has no use for those). A layer
 * with `pullRequest: null` is invisible to the viewer and skipped, not fatal. */
export interface MergeBoxStackLayerWire {
  position: number;
  pullRequest: {
    /** Node id and head, so a merge set can be pinned and refreshed later (§3.1). */
    id?: string;
    headRefOid?: string;
    number: number;
    state: string;
    isCrossRepository?: boolean;
    isDraft: boolean;
    mergeStateStatus: MergeStateStatus | null;
    headRefName?: string;
    baseRefName?: string;
    headRef?: { id: string } | null;
    mergeQueueEntry?: { id: string } | null;
  } | null;
}

/** One alias's selection in the poller's queue batch (async-merge spec §3.10). */
const QUEUE_STATUS_FIELDS =
  "baseRefName stack{baseRefName} isInMergeQueue mergeQueueEntry{id position state enqueuedAt estimatedTimeToMerge} autoMergeRequest{enabledAt mergeMethod enabledBy{login}}";

/**
 * The poller's queue batch document: one alias per watched PR. Owner, name and
 * number are inlined as literals for the reason `prIdentitiesQuery` gives —
 * every ref has passed `makePrRef`'s validation, so none can escape a literal.
 */
export const mergeQueueStatusQuery = (refs: readonly PrRef[]): string => {
  const aliases = refs
    .map(
      (ref, index) =>
        `  q${index}: repository(owner:"${ref.owner}",name:"${ref.repo}"){ pullRequest(number:${ref.number}){ ${QUEUE_STATUS_FIELDS} } }`,
    )
    .join("\n");
  return `query {\n${aliases}\n}`;
};

interface WireQueueStatus {
  baseRefName: string;
  stack: { baseRefName: string } | null;
  isInMergeQueue: boolean;
  mergeQueueEntry: {
    id: string;
    position: number | null;
    state: string;
    enqueuedAt: string;
    estimatedTimeToMerge: number | null;
  } | null;
  autoMergeRequest: {
    enabledAt: string;
    mergeMethod: string | null;
    enabledBy: { login: string } | null;
  } | null;
}

/** The shape every GraphQL response shares: `errors[]` and (maybe) `data`. */
interface WireGraphqlBody {
  errors?: { message?: string; type?: string; path?: (string | number)[] }[];
}

interface WireQueueResponse extends WireGraphqlBody {
  data?: Record<string, { pullRequest: WireQueueStatus | null } | null> | null;
}

/** An answer when no rate limit hit and at least one alias resolved. */
const queueBodyIsUsable = (parsed: WireQueueResponse): boolean => {
  if (!parsed.data) return false;
  const errors = parsed.errors ?? [];
  if (errors.some((error) => (error.type ?? "").toUpperCase() === "RATE_LIMITED")) return false;
  return (
    errors.length === 0 ||
    Object.values(parsed.data).some((alias) => alias?.pullRequest !== null && alias !== null)
  );
};

/** What the poller keeps from one PR's queue answer. */
export type QueueStatus = QueueObservation;

const queueStatusOf = (pr: WireQueueStatus): QueueStatus => ({
  baseRefName: pr.baseRefName,
  stackBaseRefName: pr.stack?.baseRefName ?? null,
  queue:
    pr.isInMergeQueue && pr.mergeQueueEntry !== null
      ? {
          entryId: pr.mergeQueueEntry.id,
          position: pr.mergeQueueEntry.position,
          state: pr.mergeQueueEntry.state,
          enqueuedAt: pr.mergeQueueEntry.enqueuedAt,
          estimatedTimeToMerge: pr.mergeQueueEntry.estimatedTimeToMerge,
        }
      : null,
  autoMerge:
    pr.autoMergeRequest === null
      ? null
      : {
          enabledAt: pr.autoMergeRequest.enabledAt,
          method: asMergeMethodOrNull(pr.autoMergeRequest.mergeMethod),
          login: pr.autoMergeRequest.enabledBy?.login ?? null,
        },
});
/* ------------------------------------------------------------ async merge
 *
 * Every purr merge goes through GitHub's asynchronous merge API (async-merge
 * spec §3.5): `PUT /repos/{o}/{r}/pulls/{n}/merge-async` submits, `GET
 * .../merge-async/{uuid}` observes. `gh api --include` keeps the HTTP status,
 * which is what tells a new merge (202) from one that was already done (200)
 * or already running (409). Both endpoints answer the same envelope; a non-2xx
 * status still carries a body on stdout, recovered from gh's non-zero exit.
 */

export const ASYNC_MERGE_API_VERSION = "2026-03-10";

// oxlint-disable-next-line purr/no-adhoc-state -- constant: async merge status strings
export const ASYNC_MERGE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "merged",
  "enqueued",
  "failed",
]);

/** One merge-async answer, as purr reads it (async-merge spec §3.5, §3.8). */
export interface AsyncMergeResponse {
  httpStatus: number;
  /** The async envelope's status; `null` when the body is not an async envelope. */
  status: "pending" | "merged" | "enqueued" | "failed" | null;
  uuid?: string;
  message?: string;
  sha?: string;
  /** A 409's existing operation: GitHub's own options, which may differ from ours. */
  adopted?: {
    method: MergeMethod | null;
    action: string;
    bypass: boolean;
    expectedHeadSha?: string;
  };
  /** A plain REST error envelope's `message`. */
  errorMessage?: string;
  /** A plain REST error envelope's `errors[]` messages (or codes), in order. */
  errors?: string[];
}

export type MergeAsyncInput =
  | {
      action: "direct_merge";
      method: MergeMethod;
      sha: string;
      bypass: boolean;
      commitTitle?: string;
      commitMessage?: string;
    }
  | { action: "merge_queue"; sha: string };

const asMergeMethodOrNull = (value: unknown): MergeMethod | null => {
  const upper = typeof value === "string" ? value.toUpperCase() : "";
  return upper === "MERGE" || upper === "SQUASH" || upper === "REBASE" ? upper : null;
};

const toAsyncMergeResponse = (httpStatus: number, body: unknown): AsyncMergeResponse => {
  if (isRecord(body) && typeof body.status === "string" && ASYNC_MERGE_STATUSES.has(body.status)) {
    const details = isRecord(body.details) ? body.details : {};
    // oxlint-disable-next-line no-unsafe-type-assertion -- narrowed by the Set membership check above
    const status = body.status as NonNullable<AsyncMergeResponse["status"]>;
    return {
      httpStatus,
      status,
      ...(typeof details.uuid === "string" && { uuid: details.uuid }),
      ...(typeof details.message === "string" && { message: details.message }),
      ...(typeof details.sha === "string" && { sha: details.sha }),
      ...(httpStatus === 409 && {
        adopted: {
          method: asMergeMethodOrNull(details.merge_method),
          action: typeof details.merge_action === "string" ? details.merge_action : "default",
          bypass: details.bypass_rules === true,
          ...(typeof details.expected_head_sha === "string" && {
            expectedHeadSha: details.expected_head_sha,
          }),
        },
      }),
    };
  }
  const record = isRecord(body) ? body : {};
  const errors = Array.isArray(record.errors)
    ? record.errors
        .map((entry) =>
          isRecord(entry)
            ? typeof entry.message === "string"
              ? entry.message
              : typeof entry.code === "string"
                ? entry.code
                : null
            : typeof entry === "string"
              ? entry
              : null,
        )
        .filter((entry): entry is string => entry !== null)
    : [];
  return {
    httpStatus,
    status: null,
    ...(typeof record.message === "string" && { errorMessage: record.message }),
    ...(errors.length > 0 && { errors }),
  };
};

export interface CreateGitHubOptions {
  http: GitHubTransport;
  account: Account;
  connectivity: Connectivity;
  scope: DisposerScope;
}

export type GraphqlEnvelope<T> = { data: T | null; errors?: GitHubApiError["errors"] };

interface CompletePageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

function findFirstCompletePageInfo(obj: unknown): CompletePageInfo | null {
  if (!isRecord(obj) && !Array.isArray(obj)) return null;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findFirstCompletePageInfo(item);
      if (found) return found;
    }
    return null;
  }

  for (const [key, value] of Object.entries(obj)) {
    if (key === "pageInfo" && isRecord(value)) {
      if (
        typeof value.hasNextPage === "boolean" &&
        "endCursor" in value &&
        value.endCursor !== undefined
      ) {
        return {
          hasNextPage: value.hasNextPage,
          endCursor: typeof value.endCursor === "string" ? value.endCursor : null,
        };
      }
    }
    const found = findFirstCompletePageInfo(value);
    if (found) return found;
  }

  return null;
}

const withDeadline = async <T>(
  timeoutMs: number | undefined,
  fn: (signal?: AbortSignal) => Promise<T>,
): Promise<T> => {
  if (timeoutMs === undefined) {
    return fn();
  }
  const abort = new AbortController();
  const timer = setTimeout(() => {
    abort.abort(new GitHubTimeoutError(`GitHub request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fn(abort.signal);
  } catch (error) {
    if (abort.signal.aborted) {
      throw new GitHubTimeoutError(`GitHub request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

export type ConditionalResult<T> =
  | { kind: "modified"; headers: Headers; json: T; validator: string | null }
  | { kind: "not-modified"; headers: Headers };

/** The longest answer about another pull request, or a page of its files, that is read. */
const MAX_PULL_READ_BYTES = 10 * 1024 * 1024;
/** How long the git and ssh that read the remotes of purr's directory may take together. */
export const REMOTES_LIMIT_MS = 10_000;

export const createGitHub = (clientOptions: CreateGitHubOptions) => {
  const connectivity = clientOptions.connectivity;
  const account = clientOptions.account;
  const http = clientOptions.http;

  const repositoryIdsCache = createCache<string, number>(
    {
      name: "repositoryIds",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope: clientOptions.scope },
    (repo) => repo,
  );

  const repoCache = createCache<string, string>(
    {
      name: "cachedRepo",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { account, scope: clientOptions.scope },
    () => "",
  );
  const baseRepoCache = createCache<string, { owner: string; repo: string } | null>(
    {
      name: "baseRepoHere",
      invalidation: { on: "never", why: "the remotes of the directory purr was started in" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { scope: clientOptions.scope },
    () => "",
  );
  /** The repository the last read of the remotes that did not fail found. */
  let lastRemoteRepo: string | null = null;
  /** Ends the children that read the remotes, with the client. */
  const ending = new AbortController();
  clientOptions.scope.add(() => ending.abort(new DisposedError()));
  /**
   * The base repository of the directory purr runs in, as its remotes spell it, on this host.
   * Whoever asks shares one read, and what it found, until GitHub says it knows no such repository
   * (`forgetBaseRepo`); one that found none, or failed, is repeated.
   */
  const baseRepoHere = async (): Promise<{ owner: string; repo: string } | null> => {
    const { value } = await baseRepoCache.get("", async () => {
      const late = new AbortController();
      const timer = setTimeout(
        () => late.abort(new Error("reading this directory's git remotes took too long")),
        REMOTES_LIMIT_MS,
      );
      const signal = AbortSignal.any([ending.signal, late.signal]);
      try {
        const found = await resolveBaseRepo(
          {
            git: { tryRun: (args) => gitOrNullUntil(signal, args) },
            env: process.env,
            host: account.host().host,
            sshHostOf: sshHostOfUntil(signal),
          },
          process.cwd(),
        );
        lastRemoteRepo = found === null ? null : `${found.owner}/${found.repo}`;
        return { kind: found === null ? "failure" : "ok", value: found };
      } finally {
        clearTimeout(timer);
      }
    });
    return value;
  };
  /** Has the remotes read again when next asked for: `read` is a repository GitHub doesn't know. */
  const forgetBaseRepo = (read: { owner: string; repo: string }): void => {
    if (baseRepoCache.peek("")?.value === read) baseRepoCache.delete("");
  };
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight search deduplication
  const inflightSearches = new WeakMap<
    ProviderCapabilities,
    Map<string, Promise<PrSearchResult | PrSearchResult<SearchResultPr<PrRef>>>>
  >();
  const inflightSearchesOf = (capabilities: ProviderCapabilities) => {
    let inflight = inflightSearches.get(capabilities);
    if (!inflight) {
      inflight = new Map();
      inflightSearches.set(capabilities, inflight);
    }
    return inflight;
  };

  const trackedHttp = async (lease: Lease, req: GitHubRequest): Promise<GitHubResponse> => {
    let res: GitHubResponse;
    try {
      res = await http(lease, req);
      if (res.status === 401) {
        const canRetry = await account.reportUnauthorized(lease, res.authFingerprint);
        if (canRetry && lease.source === "app") {
          const freshLease = await account.lease();
          if (
            freshLease.source === lease.source &&
            freshLease.generation === lease.generation &&
            lease.principal !== null &&
            freshLease.principal?.host === lease.principal?.host &&
            freshLease.principal?.userId === lease.principal?.userId
          ) {
            res = await http(freshLease, req);
            if (res.status === 401) {
              await account.reportUnauthorized(freshLease, res.authFingerprint, {
                allowRefresh: false,
              });
            }
          }
        }
      }
      connectivity.reportGitHubSuccess();
    } catch (error) {
      if (error instanceof GitHubNetworkError) {
        connectivity.reportGitHubFailure(error);
      }
      throw error;
    }
    return res;
  };

  const settle = async (
    res: GitHubResponse,
    lease: Lease,
    bucket: GitHubBucket,
  ): Promise<{
    apiError: GitHubApiError;
    rateClass: RateLimitClass | null;
    /** The budget's deadline once it has recorded this answer (null while spendable). */
    refusedUntil: string | null;
  }> => {
    const resource = res.headers.get("x-ratelimit-resource") || bucket;
    budget.recordHeaders(resource, res.headers, lease.generation, res.status);
    const apiError = apiErrorFrom(res);
    const rateClass = await budget.noteApiFailure(apiError, lease.generation, bucket);
    return { apiError, rateClass, refusedUntil: budget.snapshot(resource).exhaustedUntil };
  };

  /**
   * Whether a GraphQL error may have come after the mutation ran: GitHub's internal errors and
   * timeouts ("Something went wrong while executing your query…"), and any error resolving a
   * field of the mutation's result (its `path` goes past the mutation's own field, as
   * `addComment.commentEdge.node.id` does): the mutation ran before its result was read, and a
   * null result says nothing more. Its other errors are the resolver's own refusals, often with
   * no `type` (verified live), and nothing was applied.
   */
  const mayHaveRun = (err: {
    type?: string;
    message: string;
    path?: (string | number)[];
  }): boolean =>
    (err.path?.length ?? 0) > 1 ||
    err.type === "INTERNAL" ||
    err.type === "SERVICE_UNAVAILABLE" ||
    err.type === "TIMEOUT" ||
    err.type === "SOMETHING_WENT_WRONG" ||
    /something went wrong|internal error|timed?\s*out|service unavailable/i.test(err.message);

  /** Whether a mutation's 200 answer says it was not applied: errors only, each a refusal. */
  const mutationRefused = (data: unknown, errors: GitHubApiError["errors"]): boolean =>
    !hasMutationPayload(data) && errors.length > 0 && errors.every((e) => !mayHaveRun(e));

  const hasMutationPayload = (data: unknown): boolean =>
    isRecord(data) &&
    Object.entries(data).some(
      ([key, value]) => key !== "rateLimit" && value !== null && value !== undefined,
    );

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- generic REST response json
  const rest = async <T>(
    lease: Lease,
    request: GitHubRequest,
    o?: { answers?: "ok" | "all"; bucket?: GitHubBucket; conditional?: true },
  ): Promise<{ status: number; headers: Headers; json: T }> => {
    const isWrite = request.write ?? request.method !== "GET";
    const onPhase = isWrite ? (request.onPhase ?? currentMutationAttempt()?.set) : undefined;
    const req: GitHubRequest = {
      method: request.method,
      endpoint: request.endpoint ?? "rest",
      path: request.path,
      write: isWrite,
      viewerOnly: request.viewerOnly,
      query: request.query,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      timeoutMs: request.timeoutMs,
      maxBytes: request.maxBytes,
      ...(onPhase ? { onPhase } : {}),
    };

    const res = await trackedHttp(lease, req);
    const { apiError, rateClass, refusedUntil } = await settle(res, lease, o?.bucket ?? "core");
    if (res.status >= 300 && res.status < 500) {
      onPhase?.("refused");
    }
    if (rateClass && o?.answers !== "all") {
      throw toRateLimitedError(apiError, rateClass, refusedUntil);
    }

    let json: T;
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed REST json response
      json = JSON.parse(res.body) as T;
    } catch {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- non-json body fallback
      json = res.body as unknown as T;
    }

    // A conditional read's 304 means "unchanged", not "moved"; settle() above has recorded its headers.
    if (o?.conditional && res.status === 304) {
      return { status: res.status, headers: res.headers, json };
    }

    if (res.status >= 300 && res.status < 400) {
      throw new RepositoryMovedError("repository moved", { cause: apiError });
    }

    if (res.status < 200 || res.status >= 300) {
      if (o?.answers === "all") {
        return { status: res.status, headers: res.headers, json };
      }
      throw apiError;
    }

    onPhase?.("accepted");
    return { status: res.status, headers: res.headers, json };
  };

  /** A GET carrying `validator` as If-None-Match: a 304 is `not-modified`, a 200 brings the new etag. */
  const restConditional = async <T>(
    lease: Lease,
    request: GitHubRequest,
    validator: string | null,
    o?: { bucket?: GitHubBucket },
  ): Promise<ConditionalResult<T>> => {
    const res = await rest<T>(
      lease,
      {
        ...request,
        headers:
          validator === null ? request.headers : { ...request.headers, "If-None-Match": validator },
      },
      { bucket: o?.bucket, conditional: true },
    );
    if (res.status === 304) return { kind: "not-modified", headers: res.headers };
    return {
      kind: "modified",
      headers: res.headers,
      json: res.json,
      validator: res.headers.get("etag"),
    };
  };

  const budget = createGitHubBudget({
    lookupResetAt: async (bucket: GitHubBucket): Promise<string | null> => {
      try {
        const lease = await account.lease();
        const res = await trackedHttp(lease, {
          method: "GET",
          endpoint: "rest",
          path: "/rate_limit",
          write: false,
        });
        if (res.status < 200 || res.status >= 300) return null;
        let parsed: { resources?: Record<string, { reset?: number }> } | undefined;
        try {
          parsed = JSON.parse(res.body);
        } catch {
          return null;
        }
        const reset = parsed?.resources?.[bucket]?.reset;
        return typeof reset === "number" ? new Date(reset * 1000).toISOString() : null;
      } catch {
        return null;
      }
    },
  });

  account.onChange(({ generation }) => budget.resetForGeneration(generation));

  const graphql = async <T>(
    lease: Lease,
    query: string,
    variables?: Record<string, unknown>,
    o?: {
      usable?: (e: GraphqlEnvelope<T>) => boolean;
      emptyMessage?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      viewerOnly?: boolean;
      write?: boolean;
      onPhase?: (phase: MutationPhase) => void;
    },
  ): Promise<{ data: T; errors?: GitHubApiError["errors"] }> => {
    const isWrite = o?.write ?? false;
    const onPhase = isWrite ? (o?.onPhase ?? currentMutationAttempt()?.set) : undefined;
    const queryWithLimit = withRateLimit(query);
    const res = await trackedHttp(lease, {
      method: "POST",
      endpoint: "graphql",
      path: "",
      write: isWrite,
      viewerOnly: o?.viewerOnly,
      signal: o?.signal,
      timeoutMs: o?.timeoutMs,
      ...(onPhase ? { onPhase } : {}),
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(
        variables ? { query: queryWithLimit, variables } : { query: queryWithLimit },
      ),
    });

    const { apiError, rateClass, refusedUntil } = await settle(res, lease, "graphql");
    if (res.status >= 300 && res.status < 500) {
      onPhase?.("refused");
    }

    if (res.status < 200 || res.status >= 300) {
      if (rateClass) {
        throw toRateLimitedError(apiError, rateClass, refusedUntil);
      }
      throw apiError;
    }

    let parsed: {
      data?: T | null;
      errors?: unknown;
      rateLimit?: { remaining?: number; resetAt?: string };
    };
    try {
      parsed = JSON.parse(res.body);
    } catch {
      if (rateClass) {
        throw toRateLimitedError(apiError, rateClass, refusedUntil);
      }
      throw apiError;
    }

    if (rateClass) {
      if (isWrite && mutationRefused(parsed.data, apiError.errors)) onPhase?.("refused");
      throw toRateLimitedError(apiError, rateClass, refusedUntil);
    }

    // In-band rateLimit
    const bodyData = isRecord(parsed.data) ? parsed.data : null;
    const rawRate = isRecord(bodyData?.rateLimit)
      ? (bodyData.rateLimit as { remaining?: unknown; resetAt?: unknown })
      : isRecord(parsed.rateLimit)
        ? (parsed.rateLimit as { remaining?: unknown; resetAt?: unknown })
        : null;
    if (typeof rawRate?.remaining === "number" && typeof rawRate.resetAt === "string") {
      budget.record(
        "graphql",
        { remaining: rawRate.remaining, resetAt: rawRate.resetAt },
        lease.generation,
      );
    }

    const envelope: GraphqlEnvelope<T> = {
      data: parsed.data ?? null,
      ...(apiError.errors.length > 0 ? { errors: apiError.errors } : {}),
    };

    if (apiError.errors.length > 0) {
      // A mutation's 200 with errors is never its acceptance; it is refused only when GitHub
      // says it was not applied, and otherwise stays maybe sent.
      if (isWrite) {
        if (mutationRefused(parsed.data, apiError.errors)) onPhase?.("refused");
        throw apiError;
      }
      if (o?.usable && o.usable(envelope)) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- caller-approved partial recovery
        const data = envelope.data as unknown as T;
        return {
          data,
          ...(envelope.errors ? { errors: envelope.errors } : {}),
        };
      }
      throw apiError;
    }

    if (o?.usable && !o.usable(envelope)) {
      throw new Error(o?.emptyMessage ?? "GraphQL returned no usable data", { cause: apiError });
    }

    // Under a mutation attempt (a review write, an outbox replay) acceptance is the mutation's
    // own payload: a 200 without one is not GitHub's acceptance.
    if (onPhase !== undefined && !hasMutationPayload(parsed.data)) {
      throw new Error(o?.emptyMessage ?? "GraphQL mutation returned no payload", {
        cause: apiError,
      });
    }

    onPhase?.("accepted");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- successful graphql data
    const data = envelope.data as unknown as T;
    return { data };
  };

  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- generic paged response
  const graphqlPages = async <T>(
    lease: Lease,
    query: string,
    variables?: Record<string, unknown>,
    o?: { signal?: AbortSignal },
  ): Promise<{ data: T; errors?: GitHubApiError["errors"] }[]> => {
    const results: { data: T; errors?: GitHubApiError["errors"] }[] = [];
    let currentVars: Record<string, unknown> = { ...variables };

    while (true) {
      const page = await graphql<T>(lease, query, currentVars, { signal: o?.signal });
      results.push(page);

      const pageInfo = findFirstCompletePageInfo(page.data);
      if (!pageInfo || !pageInfo.hasNextPage || !pageInfo.endCursor) {
        break;
      }

      currentVars = {
        ...currentVars,
        endCursor: pageInfo.endCursor,
      };
    }

    return results;
  };

  const resolvePrLocation = async (
    lease: Lease,
    pullRequestId: string,
  ): Promise<{ repo: string; number: number }> => {
    let res: {
      data: {
        node: {
          number?: number;
          repository?: {
            nameWithOwner?: string;
          };
        } | null;
      } | null;
    };
    try {
      res = await graphql(lease, RESOLVE_PR_LOCATION_QUERY, { id: pullRequestId });
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        (error.status === 404 || error.errors.some((e) => e.type === "NOT_FOUND"))
      ) {
        throw new RepositoryMovedError("repository moved", { cause: error });
      }
      throw error;
    }
    const node = res.data?.node;
    if (!node || typeof node.number !== "number" || !node.repository?.nameWithOwner) {
      throw new RepositoryMovedError("repository moved");
    }
    return { repo: node.repository.nameWithOwner, number: node.number };
  };

  const getViewer = async (lease: Lease, opts?: { timeoutMs?: number }): Promise<Viewer> => {
    const res = await graphql<{
      viewer?: { id?: string; login?: string };
      rateLimit?: { remaining?: number; resetAt?: string };
    }>(lease, "query { viewer { id login } }", undefined, {
      viewerOnly: true,
      write: false,
      timeoutMs: opts?.timeoutMs ?? 10_000,
    });
    const viewer = res.data?.viewer;
    if (!viewer || typeof viewer.login !== "string") {
      throw new Error("Invalid viewer response from GitHub");
    }
    return { id: viewer.id ?? viewer.login, login: viewer.login };
  };

  const createView = (getLease: () => Promise<Lease>) => {
    const currentRepo = async (): Promise<string> => {
      const lease = await getLease();
      if (!account.isCurrent(lease)) {
        throw new AccountChangedError();
      }
      const ans = await repoCache.get("", async () => {
        const curLease = await getLease();
        if (!account.isCurrent(curLease)) {
          throw new AccountChangedError();
        }
        const resolved = await baseRepoHere();
        if (!resolved) {
          throw new Error("unable to determine current repository");
        }
        try {
          const res = await graphql<{ repository?: { nameWithOwner?: string } | null }>(
            curLease,
            CANONICAL_REPO_QUERY,
            { owner: resolved.owner, name: resolved.repo },
          );
          if (!account.isCurrent(curLease)) {
            throw new AccountChangedError();
          }
          const nameWithOwner = res.data?.repository?.nameWithOwner;
          if (!nameWithOwner) {
            throw new SubjectNotFoundError(
              `Repository ${resolved.owner}/${resolved.repo} not found`,
            );
          }
          return { kind: "ok", value: nameWithOwner };
        } catch (error) {
          // The clone's remotes may be corrected meanwhile.
          if (isNotFoundOrInaccessible(error)) forgetBaseRepo(resolved);
          throw error;
        }
      });
      return ans.value;
    };

    /**
     * Like `currentRepo`, but null outside a repo (or when gh cannot resolve one).
     * This is gh's own base-repo resolution, which prefers `upstream` over
     * `origin` — in a fork clone, bare PR numbers must scope to the base repo.
     */
    const currentRepoOrNull = async (): Promise<string | null> => {
      return currentRepo().catch(() => null);
    };

    /** Reads the clone's remotes, for `remoteRepo`: rejects when they can't be read. */
    const readRemoteRepo = async (): Promise<string | null> => {
      await baseRepoHere();
      return lastRemoteRepo;
    };

    /**
     * `currentRepoOrNull` from the clone's remotes alone, as they were last read, asking nothing:
     * a repository renamed since has its former name here, and one GitHub doesn't know is named
     * all the same. Null until they are read, and when they name none.
     */
    const remoteRepo = (): string | null => lastRemoteRepo;

    /** What `currentRepo` answered, or null when it hasn't: it is not asked. */
    const knownRepo = (): string | null => {
      const answer = repoCache.peek("");
      return answer?.kind === "ok" ? answer.value : null;
    };

    /**
     * The authenticated viewer's login, for `BootPayload.viewer` and the
     * dashboard's `courtOf` heuristic. Null on ANY failure (unauthenticated,
     * offline, a budget refusal, an unexpected shape) rather than throwing — a
     * request path that needs `viewer` degrades to the "auth broken" empty
     * state (§3.7 of the design doc) instead of 500ing.
     *
     * Budget-gated and metered like every other purr GraphQL call, found
     * missing on review (F1): a refusal returns null WITHOUT spawning, and a
     * successful lookup selects the in-band `rateLimit` and reports it, so this
     * call is no longer invisible to the meter every other search call feeds.
     * The caller (engine.ts) is what memoizes a SUCCESSFUL login for the
     * process's lifetime and backs off after a null one — this function alone
     * would still re-spawn on every call, same as `searchPrs` would without its
     * own caller-side cache.
     */
    const getViewerLogin = async (): Promise<string | null> => {
      // Gated like every other discretionary call: when the bucket is exhausted or
      // below its reserve, purr would rather not know who the viewer is than spend
      // the last points learning it. Null is already this function's "don't know"
      // answer, and every caller handles it.
      const reservation = budget.reserveFor("graphql", 1);
      if (!reservation.ok) return null;
      try {
        const lease = await getLease();
        const viewer = await getViewer(lease);
        // `getViewer` stands the login in for an unanswered id, which then matches no user.
        account.observeLogin(lease, { login: viewer.login, id: viewer.id });
        return viewer.login;
      } catch {
        return null;
      }
    };

    /**
     * Who is involved in `repo#number`, as this identity sees it (spec §8.1): one small
     * read, gated by this identity's budget and bounded by `ROUTING_READ_TIMEOUT_MS`.
     * Classified, never thrown: a null `pullRequest` in a repository that answered is
     * `no-such-pr` (with that repository's permission and visibility), so the router tries
     * no other identity for a typo; a repository this identity cannot see (`NOT_FOUND` on it,
     * a repository-level `FORBIDDEN` such as OAuth App restrictions or an IP allow list, or
     * any SAML `FORBIDDEN` / 403 SAML challenge — which also sets `needsAuthorising: true`) is
     * `not-visible`; a refused budget or a signed-out account (the lease refuses) sends nothing
     * and is `skipped`, as is GitHub's own rate limit; anything else is `failed`. `signal`: the
     * caller gave up (its deadline passed); once aborted, a lease that clears late sends
     * nothing (`failed`).
     */
    const routingRead = async (
      repo: string,
      number: number,
      options: { signal?: AbortSignal } = {},
    ): Promise<RoutingRead> => {
      if (!budget.reserveFor("graphql", 1).ok) return { kind: "skipped" };
      try {
        const { owner, name } = splitRepo(repo);
        const lease = await getLease();
        if (options.signal?.aborted) return { kind: "failed", error: options.signal.reason };
        const { data } = await graphql<{ repository?: WireRoutingRepository | null }>(
          lease,
          PR_ROUTING_QUERY,
          { owner, repo: name, number },
          {
            // A repository that answered, with its PR or with nothing but "no such PR".
            usable: (envelope) => {
              const repository = envelope.data?.repository;
              if (!isRecord(repository)) return false;
              return (
                isRecord(repository.pullRequest) || (envelope.errors ?? []).every(isPrNotFound)
              );
            },
            timeoutMs: ROUTING_READ_TIMEOUT_MS,
            signal: options.signal,
          },
        );
        const repository = data.repository;
        const permission = repoPermissionOf(repository?.viewerPermission);
        const visibility = repoVisibilityOf(repository?.visibility);
        const pr = repository?.pullRequest;
        if (!pr) return { kind: "no-such-pr", permission, visibility };
        return { kind: "found", facts: routingFactsOf(pr), permission, visibility };
      } catch (error) {
        // GitHub's own rate limit is this account's alone, like a budget refusal: another
        // identity may still read.
        if (error instanceof SignedOutError || error instanceof RateLimitedError) {
          return { kind: "skipped" };
        }
        if (error instanceof GitHubApiError) {
          if (isSamlForbidden(error) || ssoUrl(error, account.host().host)) {
            const samlOrg = ssoOrgFromError(error, account.host().host);
            return {
              kind: "not-visible",
              needsAuthorising: true,
              ...(samlOrg !== null ? { samlOrg } : {}),
            };
          }
          if (error.errors.some(isRepoForbidden)) {
            return { kind: "not-visible" };
          }
          if (error.errors.some(isPrNotFound)) {
            return {
              kind: "no-such-pr",
              permission: permissionInBody(error.body),
              visibility: visibilityInBody(error.body),
            };
          }
          if (isNotFoundOrInaccessible(error)) return { kind: "not-visible" };
        }
        return { kind: "failed", error };
      }
    };

    /**
     * This identity's permission on `repo`, for routing's write-access tie-break. Gated and
     * bounded like `routingRead`; `unknown` whenever it cannot tell (refused, signed out,
     * failed, not visible, or aborted, as `routingRead`). Never throws.
     */
    const repoPermission = async (
      repo: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<RepoPermission> => {
      if (!budget.reserveFor("graphql", 1).ok) return "unknown";
      try {
        const { owner, name } = splitRepo(repo);
        const lease = await getLease();
        if (options.signal?.aborted) return "unknown";
        const { data } = await graphql<{ repository?: { viewerPermission?: unknown } | null }>(
          lease,
          REPO_PERMISSION_QUERY,
          { owner, repo: name },
          { timeoutMs: ROUTING_READ_TIMEOUT_MS, signal: options.signal },
        );
        return repoPermissionOf(data?.repository?.viewerPermission);
      } catch {
        return "unknown";
      }
    };

    /**
     * Bounded REST reach discovery for this identity (spec §7, §11): pages `/user/orgs`,
     * `/user/teams`, and `/user/repos?sort=pushed` (`per_page=100`, up to `MAX_REACH_PAGES` each),
     * checking `budget.reserveFor("core", 1)` and taking a fresh lease per call (the account may
     * refresh or sign out between pages); a list is complete only when it ended on a short page
     * with no `Link: rel="next"` (presence only, never followed) and no `X-GitHub-SSO:
     * partial-results`; inspects `X-GitHub-SSO` across every page,
     * validating `/^\d{1,20}$/` before `GET /organizations/:id` (capped at `MAX_SSO_ORG_LOOKUPS`);
     * degrades 403/404 on `/user/teams` to empty incomplete teams; and catches all `rest()` errors
     * (including 3xx `RepositoryMovedError`). A refusal (rate limit, sign-out) during the org-name
     * lookups keeps the finished lists and leaves the remaining orgs `{ id, login: null }`. Never
     * throws; `signal` (the caller's deadline) stops it between and during requests.
     */
    const reachRead = async (
      options: {
        knownOrgNames?: ReadonlyMap<string, string>;
        signal?: AbortSignal;
      } = {},
    ): Promise<ReachDiscoveryRead> => {
      const REACH_PER_PAGE = 100;
      const VALID_ORG_ID = /^\d{1,20}$/;

      const orgs: string[] = [];
      const seenOrgs = new Set<string>();
      const repos: string[] = [];
      const seenRepos = new Set<string>();
      const privateRepos: string[] = [];
      const seenPrivateRepos = new Set<string>();
      const teams: string[] = [];
      const seenTeams = new Set<string>();
      const withheldOrgIds = new Set<string>();

      const collectSso = (headers: Headers): boolean => {
        const sso = parseSsoHeader(headers.get("x-github-sso"));
        if (sso.kind === "partial-results") {
          for (const orgId of sso.orgIds) {
            withheldOrgIds.add(orgId);
          }
          return true;
        }
        return false;
      };

      const pageEndpoint = async (
        path: string,
        extraQuery: Record<string, string | number>,
        onItem: (item: Record<string, unknown>) => void,
        onDegradeForbiddenOrNotFound?: () => void,
      ): Promise<
        { kind: "ok"; complete: boolean } | { kind: "skipped" } | { kind: "failed"; error: unknown }
      > => {
        let exhausted = false;
        let sawPartialSso = false;
        for (let page = 1; page <= MAX_REACH_PAGES; page++) {
          if (options.signal?.aborted) {
            return {
              kind: "failed",
              error: options.signal.reason ?? new GitHubAbortError(),
            };
          }
          if (!budget.reserveFor("core", 1).ok) {
            return { kind: "skipped" };
          }
          try {
            const lease = await getLease();
            if (options.signal?.aborted) {
              return {
                kind: "failed",
                error: options.signal.reason ?? new GitHubAbortError(),
              };
            }
            const res = await rest<unknown>(lease, {
              method: "GET",
              endpoint: "rest",
              path,
              query: { per_page: REACH_PER_PAGE, ...extraQuery, page },
              write: false,
              signal: options.signal,
            });
            if (collectSso(res.headers)) {
              sawPartialSso = true;
            }
            if (!Array.isArray(res.json)) {
              return { kind: "failed", error: new Error(`Unexpected response from ${path}`) };
            }
            for (const rawItem of res.json) {
              if (isRecord(rawItem)) {
                onItem(rawItem);
              }
            }
            if (res.json.length < REACH_PER_PAGE) {
              // A short page ends the list unless GitHub still links a next page (presence
              // only: the link is never followed, so the list is kept as incomplete).
              exhausted = !hasNextPageLink(res.headers.get("link"));
              break;
            }
          } catch (error) {
            if (error instanceof SignedOutError || error instanceof RateLimitedError) {
              return { kind: "skipped" };
            }
            if (
              onDegradeForbiddenOrNotFound !== undefined &&
              error instanceof GitHubApiError &&
              (error.status === 403 || error.status === 404)
            ) {
              collectSso(error.headers);
              onDegradeForbiddenOrNotFound();
              return { kind: "ok", complete: false };
            }
            return { kind: "failed", error };
          }
        }
        return { kind: "ok", complete: exhausted && !sawPartialSso };
      };

      const orgsOutcome = await pageEndpoint("/user/orgs", {}, (item) => {
        if (typeof item.login === "string" && item.login !== "") {
          const lower = item.login.toLowerCase();
          if (!seenOrgs.has(lower)) {
            seenOrgs.add(lower);
            orgs.push(lower);
          }
        }
      });
      if (orgsOutcome.kind !== "ok") return orgsOutcome;

      const teamsOutcome = await pageEndpoint(
        "/user/teams",
        {},
        (item) => {
          const org = isRecord(item.organization) ? item.organization.login : undefined;
          const slug = item.slug;
          if (typeof org === "string" && org !== "" && typeof slug === "string" && slug !== "") {
            const fullTeam = `${org}/${slug}`.toLowerCase();
            if (!seenTeams.has(fullTeam)) {
              seenTeams.add(fullTeam);
              teams.push(fullTeam);
            }
          }
        },
        () => {
          teams.length = 0;
          seenTeams.clear();
        },
      );
      if (teamsOutcome.kind !== "ok") return teamsOutcome;

      const reposOutcome = await pageEndpoint("/user/repos", { sort: "full_name" }, (item) => {
        let fullName: string | null = null;
        if (typeof item.full_name === "string" && item.full_name.includes("/")) {
          fullName = item.full_name.toLowerCase();
        } else if (
          isRecord(item.owner) &&
          typeof item.owner.login === "string" &&
          item.owner.login !== "" &&
          typeof item.name === "string" &&
          item.name !== ""
        ) {
          fullName = `${item.owner.login}/${item.name}`.toLowerCase();
        }
        if (fullName === null) return;
        if (!seenRepos.has(fullName)) {
          seenRepos.add(fullName);
          repos.push(fullName);
        }
        const isStrictlyPrivate =
          typeof item.visibility === "string"
            ? item.visibility.toLowerCase() === "private"
            : item.visibility === undefined && item.private === true;
        if (isStrictlyPrivate && !seenPrivateRepos.has(fullName)) {
          seenPrivateRepos.add(fullName);
          privateRepos.push(fullName);
        }
      });
      if (reposOutcome.kind !== "ok") return reposOutcome;

      const needsAuthorising: WithheldSsoOrg[] = [];
      let ssoLookups = 0;
      // Set by the first refusal: a secondary limit can leave the budget granting `core`.
      let lookupsRefused = false;
      for (const id of withheldOrgIds) {
        if (!VALID_ORG_ID.test(id)) continue;
        const known = options.knownOrgNames?.get(id);
        if (isValidGitHubOrgLogin(known)) {
          needsAuthorising.push({ id, login: known.toLowerCase() });
          continue;
        }
        if (lookupsRefused || ssoLookups >= MAX_SSO_ORG_LOOKUPS) {
          needsAuthorising.push({ id, login: null });
          continue;
        }
        if (options.signal?.aborted) {
          return {
            kind: "failed",
            error: options.signal.reason ?? new GitHubAbortError(),
          };
        }
        if (!budget.reserveFor("core", 1).ok) {
          needsAuthorising.push({ id, login: null });
          continue;
        }
        ssoLookups++;
        try {
          const lease = await getLease();
          if (options.signal?.aborted) {
            return {
              kind: "failed",
              error: options.signal.reason ?? new GitHubAbortError(),
            };
          }
          const orgRes = await rest<unknown>(lease, {
            method: "GET",
            endpoint: "rest",
            path: `/organizations/${id}`,
            write: false,
            signal: options.signal,
          });
          const login =
            isRecord(orgRes.json) && isValidGitHubOrgLogin(orgRes.json.login)
              ? orgRes.json.login.toLowerCase()
              : null;
          needsAuthorising.push({ id, login });
        } catch (error) {
          if (error instanceof SignedOutError || error instanceof RateLimitedError) {
            // The three lists are finished: a late refusal only leaves this org and the rest
            // unnamed, and no further lookup is sent.
            lookupsRefused = true;
            needsAuthorising.push({ id, login: null });
            continue;
          }
          if (options.signal?.aborted || error instanceof GitHubAbortError) {
            return { kind: "failed", error };
          }
          needsAuthorising.push({ id, login: null });
        }
      }

      return {
        kind: "ok",
        orgs,
        repos,
        privateRepos,
        teams,
        complete: {
          orgs: orgsOutcome.complete,
          repos: reposOutcome.complete,
          teams: teamsOutcome.complete,
        },
        needsAuthorising,
      };
    };

    /**
     * Past PR involvement of `login` in `repo` (spec §8.1 step 5, §11): one REST search count
     * (`GET /search/issues?q=is:pr repo:owner/name involves:login&per_page=1`), gated by `"search"`
     * (`RESERVE.search = 5`), settled against `"search"`, and bounded by `REPO_INVOLVEMENT_TIMEOUT_MS`
     * (`2_000` ms). HTTP 422 maps to `"unsearchable"`; never throws.
     */
    const repoInvolvement = async (
      repo: string,
      login: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<RepoInvolvementRead> => {
      if (options.signal?.aborted) return "failed";
      if (!budget.reserveFor("search", 1).ok) return "skipped";
      try {
        const { owner, name } = splitRepo(repo);
        if (/\s/.test(owner) || /\s/.test(name) || !login || /\s/.test(login)) {
          return "failed";
        }
        const lease = await getLease();
        if (options.signal?.aborted) return "failed";
        const { json } = await rest<unknown>(
          lease,
          {
            method: "GET",
            endpoint: "rest",
            path: "/search/issues",
            query: {
              q: `is:pr repo:${owner}/${name} involves:${login}`,
              per_page: 1,
            },
            write: false,
            signal: options.signal,
            timeoutMs: REPO_INVOLVEMENT_TIMEOUT_MS,
          },
          { bucket: "search" },
        );
        if (!isRecord(json) || typeof json.total_count !== "number") {
          return "failed";
        }
        return json.total_count > 0 ? "involved" : "none";
      } catch (error) {
        if (error instanceof SignedOutError || error instanceof RateLimitedError) {
          return "skipped";
        }
        if (error instanceof GitHubApiError && error.status === 422) {
          return "unsearchable";
        }
        return "failed";
      }
    };

    /** The status-poll's own narrower field list — the checks/reviewer/lifecycle
     * fields piggyback here (see `PullRequestStatus`) without pulling the PR's
     * full body/commits/files on every 60s tick. `assignees` rides along too, so
     * an assignee add/remove's `acknowledgeOwnUpdate` refetch refreshes the pill;
     * `reviewDecision` is added here too (the session list already has it) —
     * `deriveReviewState`'s `reviewRequired`/fallback input needs it on every
     * poll, not just at session-build time.
     *
     * `mergeStateStatus`/`mergeable` ride along for the merge box (both are in
     * `gh pr view --json`'s own field list): the box's split button stays honest
     * between its own `GET .../merge` reads without a second poll loop. `title`
     * rides along for the tab strip (`PrActivityPayload.title`), so a rename
     * reaches every open tab's label within one poll interval. Exported so a test
     * can assert the poll actually asks for them — the guard this repo prefers
     * over grepping source text. */

    /**
     * Every array-shaped field a `gh pr view` JSON blob is expected to carry —
     * `gh` normally always includes them (even empty), but a `--json` field list
     * that omits one, an older/differently-configured `gh`, or (in tests) a
     * fixture built before a field existed all produce the SAME shape: the key
     * is simply absent from the parsed JSON, not `[]`. Every consumer downstream
     * (checks.ts's `computeChecksRollup`/`computeReviewers`, engine.ts's
     * assignees mapping) maps/flatMaps/iterates one of these unguarded, so a
     * missing one used to throw all the way out to a 500 (verified live: a
     * fixture missing `assignees` alone). Normalized ONCE, right here — the one
     * place raw `gh` JSON becomes `PullRequest`/`PullRequestStatus` — rather than
     * scattered `?? []` guards at every call site downstream.
     */
    /** `value` if it's already an array, else `[]` — the one guard every array-shaped field below applies. */

    /**
     * A PR by explicit repo and number — over HTTP GraphQL with gh parity — with the repo it was
     * found in: with `expectedPrId`, a PR whose repository moved is found at its new location.
     */
    const pullRequestLocated = async (
      repo: string,
      number: number,
      opts: { expectedPrId?: string; capabilities: ProviderCapabilities },
    ): Promise<{ repo: string; pr: PullRequest }> => {
      const parsed = splitRepoName(repo);
      const owner = parsed?.owner ?? repo.split("/")[0]!;
      const repoName = parsed?.repo ?? repo.split("/")[1]!;
      const lease = await getLease();

      const res = await graphql<RawPullRequestData>(lease, PR_QUERY, {
        owner,
        repo: repoName,
        number,
      });

      // As the PR's provider supports it, before anything derives from it.
      const pr = narrowProviderData(unwrapPr(res), opts.capabilities);
      if (!pr) {
        throw new Error(`Pull request ${repo}#${number} not found`);
      }
      if (opts.expectedPrId && pr.id !== opts.expectedPrId) {
        const loc = await resolvePrLocation(lease, opts.expectedPrId);
        const retryParsed = splitRepoName(loc.repo);
        const retryRes = await graphql<RawPullRequestData>(lease, PR_QUERY, {
          owner: retryParsed?.owner ?? loc.repo.split("/")[0]!,
          repo: retryParsed?.repo ?? loc.repo.split("/")[1]!,
          number: loc.number,
        });
        const retryPr = narrowProviderData(unwrapPr(retryRes), opts.capabilities);
        if (!retryPr || retryPr.id !== opts.expectedPrId) {
          throw new RepositoryMovedError("repository moved");
        }
        await drainFollowUpPages((query, variables) => graphql(lease, query, variables), retryPr);
        const retryPrivacy =
          typeof retryRes.data?.repository?.isPrivate === "boolean"
            ? { isPrivate: retryRes.data.repository.isPrivate }
            : {};
        return {
          repo: loc.repo,
          pr: { ...normalizePullRequest(mapGhPullRequestFromNode(retryPr)), ...retryPrivacy },
        };
      }

      await drainFollowUpPages((query, variables) => graphql(lease, query, variables), pr);
      const privacy =
        typeof res.data?.repository?.isPrivate === "boolean"
          ? { isPrivate: res.data.repository.isPrivate }
          : {};
      return { repo, pr: { ...normalizePullRequest(mapGhPullRequestFromNode(pr)), ...privacy } };
    };

    /**
     * Pages a PR's remaining commits past the initial 100 by PR node id,
     * oldest first, re-acquiring the account lease before each page.
     */
    const drainPullRequestCommits = async (
      prId: string,
      firstPage: readonly PullRequestCommit[],
      initialCursor: string,
    ): Promise<PullRequestCommit[]> => {
      const commits: PullRequestCommit[] = firstPage.map((c) => ({ oid: c.oid }));
      let cursor: string | null = initialCursor;
      while (cursor) {
        const lease = await getLease();
        const followUp = commitsFollowUpQuery(prId, cursor);
        const res = await graphql<{ node?: { commits?: RawPullRequest["commits"] } }>(
          lease,
          followUp.query,
          followUp.variables,
        );
        const nextCommits = res.data?.node?.commits;
        if (!nextCommits?.nodes || !nextCommits.pageInfo) break;
        for (const node of nextCommits.nodes) {
          commits.push({ oid: node.commit.oid });
        }
        cursor = nextCommits.pageInfo.hasNextPage ? (nextCommits.pageInfo.endCursor ?? null) : null;
      }
      return commits;
    };

    /**
     * The refresh-indicator poller's call: over HTTP GraphQL with gh parity.
     * Async so a slow/offline gh never blocks the request path that schedules it.
     * `answer` turns the status into what the caller takes, inside this one async body.
     */
    const readPullRequestStatus = async <T>(
      repo: string,
      number: number,
      opts: { expectedPrId?: string; capabilities: ProviderCapabilities },
      answer: (status: PullRequestStatus) => T,
    ): Promise<T> => {
      const parsed = splitRepoName(repo);
      const owner = parsed?.owner ?? repo.split("/")[0]!;
      const repoName = parsed?.repo ?? repo.split("/")[1]!;
      const lease = await getLease();

      const res = await graphql<RawPullRequestData>(lease, PR_STATUS_QUERY, {
        owner,
        repo: repoName,
        number,
      });

      // As the PR's provider supports it, before anything derives from it.
      const pr = narrowProviderData(unwrapPr(res), opts.capabilities);
      if (!pr) {
        throw new Error(`Pull request status ${repo}#${number} not found`);
      }
      if (opts.expectedPrId && pr.id !== opts.expectedPrId) {
        const loc = await resolvePrLocation(lease, opts.expectedPrId);
        const retryParsed = splitRepoName(loc.repo);
        const retryRes = await graphql<RawPullRequestData>(lease, PR_STATUS_QUERY, {
          owner: retryParsed?.owner ?? loc.repo.split("/")[0]!,
          repo: retryParsed?.repo ?? loc.repo.split("/")[1]!,
          number: loc.number,
        });
        const retryPr = narrowProviderData(unwrapPr(retryRes), opts.capabilities);
        if (!retryPr || retryPr.id !== opts.expectedPrId) {
          throw new RepositoryMovedError("repository moved");
        }
        await drainFollowUpPages((query, variables) => graphql(lease, query, variables), retryPr);
        const retryStatus = normalizePullRequestStatus(mapGhPullRequestStatusFromNode(retryPr));
        enrichStatusWithStack(retryStatus, retryPr);
        return answer(retryStatus);
      }

      await drainFollowUpPages((query, variables) => graphql(lease, query, variables), pr);
      const status = normalizePullRequestStatus(mapGhPullRequestStatusFromNode(pr));
      enrichStatusWithStack(status, pr);
      return answer(status);
    };

    /** A PR's status as GitHub answers it. */
    const pullRequestStatusFor = (
      repo: string,
      number: number,
      opts: { expectedPrId?: string; capabilities: ProviderCapabilities },
    ): Promise<PullRequestStatus> => readPullRequestStatus(repo, number, opts, (status) => status);

    /**
     * A PR's status in the poller's shape. Mapped inside the read itself, not in a step after
     * it: the answer settles exactly when the bare status read does, so the reads a write
     * starts after its status read (its own review reread) keep their place ahead of the
     * background reads already waiting, as they do on the rate limit.
     */
    const pullRequestObservationFor = (
      repo: string,
      number: number,
      opts: { expectedPrId?: string; capabilities: ProviderCapabilities },
    ): Promise<PrStatus> =>
      readPullRequestStatus(repo, number, opts, (status) =>
        pollObservationFrom(status, opts.capabilities),
      );

    /**
     * Pull request resolution for bare numbers, URLs, branches, owner:branch, or no-target (current branch).
     * URLs and numbers are parsed locally; branches, owner:branch, and current branch use findPullRequest.
     * All PR fetching goes over HTTP GraphQL via pullRequestLocated. Answers the PR with the
     * repo (`owner/repo`) it was read from.
     */
    const pullRequest = async (
      target: string | undefined,
      opts: { capabilities: ProviderCapabilities },
    ): Promise<{ repo: string; pr: PullRequest }> => {
      const read = (repo: string, number: number) => pullRequestLocated(repo, number, opts);
      const trimmed = target?.trim();
      if (!trimmed) {
        const repo = await currentRepo();
        const parsedRepo = splitRepoName(repo);
        if (!parsedRepo) throw new Error(`invalid repo name: ${repo}`);
        const resolvedRef = await resolveQualifiedHeadRef(
          defaultGitRunner,
          { kind: "current" },
          parsedRepo,
          defaultSshHostOf,
        );
        const qualifiedHeadRef = resolvedRef?.qualifiedHeadRef ?? "";
        const found = await findPullRequest(
          {
            git: defaultGitRunner,
            github: { graphql: boundGraphql },
            sshHostOf: defaultSshHostOf,
          },
          { kind: "current" },
          parsedRepo,
        );
        if (!found) {
          throw new SubjectNotFoundError(`no pull requests found for branch "${qualifiedHeadRef}"`);
        }
        return read(repo, found.number);
      }

      const origin = account.host().web;
      let parsed = parsePrRef(trimmed, { origin });
      if (!parsed && isBareNumber(trimmed)) {
        const repo = await currentRepo();
        parsed = parsePrRef(trimmed, { origin, currentRepo: repo });
      }
      if (parsed) {
        return read(`${parsed.owner}/${parsed.repo}`, parsed.number);
      }
      // A link that is not a PR on this host is never a branch name: split at its scheme's
      // colon it would be looked up as `owner:branch`.
      if (isUrlShaped(trimmed)) {
        throw new Error(notAPullRequestOn(origin));
      }

      const colonCount = (trimmed.match(/:/g) || []).length;
      if (colonCount > 1) {
        throw new Error(`invalid qualified head ref format '${trimmed}'`);
      }

      const repo = await currentRepo();
      const parsedRepo = splitRepoName(repo);
      if (!parsedRepo) throw new Error(`invalid repo name: ${repo}`);

      const colonIdx = trimmed.indexOf(":");
      const selector: Parameters<typeof findPullRequest>[1] =
        colonIdx !== -1
          ? {
              kind: "branch",
              owner: trimmed.slice(0, colonIdx),
              branch: trimmed.slice(colonIdx + 1),
            }
          : { kind: "branch", branch: trimmed };

      const found = await findPullRequest(
        {
          git: defaultGitRunner,
          github: { graphql: boundGraphql },
          sshHostOf: defaultSshHostOf,
        },
        selector,
        parsedRepo,
      );
      if (!found) {
        throw new SubjectNotFoundError(`no pull requests found for branch "${trimmed}"`);
      }
      return read(repo, found.number);
    };

    /* --------------------------------------------------------------- PR search
     *
     * ONE `gh api graphql` call answers both the finder and the dashboard.
     *
     * The retired implementation used `gh search prs`, i.e. REST
     * `GET /search/issues`, which is metered in its own **30-requests-per-minute**
     * bucket. GraphQL's `search(type: ISSUE)` connection is metered in the
     * 5000-points-per-HOUR GraphQL budget instead, costs 1 point for the shape
     * below (measured), reports its own `rateLimit { remaining resetAt }` in the
     * same response, and returns strictly MORE per row — `reviewDecision`, the
     * checks rollup, comment counts, review requests, latest reviews, and
     * `headRefName`, which REST search does not expose at all.
     */

    /**
     * The unresolved-thread refinement's extra nested connection. OPT-IN (see
     * `PrSearchRequest.withUnresolvedThreads`), gated to the dashboard's Created
     * filter: capped at 20 — the row maps `nodes.filter(!isResolved)` against
     * that cap, so a PR with more than 20 unresolved threads under-counts (the
     * UI shows "20+" rather than a wrong exact number).
     *
     * COST, measured (not estimated): this selection costs ZERO additional `gh`
     * spawns — `test/browseRoute.test.ts`'s "only the Created filter's own
     * opt-in requests reviewThreads" asserts exactly one `gh` call per browse
     * fetch whether or not `withThreads` is set, because it only widens the
     * SAME `search(query:$q…)` call `searchPrs` already makes for every fetch,
     * never a second one. What is genuinely unmeasured is the GraphQL POINT
     * cost (`rateLimit.cost`) the wider selection adds via the nested
     * connection — the design doc's own estimate is up to ~25 extra points for
     * a 25-row page (§3.5), but confirming that number means spending a real
     * call against live GitHub, which this pass did not do (frugal-budget
     * constraint). Opt-in stays opt-in until that number is known.
     */
    const REVIEW_THREADS_SELECTION = "reviewThreads(first:20){nodes{isResolved}}";

    /**
     * The one query, `rateLimit` riding along for free (same request, no extra
     * call) so every search teaches the budget meter what it just spent — the
     * whole reason a 403 is no longer reachable by typing. `withThreads` splices
     * in `REVIEW_THREADS_SELECTION` — the only variation the query text ever has.
     */
    const prSearchQuery = (
      withThreads: boolean,
    ): string => `query($q:String!,$first:Int!,$after:String){
  search(query:$q,type:ISSUE,first:$first,after:$after){
    issueCount
    pageInfo{hasNextPage endCursor}
    nodes{
      __typename
      ... on PullRequest {
        number title isDraft createdAt updatedAt headRefName additions deletions changedFiles reviewDecision mergeable mergeStateStatus mergeQueueEntry{id} autoMergeRequest{enabledAt}
        state closedAt mergedAt mergedBy{login} baseRefName
        author{__typename login avatarUrl}
        repository{nameWithOwner}
        comments{totalCount}
        labels(first:5){nodes{name color}}
        reviewRequests(first:10){nodes{asCodeOwner requestedReviewer{__typename ... on User{login} ... on Team{slug}}}}
        latestReviews(first:10){nodes{id state submittedAt author{login}}}
        commits(last:1){nodes{commit{committedDate statusCheckRollup{state}}}}
        stackEntry{position} stack{number size baseRefName}
        ${withThreads ? REVIEW_THREADS_SELECTION : ""}
      }
    }
  }
  rateLimit{cost remaining resetAt}
}`;

    /**
     * Slim GraphQL selection for the PR finder (⌘K, `PrSelector`), which only
     * displays number, title, draft status, updated time, branch, author login,
     * and repo nameWithOwner. Omitting the dashboard's nested connections
     * (`labels`, `reviewRequests`, `latestReviews`, `statusCheckRollup`, `stack`)
     * avoids GitHub 502s and multi-second latency on large orgs.
     */
    const prFinderSearchQuery = `query($q:String!,$first:Int!,$after:String){
  search(query:$q,type:ISSUE,first:$first,after:$after){
    issueCount
    nodes{
      __typename
      ... on PullRequest {
        number title isDraft updatedAt headRefName
        author{__typename login}
        repository{nameWithOwner}
      }
    }
  }
  rateLimit{cost remaining resetAt}
}`;

    interface WireSearchResponse {
      data?: {
        search?: {
          issueCount?: number;
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: (WireSearchNode | null)[];
        };
        rateLimit?: { cost?: number; remaining?: number; resetAt?: string };
      };
      errors?: { message?: string; type?: string }[];
    }

    /**
     * Maps one search node to a dashboard browse row plus its single-PR
     * readiness input for `resolveBrowseStackReadiness`, or null when purr
     * could never open it.
     */
    const searchNodeToEntry = (
      node: WireSearchNode | null,
    ): { row: BrowsePrRow<PrRef, PrStackSummaryRead>; singleReady: boolean } | null => {
      const base = finderNodeToRow(node);
      if (!base || !node) return null;
      const headCommit = node.commits?.nodes?.[0]?.commit;
      const stack = stackSummaryFromNode(node);
      const reviewDecision = oneOf<NonNullable<BrowsePrRow["reviewDecision"]>>(
        REVIEW_DECISIONS,
        node.reviewDecision,
      );
      const checks = oneOf<NonNullable<BrowsePrRow["checks"]>>(
        CHECK_STATES,
        headCommit?.statusCheckRollup?.state,
      );
      const mergeable = oneOf<BrowsePrRow["mergeable"]>(MERGEABLE_STATES, node.mergeable);
      const state = oneOf<BrowsePrRow["state"]>(PR_STATES, node.state) ?? "OPEN";
      const reviewRequests = (node.reviewRequests?.nodes ?? []).flatMap(
        (request): BrowsePrRow["reviewRequests"] => {
          const reviewer = request?.requestedReviewer;
          if (!reviewer) return [];
          const asCodeOwner = request?.asCodeOwner === true;
          if (reviewer.login) return [{ login: reviewer.login, asCodeOwner }];
          // A team requested on a PR belongs to the repo's owner: name it in full
          // (`org/slug`), so no reader has to take the owner apart from a repo path.
          return reviewer.slug ? [{ team: `${base.owner}/${reviewer.slug}`, asCodeOwner }] : [];
        },
      );
      const latestReviews = (node.latestReviews?.nodes ?? []).flatMap((entry) =>
        entry?.author?.login && entry.state
          ? [
              {
                author: entry.author.login,
                state: entry.state,
                submittedAt: entry.submittedAt ?? "",
              },
            ]
          : [],
      );
      const requestedUsers = new Set(
        reviewRequests.flatMap((req) => ("login" in req ? [req.login] : [])),
      );
      const hasChangesRequestedReview = latestReviews.some(
        (rev) => rev.state === "CHANGES_REQUESTED" && !requestedUsers.has(rev.author),
      );
      const inMergeQueue = node.mergeQueueEntry !== null && node.mergeQueueEntry !== undefined;
      const autoMergeEnabled =
        node.autoMergeRequest !== null && node.autoMergeRequest !== undefined;
      const singleReady = isSinglePrReadyToMerge({
        state,
        isDraft: base.isDraft,
        inMergeQueue,
        autoMergeEnabled,
        mergeStateStatus:
          node.mergeStateStatus === undefined
            ? undefined
            : asMergeStateStatus(node.mergeStateStatus),
        mergeable,
        reviewDecision,
        hasChangesRequestedReview,
        checks: graphqlRollupToChecksOverall(checks),
      });
      const row: BrowsePrRow<PrRef, PrStackSummaryRead> = {
        ...base,
        source: "scope",
        createdAt: node.createdAt ?? "",
        authorAvatarUrl: node.author?.avatarUrl,
        headRefName: node.headRefName ?? "",
        reviewDecision,
        checks,
        mergeable: mergeable ?? "UNKNOWN",
        ...(inMergeQueue ? { inMergeQueue: true } : {}),
        ...(autoMergeEnabled ? { autoMergeEnabled: true } : {}),
        // Defaults to "OPEN" on an unrecognized/absent value — the safe
        // assumption a state-filtered search's own qualifier almost always
        // already guarantees, and the prior behavior before this field existed.
        state,
        closedAt: node.closedAt ?? null,
        mergedAt: node.mergedAt ?? null,
        baseRefName: node.baseRefName ?? "",
        ...(node.mergedBy?.login ? { mergedByLogin: node.mergedBy.login } : {}),
        commentsCount: node.comments?.totalCount ?? 0,
        labels: (node.labels?.nodes ?? []).flatMap((label) =>
          label?.name ? [{ name: label.name, color: label.color ?? "" }] : [],
        ),
        reviewRequests,
        latestReviews,
        lastCommitAt: headCommit?.committedDate ?? null,
        ...(node.reviewThreads
          ? {
              unresolvedThreads: (node.reviewThreads.nodes ?? []).filter(
                (thread) => thread?.isResolved === false,
              ).length,
            }
          : {}),
        ...(stack === undefined ? {} : { stack }),
        ...(typeof node.additions === "number" ? { additions: node.additions } : {}),
        ...(typeof node.deletions === "number" ? { deletions: node.deletions } : {}),
        ...(typeof node.changedFiles === "number" ? { changedFiles: node.changedFiles } : {}),
      };
      return { row, singleReady };
    };

    /** Search caps out at 100 per page (GitHub's own limit), 1000 total. */
    const MAX_SEARCH_PAGE = 100;

    /* ------------------------------------------------- one graphql call, metered
     *
     * Both stdin-bodied GraphQL callers here (the PR search behind the finder and
     * the dashboard, and the tab strip's batched identities) need the SAME four
     * things, and getting any of them wrong is a silent degradation rather than a
     * crash: spawn `gh api graphql --input -`; recover the response body when gh
     * exits non-zero but GitHub actually answered; record the in-band `rateLimit`;
     * and classify a real failure into the shared budget, throwing
     * `RateLimitedError` so callers back off instead of retrying.
     *
     * The recovery half is the one that had to be learned from live GitHub rather
     * than from the docs: a per-alias `NOT_FOUND` (a deleted PR, a repo the viewer
     * cannot see) comes back HTTP 200, with COMPLETE data for every other alias and
     * an `errors[]` entry — and `gh` exits NON-ZERO for it, printing the body on
     * stdout. A caller that only reads stdout on success throws away every good
     * alias because of one bad one. Doing it here means that is a property of
     * "purr's graphql calls", not a thing each caller has to remember.
     */

    /**
     * Runs ONE GraphQL PR search. The request body (query + variables) goes over
     * stdin via `--input -` rather than gh's flat `-f`/`-F` flags: the query TEXT
     * is otherwise a constant (its only variation is `withUnresolvedThreads`),
     * so the thing that varies per call is normally just the composed qualifier
     * string, and a JSON body is what a test can assert on directly.
     *
     * Failure handling has two branches, because they mean opposite things:
     * a rate limit throws `RateLimitedError` after closing the bucket until
     * `resetAt` (the caller must NOT retry), anything else throws with gh's
     * stderr (the caller may). Success records the in-band budget report.
     */
    const runSearch = async (
      lease: Lease,
      request: PrSearchRequest,
      capabilities: ProviderCapabilities,
    ): Promise<PrSearchResult | PrSearchResult<SearchResultPr<PrRef>>> => {
      const selection = request.selection ?? "browse";
      const first = Math.min(Math.max(request.first ?? 25, 1), MAX_SEARCH_PAGE);
      const query =
        selection === "finder"
          ? prFinderSearchQuery
          : prSearchQuery(request.withUnresolvedThreads === true);
      const variables = {
        q: prSearchQueryString(request),
        first,
        ...(request.after === undefined ? {} : { after: request.after }),
      };
      const { data } = await graphql<NonNullable<WireSearchResponse["data"]>>(
        lease,
        query,
        variables,
        {
          usable: (envelope) => Boolean(envelope.data?.search),
          timeoutMs: SEARCH_TIMEOUT_MS,
        },
      );
      const search = data?.search;
      if (!search) throw new Error("GraphQL returned no search results");
      // Each row as the provider supports it, before anything derives from it.
      const nodes = (search.nodes ?? []).map((node) => narrowProviderData(node, capabilities));
      const pageInfo = search.pageInfo;
      const rawRate = data?.rateLimit;
      const rateLimit =
        typeof rawRate?.remaining === "number" && typeof rawRate?.resetAt === "string"
          ? { remaining: rawRate.remaining, resetAt: rawRate.resetAt }
          : undefined;
      const tail = {
        total: search.issueCount ?? 0,
        ...(pageInfo?.hasNextPage === true && pageInfo.endCursor
          ? { cursor: pageInfo.endCursor }
          : {}),
        ...(rateLimit ? { rateLimit } : {}),
      };
      if (selection === "finder") {
        return {
          rows: nodes.flatMap((node) => finderNodeToRow(node) ?? []),
          ...tail,
        };
      }
      return {
        rows: resolveBrowseStackReadiness(nodes.flatMap((node) => searchNodeToEntry(node) ?? [])),
        ...tail,
      };
    };

    /** Exactly the request fields that vary the outbound GraphQL body, joined
     * into one key — the same signature two calls need to be the byte-identical
     * request `runSearch` would otherwise spawn twice. */
    const searchKey = (request: PrSearchRequest): string => {
      const selection = request.selection ?? "browse";
      return [
        selection,
        prSearchQueryString(request),
        Math.min(Math.max(request.first ?? 25, 1), MAX_SEARCH_PAGE),
        request.after ?? "",
        selection === "browse" && request.withUnresolvedThreads === true ? "threads" : "-",
      ].join("|");
    };

    /**
     * `runSearch`, deduped across CONCURRENT identical requests (F9 of the
     * dashboard's adversarial review): the finder's `yours` tier and the
     * dashboard's default `Involved` filter build the byte-identical query
     * whenever they're scoped the same way (verified live), and both mount on
     * Landing at once — each with its OWN independent cache (`search.ts`'s
     * `yoursCache`, `browse.ts`'s own `cache`), both cold on first load.
     * Neither module's cache can see the other's request, so the two raced to
     * spawn before either warmed up: two `gh` calls for one query, on a single
     * landing, where the design's own cost model counts one.
     *
     * This is an IN-FLIGHT dedup, not a second result cache: `inflightSearches`
     * only ever holds a PENDING promise, removed the instant it settles
     * (success or failure) — it shares the one call two simultaneous askers
     * happen to overlap on, and otherwise stays out of the way. It does not
     * touch either caller's own staleness/refresh semantics; their own caches
     * still decide when to call this again after that.
     */
    function searchPrs(
      request: PrSearchRequest & { selection: "finder" },
      capabilities: ProviderCapabilities,
    ): Promise<PrSearchResult<SearchResultPr<PrRef>>>;
    function searchPrs(
      request: PrSearchRequest & { selection?: "browse" },
      capabilities: ProviderCapabilities,
    ): Promise<PrSearchResult>;
    function searchPrs(
      request: PrSearchRequest,
      capabilities: ProviderCapabilities,
    ): Promise<PrSearchResult | PrSearchResult<SearchResultPr<PrRef>>>;
    async function searchPrs(
      request: PrSearchRequest,
      capabilities: ProviderCapabilities,
    ): Promise<PrSearchResult | PrSearchResult<SearchResultPr<PrRef>>> {
      const lease = await getLease();
      const key = `${lease.generation}:${searchKey(request)}`;
      // Shared only between askers reading with the same column.
      const inflight = inflightSearchesOf(capabilities);
      const pending = inflight.get(key);
      if (pending) return pending;
      const promise = runSearch(lease, request, capabilities).finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
      inflight.set(key, promise);
      return promise;
    }

    const listPullRequests = async (
      capabilities: ProviderCapabilities,
      limit = 30,
    ): Promise<PullRequestListItem[]> => {
      const repo = await currentRepo();
      const parsed = splitRepoName(repo);
      const owner = parsed?.owner ?? repo.split("/")[0]!;
      const name = parsed?.repo ?? repo.split("/")[1]!;
      const lease = await getLease();

      const results: PullRequestListItem[] = [];
      const seen = new Set<number>();
      let cursor: string | undefined;

      while (results.length < limit) {
        const pageLimit = Math.min(limit - results.length, 100);
        const res = await graphql<RawPullRequestListData>(lease, PR_LIST_QUERY, {
          owner,
          repo: name,
          limit: pageLimit,
          endCursor: cursor,
        });
        const prData = res.data?.repository?.pullRequests;
        const nodes = prData?.nodes ?? [];
        for (const rawNode of nodes) {
          if (!rawNode || seen.has(rawNode.number)) continue;
          seen.add(rawNode.number);
          results.push(mapGhPullRequestListItem(narrowProviderData(rawNode, capabilities)));
          if (results.length === limit) break;
        }

        if (prData?.pageInfo?.hasNextPage && prData.pageInfo.endCursor) {
          cursor = prData.pageInfo.endCursor;
        } else {
          break;
        }
      }

      return results;
    };

    /**
     * Marks or unmarks `path` as viewed on GitHub. The implicit per-path pushes
     * fired off a reviewed toggle's request path never block on this round-trip.
     */
    const setViewed = async (
      pullRequestId: string,
      path: string,
      viewed: boolean,
    ): Promise<void> => {
      const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
      const input = viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
      const lease = await getLease();
      await graphql(
        lease,
        `mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
        { input: { pullRequestId, path } },
        { write: true },
      );
    };

    /**
     * Classifies a failed GraphQL call into the meter, so a rate limit hit by ANY
     * call site — a session build, a mutation — stops the others from walking into
     * the same closed window. Rethrows unchanged: this is metering, not handling,
     * and every existing caller's error contract stays exactly as it was.
     */
    const VIEWED_STATES_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        files(first:100,after:$endCursor){
          pageInfo{hasNextPage endCursor}
          nodes{path viewerViewedState}
        }
        id
      }
    }
  }`;

    const viewedStates = async (repo: string, number: number): Promise<ViewedStatesRead> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const pages = await graphqlPages<ViewedStatesPage["data"]>(lease, VIEWED_STATES_QUERY, {
        owner,
        name,
        number,
      });
      return {
        pullRequestIds: viewedStatesPullRequestIds(pages),
        states: flattenViewedStates(pages),
      };
    };

    /* --------------------------------------------------- native review support
     *
     * Everything below speaks GitHub's own review model over GraphQL: the
     * viewer's PENDING review, review threads (multi-line capable), replies,
     * resolve state, reactions, and conversation comments. purr keeps no comment
     * state of its own — these calls ARE the model.
     */

    /* ------------------------------------------------- metering EVERY graphql call
     *
     * The budget meter used to see only PR search, because search was the one call
     * site that selected `rateLimit`. Everything else purr does over GraphQL —
     * building a session, fetching threads and timelines, resolving the viewer,
     * every review mutation — spent from the same 5000/hr bucket invisibly. So
     * `remaining` lagged reality by however much the rest of the app had spent, and
     * the gates that read it (the finder's reserve, the dashboard's "pause the
     * refresh below 500") were deciding on a number only one caller ever moved.
     *
     * Both shared helpers now report. Two halves, because they fail differently:
     * successes carry `rateLimit` in the same response for free, and failures have
     * to be classified so a 403 anywhere closes the bucket for everyone.
     */

    const DEFAULT_BRANCH_COMMITS_QUERY = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    diskUsage
    defaultBranchRef{ target{ ... on Commit { history(first:0){ totalCount } } } }
  }
}`;

    /**
     * How many commits the repo's default branch has — the deepen job's progress
     * DENOMINATOR, fetched once per job (`history(first:0)` asks for the count and
     * no nodes, so this is one cheap call).
     *
     * Null on any failure or a repo with no default branch: the job then reports
     * an indeterminate percentage and nothing else changes. Deliberately not
     * thrown — a progress bar is never worth failing a download for.
     *
     * It is only a denominator for the DEFAULT branch, while the job's numerator
     * counts commits across all branches, which is why the percentage is clamped
     * at 99 rather than allowed to reach 100 (`full` is the completion signal).
     */

    /**
     * The size and shape of a repository, in one call, before the deepen job
     * commits to downloading it. `diskUsage` rides the commit-count query that was
     * already being made, so the consent gate costs nothing extra.
     *
     * Both halves are null on failure: the job then runs with an indeterminate
     * percentage and no size gate, which is the same behaviour it had before the
     * gate existed — a failed metadata call must not stop a download the user
     * asked for.
     */
    const repositoryScale = async (repo: string): Promise<RepositoryScale> => {
      const { owner, name } = splitRepo(repo);
      try {
        const lease = await getLease();
        const page = await graphql<{
          repository?: {
            diskUsage?: number;
            defaultBranchRef?: { target?: { history?: { totalCount?: number } } };
          };
        }>(lease, DEFAULT_BRANCH_COMMITS_QUERY, { owner, name });
        const repository = page.data?.repository;
        const total = repository?.defaultBranchRef?.target?.history?.totalCount;
        const kb = repository?.diskUsage;
        return {
          commits: typeof total === "number" && total > 0 ? total : null,
          // `diskUsage` is kilobytes, and GitHub's own docs call it approximate.
          bytes: typeof kb === "number" && kb > 0 ? kb * 1024 : null,
        };
      } catch {
        return { commits: null, bytes: null };
      }
    };

    const defaultBranchCommitCount = async (repo: string): Promise<number | null> =>
      (await repositoryScale(repo)).commits;

    /**
     * GitHub's own merge base for `baseRef...headSha` — the commit a depth-limited
     * clone must diff from, since it cannot compute one locally whatever it
     * fetches.
     *
     * NOT `gh pr view --json baseRefOid`, which this used to trust. `baseRefOid`
     * is the base BRANCH'S TIP as of GitHub's last mergeability recompute, and on
     * a PR whose base moved on it is neither the merge base nor even an ancestor
     * of head. Measured on `cli/cli#14320` (6 commits, 53 behind): `baseRefOid`
     * gave a 166-file diff where the true merge base gives 158 — 8 phantom files
     * of other people's work attributed to the PR. The design's own check had
     * happened to land on a PR where the two coincided.
     *
     * `?per_page=1&page=2` is what keeps this cheap: `merge_base_commit` sits in
     * the response envelope, so asking for the SECOND page of a one-per-page file
     * list returns the envelope with `files: []` — 12 KB instead of the full
     * patch set (measured: page 2 of `cli/cli#14320` carried 0 files). It also
     * works for a fork PR, because the head is named by sha rather than by ref.
     *
     * Null on any failure: the caller then falls back to `<firstCommit>^` rather
     * than refusing to open the PR.
     */
    const mergeBaseFor = async (
      repo: string,
      baseRef: string,
      headSha: string,
    ): Promise<string | null> => {
      const { owner, name } = splitRepo(repo);
      try {
        const lease = await getLease();
        const res = await rest<{ merge_base_commit?: { sha?: string } }>(lease, {
          method: "GET",
          endpoint: "rest",
          path: `/repos/${owner}/${name}/compare/${encodeURIComponent(baseRef)}...${headSha}`,
          query: { per_page: 1, page: 2 },
          write: false,
        });
        const sha = res.json?.merge_base_commit?.sha;
        return typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
      } catch {
        return null;
      }
    };

    /**
     * Whether `actor` is a GraphQL `Bot` (a GitHub App) — never guessed from the
     * login string, so a human/org account sharing a well-known bot's login is
     * never mislabeled. `undefined` (rather than `false`) when there is no
     * author at all, distinct from a CONFIRMED `User`.
     */

    /* ------------------------------------------------------- PR identities
     *
     * ONE `gh api graphql` call answers the WHOLE restored tab strip: an alias per
     * PR over a shared fragment, plus the usual in-band `rateLimit`. See
     * `src/prIdentity.ts` (the budget gate, classification and single-flight cache
     * that wrap this).
     *
     * Owner, name and number are inlined as LITERALS rather than variables: 3×N
     * variables for a 50-tab strip buys nothing, because every value has already
     * passed `isValidRepoSegment` (`[\w.-]+` — no quote or backslash can appear)
     * or is an integer from `parsePrRef`. There is no string a validated key can
     * contain that escapes a GraphQL string literal.
     */

    /** The one per-PR selection, shared by every alias. `entries(first: 50)`
     * matches `MAX_RESTORED_TABS` (design §2.1): a stack bigger than that keeps
     * `size` truthful and the map (layer 3) shows the first 50 plus an
     * "and N more" row. No pagination in this pass. */

    /** A `PrIdentity` off one alias's `{ pullRequest: { … } }`, or null when the
     * alias answered nothing usable — a null repository/pullRequest (a deleted PR,
     * or a repo the viewer cannot see; GitHub reports those PER ALIAS, with an
     * `errors[].path` naming it) or a node carrying no title at all. */
    const identityFromAlias = (
      value: unknown,
      asOf: string,
    ):
      | (PrIdentity<PrStackRead> & {
          headRefOid: string;
          selfReady?: boolean;
          stackLayers?: StackLayerMergeFacts[];
        })
      | null => {
      if (typeof value !== "object" || value === null) return null;
      // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as JSON response: GitHub's own output, shaped by the fragment above
      const node = (value as WireIdentityAlias).pullRequest;
      if (
        !node ||
        typeof node.title !== "string" ||
        typeof node.headRefOid !== "string" ||
        node.headRefOid.length === 0
      ) {
        return null;
      }
      const authorIsBot = authorIsBotOf(node.author);
      const state = oneOf(PR_STATES, node.state);
      const stack = stackFromAlias(node);
      const stackLayers = stackMergeLayersFromNode(node);
      const { headRefOid } = node;
      const selfReady = identitySelfReadyFromNode(node, state);
      return {
        title: node.title,
        headRefOid,
        // A present-but-null `author` is a ghost account — a CONFIRMED "nobody",
        // distinct from a source that simply doesn't know (the key absent).
        ...(node.author === undefined ? {} : { author: node.author?.login ?? null }),
        ...(authorIsBot === undefined ? {} : { authorIsBot }),
        ...(state === null ? {} : { state }),
        ...(typeof node.isDraft === "boolean" ? { isDraft: node.isDraft } : {}),
        ...(typeof node.updatedAt === "string" ? { updatedAt: node.updatedAt } : {}),
        ...(typeof node.headRefName === "string" ? { headRefName: node.headRefName } : {}),
        ...(typeof node.baseRefName === "string" ? { baseRefName: node.baseRefName } : {}),
        ...(typeof node.additions === "number" ? { additions: node.additions } : {}),
        ...(typeof node.deletions === "number" ? { deletions: node.deletions } : {}),
        ...(typeof node.changedFiles === "number" ? { changedFiles: node.changedFiles } : {}),
        ...(stack === undefined ? {} : { stack }),
        ...(stackLayers === undefined ? {} : { stackLayers }),
        ...(selfReady ? { selfReady: true } : {}),
        asOf,
      };
    };

    /**
     * Detailed identity outcomes per ref, mapping aliases and classifying NOT_FOUND vs other errors.
     */
    const pullRequestIdentitiesDetailed = async (
      refs: readonly PrRef[],
      capabilities: ProviderCapabilities,
    ): Promise<DetailedIdentitiesResult> => {
      if (refs.length === 0) return { byKey: {} };
      if (refs.length > MAX_IDENTITY_ALIASES) {
        throw new Error(
          `too many PR identities for one call: ${refs.length} > ${MAX_IDENTITY_ALIASES}`,
        );
      }
      const lease = await getLease();
      const { data, errors: rawErrors } = await graphql<Record<string, unknown>>(
        lease,
        prIdentitiesQuery(refs),
        {},
        {
          usable: detailedIdentityBodyIsUsable,
        },
      );
      const dataRecord = data ?? {};
      const errors = rawErrors ?? [];
      const asOf = new Date().toISOString();
      const byKey: Record<string, DetailedIdentityOutcome> = {};

      refs.forEach((ref, index) => {
        const aliasKey = `p${index}`;
        const key = legacyKeyAsGiven(ref);
        const aliasErrors = errors.filter((e) => e.path?.[0] === aliasKey);
        // Each alias as the provider supports it, before anything derives from it.
        const alias = narrowProviderData(
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- identity alias mapping
          dataRecord[aliasKey] as WireIdentityAlias | undefined,
          capabilities,
        );

        if (aliasErrors.length > 0) {
          const isNodeNull =
            alias === null ||
            alias === undefined ||
            alias.pullRequest === null ||
            alias.pullRequest === undefined;
          const allNotFound = aliasErrors.every(
            (e) => (e.type ?? "").toUpperCase() === "NOT_FOUND",
          );
          if (isNodeNull && allNotFound) {
            byKey[key] = { kind: "not-found" };
          } else {
            byKey[key] = { kind: "error" };
          }
        } else {
          const identity = identityFromAlias(alias, asOf);
          if (identity) {
            byKey[key] = { kind: "ok", identity };
          } else {
            byKey[key] = { kind: "error" };
          }
        }
      });
      const firstNonNotFound = errors.find((e) => (e.type ?? "").toUpperCase() !== "NOT_FOUND");
      const errorMessage = firstNonNotFound?.message;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraphQL rateLimit shape
      const rateLimit = dataRecord.rateLimit as
        | { remaining?: number; resetAt?: string }
        | undefined;
      const remaining = typeof rateLimit?.remaining === "number" ? rateLimit.remaining : undefined;
      const resetAt = typeof rateLimit?.resetAt === "string" ? rateLimit.resetAt : undefined;
      return {
        byKey,
        ...(errorMessage !== undefined && { errorMessage }),
        ...(remaining !== undefined && { remaining }),
        ...(resetAt !== undefined && { resetAt }),
      };
    };

    interface WireReviewComment {
      id: string;
      databaseId: number | null;
      body: string;
      createdAt: string;
      url: string | null;
      state: string;
      viewerCanUpdate: boolean;
      viewerCanDelete: boolean;
      author: WireActor | null;
      reactionGroups: WireReactionGroup[];
      /** The head commit the comment was written against; null for a pending comment on some API paths. */
      originalCommit: { oid: string } | null;
      /** The commit `line` is currently numbered in — see `ReviewThreadPayload.commit`. */
      commit: { oid: string } | null;
      diffHunk: string;
      /** Set by GitHub only on Copilot code review's comments: `LOW`, `MEDIUM` or `HIGH`. */
      copilotCodeReviewSeverity?: string | null;
    }

    interface WirePageInfo {
      hasNextPage: boolean;
      endCursor: string | null;
    }

    interface WireCommentConnection {
      nodes: WireReviewComment[];
      /** Absent only in pre-pagination responses; treated as "single page". */
      pageInfo?: WirePageInfo;
    }

    interface WireReviewThread {
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      path: string;
      subjectType: "LINE" | "FILE";
      line: number | null;
      startLine: number | null;
      originalLine: number | null;
      originalStartLine: number | null;
      diffSide: Side;
      startDiffSide: Side | null;
      viewerCanResolve: boolean;
      viewerCanUnresolve: boolean;
      comments: WireCommentConnection;
    }

    interface WireConversationComment {
      id: string;
      databaseId: number | null;
      body: string;
      createdAt: string;
      url: string | null;
      viewerCanUpdate: boolean;
      viewerCanDelete: boolean;
      author: WireActor | null;
      reactionGroups: WireReactionGroup[];
    }

    const mapComment = (comment: WireReviewComment): ReviewCommentPayload => {
      const authorIsBot = authorIsBotOf(comment.author);
      const authorUrl = authorUrlOf(comment.author);
      const severity = oneOf(COMMENT_SEVERITIES, comment.copilotCodeReviewSeverity?.toLowerCase());
      return {
        id: comment.id,
        databaseId: comment.databaseId,
        author: comment.author?.login,
        // Omitted (not set to an explicit `undefined`) when there's no author at
        // all — same "no spurious own key" care as `dedupeMentionable` takes.
        ...(authorIsBot !== undefined ? { authorIsBot } : {}),
        ...(authorUrl !== undefined ? { authorUrl } : {}),
        body: comment.body,
        createdAt: comment.createdAt,
        ...(severity !== null ? { severity } : {}),
        pending: comment.state === "PENDING",
        viewerCanUpdate: comment.viewerCanUpdate,
        viewerCanDelete: comment.viewerCanDelete,
        url: sanitizeCommentUrl(comment.url, account.host().web),
        reactions: mapReactions(comment.reactionGroups),
      };
    };

    const REACTION_FIELDS = "reactionGroups{content viewerHasReacted reactors{totalCount}}";

    /**
     * One review comment's fields, shared verbatim by the thread sweep and the
     * per-thread drain queries below — a single spelling so the two can't drift.
     */
    const REVIEW_COMMENT_FIELDS = `id databaseId body createdAt url state viewerCanUpdate viewerCanDelete
            author{login __typename url} originalCommit{oid} commit{oid} diffHunk copilotCodeReviewSeverity
            ${REACTION_FIELDS}`;

    // The `reviewThreads` pageInfo MUST stay selected before `nodes`: gh's
    // --paginate takes the first complete pageInfo in the response document
    // (cli/cli pkg/cmd/api/pagination.go findEndCursor), and GraphQL preserves
    // selection order — so the outer connection's cursor, not a nested comment
    // page's, is what gh follows.
    const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:50,after:$endCursor){
        pageInfo{hasNextPage endCursor}
        nodes{
          id isResolved isOutdated path subjectType line startLine originalLine originalStartLine
          diffSide startDiffSide viewerCanResolve viewerCanUnresolve
          comments(first:100){nodes{
            ${REVIEW_COMMENT_FIELDS}
          } pageInfo{hasNextPage endCursor}}
        }
      }
    }
  }
}`;

    /** The per-thread follow-up for threads whose comments overflow one page. */
    const THREAD_COMMENTS_QUERY = `query($threadId:ID!,$endCursor:String!){
  node(id:$threadId){
    ... on PullRequestReviewThread {
      comments(first:100,after:$endCursor){
        nodes{
          ${REVIEW_COMMENT_FIELDS}
        } pageInfo{hasNextPage endCursor}
      }
    }
  }
}`;

    interface ThreadsPage {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: WireReviewThread[];
            };
          };
        };
      };
    }

    interface ThreadCommentsPage {
      data: { node: { comments: WireCommentConnection } | null };
    }

    /**
     * Safety cap on the per-thread comment drain: no plausible thread holds more,
     * and a cap beats looping forever if the API ever misreports `hasNextPage`.
     */
    const MAX_THREAD_COMMENTS = 2000;

    /** A drained thread's comments, with the drain's completeness on record. */
    interface DrainedComments {
      comments: WireReviewComment[];
      /** True when the thread has comments this drain could not deliver (cap or failure). */
      truncated: boolean;
    }

    /**
     * All of one thread's comments: the first page from the sweep plus, for the
     * rare thread with more, follow-up pages by node id until `hasNextPage` runs
     * dry (github.com shows every comment; purr must match). Degrades softly —
     * a failed or capped drain logs, marks the result truncated, and returns
     * what it has, never sinking the whole review payload over one oversized
     * thread's tail.
     */
    const drainThreadComments = async (
      lease: Lease,
      thread: WireReviewThread,
      capabilities: ProviderCapabilities,
    ): Promise<DrainedComments> => {
      const comments = [...thread.comments.nodes];
      // Older fixtures/responses without pageInfo mean "one page" — `?.` keeps them whole.
      let pageInfo: WirePageInfo | undefined = thread.comments.pageInfo;
      while (pageInfo?.hasNextPage && pageInfo.endCursor) {
        if (comments.length >= MAX_THREAD_COMMENTS) {
          console.error(
            `purr: review thread ${thread.id} has more than ${MAX_THREAD_COMMENTS} comments; truncating to the cap`,
          );
          // The cap is exact: a final over-full page never leaks past it.
          return { comments: comments.slice(0, MAX_THREAD_COMMENTS), truncated: true };
        }
        try {
          const page = await graphql<ThreadCommentsPage["data"]>(lease, THREAD_COMMENTS_QUERY, {
            threadId: thread.id,
            endCursor: pageInfo.endCursor,
          });
          const connection = narrowProviderData(page.data?.node?.comments, capabilities);
          if (!connection) {
            // node(id:) answered but not with a review thread — deleted mid-drain
            // or an API oddity; either way the remainder is unreachable.
            console.error(
              `purr: thread ${thread.id} vanished mid-drain; showing the first ${comments.length} comments`,
            );
            return { comments, truncated: true };
          }
          comments.push(...connection.nodes);
          pageInfo = connection.pageInfo;
        } catch (error) {
          console.error(
            `purr: fetching more comments for thread ${thread.id} failed; showing the first ${comments.length} (${failureMessage(error)})`,
          );
          return { comments, truncated: true };
        }
      }
      return { comments, truncated: false };
    };

    /** Every review thread on the PR, the viewer's pending comments included. */
    const listReviewThreads = async (
      repo: string,
      number: number,
      capabilities: ProviderCapabilities,
    ): Promise<ReviewThreadPayload[]> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      // As the PR's provider supports it, before anything derives from it.
      const pages = narrowProviderData(
        await graphqlPages<ThreadsPage["data"]>(lease, THREADS_QUERY, { owner, name, number }),
        capabilities,
      );
      const threads = pages.flatMap(
        (page) => page.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [],
      );
      const payloads: ReviewThreadPayload[] = [];
      // Serial on purpose: overflowing threads are rare, and one request at a
      // time is the politest way to drain the odd 100+-comment monster.
      for (const thread of threads) {
        const drained = await drainThreadComments(lease, thread, capabilities);
        // The ROOT comment carries the thread's own anchor provenance: the commit
        // it was written against and GitHub's snippet of that diff. Replies share
        // the anchor, so the first comment is the thread's.
        const root = drained.comments[0];
        payloads.push({
          id: thread.id,
          path: thread.path,
          subjectType: thread.subjectType,
          line: thread.line,
          startLine: thread.startLine,
          originalLine: thread.originalLine,
          originalStartLine: thread.originalStartLine ?? null,
          originalCommit: root?.originalCommit?.oid ?? null,
          commit: root?.commit?.oid ?? null,
          diffHunk: root?.diffHunk ?? "",
          side: thread.diffSide,
          startSide: thread.startDiffSide,
          isResolved: thread.isResolved,
          isOutdated: thread.isOutdated,
          viewerCanResolve: thread.viewerCanResolve,
          viewerCanUnresolve: thread.viewerCanUnresolve,
          comments: drained.comments.map(mapComment),
          commentsTruncated: drained.truncated,
        });
      }
      return payloads;
    };

    const CONVERSATION_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      comments(first:100,after:$endCursor){
        pageInfo{hasNextPage endCursor}
        nodes{id databaseId body createdAt url viewerCanUpdate viewerCanDelete author{login __typename url} ${REACTION_FIELDS}}
      }
    }
  }
}`;

    interface ConversationPage {
      data: {
        repository: {
          pullRequest: {
            comments: { nodes: WireConversationComment[] };
          };
        };
      };
    }

    /** The PR's top-level conversation (issue) comments, with reactions. */
    const listConversationComments = async (
      repo: string,
      number: number,
      capabilities: ProviderCapabilities,
    ): Promise<ConversationCommentPayload[]> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      // As the PR's provider supports it, before anything derives from it.
      const pages = narrowProviderData(
        await graphqlPages<ConversationPage["data"]>(lease, CONVERSATION_QUERY, {
          owner,
          name,
          number,
        }),
        capabilities,
      );
      return pages
        .flatMap((page) => page.data?.repository?.pullRequest?.comments?.nodes ?? [])
        .map((comment) => {
          const authorIsBot = authorIsBotOf(comment.author);
          const authorUrl = authorUrlOf(comment.author);
          return {
            id: comment.id,
            databaseId: comment.databaseId,
            author: comment.author?.login,
            ...(authorIsBot !== undefined ? { authorIsBot } : {}),
            ...(authorUrl !== undefined ? { authorUrl } : {}),
            body: comment.body,
            createdAt: comment.createdAt,
            url: sanitizeCommentUrl(comment.url, account.host().web),
            viewerCanUpdate: comment.viewerCanUpdate,
            viewerCanDelete: comment.viewerCanDelete,
            reactions: mapReactions(comment.reactionGroups),
          };
        });
    };

    /* ------------------------------------------------------------------ timeline
     *
     * The GitHub timeline: submitted reviews, force-pushes, commit pushes,
     * review requests, ready/draft toggles, merge/close/reopen, title renames.
     * Read-only, interleaved with the conversation in the Conversation view —
     * see packages/api-types's `TimelineEventPayload` doc comment.
     */

    interface WireCommitRef {
      oid: string;
      abbreviatedOid: string;
    }

    /** One raw `timelineItems` node, as wide as the union of every fragment's fields. */
    interface WireTimelineNode {
      __typename: string;
      id: string;
      // PullRequestReview
      state?: string;
      body?: string;
      url?: string;
      submittedAt?: string;
      viewerCanUpdate?: boolean;
      author?: WireActor | null;
      comments?: { totalCount: number };
      // *Event (createdAt-bearing)
      createdAt?: string;
      actor?: WireActor | null;
      // ReviewDismissedEvent
      dismissalMessage?: string | null;
      // Review(Request|RequestRemoved)Event
      requestedReviewer?: WireActorOrTeam | null;
      // PullRequestCommit
      commit?: WireCommit;
      // HeadRefForcePushedEvent
      beforeCommit?: WireCommitRef | null;
      afterCommit?: WireCommitRef | null;
      // MergedEvent — `commit` is aliased `mergeCommit` in the query so it never
      // collides with `PullRequestCommit`'s own `commit` field above (same key
      // name, different shape: this one is oid/abbreviatedOid only).
      mergeRefName?: string;
      mergeCommit?: WireCommitRef | null;
      // RenamedTitleEvent
      previousTitle?: string;
      currentTitle?: string;
    }

    interface WireTimelinePage {
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              nodes: WireTimelineNode[];
            };
          };
        };
      };
    }

    // Every itemType this query asks for. Kept as one constant so the query
    // string and any future filtering agree by construction.
    const TIMELINE_ITEM_TYPES = [
      "PULL_REQUEST_REVIEW",
      "REVIEW_DISMISSED_EVENT",
      "REVIEW_REQUESTED_EVENT",
      "REVIEW_REQUEST_REMOVED_EVENT",
      "PULL_REQUEST_COMMIT",
      "HEAD_REF_FORCE_PUSHED_EVENT",
      "READY_FOR_REVIEW_EVENT",
      "CONVERT_TO_DRAFT_EVENT",
      "MERGED_EVENT",
      "CLOSED_EVENT",
      "REOPENED_EVENT",
      "RENAMED_TITLE_EVENT",
    ].join(",");

    // Same pageInfo-before-nodes ordering as THREADS_QUERY (see its comment
    // above): gh's --paginate follows the first complete pageInfo it finds, and
    // GraphQL preserves selection order, so pageInfo must be selected before
    // `nodes` for the outer `timelineItems` connection's cursor to be the one gh
    // follows.
    const TIMELINE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      timelineItems(first:100,after:$endCursor,itemTypes:[${TIMELINE_ITEM_TYPES}]){
        pageInfo{hasNextPage endCursor}
        nodes{
          __typename
          ... on PullRequestReview{
            id state body url submittedAt viewerCanUpdate author{login __typename url} comments{totalCount}
          }
          ... on ReviewDismissedEvent{
            id createdAt actor{login __typename url} dismissalMessage
          }
          ... on ReviewRequestedEvent{
            id createdAt actor{login __typename url} requestedReviewer{ ... on User{login} ... on Team{name} }
          }
          ... on ReviewRequestRemovedEvent{
            id createdAt actor{login __typename url} requestedReviewer{ ... on User{login} ... on Team{name} }
          }
          ... on PullRequestCommit{
            id commit{oid abbreviatedOid messageHeadline committedDate author{user{login} name}}
          }
          ... on HeadRefForcePushedEvent{
            id createdAt actor{login __typename url} beforeCommit{oid abbreviatedOid} afterCommit{oid abbreviatedOid}
          }
          ... on ReadyForReviewEvent{ id createdAt actor{login __typename url} }
          ... on ConvertToDraftEvent{ id createdAt actor{login __typename url} }
          ... on MergedEvent{ id createdAt actor{login __typename url} mergeRefName mergeCommit: commit{oid abbreviatedOid} }
          ... on ClosedEvent{ id createdAt actor{login __typename url} }
          ... on ReopenedEvent{ id createdAt actor{login __typename url} }
          ... on RenamedTitleEvent{ id createdAt actor{login __typename url} previousTitle currentTitle }
        }
      }
    }
  }
}`;

    /** `... on User{login} ... on Team{name}` resolved to one display string. */

    /**
     * Maps one non-commit timeline node to its typed event, or `undefined` for a
     * `__typename` this query didn't ask for (or a malformed node missing the
     * fields its own fragment guarantees) — skipped rather than thrown, so one
     * odd node can't sink the whole timeline.
     */
    const REVIEW_EVENT_STATES: readonly ReviewEventState[] = [
      "APPROVED",
      "CHANGES_REQUESTED",
      "COMMENTED",
      "DISMISSED",
    ];

    const isReviewEventState = (state: string): state is ReviewEventState =>
      (REVIEW_EVENT_STATES as readonly string[]).includes(state);

    const mapTimelineNode = (node: WireTimelineNode): TimelineEventPayload | undefined => {
      // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field, not our naming choice
      switch (node.__typename) {
        case "PullRequestReview": {
          if (!node.state || !node.submittedAt || !isReviewEventState(node.state)) return undefined;
          return {
            type: "review",
            id: node.id,
            at: node.submittedAt,
            actor: node.author?.login,
            ...actorBotFields(node.author),
            state: node.state,
            body: node.body ?? "",
            url: sanitizeCommentUrl(node.url ?? null, account.host().web),
            commentCount: node.comments?.totalCount ?? 0,
            ...(node.viewerCanUpdate !== undefined
              ? { viewerCanUpdate: node.viewerCanUpdate }
              : {}),
          };
        }
        case "ReviewDismissedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "review_dismissed",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            dismissalMessage: node.dismissalMessage ?? null,
          };
        case "ReviewRequestedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "review_requested",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            requestedReviewer: reviewerName(node.requestedReviewer),
          };
        case "ReviewRequestRemovedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "review_request_removed",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            requestedReviewer: reviewerName(node.requestedReviewer),
          };
        case "HeadRefForcePushedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "force_pushed",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            beforeCommit: node.beforeCommit
              ? { oid: node.beforeCommit.oid, short: node.beforeCommit.abbreviatedOid }
              : null,
            afterCommit: node.afterCommit
              ? { oid: node.afterCommit.oid, short: node.afterCommit.abbreviatedOid }
              : null,
          };
        case "ReadyForReviewEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "ready_for_review",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
          };
        case "ConvertToDraftEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "convert_to_draft",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
          };
        case "MergedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "merged",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            mergeRefName: node.mergeRefName ?? "",
            commit: node.mergeCommit
              ? { oid: node.mergeCommit.oid, short: node.mergeCommit.abbreviatedOid }
              : null,
          };
        case "ClosedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "closed",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
          };
        case "ReopenedEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "reopened",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
          };
        case "RenamedTitleEvent":
          if (!node.createdAt) return undefined;
          return {
            type: "renamed_title",
            id: node.id,
            at: node.createdAt,
            actor: node.actor?.login,
            ...actorBotFields(node.actor),
            previousTitle: node.previousTitle ?? "",
            currentTitle: node.currentTitle ?? "",
          };
        default:
          return undefined;
      }
    };

    /**
     * Collapses consecutive `PullRequestCommit` nodes into one `commits_pushed`
     * run — a 30-commit push should read as one row, not thirty. Non-commit
     * nodes map individually via `mapTimelineNode`, breaking any run they
     * interrupt. `at` is the run's LAST commit's `committedDate` (its
     * chronological position among the surrounding events); `id` is synthesized
     * from the first commit's oid, since a grouped run has no GitHub node id of
     * its own.
     */
    const groupTimelineNodes = (nodes: WireTimelineNode[]): TimelineEventPayload[] => {
      const events: TimelineEventPayload[] = [];
      let run: TimelineCommitEntry[] = [];
      const flushRun = (): void => {
        if (!run.length) return;
        events.push({
          type: "commits_pushed",
          // The oid alone is not unique: the same commit can head two runs (a
          // revert-and-re-push, or a commit that appears in the timeline twice),
          // which would collide as React keys. The run's ordinal disambiguates.
          id: `commits:${events.length}:${run[0]!.oid}`,
          at: run[run.length - 1]!.committedDate,
          commits: run,
        });
        run = [];
      };
      for (const node of nodes) {
        // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field, not our naming choice
        if (node.__typename === "PullRequestCommit") {
          if (node.commit) run.push(mapCommitEntry(node.commit));
          continue;
        }
        flushRun();
        const mapped = mapTimelineNode(node);
        if (mapped) events.push(mapped);
      }
      flushRun();
      return clampPushDates(events);
    };

    /**
     * Keeps a push run's `at` inside its neighbours' timestamps. A run's `at` is a
     * `committedDate`, which the commit's author fully controls
     * (`GIT_COMMITTER_DATE`) — a commit dated 2099 or 1970 would otherwise
     * relocate that row to the far end of the client's chronological merge, past
     * events it demonstrably happened between. GitHub's own timeline order is the
     * authority, so the date is clamped into the window its neighbours define
     * rather than trusted. A run at the very end has no upper neighbour, and being
     * last is exactly where it belongs, so its own date stands.
     */

    /** Every timeline event on the PR (see `TimelineEventPayload`), oldest first. */
    const listTimeline = async (
      repo: string,
      number: number,
      capabilities: ProviderCapabilities,
    ): Promise<TimelineEventPayload[]> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      // As the PR's provider supports it, before anything derives from it.
      const pages = narrowProviderData(
        await graphqlPages<WireTimelinePage["data"]>(lease, TIMELINE_QUERY, {
          owner,
          name,
          number,
        }),
        capabilities,
      );
      const nodes = pages.flatMap(
        (page) => page.data?.repository?.pullRequest?.timelineItems?.nodes ?? [],
      );
      return groupTimelineNodes(nodes);
    };

    const PENDING_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviews(states:[PENDING],first:1){nodes{id body}}
      id
    }
  }
}`;

    interface PendingPage {
      data: {
        repository: {
          pullRequest: { id?: string; reviews: { nodes: { id: string; body: string }[] } };
        };
      };
    }

    /**
     * The request behind the "since my last review" anchor:
     *
     * - `viewer{login}` rides along (no separate call, and nothing memoized — a
     *   `gh auth switch` under a running server is picked up on the next session
     *   build, which a process-global login cache silently got wrong);
     * - `states:` lists EVERY state except PENDING, which is exactly what
     *   `latestReviews` (the header's reviewer strip) excludes. DISMISSED is
     *   included on purpose: the scope answers "what changed since I last
     *   looked", and a reviewer whose review the author dismissed still read that
     *   commit — dropping it strands them precisely when the PR churned enough to
     *   warrant the dismissal;
     * - `last:100` is one PAGE, newest last — the viewer's session-open cost, not
     *   a hard cutoff. `pageInfo` rides along so a `since:` oid that names an
     *   older review's commit (not among these 100) can page further, on demand,
     *   only when one actually misses (`github.olderReviewCommits`, design §7).
     *   When a full page holds none of the viewer's reviews (a bot-heavy PR),
     *   `VIEWER_OWN_REVIEW_QUERY` asks for the viewer's newest one by author, as
     *   GitHub's own "changes since your last review" still finds it;
     * - `timelineItems` with base-change events ride along (design §4 step 5): the
     *   `createdAt` list feeds the subsequent check for whether the PR's base
     *   moved since the review;
     * - All authors' review commits appear: `since:` links' candidates (design §7).
     */
    const VIEWER_REVIEWS_PAGE = 100;

    const VIEWER_REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      baseRef{target{oid}}
      reviews(last:${VIEWER_REVIEWS_PAGE},states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){
        pageInfo{hasPreviousPage startCursor}
        nodes{state submittedAt viewerDidAuthor author{login} commit{oid}}
      }
      timelineItems(last:50,itemTypes:[BASE_REF_CHANGED_EVENT,BASE_REF_FORCE_PUSHED_EVENT]){
        nodes{__typename ... on BaseRefChangedEvent{createdAt previousRefName} ... on BaseRefForcePushedEvent{createdAt beforeCommit{oid}}}
      }
    }
  }
}`;

    const VIEWER_OWN_REVIEW_QUERY = `query($owner:String!,$name:String!,$number:Int!,$login:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviews(last:10,author:$login,states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){
        nodes{state submittedAt viewerDidAuthor author{login} commit{oid}}
      }
    }
  }
}`;

    interface ViewerReviewsPage {
      data: {
        viewer: { login: string };
        repository: {
          pullRequest: {
            baseRef?: { target: { oid: string } | null } | null;
            reviews: {
              pageInfo?: { hasPreviousPage: boolean; startCursor: string | null };
              nodes: {
                state: string;
                submittedAt: string | null;
                viewerDidAuthor: boolean;
                /** Absent (older fixtures) or null (a deleted user): not another of your logins. */
                author?: { login: string } | null;
                commit: { oid: string } | null;
              }[];
            };
            timelineItems?: {
              nodes: ({
                __typename?: string;
                createdAt?: string;
                previousRefName?: string;
                beforeCommit?: { oid: string } | null;
              } | null)[];
            };
          };
        };
      };
    }

    type ViewerReviewNode =
      ViewerReviewsPage["data"]["repository"]["pullRequest"]["reviews"]["nodes"][number];

    interface ViewerOwnReviewPage {
      data: { repository: { pullRequest: { reviews: { nodes: ViewerReviewNode[] } } } };
    }

    /**
     * The newest review that names a commit and is the viewer's own, or by one of `others` (the
     * user's other logins, spec §4), or null. `by` names the author only for an `others` match.
     */
    const newestViewerReview = (
      nodes: readonly ViewerReviewNode[],
      others: readonly string[],
    ): LastOwnReview | null => {
      let review: LastOwnReview | null = null;
      for (const node of nodes) {
        const author = node.author?.login;
        const by = node.viewerDidAuthor
          ? undefined
          : author !== undefined && others.some((login) => sameLogin(login, author))
            ? author
            : null;
        if (
          by !== null &&
          node.commit?.oid &&
          node.submittedAt &&
          (!review || Date.parse(node.submittedAt) > Date.parse(review.submittedAt))
        ) {
          review = {
            oid: node.commit.oid,
            submittedAt: node.submittedAt,
            state: node.state,
            ...(by === undefined ? {} : { by }),
          };
        }
      }
      return review;
    };

    /** One page of `reviews`, newest last — `github.olderReviewCommits`'s answer. */

    /**
     * One page further back than `viewerLastReview`'s first page (or a previous
     * call to this), for a `since:` oid that misses against the reviews already
     * known (design 2026-09-24 §7). `before` is the previous page's
     * `reviewCommitsBefore` — always a page this session has not seen, since the
     * cursor only ever moves backward (older).
     */
    const OLDER_REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviews(last:100,before:$before,states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){
        pageInfo{hasPreviousPage startCursor}
        nodes{submittedAt commit{oid}}
      }
    }
  }
}`;

    interface OlderReviewsPage {
      data: {
        repository: {
          pullRequest: {
            reviews: {
              pageInfo?: { hasPreviousPage: boolean; startCursor: string | null };
              nodes: { submittedAt: string | null; commit: { oid: string } | null }[];
            };
          };
        };
      };
    }

    /**
     * Pages one page further back than the reviews `viewerLastReview` already
     * knows about, for a `since:` oid that names an older review's commit
     * (design 2026-09-24 §7) — `ensureSinceForRequest` (requestScopes.ts) calls this
     * only when an oid misses and a page is known to remain (`reviewCommitsBefore`).
     */
    const olderReviewCommits = async (
      repo: string,
      number: number,
      before: string,
    ): Promise<OlderReviewCommitsPage> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const page = await graphql<OlderReviewsPage["data"]>(lease, OLDER_REVIEWS_QUERY, {
        owner,
        name,
        number,
        before,
      });
      const reviews = page.data.repository.pullRequest.reviews;
      const commits = [
        ...new Set(
          reviews.nodes.flatMap((node) =>
            node.submittedAt && node.commit?.oid ? [node.commit.oid] : [],
          ),
        ),
      ];
      const info = reviews.pageInfo;
      return { commits, before: info?.hasPreviousPage ? (info.startCursor ?? null) : null };
    };

    /** The viewer's newest submitted review on a PR, as GitHub reports it. */

    /**
     * The viewer's most recent submitted review on `repo#number`, or null when
     * they have never submitted one.
     *
     * The query's own list is the ONLY source. `latestReviews` (the header's
     * reviewer strip, already fetched by `gh pr view`) looks like a cheaper seed
     * but can never anchor anything: gh does not select the review's commit, so
     * every entry reports `commit: { oid: "" }` (verified live, gh 2.101). Seeding
     * from it anchored the scope on an empty oid — no PR commit — whenever the
     * viewer wasn't the PR author, turning "since my review" into the whole PR.
     * It also omits the PR author's own self-reviews entirely, which the query
     * includes. The newest `submittedAt` wins rather than list position, which
     * survives a review created early and submitted late.
     *
     * `others`: the user's other logins (spec §4, "you" means all your identities). Their reviews
     * count too, read from the same page through each node's `author`; the viewer's own login is
     * never among them. Empty with one identity, which is today's lookup exactly.
     */
    const viewerLastReview = async (
      repo: string,
      number: number,
      requested: readonly string[] = [],
    ): Promise<ReviewHistory> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const page = await graphql<ViewerReviewsPage["data"]>(lease, VIEWER_REVIEWS_QUERY, {
        owner,
        name,
        number,
      });
      const login = page.data.viewer.login;
      account.observeLogin(lease, { login });
      const others = requested.filter((other) => !sameLogin(other, login));
      const nodes = page.data.repository.pullRequest.reviews.nodes;
      let review = newestViewerReview(nodes, others);
      if (!review && nodes.length >= VIEWER_REVIEWS_PAGE) {
        // Ten, not one: the newest may name no commit, as on the first page. One query per
        // login: the viewer's, then each other login's (none with one identity).
        // The viewer's own page failing keeps the login the first call already has, and no review:
        // a partial answer could name an older review than the one a failed read would have found.
        // Another login's page failing only drops that login: an older baseline of the viewer's own
        // shows more, never hides unreviewed changes, and the next read corrects it.
        const settled = await Promise.allSettled(
          [login, ...others].map((author) =>
            graphql<ViewerOwnReviewPage["data"]>(lease, VIEWER_OWN_REVIEW_QUERY, {
              owner,
              name,
              number,
              login: author,
            }),
          ),
        );
        review =
          settled[0]?.status === "fulfilled"
            ? newestViewerReview(
                settled.flatMap((own) =>
                  own.status === "fulfilled"
                    ? own.value.data.repository.pullRequest.reviews.nodes
                    : [],
                ),
                others,
              )
            : null;
      }
      const reviewCommits = [
        ...new Set(
          nodes.flatMap((node) => (node.submittedAt && node.commit?.oid ? [node.commit.oid] : [])),
        ),
      ];
      const pull = page.data.repository.pullRequest;
      const baseChanges = (pull.timelineItems?.nodes ?? []).flatMap((node): BaseChange[] => {
        if (!node?.createdAt) return [];
        // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field
        if (node.__typename === "BaseRefChangedEvent" && node.previousRefName) {
          return [{ kind: "retarget", at: node.createdAt, previousRefName: node.previousRefName }];
        }
        // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field
        if (node.__typename === "BaseRefChangedEvent" && !node.previousRefName) {
          return [{ kind: "force-push", at: node.createdAt, before: null }];
        }
        // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field
        if (node.__typename === "BaseRefForcePushedEvent") {
          return [
            { kind: "force-push", at: node.createdAt, before: node.beforeCommit?.oid ?? null },
          ];
        }
        return [];
      });
      const baseTip = pull.baseRef?.target?.oid ?? null;
      const reviewsInfo = page.data.repository.pullRequest.reviews.pageInfo;
      const reviewCommitsBefore = reviewsInfo?.hasPreviousPage
        ? (reviewsInfo.startCursor ?? null)
        : null;
      return {
        login,
        review,
        reviewCommits,
        reviewCommitsBefore,
        baseChanges,
        baseTip,
      };
    };

    /**
     * The viewer's PENDING review, or null. Pending reviews are only visible to
     * their author, so `reviews(states:[PENDING])` can only ever return ours.
     */
    /**
     * The viewer's pending review on pull request `changeId`, read at its address
     * `repo`/`number`. A pending review there is answered only when the pull request at that
     * address is `changeId`: one on another pull request now at the address is never joined
     * (`PendingReviewElsewhereError`).
     */
    const getPendingReview = async (
      repo: string,
      number: number,
      changeId: string,
    ): Promise<PendingReviewPayload | null> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const page = await graphql<PendingPage["data"]>(lease, PENDING_QUERY, {
        owner,
        name,
        number,
      });
      const atAddress = page.data.repository.pullRequest;
      const pending = atAddress.reviews.nodes[0] ?? null;
      if (pending && atAddress.id !== changeId) {
        throw new PendingReviewElsewhereError(repo, number);
      }
      return pending;
    };

    /**
     * Starts a pending review (no event) on the PR; returns it. `body`, when
     * non-empty, is set at creation — which matters: GitHub refuses to edit the
     * body of a review created without one ("Could not edit a review with a
     * missing body", verified live), so creating with the body is the only way
     * to make it editable later.
     */
    const createPendingReview = async (
      pullRequestId: string,
      body?: string,
    ): Promise<PendingReviewPayload> => {
      const lease = await getLease();
      const result = await graphql<{
        addPullRequestReview: { pullRequestReview: { id: string; body: string } };
      }>(
        lease,
        `
          mutation ($pullRequestId: ID!, $body: String) {
            addPullRequestReview(input: { pullRequestId: $pullRequestId, body: $body }) {
              pullRequestReview {
                id
                body
              }
            }
          }
        `,
        { pullRequestId, ...(body ? { body } : {}) },
        { write: true },
      );
      return result.data.addPullRequestReview.pullRequestReview;
    };

    /** Discards a pending review, its comments included. */
    const deletePendingReview = async (reviewId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($reviewId: ID!) {
            deletePullRequestReview(input: { pullRequestReviewId: $reviewId }) {
              pullRequestReview {
                id
              }
            }
          }
        `,
        { reviewId },
        { write: true },
      );
    };

    /** Sets the pending review's overall body. */
    const updatePendingReviewBody = async (reviewId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($reviewId: ID!, $body: String!) {
            updatePullRequestReview(input: { pullRequestReviewId: $reviewId, body: $body }) {
              pullRequestReview {
                id
              }
            }
          }
        `,
        { reviewId, body },
        { write: true },
      );
    };

    /** Submits the pending review with a verdict; returns its final state and URL. */
    const submitPendingReview = async (
      reviewId: string,
      event: SubmitEvent,
      body?: string,
    ): Promise<{ state: string; url: string }> => {
      const lease = await getLease();
      const result = await graphql<{
        submitPullRequestReview: { pullRequestReview: { state: string; url: string } };
      }>(
        lease,
        `
          mutation ($reviewId: ID!, $event: PullRequestReviewEvent!, $body: String) {
            submitPullRequestReview(
              input: { pullRequestReviewId: $reviewId, event: $event, body: $body }
            ) {
              pullRequestReview {
                state
                url
              }
            }
          }
        `,
        { reviewId, event, ...(body !== undefined ? { body } : {}) },
        { write: true },
      );
      return result.data.submitPullRequestReview.pullRequestReview;
    };

    /**
     * One thread for the bulk-migration mutation below — `DraftPullRequestReviewThread`
     * (verified via introspection) has NO `subjectType` field, unlike
     * `AddPullRequestReviewThreadInput`; legacy drafts predate file-level
     * comments anyway, so this bulk path only ever carries LINE threads.
     */

    /**
     * Creates a pending review with its body AND all of `threads` in ONE
     * mutation (`AddPullRequestReviewInput.threads`, verified live). Atomic:
     * a failure posts nothing, which is what makes the local-draft migration
     * retry-safe when no pending review exists yet.
     */
    const createPendingReviewWithThreads = async (
      pullRequestId: string,
      body: string,
      threads: DraftReviewThreadInput[],
    ): Promise<PendingReviewPayload> => {
      const lease = await getLease();
      const result = await graphql<{
        addPullRequestReview: { pullRequestReview: { id: string; body: string } };
      }>(
        lease,
        `
          mutation ($input: AddPullRequestReviewInput!) {
            addPullRequestReview(input: $input) {
              pullRequestReview {
                id
                body
              }
            }
          }
        `,
        { input: { pullRequestId, ...(body ? { body } : {}), threads } },
        { write: true },
      );
      return result.data.addPullRequestReview.pullRequestReview;
    };

    /**
     * GitHub's refusal of a line comment on a line outside its diff hunks (a
     * changed line or the 3 lines around one). github.com and GitHub Mobile can
     * comment on any line of a changed file, but no public API can (verified live
     * 2026-09-24 against every create path; GitHub's changelog: "API support is
     * currently limited"). purr asks anyway and names the refusal from GitHub's
     * answer rather than predicting it, so the day GitHub's API takes these lines
     * purr does too. The three shapes: GraphQL `addPullRequestReviewThread` →
     * `thread: null`; `addPullRequestReview` threads → "Line could not be
     * resolved"; REST create-comment → 422 `pull_request_review_thread.line`
     * "could not be resolved".
     */

    /** Rethrows GitHub's "could not be resolved" as a `LineOutsideDiffError`. */
    const refusingOutsideDiff =
      (input: { side: Side; line: number }) =>
      (error: unknown): never => {
        throw isLineUnresolvedError(error) ? lineOutsideDiff(input) : error;
      };

    /**
     * Starts the viewer's pending review WITH its first LINE thread (and its
     * overall `body`, when given), in one mutation: a line GitHub refuses then
     * leaves no empty pending review behind (which would also withhold "Add
     * single comment" until discarded). Returns the review's id.
     */
    const createPendingReviewWithThread = async (
      pullRequestId: string,
      input: AddReviewThreadInput & { subjectType: "LINE" },
      body = "",
    ): Promise<string> => {
      const { path, line, side, startLine, startSide } = input;
      const thread: DraftReviewThreadInput = {
        path,
        line,
        side,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(startSide !== undefined ? { startSide } : {}),
        body: input.body,
      };
      const review = await createPendingReviewWithThreads(pullRequestId, body, [thread]).catch(
        refusingOutsideDiff(input),
      );
      return review.id;
    };

    /**
     * A new thread joining the given pending review: either a (possibly
     * multi-line) LINE thread, or a whole-file FILE thread (no line/side at
     * all — GitHub's `subjectType: FILE`, verified live via introspection of
     * `AddPullRequestReviewThreadInput`/`PullRequestReviewThreadSubjectType`).
     */

    /**
     * Opens a new review thread attached to the pending review. For a LINE
     * thread, `startLine`/`startSide`, when given, make it a multi-line thread
     * ending at `line`. For a FILE thread, `line`/`side`/`startLine`/`startSide`
     * are omitted — GitHub anchors the thread to the whole file.
     *
     * A line GitHub can't place, or a path outside the PR, is NOT an
     * `errors[]` entry: GitHub answers HTTP 200 with `thread: null` (verified
     * live 2026-09-24), so the refusal is raised here.
     */
    const addReviewThread = async (
      reviewId: string,
      input: AddReviewThreadInput,
    ): Promise<string> => {
      const { path, body } = input;
      const lease = await getLease();
      const variables =
        input.subjectType === "FILE"
          ? { reviewId, path, body, subjectType: "FILE" }
          : {
              reviewId,
              path,
              line: input.line,
              side: input.side,
              ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
              ...(input.startSide !== undefined ? { startSide: input.startSide } : {}),
              body,
            };
      const result = await graphql<{
        addPullRequestReviewThread: { thread: { id: string } | null };
      }>(
        lease,
        `
          mutation (
            $reviewId: ID!
            $path: String!
            $line: Int
            $side: DiffSide
            $startLine: Int
            $startSide: DiffSide
            $body: String!
            $subjectType: PullRequestReviewThreadSubjectType
          ) {
            addPullRequestReviewThread(
              input: {
                pullRequestReviewId: $reviewId
                path: $path
                line: $line
                side: $side
                startLine: $startLine
                startSide: $startSide
                body: $body
                subjectType: $subjectType
              }
            ) {
              thread {
                id
              }
            }
          }
        `,
        variables,
        { write: true },
      );
      if (!result.data?.addPullRequestReviewThread) {
        throw new Error("unexpected answer from GitHub");
      }
      const thread = result.data.addPullRequestReviewThread.thread;
      if (thread === null) {
        mutationNotApplied();
        if (input.subjectType === "LINE") throw lineOutsideDiff(input);
        throw new Error(
          `GitHub didn't accept a comment on ${path}: it isn't one of this pull request's files.`,
        );
      }
      return thread.id;
    };

    /**
     * A new single comment, never part of a pending review: either a
     * (possibly multi-line) LINE comment, or a whole-file FILE one. REST's
     * create-review-comment takes `subject_type: "line" | "file"` (lowercase,
     * verified via GitHub's REST API docs) with `line` "required unless using
     * subject_type:file" — so a FILE single comment omits line/side/start_line/
     * start_side entirely, same shape as the GraphQL `AddReviewThreadInput` FILE
     * branch above.
     */

    /** The REST "create a review comment" response fields purr actually uses. */
    interface RestReviewComment {
      node_id: string;
    }

    /**
     * Posts ONE review comment immediately, matching github.com's "Add single
     * comment" button: GraphQL's `addPullRequestReviewThread` only ever joins a
     * pending review, so there is no GraphQL equivalent — REST's `POST
     * .../pulls/{number}/comments` is the one API that creates and submits a
     * one-comment review in a single call. Only while the viewer has NO pending
     * review: with one open, GitHub answers 422 "user_id can only have one
     * pending review per pull request" (verified live 2026-09-23, at head too) —
     * which is why github.com hides the button then, and purr's composers
     * withhold it. `commitId` anchors the comment the same way `line`/`side` do
     * in the GraphQL path: the head oid the diff was shown against when the
     * comment was drafted, or an earlier PR commit (src/commitAnchor.ts).
     */
    const createSingleComment = async (
      target: PrTarget,
      commitId: string,
      input: CreateSingleCommentInput,
    ): Promise<string> => {
      const lease = await getLease();
      const location = await resolvePrLocation(lease, target.pullRequestId);
      const { owner, name } = splitRepo(location.repo);
      const bodyJson: Record<string, unknown> = {
        body: input.body,
        commit_id: commitId,
        path: input.path,
      };
      if (input.subjectType === "FILE") {
        bodyJson.subject_type = "file";
      } else {
        bodyJson.line = input.line;
        bodyJson.side = input.side;
        if (input.startLine !== undefined) {
          bodyJson.start_line = input.startLine;
          bodyJson.start_side = input.startSide ?? input.side;
        }
      }
      const result = await rest<RestReviewComment>(lease, {
        method: "POST",
        endpoint: "rest",
        write: true,
        path: `/repos/${owner}/${name}/pulls/${location.number}/comments`,
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(bodyJson),
      }).catch((error: unknown) => {
        if (input.subjectType === "LINE") refusingOutsideDiff(input)(error);
        throw error;
      });
      return result.json.node_id;
    };

    /** A LINE comment's anchor, as REST's review endpoints spell it. */

    /**
     * Starts the viewer's pending review AT `commitId` (an earlier PR commit)
     * holding one LINE comment — REST create-review with no `event`. The one
     * way to put a multi-line comment at an earlier commit into a review
     * (verified live), but only while the viewer has NO pending review: GitHub
     * answers 422 "User can only have one pending review per pull request"
     * otherwise. `line`/`side` are numbered in the base...commit diff.
     */
    const createPendingReviewAtCommit = async (
      target: PrTarget,
      commitId: string,
      input: CreateSingleCommentInput & { subjectType: "LINE" },
    ): Promise<string> => {
      const lease = await getLease();
      const location = await resolvePrLocation(lease, target.pullRequestId);
      const { owner, name } = splitRepo(location.repo);
      const review = await rest<{ node_id: string }>(lease, {
        method: "POST",
        endpoint: "rest",
        write: true,
        path: `/repos/${owner}/${name}/pulls/${location.number}/reviews`,
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commit_id: commitId,
          comments: [restLineComment(input)],
        }),
      });
      return review.json.node_id;
    };

    /**
     * Adds one single-line comment at an earlier PR commit to an EXISTING
     * pending review. `addPullRequestReviewThread` has no commit (it always
     * anchors at head, even inside a review started at an older commit — verified
     * live), so this is the deprecated `addPullRequestReviewComment`, which takes
     * `commitOID` plus a diff `position` in base...commit (see
     * `commitAnchor.diffPosition`). Returns the comment's id and GitHub's
     * `diffHunk`, which the caller checks really ends on the intended line.
     */
    const addReviewCommentAtCommit = async (
      reviewId: string,
      input: { commitId: string; path: string; position: number; body: string },
    ): Promise<{ id: string; diffHunk: string }> => {
      const lease = await getLease();
      const result = await graphql<{
        addPullRequestReviewComment: { comment: { id: string; diffHunk: string } };
      }>(
        lease,
        `
          mutation (
            $reviewId: ID!
            $commitId: GitObjectID!
            $path: String!
            $position: Int!
            $body: String!
          ) {
            addPullRequestReviewComment(
              input: {
                pullRequestReviewId: $reviewId
                commitOID: $commitId
                path: $path
                position: $position
                body: $body
              }
            ) {
              comment {
                id
                diffHunk
              }
            }
          }
        `,
        {
          reviewId,
          commitId: input.commitId,
          path: input.path,
          position: input.position,
          body: input.body,
        },
        { write: true },
      );
      return result.data.addPullRequestReviewComment.comment;
    };

    /** Edits one review comment (pending or published, where permitted). */
    const updateReviewComment = async (commentId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($commentId: ID!, $body: String!) {
            updatePullRequestReviewComment(
              input: { pullRequestReviewCommentId: $commentId, body: $body }
            ) {
              pullRequestReviewComment {
                id
              }
            }
          }
        `,
        { commentId, body },
        { write: true },
      );
    };

    /** Deletes one review comment. */
    const deleteReviewComment = async (commentId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($commentId: ID!) {
            deletePullRequestReviewComment(input: { id: $commentId }) {
              clientMutationId
            }
          }
        `,
        { commentId },
        { write: true },
      );
    };

    /**
     * Replies to a review thread. GitHub's own semantics apply (verified live):
     * with a pending review open the reply joins it (state PENDING); without
     * one it posts immediately as a single-comment COMMENTED review.
     */
    const replyToThread = async (threadId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($threadId: ID!, $body: String!) {
            addPullRequestReviewThreadReply(
              input: { pullRequestReviewThreadId: $threadId, body: $body }
            ) {
              comment {
                id
              }
            }
          }
        `,
        { threadId, body },
        { write: true },
      );
    };

    const resolveReviewThread = async (threadId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($threadId: ID!) {
            resolveReviewThread(input: { threadId: $threadId }) {
              thread {
                id
                isResolved
              }
            }
          }
        `,
        { threadId },
        { write: true },
      );
    };

    const unresolveReviewThread = async (threadId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($threadId: ID!) {
            unresolveReviewThread(input: { threadId: $threadId }) {
              thread {
                id
                isResolved
              }
            }
          }
        `,
        { threadId },
        { write: true },
      );
    };

    interface UserIdPage {
      data: { user: { id: string } | null };
    }

    /**
     * Resolves a login to its GitHub user node id — the shared first half of
     * every mutation below that GitHub only accepts a node id for (reviewers,
     * assignees), since `gh pr view --json` never surfaces one for a login (see
     * `GhReviewRequest`). A second GraphQL round trip: GraphQL has no
     * way to feed one request's query result into that SAME request's mutation
     * variables.
     */
    const resolveUserId = async (login: string): Promise<string> => {
      const lease = await getLease();
      const page = await graphql<UserIdPage["data"]>(
        lease,
        `
          query ($login: String!) {
            user(login: $login) {
              id
            }
          }
        `,
        {
          login,
        },
      );
      const userId = page.data?.user?.id;
      // `user(login:)` only ever resolves GitHub's `User` type — never a Bot,
      // Mannequin, or Organization, even though all three can be legitimate
      // @-mention/participant candidates the picker offers (a PR frequently has
      // a bot commenter, e.g. `dependabot[bot]` or a Copilot review bot — see
      // `mentionParticipants` in engine.ts, which has no type info to filter
      // those out client-side without an extra GraphQL call per candidate). A null
      // answer here is therefore ambiguous between "no such login at all" and
      // "exists, but isn't a User" — the message below covers both honestly
      // rather than claiming a specific cause it can't actually distinguish.
      if (!userId) {
        throw new Error(
          `no such GitHub user: ${login} (bots, apps, and organizations can't be requested as reviewers/assignees this way)`,
        );
      }
      return userId;
    };

    /**
     * Requests a review from `login` on the given PR — adding a brand-new
     * reviewer and re-requesting one who already reviewed are, to GitHub's API,
     * the exact same mutation (this is what the header's re-request button AND
     * the reviewer popover's "Add reviewer…" row both call). `union: true` ADDS
     * to the existing set of requested reviewers rather than replacing it, so
     * asking one more reviewer (or re-asking a stale one) never silently
     * un-requests everyone else still pending.
     */

    /**
     * Reads the pull request's current body description.
     */
    /** The node id of the pull request review thread `threadId` is on; null when it names none. */
    const reviewThreadPullRequest = async (threadId: string): Promise<string | null> => {
      const lease = await getLease();
      const response = await graphql<{
        node?: { pullRequest?: { id?: string } | null } | null;
      }>(
        lease,
        `
          query ReviewThreadPullRequest($id: ID!) {
            node(id: $id) {
              ... on PullRequestReviewThread {
                pullRequest {
                  id
                }
              }
            }
          }
        `,
        { id: threadId },
      );
      return response.data?.node?.pullRequest?.id ?? null;
    };

    const getPullRequestBody = async (pullRequestId: string): Promise<string> => {
      const lease = await getLease();
      const response = await graphql<{
        node?: {
          body?: string;
        } | null;
      }>(
        lease,
        `
          query PullRequestBody($id: ID!) {
            node(id: $id) {
              ... on PullRequest {
                body
              }
            }
          }
        `,
        { id: pullRequestId },
      );
      const body = response.data?.node?.body;
      if (typeof body !== "string") {
        throw new Error(`Pull request ${pullRequestId} has no readable body`);
      }
      return body;
    };

    /** The current body of a conversation comment, review comment or review, by node id. */
    const commentBody = async (id: string): Promise<string> => {
      const lease = await getLease();
      const response = await graphql<{ node?: { body?: string } | null }>(
        lease,
        `
          query PurrCommentBody($id: ID!) {
            node(id: $id) {
              ... on IssueComment {
                body
              }
              ... on PullRequestReviewComment {
                body
              }
              ... on PullRequestReview {
                body
              }
            }
          }
        `,
        { id },
      );
      const body = response.data?.node?.body;
      if (typeof body !== "string") throw new Error(`Comment ${id} has no readable body`);
      return body;
    };

    /**
     * Updates the pull request's body description.
     */
    const updatePullRequestBody = async (pullRequestId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: UpdatePullRequestInput!) {
            updatePullRequest(input: $input) {
              pullRequest {
                id
                body
              }
            }
          }
        `,
        { input: { pullRequestId, body } },
        { write: true },
      );
    };

    /** Marks a draft pull request ready for review. */
    const markPullRequestReadyForReview = async (pullRequestId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: MarkPullRequestReadyForReviewInput!) {
            markPullRequestReadyForReview(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { pullRequestId } },
        { write: true },
      );
    };

    /** Converts an open pull request back to a draft. */
    const convertPullRequestToDraft = async (pullRequestId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: ConvertPullRequestToDraftInput!) {
            convertPullRequestToDraft(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { pullRequestId } },
        { write: true },
      );
    };

    /** Closes an open pull request, unmerged. */
    const closePullRequest = async (pullRequestId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: ClosePullRequestInput!) {
            closePullRequest(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { pullRequestId } },
        { write: true },
      );
    };

    /** Reopens a closed pull request. GitHub refuses one whose head branch is gone. */
    const reopenPullRequest = async (pullRequestId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: ReopenPullRequestInput!) {
            reopenPullRequest(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { pullRequestId } },
        { write: true },
      );
    };

    const requestReview = async (pullRequestId: string, login: string): Promise<void> => {
      const userId = await resolveUserId(login);
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: RequestReviewsInput!) {
            requestReviews(input: $input) {
              pullRequest {
                id
              }
            }
          }
        `,
        { input: { pullRequestId, userIds: [userId], union: true } },
        { write: true },
      );
    };

    /**
     * Removes one PENDING review request (never a submitted review — GitHub has
     * no API to un-submit one, see `ReviewStatusPill.tsx`'s doc on the honest UI
     * this implies). REST's `DELETE .../requested_reviewers`, not GraphQL's
     * `requestReviews(union:false)`: `union:false` REPLACES the entire
     * requested-reviewer set with exactly the login list given, which means
     * removing ONE reviewer would first require reading the current pending set
     * and re-sending it minus the target — a read-then-write race against any
     * OTHER concurrent add/remove on the same PR (two people editing the
     * reviewer list from two tabs could clobber each other's change). REST's
     * delete takes the target login directly and removes only that one,
     * atomically, server-side — no read-then-write, no race.
     */
    const removeReviewRequest = async (target: PrTarget, login: string): Promise<void> => {
      const lease = await getLease();
      const location = await resolvePrLocation(lease, target.pullRequestId);
      const { owner, name } = splitRepo(location.repo);
      await rest(lease, {
        method: "DELETE",
        endpoint: "rest",
        write: true,
        path: `/repos/${owner}/${name}/pulls/${location.number}/requested_reviewers`,
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({ reviewers: [login] }),
      });
    };

    /**
     * Assigns `login` to the PR — reviewers and assignees are independent
     * GitHub concepts (this never touches `reviewRequests`/`latestReviews`).
     * `assigneeIds` is plural in GitHub's schema, but purr's UI adds one login
     * at a time (the typeahead accepts a single pick), so this always sends a
     * one-element array.
     */
    const addAssignee = async (assignableId: string, login: string): Promise<void> => {
      const userId = await resolveUserId(login);
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: AddAssigneesToAssignableInput!) {
            addAssigneesToAssignable(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { assignableId, assigneeIds: [userId] } },
        { write: true },
      );
    };

    /** Unassigns `login` from the PR — the mirror of `addAssignee`. */
    const removeAssignee = async (assignableId: string, login: string): Promise<void> => {
      const userId = await resolveUserId(login);
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: RemoveAssigneesFromAssignableInput!) {
            removeAssigneesFromAssignable(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { assignableId, assigneeIds: [userId] } },
        { write: true },
      );
    };

    /**
     * One PR commit's raw check-rollup contexts, exactly the same wire shape
     * `statusCheckRollup` already uses (see `GhRollupItem`) — so
     * `checks.computeChecksRollup` normalizes a commit's own checks with the
     * IDENTICAL logic already tested for the header's chip, no second
     * "what counts as failing" decision to keep in sync.
     */
    const COMMIT_CHECK_CONTEXT_FIELDS = `__typename
                  ... on CheckRun{ name conclusion status detailsUrl startedAt completedAt checkSuite{ workflowRun{ workflow{ name } } } }
                  ... on StatusContext{ context state targetUrl createdAt }`;

    interface CommitChecksContextConnection {
      nodes: GhRollupItem[];
      pageInfo?: WirePageInfo;
    }

    interface CommitChecksNode {
      commit: {
        id: string;
        oid: string;
        statusCheckRollup: { contexts: CommitChecksContextConnection } | null;
      };
    }

    interface CommitChecksPage {
      data: {
        repository: {
          pullRequest: {
            commits: {
              pageInfo?: WirePageInfo;
              nodes: CommitChecksNode[];
            };
          };
        };
      };
    }

    interface CommitContextsPage {
      data: {
        node: {
          statusCheckRollup: {
            contexts: CommitChecksContextConnection;
          } | null;
        } | null;
      };
    }

    /**
     * Commits page by `$endCursor` and contexts by `COMMIT_CONTEXTS_QUERY` on
     * the commit's node `id` — see `github.commitChecksRollups`'s doc. GitHub's
     * `... on CheckRun`/`... on StatusContext` fragments land on the exact same
     * field names `statusCheckRollup`'s flattened `gh pr view --json` shape
     * already uses, so `GhRollupItem`/`normalizeCheck` need no
     * per-commit variant.
     */
    const COMMIT_CHECKS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      commits(first:100,after:$endCursor){
        pageInfo{hasNextPage endCursor}
        nodes{
          commit{
            id
            oid
            statusCheckRollup{
              contexts(first:100){
                nodes{
                  ${COMMIT_CHECK_CONTEXT_FIELDS}
                }
                pageInfo{hasNextPage endCursor}
              }
            }
          }
        }
      }
    }
  }
}`;

    const COMMIT_CONTEXTS_QUERY = `query($commitId:ID!,$endCursor:String!){
  node(id:$commitId){
    ... on Commit{
      statusCheckRollup{
        contexts(first:100,after:$endCursor){
          nodes{
            ${COMMIT_CHECK_CONTEXT_FIELDS}
          }
          pageInfo{hasNextPage endCursor}
        }
      }
    }
  }
}`;

    /**
     * Every commit's own CI-checks rollup, keyed by oid — one extra GraphQL call
     * on the session build path (`firstPageOnly: true`, see `review.attachCommitChecks`),
     * with any remaining commit pages or per-commit context pages drained in the
     * background once the session is served. Deliberately NOT on the 60s poller
     * once runs settle: per-commit history barely changes once a commit is in
     * the PR. A commit with no CI at all maps to `null` (GitHub returns
     * `statusCheckRollup: null`, not an empty list, when nothing ever ran) —
     * the rail renders nothing for it, same as a commit whose lookup failed.
     */
    const drainCommitChecksRollups = async (
      repo: string,
      number: number,
      firstPage: ReadonlyMap<string, readonly GhRollupItem[] | null>,
      cursor: CommitChecksCursor,
    ): Promise<Map<string, GhRollupItem[] | null>> => {
      const { owner, name } = splitRepo(repo);
      const merged = new Map<string, GhRollupItem[] | null>();
      for (const [oid, items] of firstPage) {
        merged.set(oid, items ? [...items] : null);
      }
      const drainCommitContexts = async (
        oid: string,
        commitId: string,
        initialCursor: string,
      ): Promise<void> => {
        let ctxCursor: string | null = initialCursor;
        while (ctxCursor) {
          const currentLease = await getLease();
          const page: { data: CommitContextsPage["data"] } = await graphql<
            CommitContextsPage["data"]
          >(currentLease, COMMIT_CONTEXTS_QUERY, { commitId, endCursor: ctxCursor });
          const contexts: CommitChecksContextConnection | undefined =
            page.data?.node?.statusCheckRollup?.contexts;
          if (!contexts) break;
          const existing = merged.get(oid) ?? [];
          existing.push(...contexts.nodes.map(flattenRollupItem));
          merged.set(oid, existing);
          ctxCursor = contexts.pageInfo?.hasNextPage ? (contexts.pageInfo.endCursor ?? null) : null;
        }
      };
      for (const pending of cursor.pendingContexts) {
        await drainCommitContexts(pending.oid, pending.commitId, pending.endCursor);
      }
      let commitCursor: string | null = cursor.commitsEndCursor;
      while (commitCursor) {
        const currentLease = await getLease();
        const page: { data: CommitChecksPage["data"] } = await graphql<CommitChecksPage["data"]>(
          currentLease,
          COMMIT_CHECKS_QUERY,
          {
            owner,
            name,
            number,
            endCursor: commitCursor,
          },
        );
        const conn = page.data?.repository?.pullRequest?.commits;
        for (const node of conn?.nodes ?? []) {
          const rollup = node.commit.statusCheckRollup;
          merged.set(node.commit.oid, rollup ? rollup.contexts.nodes.map(flattenRollupItem) : null);
          const ctxPageInfo = rollup?.contexts.pageInfo;
          if (node.commit.id && ctxPageInfo?.hasNextPage && ctxPageInfo.endCursor) {
            await drainCommitContexts(node.commit.oid, node.commit.id, ctxPageInfo.endCursor);
          }
        }
        commitCursor = conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null;
      }
      return merged;
    };

    function commitChecksRollups(
      repo: string,
      number: number,
      options: { firstPageOnly: true },
    ): Promise<GhCommitChecksFirstPage>;
    function commitChecksRollups(
      repo: string,
      number: number,
      options?: { firstPageOnly?: false },
    ): Promise<Map<string, GhRollupItem[] | null>>;
    async function commitChecksRollups(
      repo: string,
      number: number,
      options?: { firstPageOnly?: boolean },
    ): Promise<GhCommitChecksFirstPage | Map<string, GhRollupItem[] | null>> {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const firstPage = await graphql<CommitChecksPage["data"]>(lease, COMMIT_CHECKS_QUERY, {
        owner,
        name,
        number,
      });
      const commitsConn = firstPage.data?.repository?.pullRequest?.commits;
      const firstNodes = commitsConn?.nodes ?? [];
      const map = new Map<string, GhRollupItem[] | null>();
      const pendingContexts: { oid: string; commitId: string; endCursor: string }[] = [];
      for (const node of firstNodes) {
        const rollup = node.commit.statusCheckRollup;
        map.set(node.commit.oid, rollup ? rollup.contexts.nodes.map(flattenRollupItem) : null);
        const ctxPageInfo = rollup?.contexts.pageInfo;
        if (node.commit.id && ctxPageInfo?.hasNextPage && ctxPageInfo.endCursor) {
          pendingContexts.push({
            oid: node.commit.oid,
            commitId: node.commit.id,
            endCursor: ctxPageInfo.endCursor,
          });
        }
      }
      const commitsEndCursor = commitsConn?.pageInfo?.hasNextPage
        ? (commitsConn.pageInfo.endCursor ?? null)
        : null;
      const cursor: CommitChecksCursor | null =
        commitsEndCursor !== null || pendingContexts.length > 0
          ? { commitsEndCursor, pendingContexts }
          : null;
      if (options?.firstPageOnly) {
        return { checks: map, cursor };
      }
      return cursor ? await drainCommitChecksRollups(repo, number, map, cursor) : map;
    }

    /**
     * One GraphQL rollup context in the shape `gh pr view --json statusCheckRollup`
     * gives the head's: a check run's workflow as a flat `workflowName`, not nested
     * under its suite. Every rollup item reaches `normalizeCheck` — the only place
     * a check key is built from — in ONE shape, so the same run can never get two
     * identities depending on which query fetched it (the per-commit one used to
     * carry no workflow at all, and each tick the head's fingerprint flapped
     * between the two keys).
     */

    /**
     * Completed check runs and their annotations on a specific commit (the PR head or any PR commit).
     * Returns the first page immediately (20 suites, 50 runs per suite, 100 annotations per run),
     * plus a `drain` callback when `checkSuites` or any suite's `checkRuns` has further pages.
     */
    const checkAnnotationsFor = async (
      repo: string,
      commit: string,
    ): Promise<CheckAnnotationsFirstPage> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const page = await graphql<CommitAnnotationsPage["data"]>(lease, CHECK_ANNOTATIONS_QUERY, {
        owner,
        name,
        commit,
      });
      const connection = page.data?.repository?.object?.checkSuites;
      const suites = connection?.nodes ?? [];
      const hasMoreSuites = Boolean(
        connection?.pageInfo?.hasNextPage && connection.pageInfo.endCursor,
      );
      const hasMoreRuns = suites.some((suite) =>
        Boolean(suite.checkRuns?.pageInfo?.hasNextPage && suite.checkRuns.pageInfo.endCursor),
      );
      if (!hasMoreSuites && !hasMoreRuns) {
        return { suites, drain: null };
      }

      const drain = async (): Promise<CheckSuiteWire[]> => {
        const merged = suites.map(cloneCheckSuite);
        let suitesPageInfo = connection?.pageInfo;
        while (suitesPageInfo?.hasNextPage && suitesPageInfo.endCursor) {
          const currentLease = await getLease();
          const nextPage = await graphql<CommitAnnotationsPage["data"]>(
            currentLease,
            CHECK_ANNOTATIONS_QUERY,
            {
              owner,
              name,
              commit,
              endCursor: suitesPageInfo.endCursor,
            },
          );
          const nextConn = nextPage.data?.repository?.object?.checkSuites;
          if (!nextConn) {
            throw new Error("GraphQL returned no checkSuites page");
          }
          for (const suite of nextConn.nodes) {
            merged.push(cloneCheckSuite(suite));
          }
          suitesPageInfo = nextConn.pageInfo;
        }

        for (const suite of merged) {
          let runsPageInfo = suite.checkRuns?.pageInfo;
          while (runsPageInfo?.hasNextPage && runsPageInfo.endCursor) {
            if (!suite.id) {
              throw new Error("CheckSuite with more checkRuns is missing node id");
            }
            const currentLease = await getLease();
            const nextRunsPage = await graphql<CheckSuiteRunsPage["data"]>(
              currentLease,
              CHECK_SUITE_RUNS_QUERY,
              {
                suiteId: suite.id,
                endCursor: runsPageInfo.endCursor,
              },
            );
            const nextRunsConn = nextRunsPage.data?.node?.checkRuns;
            if (!nextRunsConn) {
              throw new Error(`GraphQL returned no checkRuns page for suite ${suite.id}`);
            }
            suite.checkRuns!.nodes.push(...nextRunsConn.nodes);
            runsPageInfo = nextRunsConn.pageInfo;
            suite.checkRuns!.pageInfo = runsPageInfo;
          }
        }

        return merged;
      };

      return { suites, drain };
    };

    /** Adds one of the eight reactions to any reactable (review or issue comment). */
    const addReaction = async (subjectId: string, content: ReactionContent): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($subjectId: ID!, $content: ReactionContent!) {
            addReaction(input: { subjectId: $subjectId, content: $content }) {
              reaction {
                content
              }
            }
          }
        `,
        { subjectId, content },
        { write: true },
      );
    };

    const removeReaction = async (subjectId: string, content: ReactionContent): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($subjectId: ID!, $content: ReactionContent!) {
            removeReaction(input: { subjectId: $subjectId, content: $content }) {
              reaction {
                content
              }
            }
          }
        `,
        { subjectId, content },
        { write: true },
      );
    };

    /** Edits one conversation (issue) comment, where GitHub permits (`viewerCanUpdate`). */
    const updateIssueComment = async (commentId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($commentId: ID!, $body: String!) {
            updateIssueComment(input: { id: $commentId, body: $body }) {
              issueComment {
                id
              }
            }
          }
        `,
        { commentId, body },
        { write: true },
      );
    };

    /** Deletes one conversation (issue) comment, where GitHub permits (`viewerCanDelete`). */
    const deleteIssueComment = async (commentId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($commentId: ID!) {
            deleteIssueComment(input: { id: $commentId }) {
              clientMutationId
            }
          }
        `,
        { commentId },
        { write: true },
      );
    };

    /** Posts a top-level conversation comment; `subjectId` is the PR's node id. */
    const addConversationComment = async (subjectId: string, body: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($subjectId: ID!, $body: String!) {
            addComment(input: { subjectId: $subjectId, body: $body }) {
              commentEdge {
                node {
                  id
                }
              }
            }
          }
        `,
        { subjectId, body },
        { write: true },
      );
    };

    interface WireMentionableUser {
      login: string;
      name: string | null;
      avatarUrl: string;
    }

    interface MentionableUsersPage {
      data: {
        repository: {
          mentionableUsers: { nodes: WireMentionableUser[] };
        } | null;
      };
    }

    /**
     * `mentionableUsers` lives on `Repository`, not `PullRequest` (verified via
     * introspection) — it is repo-wide, not scoped to who has touched this PR;
     * `query` narrows it server-side to the typed fragment. `first:100` mirrors
     * the cap the @-autocomplete popup itself applies client-side.
     */
    const MENTIONABLE_QUERY = `query($owner:String!,$name:String!,$q:String){
  repository(owner:$owner,name:$name){
    mentionableUsers(first:100,query:$q){
      nodes{login name avatarUrl}
    }
  }
}`;

    /**
     * Repo-wide mentionable users (collaborators, past commenters across the
     * repo, org members — GitHub's own mention-suggestion set), optionally
     * narrowed by `query`. Callers merge this with PR-local participants (author,
     * thread/conversation commenters) for the full @-autocomplete candidate set.
     *
     * NEVER returns a GitHub App/bot (`@copilot`, `@claude`, `@dependabot`…),
     * even a well-known one that's a legitimate mention target: verified live
     * via `gh api graphql` introspection, `Repository.mentionableUsers` resolves
     * to a `UserConnection` — its `nodes` are `User` objects only, and a `Bot`
     * actor can never be one. `src/wellKnownBots.ts`'s `alwaysAvailable` list is
     * what actually makes those apps mentionable; this lookup structurally can't.
     */
    const listMentionableUsers = async (
      repo: string,
      query: string,
    ): Promise<MentionableUser[]> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const page = await graphql<MentionableUsersPage["data"]>(lease, MENTIONABLE_QUERY, {
        owner,
        name,
        q: query || undefined,
      });
      const nodes = page.data?.repository?.mentionableUsers.nodes ?? [];
      return nodes.map((node) => ({
        login: node.login,
        name: node.name ?? undefined,
        avatarUrl: node.avatarUrl,
      }));
    };

    interface WireUserProfile {
      login: string;
      name: string | null;
      bio: string | null;
      company: string | null;
      location: string | null;
      avatarUrl: string;
    }

    interface UserProfilePage {
      data: { user: WireUserProfile | null };
    }

    /**
     * GitHub-hovercard-ish fields off `user(login:)` — name, bio, company,
     * location, avatarUrl. Deliberately excludes anything that would need extra
     * OAuth scopes or a per-repo query (e.g. contribution counts, a user's PRs
     * in this repo): the CLI's own token is unpredictable in scope, and this
     * endpoint should degrade gracefully rather than fail on a narrower grant.
     */
    const USER_PROFILE_QUERY = `query($login:String!){
  user(login:$login){
    login name bio company location avatarUrl
  }
}`;

    /**
     * A one-point discretionary call's refusal: the budget's answer for it (the reserve
     * included), as the typed error with the deadline it enforces. `spend`: reserve the
     * point (before asking); else only check, as the next such call would be answered.
     */
    const discretionaryRefusal = (
      bucket: GitHubBucket,
      spend: boolean,
    ): RateLimitedError | null => {
      const reservation = spend ? budget.reserveFor(bucket, 1) : budget.refusalFor(bucket, 1);
      if (reservation.ok) return null;
      return new RateLimitedError("GitHub's rate limit is reached; try again later", {
        ...(reservation.resetAt !== undefined ? { resetAt: reservation.resetAt } : {}),
        secondary: false,
      });
    };

    /** The fixed path of a PR's artifacts (the number and repo are validated by `splitRepo`). */
    const artifactsPath = (repo: string, number: number): string => {
      const { owner, name } = splitRepo(repo);
      return `/repos/${owner}/${name}/pulls/${number}/artifacts`;
    };

    /** An upstream 404/410 on the artifacts endpoints: the feature is not there for this read. */
    const artifactsUnavailable = (error: unknown): unknown =>
      error instanceof GitHubApiError && (error.status === 404 || error.status === 410)
        ? new ArtifactsUnavailableError(undefined, { cause: error })
        : error;

    /**
     * One page of a PR's artifacts (bodies included) for `selection` (`all` or a commit oid the
     * caller validated), revalidated with `validator`. Paged by our own `page` number on the fixed
     * path, never by a `Link` URL (AGENTS.md §6); a 304 carries no `Link`, so no `hasNext`.
     */
    const pullArtifactsPage = async (
      repo: string,
      number: number,
      selection: string,
      page: number,
      validator: string | null,
    ): Promise<ConditionalResult<unknown[]> & { hasNext?: boolean }> => {
      const refused = discretionaryRefusal("core", true);
      if (refused) throw refused;
      const lease = await getLease();
      try {
        const result = await restConditional<unknown[]>(
          lease,
          {
            method: "GET",
            endpoint: "rest",
            path: artifactsPath(repo, number),
            query: { commit_oid: selection, per_page: ARTIFACT_PAGE_SIZE, page },
            write: false,
          },
          validator,
        );
        if (result.kind === "not-modified") return result;
        return { ...result, hasNext: hasNextPageLink(result.headers.get("link")) };
      } catch (error) {
        throw artifactsUnavailable(error);
      }
    };

    /**
     * `text` rendered as GitHub renders comments (`POST /markdown`, gfm), as HTML: the one way to
     * have GitHub sign camo URLs for images (`camo.ts`). A read, on the account's fixed API path,
     * spending a discretionary core point; never followed anywhere else.
     */
    const renderMarkdownHtml = async (text: string): Promise<string> => {
      const refused = discretionaryRefusal("core", true);
      if (refused) throw refused;
      const lease = await getLease();
      const res = await rest<unknown>(lease, {
        method: "POST",
        endpoint: "rest",
        path: "/markdown",
        write: false,
        timeoutMs: 5000,
        headers: { Accept: "text/html" },
        body: markdownRenderBody(text),
      });
      if (typeof res.json !== "string") throw new Error("GitHub's /markdown answered no HTML");
      return res.json;
    };

    /** One page of an artifact's history: `{ artifact, versions, has_next_page }`, unvalidated. */
    const pullArtifactHistoryPage = async (
      repo: string,
      number: number,
      artifactNumber: number,
      page: number,
    ): Promise<unknown> => {
      if (!Number.isSafeInteger(artifactNumber) || artifactNumber < 0) {
        throw new Error("artifact number must be a non-negative integer");
      }
      const refused = discretionaryRefusal("core", true);
      if (refused) throw refused;
      const lease = await getLease();
      try {
        const res = await rest<unknown>(lease, {
          method: "GET",
          endpoint: "rest",
          path: `${artifactsPath(repo, number)}/${artifactNumber}`,
          query: { per_page: 100, page },
          write: false,
        });
        return res.json;
      } catch (error) {
        throw artifactsUnavailable(error);
      }
    };

    /** An optional read of pull request `number` of `repo`, at `tail` of its fixed path. */
    const pullRead = async (
      repo: string,
      number: number,
      tail: "" | "/files",
      more: Pick<GitHubRequest, "signal" | "query">,
    ): Promise<{ headers: Headers; json: unknown }> => {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("not a pull request number");
      const { owner, name } = splitRepo(repo);
      const refused = discretionaryRefusal("core", true);
      if (refused) throw refused;
      return await rest<unknown>(await getLease(), {
        method: "GET",
        endpoint: "rest",
        path: `/repos/${owner}/${name}/pulls/${number}${tail}`,
        ...more,
        write: false,
        timeoutMs: 10_000,
        maxBytes: MAX_PULL_READ_BYTES,
      });
    };

    /** What pull request `number` says of itself, unvalidated. */
    const pullSummary = async (
      repo: string,
      number: number,
      signal?: AbortSignal,
    ): Promise<unknown> => (await pullRead(repo, number, "", { signal })).json;

    /** One page of up to 100 files pull request `number` changes, unvalidated. */
    const pullFilesPage = async (
      repo: string,
      number: number,
      page: number,
      signal?: AbortSignal,
    ): Promise<{ json: unknown; hasNext: boolean }> => {
      const query = { per_page: 100, page };
      const { headers, json } = await pullRead(repo, number, "/files", { query, signal });
      return { json, hasNext: hasNextPageLink(headers.get("link")) };
    };

    /** A GitHub user's public profile, or null when no such login exists. */
    const getUserProfile = async (login: string): Promise<UserProfilePayload | null> => {
      // Gated like every other discretionary call: during a rate-limit cooldown
      // (or below purr's reserve) nothing reaches GitHub, and the typed error
      // carries when to try again.
      const bucket = login.endsWith("[bot]") ? "core" : "graphql";
      const refused = discretionaryRefusal(bucket, true);
      if (refused) throw refused;
      try {
        return await lookUpProfile(login);
      } catch (error) {
        // GitHub's own refusal names when its limit lifts; for a discretionary lookup the
        // budget's deadline (the reserve included) is when asking again can succeed.
        if (error instanceof RateLimitedError) throw discretionaryRefusal(bucket, false) ?? error;
        throw error;
      }
    };

    const lookUpProfile = async (login: string): Promise<UserProfilePayload | null> => {
      const lease = await getLease();
      // A GitHub App's actor (`dependabot[bot]`): GraphQL's `user(login:)`
      // resolves only Users, and the bare login (`dependabot`) is often an
      // unrelated account, so ask REST, which knows the bot by its suffixed
      // login and returns its real avatar. Anything but a Bot is no answer.
      if (login.endsWith("[bot]")) {
        // Only a 404 means "no such bot"; a rate limit stays the typed error
        // the rest of purr backs off on, and any other failure is thrown.
        let bot: { login?: unknown; type?: unknown; name?: unknown; avatar_url?: unknown };
        try {
          bot = (
            await rest<typeof bot>(lease, {
              method: "GET",
              endpoint: "rest",
              path: `/users/${encodeURIComponent(login)}`,
              write: false,
            })
          ).json;
        } catch (error) {
          if (error instanceof GitHubApiError && error.status === 404) return null;
          throw error;
        }
        if (bot.type !== "Bot" || typeof bot.login !== "string") return null;
        if (typeof bot.avatar_url !== "string") return null;
        return {
          login: bot.login,
          name: typeof bot.name === "string" ? bot.name : undefined,
          avatarUrl: bot.avatar_url,
        };
      }
      const page = await graphql<UserProfilePage["data"]>(lease, USER_PROFILE_QUERY, { login });
      const node = page.data?.user;
      if (!node) return null;
      return {
        login: node.login,
        name: node.name ?? undefined,
        bio: node.bio ?? undefined,
        company: node.company ?? undefined,
        location: node.location ?? undefined,
        avatarUrl: node.avatarUrl,
      };
    };

    /**
     * `repository_id` is required by the upload endpoint, and is the numeric id.
     *
     * Cached for the process's lifetime: a repo's numeric id never changes, and
     * without this every single attachment upload spawned a second lookup just
     * to re-learn it (so a multi-file drop cost 2N requests). The cache stores
     * the in-flight PROMISE, so concurrent uploads for one repo share a single
     * lookup instead of racing N identical ones. Failures are evicted so a
     * transient error isn't remembered forever.
     */
    const repositoryIdAsync = async (repo: string): Promise<number> => {
      const ans = await repositoryIdsCache.get(repo, async () => {
        const lease = await getLease();
        const { owner, name } = splitRepo(repo);
        const res = await rest<{ id: number }>(lease, {
          method: "GET",
          endpoint: "rest",
          path: `/repos/${owner}/${name}`,
          write: false,
        });
        return { kind: "ok", value: res.json.id };
      });
      return ans.value;
    };

    /**
     * Uploads one attachment and returns its hosted
     * `https://github.com/user-attachments/assets/<uuid>` URL — the same URL
     * GitHub's own composer inserts.
     */
    const uploadUserAttachmentAsync = async (upload: UserAttachmentUpload): Promise<string> => {
      const lease = await getLease();
      const repositoryId = await repositoryIdAsync(upload.repo);
      const res = await rest<{ url?: string }>(lease, {
        method: "POST",
        endpoint: "uploads",
        write: true,
        path: "/user-attachments/assets",
        headers: {
          "content-type": "application/octet-stream",
        },
        query: {
          name: upload.name,
          content_type: upload.contentType,
          repository_id: String(repositoryId),
        },
        body: upload.bytes,
      });
      if (!res.json.url) throw new Error("attachment upload returned no asset URL");
      return res.json.url;
    };

    /* -------------------------------------------------------------- the merge box
     *
     * One read (`mergeBoxFor`) behind GET /api/pr/.../merge. Everything the box
     * needs comes back in a single GraphQL call, including the two fields that
     * spare purr from reimplementing GitHub's commit-message matrix:
     * `viewerMergeHeadlineText(mergeType:)` / `viewerMergeBodyText(mergeType:)`,
     * which GitHub computes server-side per method, honoring the repo's
     * title/message settings (verified live on cli/cli#1).
     */

    /** The raw shape of `MERGE_BOX_QUERY`'s response — the `gh` trust boundary. */

    /**
     * `$base` is the PR's own base branch name, needed as a QUERY ARGUMENT for
     * `mergeQueue(branch:)` — GitHub's merge queue is per-branch, and there is no
     * way to reach it from the PR node. Callers pass the session's `baseRefName`
     * (which the response also echoes back, so a stale caller-side value is
     * visible rather than silently trusted).
     *
     * `viewerMergeHeadlineText`/`viewerMergeBodyText` are aliased per method
     * because they take `mergeType:` as an argument; `REBASE` is deliberately NOT
     * asked for — that method has no commit-message editor (its commits keep their
     * own messages, and the mutation ignores `commitHeadline`/`commitBody`).
     */
    const STACK_ENTRY_FIELDS =
      "pageInfo{ hasNextPage endCursor } nodes{ position pullRequest{ id number state isDraft isCrossRepository mergeStateStatus headRefOid headRefName baseRefName headRef{ id } mergeQueueEntry{ id } } }";

    const MERGE_BOX_QUERY = `query MergeBox($owner:String!,$name:String!,$number:Int!,$base:String!){
  repository(owner:$owner,name:$name){
    id
    viewerPermission
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    viewerDefaultMergeMethod
    deleteBranchOnMerge
    autoMergeAllowed
    defaultBranchRef{ name }
    mergeQueue(branch:$base){ id }
    pullRequest(number:$number){
      id
      number
      state
      isDraft
      headRefOid
      baseRefName
      mergeStateStatus
      mergeable
      headRef{ id name }
      headRepository{ id }
      baseRepository{ id }
      autoMergeRequest{ enabledAt mergeMethod enabledBy{ login } }
      mergeQueueEntry{ id position state }
      viewerCanUpdateBranch
      viewerCanMergeAsAdmin
      viewerCanEnableAutoMerge
      viewerCanDisableAutoMerge
      reviewDecision
      baseRef{ branchProtectionRule{ requiredApprovingReviewCount requiresStatusChecks } }
      mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE)
      mergeBody: viewerMergeBodyText(mergeType: MERGE)
      squashHeadline: viewerMergeHeadlineText(mergeType: SQUASH)
      squashBody: viewerMergeBodyText(mergeType: SQUASH)
      stackEntry{ position }
      stack{ number size baseRefName entries(first:50){ ${STACK_ENTRY_FIELDS} } }
    }
  }
}`;

    /** One further page of a stack's entries (async-merge spec §3.1). */
    const MERGE_BOX_STACK_PAGE_QUERY = `query MergeBoxStackPage($owner:String!,$name:String!,$number:Int!,$after:String!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){ stack{ entries(first:50, after:$after){ ${STACK_ENTRY_FIELDS} } } }
  }
}`;

    /** The merge queue of one branch: the effective target when it differs from the guess. */
    const MERGE_BOX_QUEUE_QUERY = `query MergeBoxQueue($owner:String!,$name:String!,$branch:String!){
    repository(owner:$owner,name:$name){ mergeQueue(branch:$branch){ id } }
  }`;

    /** Read 1 plus at most this many further stack pages (50 entries each). */
    const MAX_STACK_PAGES = 4;

    /**
     * Reads everything the merge box shows, for one PR. On demand only (box mount,
     * `updatedAt` change, the `UNKNOWN` backoff) — never on the 60s poll loop, and
     * once more per merge as the gate's own fresh read (§4.2 step 4), which is
     * deliberately the fresher observation the head-pin comparison uses.
     */
    const mergeBoxFor = async (
      repo: string,
      number: number,
      base: string,
      opts: { expectedPrId?: string; capabilities: ProviderCapabilities },
    ): Promise<MergeBoxWire> => {
      const lease = await getLease();

      const fetchBox = async (owner: string, name: string, num: number): Promise<MergeBoxWire> => {
        const capabilities = opts.capabilities;
        const response = await graphql<MergeBoxWire>(lease, MERGE_BOX_QUERY, {
          owner,
          name,
          number: num,
          base,
        });
        // As the PR's provider supports it, before the stack is paged or a target chosen.
        const data = narrowProviderData(response.data, capabilities);
        const pr = data?.repository?.pullRequest;
        if (!data?.repository || !pr) {
          throw new SubjectNotFoundError(
            `could not resolve to a PullRequest: ${owner}/${name}#${num}`,
          );
        }
        // Page the rest of the stack in, so "nothing unmerged below" is provable (§3.1).
        const entries = pr.stack?.entries;
        if (entries) {
          let pageInfo = entries.pageInfo ?? null;
          for (
            let page = 1;
            page < MAX_STACK_PAGES && pageInfo?.hasNextPage && pageInfo.endCursor;
            page++
          ) {
            // oxlint-disable-next-line no-await-in-loop -- each page needs the previous page's cursor
            const next = await graphql<MergeBoxWire>(lease, MERGE_BOX_STACK_PAGE_QUERY, {
              owner,
              name,
              number: num,
              after: pageInfo.endCursor,
            });
            // Every page's layers as the provider supports them, like the first page's.
            const more = narrowProviderData(next.data, capabilities)?.repository?.pullRequest?.stack
              ?.entries;
            entries.nodes = [...(entries.nodes ?? []), ...(more?.nodes ?? [])];
            pageInfo = more?.pageInfo ?? null;
          }
          entries.pageInfo = pageInfo;
        }
        // The queue that matters is the one on the branch the merge lands on. Read 1
        // asked about the caller's guess; a stacked PR's trunk (or a retargeted base)
        // takes a second, targeted read (§3.1).
        const effectiveTarget = pr.stack?.baseRefName ?? pr.baseRefName;
        if (capabilities.mergeQueue && effectiveTarget !== base) {
          const queue = await graphql<{
            repository?: { mergeQueue: { id: string } | null } | null;
          }>(lease, MERGE_BOX_QUEUE_QUERY, { owner, name, branch: effectiveTarget });
          data.repository.mergeQueue = queue.data?.repository?.mergeQueue ?? null;
        }
        return { ...data, effectiveTarget };
      };

      const { owner, name } = splitRepo(repo);
      const wire = await fetchBox(owner, name, number);
      if (opts.expectedPrId && wire.repository?.pullRequest?.id !== opts.expectedPrId) {
        const loc = await resolvePrLocation(lease, opts.expectedPrId);
        const retryLoc = splitRepo(loc.repo);
        const retryWire = await fetchBox(retryLoc.owner, retryLoc.name, loc.number);
        if (retryWire.repository?.pullRequest?.id !== opts.expectedPrId) {
          throw new RepositoryMovedError("repository moved");
        }
        return retryWire;
      }
      return wire;
    };

    /**
     * The commit a ref points at now, by the ref's node id — read immediately
     * before deleting a just-merged head, so a branch that moved is kept
     * (async-merge spec §3.7). `null` when the ref is gone.
     */
    const headRefOidFor = async (refId: string): Promise<string | null> => {
      const lease = await getLease();
      const response = await graphql<{
        node?: { target?: { oid?: string } | null } | null;
      }>(lease, "query HeadRefOid($id:ID!){ node(id:$id){ ... on Ref { target { oid } } } }", {
        id: refId,
      });
      return response.data?.node?.target?.oid ?? null;
    };

    const deleteRef = async (refId: string): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: DeleteRefInput!) {
            deleteRef(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { refId } },
        { write: true },
      );
    };
    const enablePullRequestAutoMerge = async (input: {
      pullRequestId: string;
      /** Omitted on a queued target, where GitHub ignores it (async-merge spec §3.5). */
      mergeMethod?: MergeMethod;
      expectedHeadOid?: string;
      commitHeadline?: string;
      commitBody?: string;
    }): Promise<MergeAutoMergeInfo> => {
      const lease = await getLease();
      const response = await graphql<{
        enablePullRequestAutoMerge?: {
          pullRequest?: {
            autoMergeRequest?: {
              enabledAt: string | null;
              mergeMethod: MergeMethod | null;
              enabledBy: { login: string } | null;
            } | null;
          };
        };
      }>(
        lease,
        `
          mutation ($input: EnablePullRequestAutoMergeInput!) {
            enablePullRequestAutoMerge(input: $input) {
              pullRequest {
                autoMergeRequest {
                  enabledAt
                  mergeMethod
                  enabledBy {
                    login
                  }
                }
              }
            }
          }
        `,
        { input },
        { write: true },
      );
      const autoMerge = response.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest;
      return {
        enabledAt: autoMerge?.enabledAt ?? null,
        mergeMethod: autoMerge?.mergeMethod ?? input.mergeMethod ?? null,
        login: autoMerge?.enabledBy?.login ?? null,
      };
    };

    /**
     * Updates the pull request's head branch from its base branch (update-branch design §1).
     */
    const updatePullRequestBranch = async (input: {
      pullRequestId: string;
      expectedHeadOid?: string;
      updateMethod?: UpdateBranchMethod;
    }): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: UpdatePullRequestBranchInput!) {
            updatePullRequestBranch(input: $input) {
              clientMutationId
            }
          }
        `,
        { input },
        { write: true },
      );
    };

    /**
     * Reads linearity for unmerged stack layers (rebase-stack design §2).
     * Compares each layer's baseRef with its headRef in one aliased GraphQL query.
     */
    const stackLinearity = async (
      repo: string,
      layers: { headRefName: string; baseRefName: string }[],
    ): Promise<({ behindBy: number; aheadBy: number } | null)[]> => {
      if (layers.length === 0) return [];
      const { owner, name } = splitRepo(repo);
      const varDefs = layers.map((_, i) => `$b${i}:String!,$h${i}:String!`).join(",");
      const selections = layers
        .map((_, i) => `l${i}:ref(qualifiedName:$b${i}){compare(headRef:$h${i}){behindBy aheadBy}}`)
        .join(" ");
      const query = `query StackLinearity($owner:String!,$name:String!,${varDefs}){repository(owner:$owner,name:$name){${selections}}}`;
      const variables: Record<string, string> = { owner, name };
      for (let i = 0; i < layers.length; i++) {
        const base = layers[i]!.baseRefName;
        variables[`b${i}`] = base.startsWith("refs/heads/") ? base : `refs/heads/${base}`;
        variables[`h${i}`] = layers[i]!.headRefName;
      }
      const lease = await getLease();
      const response = await graphql<{
        repository?: Record<
          string,
          { compare?: { behindBy?: number; aheadBy?: number } | null } | null
        > | null;
      }>(lease, query, variables);
      const repoData = response.data?.repository;
      return layers.map((_, i) => {
        const { behindBy, aheadBy } = repoData?.[`l${i}`]?.compare ?? {};
        return typeof behindBy === "number" && typeof aheadBy === "number"
          ? { behindBy, aheadBy }
          : null;
      });
    };

    /**
     * Disables auto-merge for the PR.
     */
    const disablePullRequestAutoMerge = async (input: { pullRequestId: string }): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: DisablePullRequestAutoMergeInput!) {
            disablePullRequestAutoMerge(input: $input) {
              clientMutationId
            }
          }
        `,
        { input },
        { write: true },
      );
    };

    /** Takes a pull request out of its merge queue (async-merge spec §3.2). */
    const dequeuePullRequest = async (input: { id: string }): Promise<void> => {
      const lease = await getLease();
      await graphql(
        lease,
        `
          mutation ($input: DequeuePullRequestInput!) {
            dequeuePullRequest(input: $input) {
              mergeQueueEntry {
                id
              }
            }
          }
        `,
        { input },
        { write: true },
      );
    };

    /** Whether `branch` merges through a merge queue (async-merge spec §3.10). */
    const mergeQueueExists = async (repo: string, branch: string): Promise<boolean> => {
      const { owner, name } = splitRepo(repo);
      const lease = await getLease();
      const response = await graphql<{
        repository?: { mergeQueue: { id: string } | null } | null;
      }>(lease, MERGE_BOX_QUEUE_QUERY, { owner, name, branch });
      if (response.data?.repository === undefined || response.data.repository === null) {
        throw new Error(`gh api graphql returned no repository for ${repo}`);
      }
      return response.data.repository.mergeQueue !== null;
    };

    /**
     * Every ref's queue status from ONE `gh api graphql` call, keyed by
     * `owner/repo#number` lowercased (the poller's `legacyKey`). A PR GitHub could not
     * answer is absent; the poller keeps its last observation for it.
     */
    const mergeQueueStatusFor = async (
      refs: readonly PrRef[],
      options: { signal?: AbortSignal; capabilities: ProviderCapabilities },
    ): Promise<Map<string, QueueStatus>> => {
      const statuses = new Map<string, QueueStatus>();
      if (refs.length === 0) return statuses;
      // Per-alias failure is per-alias (a deleted repo, a PR gone private): the
      // aliases GitHub did answer are kept, as the identity batch does.
      const lease = await getLease();
      const response = await graphql<NonNullable<WireQueueResponse["data"]>>(
        lease,
        mergeQueueStatusQuery(refs),
        {},
        {
          usable: queueBodyIsUsable,
          emptyMessage: "gh api graphql returned no merge-queue status",
          signal: options.signal,
        },
      );
      const data = response.data ?? {};
      refs.forEach((ref, index) => {
        // Each alias as the provider supports it, before anything derives from it.
        const pr = narrowProviderData(data[`q${index}`]?.pullRequest, options.capabilities);
        if (pr) statuses.set(legacyKey(ref), queueStatusOf(pr));
      });
      return statuses;
    };

    /**
     * Submits one merge-async request (async-merge spec §3.5). Every request sends
     * `sha` (the reviewed head) and an explicit `bypass_rules`; a queued submission
     * sends no method and no commit text, which GitHub would refuse with a 422.
     * Resolves for any HTTP answer, 2xx or not; rejects only when there was none
     * (network) or the request timed out (`GitHubTimeoutError`).
     */
    const mergeAsync = async (
      target: PrTarget | { repo: string; number: number },
      input: MergeAsyncInput,
      options: { timeoutMs?: number } = {},
    ): Promise<AsyncMergeResponse> => {
      // `!sha`, not `=== ""`: an absent field can still arrive at runtime from JSON.
      if (!input.sha) throw new Error("mergeAsync requires a non-empty sha");
      if (options.timeoutMs !== undefined && options.timeoutMs <= 0) {
        throw new Error("timeoutMs must be positive");
      }
      const body =
        input.action === "merge_queue"
          ? { merge_action: "merge_queue", sha: input.sha, bypass_rules: false }
          : {
              merge_action: "direct_merge",
              merge_method: input.method.toLowerCase(),
              sha: input.sha,
              bypass_rules: input.bypass,
              ...(input.commitTitle !== undefined && { commit_title: input.commitTitle }),
              ...(input.commitMessage !== undefined && { commit_message: input.commitMessage }),
            };
      const lease = await getLease();
      const location =
        "pullRequestId" in target ? await resolvePrLocation(lease, target.pullRequestId) : target;
      const { owner, name } = splitRepo(location.repo);
      return await withDeadline(options.timeoutMs, async (signal) => {
        const { status: httpStatus, json: answer } = await rest<unknown>(
          lease,
          {
            method: "PUT",
            endpoint: "rest",
            write: true,
            path: `/repos/${owner}/${name}/pulls/${location.number}/merge-async`,
            headers: {
              "x-github-api-version": ASYNC_MERGE_API_VERSION,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal,
            timeoutMs: options.timeoutMs,
          },
          { answers: "all" },
        );
        return toAsyncMergeResponse(httpStatus, answer);
      });
    };

    /** Observes one merge-async request by its uuid — same envelope as the submit. */
    const mergeAsyncResult = async (
      target: PrTarget | { repo: string; number: number },
      uuid: string,
      options: { timeoutMs?: number } = {},
    ): Promise<AsyncMergeResponse> => {
      if (options.timeoutMs !== undefined && options.timeoutMs <= 0) {
        throw new Error("timeoutMs must be positive");
      }
      const lease = await getLease();
      const location =
        "pullRequestId" in target ? await resolvePrLocation(lease, target.pullRequestId) : target;
      const { owner, name } = splitRepo(location.repo);
      return await withDeadline(options.timeoutMs, async (signal) => {
        const { status: httpStatus, json: body } = await rest<unknown>(
          lease,
          {
            method: "GET",
            endpoint: "rest",
            write: false,
            path: `/repos/${owner}/${name}/pulls/${location.number}/merge-async/${uuid}`,
            headers: {
              "x-github-api-version": ASYNC_MERGE_API_VERSION,
            },
            signal,
            timeoutMs: options.timeoutMs,
          },
          { answers: "all" },
        );
        return toAsyncMergeResponse(httpStatus, body);
      });
    };

    /**
     * The current state of each stack layer a merge set named, by node id — the
     * enrichment of a settled stack merge (async-merge spec §3.6): MERGED → merged,
     * OPEN → open, anything else → failed.
     */
    const mergeLayersFor = async (
      nodeIds: string[],
      options: { timeoutMs?: number } = {},
    ): Promise<MergeLayerOutcome[]> => {
      if (nodeIds.length === 0) return [];
      const query =
        "query MergeLayers($ids:[ID!]!){ nodes(ids:$ids){ ... on PullRequest { number state } } }";
      const lease = await getLease();
      const response = await graphql<{ nodes?: ({ number?: number; state?: string } | null)[] }>(
        lease,
        query,
        { ids: nodeIds },
        { timeoutMs: options.timeoutMs },
      );
      const nodes = response.data?.nodes ?? [];
      return nodes
        .filter(
          (node): node is { number: number; state: string } =>
            isRecord(node) && typeof node.number === "number" && typeof node.state === "string",
        )
        .map((node) => ({
          number: node.number,
          outcome: node.state === "MERGED" ? "merged" : node.state === "OPEN" ? "open" : "failed",
        }));
    };

    const MERGED_HEAD_QUERY = `query($owner:String!,$name:String!,$ref:String!){
  repository(owner:$owner,name:$name){
    pullRequests(headRefName:$ref,states:[MERGED],last:50,orderBy:{field:CREATED_AT,direction:ASC}){
      nodes{headRefOid mergedAt}
    }
  }
}`;

    /**
     * The head of the PR merged from `refName` most recently at or before `at` —
     * the old base tip for a stacked PR retargeted at `at` after its lower layer
     * merged (design 2026-09-28 §8) — or, when the retarget came first, the first
     * one merged after it. A branch name can be reused, so a later merge from the
     * same name never answers for an earlier retarget it can be told apart from.
     * Null when there is none or the lookup fails: the caller then can't show the
     * replay is sound and keeps the flag.
     */
    const mergedHeadOf = async (
      repo: string,
      refName: string,
      at: string,
    ): Promise<string | null> => {
      const { owner, name } = splitRepo(repo);
      try {
        const lease = await getLease();
        const page = await graphql<{
          repository?: {
            pullRequests?: { nodes?: { headRefOid: string; mergedAt: string | null }[] };
          };
        }>(lease, MERGED_HEAD_QUERY, { owner, name, ref: refName });
        const cutoff = Date.parse(at);
        // The latest merge at or before the retarget; failing that (retargeted
        // by hand before the lower layer merged), the first merge after it.
        let before: { head: string; mergedAt: number } | null = null;
        let after: { head: string; mergedAt: number } | null = null;
        const nodes = page.data?.repository?.pullRequests?.nodes ?? [];
        for (const node of nodes) {
          if (node.mergedAt === null) continue;
          const mergedAt = Date.parse(node.mergedAt);
          if (mergedAt <= cutoff) {
            if (!before || mergedAt > before.mergedAt) before = { head: node.headRefOid, mergedAt };
          } else if (!after || mergedAt < after.mergedAt) {
            after = { head: node.headRefOid, mergedAt };
          }
        }
        return (before ?? after)?.head ?? null;
      } catch {
        return null;
      }
    };

    function boundGraphql<T>(
      lease: Lease,
      query: string,
      variables?: Record<string, unknown>,
      o?: {
        usable?: (e: GraphqlEnvelope<T>) => boolean;
        emptyMessage?: string;
        signal?: AbortSignal;
        timeoutMs?: number;
        viewerOnly?: boolean;
        write?: boolean;
      },
    ): Promise<{ data: T; errors?: GitHubApiError["errors"] }>;
    function boundGraphql<T>(
      query: string,
      variables?: Record<string, unknown>,
      o?: {
        usable?: (e: GraphqlEnvelope<T>) => boolean;
        emptyMessage?: string;
        signal?: AbortSignal;
        timeoutMs?: number;
        viewerOnly?: boolean;
        write?: boolean;
      },
    ): Promise<{ data: T; errors?: GitHubApiError["errors"] }>;
    async function boundGraphql<T>(
      queryOrLease: string | Lease,
      varsOrQuery?: Record<string, unknown> | string,
      maybeVars?:
        | Record<string, unknown>
        | {
            usable?: (e: GraphqlEnvelope<T>) => boolean;
            emptyMessage?: string;
            signal?: AbortSignal;
            timeoutMs?: number;
            viewerOnly?: boolean;
            write?: boolean;
          },
      options?: {
        usable?: (e: GraphqlEnvelope<T>) => boolean;
        emptyMessage?: string;
        signal?: AbortSignal;
        timeoutMs?: number;
        viewerOnly?: boolean;
        write?: boolean;
      },
    ): Promise<{ data: T; errors?: GitHubApiError["errors"] }> {
      if (typeof queryOrLease === "string") {
        const lease = await getLease();
        const vars = isRecord(varsOrQuery) ? varsOrQuery : undefined;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const opts = maybeVars as Parameters<typeof graphql<T>>[3];
        return graphql<T>(lease, queryOrLease, vars, opts);
      }
      const query = typeof varsOrQuery === "string" ? varsOrQuery : "";
      const vars = isRecord(maybeVars) ? maybeVars : undefined;
      return graphql<T>(queryOrLease, query, vars, options);
    }

    return {
      scope: clientOptions.scope,
      budget,
      account,
      lease: getLease,
      http,
      connectivity,
      getViewer,
      graphql: boundGraphql,
      graphqlPages,
      rest,
      restConditional,
      // createView rebuilt per withLease: we keep createView per withLease because each
      // withLease view must pin its immutable Lease snapshot independently without mutable
      // shared state that could cross-talk between concurrent async operations across
      // generation transitions.
      withLease: (lease: Lease) => {
        // A lease's token belongs to its account: never served through another's client.
        if (lease.accountKey !== account.key()) {
          throw new AccountChangedError("lease from another account");
        }
        return createView(() => Promise.resolve(lease));
      },
      resolvePrLocation: (lease: Lease, pullRequestId: string) =>
        resolvePrLocation(lease, pullRequestId),
      currentRepo,
      currentRepoOrNull,
      readRemoteRepo,
      remoteRepo,
      knownRepo,
      getViewerLogin,
      routingRead,
      repoPermission,
      reachRead,
      pullArtifactsPage,
      renderMarkdownHtml,
      pullArtifactHistoryPage,
      pullSummary,
      pullFilesPage,
      repoInvolvement,
      pullRequest,
      pullRequestLocated,
      drainPullRequestCommits,
      pullRequestStatusFor,
      pullRequestObservationFor,
      searchPrs,
      listPullRequests,
      setViewed,
      viewedStates,
      repositoryScale,
      defaultBranchCommitCount,
      mergeBaseFor,
      pullRequestIdentitiesDetailed,
      listReviewThreads,
      listConversationComments,
      listTimeline,
      olderReviewCommits,
      viewerLastReview,
      getPendingReview,
      createPendingReview,
      deletePendingReview,
      updatePendingReviewBody,
      submitPendingReview,
      createPendingReviewWithThreads,
      createPendingReviewWithThread,
      addReviewThread,
      createSingleComment,
      createPendingReviewAtCommit,
      addReviewCommentAtCommit,
      updateReviewComment,
      deleteReviewComment,
      replyToThread,
      reviewThreadPullRequest,
      resolveReviewThread,
      unresolveReviewThread,
      getPullRequestBody,
      commentBody,
      updatePullRequestBody,
      markPullRequestReadyForReview,
      convertPullRequestToDraft,
      closePullRequest,
      reopenPullRequest,
      requestReview,
      removeReviewRequest,
      addAssignee,
      removeAssignee,
      commitChecksRollups,
      drainCommitChecksRollups,
      checkAnnotationsFor,
      addReaction,
      removeReaction,
      updateIssueComment,
      deleteIssueComment,
      addConversationComment,
      listMentionableUsers,
      getUserProfile,
      uploadUserAttachmentAsync,
      mergeBoxFor,
      headRefOidFor,
      deleteRef,
      enablePullRequestAutoMerge,
      updatePullRequestBranch,
      rebaseStack: async (repo: string, input: StackRebaseInput) =>
        rebaseGitHubStack(
          {
            account,
            scope: clientOptions.scope,
            lease: await getLease(),
            graphql: boundGraphql,
          },
          repo,
          input,
        ),
      disablePullRequestAutoMerge,
      mergeAsync,
      mergeAsyncResult,
      mergeLayersFor,
      mergedHeadOf,
      dequeuePullRequest,
      mergeQueueExists,
      mergeQueueStatusFor,
      stackLinearity,
    };
  };

  return createView(() => account.lease());
};

export type GitHub = ReturnType<typeof createGitHub>;

export interface CreateGitHubContextOptions {
  host: string;
  scope?: DisposerScope;
  readGhToken?: (host: string, ghAccount: string | null) => Promise<string | null>;
  listGhAccounts?: (host: string) => Promise<GhAccountList>;
  /** Prior state on disk; defaults to whether the state dir holds `fingerprints.json`. */
  hasPriorState?: () => boolean;
  fetch?: typeof fetch;
  fingerprints?: FingerprintStore;
  settings?: SettingsStore;
  secrets?: SecretStore;
  connectivity?: Connectivity;
  viewerTimeoutMs?: number;
  clientId?: string;
}

export interface GitHubContext {
  github: GitHub;
  connectivity: Connectivity;
  account: Account;
  http: GitHubTransport;
  scope: DisposerScope;
  /** The default context is `account`/`github`/`scope`; pinned ones are built on first use. */
  identities: IdentityContexts;
}

export interface AccountStores {
  fingerprints: FingerprintStore;
  settings: SettingsStore;
  secrets: SecretStore;
  /** Prior state on disk: whether the state dir holds `fingerprints.json`. */
  hasPriorState: () => boolean;
}

/**
 * Where `host`'s account keeps its settings, fingerprints and credentials: files under
 * its state dir, credentials in `keychain` (default the OS keychain through
 * `Bun.secrets`; `null`, the credentials file). Each of `overrides` replaces its store.
 */
export const accountStores = (
  host: string,
  overrides: Partial<AccountStores> & { keychain?: BunSecrets | null } = {},
): AccountStores => {
  const stateRoot = storageRoot("state", host);
  const fingerprintsPath = join(stateRoot, "fingerprints.json");
  return {
    fingerprints: overrides.fingerprints ?? fileFingerprintStore(fingerprintsPath),
    settings: overrides.settings ?? fileSettingsStore(accountSettingsPath(host)),
    secrets:
      overrides.secrets ??
      createSecretStore({
        secrets: overrides.keychain === undefined ? systemKeychain() : overrides.keychain,
        fallbackPath: join(stateRoot, "credentials.json"),
        keychainLockPath: join(userStateDir(), "credentials.lock"),
        isServiceUnavailable: defaultIsServiceUnavailable,
      }),
    hasPriorState: overrides.hasPriorState ?? (() => existsSync(fingerprintsPath)),
  };
};

export const createGitHubContext = (options: CreateGitHubContextOptions): GitHubContext => {
  const { host } = options;
  const connectivity = options.connectivity ?? createConnectivity();
  const scope = options.scope ? options.scope : createDisposerScope();
  const { fingerprints, settings, secrets, hasPriorState } = accountStores(host, {
    ...(options.fingerprints ? { fingerprints: options.fingerprints } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.hasPriorState ? { hasPriorState: options.hasPriorState } : {}),
  });
  const readToken = options.readGhToken ?? readGhToken;
  const ghAccounts = options.listGhAccounts ?? listGhAccounts;
  const viewerTimeoutMs = options.viewerTimeoutMs ?? 10_000;

  /**
   * One identity's transport, account and client (and so its own budget); everything else
   * is shared. The default serves the active identity, a pinned one exactly one user.
   */
  const buildIdentity = (serve: AccountServe, identityScope: DisposerScope) => {
    let account: Account;
    let github: GitHub;

    const http = fetchGitHubTransport({
      isCurrent: (lease) => account.isCurrent(lease),
      fetch: options.fetch,
      version: pkg.version,
    });

    account = createAccount({
      host,
      readGhToken: readToken,
      listGhAccounts: ghAccounts,
      fetchViewer: (lease) => github.getViewer(lease, { timeoutMs: viewerTimeoutMs }),
      viewerTimeoutMs,
      fingerprints,
      settings,
      secrets,
      hasPriorState,
      now: Date.now,
      clientId: options.clientId,
      fetch: options.fetch,
      onRefreshNetworkError: (err) => connectivity.reportGitHubFailure(err),
      serve,
    });

    github = createGitHub({
      http,
      account,
      connectivity,
      scope: identityScope,
    });

    return { account, github, http };
  };

  const { account, github, http } = buildIdentity("active", scope);
  const identities = createIdentityContexts({
    default: { account, github, scope },
    pinned: (userId) => {
      const pinnedScope = createDisposerScope();
      const pinned = buildIdentity({ userId }, pinnedScope);
      return { account: pinned.account, github: pinned.github, scope: pinnedScope };
    },
  });

  return { github, connectivity, account, http, scope, identities };
};
