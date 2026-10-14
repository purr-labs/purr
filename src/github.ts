import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createConnectivity, defaultConnectivity, type Connectivity } from "./connectivity.ts";
import { createGhBudget, type RateLimitReport } from "./ghBudget.ts";
import { type GhTransport, processGhTransport } from "./ghTransport.ts";
import { stderrOf } from "./connectivity.ts";
import type { QueueObservation } from "./poller.ts";
import { splitRepoName } from "@purr/github-refs";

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
  PrRefPayload,
  PrStack,
  PrStackLayer,
  PrStackSummary,
  ReactionContent,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewEventState,
  ReviewThreadPayload,
  Side,
  SubmitEvent,
  TimelineCommitEntry,
  TimelineEventPayload,
  UserProfilePayload,
} from "@purr/api-types";

const MAX_BUFFER = 64 * 1024 * 1024;

export interface GhUser {
  login: string;
  name?: string;
  id?: string;
  is_bot?: boolean;
  /**
   * Synthesized (not a real `gh pr view --json` field) by `normalizeGhAuthor`
   * below, only when `is_bot` — `https://github.com/apps/<login>`, same
   * slug-equals-login convention `src/wellKnownBots.ts` uses, since `gh`'s
   * CLI JSON has no separate url field for an author the way GraphQL's own
   * `Bot.url` does.
   */
  url?: string;
}

export interface PullRequestCommit {
  oid: string;
  messageHeadline?: string;
  messageBody?: string;
  authoredDate?: string;
  committedDate?: string;
  authors?: GhUser[];
}

export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface StatusCheckRollupItem {
  __typename?: string;
  name?: string;
  /** A check run's Actions workflow, flat — as `gh pr view` reports it (see `flattenRollupItem`). */
  workflowName?: string | null;
  /** The same, nested, as a raw GraphQL rollup context reports it before `flattenRollupItem`. */
  checkSuite?: { workflowRun?: { workflow?: { name?: string | null } | null } | null } | null;
  context?: string;
  state?: string;
  conclusion?: string;
  status?: string;
  [key: string]: unknown;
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
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  state: PrGithubState;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: PullRequestCommit[];
  files: PullRequestFile[];
  reviewDecision: string | null;
  statusCheckRollup: StatusCheckRollupItem[];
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
  statusCheckRollup: StatusCheckRollupItem[];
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
}

export interface PullRequestListItem {
  number: number;
  title: string;
  author: GhUser;
  updatedAt: string;
  isDraft: boolean;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export type ViewedStatesMap = Record<string, string>;

interface ViewedStatesPage {
  data: {
    repository: {
      pullRequest: {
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

const orEmptyArray = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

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
 * `app/`-prefixed form. `url` is synthesized alongside it for the same
 * reason `src/wellKnownBots.ts` does — see `GhUser.url`'s own doc.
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
  return { ...author, login, url: `https://github.com/apps/${login}` };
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
type WithRawReviews<T> = T & { reviews?: GhReview[] };

const normalizePullRequest = ({ reviews, ...raw }: WithRawReviews<PullRequest>): PullRequest => ({
  ...raw,
  author: normalizeGhAuthor(raw.author),
  commits: orEmptyArray(raw.commits),
  files: orEmptyArray(raw.files),
  statusCheckRollup: orEmptyArray(raw.statusCheckRollup),
  reviewRequests: orEmptyArray(raw.reviewRequests),
  latestReviews: withReviewCommits(raw.latestReviews, reviews),
  assignees: orEmptyArray(raw.assignees),
  reviewDecision: orNull(raw.reviewDecision),
  mergedAt: orNull(raw.mergedAt),
  mergedBy: orNull(raw.mergedBy),
  mergeCommit: orNull(raw.mergeCommit),
  closedAt: orNull(raw.closedAt),
});

const normalizePullRequestStatus = ({
  reviews,
  ...raw
}: WithRawReviews<PullRequestStatus>): PullRequestStatus => ({
  ...raw,
  statusCheckRollup: orEmptyArray(raw.statusCheckRollup),
  reviewRequests: orEmptyArray(raw.reviewRequests),
  latestReviews: withReviewCommits(raw.latestReviews, reviews),
  assignees: orEmptyArray(raw.assignees),
  reviewDecision: orNull(raw.reviewDecision),
  mergedAt: orNull(raw.mergedAt),
  mergedBy: orNull(raw.mergedBy),
  mergeCommit: orNull(raw.mergeCommit),
  closedAt: orNull(raw.closedAt),
  mergeStateStatus: orNull(raw.mergeStateStatus),
  mergeable: orNull(raw.mergeable),
});

export const PR_STATUS_FIELDS =
  "headRefOid,updatedAt,statusCheckRollup,reviewRequests,latestReviews,reviews,state,isDraft,title,assignees,reviewDecision,baseRefName,mergedAt,mergedBy,mergeCommit,closedAt,mergeStateStatus,mergeable";

const MAX_JSON_SCAN_BYTES = 16 * 1024;
const MAX_JSON_PARSE_ATTEMPTS = 10;

/** Finds the first valid JSON object in `text`, scanning balanced { ... } spans. */
export const firstJsonObject = (text: string): Record<string, unknown> | null => {
  const sample = text.length > MAX_JSON_SCAN_BYTES ? text.slice(0, MAX_JSON_SCAN_BYTES) : text;
  let start = -1;
  let attempts = 0;
  while ((start = sample.indexOf("{", start + 1)) !== -1) {
    if (++attempts > MAX_JSON_PARSE_ATTEMPTS) break;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < sample.length; i++) {
      const char = sample[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (char === "\\") {
        if (inString) escape = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (char === "{") {
        depth++;
      } else if (char === "}") {
        depth--;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(sample.slice(start, i + 1));
            if (isRecord(parsed)) return parsed;
          } catch {
            // Invalid JSON, continue scanning
          }
          break;
        }
      }
    }
  }
  return null;
};

const MAX_FIELD_MESSAGES = 3;
const MAX_DETAIL_LENGTH = 300;

/** GitHub nests the useful part of a 422 in `errors[].message`, string elements, or field/code. */
const fieldMessages = (errors: unknown): string[] => {
  if (typeof errors === "string" && errors.trim()) return [errors.trim()];
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((entry: unknown) => {
    if (typeof entry === "string" && entry.trim()) return [entry.trim()];
    if (!isRecord(entry)) return [];
    const { message, field, code } = entry;
    if (typeof message === "string" && message.trim()) return [message.trim()];
    if (typeof field === "string" && typeof code === "string") return [`${field}: ${code}`];
    return [];
  });
};

const stringOrBuffer = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return "";
};

/**
 * Whether `reason` is an error produced by a `gh` child process invocation.
 * Git child process failures (which carry repository file contents on stdout)
 * are NEVER treated as gh errors.
 */
export const isGhError = (reason: unknown): boolean => {
  if (!isRecord(reason)) return false;
  if (reason.isGhError === true) return true;
  const stderr = stringOrBuffer(reason.stderr);
  return stderr.startsWith("gh:") || stderr.includes("GraphQL:") || stderr.includes("(HTTP ");
};

export interface DescribeGhFailureOptions {
  truncate?: boolean;
}

/**
 * Builds the most specific message the failure affords: GitHub's own
 * explanation when stdout or stderr carried a JSON response body, else whatever
 * stderr printed, falling back to the Error message or String(reason).
 *
 * For non-gh errors (e.g. git), neither stdout nor stderr is scanned for JSON so
 * repository content can never spoof error messages.
 */
export const describeGhFailure = (
  reason: unknown,
  { truncate = true }: DescribeGhFailureOptions = {},
): string => {
  const isGh = isGhError(reason);
  const stderr = stringOrBuffer(isRecord(reason) ? reason.stderr : "").trim();
  if (!isGh) {
    return stderr || (reason instanceof Error ? reason.message : String(reason));
  }

  const stdout = stringOrBuffer(isRecord(reason) ? reason.stdout : "");
  // Inspect stdout first (where gh places JSON API error bodies), then stderr.
  const body = firstJsonObject(stdout) ?? firstJsonObject(stderr);
  const bodyMessage = typeof body?.message === "string" ? body.message.trim() : "";
  const fields = fieldMessages(body?.errors);
  const documentation =
    typeof body?.documentation_url === "string" ? body.documentation_url.trim() : "";

  // Preserve stderr status line if distinct from bodyMessage so classifiers
  // and error logs maintain full fidelity.
  const summary = stderr || bodyMessage;
  const parts: string[] = [];
  if (summary) parts.push(summary);
  if (bodyMessage && bodyMessage !== summary) parts.push(bodyMessage);

  // Deduplicate fields against summary and bodyMessage before computing overflow
  const uniqueFields: string[] = [];
  for (const f of fields) {
    if (f !== summary && f !== bodyMessage && !uniqueFields.includes(f)) {
      uniqueFields.push(f);
    }
  }

  if (uniqueFields.length > MAX_FIELD_MESSAGES) {
    parts.push(...uniqueFields.slice(0, MAX_FIELD_MESSAGES));
    parts.push(`and ${uniqueFields.length - MAX_FIELD_MESSAGES} more`);
  } else {
    parts.push(...uniqueFields);
  }

  if (uniqueFields.length === 0 && documentation && parts.length > 0) {
    parts.push(`see ${documentation}`);
  }

  if (parts.length > 0) {
    const full = parts.join(" — ");
    if (truncate && full.length > MAX_DETAIL_LENGTH) {
      const slice = Array.from(full)
        .slice(0, MAX_DETAIL_LENGTH - 1)
        .join("");
      return `${slice}…`;
    }
    return full;
  }
  return reason instanceof Error ? reason.message : String(reason);
};

/**
 * Strips `gh`/GraphQL command-line and query framing from an error string,
 * returning GitHub's own error message.
 * Drops the `Command failed: …` line(s) and query text, takes the LAST
 * meaningful `GraphQL error:` / `gh:` line, and strips the `GraphQL: ` / `gh: ` prefix.
 */
export const cleanGhMessage = (text: string, fallback = "the request failed"): string => {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("Command failed"));

  // Look for the last line carrying GitHub/GraphQL/gh error framing:
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const match = /^(?:gh:\s*|GraphQL(?:\s*error)?:\s*)+(.+)$/i.exec(line);
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  return lines.at(-1) ?? fallback;
};

/**
 * gh failures carry the useful text on stderr/stdout; fall back to the Error message.
 * Does not truncate so budget classifiers see full responses.
 */
const failureMessage = (reason: unknown): string => describeGhFailure(reason, { truncate: false });

/**
 * A rate limit is not an error to report and retry — it is a window to wait
 * out. Typed so callers can degrade (serve local tiers, show a countdown)
 * instead of treating it as "search is broken"; `resetAt` comes from the
 * budget meter, which learned it in-band or from one free `gh api rate_limit`.
 */
export class RateLimitedError extends Error {
  readonly resetAt: string | undefined;
  readonly secondary: boolean;
  constructor(message: string, { resetAt, secondary }: { resetAt?: string; secondary: boolean }) {
    super(message);
    this.name = "RateLimitedError";
    this.resetAt = resetAt;
    this.secondary = secondary;
  }
}

/** What a caller asks the search for. Everything but `scope` has a default. */
export interface PrSearchRequest {
  scope: FinderScope;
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

export interface PrSearchResult {
  rows: BrowsePrRow[];
  /** GitHub's `issueCount` — the FULL match count, not `rows.length`. */
  total: number;
  /** `endCursor`, present only when another page exists. */
  cursor?: string;
  /** The in-band budget report, already recorded; returned for tests/callers. */
  rateLimit?: RateLimitReport;
}

const INVOLVEMENT_QUALIFIER: Record<PrInvolvement, string> = {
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
  if (involvement) qualifiers.push(INVOLVEMENT_QUALIFIER[involvement]);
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

/**
 * The stack HEADER — `number`/`size`/`baseRefName`/`position` — parsed out of
 * one node's `stack`/`stackEntry` pair, with the same three-state rule
 * `PrIdentity.stack` needs: `undefined` when EITHER key is absent from the
 * node (a fragment/selection that never asked for one of the two, or an
 * older GHES without the preview), `null` when either key is present and
 * null, the header fields otherwise. Shared by `stackFromAlias` (identity —
 * adds `layers` off `stack.entries`) and `stackSummaryFromNode` (search — the
 * header alone; a search page's selection never asks for `stack{entries}`),
 * so the three-state parsing lives in exactly one place.
 */
const stackHeaderFromNode = (
  node: unknown,
): { number: number; size: number; baseRefName: string; position: number } | null | undefined => {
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
 * A `PrStackSummary` off one SEARCH node's `stack`/`stackEntry` pair — no
 * `layers`, because `prSearchQuery` deliberately selects only
 * `stackEntry{position} stack{number size baseRefName}` (no `entries`): a
 * search page can be dozens of rows, and the browse chip (Task 5) only ever
 * needs the header. Same three-state rule as `PrIdentity.stack` — see
 * `stackHeaderFromNode`.
 */
const stackSummaryFromNode = (node: unknown): PrStackSummary | null | undefined =>
  stackHeaderFromNode(node);

/** A failed child process's captured stdout, when it has one — gh prints the
 * response body there even when it exits non-zero (see above). */
export const stdoutOf = (reason: unknown): string | null => {
  if (typeof reason !== "object" || reason === null || !("stdout" in reason)) return null;
  return typeof reason.stdout === "string" && reason.stdout.trim() ? reason.stdout : null;
};

/**
 * Whether a failed submit is GitHub refusing a review with nothing in it — no
 * body and no inline comments. GitHub words it "You need to leave a comment
 * indicating the requested changes" even for a COMMENT (verified live).
 */
export const isEmptyReviewError = (error: unknown): boolean =>
  // gh's output only: the error's message echoes the command line, review
  // body included, so a body quoting this wording would match any failure.
  /you need to leave a comment/i.test([stderrOf(error), stdoutOf(error) ?? ""].join("\n"));

/**
 * Whether a failed gh call is GitHub's 422 for creating a pending review (or
 * a single comment, which is one) while the viewer already has one pending.
 * The cause is named in GitHub's JSON error body, which gh prints on stdout;
 * stderr carries only a summary — so all three places it can surface are read.
 */
export const isOnePendingReviewError = (error: unknown): boolean =>
  /one pending review/i.test(
    [
      error instanceof Error ? error.message : String(error),
      stderrOf(error),
      stdoutOf(error) ?? "",
    ].join("\n"),
  );

/** gh's own output, parsed, or null when it is not JSON at all (a crash, a
 * proxy's HTML error page). The `unknown` return is narrowed by the caller's
 * own `usable` predicate, which is the one place that knows the shape. */
const parseGraphqlBody = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
};

const splitRepo = (repo: string): { owner: string; name: string } => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`not an owner/repo name: ${repo}`);
  return { owner, name };
};

const flattenViewedStates = (
  result: ViewedStatesPage | ViewedStatesPage[] | undefined | null,
): ViewedStatesMap => {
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
  // `mentionParticipants` (server.ts), so a real human/org account that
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
  "fragment PrIdentityFields on PullRequest { title isDraft state updatedAt headRefName baseRefName author{login __typename} stackEntry{position} stack{number size baseRefName entries(first:50){nodes{position pullRequest{number title state isDraft headRefName}}}} }";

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
export const prIdentitiesQuery = (refs: readonly PrRefPayload[]): string => {
  const aliases = refs
    .map(
      (ref, index) =>
        `  p${index}: repository(owner:"${ref.owner}",name:"${ref.repo}"){ pullRequest(number:${ref.number}){ ...PrIdentityFields } }`,
    )
    .join("\n");
  return `query {\n${aliases}\n  rateLimit{cost remaining resetAt}\n}\n${PR_IDENTITY_FRAGMENT}`;
};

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
 * Re-measured 2026-09-15 after the fragment grew `stackEntry`/`stack`
 * (design `2026-09-15-stacked-prs-design.md` §2.1): a 25-alias document
 * against `faux-org/demo`'s real Stack #131 (PRs #105-#120 and #122-#130 —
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

interface WireIdentityNode {
  title?: string;
  isDraft?: boolean;
  state?: string;
  updatedAt?: string;
  headRefName?: string;
  baseRefName?: string;
  author?: WireActor | null;
  stackEntry?: { position?: number } | null;
  stack?: WireStackNode | null;
}

interface WireIdentityAlias {
  pullRequest?: WireIdentityNode | null;
}

interface WireIdentityResponse {
  data?: Record<string, unknown>;
  errors?: { message?: string; type?: string; path?: (string | number)[] }[];
}

interface WireStackLayerNode {
  position?: number;
  pullRequest?: {
    number?: number;
    title?: string;
    state?: string;
    isDraft?: boolean;
    headRefName?: string;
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
export const stackFromAlias = (node: unknown): PrStack | null | undefined => {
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
  const layers: PrStackLayer[] = [];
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
 * — only ever pass through GitHub's own canonical form, so a misbehaving API
 * response (or a future field reuse) can't hand the client something it
 * treats as trustworthy but isn't.
 */
const sanitizeCommentUrl = (url: string | null): string | null =>
  url?.startsWith("https://github.com/") ? url : null;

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

export interface OlderReviewCommitsPage {
  /** Every node's commit oid on this page (deduplicated), same filter as `reviewCommits`. */
  commits: string[];
  /** The next `before` cursor to page further back, or `null` when this page reached the start. */
  before: string | null;
}

export interface ViewerReview {
  /** The commit the review was submitted against. */
  oid: string;
  submittedAt: string;
  state: string;
}

/** `viewerLastReview`'s full answer: the authenticated login (the query's
 * `viewer{login}`, which rides along anyway) plus the review, so the one
 * call that already resolves who the viewer IS can also feed the header's
 * reviewer pill — no second gh call, and nothing memoized (see the query's
 * doc above for why caching the login across `gh auth switch` was wrong). */
export type BaseChange =
  | { kind: "force-push"; at: string; before: string | null }
  | { kind: "retarget"; at: string; previousRefName: string };

export interface ViewerReviewLookup {
  login: string;
  review: ViewerReview | null;
  /** Every submitted review's commit, any author — the since links' candidates (design §7). */
  reviewCommits: string[];
  /**
   * The cursor to page older reviews with (`olderReviewCommits`), or `null`
   * when this page already reached the start — a `since:` oid that still
   * misses is unresolvable (design §7). `pageInfo` absent (older fixtures,
   * or a gh version that omits it) reads as `null` too: there's nothing to
   * page with, so paging is skipped rather than attempted with a bad cursor.
   */
  reviewCommitsBefore: string | null;
  /** The PR's base-change events, oldest first (design 2026-09-28 §8). */
  baseChanges: BaseChange[];
  /** The base branch's current tip, or null when GitHub didn't say. */
  baseTip: string | null;
}

export interface DraftReviewThreadInput {
  path: string;
  line: number;
  side: Side;
  startLine?: number;
  startSide?: Side;
  body: string;
}

export class LineOutsideDiffError extends Error {
  constructor(input: { side: Side; line: number }) {
    const line = `${input.side === "LEFT" ? "L" : "R"}${input.line}`;
    super(
      `GitHub's public API doesn't support comments on ${line}: it only allows them on changed lines and up to 3 lines above or below a change. To comment on it, use github.com — or pick another line here.`,
    );
    this.name = "LineOutsideDiffError";
  }
}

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

export const MIN_GH_VERSION = "2.99.0";

export const flattenRollupItem = (item: StatusCheckRollupItem): StatusCheckRollupItem => {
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
  /** Null for a suite no Actions workflow produced (another GitHub App's). */
  workflowRun?: { workflow?: { name?: string | null } | null } | null;
  checkRuns?: {
    nodes: CheckRunAnnotationsWire[];
  };
}

export interface CommitAnnotationsPage {
  data?: {
    repository?: {
      object?: {
        checkSuites?: {
          nodes: CheckSuiteWire[];
        };
      } | null;
    } | null;
  };
}

/**
 * Caps: 20 suites, 50 runs per suite, 100 annotations per run — honest caps,
 * not pagination, matching the pattern in `commitChecksRollups`. GitHub
 * checks on a single commit virtually never exceed 20 suites or 50 runs,
 * and 100 annotations per run captures essential diagnostics while bounding
 * the GraphQL payload size. Runs exceeding the annotation cap report `totalCount`
 * so the client can honestly display partial counts.
 */
export const CHECK_ANNOTATIONS_QUERY = `query($owner:String!,$name:String!,$commit:GitObjectID!){
  repository(owner:$owner,name:$name){
    object(oid:$commit){
      ... on Commit{
        checkSuites(first:20){
          nodes{
            workflowRun{ workflow{ name } }
            checkRuns(first:50,filterBy:{status:COMPLETED,checkType:ALL}){
              nodes{
                databaseId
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
                }
              }
            }
          }
        }
      }
    }
  }
}`;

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
    isDraft: boolean;
    mergeStateStatus: MergeStateStatus | null;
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
export const mergeQueueStatusQuery = (refs: readonly PrRefPayload[]): string => {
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
  data?: Record<string, { pullRequest: WireQueueStatus | null } | null>;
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

/** A `gh` subprocess killed by its `timeoutMs`. Never a merge failure by itself. */
export class GhTimeoutError extends Error {}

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

/** Splits `gh api --include` output into its HTTP status and parsed JSON body. */
const parseIncluded = (output: string): { httpStatus: number; body: unknown } | null => {
  const crlf = output.indexOf("\r\n\r\n");
  const split = crlf >= 0 ? crlf : output.indexOf("\n\n");
  const head = split >= 0 ? output.slice(0, split) : output;
  const match = /^HTTP\/[\d.]+ (\d{3})/.exec(head);
  if (!match) return null;
  const text = split >= 0 ? output.slice(split + (crlf >= 0 ? 4 : 2)).trim() : "";
  let body: unknown = {};
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = {};
    }
  }
  return { httpStatus: Number(match[1]), body };
};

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
  transport: GhTransport;
  connectivity: Connectivity;
}

export const createGitHub = ({ transport, connectivity }: CreateGitHubOptions) => {
  const budget = createGhBudget({ transport });
  let cachedGhToken: string | null = null;
  const repositoryIds = new Map<string, Promise<number>>();
  const inflightSearches = new Map<string, Promise<PrSearchResult>>();

  /**
   * Every gh invocation below reports its outcome to the connectivity tracker
   * (src/connectivity.ts): a success marks GitHub reachable, a failure is
   * classified there (network vs API error). This is THE single reporting
   * seam — no caller needs its own bookkeeping.
   */
  const tracked = async <T>(promise: Promise<T>): Promise<T> => {
    try {
      const value = await promise;
      connectivity.reportGhSuccess();
      return value;
    } catch (error) {
      if (isRecord(error)) {
        error.isGhError = true;
        // `execFile` names the exit status `code`; readers expect `status`.
        if (typeof error.code === "number" && error.status === undefined) error.status = error.code;
      }
      connectivity.reportGhFailure(error);
      throw error;
    }
  };

  /** `gh <args>`; its stdout, rejecting on a non-zero exit. */
  const gh = async (...args: string[]): Promise<string> =>
    (await tracked(transport(args, { maxBuffer: MAX_BUFFER }))).stdout;

  // oxlint-disable-next-line no-unnecessary-type-parameters -- single trust boundary for `gh` CLI JSON output; T is a parse-time assertion of trusted input, callers rely on it only in return position
  const ghJson = async <T>(...args: string[]): Promise<T> =>
    // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary
    JSON.parse(await gh(...args)) as T;

  /**
   * `ghJson` with a JSON request body on stdin (`--input -`) — for REST
   * bodies gh's flat `-f`/`-F` flags cannot spell, like an array of objects.
   */
  // oxlint-disable-next-line no-unnecessary-type-parameters -- same trust boundary as `ghJson`
  const ghJsonInputAsync = async <T>(args: string[], body: unknown): Promise<T> => {
    const { stdout } = await tracked(
      transport([...args, "--input", "-"], {
        input: JSON.stringify(body),
        maxBuffer: MAX_BUFFER,
      }),
    );
    // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`
    return JSON.parse(stdout) as T;
  };

  const currentRepo = async (): Promise<string> =>
    (await ghJson<{ nameWithOwner: string }>("repo", "view", "--json", "nameWithOwner"))
      .nameWithOwner;

  /**
   * Like `currentRepo`, but null outside a repo (or when gh cannot resolve one).
   * This is gh's own base-repo resolution, which prefers `upstream` over
   * `origin` — in a fork clone, bare PR numbers must scope to the base repo.
   */
  const currentRepoOrNull = async (): Promise<string | null> => {
    try {
      const { nameWithOwner } = await ghJson<{ nameWithOwner: string }>(
        "repo",
        "view",
        "--json",
        "nameWithOwner",
      );
      return nameWithOwner;
    } catch {
      return null;
    }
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
   * The caller (server.ts) is what memoizes a SUCCESSFUL login for the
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
      const page = await ghGraphqlAsync<{
        data?: {
          viewer?: { login?: string };
          rateLimit?: { remaining?: number; resetAt?: string };
        };
      }>("query{viewer{login} rateLimit{remaining resetAt}}", {});
      const rate = page.data?.rateLimit;
      if (typeof rate?.remaining === "number" && typeof rate.resetAt === "string") {
        budget.record("graphql", { remaining: rate.remaining, resetAt: rate.resetAt });
      }
      return page.data?.viewer?.login ?? null;
    } catch (error) {
      await budget.noteFailure("graphql", failureMessage(error));
      return null;
    }
  };

  const PR_FIELDS = [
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
    "files",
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
   * (checks.ts's `computeChecksRollup`/`computeReviewers`, server.ts's
   * assignees mapping) maps/flatMaps/iterates one of these unguarded, so a
   * missing one used to throw all the way out to a 500 (verified live: a
   * fixture missing `assignees` alone). Normalized ONCE, right here — the one
   * place raw `gh` JSON becomes `PullRequest`/`PullRequestStatus` — rather than
   * scattered `?? []` guards at every call site downstream.
   */
  /** `value` if it's already an array, else `[]` — the one guard every array-shaped field below applies. */

  const pullRequest = async (target?: string): Promise<PullRequest> =>
    normalizePullRequest(
      target
        ? await ghJson<WithRawReviews<PullRequest>>("pr", "view", target, "--json", PR_FIELDS)
        : await ghJson<WithRawReviews<PullRequest>>("pr", "view", "--json", PR_FIELDS),
    );

  /** A PR by explicit repo and number — works from any cwd, unlike `pullRequest`. */
  const pullRequestFor = async (repo: string, number: number): Promise<PullRequest> =>
    normalizePullRequest(
      await ghJson<WithRawReviews<PullRequest>>(
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        PR_FIELDS,
      ),
    );

  /**
   * The refresh-indicator poller's `gh` call: the two fields it compares
   * against a session's baseline, PLUS the checks/reviewer fields the header's
   * chip and reviewer strip need — one `gh` call feeds both, so the poller
   * never needs a second loop (see `PullRequestStatus`). Async so a slow/
   * offline `gh` never blocks the request path that schedules it.
   */
  const pullRequestStatusFor = async (repo: string, number: number): Promise<PullRequestStatus> =>
    normalizePullRequestStatus(
      await ghJson<WithRawReviews<PullRequestStatus>>(
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        PR_STATUS_FIELDS,
      ),
    );

  /**
   * Bare-clones `owner/repo` via gh (so its auth applies) into `dir`.
   * Async on purpose: a clone can take minutes, and the server must keep
   * answering other requests while it runs.
   */
  const cloneBare = async (repo: string, dir: string): Promise<void> => {
    await tracked(
      transport(["repo", "clone", repo, dir, "--", "--bare"], {
        maxBuffer: MAX_BUFFER,
      }),
    );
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
   * `headRefName`, which REST search does not expose at all. See
   * docs/superpowers/specs/2026-09-02-pr-browse-design.md §1.4.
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
        number title isDraft createdAt updatedAt headRefName reviewDecision mergeable
        state closedAt mergedAt mergedBy{login} baseRefName
        author{login avatarUrl}
        repository{nameWithOwner}
        comments{totalCount}
        labels(first:5){nodes{name color}}
        reviewRequests(first:10){nodes{asCodeOwner requestedReviewer{__typename ... on User{login} ... on Team{slug}}}}
        latestReviews(first:10){nodes{state submittedAt author{login}}}
        commits(last:1){nodes{commit{committedDate statusCheckRollup{state}}}}
        stackEntry{position} stack{number size baseRefName}
        ${withThreads ? REVIEW_THREADS_SELECTION : ""}
      }
    }
  }
  rateLimit{cost remaining resetAt}
}`;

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
    author?: { login?: string; avatarUrl?: string } | null;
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
  }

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

  const REVIEW_DECISIONS = ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"] as const;
  const CHECK_STATES = ["SUCCESS", "FAILURE", "PENDING", "ERROR", "EXPECTED"] as const;
  const MERGEABLE_STATES = ["MERGEABLE", "CONFLICTING", "UNKNOWN"] as const;

  /**
   * Maps one search node to a row, or null when purr could never open it: a
   * non-PullRequest node (the ISSUE search type covers issues too), a missing
   * number, or a repo name that doesn't split into two safe segments — such a
   * ref would break the feed path and gh argv, so it must not be offered.
   */
  const searchNodeToRow = (node: WireSearchNode | null): BrowsePrRow | null => {
    // oxlint-disable-next-line no-underscore-dangle -- GraphQL's own field, not our naming choice
    if (!node || node.__typename !== "PullRequest") return null;
    if (typeof node.number !== "number") return null;
    const name = splitRepoName(node.repository?.nameWithOwner ?? "");
    if (!name) return null;
    const headCommit = node.commits?.nodes?.[0]?.commit;
    const stack = stackSummaryFromNode(node);
    return {
      owner: name.owner,
      repo: name.repo,
      number: node.number,
      title: node.title ?? "",
      branch: node.headRefName ?? undefined,
      updatedAt: node.updatedAt ?? "",
      author: node.author?.login,
      isDraft: node.isDraft === true,
      source: "search",
      createdAt: node.createdAt ?? "",
      authorAvatarUrl: node.author?.avatarUrl,
      headRefName: node.headRefName ?? "",
      reviewDecision: oneOf<NonNullable<BrowsePrRow["reviewDecision"]>>(
        REVIEW_DECISIONS,
        node.reviewDecision,
      ),
      checks: oneOf<NonNullable<BrowsePrRow["checks"]>>(
        CHECK_STATES,
        headCommit?.statusCheckRollup?.state,
      ),
      mergeable: oneOf<BrowsePrRow["mergeable"]>(MERGEABLE_STATES, node.mergeable) ?? "UNKNOWN",
      // Defaults to "OPEN" on an unrecognized/absent value — the safe
      // assumption a state-filtered search's own qualifier almost always
      // already guarantees, and the prior behavior before this field existed.
      state: oneOf<BrowsePrRow["state"]>(PR_STATES, node.state) ?? "OPEN",
      closedAt: node.closedAt ?? null,
      mergedAt: node.mergedAt ?? null,
      baseRefName: node.baseRefName ?? "",
      ...(node.mergedBy?.login ? { mergedByLogin: node.mergedBy.login } : {}),
      commentsCount: node.comments?.totalCount ?? 0,
      labels: (node.labels?.nodes ?? []).flatMap((label) =>
        label?.name ? [{ name: label.name, color: label.color ?? "" }] : [],
      ),
      reviewRequests: (node.reviewRequests?.nodes ?? []).flatMap(
        (request): BrowsePrRow["reviewRequests"] => {
          const reviewer = request?.requestedReviewer;
          if (!reviewer) return [];
          const asCodeOwner = request?.asCodeOwner === true;
          if (reviewer.login) return [{ login: reviewer.login, asCodeOwner }];
          return reviewer.slug ? [{ team: reviewer.slug, asCodeOwner }] : [];
        },
      ),
      latestReviews: (node.latestReviews?.nodes ?? []).flatMap((entry) =>
        entry?.author?.login && entry.state
          ? [
              {
                author: entry.author.login,
                state: entry.state,
                submittedAt: entry.submittedAt ?? "",
              },
            ]
          : [],
      ),
      lastCommitAt: headCommit?.committedDate ?? null,
      ...(node.reviewThreads
        ? {
            unresolvedThreads: (node.reviewThreads.nodes ?? []).filter(
              (thread) => thread?.isResolved === false,
            ).length,
          }
        : {}),
      ...(stack === undefined ? {} : { stack }),
    };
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

  /** Turns a not-an-answer into the caller's error, having first told the budget
   * about it (with the response's OWN `resetAt` when it carried one, so a rate
   * limit closes the bucket until the real reopening time). */
  const failGraphql = async (
    message: string,
    resetAt: string | undefined,
    cause?: unknown,
  ): Promise<never> => {
    const verdict = await budget.noteFailure("graphql", message, resetAt);
    if (verdict) {
      throw new RateLimitedError(message, {
        resetAt: budget.snapshot("graphql").resetAt ?? undefined,
        secondary: verdict.secondary,
      });
    }
    const error = new Error(message, { cause });
    if (isRecord(cause) && "stderr" in cause) {
      Object.assign(error, { stderr: cause.stderr });
    }
    throw error;
  };

  /**
   * One metered `gh api graphql --input -` call. `usable` is the ONE thing the
   * callers differ on — whether a given body counts as an answer at all (a
   * search needs its `search` field; identities need at least one alias
   * resolved). Everything `usable` rejects is classified as a failure, so a
   * `RATE_LIMITED` response that happens to carry a `data` object can never be
   * mistaken for a partial success.
   */
  const runGhGraphql = async <T extends WireGraphqlBody>(
    body: string,
    usable: (parsed: T) => boolean,
    emptyMessage: string,
    signal?: AbortSignal,
  ): Promise<{ parsed: T; rateLimit: RateLimitReport | undefined }> => {
    const pending = transport(["api", "graphql", "--input", "-"], {
      input: body,
      maxBuffer: MAX_BUFFER,
      ...(signal !== undefined && { signal }),
    });
    // One trust boundary for the body's shape, same convention as `ghJson`'s:
    // asserted here, and every field read through it is individually optional, so
    // a response that doesn't match degrades instead of throwing.
    const asBody = (payload: unknown): T | null =>
      typeof payload === "object" && payload !== null
        ? // oxlint-disable-next-line no-unsafe-type-assertion -- see above
          (payload as T)
        : null;
    let parsed: T | null;
    try {
      parsed = asBody(parseGraphqlBody((await tracked(pending)).stdout));
    } catch (error) {
      const recovered = stdoutOf(error);
      const partial = recovered === null ? null : asBody(parseGraphqlBody(recovered));
      if (partial && usable(partial)) {
        // GitHub answered; the non-zero exit was one alias's own failure.
        // `tracked` has already reported this as a gh failure, so correct the
        // record — otherwise a strip with one deleted PR in it can leave purr
        // reading as offline when it is not.
        connectivity.reportGhSuccess();
        parsed = partial;
      } else {
        const rate = partial === null ? undefined : readRateLimit(partial);
        if (rate) budget.record("graphql", rate);
        return failGraphql(failureMessage(error), rate?.resetAt, error);
      }
    }
    const rateLimit = readRateLimit(parsed);
    if (rateLimit) budget.record("graphql", rateLimit);
    if (!parsed || !usable(parsed)) {
      // A GraphQL-level error that still answered HTTP 200 — `RATE_LIMITED` is
      // exactly this shape, which is why it never reaches the catch above.
      const message = (parsed?.errors ?? []).map((error) => error.message ?? "").join("; ");
      return failGraphql(message || emptyMessage, rateLimit?.resetAt);
    }
    return { parsed, rateLimit };
  };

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
  const runSearch = async (request: PrSearchRequest): Promise<PrSearchResult> => {
    const first = Math.min(Math.max(request.first ?? 25, 1), MAX_SEARCH_PAGE);
    const body = JSON.stringify({
      query: prSearchQuery(request.withUnresolvedThreads === true),
      variables: {
        q: prSearchQueryString(request),
        first,
        ...(request.after === undefined ? {} : { after: request.after }),
      },
    });
    const { parsed, rateLimit } = await runGhGraphql<WireSearchResponse>(
      body,
      (response) => Boolean(response.data?.search),
      "gh api graphql returned no search results",
    );
    // `usable` above is what guarantees this: a body with no `search` (a
    // GraphQL-level error, `RATE_LIMITED` included) never gets here.
    const search = parsed.data?.search;
    if (!search) throw new Error("gh api graphql returned no search results");
    const pageInfo = search.pageInfo;
    return {
      rows: (search.nodes ?? []).flatMap((node) => searchNodeToRow(node) ?? []),
      total: search.issueCount ?? 0,
      ...(pageInfo?.hasNextPage === true && pageInfo.endCursor
        ? { cursor: pageInfo.endCursor }
        : {}),
      ...(rateLimit ? { rateLimit } : {}),
    };
  };

  /** Exactly the request fields that vary the outbound GraphQL body, joined
   * into one key — the same signature two calls need to be the byte-identical
   * request `runSearch` would otherwise spawn twice. */
  const searchKey = (request: PrSearchRequest): string =>
    [
      prSearchQueryString(request),
      Math.min(Math.max(request.first ?? 25, 1), MAX_SEARCH_PAGE),
      request.after ?? "",
      request.withUnresolvedThreads === true ? "threads" : "-",
    ].join("|");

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
  const searchPrs = (request: PrSearchRequest): Promise<PrSearchResult> => {
    const key = searchKey(request);
    const pending = inflightSearches.get(key);
    if (pending) return pending;
    const promise = runSearch(request).finally(() => {
      if (inflightSearches.get(key) === promise) inflightSearches.delete(key);
    });
    inflightSearches.set(key, promise);
    return promise;
  };

  const PR_LIST_FIELDS =
    "number,title,author,updatedAt,isDraft,headRefName,additions,deletions,changedFiles";

  const listPullRequests = (limit = 30): Promise<PullRequestListItem[]> =>
    ghJson<PullRequestListItem[]>("pr", "list", "--limit", String(limit), "--json", PR_LIST_FIELDS);

  /**
   * Marks or unmarks `path` as viewed on GitHub. The implicit per-path pushes
   * fired off a reviewed toggle's request path never block on this round-trip.
   */
  const setViewed = async (pullRequestId: string, path: string, viewed: boolean): Promise<void> => {
    const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
    const input = viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
    await tracked(
      transport(
        [
          "api",
          "graphql",
          "-f",
          `query=mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
          // -f, never -F: -F reads "@file" values from disk and coerces "true"/"123", and the path comes from the PR.
          "-f",
          `input[pullRequestId]=${pullRequestId}`,
          "-f",
          `input[path]=${path}`,
        ],
        { maxBuffer: MAX_BUFFER },
      ),
    );
  };

  /**
   * Classifies a failed GraphQL call into the meter, so a rate limit hit by ANY
   * call site — a session build, a mutation — stops the others from walking into
   * the same closed window. Rethrows unchanged: this is metering, not handling,
   * and every existing caller's error contract stays exactly as it was.
   */
  const reportGraphqlFailure = async (error: unknown): Promise<never> => {
    await budget.noteFailure("graphql", failureMessage(error));
    throw error;
  };

  const VIEWED_STATES_QUERY = `query($owner:String!,$name:String!,$number:Int!,$endCursor:String){
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        files(first:100,after:$endCursor){
          pageInfo{hasNextPage endCursor}
          nodes{path viewerViewedState}
        }
      }
    }
  }`;

  const viewedStatesArgs = (repo: string, number: number): string[] => {
    const { owner, name } = splitRepo(repo);
    return [
      "api",
      "graphql",
      "--paginate",
      "-f",
      `query=${VIEWED_STATES_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
      "--slurp",
    ];
  };

  const viewedStates = async (repo: string, number: number): Promise<ViewedStatesMap> =>
    flattenViewedStates(
      await ghJson<ViewedStatesPage | ViewedStatesPage[]>(...viewedStatesArgs(repo, number)).catch(
        reportGraphqlFailure,
      ),
    );

  /* --------------------------------------------------- native review support
   *
   * Everything below speaks GitHub's own review model over GraphQL: the
   * viewer's PENDING review, review threads (multi-line capable), replies,
   * resolve state, reactions, and conversation comments. purr keeps no comment
   * state of its own — these calls ARE the model.
   */

  type GraphQLVariable = string | number | boolean;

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

  interface WireRateLimited {
    data?: { rateLimit?: { remaining?: number; resetAt?: string } };
  }

  /**
   * The in-band `rateLimit` a response carried, if any. `--slurp` pagination
   * answers with an ARRAY of pages; the last one holds the most recent numbers.
   * Split out from `reportRateLimit` because a FAILING response's `resetAt` is
   * exactly what `ghBudget.noteFailure` wants (it closes the bucket until then
   * instead of spending a free `gh api rate_limit` lookup to find out).
   */
  const readRateLimit = (payload: unknown): RateLimitReport | undefined => {
    const page = Array.isArray(payload) ? payload.at(-1) : payload;
    if (typeof page !== "object" || page === null) return undefined;
    // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`
    const rate = (page as WireRateLimited).data?.rateLimit;
    if (typeof rate?.remaining !== "number" || typeof rate.resetAt !== "string") return undefined;
    return { remaining: rate.remaining, resetAt: rate.resetAt };
  };

  /** Records the `rateLimit` a response carried, if any. */
  const reportRateLimit = (payload: unknown): void => {
    const report = readRateLimit(payload);
    if (report) budget.record("graphql", report);
  };

  /**
   * Runs a GraphQL query/mutation through `gh api graphql`, async. Variables
   * ride gh's typed `-F` flag (numbers and booleans) or raw `-f` (strings);
   * `undefined` variables are omitted, which GraphQL treats as "not provided" —
   * how optional input fields like `startLine` stay off single-line threads.
   */
  const ghGraphqlAsync = async <T>(
    query: string,
    variables: Record<string, GraphQLVariable | undefined>,
    extraArgs: string[] = [],
  ): Promise<T> => {
    const args = ["api", "graphql", ...extraArgs, "-f", `query=${withRateLimit(query)}`];
    for (const [key, value] of Object.entries(variables)) {
      if (value === undefined) continue;
      args.push(typeof value === "string" ? "-f" : "-F", `${key}=${value}`);
    }
    const payload = await ghJson<T>(...args).catch(reportGraphqlFailure);
    reportRateLimit(payload);
    return payload;
  };

  /**
   * GraphQL with the whole request as a JSON body on stdin (`--input -`) —
   * for structured variables (arrays, nested objects) that gh's flat `-f`/`-F`
   * flags cannot express, e.g. `AddPullRequestReviewInput.threads`.
   * `JSON.stringify` drops `undefined` members, so optional input fields are
   * simply absent, matching the flag-based helper's semantics.
   */
  const ghGraphqlStdinAsync = async <T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> => {
    const { stdout } = await tracked(
      transport(["api", "graphql", "--input", "-"], {
        input: JSON.stringify({ query: withRateLimit(query), variables }),
        maxBuffer: MAX_BUFFER,
      }),
    ).catch(reportGraphqlFailure);
    // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`
    const payload = JSON.parse(stdout) as T;
    reportRateLimit(payload);
    return payload;
  };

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
      const page = await ghGraphqlAsync<{
        data?: {
          repository?: {
            diskUsage?: number;
            defaultBranchRef?: { target?: { history?: { totalCount?: number } } };
          };
        };
      }>(DEFAULT_BRANCH_COMMITS_QUERY, { owner, name });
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
      // The envelope, not `--jq`: `gh api --jq` prints a bare unquoted string
      // for a scalar, which is not JSON and would throw in `ghJson`.
      const page = await ghJson<{ merge_base_commit?: { sha?: string } }>(
        "api",
        `repos/${owner}/${name}/compare/${encodeURIComponent(baseRef)}...${headSha}?per_page=1&page=2`,
      );
      const sha = page.merge_base_commit?.sha;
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
   * docs/superpowers/specs/2026-09-03-tab-identity-design.md §3.2 and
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
  const identityFromAlias = (value: unknown, asOf: string): PrIdentity | null => {
    if (typeof value !== "object" || value === null) return null;
    // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`: gh's own output, shaped by the fragment above
    const node = (value as WireIdentityAlias).pullRequest;
    if (!node || typeof node.title !== "string") return null;
    const authorIsBot = authorIsBotOf(node.author);
    const state = oneOf(PR_STATES, node.state);
    const stack = stackFromAlias(node);
    return {
      title: node.title,
      // A present-but-null `author` is a ghost account — a CONFIRMED "nobody",
      // distinct from a source that simply doesn't know (the key absent).
      ...(node.author === undefined ? {} : { author: node.author?.login ?? null }),
      ...(authorIsBot === undefined ? {} : { authorIsBot }),
      ...(state === null ? {} : { state }),
      ...(typeof node.isDraft === "boolean" ? { isDraft: node.isDraft } : {}),
      ...(typeof node.updatedAt === "string" ? { updatedAt: node.updatedAt } : {}),
      ...(typeof node.headRefName === "string" ? { headRefName: node.headRefName } : {}),
      ...(typeof node.baseRefName === "string" ? { baseRefName: node.baseRefName } : {}),
      ...(stack === undefined ? {} : { stack }),
      asOf,
    };
  };

  /** Whether one alias actually resolved a pull request — the difference between
   * "GitHub answered, some tabs are gone" and "GitHub refused the whole query". */
  const aliasResolved = (value: unknown): boolean => identityFromAlias(value, "") !== null;

  /**
   * Whether an identity response counts as an ANSWER (`runGhGraphql`'s `usable`).
   *
   * The subtle case, and the reason this is not just `Boolean(parsed.data)`: a
   * `RATE_LIMITED` response can carry a `data` object (with `rateLimit` in it and
   * every alias null). Accepting that as a partial success would report the whole
   * batch as `ok`, never close the budget's bucket, and leave the client marking
   * every tab answered — a rate limit silently costing every tab its identity for
   * the rest of the page session. So: no `data` at all is not an answer; an
   * explicit `RATE_LIMITED` is never an answer; and once `errors[]` is non-empty,
   * at least ONE alias must have resolved.
   */
  const identityBodyIsUsable = (parsed: WireIdentityResponse): boolean => {
    if (!parsed.data) return false;
    const errors = parsed.errors ?? [];
    if (errors.some((error) => (error.type ?? "").toUpperCase() === "RATE_LIMITED")) return false;
    if (errors.length === 0) return true;
    return Object.entries(parsed.data).some(
      ([alias, value]) => alias !== "rateLimit" && aliasResolved(value),
    );
  };

  /**
   * The identity of every ref in `refs`, from ONE `gh api graphql` call, keyed by
   * `owner/repo#number`. A ref GitHub could not answer is simply ABSENT from the
   * result (per-alias failure is per-alias); a response that is not an answer at
   * all (see `identityBodyIsUsable`) is a whole-call failure, and a rate limit
   * throws `RateLimitedError` so the caller backs off instead of retrying
   * (`src/prIdentity.ts`).
   *
   * Never chunks: `refs` is capped by the route (`MAX_PR_KEYS`) and by the
   * client, which chunks at the same number; anything past
   * `MAX_IDENTITY_ALIASES` rejects loudly here rather than sending a document
   * nobody has measured.
   */
  const pullRequestIdentities = async (
    refs: readonly PrRefPayload[],
  ): Promise<Record<string, PrIdentity>> => {
    if (refs.length === 0) return {};
    if (refs.length > MAX_IDENTITY_ALIASES) {
      throw new Error(
        `too many PR identities for one call: ${refs.length} > ${MAX_IDENTITY_ALIASES}`,
      );
    }
    const { parsed } = await runGhGraphql<WireIdentityResponse>(
      JSON.stringify({ query: prIdentitiesQuery(refs), variables: {} }),
      identityBodyIsUsable,
      "gh api graphql returned no PR identities",
    );
    const data = parsed.data ?? {};
    const asOf = new Date().toISOString();
    const identities: Record<string, PrIdentity> = {};
    refs.forEach((ref, index) => {
      const identity = identityFromAlias(data[`p${index}`], asOf);
      if (identity) identities[`${ref.owner}/${ref.repo}#${ref.number}`] = identity;
    });
    return identities;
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
      pending: comment.state === "PENDING",
      viewerCanUpdate: comment.viewerCanUpdate,
      viewerCanDelete: comment.viewerCanDelete,
      url: sanitizeCommentUrl(comment.url),
      reactions: mapReactions(comment.reactionGroups),
    };
  };

  const REACTION_FIELDS = "reactionGroups{content viewerHasReacted reactors{totalCount}}";

  /**
   * One review comment's fields, shared verbatim by the thread sweep and the
   * per-thread drain queries below — a single spelling so the two can't drift.
   */
  const REVIEW_COMMENT_FIELDS = `id databaseId body createdAt url state viewerCanUpdate viewerCanDelete
            author{login __typename url} originalCommit{oid} commit{oid} diffHunk ${REACTION_FIELDS}`;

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
  const drainThreadComments = async (thread: WireReviewThread): Promise<DrainedComments> => {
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
        const page = await ghGraphqlAsync<ThreadCommentsPage>(THREAD_COMMENTS_QUERY, {
          threadId: thread.id,
          endCursor: pageInfo.endCursor,
        });
        const connection = page.data.node?.comments;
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
  ): Promise<ReviewThreadPayload[]> => {
    const { owner, name } = splitRepo(repo);
    // --paginate follows `$endCursor` until pageInfo runs dry; --slurp wraps
    // the pages in one array, so 100+ threads come back whole.
    const pages = await ghGraphqlAsync<ThreadsPage[]>(THREADS_QUERY, { owner, name, number }, [
      "--paginate",
      "--slurp",
    ]);
    const threads = pages.flatMap((page) => page.data.repository.pullRequest.reviewThreads.nodes);
    const payloads: ReviewThreadPayload[] = [];
    // Serial on purpose: overflowing threads are rare, and one request at a
    // time is the politest way to drain the odd 100+-comment monster.
    for (const thread of threads) {
      const drained = await drainThreadComments(thread);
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
  ): Promise<ConversationCommentPayload[]> => {
    const { owner, name } = splitRepo(repo);
    const pages = await ghGraphqlAsync<ConversationPage[]>(
      CONVERSATION_QUERY,
      { owner, name, number },
      ["--paginate", "--slurp"],
    );
    return pages
      .flatMap((page) => page.data.repository.pullRequest.comments.nodes)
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
          url: sanitizeCommentUrl(comment.url),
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
            id state body url submittedAt author{login __typename url} comments{totalCount}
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
            id createdAt actor{login} beforeCommit{oid abbreviatedOid} afterCommit{oid abbreviatedOid}
          }
          ... on ReadyForReviewEvent{ id createdAt actor{login __typename url} }
          ... on ConvertToDraftEvent{ id createdAt actor{login __typename url} }
          ... on MergedEvent{ id createdAt actor{login __typename url} mergeRefName mergeCommit: commit{oid abbreviatedOid} }
          ... on ClosedEvent{ id createdAt actor{login __typename url} }
          ... on ReopenedEvent{ id createdAt actor{login __typename url} }
          ... on RenamedTitleEvent{ id createdAt actor{login} previousTitle currentTitle }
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
          url: sanitizeCommentUrl(node.url ?? null),
          commentCount: node.comments?.totalCount ?? 0,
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
  const listTimeline = async (repo: string, number: number): Promise<TimelineEventPayload[]> => {
    const { owner, name } = splitRepo(repo);
    const pages = await ghGraphqlAsync<WireTimelinePage[]>(
      TIMELINE_QUERY,
      { owner, name, number },
      ["--paginate", "--slurp"],
    );
    const nodes = pages.flatMap((page) => page.data.repository.pullRequest.timelineItems.nodes);
    return groupTimelineNodes(nodes);
  };

  const PENDING_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviews(states:[PENDING],first:1){nodes{id body}}
    }
  }
}`;

  interface PendingPage {
    data: {
      repository: {
        pullRequest: { reviews: { nodes: { id: string; body: string }[] } };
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
        nodes{state submittedAt viewerDidAuthor commit{oid}}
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
        nodes{state submittedAt viewerDidAuthor commit{oid}}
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

  /** The newest of the viewer's reviews that names a commit, or null. */
  const newestViewerReview = (nodes: readonly ViewerReviewNode[]): ViewerReview | null => {
    let review: ViewerReview | null = null;
    for (const node of nodes) {
      if (
        node.viewerDidAuthor &&
        node.commit?.oid &&
        node.submittedAt &&
        (!review || Date.parse(node.submittedAt) > Date.parse(review.submittedAt))
      ) {
        review = { oid: node.commit.oid, submittedAt: node.submittedAt, state: node.state };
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
   * (design 2026-09-24 §7) — `ensureSinceForRequest` (server.ts) calls this only
   * when an oid misses and a page is known to remain (`reviewCommitsBefore`).
   */
  const olderReviewCommits = async (
    repo: string,
    number: number,
    before: string,
  ): Promise<OlderReviewCommitsPage> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<OlderReviewsPage>(OLDER_REVIEWS_QUERY, {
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
   */
  const viewerLastReview = async (repo: string, number: number): Promise<ViewerReviewLookup> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<ViewerReviewsPage>(VIEWER_REVIEWS_QUERY, {
      owner,
      name,
      number,
    });
    const login = page.data.viewer.login;
    const nodes = page.data.repository.pullRequest.reviews.nodes;
    let review = newestViewerReview(nodes);
    if (!review && nodes.length >= VIEWER_REVIEWS_PAGE) {
      // Ten, not one: the newest may name no commit, as on the first page.
      // A failure here keeps the login the first call already has.
      try {
        const own = await ghGraphqlAsync<ViewerOwnReviewPage>(VIEWER_OWN_REVIEW_QUERY, {
          owner,
          name,
          number,
          login,
        });
        review = newestViewerReview(own.data.repository.pullRequest.reviews.nodes);
      } catch {
        review = null;
      }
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
        return [{ kind: "force-push", at: node.createdAt, before: node.beforeCommit?.oid ?? null }];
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
  const getPendingReview = async (
    repo: string,
    number: number,
  ): Promise<PendingReviewPayload | null> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<PendingPage>(PENDING_QUERY, { owner, name, number });
    return page.data.repository.pullRequest.reviews.nodes[0] ?? null;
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
    const result = await ghGraphqlAsync<{
      data: { addPullRequestReview: { pullRequestReview: { id: string; body: string } } };
    }>(
      `mutation($pullRequestId:ID!,$body:String){
      addPullRequestReview(input:{pullRequestId:$pullRequestId,body:$body}){
        pullRequestReview{id body}
      }
    }`,
      { pullRequestId, body: body || undefined },
    );
    return result.data.addPullRequestReview.pullRequestReview;
  };

  /** Discards a pending review, its comments included. */
  const deletePendingReview = async (reviewId: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($reviewId:ID!){
      deletePullRequestReview(input:{pullRequestReviewId:$reviewId}){
        pullRequestReview{id}
      }
    }`,
      { reviewId },
    );
  };

  /** Sets the pending review's overall body. */
  const updatePendingReviewBody = async (reviewId: string, body: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($reviewId:ID!,$body:String!){
      updatePullRequestReview(input:{pullRequestReviewId:$reviewId,body:$body}){
        pullRequestReview{id}
      }
    }`,
      { reviewId, body },
    );
  };

  /** Submits the pending review with a verdict; returns its final state and URL. */
  const submitPendingReview = async (
    reviewId: string,
    event: SubmitEvent,
    body?: string,
  ): Promise<{ state: string; url: string }> => {
    const result = await ghGraphqlAsync<{
      data: { submitPullRequestReview: { pullRequestReview: { state: string; url: string } } };
    }>(
      `mutation($reviewId:ID!,$event:PullRequestReviewEvent!,$body:String){
      submitPullRequestReview(input:{pullRequestReviewId:$reviewId,event:$event,body:$body}){
        pullRequestReview{state url}
      }
    }`,
      { reviewId, event, body },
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
    const result = await ghGraphqlStdinAsync<{
      data: { addPullRequestReview: { pullRequestReview: { id: string; body: string } } };
    }>(
      `mutation($input: AddPullRequestReviewInput!){
      addPullRequestReview(input:$input){
        pullRequestReview{id body}
      }
    }`,
      { input: { pullRequestId, body: body || undefined, threads } },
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

  /** Whether a failed gh call is GitHub's "could not be resolved" for a line.
   * Read from gh's stderr and stdout only — the error message echoes the argv,
   * comment body included, which may quote anything. */
  const isLineUnresolvedError = (error: unknown): boolean =>
    /could not be resolved/i.test([stderrOf(error), stdoutOf(error) ?? ""].join("\n"));

  /** Rethrows GitHub's "could not be resolved" as a `LineOutsideDiffError`. */
  const refusingOutsideDiff =
    (input: { side: Side; line: number }) =>
    (error: unknown): never => {
      throw isLineUnresolvedError(error) ? new LineOutsideDiffError(input) : error;
    };

  /**
   * Starts the viewer's pending review WITH its first LINE thread, in one
   * mutation: a line GitHub refuses then leaves no empty pending review behind
   * (which would also withhold "Add single comment" until discarded). Returns
   * the review's id.
   */
  const createPendingReviewWithThread = async (
    pullRequestId: string,
    input: AddReviewThreadInput & { subjectType: "LINE" },
  ): Promise<string> => {
    const { path, line, side, startLine, startSide, body } = input;
    const review = await createPendingReviewWithThreads(pullRequestId, "", [
      { path, line, side, startLine, startSide, body },
    ]).catch(refusingOutsideDiff(input));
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
    const result = await ghGraphqlAsync<{
      data: { addPullRequestReviewThread: { thread: { id: string } | null } };
    }>(
      `mutation($reviewId:ID!,$path:String!,$line:Int,$side:DiffSide,$startLine:Int,$startSide:DiffSide,$body:String!,$subjectType:PullRequestReviewThreadSubjectType){
      addPullRequestReviewThread(input:{pullRequestReviewId:$reviewId,path:$path,line:$line,side:$side,startLine:$startLine,startSide:$startSide,body:$body,subjectType:$subjectType}){
        thread{id}
      }
    }`,
      input.subjectType === "FILE"
        ? { reviewId, path, body, subjectType: "FILE" }
        : {
            reviewId,
            path,
            line: input.line,
            side: input.side,
            startLine: input.startLine,
            startSide: input.startSide,
            body,
          },
    );
    const { thread } = result.data.addPullRequestReviewThread;
    if (thread === null) {
      if (input.subjectType === "LINE") throw new LineOutsideDiffError(input);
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
    repo: string,
    number: number,
    commitId: string,
    input: CreateSingleCommentInput,
  ): Promise<string> => {
    const { owner, name } = splitRepo(repo);
    const { path, body } = input;
    const args = [
      "api",
      `repos/${owner}/${name}/pulls/${number}/comments`,
      "-f",
      `body=${body}`,
      "-f",
      `commit_id=${commitId}`,
      "-f",
      `path=${path}`,
    ];
    if (input.subjectType === "FILE") {
      args.push("-f", "subject_type=file");
    } else {
      const { line, side, startLine, startSide } = input;
      args.push("-F", `line=${line}`, "-f", `side=${side}`);
      if (startLine !== undefined) {
        args.push("-F", `start_line=${startLine}`, "-f", `start_side=${startSide ?? side}`);
      }
    }
    const result = await ghJson<RestReviewComment>(...args).catch((error: unknown) => {
      if (input.subjectType === "LINE") refusingOutsideDiff(input)(error);
      throw error;
    });
    return result.node_id;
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
    repo: string,
    number: number,
    commitId: string,
    input: CreateSingleCommentInput & { subjectType: "LINE" },
  ): Promise<string> => {
    const { owner, name } = splitRepo(repo);
    const review = await ghJsonInputAsync<{ node_id: string }>(
      ["api", `repos/${owner}/${name}/pulls/${number}/reviews`],
      { commit_id: commitId, comments: [restLineComment(input)] },
    );
    return review.node_id;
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
    const result = await ghGraphqlAsync<{
      data: { addPullRequestReviewComment: { comment: { id: string; diffHunk: string } } };
    }>(
      `mutation($reviewId:ID!,$commitId:GitObjectID!,$path:String!,$position:Int!,$body:String!){
      addPullRequestReviewComment(input:{pullRequestReviewId:$reviewId,commitOID:$commitId,path:$path,position:$position,body:$body}){
        comment{id diffHunk}
      }
    }`,
      { reviewId, ...input },
    );
    return result.data.addPullRequestReviewComment.comment;
  };

  /** Edits one review comment (pending or published, where permitted). */
  const updateReviewComment = async (commentId: string, body: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($commentId:ID!,$body:String!){
      updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$commentId,body:$body}){
        pullRequestReviewComment{id}
      }
    }`,
      { commentId, body },
    );
  };

  /** Deletes one review comment. */
  const deleteReviewComment = async (commentId: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($commentId:ID!){
      deletePullRequestReviewComment(input:{id:$commentId}){
        clientMutationId
      }
    }`,
      { commentId },
    );
  };

  /**
   * Replies to a review thread. GitHub's own semantics apply (verified live):
   * with a pending review open the reply joins it (state PENDING); without
   * one it posts immediately as a single-comment COMMENTED review.
   */
  const replyToThread = async (threadId: string, body: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($threadId:ID!,$body:String!){
      addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){
        comment{id}
      }
    }`,
      { threadId, body },
    );
  };

  const resolveReviewThread = async (threadId: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($threadId:ID!){
      resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}
    }`,
      { threadId },
    );
  };

  const unresolveReviewThread = async (threadId: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($threadId:ID!){
      unresolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}
    }`,
      { threadId },
    );
  };

  interface UserIdPage {
    data: { user: { id: string } | null };
  }

  /**
   * Resolves a login to its GitHub user node id — the shared first half of
   * every mutation below that GitHub only accepts a node id for (reviewers,
   * assignees), since `gh pr view --json` never surfaces one for a login (see
   * `GhReviewRequest`). A second `gh api graphql` round trip: GraphQL has no
   * way to feed one request's query result into that SAME request's mutation
   * variables.
   */
  const resolveUserId = async (login: string): Promise<string> => {
    const page = await ghGraphqlAsync<UserIdPage>(`query($login:String!){user(login:$login){id}}`, {
      login,
    });
    const userId = page.data.user?.id;
    // `user(login:)` only ever resolves GitHub's `User` type — never a Bot,
    // Mannequin, or Organization, even though all three can be legitimate
    // @-mention/participant candidates the picker offers (a PR frequently has
    // a bot commenter, e.g. `dependabot[bot]` or a Copilot review bot — see
    // `mentionParticipants` in server.ts, which has no type info to filter
    // those out client-side without an extra `gh` call per candidate). A null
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
   * Returns the installed gh CLI version string (e.g. "2.100.0"), or null if gh is not installed.
   */
  const ghVersionAsync = async (): Promise<string | null> => {
    try {
      const { stdout } = await transport(["--version"]);
      const m = stdout.match(/gh version ([0-9]+\.[0-9]+\.[0-9]+)/);
      return m?.[1] ?? null;
    } catch {
      return null;
    }
  };

  /**
   * Returns the current gh authentication token, or null if unauthenticated.
   */
  const ghTokenAsync = async (): Promise<string | null> => {
    if (cachedGhToken) return cachedGhToken;
    try {
      const { stdout } = await transport(["auth", "token"]);
      const token = stdout.trim();
      if (token) cachedGhToken = token;
      return token || null;
    } catch {
      return null;
    }
  };

  /**
   * Updates the pull request's body description.
   */
  const updatePullRequestBody = async (pullRequestId: string, body: string): Promise<void> => {
    await ghGraphqlStdinAsync(
      `mutation($input: UpdatePullRequestInput!) {
      updatePullRequest(input: $input) {
        pullRequest {
          id
          body
        }
      }
    }`,
      { input: { pullRequestId, body } },
    );
  };

  const requestReview = async (pullRequestId: string, login: string): Promise<void> => {
    const userId = await resolveUserId(login);
    await ghGraphqlStdinAsync(
      `mutation($input: RequestReviewsInput!){
      requestReviews(input:$input){pullRequest{id}}
    }`,
      { input: { pullRequestId, userIds: [userId], union: true } },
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
  const removeReviewRequest = async (
    repo: string,
    number: number,
    login: string,
  ): Promise<void> => {
    const { owner, name } = splitRepo(repo);
    await tracked(
      transport(
        [
          "api",
          "--method",
          "DELETE",
          `repos/${owner}/${name}/pulls/${number}/requested_reviewers`,
          "-f",
          `reviewers[]=${login}`,
        ],
        { maxBuffer: MAX_BUFFER },
      ),
    );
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
    await ghGraphqlStdinAsync(
      `mutation($input: AddAssigneesToAssignableInput!){
      addAssigneesToAssignable(input:$input){ clientMutationId }
    }`,
      { input: { assignableId, assigneeIds: [userId] } },
    );
  };

  /** Unassigns `login` from the PR — the mirror of `addAssignee`. */
  const removeAssignee = async (assignableId: string, login: string): Promise<void> => {
    const userId = await resolveUserId(login);
    await ghGraphqlStdinAsync(
      `mutation($input: RemoveAssigneesFromAssignableInput!){
      removeAssigneesFromAssignable(input:$input){ clientMutationId }
    }`,
      { input: { assignableId, assigneeIds: [userId] } },
    );
  };

  /**
   * One PR commit's raw check-rollup contexts, exactly the same wire shape
   * `statusCheckRollup` already uses (see `StatusCheckRollupItem`) — so
   * `checks.computeChecksRollup` normalizes a commit's own checks with the
   * IDENTICAL logic already tested for the header's chip, no second
   * "what counts as failing" decision to keep in sync.
   */
  interface CommitChecksNode {
    commit: {
      oid: string;
      statusCheckRollup: { contexts: { nodes: StatusCheckRollupItem[] } } | null;
    };
  }

  interface CommitChecksPage {
    data: {
      repository: {
        pullRequest: { commits: { nodes: CommitChecksNode[] } };
      };
    };
  }

  /**
   * `first:100` on both commits and contexts: honest caps, not pagination —
   * see `github.commitChecksRollups`'s doc for the cost/tradeoff. GitHub's
   * `... on CheckRun`/`... on StatusContext` fragments land on the exact same
   * field names `statusCheckRollup`'s flattened `gh pr view --json` shape
   * already uses, so `StatusCheckRollupItem`/`normalizeCheck` need no
   * per-commit variant.
   */
  const COMMIT_CHECKS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      commits(first:100){
        nodes{
          commit{
            oid
            statusCheckRollup{
              contexts(first:100){
                nodes{
                  __typename
                  ... on CheckRun{ name conclusion status detailsUrl startedAt completedAt checkSuite{ workflowRun{ workflow{ name } } } }
                  ... on StatusContext{ context state targetUrl createdAt }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

  /**
   * Every commit's own CI-checks rollup, keyed by oid — one extra GraphQL call
   * per session build/refresh (see `review.attachCommitChecks`), deliberately
   * NOT on the 60s poller: per-commit history barely changes once a commit is
   * in the PR (its checks eventually settle and then never change again for
   * that oid), so polling it every tick would be pure waste next to the
   * header's own rollup, which DOES need the 60s cadence because it tracks the
   * PR's constantly-updating head. A commit with no CI at all maps to `null`
   * (GitHub returns `statusCheckRollup: null`, not an empty list, when nothing
   * ever ran) — the rail renders nothing for it, same as a commit whose lookup
   * failed; the two are visually identical on purpose (see `CommitView.checks`'s
   * doc). Capped at the first 100 commits and, per commit, the first 100
   * contexts — no `--paginate` here: a PR with more than 100 commits or a
   * single commit with more than 100 checks is vanishingly rare, and honestly
   * showing only what the first page holds beats N extra round trips per
   * session build to chase a page GitHub is unlikely to ever fill.
   */
  const commitChecksRollups = async (
    repo: string,
    number: number,
  ): Promise<Map<string, StatusCheckRollupItem[] | null>> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<CommitChecksPage>(COMMIT_CHECKS_QUERY, {
      owner,
      name,
      number,
    });
    const nodes = page.data.repository.pullRequest.commits.nodes;
    const map = new Map<string, StatusCheckRollupItem[] | null>();
    for (const node of nodes) {
      const rollup = node.commit.statusCheckRollup;
      map.set(node.commit.oid, rollup ? rollup.contexts.nodes.map(flattenRollupItem) : null);
    }
    return map;
  };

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
   * One GraphQL call with honest caps (20 suites, 50 runs, 100 annotations per run),
   * going through `ghBudget` via `ghGraphqlAsync`.
   */
  const checkAnnotationsFor = async (repo: string, commit: string): Promise<CheckSuiteWire[]> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<CommitAnnotationsPage>(CHECK_ANNOTATIONS_QUERY, {
      owner,
      name,
      commit,
    });
    return page.data?.repository?.object?.checkSuites?.nodes ?? [];
  };

  /** Adds one of the eight reactions to any reactable (review or issue comment). */
  const addReaction = async (subjectId: string, content: ReactionContent): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($subjectId:ID!,$content:ReactionContent!){
      addReaction(input:{subjectId:$subjectId,content:$content}){reaction{content}}
    }`,
      { subjectId, content },
    );
  };

  const removeReaction = async (subjectId: string, content: ReactionContent): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($subjectId:ID!,$content:ReactionContent!){
      removeReaction(input:{subjectId:$subjectId,content:$content}){reaction{content}}
    }`,
      { subjectId, content },
    );
  };

  /** Edits one conversation (issue) comment, where GitHub permits (`viewerCanUpdate`). */
  const updateIssueComment = async (commentId: string, body: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($commentId:ID!,$body:String!){
      updateIssueComment(input:{id:$commentId,body:$body}){
        issueComment{id}
      }
    }`,
      { commentId, body },
    );
  };

  /** Deletes one conversation (issue) comment, where GitHub permits (`viewerCanDelete`). */
  const deleteIssueComment = async (commentId: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($commentId:ID!){
      deleteIssueComment(input:{id:$commentId}){
        clientMutationId
      }
    }`,
      { commentId },
    );
  };

  /** Posts a top-level conversation comment; `subjectId` is the PR's node id. */
  const addConversationComment = async (subjectId: string, body: string): Promise<void> => {
    await ghGraphqlAsync(
      `mutation($subjectId:ID!,$body:String!){
      addComment(input:{subjectId:$subjectId,body:$body}){commentEdge{node{id}}}
    }`,
      { subjectId, body },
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
  const listMentionableUsers = async (repo: string, query: string): Promise<MentionableUser[]> => {
    const { owner, name } = splitRepo(repo);
    const page = await ghGraphqlAsync<MentionableUsersPage>(MENTIONABLE_QUERY, {
      owner,
      name,
      q: query || undefined,
    });
    const nodes = page.data.repository?.mentionableUsers.nodes ?? [];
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

  /** A GitHub user's public profile, or null when no such login exists. */
  const getUserProfile = async (login: string): Promise<UserProfilePayload | null> => {
    const page = await ghGraphqlAsync<UserProfilePage>(USER_PROFILE_QUERY, { login });
    const node = page.data.user;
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
   * The `user-attachments` upload host path. See src/attachments.ts for the
   * research behind using this endpoint: it is undocumented in the REST docs but
   * is the transport behind `gh`'s GA `--attach` flags, and takes an ordinary
   * OAuth token. Driving it through `gh api` keeps auth/host resolution in gh.
   */
  const USER_ASSET_UPLOAD_URL = "https://uploads.github.com/user-attachments/assets";

  /**
   * `repository_id` is required by the upload endpoint, and is the numeric id.
   *
   * Cached for the process's lifetime: a repo's numeric id never changes, and
   * without this every single attachment upload spawned a second `gh` child
   * process just to re-learn it (so a multi-file drop cost 2N processes). The
   * cache stores the in-flight PROMISE, so concurrent uploads for one repo share
   * a single lookup instead of racing N identical ones. Failures are evicted so a
   * transient error isn't remembered forever.
   */
  const repositoryIdAsync = async (repo: string): Promise<number> => {
    const cached = repositoryIds.get(repo);
    if (cached) return cached;
    const { owner, name } = splitRepo(repo);
    const pending = ghJson<{ id: number }>("api", `repos/${owner}/${name}`).then((info) => info.id);
    repositoryIds.set(repo, pending);
    try {
      return await pending;
    } catch (error) {
      repositoryIds.delete(repo);
      throw error;
    }
  };

  /**
   * Uploads one attachment and returns its hosted
   * `https://github.com/user-attachments/assets/<uuid>` URL — the same URL
   * GitHub's own composer inserts.
   *
   * The bytes go via a temp file rather than stdin: the endpoint rejects a
   * chunked request with "Bad Content-Length", and `gh api --input -` cannot
   * declare a length for a stream. The temp dir is always removed.
   */
  const uploadUserAttachmentAsync = async (upload: UserAttachmentUpload): Promise<string> => {
    const repositoryId = await repositoryIdAsync(upload.repo);
    const target = new URL(USER_ASSET_UPLOAD_URL);
    target.searchParams.set("name", upload.name);
    target.searchParams.set("content_type", upload.contentType);
    target.searchParams.set("repository_id", String(repositoryId));
    const dir = await mkdtemp(join(tmpdir(), "purr-attach-"));
    try {
      const file = join(dir, upload.name);
      await writeFile(file, upload.bytes);
      const asset = await ghJson<{ url?: string }>(
        "api",
        "--method",
        "POST",
        target.toString(),
        "-H",
        "Content-Type: application/octet-stream",
        "-H",
        "Accept: application/vnd.github+json",
        "--input",
        file,
      );
      if (!asset.url) throw new Error("attachment upload returned no asset URL");
      return asset.url;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  /* -------------------------------------------------------------- the merge box
   *
   * One read (`mergeBoxFor`) behind GET /api/pr/.../merge. Everything the box
   * needs comes back in a single GraphQL call, including the two fields that
   * spare purr from reimplementing GitHub's commit-message matrix:
   * `viewerMergeHeadlineText(mergeType:)` / `viewerMergeBodyText(mergeType:)`,
   * which GitHub computes server-side per method, honoring the repo's
   * title/message settings (verified live on cli/cli#1). See §4.1 of
   * `docs/superpowers/specs/2026-09-02-merge-design.md`.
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
    "pageInfo{ hasNextPage endCursor } nodes{ position pullRequest{ id number state isDraft mergeStateStatus headRefOid } }";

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
  const mergeBoxFor = async (repo: string, number: number, base: string): Promise<MergeBoxWire> => {
    const { owner, name } = splitRepo(repo);
    const response = await ghGraphqlAsync<{ data?: MergeBoxWire }>(MERGE_BOX_QUERY, {
      owner,
      name,
      number,
      base,
    });
    const data = response.data;
    const pr = data?.repository?.pullRequest;
    if (!data?.repository || !pr) {
      throw new Error(`could not resolve to a PullRequest: ${repo}#${number}`);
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
        const next = await ghGraphqlAsync<{ data?: MergeBoxWire }>(MERGE_BOX_STACK_PAGE_QUERY, {
          owner,
          name,
          number,
          after: pageInfo.endCursor,
        });
        const more = next.data?.repository?.pullRequest?.stack?.entries;
        entries.nodes = [...(entries.nodes ?? []), ...(more?.nodes ?? [])];
        pageInfo = more?.pageInfo ?? null;
      }
      entries.pageInfo = pageInfo;
    }
    // The queue that matters is the one on the branch the merge lands on. Read 1
    // asked about the caller's guess; a stacked PR's trunk (or a retargeted base)
    // takes a second, targeted read (§3.1).
    const effectiveTarget = pr.stack?.baseRefName ?? pr.baseRefName;
    if (effectiveTarget !== base) {
      const queue = await ghGraphqlAsync<{
        data?: { repository?: { mergeQueue: { id: string } | null } | null };
      }>(MERGE_BOX_QUEUE_QUERY, { owner, name, branch: effectiveTarget });
      data.repository.mergeQueue = queue.data?.repository?.mergeQueue ?? null;
    }
    return { ...data, effectiveTarget };
  };

  /**
   * The commit a ref points at now, by the ref's node id — read immediately
   * before deleting a just-merged head, so a branch that moved is kept
   * (async-merge spec §3.7). `null` when the ref is gone.
   */
  const headRefOidFor = async (refId: string): Promise<string | null> => {
    const response = await ghGraphqlAsync<{
      data?: { node?: { target?: { oid?: string } | null } | null };
    }>("query HeadRefOid($id:ID!){ node(id:$id){ ... on Ref { target { oid } } } }", { id: refId });
    return response.data?.node?.target?.oid ?? null;
  };

  const deleteRef = async (refId: string): Promise<void> => {
    await ghGraphqlStdinAsync(
      `mutation($input: DeleteRefInput!){
      deleteRef(input:$input){ clientMutationId }
    }`,
      { input: { refId } },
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
    const response = await ghGraphqlStdinAsync<{
      data?: {
        enablePullRequestAutoMerge?: {
          pullRequest?: {
            autoMergeRequest?: {
              enabledAt: string | null;
              mergeMethod: MergeMethod | null;
              enabledBy: { login: string } | null;
            } | null;
          };
        };
      };
    }>(
      `mutation($input: EnablePullRequestAutoMergeInput!){
      enablePullRequestAutoMerge(input:$input){
        pullRequest{ autoMergeRequest{ enabledAt mergeMethod enabledBy{ login } } }
      }
    }`,
      { input },
    );
    const autoMerge = response.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest;
    return {
      enabledAt: autoMerge?.enabledAt ?? null,
      mergeMethod: autoMerge?.mergeMethod ?? input.mergeMethod ?? null,
      login: autoMerge?.enabledBy?.login ?? null,
    };
  };

  /**
   * Disables auto-merge for the PR.
   */
  const disablePullRequestAutoMerge = async (input: { pullRequestId: string }): Promise<void> => {
    await ghGraphqlStdinAsync(
      `mutation($input: DisablePullRequestAutoMergeInput!){
      disablePullRequestAutoMerge(input:$input){ clientMutationId }
    }`,
      { input },
    );
  };

  /** Takes a pull request out of its merge queue (async-merge spec §3.2). */
  const dequeuePullRequest = async (input: { id: string }): Promise<void> => {
    await ghGraphqlStdinAsync(
      `mutation($input: DequeuePullRequestInput!){
      dequeuePullRequest(input:$input){ mergeQueueEntry{ id } }
    }`,
      { input },
    );
  };

  /** Whether `branch` merges through a merge queue (async-merge spec §3.10). */
  const mergeQueueExists = async (repo: string, branch: string): Promise<boolean> => {
    const { owner, name } = splitRepo(repo);
    const response = await ghGraphqlAsync<{
      data?: { repository?: { mergeQueue: { id: string } | null } | null };
    }>(MERGE_BOX_QUEUE_QUERY, { owner, name, branch });
    if (response.data?.repository === undefined || response.data.repository === null) {
      throw new Error(`gh api graphql returned no repository for ${repo}`);
    }
    return response.data.repository.mergeQueue !== null;
  };

  /**
   * Every ref's queue status from ONE `gh api graphql` call, keyed by
   * `owner/repo#number` lowercased (the poller's `refKey`). A PR GitHub could not
   * answer is absent; the poller keeps its last observation for it.
   */
  const mergeQueueStatusFor = async (
    refs: readonly PrRefPayload[],
    options: { signal?: AbortSignal } = {},
  ): Promise<Map<string, QueueStatus>> => {
    const statuses = new Map<string, QueueStatus>();
    if (refs.length === 0) return statuses;
    // Per-alias failure is per-alias (a deleted repo, a PR gone private): the
    // aliases GitHub did answer are kept, as the identity batch does.
    const { parsed } = await runGhGraphql<WireQueueResponse>(
      JSON.stringify({ query: mergeQueueStatusQuery(refs), variables: {} }),
      queueBodyIsUsable,
      "gh api graphql returned no merge-queue status",
      options.signal,
    );
    refs.forEach((ref, index) => {
      const pr = parsed.data?.[`q${index}`]?.pullRequest;
      if (pr)
        statuses.set(`${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase(), queueStatusOf(pr));
    });
    return statuses;
  };

  /**
   * `gh` with an optional wall-clock timeout. `undefined` means none; a
   * non-positive value is a caller bug (it would otherwise read as "no timeout").
   */
  const execGh = async (
    args: string[],
    options: { stdin?: string; timeoutMs?: number } = {},
  ): Promise<{ stdout: string }> => {
    const { stdin, timeoutMs } = options;
    if (timeoutMs !== undefined && timeoutMs <= 0) throw new Error("timeoutMs must be positive");
    if (timeoutMs !== undefined) {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(new GhTimeoutError(`gh timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });
      try {
        const result = await tracked(
          Promise.race([
            transport(args, { input: stdin, maxBuffer: MAX_BUFFER, signal: abort.signal }),
            timeoutPromise,
          ]),
        );
        clearTimeout(timer);
        return result;
      } catch (error) {
        clearTimeout(timer);
        if (abort.signal.aborted) {
          throw new GhTimeoutError(`gh timed out after ${timeoutMs}ms`);
        }
        throw error;
      }
    }
    return await tracked(transport(args, { input: stdin, maxBuffer: MAX_BUFFER }));
  };

  /** `gh api --include`, recovering the HTTP answer from a non-zero exit too. */
  const ghApiIncluding = async (
    args: string[],
    options: { stdin?: string; timeoutMs?: number },
  ): Promise<{ httpStatus: number; body: unknown }> => {
    try {
      const { stdout } = await execGh(["api", "--include", ...args], options);
      const parsed = parseIncluded(stdout);
      if (parsed === null) throw new Error("gh api --include printed no HTTP status line");
      return parsed;
    } catch (error) {
      if (error instanceof GhTimeoutError) throw error;
      const recovered = stdoutOf(error);
      const parsed = recovered === null ? null : parseIncluded(recovered);
      if (parsed === null) throw error;
      return parsed;
    }
  };

  /**
   * Submits one merge-async request (async-merge spec §3.5). Every request sends
   * `sha` (the reviewed head) and an explicit `bypass_rules`; a queued submission
   * sends no method and no commit text, which GitHub would refuse with a 422.
   * Resolves for any HTTP answer, 2xx or not; rejects only when there was none
   * (network) or the subprocess timed out (`GhTimeoutError`).
   */
  const mergeAsync = async (
    repo: string,
    number: number,
    input: MergeAsyncInput,
    options: { timeoutMs?: number } = {},
  ): Promise<AsyncMergeResponse> => {
    // `!sha`, not `=== ""`: an absent field can still arrive at runtime from JSON.
    if (!input.sha) throw new Error("mergeAsync requires a non-empty sha");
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
    const { owner, name } = splitRepo(repo);
    const { httpStatus, body: answer } = await ghApiIncluding(
      [
        "--method",
        "PUT",
        `repos/${owner}/${name}/pulls/${number}/merge-async`,
        "-H",
        `X-GitHub-Api-Version: ${ASYNC_MERGE_API_VERSION}`,
        "--input",
        "-",
      ],
      {
        stdin: JSON.stringify(body),
        ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
      },
    );
    return toAsyncMergeResponse(httpStatus, answer);
  };

  /** Observes one merge-async request by its uuid — same envelope as the submit. */
  const mergeAsyncResult = async (
    repo: string,
    number: number,
    uuid: string,
    options: { timeoutMs?: number } = {},
  ): Promise<AsyncMergeResponse> => {
    if (options.timeoutMs !== undefined && options.timeoutMs <= 0) {
      throw new Error("timeoutMs must be positive");
    }
    const { owner, name } = splitRepo(repo);
    const { httpStatus, body } = await ghApiIncluding(
      [
        `repos/${owner}/${name}/pulls/${number}/merge-async/${uuid}`,
        "-H",
        `X-GitHub-Api-Version: ${ASYNC_MERGE_API_VERSION}`,
      ],
      options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
    );
    return toAsyncMergeResponse(httpStatus, body);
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
    const { stdout } = await execGh(["api", "graphql", "--input", "-"], {
      stdin: JSON.stringify({ query, variables: { ids: nodeIds } }),
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    });
    const parsed: unknown = JSON.parse(stdout);
    const nodes =
      isRecord(parsed) && isRecord(parsed.data) && Array.isArray(parsed.data.nodes)
        ? parsed.data.nodes
        : [];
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
      const page = await ghGraphqlAsync<{
        data: {
          repository: {
            pullRequests: { nodes: { headRefOid: string; mergedAt: string | null }[] };
          };
        };
      }>(MERGED_HEAD_QUERY, { owner, name, ref: refName });
      const cutoff = Date.parse(at);
      // The latest merge at or before the retarget; failing that (retargeted
      // by hand before the lower layer merged), the first merge after it.
      let before: { head: string; mergedAt: number } | null = null;
      let after: { head: string; mergedAt: number } | null = null;
      for (const node of page.data.repository.pullRequests.nodes) {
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
  return {
    budget,
    currentRepo,
    currentRepoOrNull,
    getViewerLogin,
    pullRequest,
    pullRequestFor,
    pullRequestStatusFor,
    cloneBare,
    searchPrs,
    listPullRequests,
    setViewed,
    viewedStates,
    repositoryScale,
    defaultBranchCommitCount,
    mergeBaseFor,
    pullRequestIdentities,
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
    resolveReviewThread,
    unresolveReviewThread,
    ghVersionAsync,
    ghTokenAsync,
    updatePullRequestBody,
    requestReview,
    removeReviewRequest,
    addAssignee,
    removeAssignee,
    commitChecksRollups,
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
    disablePullRequestAutoMerge,
    mergeAsync,
    mergeAsyncResult,
    mergeLayersFor,
    mergedHeadOf,
    dequeuePullRequest,
    mergeQueueExists,
    mergeQueueStatusFor,
  };
};

export type GitHub = ReturnType<typeof createGitHub>;

export interface GitHubContext {
  github: GitHub;
  connectivity: Connectivity;
}

export const createGitHubContext = (options?: {
  transport?: GhTransport;
  connectivity?: Connectivity;
}): GitHubContext => {
  const connectivity = options?.connectivity ?? createConnectivity();
  const transport = options?.transport ?? processGhTransport;
  const github = createGitHub({ transport, connectivity });
  return { github, connectivity };
};

export const defaultContext = createGitHubContext({ connectivity: defaultConnectivity });

export const currentRepo = (...args: Parameters<GitHub["currentRepo"]>) =>
  defaultContext.github.currentRepo(...args);

export const currentRepoOrNull = (...args: Parameters<GitHub["currentRepoOrNull"]>) =>
  defaultContext.github.currentRepoOrNull(...args);

export const getViewerLogin = (...args: Parameters<GitHub["getViewerLogin"]>) =>
  defaultContext.github.getViewerLogin(...args);

export const pullRequest = (...args: Parameters<GitHub["pullRequest"]>) =>
  defaultContext.github.pullRequest(...args);

export const pullRequestFor = (...args: Parameters<GitHub["pullRequestFor"]>) =>
  defaultContext.github.pullRequestFor(...args);

export const pullRequestStatusFor = (...args: Parameters<GitHub["pullRequestStatusFor"]>) =>
  defaultContext.github.pullRequestStatusFor(...args);

export const cloneBare = (...args: Parameters<GitHub["cloneBare"]>) =>
  defaultContext.github.cloneBare(...args);

export const searchPrs = (...args: Parameters<GitHub["searchPrs"]>) =>
  defaultContext.github.searchPrs(...args);

export const listPullRequests = (...args: Parameters<GitHub["listPullRequests"]>) =>
  defaultContext.github.listPullRequests(...args);

export const setViewed = (...args: Parameters<GitHub["setViewed"]>) =>
  defaultContext.github.setViewed(...args);

export const viewedStates = (...args: Parameters<GitHub["viewedStates"]>) =>
  defaultContext.github.viewedStates(...args);

export const repositoryScale = (...args: Parameters<GitHub["repositoryScale"]>) =>
  defaultContext.github.repositoryScale(...args);

export const defaultBranchCommitCount = (...args: Parameters<GitHub["defaultBranchCommitCount"]>) =>
  defaultContext.github.defaultBranchCommitCount(...args);

export const mergeBaseFor = (...args: Parameters<GitHub["mergeBaseFor"]>) =>
  defaultContext.github.mergeBaseFor(...args);

export const pullRequestIdentities = (...args: Parameters<GitHub["pullRequestIdentities"]>) =>
  defaultContext.github.pullRequestIdentities(...args);

export const listReviewThreads = (...args: Parameters<GitHub["listReviewThreads"]>) =>
  defaultContext.github.listReviewThreads(...args);

export const listConversationComments = (...args: Parameters<GitHub["listConversationComments"]>) =>
  defaultContext.github.listConversationComments(...args);

export const listTimeline = (...args: Parameters<GitHub["listTimeline"]>) =>
  defaultContext.github.listTimeline(...args);

export const olderReviewCommits = (...args: Parameters<GitHub["olderReviewCommits"]>) =>
  defaultContext.github.olderReviewCommits(...args);

export const viewerLastReview = (...args: Parameters<GitHub["viewerLastReview"]>) =>
  defaultContext.github.viewerLastReview(...args);

export const getPendingReview = (...args: Parameters<GitHub["getPendingReview"]>) =>
  defaultContext.github.getPendingReview(...args);

export const createPendingReview = (...args: Parameters<GitHub["createPendingReview"]>) =>
  defaultContext.github.createPendingReview(...args);

export const deletePendingReview = (...args: Parameters<GitHub["deletePendingReview"]>) =>
  defaultContext.github.deletePendingReview(...args);

export const updatePendingReviewBody = (...args: Parameters<GitHub["updatePendingReviewBody"]>) =>
  defaultContext.github.updatePendingReviewBody(...args);

export const submitPendingReview = (...args: Parameters<GitHub["submitPendingReview"]>) =>
  defaultContext.github.submitPendingReview(...args);

export const createPendingReviewWithThreads = (
  ...args: Parameters<GitHub["createPendingReviewWithThreads"]>
) => defaultContext.github.createPendingReviewWithThreads(...args);

export const createPendingReviewWithThread = (
  ...args: Parameters<GitHub["createPendingReviewWithThread"]>
) => defaultContext.github.createPendingReviewWithThread(...args);

export const addReviewThread = (...args: Parameters<GitHub["addReviewThread"]>) =>
  defaultContext.github.addReviewThread(...args);

export const createSingleComment = (...args: Parameters<GitHub["createSingleComment"]>) =>
  defaultContext.github.createSingleComment(...args);

export const createPendingReviewAtCommit = (
  ...args: Parameters<GitHub["createPendingReviewAtCommit"]>
) => defaultContext.github.createPendingReviewAtCommit(...args);

export const addReviewCommentAtCommit = (...args: Parameters<GitHub["addReviewCommentAtCommit"]>) =>
  defaultContext.github.addReviewCommentAtCommit(...args);

export const updateReviewComment = (...args: Parameters<GitHub["updateReviewComment"]>) =>
  defaultContext.github.updateReviewComment(...args);

export const deleteReviewComment = (...args: Parameters<GitHub["deleteReviewComment"]>) =>
  defaultContext.github.deleteReviewComment(...args);

export const replyToThread = (...args: Parameters<GitHub["replyToThread"]>) =>
  defaultContext.github.replyToThread(...args);

export const resolveReviewThread = (...args: Parameters<GitHub["resolveReviewThread"]>) =>
  defaultContext.github.resolveReviewThread(...args);

export const unresolveReviewThread = (...args: Parameters<GitHub["unresolveReviewThread"]>) =>
  defaultContext.github.unresolveReviewThread(...args);

export const ghVersionAsync = (...args: Parameters<GitHub["ghVersionAsync"]>) =>
  defaultContext.github.ghVersionAsync(...args);

export const ghTokenAsync = (...args: Parameters<GitHub["ghTokenAsync"]>) =>
  defaultContext.github.ghTokenAsync(...args);

export const updatePullRequestBody = (...args: Parameters<GitHub["updatePullRequestBody"]>) =>
  defaultContext.github.updatePullRequestBody(...args);

export const requestReview = (...args: Parameters<GitHub["requestReview"]>) =>
  defaultContext.github.requestReview(...args);

export const removeReviewRequest = (...args: Parameters<GitHub["removeReviewRequest"]>) =>
  defaultContext.github.removeReviewRequest(...args);

export const addAssignee = (...args: Parameters<GitHub["addAssignee"]>) =>
  defaultContext.github.addAssignee(...args);

export const removeAssignee = (...args: Parameters<GitHub["removeAssignee"]>) =>
  defaultContext.github.removeAssignee(...args);

export const commitChecksRollups = (...args: Parameters<GitHub["commitChecksRollups"]>) =>
  defaultContext.github.commitChecksRollups(...args);

export const checkAnnotationsFor = (...args: Parameters<GitHub["checkAnnotationsFor"]>) =>
  defaultContext.github.checkAnnotationsFor(...args);

export const addReaction = (...args: Parameters<GitHub["addReaction"]>) =>
  defaultContext.github.addReaction(...args);

export const removeReaction = (...args: Parameters<GitHub["removeReaction"]>) =>
  defaultContext.github.removeReaction(...args);

export const updateIssueComment = (...args: Parameters<GitHub["updateIssueComment"]>) =>
  defaultContext.github.updateIssueComment(...args);

export const deleteIssueComment = (...args: Parameters<GitHub["deleteIssueComment"]>) =>
  defaultContext.github.deleteIssueComment(...args);

export const addConversationComment = (...args: Parameters<GitHub["addConversationComment"]>) =>
  defaultContext.github.addConversationComment(...args);

export const listMentionableUsers = (...args: Parameters<GitHub["listMentionableUsers"]>) =>
  defaultContext.github.listMentionableUsers(...args);

export const getUserProfile = (...args: Parameters<GitHub["getUserProfile"]>) =>
  defaultContext.github.getUserProfile(...args);

export const uploadUserAttachmentAsync = (
  ...args: Parameters<GitHub["uploadUserAttachmentAsync"]>
) => defaultContext.github.uploadUserAttachmentAsync(...args);

export const mergeBoxFor = (...args: Parameters<GitHub["mergeBoxFor"]>) =>
  defaultContext.github.mergeBoxFor(...args);

export const headRefOidFor = (...args: Parameters<GitHub["headRefOidFor"]>) =>
  defaultContext.github.headRefOidFor(...args);

export const deleteRef = (...args: Parameters<GitHub["deleteRef"]>) =>
  defaultContext.github.deleteRef(...args);

export const enablePullRequestAutoMerge = (
  ...args: Parameters<GitHub["enablePullRequestAutoMerge"]>
) => defaultContext.github.enablePullRequestAutoMerge(...args);

export const disablePullRequestAutoMerge = (
  ...args: Parameters<GitHub["disablePullRequestAutoMerge"]>
) => defaultContext.github.disablePullRequestAutoMerge(...args);

export const mergeAsync = (...args: Parameters<GitHub["mergeAsync"]>) =>
  defaultContext.github.mergeAsync(...args);

export const mergeAsyncResult = (...args: Parameters<GitHub["mergeAsyncResult"]>) =>
  defaultContext.github.mergeAsyncResult(...args);

export const mergeLayersFor = (...args: Parameters<GitHub["mergeLayersFor"]>) =>
  defaultContext.github.mergeLayersFor(...args);

export const mergedHeadOf = (...args: Parameters<GitHub["mergedHeadOf"]>) =>
  defaultContext.github.mergedHeadOf(...args);

export const dequeuePullRequest = (...args: Parameters<GitHub["dequeuePullRequest"]>) =>
  defaultContext.github.dequeuePullRequest(...args);

export const mergeQueueExists = (...args: Parameters<GitHub["mergeQueueExists"]>) =>
  defaultContext.github.mergeQueueExists(...args);

export const mergeQueueStatusFor = (...args: Parameters<GitHub["mergeQueueStatusFor"]>) =>
  defaultContext.github.mergeQueueStatusFor(...args);
